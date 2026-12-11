// [layer: unit | 依赖: fake-indexeddb（真 IDB 语义，不是内存 driver 冒充） | 耗时: <3s]
//
// Web 端用户数据的**真实持久路径**：persistentDriver（内存 SQL 引擎）→ createWebSqliteSnapshot → createIdbByteStore
// → IndexedDB 库 `chat-demo-sqlite` 里键 `jingluo-main.db.snapshot.json`（装配见 apps/mobile/app/_layout.tsx）。
// 内存 driver 表达不了「IDB 里躺着一份旧快照文本」这一层，所以这里用 fake-indexeddb 把整条链真跑：
//
//   [1] 旧快照（tests/fixtures/web-sqlite-snapshot-legacy.json，由修复前 DDL + 旧形状行生成）预先放进 IDB 的该键，
//       新位置的 persistentDriver 装回后，repository 读出 = 写死的字面量（同 storage-legacy-read-compat）
//   [2] 新位置写入后，IDB 里该键的快照文本被更新；用**第二个全新实例**（模拟刷新页面）再读，数据仍在且不变
//   [3] 键名 / IDB 库名不变
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { test } from 'node:test'

import { installEndpointsGlobals, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'
import { EXPECT_S1, assertLegacyReadable } from '../helpers/legacy-storage-expect.mjs'

await import('fake-indexeddb/auto')
installTsResolve()
installEndpointsGlobals()

const PERSISTENT_DRIVER = 'packages/infrastructure/src/storage/sqlite/persistentDriver.ts'
const SCHEMA = 'packages/infrastructure/src/storage/sqlite/dbSchema.ts'
const REPOSITORY = 'packages/infrastructure/src/storage/sqlite/repository.ts'

const { createPersistentSqliteDriver } = await loadTsModule(PERSISTENT_DRIVER)
const schema = await loadTsModule(SCHEMA)
const repository = await loadTsModule(REPOSITORY)
const { createIdbByteStore } = await loadTsModule('packages/infrastructure/src/filesystem/idb.ts')
const snapshotAdapter = await loadTsModule('apps/mobile/src/shell/adapters/webSqliteSnapshot.ts')
const settingsDeps = await loadTsModule('apps/mobile/src/shell/adapters/settingsDeps.ts')
const memoryDeps = await loadTsModule('apps/mobile/src/shell/adapters/memoryDeps.ts')
const sqlAdapter = await loadTsModule('apps/mobile/src/shell/adapters/sql.ts')
const mods = { repository, settingsDeps, memoryDeps, sqlAdapter }

const legacySnapshotText = fs.readFileSync(new URL('../fixtures/web-sqlite-snapshot-legacy.json', import.meta.url), 'utf8')

// 与 apps/mobile/app/_layout.tsx 同一套装配（库名 chat-demo-sqlite，键取适配器默认值）
const IDB_DB_NAME = 'chat-demo-sqlite'
const SNAPSHOT_KEY = 'jingluo-main.db.snapshot.json'

const makeStore = () => createIdbByteStore({ factory: globalThis.indexedDB, dbName: IDB_DB_NAME })
const makeDriver = (store) => createPersistentSqliteDriver(snapshotAdapter.createWebSqliteSnapshot(store))
const rawSnapshot = async (store) => {
  const bytes = await store.get(SNAPSHOT_KEY)
  return bytes === undefined || bytes === null ? null : new TextDecoder().decode(bytes)
}

test('[3] 快照键名与 IDB 库名不变', () => {
  assert.equal(snapshotAdapter.WEB_SQLITE_SNAPSHOT_KEY, SNAPSHOT_KEY)
  assert.equal(SNAPSHOT_KEY, 'jingluo-main.db.snapshot.json')
})

test('[1][2] IDB 里的旧快照经新位置装回可读；写入后刷新（新实例）仍读得出，旧数据不变', async () => {
  const store = makeStore()
  await store.put(SNAPSHOT_KEY, new TextEncoder().encode(legacySnapshotText))
  assert.equal(await rawSnapshot(store), legacySnapshotText, '前置：旧快照确实在 IDB 的该键里')

  // —— 第一次启动：装回 → 启动序列 applySqliteSchema（幂等，不得弄丢数据）→ 读出
  const first = makeDriver(store)
  try {
    await schema.applySqliteSchema(first, { now: () => 1000 })
    await assertLegacyReadable(first, mods)

    // 写入：新增一个会话 + 覆盖写旧会话（走 repository 的真实写路径）
    const repo = repository.createSqliteSessionRepository(first, { now: () => 2000 })
    await repo.saveSession({ id: 's9', title: '刷新前新写的', createdAt: 1800000000000, updatedAt: 1800000000001, messages: [] })
    await repo.saveSession(await repo.loadSession('s1'))
    await first.flush()
  } finally {
    await first.close()
  }

  const afterWrite = await rawSnapshot(store)
  assert.notEqual(afterWrite, null)
  assert.notEqual(afterWrite, legacySnapshotText, '写入后 IDB 里的快照文本必须已更新（写穿）')
  assert.doesNotThrow(() => JSON.parse(afterWrite))

  // —— 「刷新页面」：同一个 IDB、全新的驱动实例
  const second = makeDriver(makeStore())
  try {
    await schema.applySqliteSchema(second, { now: () => 3000 })
    const repo = repository.createSqliteSessionRepository(second, { now: () => 3000 })
    assert.deepEqual(await repo.loadSession('s1'), EXPECT_S1, '旧会话读出必须与写死的字面量一致（含未知字段、块、附件）')
    const s9 = await repo.loadSession('s9')
    assert.equal(s9.title, '刷新前新写的')
    const ids = (await repo.loadSessionSummaries()).map((s) => s.id)
    assert.deepEqual(ids, ['s1', 's2', 's3', 's9'])
    const blob = await repo.loadFile('att1')
    assert.deepEqual([...new Uint8Array(await blob.arrayBuffer())], [1, 2, 3], '旧附件 BLOB 刷新后仍在')
  } finally {
    await second.close()
  }
})
