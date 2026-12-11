// [layer: unit | 依赖: 无（内存 SQL 引擎 + 内存版快照存储 + 假 Web Locks） | 耗时: <3s]
//
// PER-01（P0，数据丢失）：Web 多标签页共用同一个 IDB 快照键（jingluo-main.db.snapshot.json）。
// 旧实现：每个标签页只在首次用到时装载一次快照，之后每次写都把「本实例内存里的整库」写回同一个键，
// 后写的标签页整库覆盖先写的 —— 另一个标签页新建的会话刷新后整条消失，且没有任何报错。
//
// 修法（persistentDriver.ts）：
//   · 每次写操作 = 「抢锁 → 读存储里的快照文本 → 与本实例上次落盘/装载的文本不同就先重载 → 执行本次写 → 落盘」；
//   · 锁用 Web Locks（navigator.locks），不可用时退化为进程内互斥 + 落盘前的版本（文本）比对，
//     比对发现被别人改过就丢弃本次内存改动、重载并**拒绝写入**（失败可见，不静默覆盖）。
//   · 快照文本格式一字不改（旧快照照常装回；不引入新字段，所以不需要迁移）。
//
// 红线：快照键 / 库名 / DDL / schema_version 都不在本文件的改动面；这里只验证并发写不丢会话。
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installEndpointsGlobals, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
installEndpointsGlobals()

const { createPersistentSqliteDriver } = await loadTsModule('packages/infrastructure/src/storage/sqlite/persistentDriver.ts')
const schema = await loadTsModule('packages/infrastructure/src/storage/sqlite/dbSchema.ts')
const repoMod = await loadTsModule('packages/infrastructure/src/storage/sqlite/repository.ts')

const tick = () => new Promise((resolve) => setTimeout(resolve, 1))

/** 所有「标签页」共用的存储单元（= IDB 里那一个键）。load/save 都是异步的，给并发留出交错窗口。 */
const makeSharedStore = (initial = null) => {
  const cell = { text: initial, saves: 0, saveError: null }
  const persistence = {
    load: async () => {
      await tick()
      return cell.text
    },
    save: async (text) => {
      await tick()
      if (cell.saveError !== null) throw cell.saveError
      cell.text = text
      cell.saves += 1
    },
  }
  return { cell, persistence }
}

/** 跨「标签页」共享的假 Web Locks：同名锁严格互斥，按请求顺序放行。 */
const makeFakeLocks = () => {
  const queues = new Map()
  const calls = []
  return {
    calls,
    request: async (name, options, callback) => {
      calls.push({ name, mode: options?.mode })
      const previous = queues.get(name) ?? Promise.resolve()
      let release
      const mine = new Promise((resolve) => {
        release = resolve
      })
      queues.set(name, previous.then(() => mine))
      await previous
      try {
        return await callback({ name })
      } finally {
        release()
      }
    },
  }
}

const session = (id) => ({ id, title: id, createdAt: 1, updatedAt: 1, messages: [] })

const openTab = async (persistence, options) => {
  const driver = createPersistentSqliteDriver(persistence, options)
  await schema.applySqliteSchema(driver, { now: () => 1 })
  await driver.ready()
  return { driver, repo: repoMod.createSqliteSessionRepository(driver) }
}

const idsAfterRefresh = async (persistence) => {
  const tab = await openTab(persistence)
  try {
    return (await tab.repo.loadSessionSummaries()).map((s) => s.id).sort()
  } finally {
    await tab.driver.close()
  }
}

test('[1] 复现脚本场景（无 Web Locks）：A 先写、B 后写，刷新后两个会话都在', async () => {
  const { persistence } = makeSharedStore()
  const tabA = await openTab(persistence, { locks: null })
  const tabB = await openTab(persistence, { locks: null }) // 两个标签页都已装载（此时库为空）
  await tabA.repo.saveSession(session('from-tab-A'))
  await tabB.repo.saveSession(session('from-tab-B')) // B 的内存里没有 A 的会话
  assert.deepEqual(await idsAfterRefresh(persistence), ['from-tab-A', 'from-tab-B'])
  await tabA.driver.close()
  await tabB.driver.close()
})

test('[2] 有 Web Locks：两个标签页同时写，刷新后两个会话都在，且每次写都走了独占锁', async () => {
  const { persistence } = makeSharedStore()
  const locks = makeFakeLocks()
  const tabA = await openTab(persistence, { locks })
  const tabB = await openTab(persistence, { locks })
  await Promise.all([tabA.repo.saveSession(session('from-tab-A')), tabB.repo.saveSession(session('from-tab-B'))])
  assert.deepEqual(await idsAfterRefresh(persistence), ['from-tab-A', 'from-tab-B'])
  assert.ok(locks.calls.length > 0, '写操作必须经过 Web Locks')
  assert.ok(locks.calls.every((c) => c.mode === 'exclusive'), '锁必须是独占模式')
  await tabA.driver.close()
  await tabB.driver.close()
})

test('[3] 有 Web Locks：两个标签页交替并发写多条，全部保留（无丢失更新）', async () => {
  const { persistence } = makeSharedStore()
  const locks = makeFakeLocks()
  const tabA = await openTab(persistence, { locks })
  const tabB = await openTab(persistence, { locks })
  const writes = []
  for (let i = 0; i < 5; i += 1) {
    writes.push(tabA.repo.saveSession(session(`a${i}`)))
    writes.push(tabB.repo.saveSession(session(`b${i}`)))
  }
  await Promise.all(writes)
  const expected = ['a0', 'a1', 'a2', 'a3', 'a4', 'b0', 'b1', 'b2', 'b3', 'b4']
  assert.deepEqual(await idsAfterRefresh(persistence), expected)
  // 两个标签页自己的内存视图在下一次写之后也都是完整的
  assert.deepEqual((await tabA.repo.loadSessionSummaries()).length >= 5, true)
  await tabA.driver.close()
  await tabB.driver.close()
})

test('[4] 同一会话被两个标签页先后改写：后写者生效，其它会话不受影响（最后写入者胜，不丢别的行）', async () => {
  const { persistence } = makeSharedStore()
  const locks = makeFakeLocks()
  const tabA = await openTab(persistence, { locks })
  const tabB = await openTab(persistence, { locks })
  await tabA.repo.saveSession(session('shared'))
  await tabA.repo.saveSession(session('only-a'))
  await tabB.repo.renameSession('shared', '改自B')
  const refreshed = await openTab(persistence)
  assert.equal((await refreshed.repo.loadSession('shared')).title, '改自B')
  assert.ok(await refreshed.repo.loadSession('only-a'), 'A 独有的会话不能因为 B 的改名丢失')
  await refreshed.driver.close()
  await tabA.driver.close()
  await tabB.driver.close()
})

test('[5] 无 Web Locks 的并发退化路径：被别人改过的快照不会被静默覆盖——要么合并成功，要么本次写入失败且可见', async () => {
  const { persistence } = makeSharedStore()
  const tabA = await openTab(persistence, { locks: null })
  const tabB = await openTab(persistence, { locks: null })
  await tabA.repo.saveSession(session('from-tab-A'))
  // 模拟「不遵守锁」的第三方（比如旧版本标签页）在 B 落盘前改了快照：B 的写入必须发现版本不一致
  const rogue = await openTab(persistence, { locks: null })
  await rogue.repo.saveSession(session('from-rogue'))
  await tabB.repo.saveSession(session('from-tab-B'))
  const ids = await idsAfterRefresh(persistence)
  for (const id of ['from-tab-A', 'from-rogue', 'from-tab-B']) {
    assert.ok(ids.includes(id), `${id} 丢失：${JSON.stringify(ids)}`)
  }
  await tabA.driver.close()
  await tabB.driver.close()
  await rogue.driver.close()
})

test('[6] 存储里的快照被写坏：本标签页写入失败并保留原文本，不会用内存库覆盖它（不替用户删数据）', async () => {
  const { cell, persistence } = makeSharedStore()
  const tabA = await openTab(persistence, { locks: null })
  await tabA.repo.saveSession(session('keep'))
  const good = cell.text
  cell.text = '{这不是合法 JSON'
  await assert.rejects(tabA.repo.saveSession(session('new')))
  assert.equal(cell.text, '{这不是合法 JSON', '坏快照不许被覆盖（留给启动序列/人工处理）')
  cell.text = good
  await tabA.driver.close()
})

test('[7] 旧格式快照（只有引擎 dump，没有任何新字段）照常装回，数据不变', async () => {
  const seed = makeSharedStore()
  const first = await openTab(seed.persistence, { locks: null })
  await first.repo.saveSession(session('legacy'))
  await first.driver.close()
  const legacyText = seed.cell.text
  const parsed = JSON.parse(legacyText)
  assert.deepEqual(Object.keys(parsed).sort(), ['foreignKeys', 'indexes', 'lastInsertRowId', 'tables', 'version'], '快照文本格式不得新增字段')
  assert.deepEqual(await idsAfterRefresh(seed.persistence), ['legacy'])
})

test('[8] 事务落盘失败回滚归档记录，重试同一批记录保留其他标签页的写入', async (t) => {
  const { cell, persistence } = makeSharedStore()
  const locks = makeFakeLocks()
  const tabA = await openTab(persistence, { locks })
  const tabB = await openTab(persistence, { locks })
  t.after(async () => {
    await tabA.driver.close()
    await tabB.driver.close()
  })
  await tabA.driver.exec('CREATE TABLE imported (id TEXT PRIMARY KEY)')
  await tabB.driver.exec("INSERT INTO imported (id) VALUES ('other-tab-before')")
  const read = await tabA.driver.prepare('SELECT id FROM imported ORDER BY id')
  const archive = ['archive-1', 'archive-2']
  const importArchive = () => tabA.driver.transaction(async (tx) => {
    const insert = await tx.prepare('INSERT INTO imported (id) VALUES (?)')
    for (const id of archive) await insert.run([id])
  })
  const durableBefore = cell.text
  const error = new Error('snapshot save failed')
  cell.saveError = error
  await assert.rejects(importArchive, (cause) => cause === error)
  cell.saveError = null
  assert.equal(cell.text, durableBefore)
  assert.deepEqual(await read.all(), [{ id: 'other-tab-before' }])
  await Promise.all([
    importArchive(),
    tabB.driver.exec("INSERT INTO imported (id) VALUES ('other-tab-after')"),
  ])
  const reopened = createPersistentSqliteDriver(persistence, { locks })
  t.after(() => reopened.close())
  assert.deepEqual(await (await reopened.prepare(read.sql)).all(), [
    { id: 'archive-1' }, { id: 'archive-2' }, { id: 'other-tab-after' }, { id: 'other-tab-before' },
  ])
})

test('[9] 首次 exec 落盘失败恢复空库，同一 DDL 可重试', async (t) => {
  const { cell, persistence } = makeSharedStore()
  const driver = createPersistentSqliteDriver(persistence, { locks: null })
  t.after(() => driver.close())
  const ddl = 'CREATE TABLE imported (id TEXT PRIMARY KEY)'
  const error = new Error('first snapshot save failed')
  cell.saveError = error
  await assert.rejects(() => driver.exec(ddl), (cause) => cause === error)
  cell.saveError = null
  assert.equal(cell.text, null)
  await driver.exec(ddl)
  assert.deepEqual(await (await driver.prepare('SELECT id FROM imported')).all(), [])
})

test('[10] 语句 run 落盘失败后 flush 不会保存失败变更，同一句柄可以重试', async (t) => {
  const { cell, persistence } = makeSharedStore()
  const driver = createPersistentSqliteDriver(persistence, { locks: null })
  t.after(() => driver.close())
  await driver.exec('CREATE TABLE imported (id TEXT PRIMARY KEY)')
  const insert = await driver.prepare('INSERT INTO imported (id) VALUES (?)')
  const read = await driver.prepare('SELECT id FROM imported')
  const durableBefore = cell.text
  const error = new Error('statement snapshot save failed')
  cell.saveError = error
  await assert.rejects(() => insert.run(['archive']), (cause) => cause === error)
  cell.saveError = null
  await driver.flush()
  assert.equal(cell.text, durableBefore)
  assert.equal(await read.get(), undefined)
  assert.equal((await insert.run(['archive'])).changes, 1)
  assert.deepEqual(await read.get(), { id: 'archive' })
})
