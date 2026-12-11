// [layer: unit | 依赖: 内存 SQL 替身（真事务 / 真约束 / 回滚恢复整库快照）| 耗时: <10s]
//
// S04：SQLite 事务与 revision 一致性。
//
// 审查指出的缺陷：`revision.ts` 里 `revision+1` 原本是**事务外的独立写**，而且下发在业务 SQL **之前**。
// 于是有并发窗口 —— 计数器先涨、业务写入随后失败/未完成/整笔回滚，数据没变而 revision 变了，
// 快照据此判「无变化」，把撕裂的数据当成稳定的一代落盘。
//
// 修法：`BEGIN → 业务 SQL → outbox/journal → revision+1 → COMMIT`，任一步失败连 revision 一起回滚。
// 本文件逐条钉住这件事，每条都对着一个具体的失效模式：
//   1. 插入 / 原地更新 / 附件替换 / 分支修改 / 删除 都被感知，且**一个事务只记一次**；
//   2. 顺序：业务 SQL 在前、revision 自增在后，两句都在**同一个** BEGIN…COMMIT 之间；
//   3. 事务抛错 ⇒ 数据与 revision 一起回滚（没写进库的写入不许涨计数）；
//   4. **提交前失败** ⇒ 已经执行过的 revision+1 跟着业务写一起回滚（这就是审查说的那个洞）；
//   5. 事务外写（`exec` / `prepare().run()`）缺省策略 = 自动包事务，计数同事务；
//   6. 事务外写 `reject` 策略 = 抛 `state-transaction`（message 带 `outside-transaction-write`）且零写入；
//   7. 并发两笔写不产生 revision 落后；
//   8. 一致性读事务里 revision 与数据同属一代，且读不推进 revision；
//   9. 事务内重入复用当前事务对象，不嵌套（一个 BEGIN、一次 bump）；
//  10. 绕过包装驱动写原始连接被门禁当场拒绝。
//
// 结论边界：内存替身能证明的是**事务语义与计数时机**；真机 SQLite（`expo-sqlite` 排他事务、
// WAL 下的并发、跨连接 `data_version`）仍需在 Expo 上跑一遍 —— 本文件不替代真机证据。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/s04-txn-revision.test.mjs
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const { createMemorySqliteDriver } = await loadTsModule('packages/infrastructure/src/storage/sqlite/memoryDriver.ts')
const { applySqliteSchema } = await loadTsModule('packages/infrastructure/src/storage/sqlite/dbSchema.ts')
const { isSqliteError } = await loadTsModule('packages/infrastructure/src/storage/sqlite/driver.ts')
const { createRevisionStore, OUTSIDE_TRANSACTION_WRITE } = await loadTsModule(
  'packages/infrastructure/src/storage/revision.ts',
)
const { createMobileSessionStore } = await loadTsModule('apps/mobile/src/shell/adapters/sessionStore.ts')

const NOW = 1_700_000_000_000
const sha256Hex = async (bytes) => createHash('sha256').update(Buffer.from(bytes)).digest('hex')

const INSERT_SETTING =
  'INSERT INTO settings (key, value, is_default, updated_at, schema_version) VALUES (?, ?, ?, ?, ?)'
const SELECT_KEYS = 'SELECT key FROM settings ORDER BY key ASC'

// ───────────────────────────────────────────────────────── 夹具

const sessionOf = (id, files = []) => ({
  id,
  title: `会话 ${id}`,
  createdAt: NOW - 10,
  updatedAt: NOW - 5,
  rootMessageId: `${id}-m1`,
  messages: [
    {
      id: `${id}-m1`,
      role: 'user',
      content: '你好',
      createdAt: NOW - 9,
      parentId: null,
      files,
    },
    {
      id: `${id}-m2`,
      role: 'assistant',
      createdAt: NOW - 8,
      parentId: `${id}-m1`,
      model: null,
      prefix: false,
      status: 'done',
      blocks: [{ type: 'text', text: '回答' }],
    },
  ],
})

const fileOf = (id) => ({
  id,
  serverId: '',
  name: `${id}.txt`,
  size: 12,
  isImage: false,
  mimeType: 'text/plain',
})

/** 真 schema + 内存替身；`revision` 表由 `createRevisionStore().ensure()` 建（不在 schema.ts 里）。 */
const openDb = async ({ outsideTransaction } = {}) => {
  const memory = createMemorySqliteDriver()
  await applySqliteSchema(memory)
  const revision = createRevisionStore({
    driver: memory,
    ...(outsideTransaction === undefined ? {} : { outsideTransaction }),
  })
  await revision.ensure()
  const sessionStore = createMobileSessionStore(revision.driver, { now: () => NOW, hasher: sha256Hex })
  return { memory, revision, driver: revision.driver, sessionStore }
}

const revisionValue = async (revision) => Number((await revision.read()).split('|')[0])

const keysOf = async (scope) => {
  const statement = await scope.prepare(SELECT_KEYS)
  return (await statement.all([])).map((row) => row.key)
}

/**
 * 记录型驱动：把「事务边界」和「事务体内每条语句」都记下来。
 *
 * 为什么连事务体都要包：被测包装器会把事务句柄**原样**交给业务体（`scope.prepare(...)` 直接落到
 * 内层 scope 上），只包最外层 `transaction()` 是看不见体内语句的 —— 那样「bump 在业务 SQL 之后」
 * 这条就断言不了。所以这里在事务回调里把驱动给的 scope 再包一层。
 */
const createRecorder = (inner) => {
  const events = []
  const countOf = (kind) => events.filter((event) => event.kind === kind).length
  const wrapStatement = (statement, sql) => ({
    sql,
    run: async (params) => {
      events.push({ kind: 'run', sql })
      return statement.run(params)
    },
    all: async (params) => {
      events.push({ kind: 'all', sql })
      return statement.all(params)
    },
    get: async (params) => {
      events.push({ kind: 'get', sql })
      return statement.get(params)
    },
  })
  const driver = {
    exec: async (sql) => {
      events.push({ kind: 'exec', sql })
      return inner.exec(sql)
    },
    prepare: async (sql) => {
      events.push({ kind: 'prepare', sql })
      return wrapStatement(await inner.prepare(sql), sql)
    },
    transaction: async (work) =>
      inner.transaction(async (tx) => {
        events.push({ kind: 'begin' })
        const scope = {
          exec: async (sql) => {
            events.push({ kind: 'exec', sql })
            return tx.exec(sql)
          },
          prepare: async (sql) => {
            events.push({ kind: 'prepare', sql })
            return wrapStatement(await tx.prepare(sql), sql)
          },
        }
        try {
          const value = await work(scope)
          events.push({ kind: 'body-end' })
          return value
        } catch (error) {
          events.push({ kind: 'rollback' })
          throw error
        }
      }),
    close: () => inner.close(),
  }
  return { driver, events, countOf }
}

/** 从 BEGIN 到 body-end 之间的语句（按执行顺序）。 */
const statementsInBody = (events) => {
  const begin = events.findIndex((event) => event.kind === 'begin')
  const end = events.findIndex((event, index) => index > begin && event.kind === 'body-end')
  assert.ok(begin >= 0 && end > begin, `必须恰好有一段事务体：${JSON.stringify(events.map((e) => e.kind))}`)
  return events
    .slice(begin + 1, end)
    .filter((event) => ['run', 'exec', 'all', 'get'].includes(event.kind))
}

// ───────────────────────────────────────────────────────── 1. 覆盖：五类写入都被感知

test('S04-1 插入 / 原地更新 / 附件替换 / 分支修改 / 删除 都被 revision 感知（一个事务只记一次）', async () => {
  const db = await openDb()
  const baseline = await revisionValue(db.revision)
  assert.equal(baseline, 0, '空库起点必须是 0（不编一个初始值顶上）')

  // ① 插入（会话仓储的真实写入路径）
  await db.sessionStore.saveSession(sessionOf('s-1', [fileOf('att-1')]))
  const afterInsert = await revisionValue(db.revision)
  assert.equal(afterInsert, baseline + 1, '插入必须让 revision +1，且一笔事务只记一次')

  // ② 原地更新：只改标题，不动任何时间戳列（旧判据在这里完全失灵）
  await db.sessionStore.renameSession('s-1', '改过的标题')
  const afterRename = await revisionValue(db.revision)
  assert.equal(afterRename, afterInsert + 1, '原地更新（不改时间戳）必须让 revision 递增')

  // ③ 附件替换：同一个会话换一份附件（旧 meta 被清理、新 meta 写入）
  await db.sessionStore.saveSession(sessionOf('s-1', [fileOf('att-2')]))
  const afterReplace = await revisionValue(db.revision)
  assert.equal(afterReplace, afterRename + 1, '附件替换必须让 revision 递增')
  const metaIds = (await (await db.driver.prepare('SELECT id FROM attachment_meta ORDER BY id ASC')).all([])).map(
    (row) => row.id,
  )
  assert.deepEqual(metaIds, ['att-2'], '附件替换必须真的换掉：旧 meta 被清、新 meta 在')

  // ④ 分支修改：只回填分支点一列（会话级分支，W14-08）
  await db.driver.transaction(async (scope) => {
    const statement = await scope.prepare('UPDATE sessions SET branch_of_message_id = ? WHERE id = ?')
    const result = await statement.run(['s-1-m2', 's-1'])
    assert.equal(result.changes, 1, '前置：分支点确实被改了一行')
  })
  const afterBranch = await revisionValue(db.revision)
  assert.equal(afterBranch, afterReplace + 1, '分支修改必须让 revision 递增')

  // ⑤ 删除
  await db.sessionStore.deleteSession('s-1')
  const afterDelete = await revisionValue(db.revision)
  assert.equal(afterDelete, afterBranch + 1, '删除必须让 revision 递增')
  const survivors = await (await db.driver.prepare('SELECT id FROM sessions')).all([])
  assert.deepEqual(survivors, [], '前置对照：会话确实被删掉了（revision 涨的是这次删除）')
  assert.equal(db.memory.inTransaction(), false, '用例结束时不能有残留事务')
})

// ───────────────────────────────────────────────────────── 2. 顺序与作用域

test('S04-2 事务外写缺省自动包事务：BEGIN → 业务 SQL → revision+1 → 提交（同一笔事务）', async () => {
  const memory = createMemorySqliteDriver()
  await applySqliteSchema(memory)
  const recorder = createRecorder(memory)
  const revision = createRevisionStore({ driver: recorder.driver })
  await revision.ensure()
  recorder.events.length = 0

  // 散写 ①：exec()
  await revision.driver.exec(
    "INSERT INTO settings (key, value, is_default, updated_at, schema_version) VALUES ('a', 'v-a', 0, 1, 1)",
  )
  assert.equal(recorder.countOf('begin'), 1, '事务外的一条 exec 写必须被包进**一笔**事务')
  assert.equal(recorder.countOf('body-end'), 1, '事务必须正常结束（不是回滚）')
  const firstBody = statementsInBody(recorder.events)
  const businessAt = firstBody.findIndex((event) => event.sql.includes('INSERT INTO settings'))
  const bumpAt = firstBody.findIndex((event) => event.sql.includes('INSERT OR REPLACE INTO revision'))
  assert.ok(businessAt >= 0, `业务 SQL 必须在事务体内：${JSON.stringify(firstBody.map((e) => e.sql))}`)
  assert.ok(bumpAt >= 0, 'revision 自增必须在事务体内（不能在事务外）')
  assert.ok(businessAt < bumpAt, 'revision 自增必须排在业务 SQL **之后**（先写数据，再记变更）')
  assert.equal(
    firstBody.filter((event) => event.sql.includes('revision')).length,
    2,
    'bump = 事务内「读计数器 + 写回」两条语句，不多不少',
  )

  // 散写 ②：prepare().run()（另一条入口，同样必须被包住）
  recorder.events.length = 0
  const statement = await revision.driver.prepare(INSERT_SETTING)
  await statement.run(['b', 'v-b', 0, 2, 1])
  assert.equal(recorder.countOf('begin'), 1, 'prepare().run() 的散写同样要包一笔事务')
  const secondBody = statementsInBody(recorder.events)
  assert.ok(
    secondBody.findIndex((event) => event.sql.includes('INSERT INTO settings')) <
      secondBody.findIndex((event) => event.sql.includes('INSERT OR REPLACE INTO revision')),
    '同样必须「业务 SQL 先、revision 后」',
  )

  assert.equal(await revisionValue(revision), 2, '两笔散写 ⇒ revision = 2')
  assert.deepEqual(await keysOf(revision.driver), ['a', 'b'], '数据与计数都在')
  assert.equal(memory.inTransaction(), false, '没有残留事务')
})

// ───────────────────────────────────────────────────────── 3. 回滚

test('S04-3 事务抛错 ⇒ 业务写入与 revision 一起回滚（计数不许单独涨）', async () => {
  const db = await openDb()
  const baseline = await revisionValue(db.revision)

  await assert.rejects(
    db.driver.transaction(async (scope) => {
      const statement = await scope.prepare(INSERT_SETTING)
      await statement.run(['rollback', 'v', 0, 1, 1])
      assert.deepEqual(await keysOf(scope), ['rollback'], '前置：事务体内数据确实写进去了')
      throw new Error('业务写入之后失败')
    }),
    /业务写入之后失败/,
  )

  assert.equal(await revisionValue(db.revision), baseline, '回滚后 revision 必须回到原值（没有 follow-up bump）')
  assert.deepEqual(await keysOf(db.driver), [], '回滚后业务写入也必须消失')
  assert.equal(db.memory.inTransaction(), false, '回滚后不能有残留事务')
})

test('S04-4 提交前失败：已经执行过的 revision+1 跟着业务写一起回滚（审查指出的那个洞）', async () => {
  const memory = createMemorySqliteDriver()
  await applySqliteSchema(memory)
  /** 断言用：直接读同一份内存库里的 revision（不经过会故意失败的那层包装）。 */
  const probe = createRevisionStore({ driver: memory })
  await probe.ensure()
  const baseline = await revisionValue(probe)
  assert.equal(baseline, 0)

  /** 提交前失败：事务体（业务写 + revision+1）跑完，驱动在提交那一刻失败 —— 内存替身整份回滚。 */
  const commitFails = {
    exec: (sql) => memory.exec(sql),
    prepare: (sql) => memory.prepare(sql),
    transaction: async (work) =>
      memory.transaction(async (scope) => {
        await work(scope)
        throw new Error('模拟进程在 COMMIT 之前失败')
      }),
    close: () => memory.close(),
  }
  const revision = createRevisionStore({ driver: commitFails })
  await revision.ensure()

  await assert.rejects(revision.driver.exec(INSERT_SETTING_FOR('dead')), /COMMIT 之前失败/)

  assert.equal(await revisionValue(probe), baseline, 'revision+1 已经执行过，但必须随事务一起回滚（不能留在库里）')
  assert.deepEqual(await keysOf(memory), [], '业务写入同样必须回滚')
  assert.equal(memory.inTransaction(), false, '没有残留事务')
})

/** 带字面量 key 的 INSERT（回滚用例用，省一次参数拼装）。 */
function INSERT_SETTING_FOR(key) {
  return `INSERT INTO settings (key, value, is_default, updated_at, schema_version) VALUES ('${key}', 'v', 0, 1, 1)`
}

// ───────────────────────────────────────────────────────── 4. reject 策略

test('S04-5 事务外写 reject 策略：抛 state-transaction 且零写入（两条入口各验一次）', async () => {
  const db = await openDb({ outsideTransaction: 'reject' })
  const baseline = await revisionValue(db.revision)

  await assert.rejects(db.driver.exec(INSERT_SETTING_FOR('nope')), (error) => {
    assert.equal(isSqliteError(error, 'state-transaction'), true, `期望 state-transaction，实际 ${error?.code}`)
    assert.equal(error.message.includes(OUTSIDE_TRANSACTION_WRITE), true, `message 必须带机器可读标记：${error.message}`)
    return true
  })

  await assert.rejects(
    (async () => {
      const statement = await db.driver.prepare(INSERT_SETTING)
      return statement.run(['nope2', 'v', 0, 1, 1])
    })(),
    (error) => isSqliteError(error, 'state-transaction') && error.message.includes(OUTSIDE_TRANSACTION_WRITE),
  )

  assert.deepEqual(await keysOf(db.memory), [], '拒绝必须是「一条语句都没下发」，不是「写了再回滚」')
  assert.equal(await revisionValue(db.revision), baseline, '拒绝不得推进 revision')

  // 放进事务里就正常（拒绝的是「事务外」，不是「写入」本身）
  await db.driver.transaction(async (scope) => {
    const statement = await scope.prepare(INSERT_SETTING)
    await statement.run(['inside', 'v', 0, 1, 1])
  })
  assert.deepEqual(await keysOf(db.memory), ['inside'], '事务内的写必须照常落库')
  assert.equal(await revisionValue(db.revision), baseline + 1, '事务内写 ⇒ revision +1')
})

// ───────────────────────────────────────────────────────── 5. 并发

test('S04-6 并发两笔写不产生 revision 落后（各自一笔事务、各记一次）', async () => {
  const db = await openDb()
  const baseline = await revisionValue(db.revision)

  await Promise.all([
    db.driver.exec(INSERT_SETTING_FOR('c1')),
    db.driver.exec(INSERT_SETTING_FOR('c2')),
  ])

  assert.deepEqual(await keysOf(db.driver), ['c1', 'c2'], '两笔写都必须落库')
  const after = await revisionValue(db.revision)
  assert.equal(after, baseline + 2, `两笔独立写入必须各记一次（实际 ${after}，基线 ${baseline}）`)
  assert.equal(db.memory.inTransaction(), false, '并发写结束后不能有残留事务')
})

// ───────────────────────────────────────────────────────── 6. 一致性读

test('S04-7 一致性读事务内 revision 与数据同属一代，且读不推进 revision', async () => {
  const db = await openDb()
  await db.driver.exec(INSERT_SETTING_FOR('c1'))
  await db.driver.exec(INSERT_SETTING_FOR('c2'))
  const outside = await revisionValue(db.revision)
  assert.equal(outside, 2)

  const snapshot = await db.revision.readConsistent(async (scope, revision) => {
    const keys = await keysOf(scope)
    // 同一事务内再读一次 revision：必须还是同一个值（读事务的快照在这里是定的）
    const again = Number(String((await (await scope.prepare('SELECT value FROM revision WHERE id = ?')).all([1]))[0].value))
    return { revision, keys, again }
  })

  assert.deepEqual(snapshot.value.keys, ['c1', 'c2'], '读事务里必须能读到两行数据')
  assert.equal(Number(snapshot.value.revision), 2, '读事务里读到的 revision 必须与数据同代（两次写入 ⇒ 2）')
  assert.equal(snapshot.value.again, 2, '同事务内重复读 revision 必须一致')
  assert.equal(snapshot.revision, '2', '快照里的 revision 是纯计数值（不带 data_version 后缀）')
  assert.equal(typeof snapshot.dataVersion, 'string', '补充信号 data_version 仍随快照返回（内存替身记 no-pragma）')
  assert.equal(await revisionValue(db.revision), outside, '只读事务不得推进 revision（否则采集会一直重采）')
  assert.equal(db.memory.inTransaction(), false, '读事务结束后不能常驻')
})

// ───────────────────────────────────────────────────────── 7. 不嵌套

test('S04-8 事务内重入复用当前事务对象：不嵌套、不重复计数', async () => {
  const memory = createMemorySqliteDriver()
  await applySqliteSchema(memory)
  const recorder = createRecorder(memory)
  const revision = createRevisionStore({ driver: recorder.driver })
  await revision.ensure()
  recorder.events.length = 0

  await revision.driver.transaction(async (outer) => {
    const statement = await outer.prepare(INSERT_SETTING)
    await statement.run(['n1', 'v', 0, 1, 1])
    assert.equal(revision.inTransaction(), true, '事务体内必须能自证「在事务里」')

    // 重入：必须复用外层事务，而不是再 BEGIN 一个（真机上排他事务这样写会自锁）
    await revision.driver.transaction(async (inner) => {
      const other = await inner.prepare(INSERT_SETTING)
      await other.run(['n2', 'v', 0, 2, 1])
    })

    // 事务进行中经外层句柄下发的散写：同样复用（既不另开事务，也不落到没有计数的连接上）
    await revision.driver.exec(INSERT_SETTING_FOR('n3'))
    assert.equal(revision.inTransaction(), true, '重入之后仍在同一笔事务里')
  })

  assert.equal(recorder.countOf('begin'), 1, '只允许一个 BEGIN（嵌套事务会在这里变成 2）')
  assert.equal(recorder.countOf('body-end'), 1, '只允许一次正常结束')
  assert.equal(recorder.countOf('rollback'), 0, '没有回滚')
  assert.equal(await revisionValue(revision), 1, '一笔事务里写三行也只记一次 revision')
  assert.deepEqual(await keysOf(revision.driver), ['n1', 'n2', 'n3'], '三行都写进去了（复用不等于跳过）')
  assert.equal(revision.inTransaction(), false, '事务结束后标记必须复位')
  assert.equal(memory.inTransaction(), false, '没有残留事务')
})

// ───────────────────────────────────────────────────────── 8. 门禁

test('S04-9 绕过包装驱动写原始连接被门禁当场拒绝（读仍放行）', async () => {
  const db = await openDb()
  await db.driver.exec(INSERT_SETTING_FOR('keep'))
  const baseline = await revisionValue(db.revision)

  await assert.rejects(db.revision.raw.exec(INSERT_SETTING_FOR('bypass')), (error) => {
    assert.equal(isSqliteError(error, 'state-transaction'), true, `期望 state-transaction，实际 ${error?.code}`)
    assert.match(error.message, /raw 只读门禁/, `message 要说明是门禁拦的：${error.message}`)
    return true
  })
  await assert.rejects(db.revision.raw.prepare(INSERT_SETTING))
  await assert.rejects(
    db.revision.raw.transaction(async (scope) => {
      const statement = await scope.prepare(INSERT_SETTING)
      await statement.run(['bypass2', 'v', 0, 1, 1])
    }),
  )

  // 读口不受影响：raw 存在的意义就是给读口 / 诊断用
  const readKeys = await (await db.revision.raw.prepare(SELECT_KEYS)).all([])
  assert.deepEqual(readKeys.map((row) => row.key), ['keep'], 'raw 的读必须照常可用')

  assert.deepEqual(await keysOf(db.memory), ['keep'], '被拒绝的写入一条都没落库')
  assert.equal(await revisionValue(db.revision), baseline, '门禁拦下的写入不会推进 revision')

  // 把 raw（只读视图）再传回 createRevisionStore：构造器要能解开视图，两个 store 共用同一个计数器
  const second = createRevisionStore({ driver: db.revision.raw })
  await second.ensure()
  assert.equal(await revisionValue(second), baseline, '第二个 store 必须读得到同一个计数器（视图没过期、也没套两层）')
  await second.driver.exec(INSERT_SETTING_FOR('second-store'))
  assert.equal(await revisionValue(db.revision), baseline + 1, '第二个 store 的写入必须被同一个计数器记到')
  assert.deepEqual(await keysOf(db.memory), ['keep', 'second-store'])
})

test('S04-10 并发 isolatedDriver 写与 readConsistent 绝不复用已关闭的并发事务句柄', async () => {
  const memory = createMemorySqliteDriver()
  await applySqliteSchema(memory)
  let seq = 0
  let queue = Promise.resolve()
  const scopedDriver = {
    exec: (sql) => memory.exec(sql),
    prepare: (sql) => memory.prepare(sql),
    close: () => memory.close(),
    transaction: (work) => {
      const next = queue.then(async () => {
        seq += 1
        const txId = seq
        let closed = false
        const guard = (fn) => async (...args) => {
          if (closed) throw new Error(`Access to closed resource (tx=${txId})`)
          return fn(...args)
        }
        return memory.transaction(async (tx) => {
          const scopedTx = {
            exec: guard((sql) => tx.exec(sql)),
            prepare: guard(async (sql) => {
              const stmt = await tx.prepare(sql)
              return {
                sql: stmt.sql,
                run: guard((params) => stmt.run(params)),
                all: guard((params) => stmt.all(params)),
                get: guard((params) => stmt.get(params)),
              }
            }),
          }
          try {
            return await work(scopedTx)
          } finally {
            closed = true
          }
        })
      })
      queue = next.then(() => undefined, () => undefined)
      return next
    },
  }

  const revision = createRevisionStore({ driver: scopedDriver })
  await revision.ensure()

  // Simulate cold-start overlapping tasks:
  // 1) isolatedDriver single write (e.g. telemetrySettingsStore.write)
  // 2) driver.transaction multi-step write (e.g. saveSession)
  // 3) readConsistent (e.g. startup snapshot/backup probe)
  let releaseWrite
  const writeGate = new Promise((resolve) => { releaseWrite = resolve })
  const telemetryWrite = revision.isolatedDriver.exec(INSERT_SETTING_FOR('tel-1'))
  const saveSessionWrite = revision.driver.transaction(async (scope) => {
    await (await scope.prepare(INSERT_SETTING)).run(['sess-1', 'v', 0, 1, 1])
    await writeGate
    await (await scope.prepare(INSERT_SETTING)).run(['sess-2', 'v', 0, 2, 1])
  })
  const consistentRead = revision.readConsistent(async (scope) => keysOf(scope))

  await Promise.resolve()
  releaseWrite()

  const [, , snapshot] = await Promise.all([telemetryWrite, saveSessionWrite, consistentRead])
  assert.deepEqual((await keysOf(revision.driver)).sort(), ['sess-1', 'sess-2', 'tel-1'])
  assert.deepEqual([...snapshot.value].sort(), ['sess-1', 'sess-2', 'tel-1'])
  assert.equal(revision.inTransaction(), false)
})
