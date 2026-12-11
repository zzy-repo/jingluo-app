// [layer: unit | 依赖: node:sqlite（真 SQLite，Node >= 22.5） | 耗时: <2s]
//
// 老库升级路径（真 SQLite，不用内存替身——替身不支持 ALTER / PRAGMA table_info，从原理上覆盖不到这条路径）。
//
// 背景（老库升级修复）：`sessions` 早期没有 branch_of_* 两列、`file_objects` 早期没有 `storage_path` 列。
// `CREATE TABLE IF NOT EXISTS` 不改既有表，所以老库要靠 `applySqliteSchema` 里的加列迁移补列；
// 而依赖新列的两条索引以前排在加列迁移之前执行，老库上真 SQLite 报 `no such column`，
// 加列迁移根本跑不到。现在两条索引后移（SQLITE_POST_MIGRATION_INDEX_STATEMENTS）。
//
//   [1] 老库能升级：applySqliteSchema 不抛错；加列生效（PRAGMA table_info）；两条索引建出来了；重复执行幂等
//   [2] 新库不受影响：全新空库的物理形状（sqlite_master / table_info / schema_tables）与修复前生成的快照
//       tests/fixtures/storage-physical-schema.json 逐项一致
//   [3] 旧数据仍在：老库升级后，旧形状行经 repository 读出，等于写死的字面量（同 storage-legacy-read-compat）
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { test } from 'node:test'

import { installEndpointsGlobals, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'
import { assertLegacyReadable } from '../helpers/legacy-storage-expect.mjs'
import { seedLegacyRows } from '../helpers/legacy-storage-seed.mjs'
import { createNodeSqliteDriver } from '../helpers/node-sqlite-driver.mjs'

installTsResolve()
installEndpointsGlobals()

const SCHEMA = 'packages/infrastructure/src/storage/sqlite/dbSchema.ts'
const REPOSITORY = 'packages/infrastructure/src/storage/sqlite/repository.ts'

const schema = await loadTsModule(SCHEMA)
const repository = await loadTsModule(REPOSITORY)
const settingsDeps = await loadTsModule('apps/mobile/src/shell/adapters/settingsDeps.ts')
const memoryDeps = await loadTsModule('apps/mobile/src/shell/adapters/memoryDeps.ts')
const sqlAdapter = await loadTsModule('apps/mobile/src/shell/adapters/sql.ts')
const mods = { repository, settingsDeps, memoryDeps, sqlAdapter }

const physical = JSON.parse(fs.readFileSync(new URL('../fixtures/storage-physical-schema.json', import.meta.url), 'utf8'))

const POST_INDEXES = ['idx_sessions_branch_of_session_id', 'idx_file_objects_storage_path']

/**
 * 老库形状 = 现行建库 DDL 去掉三列（branch_of_session_id / branch_of_message_id / storage_path）。
 * 这三列的位置与文本取自金样 DDL，去掉它们得到「W14-08 / P0-02 v2 之前建的库」。两条依赖新列的索引当时也不存在。
 */
const stripNewColumns = (sql) =>
  sql
    .replace(/\n\s*branch_of_session_id TEXT NULL,/, '')
    .replace(/\n\s*branch_of_message_id TEXT NULL,/, '')
    .replace(/\n\s*storage_path TEXT NULL,/, '')

const createOldShapeDriver = async () => {
  const driver = createNodeSqliteDriver()
  for (const statement of schema.SQLITE_SCHEMA_STATEMENTS) {
    await driver.exec(stripNewColumns(statement))
  }
  return driver
}

const columnsOf = async (driver, table) =>
  (await (await driver.prepare(`PRAGMA table_info(${table})`)).all()).map((row) => row.name)

const indexNames = async (driver) =>
  (await (await driver.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%' ORDER BY name")).all()).map(
    (row) => row.name,
  )

test('[1] 老库形状确实缺三列与两条索引（前提自检，避免用例变成空转）', async () => {
  const driver = await createOldShapeDriver()
  try {
    assert.ok(!(await columnsOf(driver, 'sessions')).includes('branch_of_session_id'))
    assert.ok(!(await columnsOf(driver, 'sessions')).includes('branch_of_message_id'))
    assert.ok(!(await columnsOf(driver, 'file_objects')).includes('storage_path'))
    const names = await indexNames(driver)
    for (const name of POST_INDEXES) assert.ok(!names.includes(name), `${name} 不该在老库里`)
  } finally {
    await driver.close()
  }
})

test('[1] 老库升级：applySqliteSchema 不抛错、加列生效、两条索引建出来、重复执行幂等', async () => {
  const driver = await createOldShapeDriver()
  try {
    const first = await schema.applySqliteSchema(driver, { now: () => 1000 })
    assert.equal(first.introspected, true)
    assert.deepEqual(first.added, ['branch_of_session_id', 'branch_of_message_id'])
    assert.deepEqual(first.fileObjects.added, ['storage_path'])

    const sessionCols = await columnsOf(driver, 'sessions')
    assert.ok(sessionCols.includes('branch_of_session_id') && sessionCols.includes('branch_of_message_id'))
    assert.ok((await columnsOf(driver, 'file_objects')).includes('storage_path'))
    const names = await indexNames(driver)
    for (const name of POST_INDEXES) assert.ok(names.includes(name), `${name} 升级后必须存在`)

    const second = await schema.applySqliteSchema(driver, { now: () => 1000 })
    assert.deepEqual(second.added, [], '第二次启动不再加列')
    assert.deepEqual(second.fileObjects.added, [])
    assert.deepEqual(second.statements, [])
    assert.deepEqual(
      (await (await driver.prepare('SELECT table_name, schema_version FROM schema_tables ORDER BY table_name')).all()).map((r) => ({ ...r })),
      physical.schemaTables.map((r) => ({ ...r })),
    )
  } finally {
    await driver.close()
  }
})

test('[2] 新库不受影响：全新空库的物理形状与修复前快照逐项一致', async () => {
  const driver = createNodeSqliteDriver()
  try {
    await schema.applySqliteSchema(driver, { now: () => 1000 })
    const master = await (
      await driver.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name")
    ).all()
    assert.deepEqual(
      master.map((r) => ({ ...r })),
      physical.sqliteMaster,
      '表 / 索引的名字与 DDL 文本变了',
    )
    for (const [table, expected] of Object.entries(physical.tableInfo)) {
      const info = (await (await driver.prepare(`PRAGMA table_info(${table})`)).all()).map((c) => [
        c.cid,
        c.name,
        c.type,
        c.notnull,
        c.dflt_value,
        c.pk,
      ])
      assert.deepEqual(info, expected, `${table} 的列变了`)
    }
    assert.deepEqual(
      (await (await driver.prepare('SELECT table_name, schema_version FROM schema_tables ORDER BY table_name')).all()).map((r) => ({ ...r })),
      physical.schemaTables.map((r) => ({ ...r })),
    )
  } finally {
    await driver.close()
  }
})

test('[3] 旧数据仍在：老库按旧形状写入的行，升级后经 repository 读出等于字面量', async () => {
  const driver = await createOldShapeDriver()
  try {
    await seedLegacyRows(driver, { withNewColumns: false })
    await schema.applySqliteSchema(driver, { now: () => 1000 })
    await assertLegacyReadable(driver, mods, { branchColumnsBackfilled: false })

    // 升级后继续可写：覆盖写旧会话会把 branch 两列写成真值（此前是 NULL），并且读出不变
    const repo = repository.createSqliteSessionRepository(driver, { now: () => 2000 })
    await repo.saveSession(await repo.loadSession('s2'))
    assert.deepEqual(await repository.readSessionBranches(driver, 's1'), [{ sessionId: 's2', messageId: 'm1' }])
  } finally {
    await driver.close()
  }
})
