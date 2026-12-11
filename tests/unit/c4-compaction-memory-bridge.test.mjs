// [layer: unit | 依赖: 无（纯桥接 + 内存假仓储，不装 RN、不启设备、不联网） | 耗时: <5s]
// C4 / M5：用户纠偏 → **A 类显式记忆**（F11 `session_memory`）的真实落盘桥接。
//
// 覆盖的断言（每条对应一个真实的失效模式）：
//   1. 写一次就能反查到 pinnedKeys / pinnedSections / entries，且落的是**现有** `session_memory` 行
//      （`session_id` + `memory_key` 复合主键、`derived_summary = null`、`schema_version` 取登记值）；
//   2. 同一 `idempotencyKey` 写两次只产生一行，且第二次不读时钟、不改 `updated_at`（幂等）；
//   3. 同一幂等键带不同内容 → `idempotency-conflict`（同一个键不许承载两种改写）；
//   4. 不同 scopeId → `cross-scope`，写入与反查两侧都拦，且**一行都不写**（不做过滤）；
//   5. 写入失败 → 原错误**向上冒泡**（不被吞），库里不留半条；
//   6. 指令上的 pinned 与 entries 对不上 → `instruction-invalid`（保护落点必须先钉住）；
//   7. 两个会话互不串；坏行（不是合法 JSON）→ `corrupt-pin-row`；
//   8. **源码自检**：`compactionMemoryBridge.ts` 剥掉注释后不含 `session_compactions` / `saveEpoch` /
//      `patchSummary`，并附**负向对照**证明扫描器有区分力（代码里出现时抓得住）；
//   9. **本地化守卫**（第四批断言，针对「apps/mobile 不许跨包相对 import 仓库根 src/」这条门禁）：
//      `compactionMemoryRow.ts` 的表名 / schema 版本与真源逐字相等、桥接里不再出现
//      `src/features/memory`、同一判据对旧 import 行有区分力、行校验严格度与真源逐字一致。
//      为什么这几条必须和那份副本一起存在：没有守卫的复制粘贴就是第二份无守护的真源，漂移永远看不见。
//
// fake 仓储写在**本文件内部**（不进 `packages/testing/src/fakes/`：那是 M4 的写域）。
//
//   node --test tests/unit/c4-compaction-memory-bridge.test.mjs
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { test } from 'node:test'

import { ROOT, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const bridgeModule = await loadTsModule('apps/mobile/src/shell/adapters/compactionMemoryBridge.ts')
const correction = await loadTsModule('apps/mobile/src/presentation/chat/compactionCorrection.ts')
const memory = await loadTsModule('src/features/memory/index.ts')

// 本地副本：apps/mobile 不能跨包相对 import 仓库根 features/memory，所以那份行契约有一份本包内的副本。
// 它与真源的一致性不靠自觉，靠本文件末尾的守卫断言钉住（源码字面量 + 行为逐字比对）。
const rowContract = await loadTsModule('apps/mobile/src/shell/adapters/compactionMemoryRow.ts')

const { COMPACTION_PIN_KEY_PREFIX, createCompactionMemoryBridge, createSqlSessionMemoryPinStore } = bridgeModule
const { buildCorrectionInstruction } = correction

const BRIDGE_SOURCE = path.join(ROOT, 'apps/mobile/src/shell/adapters/compactionMemoryBridge.ts')

/** 一枚只读纪元：纠偏只从它身上取 scopeId / sessionId / branchPathHash / epochId 四个作用域字段 */
const makeEpoch = (overrides = {}) => ({
  epochId: 'epoch-0001',
  scopeId: 'scope-a',
  sessionId: 'sess-1',
  branchPathHash: 'a'.repeat(64),
  ...overrides,
})

const EDITS = [
  { section: 'establishedFacts', text: '沈砚是旧宅的主人' },
  { section: 'timelineEvents', text: '第三夜雨停后他第一次下到地窖' },
  { section: 'establishedFacts', text: '碑文只能用朱砂抄录' },
]

const makeInstruction = (overrides = {}) => buildCorrectionInstruction({ epoch: makeEpoch(overrides), edits: EDITS })

/**
 * `SessionMemoryPinStorePort` 的内存实现。
 * 只用 `(session_id, memory_key)` 复合主键 + 六个列 —— 与真表的行形状逐列一致，
 * 所以「写进去的是不是那张表的口径」在这里就能断言，不需要起 SQLite。
 */
const createFakePinStore = ({ failOnRead, failOnPut } = {}) => {
  /** sessionId → Map(memoryKey → row) */
  const rows = new Map()
  const calls = []
  const bucket = (sessionId) => {
    let map = rows.get(sessionId)
    if (map === undefined) {
      map = new Map()
      rows.set(sessionId, map)
    }
    return map
  }
  return {
    calls,
    countRows: () => [...rows.values()].reduce((sum, map) => sum + map.size, 0),
    async read(sessionId, memoryKey) {
      calls.push({ op: 'read', sessionId, memoryKey })
      if (failOnRead !== undefined) {
        throw failOnRead
      }
      return bucket(sessionId).get(memoryKey)
    },
    async listByPrefix(sessionId, keyPrefix) {
      calls.push({ op: 'listByPrefix', sessionId, keyPrefix })
      if (failOnRead !== undefined) {
        throw failOnRead
      }
      return [...bucket(sessionId).values()]
        .filter((row) => row.memory_key.startsWith(keyPrefix))
        .sort((left, right) => (left.memory_key < right.memory_key ? -1 : left.memory_key > right.memory_key ? 1 : 0))
    },
    async put(row) {
      calls.push({ op: 'put', sessionId: row.session_id, memoryKey: row.memory_key, row })
      if (failOnPut !== undefined) {
        throw failOnPut
      }
      bucket(row.session_id).set(row.memory_key, row)
    },
    async transaction(work) {
      calls.push({ op: 'transaction' })
      return work()
    },
  }
}

/** 桥接 + 可改的当前 scope + 可数的时钟（`now()` 调了几次本身就是一条断言） */
const makeBridge = ({ store, scopeId = 'scope-a', nowMs = 1700000000000 } = {}) => {
  const scope = { value: scopeId }
  const clock = { value: nowMs, calls: 0 }
  const bridge = createCompactionMemoryBridge({
    store,
    readScopeId: () => scope.value,
    now: () => {
      clock.calls += 1
      return clock.value
    },
  })
  return { bridge, scope, clock }
}

const errorCodeIs = (code) => (error) => {
  assert.equal(error.name, 'CompactionMemoryBridgeError')
  assert.equal(error.code, code)
  return true
}

test('写一次 → 能反查到 pinnedKeys / pinnedSections / entries，且落的是现有 session_memory 行', async () => {
  const store = createFakePinStore()
  const { bridge, clock } = makeBridge({ store })
  const instruction = makeInstruction()

  await bridge.writeUserSetting(instruction)

  const snapshot = await bridge.readPinnedFor('scope-a', 'sess-1')
  assert.deepEqual(snapshot.pinnedKeys, [...instruction.pinnedKeys])
  assert.deepEqual(snapshot.pinnedSections, ['establishedFacts', 'timelineEvents'])
  assert.deepEqual(snapshot.entries, EDITS)
  assert.equal(snapshot.scopeId, 'scope-a')
  assert.equal(snapshot.sessionId, 'sess-1')

  // 行形状 = `session_memory` 的六列（没有新表、没有新列）
  const rows = await store.listByPrefix('sess-1', COMPACTION_PIN_KEY_PREFIX)
  assert.equal(rows.length, 1)
  const row = rows[0]
  assert.deepEqual(Object.keys(row).sort(), [
    'content',
    'derived_summary',
    'memory_key',
    'schema_version',
    'session_id',
    'updated_at',
  ])
  assert.equal(row.session_id, 'sess-1')
  assert.equal(row.memory_key, `compaction-pin:v1:${instruction.idempotencyKey}`)
  assert.equal(row.derived_summary, null)
  assert.equal(row.updated_at, 1700000000000)
  assert.equal(clock.calls, 1)
  assert.equal(row.schema_version, memory.SESSION_MEMORY_SCHEMA_VERSION)

  // pinned 两个列表真的进了 content（否则 M3 的 Pin 保护拿不到数据）
  const payload = JSON.parse(row.content)
  assert.equal(payload.kind, 'compaction-user-pin')
  assert.equal(payload.schemaVersion, 1)
  assert.deepEqual(payload.pinnedKeys, [...instruction.pinnedKeys])
  assert.deepEqual(payload.pinnedSections, ['establishedFacts', 'timelineEvents'])
  assert.deepEqual(payload.entries, EDITS)
  assert.equal(payload.sourceEpochId, 'epoch-0001')
  assert.equal(payload.writtenAtMs, 1700000000000)
})

test('同一 idempotencyKey 写两次 → 只产生一条记忆，且不刷新 updated_at / 不读时钟', async () => {
  const store = createFakePinStore()
  const { bridge, clock } = makeBridge({ store })
  const instruction = makeInstruction()

  await bridge.writeUserSetting(instruction)
  const firstUpdatedAt = (await store.listByPrefix('sess-1', COMPACTION_PIN_KEY_PREFIX))[0].updated_at

  clock.value = 1800000000000 // 第二次即使时钟变了也不许写新时间戳
  await bridge.writeUserSetting(instruction)

  assert.equal(store.countRows(), 1)
  assert.equal(store.calls.filter((call) => call.op === 'put').length, 1)
  assert.equal(clock.calls, 1)
  const rows = await store.listByPrefix('sess-1', COMPACTION_PIN_KEY_PREFIX)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].updated_at, firstUpdatedAt)
})

test('同一幂等键带不同内容 → idempotency-conflict（同一个键不许承载两种改写）', async () => {
  const store = createFakePinStore()
  const { bridge } = makeBridge({ store })

  await bridge.writeUserSetting(
    buildCorrectionInstruction({
      epoch: makeEpoch(),
      edits: [{ section: 'establishedFacts', text: '沈砚是旧宅的主人' }],
      idempotencyKey: 'k-fixed',
    }),
  )
  await assert.rejects(
    () =>
      bridge.writeUserSetting(
        buildCorrectionInstruction({
          epoch: makeEpoch(),
          edits: [{ section: 'establishedFacts', text: '沈砚只是借住在这里' }],
          idempotencyKey: 'k-fixed',
        }),
      ),
    errorCodeIs('idempotency-conflict'),
  )
  assert.equal(store.countRows(), 1)
})

test('不同 scopeId → 抛 cross-scope，且一行都不写（写侧与读侧都拦）', async () => {
  const store = createFakePinStore()
  const { bridge } = makeBridge({ store, scopeId: 'scope-a' })
  const foreign = makeInstruction({ scopeId: 'scope-b' })

  await assert.rejects(() => bridge.writeUserSetting(foreign), errorCodeIs('cross-scope'))
  assert.equal(store.countRows(), 0)
  assert.equal(store.calls.filter((call) => call.op === 'put').length, 0)

  // 读侧同一口径：不能靠「过滤」把串号洗成「这里没有固化内容」
  await assert.rejects(() => bridge.readPinnedFor('scope-b', 'sess-1'), errorCodeIs('cross-scope'))

  // 拿不到活动 scope（未登录）→ scope-required，不降级成「无作用域写入」
  const anonymous = makeBridge({ store, scopeId: '' })
  await assert.rejects(() => anonymous.bridge.writeUserSetting(makeInstruction()), errorCodeIs('scope-required'))
  assert.equal(store.countRows(), 0)
})

test('写入失败 → 错误向上冒泡（不被吞），库里不留半条', async () => {
  const boom = new Error('session_memory 写入失败：磁盘已满')
  const store = createFakePinStore({ failOnPut: boom })
  const { bridge } = makeBridge({ store })

  await assert.rejects(
    () => bridge.writeUserSetting(makeInstruction()),
    (error) => {
      // 必须是**同一个**错误对象：换成别的错误或吞掉都等于「把没写进去说成写进去了」
      assert.equal(error, boom)
      return true
    },
  )
  const snapshot = await bridge.readPinnedFor('scope-a', 'sess-1')
  assert.deepEqual(snapshot.pinnedKeys, [])
  assert.deepEqual(snapshot.entries, [])
})

test('指令上的 pinned 与 entries 对不上 → instruction-invalid（Pin 保护落点必须先钉住）', async () => {
  const store = createFakePinStore()
  const { bridge } = makeBridge({ store })
  const instruction = makeInstruction()

  // 少报一段 → 整段接管的保护会漏，必须拒绝而不是「按指令上写的存」
  await assert.rejects(
    () => bridge.writeUserSetting({ ...instruction, pinnedSections: ['establishedFacts'] }),
    errorCodeIs('instruction-invalid'),
  )
  // 捏造一条 pinnedKey → 保护会落在不存在的条目上
  await assert.rejects(
    () => bridge.writeUserSetting({ ...instruction, pinnedKeys: ['establishedFacts:deadbeef'] }),
    errorCodeIs('instruction-invalid'),
  )
  // 空 entries → 会写一条「用户设定：空」并把段落标记成被接管
  await assert.rejects(
    () => bridge.writeUserSetting({ ...instruction, entries: [], pinnedKeys: [], pinnedSections: [] }),
    errorCodeIs('instruction-invalid'),
  )
  assert.equal(store.countRows(), 0)
})

test('两个会话互不串；坏行 → corrupt-pin-row（不返回半个 Pin 集合）', async () => {
  const store = createFakePinStore()
  const { bridge } = makeBridge({ store })

  await bridge.writeUserSetting(
    buildCorrectionInstruction({ epoch: makeEpoch(), edits: [{ section: 'openThreads', text: '他还没打开那封信' }] }),
  )
  await bridge.writeUserSetting(
    buildCorrectionInstruction({
      epoch: makeEpoch({ sessionId: 'sess-2' }),
      edits: [{ section: 'styleConstraints', text: '全程用第三人称' }],
    }),
  )

  const first = await bridge.readPinnedFor('scope-a', 'sess-1')
  const second = await bridge.readPinnedFor('scope-a', 'sess-2')
  assert.deepEqual(first.pinnedSections, ['openThreads'])
  assert.deepEqual(second.pinnedSections, ['styleConstraints'])
  assert.deepEqual(second.pinnedKeys, ['styleConstraints:' + second.pinnedKeys[0].split(':')[1]])

  // 手塞一条坏行（不是合法 JSON）：读回来必须报损坏，不能当成「这个会话没有固化内容」
  await store.put({
    session_id: 'sess-1',
    memory_key: `${COMPACTION_PIN_KEY_PREFIX}broken`,
    content: 'not-json',
    derived_summary: null,
    updated_at: 1700000000001,
    schema_version: 1,
  })
  await assert.rejects(() => bridge.readPinnedFor('scope-a', 'sess-1'), errorCodeIs('corrupt-pin-row'))
})

test('写入目标是现有 session_memory：SQL 适配器只打这一张表、前缀区间正确', async () => {
  const statements = []
  const executor = {
    exec: async (sql, params) => {
      statements.push({ kind: 'exec', sql, params })
    },
    query: async (sql, params) => {
      statements.push({ kind: 'query', sql, params })
      return []
    },
  }
  // 复用 features/memory 的登记值：表名与 schema 版本都不在这里另起一份
  assert.equal(memory.SESSION_MEMORY_TABLE, 'session_memory')

  const store = createSqlSessionMemoryPinStore(executor)
  const { bridge } = makeBridge({ store })
  const instruction = makeInstruction()
  await bridge.writeUserSetting(instruction)

  const insert = statements.find((statement) => statement.sql.startsWith('INSERT OR REPLACE INTO'))
  assert.ok(insert !== undefined, '应当走 INSERT OR REPLACE')
  assert.ok(insert.sql.includes(`INTO ${memory.SESSION_MEMORY_TABLE} (`))
  assert.ok(insert.sql.includes('(session_id, memory_key, content, derived_summary, updated_at, schema_version)'))
  assert.equal(insert.params[0], 'sess-1')
  assert.equal(insert.params[1], `compaction-pin:v1:${instruction.idempotencyKey}`)
  assert.equal(insert.params[3], null)
  assert.equal(insert.params[4], 1700000000000)
  assert.equal(insert.params[5], memory.SESSION_MEMORY_SCHEMA_VERSION)

  await bridge.readPinnedFor('scope-a', 'sess-1')
  const select = statements.find(
    (statement) => statement.sql.includes('FROM session_memory') && statement.sql.includes('memory_key >='),
  )
  assert.ok(select !== undefined, '反查应当走同一张表的前缀区间查询')
  // 前缀区间：`compaction-pin:v1:` ≤ memory_key < `compaction-pin:v1;`（不用 LIKE，免去 %/_ 转义）
  assert.deepEqual(select.params, ['sess-1', 'compaction-pin:v1:', 'compaction-pin:v1;'])
})

// ─────────────────────────── 源码自检 ───────────────────────────

/** 剥掉块注释与行注释（自检只看**代码**，注释里解释「为什么不写派生」是允许的） */
const stripComments = (source) =>
  source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map((line) => {
      const at = line.indexOf('//')
      return at === -1 ? line : line.slice(0, at)
    })
    .join('\n')

test('源码自检：桥接里没有写派生纪元的任何入口（剥注释后逐词核对）', async () => {
  const source = await readFile(BRIDGE_SOURCE, 'utf8')
  const code = stripComments(source)

  // 正向对照：确实读到了被测文件，且核心实现就在里面
  assert.ok(code.includes('createCompactionMemoryBridge'))
  assert.ok(code.includes('writeUserSetting'))
  assert.ok(code.includes('INSERT OR REPLACE INTO'))

  for (const token of ['session_compactions', 'saveEpoch', 'patchSummary']) {
    assert.equal(code.includes(token), false, `桥接代码里不许出现 ${token}（A 类纠偏只落 session_memory）`)
    // 连注释里也不出现：靠「不写」而不是靠注释解释来通过自检
    assert.equal(source.includes(token), false, `桥接全文（含注释）也不应出现 ${token}`)
  }

  // 负向对照：同一个扫描器对**代码里**的这三个词是有区分力的（不是恒真断言）
  const canary = 'await store.saveEpoch(epoch)\nstore.patchSummary(id)\nFROM session_compactions'
  for (const token of ['session_compactions', 'saveEpoch', 'patchSummary']) {
    assert.equal(stripComments(canary).includes(token), true)
  }
  // 而注释里的出现会被剥掉
  assert.equal(stripComments('// saveEpoch 不在本文件\nconst x = 1').includes('saveEpoch'), false)
})

// ─────────────────── 本地化守卫：副本与真源必须逐字一致 ───────────────────
//
// 背景：`apps/mobile` 是包，包内相对路径不许逃出包根（门禁 `MONO-CROSS-PKG-REL`，棘轮口径
// 「既有债务冻结、新增一条就红」）。原来桥接用 `../../../../../src/features/memory/index.js`
// 拿四个东西（表名 / schema 版本 / 行类型 / 行校验），这一条就是新增债务。
// 消法只能是改代码（脚本里写着「新增越界请改代码，不要加豁免」），于是把这四个东西本地化到
// `apps/mobile/src/shell/adapters/compactionMemoryRow.ts`。
// 本地化之后唯一的风险是**漂移**（真源改了、副本没跟上），所以下面四条断言就是这份副本的守护。

const ROW_SOURCE = path.join(ROOT, 'apps/mobile/src/shell/adapters/compactionMemoryRow.ts')
const TRUTH_DERIVED_STORE = path.join(ROOT, 'src/features/memory/infrastructure/derivedStore.ts')

/**
 * 「是否跨包相对 import 到仓库根 src/ 的记忆模块」的唯一判据。
 * 正向用例（本文件干净）与负向对照（旧写法必须被抓）用的是**同一个**判据 ——
 * 两条分开写两个正则，就会出现「都通过但什么也没保证」的假绿。
 */
const reachesRootSrcMemory = (source) => source.includes('src/features/memory')

/** 从源码里抽 `export const NAME = <右值>` 的字面量；抽不到直接失败，不静默返回空串（否则比对恒真） */
const extractConstLiteral = (source, name) => {
  const match = new RegExp(`export const ${name} = ([^\\n]+)`).exec(source)
  assert.ok(match !== null, `没能从源码里抽出 ${name} 的声明`)
  return match[1].trim()
}

test('本地化常量与真源逐字一致（源码字面量 + 运行期取值，双口径）', async () => {
  const truthSource = await readFile(TRUTH_DERIVED_STORE, 'utf8')
  const localSource = await readFile(ROW_SOURCE, 'utf8')

  // ① 源码字面量：两边各抽一次再比 —— 不是拿本地常量跟自己比（那种比法永远为真）
  assert.equal(
    extractConstLiteral(localSource, 'SESSION_MEMORY_TABLE'),
    extractConstLiteral(truthSource, 'SESSION_MEMORY_TABLE'),
    '表名字面量必须与真源逐字相等：真源改表名时这份副本必须同一轮跟上',
  )
  assert.equal(
    extractConstLiteral(localSource, 'SESSION_MEMORY_SCHEMA_VERSION'),
    extractConstLiteral(truthSource, 'SESSION_MEMORY_SCHEMA_VERSION'),
    'schema 版本数值必须与真源逐字相等：落后一版就会把新行写成旧版本',
  )

  // ② 运行期取值：两个模块各自加载一次，值也必须相等（防止转义 / 计算式写法绕过上面的正则）
  assert.equal(rowContract.SESSION_MEMORY_TABLE, memory.SESSION_MEMORY_TABLE)
  assert.equal(rowContract.SESSION_MEMORY_SCHEMA_VERSION, memory.SESSION_MEMORY_SCHEMA_VERSION)
})

test('桥接不再跨包 import 仓库根 src/：本地副本取代了 ../../../../../src/features/memory', async () => {
  const bridgeSource = await readFile(BRIDGE_SOURCE, 'utf8')
  const rowSource = await readFile(ROW_SOURCE, 'utf8')

  // 正向对照：先证明确实读到了被测文件，否则下面那句「不含」是恒真的假绿
  assert.ok(bridgeSource.includes("from './compactionMemoryRow.js'"), '桥接应当改从同目录的本地副本 import')
  assert.ok(rowSource.includes('export const SESSION_MEMORY_TABLE'), '本地副本应当自己定义表名常量')

  assert.equal(
    reachesRootSrcMemory(bridgeSource),
    false,
    'compactionMemoryBridge.ts 里不许再出现 src/features/memory（门禁 MONO-CROSS-PKG-REL）',
  )
  assert.equal(reachesRootSrcMemory(rowSource), false, '本地副本里同样不许出现 src/features/memory')
})

test('负向对照：同一个判据对改动前的旧 import 行有区分力（不是恒真断言）', () => {
  // 改动前 `compactionMemoryBridge.ts:90` 那一行的原样拷贝 —— 判据必须抓得住它
  const oldImportLine = "} from '../../../../../src/features/memory/index.js'"
  assert.equal(reachesRootSrcMemory(oldImportLine), true, '旧写法必须被抓出，否则「现在干净」没有意义')
  // 改动后的同包内相对路径：不该被抓
  assert.equal(reachesRootSrcMemory("} from './compactionMemoryRow.js'"), false)
  // 注释里提到模块名（不带 src/ 前缀）不该被判为越界：判据看的是 import 路径这个字符串
  assert.equal(reachesRootSrcMemory('// 这四个东西的真源在仓库根的 features/memory 模块'), false)
})

/** 把「成功 / 抛错」拍成可逐字比较的形状：错误身份用 name + code + message 三元组，不只看抛没抛 */
const capture = (work) => {
  try {
    return { ok: true, value: work() }
  } catch (error) {
    return { ok: false, name: error.name, code: error.code, message: error.message }
  }
}

const GOOD_ROW = {
  session_id: 'sess-1',
  memory_key: 'compaction-pin:v1:k1',
  content: '{"kind":"compaction-user-pin"}',
  derived_summary: null,
  updated_at: 1700000000000,
  schema_version: 1,
}

/**
 * 行样本矩阵：完整行 / 驼峰行 / 各种缺列 / 类型错 / 串号 / 整行不是对象。
 * 覆盖「缺列即抛、串号即抛、类型错即抛」三类严格度，任何一类被本地实现放宽，比对就会红。
 */
const ROW_FIXTURES = [
  ['完整蛇形行', GOOD_ROW],
  ['驼峰行（旧 IDB 形态）', { sessionId: 'sess-1', memoryKey: 'k1', content: 'c', derivedSummary: '摘要', updatedAtMs: 1 }],
  ['缺 content', { ...GOOD_ROW, content: undefined }],
  ['缺 memory_key', { ...GOOD_ROW, memory_key: undefined }],
  ['content 不是字符串', { ...GOOD_ROW, content: 42 }],
  ['updated_at 是字符串', { ...GOOD_ROW, updated_at: '1700000000000' }],
  ['updated_at 是 NaN', { ...GOOD_ROW, updated_at: Number.NaN }],
  ['derived_summary 类型不对', { ...GOOD_ROW, derived_summary: 7 }],
  ['串号行（session_id 是别人）', { ...GOOD_ROW, session_id: 'sess-2' }],
  ['整行不是对象', 'not-a-row'],
]

test('本地行校验不放宽：同一批行样本的成功结果 / 错误 name+code+message 与真源逐字一致', () => {
  for (const [label, row] of ROW_FIXTURES) {
    const local = capture(() => rowContract.fromSessionMemoryRow(row, 'sess-1'))
    const truth = capture(() => memory.fromSessionMemoryRow(row, 'sess-1'))
    assert.deepEqual(local, truth, `行样本「${label}」上与真源行为不一致（本地实现比真源松就是埋了一个漂移点）`)
  }

  // 空会话 id：两个实现都必须 fail-closed（没有会话就没有「按会话隔离」可言）
  const localBlank = capture(() => rowContract.fromSessionMemoryRow(GOOD_ROW, '   '))
  assert.deepEqual(localBlank, capture(() => memory.fromSessionMemoryRow(GOOD_ROW, '   ')))
  assert.equal(localBlank.code, 'session-id-required')

  // 反向对照：这批样本不是「全都抛错所以看起来一样」—— 完整行两个实现都必须成功且字段一致
  const accepted = capture(() => rowContract.fromSessionMemoryRow(GOOD_ROW, 'sess-1'))
  assert.equal(accepted.ok, true)
  assert.deepEqual(accepted.value, {
    sessionId: 'sess-1',
    key: 'compaction-pin:v1:k1',
    content: '{"kind":"compaction-user-pin"}',
    derivedSummary: null,
    updatedAtMs: 1700000000000,
  })
})
