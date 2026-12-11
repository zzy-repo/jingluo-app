// [layer: unit | 依赖: 无（注入假 expo-sqlite 模块，不跑原生） | 耗时: <5s]
// W11-01：`expoSqliteDriver.ts` —— 端口 `SqliteDriverPort` 的**生产实现**。
//
// 本文件**不含任何真机结论**：仓库根的 tsc / node 看不到 `apps/mobile/node_modules/expo-sqlite`，
// 也跑不了原生 SQLite。所以这里验证的是「驱动对 expo-sqlite 说了什么、绑了什么、失败时抛不抛」，
// 用一个记录 SQL 与参数的假模块 + 注入的 `openDatabase` 工厂来断言；真机行为 = NOT_RUN。
//
// 断言方向（每条都配负控，见 NEG-*）：
//  · 打开只发三条 PRAGMA（journal_mode=WAL / foreign_keys=ON / user_version=<既有口径>）并读回校验；
//  · DDL 按 `SQLITE_SCHEMA_STATEMENTS` 的顺序逐条 exec；
//  · run/all 的位置参数原样绑定（不拼串）；
//  · 事务走 expo-sqlite 的真事务 API，抛错时假实现里的 rollback 被调用、原始错误原样抛出；
//  · 打开失败 / PRAGMA 失败 / 无真事务 API ⇒ 构造或调用失败并抛，拿不到可用实例；
//  · `expo-sqlite` 全仓只在驱动文件里被 import。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/w11-01-expo-sqlite-driver.test.mjs
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'

import { ROOT, inlineModule, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

/** 真 `expo-sqlite` 的替身：**必须不被调用**（驱动只能经注入的工厂拿句柄）。 */
const EXPOSQLITE_STUB = `export const openDatabaseAsync = async () => {
  throw new Error('测试替身：驱动必须走注入的 openDatabase 工厂，不许直接摸真 expo-sqlite')
}`

installTsResolve({ stubs: { 'expo-sqlite': inlineModule(EXPOSQLITE_STUB) } })

const driverModule = await loadTsModule('packages/infrastructure/src/storage/sqlite/expoSqliteDriver.ts')
const schema = await loadTsModule('packages/infrastructure/src/storage/sqlite/dbSchema.ts')
const bridge = await loadTsModule('packages/infrastructure/src/migration/bridge/types.ts')
const port = await loadTsModule('packages/infrastructure/src/storage/sqlite/driver.ts')

const { createExpoSqliteDriver, ExpoSqliteOpenError, SQLITE_DRIVER_USER_VERSION } = driverModule
const { applySqliteSchema, SQLITE_SCHEMA_STATEMENTS, SQLITE_POST_MIGRATION_INDEX_STATEMENTS, TABLE_SCHEMAS } = schema
const { isSqliteError } = port

const DRIVER_FILE = 'packages/infrastructure/src/storage/sqlite/expoSqliteDriver.ts'

/**
 * 假 expo-sqlite 库：记录收到的一切，并**真的**维护 PRAGMA 状态（读回才有意义）。
 * 事务不排他，且只能由「关掉 withTransactionAsync」来模拟「没有真事务 API」。
 */
const makeFakeExpo = (overrides = {}) => {
  const state = {
    journalMode: 'wal',
    foreignKeys: 1,
    userVersion: 0,
    execThrows: null,
    /** true = PRAGMA 语句「执行成功但没生效」（只读盘 / 内存库就是这样），用来测读回校验。 */
    pragmaIgnored: false,
    ...overrides,
  }
  const calls = { exec: [], run: [], all: [], begin: 0, commit: 0, rollback: 0, close: 0, work: 0 }
  const db = {
    async execAsync(sql) {
      calls.exec.push({ sql })
      if (state.execThrows !== null && state.execThrows.matches.test(sql)) {
        throw new Error(state.execThrows.message)
      }
      if (state.pragmaIgnored) return
      const version = /^PRAGMA user_version = (\d+)$/.exec(sql)
      if (version !== null) state.userVersion = Number(version[1])
      if (sql === 'PRAGMA foreign_keys = ON') state.foreignKeys = 1
      if (sql === 'PRAGMA foreign_keys = OFF') state.foreignKeys = 0
    },
    async runAsync(sql, ...params) {
      calls.run.push({ sql, params })
      return { changes: 1, lastInsertRowId: 7 }
    },
    async getAllAsync(sql, ...params) {
      calls.all.push({ sql, params })
      if (sql === 'PRAGMA journal_mode') return [{ journal_mode: state.journalMode }]
      if (sql === 'PRAGMA foreign_keys') return [{ foreign_keys: state.foreignKeys }]
      if (sql === 'PRAGMA user_version') return [{ user_version: state.userVersion }]
      return state.rows ?? []
    },
    async closeAsync() {
      calls.close += 1
    },
  }
  if (overrides.noTransactionApi !== true) {
    db.withTransactionAsync = async (task) => {
      calls.begin += 1
      try {
        calls.work += 1
        await task()
        calls.commit += 1
      } catch (error) {
        // 与 expo-sqlite 一致：回调抛错 → 事务内语句整体回滚 → 原始错误继续上抛。
        calls.rollback += 1
        throw error
      }
    }
  }
  return { db, calls, state }
}

const openWith = (fake, databaseName = 'w11-01-test.db') => {
  const opened = { name: undefined }
  const factory = async (name) => {
    opened.name = name
    return fake.db
  }
  return { opened, factory, databaseName }
}

test('#294: private staging permits SQLite memory journal and uses same-connection transaction', async () => {
  const fake = makeFakeExpo({ journalMode: 'memory' })
  fake.db.withExclusiveTransactionAsync = async () => assert.fail('exclusive connection cannot see private staging')
  let localTransactions = 0
  fake.db.withTransactionAsync = async (run) => { localTransactions++; await run() }
  const driver = await createExpoSqliteDriver({ databaseName: ':memory:', openDatabase: openWith(fake).factory })
  await driver.transaction(async () => undefined)
  assert.equal(localTransactions, 1)
  assert.equal(fake.calls.exec[0].sql, 'PRAGMA journal_mode = MEMORY')
  await driver.close()
  await assert.rejects(createExpoSqliteDriver({ databaseName: 'main.db', openDatabase: openWith(makeFakeExpo({ journalMode: 'memory' })).factory }), { stage: 'verify' })
})

test('#209: if the checked database disappears before Expo opens it, do not initialize the replacement', async () => {
  const { db, calls } = makeFakeExpo()
  db.getAllAsync = async () => { throw new Error('no such table: sessions') }
  await assert.rejects(createExpoSqliteDriver({
    databaseName: 'jingluo-main.db', expectInitialized: true, openDatabase: async () => db,
  }), { stage: 'verify' })
  assert.deepEqual(calls.exec, [])
  assert.equal(calls.close, 1)
})

// ───────────────────────── 打开：三条 PRAGMA + 读回校验 ─────────────────────────

test('OPEN-PRAGMA | 打开只发三条 PRAGMA（顺序固定）并逐条读回校验；user_version 用既有口径', async () => {
  const fake = makeFakeExpo()
  const { factory, opened } = openWith(fake)
  const driver = await createExpoSqliteDriver({ databaseName: 'w11-01-test.db', openDatabase: factory })

  assert.equal(opened.name, 'w11-01-test.db', '数据库名必须原样交给 openDatabase')
  assert.deepEqual(
    fake.calls.exec.map((call) => call.sql),
    [
      'PRAGMA journal_mode = WAL',
      'PRAGMA foreign_keys = ON',
      `PRAGMA user_version = ${SQLITE_DRIVER_USER_VERSION}`,
    ],
    '打开阶段只许发这三条，且顺序固定',
  )
  // 「别自己发明版本号」：库级版本必须等于桥接迁移里既有的 SQLite 侧目标版本。
  assert.equal(SQLITE_DRIVER_USER_VERSION, bridge.BRIDGE_TARGET_SCHEMA_VERSION)
  // 读回校验真的发生了（设了不校验 = 设不上也不知道）。
  assert.deepEqual(
    fake.calls.all.map((call) => call.sql),
    ['PRAGMA user_version', 'PRAGMA journal_mode', 'PRAGMA foreign_keys', 'PRAGMA user_version'],
  )
  assert.equal(fake.state.userVersion, bridge.BRIDGE_TARGET_SCHEMA_VERSION)
  await driver.close()
  assert.equal(fake.calls.close, 1)
})

// ───────────────────────── DDL 按序执行 ─────────────────────────

test('SCHEMA-ORDER | applySqliteSchema 的 DDL 按 SQLITE_SCHEMA_STATEMENTS 原序逐条 exec，登记行参数绑定正确', async () => {
  const fake = makeFakeExpo()
  const { factory } = openWith(fake)
  const driver = await createExpoSqliteDriver({ databaseName: 'w11-01-test.db', openDatabase: factory })
  const pragmaCount = fake.calls.exec.length

  await applySqliteSchema(driver, { now: () => 1000 })

  const ddl = fake.calls.exec.slice(pragmaCount).map((call) => call.sql)
  // PRAGMA foreign_keys = ON 已在打开连接时开启，applySqliteSchema 会先查状态跳过重复写入，仅下发非 PRAGMA 的 DDL + 后置索引。
  assert.deepEqual(
    ddl,
    [
      ...SQLITE_SCHEMA_STATEMENTS.filter((statement) => statement !== 'PRAGMA foreign_keys = ON'),
      ...SQLITE_POST_MIGRATION_INDEX_STATEMENTS,
    ],
    'DDL 必须按 schema 里的顺序逐条下发（主 DDL → 加列迁移 → 依赖新列的索引），不能合并、不能重排',
  )
  assert.ok(ddl.length > 15, '15 张业务表 + 登记表 + 索引：语句数量不该只有个位数')

  assert.equal(fake.calls.run.length, TABLE_SCHEMAS.length, '每张表一条版本登记')
  const first = fake.calls.run[0]
  assert.equal(first.sql, 'INSERT OR REPLACE INTO schema_tables (table_name, schema_version, updated_at) VALUES (?, ?, ?)')
  assert.deepEqual(first.params, [TABLE_SCHEMAS[0].table, TABLE_SCHEMAS[0].version, 1000])
  await driver.close()
})

// ───────────────────────── 参数绑定 ─────────────────────────

test('BIND | run/all/get 的位置参数原样绑定，结果如实返回（不拼串、不猜类型）', async () => {
  const fake = makeFakeExpo()
  const rows = [{ id: 's1', title: '会话' }]
  fake.state.rows = rows
  const { factory } = openWith(fake)
  const driver = await createExpoSqliteDriver({ databaseName: 'w11-01-test.db', openDatabase: factory })

  const insert = await driver.prepare('INSERT INTO sessions (id, title) VALUES (?, ?)')
  assert.equal(insert.sql, 'INSERT INTO sessions (id, title) VALUES (?, ?)')
  assert.deepEqual(await insert.run(['s1', '会话']), { changes: 1, lastInsertRowId: 7 })

  const params = ['s1', 3, null]
  const select = await driver.prepare('SELECT id FROM sessions WHERE id = ? AND n = ? AND m = ?')
  assert.deepEqual(await select.all(params), rows)
  assert.deepEqual(await select.get(params), rows[0])
  assert.deepEqual(
    fake.calls.run.map((call) => [call.sql, call.params]),
    [['INSERT INTO sessions (id, title) VALUES (?, ?)', ['s1', '会话']]],
  )
  assert.deepEqual(
    fake.calls.all.filter((call) => call.sql.startsWith('SELECT')).map((call) => call.params),
    [params, params],
    'all 与 get 都必须把同一个参数数组交给 SQLite（绑定而不是替换）',
  )

  await driver.exec('PRAGMA foreign_keys = OFF')
  assert.equal(fake.calls.exec.at(-1).sql, 'PRAGMA foreign_keys = OFF', 'exec 原样下发多语句串')
  await driver.close()
})

// ───────────────────────── 事务：提交 / 回滚 ─────────────────────────

test('TX-COMMIT | 事务走真事务 API：回调里的语句在事务内执行，正常返回即提交', async () => {
  const fake = makeFakeExpo()
  const { factory } = openWith(fake)
  const driver = await createExpoSqliteDriver({ databaseName: 'w11-01-test.db', openDatabase: factory })

  const result = await driver.transaction(async (tx) => {
    await tx.exec('INSERT INTO sessions (id) VALUES (?)')
    const statement = await tx.prepare('UPDATE sessions SET title = ? WHERE id = ?')
    await statement.run(['新标题', 's1'])
    return 'ok'
  })

  assert.equal(result, 'ok')
  assert.equal(fake.calls.begin, 1, '必须真的进入事务（不是直通）')
  assert.equal(fake.calls.commit, 1)
  assert.equal(fake.calls.rollback, 0)
  assert.deepEqual(fake.calls.run.at(-1).params, ['新标题', 's1'])
  await driver.close()
})

test('TX-ROLLBACK | 事务内抛错：回滚被调用一次，原始错误原样上抛，连接仍可用', async () => {
  const fake = makeFakeExpo()
  const { factory } = openWith(fake)
  const driver = await createExpoSqliteDriver({ databaseName: 'w11-01-test.db', openDatabase: factory })

  const boom = new Error('模拟写入中途失败')
  await assert.rejects(
    driver.transaction(async (tx) => {
      await tx.exec('INSERT INTO sessions (id) VALUES (?)')
      throw boom
    }),
    (error) => error === boom,
    '端口合同：work 抛错 → 整体回滚，且原始错误原样抛出（不许包装成「已回滚」）',
  )
  assert.equal(fake.calls.rollback, 1, '回滚必须被调用')
  assert.equal(fake.calls.commit, 0, '失败的事务不许提交')

  // 回滚后连接不能留下「事务状态」：后续语句照常可用。
  const statement = await driver.prepare('SELECT id FROM sessions')
  await statement.all()
  await driver.close()
})

test('TX-SERIAL | 同一连接上的事务按发起顺序串行，不交错', async () => {
  const fake = makeFakeExpo()
  const { factory } = openWith(fake)
  const driver = await createExpoSqliteDriver({ databaseName: 'w11-01-test.db', openDatabase: factory })

  const order = []
  const first = driver.transaction(async (tx) => {
    order.push('first:begin')
    await new Promise((resolve) => setTimeout(resolve, 5))
    await tx.exec('INSERT INTO a VALUES (?)')
    order.push('first:end')
  })
  const second = driver.transaction(async (tx) => {
    order.push('second:begin')
    await tx.exec('INSERT INTO b VALUES (?)')
    order.push('second:end')
  })
  await Promise.all([first, second])

  assert.deepEqual(order, ['first:begin', 'first:end', 'second:begin', 'second:end'])
  assert.equal(fake.calls.begin, 2)
  await driver.close()
})

// ───────────────────────── 负控：打开/PRAGMA/事务失败必须抛 ─────────────────────────

test('NEG-OPEN | openDatabase 抛错 ⇒ 构造失败并抛（stage=open），拿不到驱动实例', async () => {
  const failure = new Error('磁盘满')
  await assert.rejects(
    createExpoSqliteDriver({
      databaseName: 'w11-01-test.db',
      openDatabase: async () => {
        throw failure
      },
    }),
    (error) => error instanceof ExpoSqliteOpenError && error.stage === 'open' && error.message.includes('磁盘满'),
  )
})

test('NEG-HANDLE | 句柄缺方法（半个连接）⇒ 构造失败并抛（stage=open）', async () => {
  const fake = makeFakeExpo()
  await assert.rejects(
    createExpoSqliteDriver({
      databaseName: 'w11-01-test.db',
      openDatabase: async () => ({ execAsync: fake.db.execAsync, getAllAsync: fake.db.getAllAsync, closeAsync: fake.db.closeAsync }),
    }),
    (error) => error instanceof ExpoSqliteOpenError && error.stage === 'open' && error.message.includes('runAsync'),
  )
})

test('NEG-PRAGMA | execAsync 抛错（PRAGMA 设不上）⇒ 构造失败并抛（stage=pragma），不返回可用实例', async () => {
  const fake = makeFakeExpo({ execThrows: { matches: /^PRAGMA foreign_keys = ON$/, message: 'readonly database' } })
  const { factory } = openWith(fake)
  await assert.rejects(
    createExpoSqliteDriver({ databaseName: 'w11-01-test.db', openDatabase: factory }),
    (error) =>
      error instanceof ExpoSqliteOpenError && error.stage === 'pragma' && error.message.includes('readonly database'),
  )
  assert.equal(fake.calls.close, 0, '失败时不许假装正常关闭（实例根本没交出去）')
})

test('NEG-VERIFY-WAL | PRAGMA 设了但没生效（journal_mode 读回 delete）⇒ 构造失败并抛（stage=verify）', async () => {
  const fake = makeFakeExpo({ journalMode: 'delete' })
  const { factory } = openWith(fake)
  await assert.rejects(
    createExpoSqliteDriver({ databaseName: 'w11-01-test.db', openDatabase: factory }),
    (error) => error instanceof ExpoSqliteOpenError && error.stage === 'verify' && error.message.includes('wal'),
  )
})

test('NEG-VERIFY-FK | 外键读回不是 1 ⇒ 构造失败并抛（stage=verify），绝不带着关闭的外键跑', async () => {
  const fake = makeFakeExpo({ foreignKeys: 0, pragmaIgnored: true })
  const { factory } = openWith(fake)
  await assert.rejects(
    createExpoSqliteDriver({ databaseName: 'w11-01-test.db', openDatabase: factory }),
    (error) => error instanceof ExpoSqliteOpenError && error.stage === 'verify' && error.message.includes('foreign_keys'),
  )
})

test('NEG-VERSION-AHEAD | 库里 user_version 更高（未知较新库）⇒ 放弃打开，且**没有**下发 PRAGMA user_version 写', async () => {
  const fake = makeFakeExpo({ userVersion: SQLITE_DRIVER_USER_VERSION + 1 })
  const { factory } = openWith(fake)
  await assert.rejects(
    createExpoSqliteDriver({ databaseName: 'w11-01-test.db', openDatabase: factory }),
    (error) => error instanceof ExpoSqliteOpenError && error.stage === 'verify' && error.message.includes('user_version'),
  )
  assert.deepEqual(fake.calls.exec, [], '较新库必须失败关闭：一条写语句都不许发（不降级、不覆盖写）')
})

test('NEG-TX-NO-API | 句柄没有真事务 API ⇒ transaction 抛错，回调不执行、一条 SQL 都不下发', async () => {
  const fake = makeFakeExpo({ noTransactionApi: true })
  const { factory } = openWith(fake)
  const driver = await createExpoSqliteDriver({ databaseName: 'w11-01-test.db', openDatabase: factory })

  let workRan = false
  const before = fake.calls.exec.length
  await assert.rejects(
    driver.transaction(async (tx) => {
      workRan = true
      await tx.exec('INSERT INTO sessions (id) VALUES (?)')
    }),
    (error) => isSqliteError(error, 'sql-unsupported'),
    '没有真事务 API 必须拒绝工作，绝不用 async (run) => run() 冒充',
  )
  assert.equal(workRan, false, '回调不许被执行（否则写入会以「非事务」形态落地）')
  assert.equal(fake.calls.exec.length, before)
  await driver.close()
})

test('NEG-CLOSED | close 之后 prepare/exec/transaction 一律 driver-closed，close 幂等', async () => {
  const fake = makeFakeExpo()
  const { factory } = openWith(fake)
  const driver = await createExpoSqliteDriver({ databaseName: 'w11-01-test.db', openDatabase: factory })
  await driver.close()
  await driver.close()
  assert.equal(fake.calls.close, 1, 'close 幂等：只关一次')

  await assert.rejects(driver.exec('SELECT 1'), (error) => isSqliteError(error, 'driver-closed'))
  await assert.rejects(driver.prepare('SELECT 1'), (error) => isSqliteError(error, 'driver-closed'))
  await assert.rejects(
    driver.transaction(async () => undefined),
    (error) => isSqliteError(error, 'driver-closed'),
  )
  const statement = await (async () => {
    // 关闭前拿到的语句句柄在关闭后执行同样必须失败（不能「句柄在手就能写」）。
    const fresh = makeFakeExpo()
    const other = await createExpoSqliteDriver({
      databaseName: 'w11-01-test.db',
      openDatabase: async () => fresh.db,
    })
    const handle = await other.prepare('SELECT 1')
    await other.close()
    return handle
  })()
  await assert.rejects(statement.all(), (error) => isSqliteError(error, 'driver-closed'))
})

// ───────────────────────── expo-sqlite 只在驱动文件里被 import ─────────────────────────

/** 说明符命中 `expo-sqlite` 的 import（静态 / 动态 / require 三种写法）。 */
const EXPOSQLITE_IMPORT = /\bfrom\s+['"]expo-sqlite['"]|\bimport\s*\(\s*['"]expo-sqlite['"]|\brequire\s*\(\s*['"]expo-sqlite['"]/

const findExpoSqliteImporters = (files) =>
  files.filter((file) => EXPOSQLITE_IMPORT.test(file.source)).map((file) => file.path)

const readSourceTree = (relativeDir) => {
  const root = path.join(ROOT, relativeDir)
  const out = []
  const walk = (dir) => {
    for (const entry of readdirSync(dir)) {
      // 扫描根扩到 apps/mobile 后必须跳过依赖目录（expo-sqlite 自己的源码就在 node_modules 里）
      if (entry === 'node_modules' || entry.startsWith('.')) continue
      const full = path.join(dir, entry)
      if (statSync(full).isDirectory()) {
        walk(full)
        continue
      }
      if (!/\.(?:ts|tsx|mjs|js)$/.test(entry)) continue
      out.push({
        path: path.relative(ROOT, full).split(path.sep).join('/'),
        source: readFileSync(full, 'utf8'),
      })
    }
  }
  walk(root)
  return out
}

test('IMPORT-ONLY-IN-DRIVER | expo-sqlite 全仓只在驱动文件里被 import，且根 src 不再有类型垫片', () => {
  // 扫描根随代码搬家：驱动搬进 packages/infrastructure 后，「只有驱动文件」这条性质要在
  // src + packages + apps/mobile 上整体成立（扫描面比搬迁前的 src 更大，强度只升不降）。
  const files = [...readSourceTree('src'), ...readSourceTree('packages'), ...readSourceTree('apps/mobile')]
  assert.ok(files.length > 100, '扫描面必须真的覆盖全仓源码（否则这条断言会因为「扫到 0 个文件」而假绿）')
  assert.ok(
    files.some((file) => file.path === DRIVER_FILE),
    '驱动文件必须被扫到（否则 deepEqual 里的期望值是空转）',
  )

  const importers = findExpoSqliteImporters(files)
  assert.deepEqual(importers, [DRIVER_FILE], '全仓只允许驱动文件 import 原生包（其余文件零引用）')

  // 类型垫片 `expo-sqlite.d.ts` 只为「根 tsc 的 include 只有 src」存在；驱动搬进包后根 tsc 不再触达它，
  // 垫片没有消费者，已删除。正向断言它没有残留（兼容层清干净，比「垫片不违规」更强）。
  assert.deepEqual(
    files.filter((file) => /(^|\/)expo-sqlite\.d\.ts$/.test(file.path)).map((file) => file.path),
    [],
    'expo-sqlite 类型垫片已无消费者，不应残留（真类型由 apps/mobile 的 paths 映射提供）',
  )

  // 负控：把这个扫描器按到「人为注入违规」的源上必须红，还原必须绿 —— 否则上面那条是空断言。
  const injected = findExpoSqliteImporters([
    { path: 'src/services/chat/db.ts', source: "import { openDatabaseAsync } from 'expo-sqlite'\n" },
    { path: 'src/services/chat/loader.ts', source: "const mod = await import('expo-sqlite')\n" },
    { path: 'packages/infrastructure/src/storage/sqlite/driver.ts', source: '// 端口形状：不 import expo-sqlite，只有注释\n' },
  ])
  assert.deepEqual(injected, ['src/services/chat/db.ts', 'src/services/chat/loader.ts'])
  assert.deepEqual(
    findExpoSqliteImporters([{ path: 'src/x.ts', source: '// 提到 expo-sqlite 的注释不算引用\n' }]),
    [],
  )
})
