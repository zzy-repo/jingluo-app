// [layer: unit | SQLite 内存 SQL 替身（真 DDL / 真主键 / 真外键），零浏览器零网络 | 耗时: <10s]
//
// C2 · `session_compactions` 的**表结构 / 注册 / 对象隔离**（方案 §4.2、§6.2、§七 C2）。
//
// 合同用例（`c2-compaction-store-contract.test.mjs`）管「三个实现的行为一致」，本文件管另外四件
// 只有真 DDL 才说得清的事：
//   S1 表按 `TABLE_SCHEMAS` **独立** `schema_version = 1` 登记（没登记的表在 `applySqliteSchema`
//      写版本、仓储读写时就该立刻红 —— 半张表上线比不建表更危险）；
//   S2 DDL 真的建出这张表：列集合与包内声明逐字相同，四条索引（含**单列** `session_id`）真的建了、
//      且真的在写时维护（不是注释）；
//   S3 **A 类原文表零改动**：整套派生读写（写纪元 / 标记被顶 / 按会话删 / 算回收清单）跑完，
//      `sessions` / `messages` 两表快照逐字节不变 —— 「原文与派生严格分离」的第一不变量；
//   S4 **删会话级联清派生**：删 `sessions` 行，`session_compactions` 由外键 `ON DELETE CASCADE`
//      跟着归零，且同 scope 其它会话一条不动（这是 SQLite 侧的联动口径；IDB/Web 侧没有外键，
//      由装配层在删除链路里显式调 `dropBySession` —— 见 C2 报告的接线点）；
//   S5 包内表声明（`packages/infrastructure/src/storage/sqlite/schema.ts`）与根 `TABLE_SCHEMAS`
//      的三元组逐字相同（DDL 真源在根 schema，两处漂移必须当场红）；
//   S6 `session_id` **单列**索引三处对齐（根 DDL / 包内声明 / IDB 的 `by_session_id`）：跨作用域串号
//      检测按 sessionId 单独查，复合索引 `(scope_id, session_id)` 的前缀用不上 —— 缺了它每次全表扫；
//   S7 写路径的形状闸门 `assertEpochShape` 与 DDL 同口径：`schemaVersion = 0` 必须拒绝
//      （`CHECK (schema_version >= 1)`），且 `coveredTurnIds` / `summary` 的内部元素类型在写路径就校验。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/c2-compaction-schema.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const rootSchema = await loadTsModule('packages/infrastructure/src/storage/sqlite/dbSchema.ts')
const packageSchema = await loadTsModule('packages/infrastructure/src/storage/sqlite/schema.ts')
const { createSqliteCompactionStore } = await loadTsModule(
  'packages/infrastructure/src/storage/sqlite/compactionStore.ts',
)
const { createMemorySqliteDriver } = await loadTsModule(
  'packages/infrastructure/src/storage/sqlite/memoryDriver.ts',
)
const shared = await loadTsModule('packages/infrastructure/src/storage/compaction/shared.ts')
const idbCompaction = await loadTsModule(
  'packages/infrastructure/src/storage/idb/compactionStore.ts',
)

const SCOPE_A = 'acc-a'
const TABLE = 'session_compactions'

const SEED_SESSION_SQL =
  'INSERT INTO sessions (id, title, created_at, updated_at, message_count, schema_version, payload) VALUES (?, ?, ?, ?, 0, 1, ?)'

const SEED_MESSAGE_SQL =
  'INSERT INTO messages (message_key, id, session_id, ordinal, role, created_at, content, status, blocks_count, schema_version, payload) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 1, ?)'

const makeEpoch = (over = {}) => ({
  epochId: 'e1',
  scopeId: SCOPE_A,
  sessionId: 's1',
  branchPathHash: 'b'.repeat(64),
  coveredTurnIds: ['t1', 't2'],
  startMessageId: 'm1',
  endMessageId: 'm2',
  level: 1,
  algorithmVersion: 'compact-v1',
  summary: {
    establishedFacts: ['设定 A'],
    timelineEvents: ['第1幕'],
    openThreads: [],
    referencedEntities: [],
    styleConstraints: ['克制'],
  },
  renderedBlock: '[epoch#1]\n设定 A。',
  sourceTokensEst: 900,
  compressedTokensEst: 60,
  status: 'ready',
  createdAt: 1000,
  schemaVersion: 1,
  ...over,
})

/** 建库 + 灌一组 A 类原文（会话 + 消息），供「零改动」与「级联」两条断言用。 */
const prepareDatabase = async () => {
  const driver = createMemorySqliteDriver()
  await rootSchema.applySqliteSchema(driver)
  await driver
    .prepare(SEED_SESSION_SQL)
    .then((statement) => statement.run(['s1', '会话一', 100, 100, '{}']))
  await driver
    .prepare(SEED_SESSION_SQL)
    .then((statement) => statement.run(['s2', '会话二', 200, 200, '{}']))
  await driver
    .prepare(SEED_MESSAGE_SQL)
    .then((statement) => statement.run(['s1:u1', 'u1', 's1', 0, 'user', 100, '原文第一句', null, '{}']))
  await driver
    .prepare(SEED_MESSAGE_SQL)
    .then((statement) => statement.run(['s1:a1', 'a1', 's1', 1, 'assistant', 101, null, 'complete', '{}']))
  return driver
}

/** A 类原文表的整表快照（逐行、逐列、按稳定顺序；任何一处改动都会让字符串不等）。 */
const snapshotAClass = async (driver) => {
  const sessions = await driver.prepare('SELECT * FROM sessions ORDER BY id').then((s) => s.all())
  const messages = await driver.prepare('SELECT * FROM messages ORDER BY message_key').then((s) => s.all())
  return JSON.stringify({ sessions, messages })
}

test('S1 表按 TABLE_SCHEMAS 独立 schema_version=1 登记（purpose 非空）', () => {
  const entry = rootSchema.TABLE_SCHEMAS.find((candidate) => candidate.table === TABLE)
  assert.ok(entry, `TABLE_SCHEMAS 里没有 ${TABLE}：新增表不登记，版本演进就无从谈起`)
  assert.equal(entry.version, 1, 'C2 建表必须是独立 schema_version = 1（不与 A 类原文表的版本节奏绑定）')
  assert.ok(entry.purpose.trim().length > 0, 'purpose 不能空：下一个人要能一眼看出这张表存什么')
  assert.equal(rootSchema.tableSchemaVersion(TABLE), 1)
})

test('S2 DDL 真建出表与四条索引，且索引在写入时真的被维护', async () => {
  const driver = await prepareDatabase()
  assert.ok(driver.engine.tableNames().includes(TABLE), '建库后必须有这张表')

  const columns = [...driver.engine.columnNames(TABLE)].sort()
  assert.deepEqual(
    columns,
    [...packageSchema.SESSION_COMPACTIONS_COLUMNS].sort(),
    '根 DDL 的列与包内声明必须逐字相同（列序进 INSERT 位置参数，不许各写一份）',
  )
  for (const required of ['scope_id', 'session_id', 'branch_path_hash', 'epoch_id', 'status', 'rendered_block']) {
    assert.ok(columns.includes(required), `缺列 ${required}`)
  }

  const store = createSqliteCompactionStore({ driver, scopeId: SCOPE_A })
  await store.saveEpoch(makeEpoch())
  for (const index of packageSchema.SESSION_COMPACTIONS_INDEXES) {
    assert.ok(
      driver.engine.indexEntryCount(index.name) > 0,
      `索引 ${index.name} 没有随写入维护（建了但没用 = 注释）`,
    )
  }

  // 行级约束真的生效：status 越界必须被 CHECK 挡下（派生数据宁可写不进去，也不要写进去一个假状态）。
  await assert.rejects(
    () => store.saveEpoch(makeEpoch({ epochId: 'e-bad', status: 'bogus' })),
    /status/,
    'status 不在值域时必须失败关闭',
  )
})

test('S3 A 类原文表零改动：整套派生读写跑完，sessions/messages 快照逐字节不变', async () => {
  const driver = await prepareDatabase()
  const before = await snapshotAClass(driver)

  const store = createSqliteCompactionStore({ driver, scopeId: SCOPE_A })
  await store.saveEpoch(makeEpoch({ sessionId: 's1', epochId: 'e1', createdAt: 1000 }))
  await store.saveEpoch(makeEpoch({ sessionId: 's1', epochId: 'e2', createdAt: 2000 }))
  await store.saveEpoch(makeEpoch({ sessionId: 's2', epochId: 'e-other', createdAt: 1500 }))
  await store.listBySession(SCOPE_A, 's1')
  await store.listEvictable(SCOPE_A, ['s1'])
  await store.markSuperseded(SCOPE_A, 's1', ['e1'])
  await store.dropBySession(SCOPE_A, 's2')

  const after = await snapshotAClass(driver)
  assert.equal(after, before, 'B 类派生操作改到了 A 类原文表 —— 这条不变量破了，整个压缩方案就不成立')
})

test('S4 删会话行 → session_compactions 级联归零，且同 scope 其它会话不受影响', async () => {
  const driver = await prepareDatabase()
  assert.equal(driver.engine.foreignKeys, true, 'PRAGMA foreign_keys 必须处于 ON，否则级联只是注释')

  const store = createSqliteCompactionStore({ driver, scopeId: SCOPE_A })
  await store.saveEpoch(makeEpoch({ sessionId: 's1', epochId: 'e1', createdAt: 1000 }))
  await store.saveEpoch(makeEpoch({ sessionId: 's1', epochId: 'e2', createdAt: 2000 }))
  await store.saveEpoch(makeEpoch({ sessionId: 's2', epochId: 'e-other', createdAt: 3000 }))

  // 删 A 类会话行（这正是 `repository.deleteSession` 的那一句），派生行由外键级联清理。
  await driver.prepare('DELETE FROM sessions WHERE id = ?').then((s) => s.run(['s1']))

  assert.deepEqual(await store.listBySession(SCOPE_A, 's1'), [], '删会话后该会话的压缩纪元必须归零')
  assert.deepEqual(
    (await store.listBySession(SCOPE_A, 's2')).map((epoch) => epoch.epochId),
    ['e-other'],
    '同 scope 其它会话的派生数据一条都不许动',
  )
  // 归零是「真的没有行」，不是「读口过滤掉了」：删完再删一次的实际删除条数必须是 0。
  assert.equal(await store.dropBySession(SCOPE_A, 's1'), 0)
})

test('S5 包内表声明与根 TABLE_SCHEMAS 的登记项逐字一致', () => {
  const entry = rootSchema.TABLE_SCHEMAS.find((candidate) => candidate.table === TABLE)
  assert.deepEqual(
    { table: entry.table, version: entry.version, purpose: entry.purpose },
    {
      table: packageSchema.SESSION_COMPACTIONS_TABLE_SCHEMA.table,
      version: packageSchema.SESSION_COMPACTIONS_TABLE_SCHEMA.version,
      purpose: packageSchema.SESSION_COMPACTIONS_TABLE_SCHEMA.purpose,
    },
    '包内声明与根登记漂移了：DDL 真源在根 schema，包内只放可 import 的声明，两边必须同源同义',
  )
  assert.equal(packageSchema.SESSION_COMPACTIONS_TABLE, TABLE)
  assert.equal(packageSchema.SESSION_COMPACTIONS_SCHEMA_VERSION, 1)

  // 四条索引名必须真的出现在建库语句里（不是只写在包内声明里）。
  const statements = rootSchema.SQLITE_SCHEMA_STATEMENTS.join('\n')
  for (const index of packageSchema.SESSION_COMPACTIONS_INDEXES) {
    assert.ok(statements.includes(index.name), `建库语句里缺索引 ${index.name}`)
  }
  assert.ok(statements.includes(`CREATE TABLE IF NOT EXISTS ${TABLE}`), '建库语句里缺这张表的 DDL')
})

test('S6 session_id 单列索引三处对齐（根 DDL / 包内声明 / IDB by_session_id）', async () => {
  const SESSION_ONLY_INDEX = 'idx_session_compactions_session_only'
  const SESSION_ONLY_DDL = `CREATE INDEX IF NOT EXISTS ${SESSION_ONLY_INDEX} ON session_compactions(session_id)`

  // ① 包内声明：单列 session_id 索引必须在这里被冻结成可核对的一行。
  const declared = packageSchema.SESSION_COMPACTIONS_INDEXES.find(
    (index) => index.name === SESSION_ONLY_INDEX,
  )
  assert.ok(declared, `包内索引声明里缺 ${SESSION_ONLY_INDEX}`)
  assert.deepEqual([...declared.columns], ['session_id'], '这条索引必须是**单列** session_id')

  // ② 根 DDL 里逐字建了它（不是只写在声明里）。
  assert.ok(
    rootSchema.SQLITE_SCHEMA_STATEMENTS.includes(SESSION_ONLY_DDL),
    `根 DDL 里缺：${SESSION_ONLY_DDL}`,
  )

  // 复合索引仍在，且它的**前导列不是** session_id —— 这正是「单列索引不是重复」的理由：
  // 跨作用域串号检测走 `WHERE session_id = ?`（刻意不带 scope_id），用不上复合索引的前缀。
  const composite = packageSchema.SESSION_COMPACTIONS_INDEXES.find(
    (index) => index.name === 'idx_session_compactions_session',
  )
  assert.deepEqual([...composite.columns], ['scope_id', 'session_id'], '复合索引的前导列必须是 scope_id')

  // ③ 它真的随写入被维护（建了但没用 = 注释）。
  const driver = await prepareDatabase()
  const store = createSqliteCompactionStore({ driver, scopeId: SCOPE_A })
  await store.saveEpoch(makeEpoch())
  assert.ok(
    driver.engine.indexEntryCount(SESSION_ONLY_INDEX) > 0,
    `${SESSION_ONLY_INDEX} 没有随写入维护（跨作用域检测会退化成全表扫）`,
  )

  // ④ IDB 侧同一条：索引常量与 SQLite 对齐，且真的以 `session_id` 为 keyPath 建在 store 上。
  assert.equal(
    idbCompaction.IDB_COMPACTION_INDEXES.sessionId,
    'by_session_id',
    'IDB 的 sessionId 单列索引名漂了（SQLite/IDB 两端的串号检测要能一条条对上）',
  )
  const idbSource = await import('node:fs/promises').then((fs) =>
    fs.readFile('packages/infrastructure/src/storage/idb/compactionStore.ts', 'utf8'),
  )
  assert.ok(
    idbSource.includes('store.createIndex(IDB_COMPACTION_INDEXES.sessionId, \'session_id\')'),
    'IDB 建库时必须真的以 session_id 为 keyPath 建 by_session_id（声明了不建 = 每次全表扫）',
  )
})

test('S7 assertEpochShape 与 DDL 同口径：schemaVersion=0 拒绝，coveredTurnIds/summary 写前校验', async () => {
  const { assertEpochShape, compactionRowOf } = shared

  // 合法的能过（正对照：别把闸门写成「一律拒绝」）。
  assert.doesNotThrow(() => assertEpochShape(makeEpoch()), 'schemaVersion=1 的完整纪元必须通过')

  // ① schemaVersion 下界是 1（契约 `COMPACTION_SCHEMA_VERSION = 1`，0 不是合法的老版本）。
  assert.throws(
    () => assertEpochShape(makeEpoch({ schemaVersion: 0 })),
    (error) => {
      assert.match(String(error?.message), /schemaVersion/, '错误信息必须点名字段')
      return true
    },
    'schemaVersion=0 必须被写路径拒绝（DDL 是 CHECK (schema_version >= 1)，两处不许不对称）',
  )
  assert.throws(() => assertEpochShape(makeEpoch({ schemaVersion: 1.5 })), /schemaVersion/)

  // ② `coveredTurnIds` 的元素类型在写路径就校验（此前只在读路径的 epochOfRow 校验）。
  assert.throws(
    () => compactionRowOf(makeEpoch({ coveredTurnIds: ['t1', 42] })),
    /coveredTurnIds/,
    '数组里混进非字符串必须在落盘前拒绝',
  )

  // ③ `summary` 的结构在写路径就校验（五个键一个不缺、referencedEntities 元素是字符串三元组）。
  assert.throws(
    () => compactionRowOf(makeEpoch({ summary: { ...makeEpoch().summary, referencedEntities: [{ id: 'x' }] } })),
    /summary/,
    'referencedEntities 元素缺 label/note 必须在落盘前拒绝',
  )
  assert.throws(
    () => compactionRowOf(makeEpoch({ summary: { establishedFacts: ['只有这一个键'] } })),
    /summary/,
    'summary 缺键必须在落盘前拒绝',
  )

  // ④ 写路径的拒绝要真的拦在存储口上：store.saveEpoch 必须抛，且一行不落。
  const driver = await prepareDatabase()
  const store = createSqliteCompactionStore({ driver, scopeId: SCOPE_A })
  await assert.rejects(
    () => store.saveEpoch(makeEpoch({ schemaVersion: 0 })),
    /schemaVersion/,
    'SQLite 端口也必须拒绝 schemaVersion=0（不能靠 DDL 的 CHECK 兜：错误码会变成约束违例）',
  )
  assert.equal(driver.engine.indexEntryCount('idx_session_compactions_session_only'), 0)
})
