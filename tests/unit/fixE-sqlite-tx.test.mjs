// [layer: unit | 依赖: 无（注入假 expo-sqlite 模块，不跑原生） | 耗时: <5s]
// P0-05 存储侧根因：`expoSqliteDriver` 的排他事务必须走回调给的 `txn`，不许继续用外层 `db`。
//
// 旧写法（`db.withExclusiveTransactionAsync(async () => { await task() })`）的表现：事务 API 的
// BEGIN/ROLLBACK 挂在连接上，而语句也直接落连接上 —— 回调参数 `txn` 白给。于是「恢复 / 导入失败
// 就整体回滚」是**假的**：错误照抛、回滚照调用，库里留着半次写入。
//
// 本文件用**有牙齿**的假库证明这件事（不需要真 Expo）：
//  · `db` 的写直接落「已提交的库」；
//  · `txn` 的写只落暂存副本，回调正常结束才写回、抛错就整份丢弃；
//  · 每条语句都记下**是谁在跑**（`db` / `txn#N`），绑定正确与否可断言。
// 所以「事务里用了外层 db」这个 bug 在本文件里一定是红的（见 NEG-OLD-BINDING 的显式证伪）。
//
// 结论边界：**真机事务语义无法在本机验证**。这里只证明「绑定正确 + 模拟回滚正确」，
// 真机（expo-sqlite / 原生 SQLite）仍需在 Expo 上跑一遍。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/fixE-sqlite-tx.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { inlineModule, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

/** 真 `expo-sqlite` 的替身：**必须不被调用**（驱动只能经注入的工厂拿句柄）。 */
const EXPOSQLITE_STUB = `export const openDatabaseAsync = async () => {
  throw new Error('测试替身：驱动必须走注入的 openDatabase 工厂，不许直接摸真 expo-sqlite')
}`

installTsResolve({ stubs: { 'expo-sqlite': inlineModule(EXPOSQLITE_STUB) } })

const driverModule = await loadTsModule('packages/infrastructure/src/storage/sqlite/expoSqliteDriver.ts')
const port = await loadTsModule('packages/infrastructure/src/storage/sqlite/driver.ts')

const { createExpoSqliteDriver } = driverModule
const { isSqliteError } = port

const INSERT_KV = 'INSERT INTO kv (k, v) VALUES (?, ?)'
const SELECT_KV = 'SELECT k, v FROM kv'
const SELECT_V = 'SELECT v FROM kv WHERE k = ?'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * 假 expo-sqlite：一份「已提交的库」+ 事务的暂存副本，并记录每条语句的执行面身份。
 *
 * 只认 3 条 kv 语句（写死的迷你子集）：用例要断言的是**绑定与回滚**，不是 SQL 引擎。
 *
 * - `exclusive: true`  → 句柄上挂 `withExclusiveTransactionAsync`（驱动优先走它，回调给 txn）
 * - `exclusive: false` → 只挂 `withTransactionAsync`（非排他：API 不给 txn，驱动只能绑 db）
 * - `dropTxn: true`    → 模拟「排他事务 API 调用回调但不给 txn」（实现漂移 / 版本差异）
 */
const makeFakeExpo = ({ exclusive = true, nonExclusive = false, dropTxn = false } = {}) => {
  /** 已提交状态：主键 k → 值 v（相当于 WAL 里已经落盘的那份）。 */
  const committed = new Map()
  /** 全部语句的流水：{ who: 'db' | 'txn#N', kind, sql, params }。断言「谁在跑」全靠它。 */
  const journal = []
  const calls = { begin: 0, commit: 0, rollback: 0, close: 0 }
  let userVersion = 0

  const writeRow = (target, sql, params) => {
    if (sql === INSERT_KV) {
      target.set(String(params[0]), params[1])
      return
    }
    throw new Error(`假库不认识这条写语句：${sql}`)
  }
  const readRows = (target, sql, params) => {
    if (sql === SELECT_KV) {
      return [...target.entries()].map(([k, v]) => ({ k, v }))
    }
    if (sql === SELECT_V) {
      return target.has(String(params[0])) ? [{ v: target.get(String(params[0])) }] : []
    }
    throw new Error(`假库不认识这条读语句：${sql}`)
  }

  /** 执行面：`who` 就是「这条语句是谁在跑」。 */
  const surface = (who, target) => ({
    async execAsync(sql) {
      journal.push({ who, kind: 'exec', sql, params: [] })
    },
    async runAsync(sql, ...params) {
      journal.push({ who, kind: 'run', sql, params })
      writeRow(target, sql, params)
      return { changes: 1, lastInsertRowId: 1 }
    },
    async getAllAsync(sql, ...params) {
      journal.push({ who, kind: 'all', sql, params })
      if (sql === 'PRAGMA journal_mode') return [{ journal_mode: 'wal' }]
      if (sql === 'PRAGMA foreign_keys') return [{ foreign_keys: 1 }]
      if (sql === 'PRAGMA user_version') return [{ user_version: userVersion }]
      return readRows(target, sql, params)
    },
  })

  const db = {
    ...surface('db', committed),
    async execAsync(sql) {
      journal.push({ who: 'db', kind: 'exec', sql, params: [] })
      const version = /^PRAGMA user_version = (\d+)$/.exec(sql)
      if (version !== null) userVersion = Number(version[1])
    },
    async closeAsync() {
      calls.close += 1
    },
  }

  if (exclusive) {
    db.withExclusiveTransactionAsync = async (task) => {
      calls.begin += 1
      const staged = new Map(committed)
      const txn = dropTxn ? undefined : surface(`txn#${calls.begin}`, staged)
      try {
        await task(txn)
        committed.clear()
        for (const [k, v] of staged) committed.set(k, v)
        calls.commit += 1
      } catch (error) {
        calls.rollback += 1
        throw error
      }
    }
  }
  if (nonExclusive) {
    // 非排他：API 不给 txn，语句直接落连接上；回滚由「连接」承担（这里用快照还原模拟）。
    db.withTransactionAsync = async (task) => {
      calls.begin += 1
      const snapshot = new Map(committed)
      try {
        await task()
        calls.commit += 1
      } catch (error) {
        committed.clear()
        for (const [k, v] of snapshot) committed.set(k, v)
        calls.rollback += 1
        throw error
      }
    }
  }
  return { db, committed, journal, calls }
}

const openDriver = async (fake) =>
  createExpoSqliteDriver({ databaseName: 'p0-05-test.db', openDatabase: async () => fake.db })

// ───────────────────────── 回滚：事务内的写入必须一条都看不见 ─────────────────────────

test('TX-ROLLBACK-REAL | 事务内抛错后，该事务内所有写入都不可见（回滚真实生效，不是假回滚）', async () => {
  const fake = makeFakeExpo()
  const driver = await openDriver(fake)
  const boom = new Error('导入第 2 张表时失败')

  await assert.rejects(
    driver.transaction(async (tx) => {
      const insert = await tx.prepare(INSERT_KV)
      await insert.run(['sessions', '第 1 条'])
      await insert.run(['messages', '第 2 条'])
      throw boom
    }),
    (error) => error === boom,
    '端口合同：work 抛错 → 整体回滚，原始错误原样上抛',
  )

  assert.equal(fake.calls.rollback, 1, '回滚必须被调用')
  assert.equal(fake.calls.commit, 0, '失败的事务不许提交')
  assert.deepEqual([...fake.committed.keys()], [], '事务内的两条写入都必须不可见（旧实现会留在这里 = P0-05 假回滚）')

  // 连接侧读回同样为空：不是「只把内存状态撤了、库里还在」。
  const rows = await (await driver.prepare(SELECT_KV)).all()
  assert.deepEqual(rows, [])
  await driver.close()
})

test('TX-COMMIT-VISIBLE | 事务正常返回后写入可见（提交不是空转）', async () => {
  const fake = makeFakeExpo()
  const driver = await openDriver(fake)

  const result = await driver.transaction(async (tx) => {
    const insert = await tx.prepare(INSERT_KV)
    await insert.run(['sessions', '提交前的写入'])
    return 'ok'
  })

  assert.equal(result, 'ok')
  assert.equal(fake.calls.commit, 1)
  assert.equal(fake.calls.rollback, 0)
  assert.deepEqual([...fake.committed.entries()], [['sessions', '提交前的写入']])
  assert.deepEqual(await (await driver.prepare(SELECT_V)).all(['sessions']), [{ v: '提交前的写入' }])
  await driver.close()
})

// ───────────────────────── 绑定：语句到底跑在 txn 上还是 db 上 ─────────────────────────

test('TX-EXECUTOR-BINDING | 事务内每条语句（exec / prepare.run / prepare.all）都跑在 txn 上，db 侧零语句', async () => {
  const fake = makeFakeExpo()
  const driver = await openDriver(fake)

  const before = fake.journal.length
  await driver.transaction(async (tx) => {
    await tx.exec('CREATE TABLE IF NOT EXISTS tmp (x TEXT)')
    const insert = await tx.prepare(INSERT_KV)
    await insert.run(['sessions', 'v1'])
    const select = await tx.prepare(SELECT_V)
    await select.get(['sessions'])
  })
  const during = fake.journal.slice(before)

  assert.ok(during.length >= 3, '事务里发了 exec + run + all 三类语句（否则这条断言是空转的）')
  assert.deepEqual(
    [...new Set(during.map((entry) => entry.who))],
    ['txn#1'],
    '事务内所有语句必须绑定回调给的 txn；出现 db = P0-05 那个 bug 原样复发',
  )
  const kinds = during.map((entry) => entry.kind).sort()
  assert.deepEqual(kinds, ['all', 'exec', 'run'], 'exec / run / all 三条路径都必须走 txn（漏一条等于漏一处）')
  await driver.close()
})

test('TX-NO-AMBIENT-SWITCH | 事务进行中，连接上另外发起的语句仍走 db（绑定按语句定，不是全局开关）', async () => {
  const fake = makeFakeExpo()
  const driver = await openDriver(fake)
  // 事务开始之前就拿到的句柄：它绑的是连接，不是「当时恰好活着的事务」。
  const outside = await driver.prepare(SELECT_KV)

  let outsideWho = []
  await driver.transaction(async (tx) => {
    await (await tx.prepare(INSERT_KV)).run(['in-tx', 'x'])
    const mark = fake.journal.length
    await outside.all()
    outsideWho = fake.journal.slice(mark).map((entry) => entry.who)
  })

  assert.deepEqual(outsideWho, ['db'], '事务外的语句不许被事务「顺手接管」（那会变成另一种串扰）')
  await driver.close()
})

// ───────────────────────── 并发 / 嵌套：两个事务互不串扰 ─────────────────────────

test('TX-CONCURRENT | 两个并发事务各自绑自己的 txn、按发起顺序串行、都提交', async () => {
  const fake = makeFakeExpo()
  const driver = await openDriver(fake)
  const order = []

  const first = driver.transaction(async (tx) => {
    order.push('a:begin')
    await sleep(5)
    await (await tx.prepare(INSERT_KV)).run(['a', '1'])
    order.push('a:end')
  })
  const second = driver.transaction(async (tx) => {
    order.push('b:begin')
    await (await tx.prepare(INSERT_KV)).run(['b', '2'])
    order.push('b:end')
  })
  await Promise.all([first, second])

  assert.deepEqual(order, ['a:begin', 'a:end', 'b:begin', 'b:end'], '同一连接上的事务不许交错（真 SQLite 只有一个写者）')
  const writers = fake.journal.filter((entry) => entry.kind === 'run').map((entry) => entry.who)
  assert.deepEqual(writers, ['txn#1', 'txn#2'], '每个事务的语句只落自己的 txn，不串到对方或外层 db')
  assert.deepEqual([...fake.committed.keys()].sort(), ['a', 'b'])
  await driver.close()
})

test('TX-NESTED-REJECTED | 事务体拿不到 driver：scope 上没有 transaction / close（不假装支持嵌套）', async () => {
  const fake = makeFakeExpo()
  const driver = await openDriver(fake)

  await driver.transaction(async (tx) => {
    assert.equal(typeof tx.transaction, 'undefined', '端口刻意不给嵌套事务（savepoint 语义不在这层）')
    assert.equal(typeof tx.close, 'undefined', '也不许在事务中途关连接')
    assert.deepEqual(Object.keys(tx).sort(), ['exec', 'prepare'])
  })
  await driver.close()
})

// ───────────────────────── 非排他事务：不是同一个 bug，隔离更弱 ─────────────────────────

test('TX-NON-EXCLUSIVE | 只有 withTransactionAsync 时仍成立：绑连接本身（该 API 不给 txn）、提交与回滚照语义', async () => {
  const fake = makeFakeExpo({ exclusive: false, nonExclusive: true })
  const driver = await openDriver(fake)

  const before = fake.journal.length
  await driver.transaction(async (tx) => {
    await (await tx.prepare(INSERT_KV)).run(['kept', 'ok'])
  })
  assert.deepEqual(
    [...new Set(fake.journal.slice(before).map((entry) => entry.who))],
    ['db'],
    '非排他事务没有 txn 可拿，语句落在连接上就是正确绑定（隔离更弱，但不是 P0-05 那个 bug）',
  )
  assert.equal(fake.calls.commit, 1)
  assert.deepEqual([...fake.committed.keys()], ['kept'])

  const boom = new Error('非排他路径也会回滚')
  await assert.rejects(
    driver.transaction(async (tx) => {
      await (await tx.prepare(INSERT_KV)).run(['dropped', '半次写入'])
      throw boom
    }),
    (error) => error === boom,
  )
  assert.equal(fake.calls.rollback, 1)
  assert.deepEqual([...fake.committed.keys()], ['kept'], '非排他回滚也必须真的撤掉（连接级回滚）')
  await driver.close()
})

// ───────────────────────── 负控：证明这些用例抓得住 P0-05 ─────────────────────────

test('NEG-OLD-BINDING | 旧写法（排他回调里用外层 db）在同一个假库上确实留半次写入 —— 上面几条不是空断言', async () => {
  const fake = makeFakeExpo()
  const boom = new Error('导入失败')

  // 旧实现的样子：回调参数 txn 不接收，语句直接跑外层 db。
  await assert.rejects(
    fake.db.withExclusiveTransactionAsync(async () => {
      await fake.db.runAsync(INSERT_KV, 'sessions', '半次写入')
      throw boom
    }),
    (error) => error === boom,
  )

  assert.equal(fake.calls.rollback, 1, '回滚照旧被调用了（所以「有没有回滚」这个断言抓不住 bug）')
  assert.deepEqual(
    [...fake.committed.keys()],
    ['sessions'],
    '旧写法：回滚调了，写入却留在库里 —— 这就是 P0-05「回滚了但外层已提交」',
  )
})

test('NEG-NO-TXN | 排他事务 API 不给 txn ⇒ 抛 state-transaction，一条语句都不下发（绝不退回外层 db）', async () => {
  const fake = makeFakeExpo({ dropTxn: true })
  const driver = await openDriver(fake)
  const before = fake.journal.length
  let workRan = false

  await assert.rejects(
    driver.transaction(async (tx) => {
      workRan = true
      await tx.exec(INSERT_KV)
    }),
    (error) => isSqliteError(error, 'state-transaction'),
    '拿不到 txn 必须失败关闭：静默用 db 顶上就是把假事务装回去',
  )
  assert.equal(workRan, false, '回调不许执行（否则写入会以「非事务」形态落地）')
  assert.equal(fake.journal.length, before)
  assert.deepEqual([...fake.committed.keys()], [])
  await driver.close()
})

test('NEG-CLOSED-TX | 关闭后 transaction 一律 driver-closed，且不进入回调', async () => {
  const fake = makeFakeExpo()
  const driver = await openDriver(fake)
  await driver.close()

  let workRan = false
  await assert.rejects(
    driver.transaction(async () => {
      workRan = true
    }),
    (error) => isSqliteError(error, 'driver-closed'),
  )
  assert.equal(workRan, false)
})
