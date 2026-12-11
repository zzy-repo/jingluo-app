// [layer: unit | 依赖: 无（纯 Node） | 耗时: <2s]
//
// 用户本地数据兼容性金样（特征化测试）。
//
// 背景：老用户的数据已经躺在设备上——SQLite 库文件 `jingluo-main.db`、旧 Capacitor 版的 IndexedDB `chat-demo`（v15）、
// Web 端的快照键。把存储实现从根 `src/` 搬进 `packages/infrastructure` 时，**这些名字、表结构、版本号一个字都不能变**，
// 否则新版本打开旧库会“看不见”旧数据，或者把它当成更高版本直接拒绝。
//
// 金样文件 `tests/fixtures/storage-compat-golden.json` 由**搬迁前**的实现生成。要改它，必须人工确认
// “旧用户的库仍然能被读出来”，不是“让测试变绿”。
//
//   [1] SQLite：库文件名 / 快照键 / 每张表的 schema_version / 全部建库 DDL 逐条一致
//   [2] 旧 IndexedDB：库名与版本号一致
//   [3] DDL 只增不减：旧库里的每张表在新 DDL 里仍然存在（新增表允许，删表/改名不允许）
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

// 搬迁后只改这三行路径，断言本身不动
const SCHEMA = 'packages/infrastructure/src/storage/sqlite/dbSchema.ts'
const IDB_REPO = 'packages/infrastructure/src/storage/idb/idbSessionRepository.ts'
const IDB_COMPACTION = 'packages/infrastructure/src/storage/idb/compactionStore.ts'

const golden = JSON.parse(fs.readFileSync(new URL('../fixtures/storage-compat-golden.json', import.meta.url), 'utf8'))
const schema = await loadTsModule(SCHEMA)
const idb = await loadTsModule(IDB_REPO)
const cmp = await loadTsModule(IDB_COMPACTION)

test('[1] SQLite 表版本与建库 DDL 与金样逐条一致', () => {
  assert.deepEqual(
    schema.TABLE_SCHEMAS.map((t) => ({ table: t.table, version: t.version })),
    golden.sqlite.tableSchemas,
    '表清单或 schema_version 变了：旧库会被当成未知版本',
  )
  assert.deepEqual([...schema.SQLITE_SCHEMA_STATEMENTS], golden.sqlite.ddl, '建库 DDL 变了')
  assert.deepEqual(schema.SESSION_BRANCH_COLUMNS, golden.sqlite.sessionBranchColumns)
  assert.equal(schema.SESSION_BRANCH_INDEX, golden.sqlite.sessionBranchIndex)
  assert.equal(schema.FILE_OBJECTS_STORAGE_PATH_COLUMN, golden.sqlite.fileObjectsStoragePathColumn)
})

test('[2] 旧 IndexedDB 库名与版本号不变（chat-demo v15 / jingluo-compaction v1）', () => {
  assert.equal(idb.CHAT_DB_NAME, golden.legacyIdb.name)
  assert.equal(idb.DB_VERSION, golden.legacyIdb.version)
  assert.equal(cmp.IDB_COMPACTION_DB_NAME, golden.legacyIdb.compactionDb)
  assert.equal(cmp.IDB_COMPACTION_DB_VERSION, golden.legacyIdb.compactionVersion)
})

test('[3] DDL 只增不减：金样里的每张表与每个索引现在仍然存在', () => {
  const now = schema.SQLITE_SCHEMA_STATEMENTS.join('\n')
  for (const stmt of golden.sqlite.ddl) {
    const m = /CREATE (?:TABLE|INDEX) IF NOT EXISTS\s+(\w+)/.exec(stmt)
    if (m) assert.ok(now.includes(m[1]), `旧库里的 ${m[1]} 在新 DDL 里消失了`)
  }
})
