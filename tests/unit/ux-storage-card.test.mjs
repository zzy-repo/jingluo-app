// [layer: unit | 依赖: 内存 SQL 替身 + 内存 DurableFilePort + 真备份适配器(明文) + 真内容寻址仓 | 耗时: <10s]
//
// 「存储空间」卡片数据口（docs/product/FILE-STORAGE-UX-SPEC.md §2 卡片三）：
//   readSummary：usedBytes / dedupeSavedBytes 的口径，读不到就抛（不返回 0）；
//   clearTempCache：只清 缓存 / 无依赖临时文件 / 超保留旧备份；会话与附件对账不变；
//                   freedBytes 来自「删前现量、删后回读」，不是计划预估。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/ux-storage-card.test.mjs
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'

import { installEndpointsGlobals, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
installEndpointsGlobals()

const { createMobileStorageSummaryDeps, StorageSummaryError } = await loadTsModule(
  'apps/mobile/src/shell/adapters/storageSummaryDeps.ts',
)
const { createMemorySqliteDriver } = await loadTsModule('packages/infrastructure/src/storage/sqlite/memoryDriver.ts')
const { applySqliteSchema } = await loadTsModule('packages/infrastructure/src/storage/sqlite/dbSchema.ts')
const { createSqliteSessionRepository } = await loadTsModule('packages/infrastructure/src/storage/sqlite/repository.ts')
const { createContentAddressedStore } = await loadTsModule('packages/infrastructure/src/filesystem/content-store.ts')
const { createPrivateDirBackupAdapter, createFilePortRename } = await loadTsModule(
  'packages/infrastructure/src/backup/private-dir-adapter.ts',
)
const { FilePortError } = await loadTsModule('packages/contracts/src/files.ts')

const T0 = 1_760_000_000_000
const MIN = 60 * 1000
const SCOPE = 'acct-1'
const sha256Hex = async (bytes) => createHash('sha256').update(Buffer.from(bytes)).digest('hex')
const utf8 = (text) => new TextEncoder().encode(text)
const blob = (size, fill) => new Uint8Array(size).fill(fill)

/** 内存 DurableFilePort：mtime 可控、删除可注入故障（no-op / 联动删除），路径按段边界列举。 */
const createPort = (clock) => {
  const files = new Map()
  const mtimes = new Map()
  const hooks = { beforeRemove: null, skipRemove: new Set(), removed: [] }
  const put = (path, bytes) => {
    files.set(path, new Uint8Array(bytes))
    mtimes.set(path, clock.now)
  }
  const port = {
    files,
    mtimes,
    hooks,
    put,
    async readBytes(path) {
      const bytes = files.get(path)
      if (bytes === undefined) throw new FilePortError('not_found', `no such file: ${path}`)
      return bytes.slice()
    },
    async writeBytes(path, bytes) {
      put(path, bytes)
    },
    async exists(path) {
      return files.has(path)
    },
    async remove(path) {
      if (hooks.beforeRemove !== null) await hooks.beforeRemove(path)
      if (hooks.skipRemove.has(path)) return
      files.delete(path)
      hooks.removed.push(path)
    },
    async list(prefix = '') {
      return [...files.keys()].filter((key) => prefix === '' || key.startsWith(`${prefix}/`)).sort()
    },
    async writeAtomic(path, bytes) {
      put(path, bytes)
      return { path, byteLength: bytes.length, sha256: await sha256Hex(bytes) }
    },
    async renameAtomic(from, to) {
      const bytes = files.get(from)
      if (bytes === undefined) throw new FilePortError('not_found', from)
      files.delete(from)
      put(to, bytes)
    },
    async copyStream(from, to) {
      const bytes = await port.readBytes(from)
      put(to, bytes)
      return { byteLength: bytes.length, sha256: await sha256Hex(bytes) }
    },
    async stat(path) {
      const bytes = files.get(path)
      return bytes === undefined ? null : { byteLength: bytes.length, mtimeMs: mtimes.get(path) ?? 0 }
    },
    async availableDiskBytes() {
      return null
    },
  }
  return port
}

const fileOf = (id, size) => ({ id, serverId: '', name: `${id}.bin`, size, isImage: false, mimeType: 'application/octet-stream' })
const sessionWith = (id, files) => ({
  id,
  title: `会话-${id}`,
  createdAt: 1000,
  updatedAt: 2000,
  messages: [
    { id: `${id}-u1`, role: 'user', content: `带附件的一条 ${id}`, createdAt: 1000, files },
    {
      id: `${id}-a1`,
      role: 'assistant',
      createdAt: 2000,
      status: 'done',
      parentId: `${id}-u1`,
      blocks: [{ type: 'text', text: '答案 🙂', isTemplate: false }],
    },
  ],
})

const setup = async () => {
  const clock = { now: T0 }
  const driver = createMemorySqliteDriver()
  await applySqliteSchema(driver, { now: () => T0 })
  const repo = createSqliteSessionRepository(driver, { now: () => T0 })
  const port = createPort(clock)
  const store = createContentAddressedStore({ files: port, now: () => clock.now, hash: sha256Hex })
  const backupClock = { t: T0 }
  const adapter = createPrivateDirBackupAdapter({
    files: port,
    checksum: { sha256Hex },
    now: () => backupClock.t,
    rename: createFilePortRename(port),
  })
  const makePort = (overrides = {}) =>
    createMobileStorageSummaryDeps({
      driver,
      sessionStore: repo,
      files: port,
      durableFiles: port,
      backup: { adapter, dir: 'backups', scopedDir: () => 'backups' },
      now: () => clock.now,
      ...overrides,
    })

  /** 新原件（进内容寻址仓 + 登记 file_objects），返回 attachmentId。 */
  const addObject = async (bytes) => {
    const receipt = await store.putObject(SCOPE, bytes)
    const id = `att:${receipt.sha256}`
    const existing = await (await driver.prepare('SELECT attachment_id FROM file_objects WHERE attachment_id = ?')).all([id])
    return { id, receipt, registered: existing.length > 0 }
  }
  const registerObject = async (id, receipt, size) => {
    await (
      await driver.prepare(
        'INSERT INTO file_objects (attachment_id, sha256, byte_length, mime_type, bytes, storage_path, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
    ).run([id, receipt.sha256, size, 'application/octet-stream', new Uint8Array(0), receipt.storagePath, T0])
  }
  /** 会话引用附件：saveSession 先建元数据+引用，再补 file_objects 登记（与生产顺序同形）。 */
  const saveWithAttachment = async (sessionId, bytes) => {
    const { id, receipt, registered } = await addObject(bytes)
    await repo.saveSession(sessionWith(sessionId, [fileOf(id, bytes.length)]))
    if (!registered) await registerObject(id, receipt, bytes.length)
    return { id, receipt }
  }
  const saveLegacy = async (sessionId, id, bytes) => {
    await repo.saveSession(sessionWith(sessionId, [fileOf(id, bytes.length)]))
    await (
      await driver.prepare(
        'INSERT INTO file_objects (attachment_id, sha256, byte_length, mime_type, bytes, storage_path, created_at) VALUES (?, ?, ?, ?, ?, NULL, ?)',
      )
    ).run([id, await sha256Hex(bytes), bytes.length, 'application/octet-stream', bytes, T0])
  }
  const mainBytes = async () => {
    let total = 0
    for (const summary of await repo.loadSessionSummaries()) {
      total += utf8(JSON.stringify(await repo.loadSession(summary.id))).length
    }
    return total
  }
  const count = async (table, col) => (await (await driver.prepare(`SELECT ${col} FROM ${table}`)).all()).length
  const counts = async () => ({
    sessions: await count('sessions', 'id'),
    messages: await count('messages', 'message_key'),
    refs: await count('message_attachments', 'attachment_id'),
    meta: await count('attachment_meta', 'id'),
    objects: await count('file_objects', 'attachment_id'),
  })
  const makeBackup = async (at, size = 100) => {
    backupClock.t = at
    const created = await adapter.createBackupSet({
      documents: [{ id: `doc-${at}`, body: 'x'.repeat(size) }],
      attachments: [{ id: `att-${at}`, mime: 'application/octet-stream', bytes: blob(size, 1) }],
    })
    assert.equal(created.ok, true, `造备份失败：${JSON.stringify(created)}`)
    return created.id ?? `b-${at}`
  }
  const sizeOfPaths = (paths) => paths.reduce((sum, path) => sum + (port.files.get(path)?.length ?? 0), 0)
  return {
    clock, driver, repo, port, store, adapter, makePort, saveWithAttachment, saveLegacy,
    mainBytes, counts, makeBackup, sizeOfPaths,
  }
}

const backupPaths = (id) => [`backups/${id}.zip`, `backups/${id}.attachments.zip`, `backups/${id}.manifest.json`]

// ═════════════════════════ readSummary

test('SUMMARY-DEDUPE | 同一原件被两个会话引用：节省 = 一份大小；用量 = 正文 + 一份对象', async () => {
  const h = await setup()
  const original = blob(4096, 7)
  await h.saveWithAttachment('s1', original)
  await h.saveWithAttachment('s2', original)

  const summary = await h.makePort().readSummary()
  assert.equal(summary.dedupeSavedBytes, 4096, '两处引用、盘上一份：节省恰好是一份原件')
  assert.equal(summary.usedBytes, (await h.mainBytes()) + 4096, '用量 = 会话正文(UTF-8) + 去重后的实际对象字节')
  assert.equal(await h.counts().then((c) => c.refs), 2, '前置：确实是两条引用')
})

test('SUMMARY-NO-ATTACHMENTS | 没有附件：节省 0，用量就是会话正文字节（>0，不是 0 冒充）', async () => {
  const h = await setup()
  await h.repo.saveSession(sessionWith('s1', []))
  const summary = await h.makePort().readSummary()
  assert.equal(summary.dedupeSavedBytes, 0)
  assert.equal(summary.usedBytes, await h.mainBytes())
  assert.ok(summary.usedBytes > 0)
})

test('SUMMARY-LEGACY-BLOB | 旧 BLOB 未迁移行：算入用量、不虚增节省', async () => {
  const h = await setup()
  const legacy = blob(1500, 3)
  await h.saveLegacy('s1', 'att:legacy-1', legacy)
  await h.saveLegacy('s2', 'att:legacy-1', legacy).catch(() => undefined) // 同 id 再被引用一次（已存在则不重复登记）
  const shared = blob(2000, 9)
  await h.saveWithAttachment('s3', shared)
  await h.saveWithAttachment('s4', shared)

  const summary = await h.makePort().readSummary()
  assert.equal(summary.dedupeSavedBytes, 2000, '节省只来自已进内容寻址仓的那份重复；旧 BLOB 不参与')
  assert.equal(summary.usedBytes, (await h.mainBytes()) + 2000 + 1500, '旧 BLOB 的字节按附件 id 只算一次')
})

test('SUMMARY-FAIL-LOUD | 读不到就抛带原因的错，绝不返回 0', async () => {
  // ① 会话读不出来
  const h = await setup()
  await h.saveWithAttachment('s1', blob(10, 1))
  const brokenStore = {
    loadSessionSummaries: () => h.repo.loadSessionSummaries(),
    loadSession: async () => {
      throw new Error('disk i/o error')
    },
  }
  await assert.rejects(
    () => h.makePort({ sessionStore: brokenStore }).readSummary(),
    (error) => error instanceof StorageSummaryError && error.kind === 'unreadable' && /disk i\/o error/.test(error.message),
  )
  // ② 引用的原件在盘上不见了
  const h2 = await setup()
  const { receipt } = await h2.saveWithAttachment('s1', blob(10, 2))
  h2.port.files.delete(receipt.storagePath)
  await assert.rejects(
    () => h2.makePort().readSummary(),
    (error) => error instanceof StorageSummaryError && error.kind === 'unreadable' && error.message.includes(receipt.storagePath),
  )
  // ③ 登记表读不出来
  const h3 = await setup()
  const failingDriver = {
    prepare: async (sql) => {
      if (/message_attachments/.test(sql)) throw new Error('no such table')
      return h3.driver.prepare(sql)
    },
  }
  await assert.rejects(
    () => h3.makePort({ driver: failingDriver }).readSummary(),
    (error) => error instanceof StorageSummaryError && /no such table/.test(error.message),
  )
})

test('SUMMARY-BLOCKED | 缺 driver / sessionStore / files：两个方法都报 capability-blocked（不返回 0、不静默）', async () => {
  const blocked = createMobileStorageSummaryDeps({ now: () => T0 })
  for (const call of [() => blocked.readSummary(), () => blocked.clearTempCache()]) {
    await assert.rejects(call, (error) => error.kind === 'capability-blocked' && /driver/.test(error.message))
  }
})

// ═════════════════════════ clearTempCache

const seedClutter = async (h) => {
  const stale = T0 - 60 * MIN
  // 可重建缓存
  h.port.put('cache/thumb-1.bin', blob(300, 1))
  h.port.put('cache/index/idx.bin', blob(200, 2))
  // 临时文件：两份超宽限期的孤儿、一份刚写的（在用）
  h.port.put('staging/abc/1-1.tmp', blob(111, 3))
  h.port.put('objects/abc/ff/deadbeef.tmp-xyz', blob(222, 4))
  h.port.put('staging/abc/2-2.tmp', blob(55, 5))
  for (const path of ['staging/abc/1-1.tmp', 'objects/abc/ff/deadbeef.tmp-xyz']) h.port.mtimes.set(path, stale)
  h.port.mtimes.set('staging/abc/2-2.tmp', T0 - MIN) // 一分钟前：可能正在写
  // 绝不能碰的东西
  h.port.put('restore-staging/k/restore.journal.json', blob(40, 6))
  h.port.put('backups.index/k.json', blob(30, 7))
}

test('CLEAR-SAFE | 只清缓存/孤儿临时文件/超保留旧备份；会话与附件对账前后一致，原件与最新备份仍在', async () => {
  const h = await setup()
  const shared = blob(5000, 8)
  const a = await h.saveWithAttachment('s1', shared)
  await h.saveWithAttachment('s2', shared)
  await seedClutter(h)
  const ids = []
  for (let i = 1; i <= 5; i += 1) ids.push(await h.makeBackup(T0 - (6 - i) * 24 * 60 * MIN, 100 * i))
  const [oldest, second, ...kept] = ids
  const expectedFreed =
    300 + 200 + 111 + 222 + h.sizeOfPaths([...backupPaths(oldest), ...backupPaths(second)])
  const before = await h.counts()
  const summaryBefore = await h.makePort().readSummary()

  const result = await h.makePort().clearTempCache()

  assert.equal(result.freedBytes, expectedFreed, 'freedBytes = 缓存 + 孤儿临时文件 + 两份超额旧备份的实际字节')
  assert.deepEqual(await h.counts(), before, '会话 / 消息 / 引用 / 元数据 / 原件登记 数量清理前后一致')
  assert.ok(h.port.files.has(a.receipt.storagePath), '被引用的原件对象仍在')
  assert.deepEqual(await h.makePort().readSummary(), summaryBefore, '清理不改变占用与去重节省的读数')
  for (const id of kept) for (const path of backupPaths(id)) assert.ok(h.port.files.has(path), `保留的备份文件还在 ${path}`)
  for (const path of [...backupPaths(oldest), ...backupPaths(second)]) assert.ok(!h.port.files.has(path), `超额备份已删 ${path}`)
  for (const path of ['cache/thumb-1.bin', 'cache/index/idx.bin', 'staging/abc/1-1.tmp', 'objects/abc/ff/deadbeef.tmp-xyz']) {
    assert.ok(!h.port.files.has(path), `应清掉 ${path}`)
  }
  for (const path of ['staging/abc/2-2.tmp', 'restore-staging/k/restore.journal.json', 'backups.index/k.json']) {
    assert.ok(h.port.files.has(path), `不该动 ${path}（在用的临时文件 / 迁移与索引数据）`)
  }
})

test('CLEAR-RED-LINES | 最后有效恢复点永远保留；不完整备份与被登记引用的临时路径不动', async () => {
  const h = await setup()
  const ids = []
  for (let i = 1; i <= 4; i += 1) ids.push(await h.makeBackup(T0 - (5 - i) * 24 * 60 * MIN))
  // 最新两份被弄成不完整（缺主归档）：它们不是候选，最新的「完整」备份(ids[1])必须是被保护的恢复点
  for (const id of [ids[3], ids[2]]) h.port.files.delete(`backups/${id}.zip`)
  // 被 file_objects 登记引用的临时路径：即使超龄也不能当孤儿
  h.port.put('staging/abc/ref.tmp', blob(77, 1))
  h.port.mtimes.set('staging/abc/ref.tmp', T0 - 60 * MIN)
  await (
    await h.driver.prepare('INSERT INTO attachment_meta (id, name, size, is_image, mime_type, server_id, schema_version, payload) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
  ).run(['att:r', 'r', 77, 0, 'x', null, 1, '{}'])
  await (
    await h.driver.prepare('INSERT INTO file_objects (attachment_id, sha256, byte_length, mime_type, bytes, storage_path, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
  ).run(['att:r', 'a'.repeat(64), 77, 'x', new Uint8Array(0), 'staging/abc/ref.tmp', T0])

  const result = await h.makePort().clearTempCache()
  assert.equal(result.freedBytes, 0, '完整备份只有两份（在 3 份配额内）、其余不完整、临时文件被引用 ⇒ 没有可清内容')
  for (const id of ids.slice(0, 2)) for (const path of backupPaths(id)) assert.ok(h.port.files.has(path), `完整备份 ${path} 仍在`)
  assert.ok(h.port.files.has('backups/' + ids[3] + '.manifest.json'), '不完整备份原样保留，不替用户做主')
  assert.ok(h.port.files.has('staging/abc/ref.tmp'))
})

test('CLEAR-NOTHING | 没有可清内容 → freedBytes=0 且不报错；清完再清仍是 0', async () => {
  const h = await setup()
  await h.saveWithAttachment('s1', blob(64, 1))
  assert.deepEqual(await h.makePort().clearTempCache(), { freedBytes: 0 })
  await seedClutter(h)
  const first = await h.makePort().clearTempCache()
  assert.ok(first.freedBytes > 0)
  assert.deepEqual(await h.makePort().clearTempCache(), { freedBytes: 0 })
})

test('CLEAR-READBACK | freedBytes 来自删后回读：别处先清掉的不算、删不掉的不算且抛原因', async () => {
  // ① 计划里有 A、B 两份孤儿临时文件；删 A 时另一进程把 B 也清了 ⇒ 计划预估 A+B，实际我们只释放了 A
  const h = await setup()
  const stale = T0 - 60 * MIN
  h.port.put('staging/abc/a.tmp', blob(400, 1))
  h.port.put('staging/abc/b.tmp', blob(900, 2))
  for (const path of ['staging/abc/a.tmp', 'staging/abc/b.tmp']) h.port.mtimes.set(path, stale)
  h.port.hooks.beforeRemove = async (path) => {
    if (path === 'staging/abc/a.tmp') h.port.files.delete('staging/abc/b.tmp')
  }
  const result = await h.makePort().clearTempCache()
  assert.equal(result.freedBytes, 400, '不是预估的 1300：B 在我们动手前已被别处清掉')

  // ② 删除没有真正生效（端口吞掉了 remove）⇒ 不能算释放，且要抛带路径的原因
  const h2 = await setup()
  h2.port.put('cache/ok.bin', blob(500, 1))
  h2.port.put('cache/stuck.bin', blob(800, 2))
  h2.port.hooks.skipRemove.add('cache/stuck.bin')
  await assert.rejects(
    () => h2.makePort().clearTempCache(),
    (error) =>
      error instanceof StorageSummaryError &&
      error.kind === 'clear-failed' &&
      error.freedBytes === 500 &&
      error.message.includes('cache/stuck.bin'),
  )
})

test('CLEAR-ERRORS | 底层列举/删除抛错 → 带具体原因的 clear-failed（不是默默 0）', async () => {
  const h = await setup()
  h.port.put('cache/x.bin', blob(10, 1))
  h.port.hooks.beforeRemove = async () => {
    throw new FilePortError('denied', 'file access denied')
  }
  await assert.rejects(
    () => h.makePort().clearTempCache(),
    (error) => error.kind === 'clear-failed' && /file access denied/.test(error.message),
  )
  const h2 = await setup()
  const listFails = { ...h2.port, list: async () => { throw new FilePortError('unavailable', 'file store unavailable') } }
  await assert.rejects(
    () => h2.makePort({ files: listFails }).clearTempCache(),
    (error) => error instanceof StorageSummaryError && /file store unavailable/.test(error.message),
  )
})

// ═════════════════════════ 装配：槽位在 ports.storageSummary，且是真接线

const createMemoryHostPorts = (files) => ({
  platform: 'ios',
  durableFiles: files,
  files,
  network: {
    fetchJson: async () => ({ status: 200, headers: {}, data: {} }),
    fetchStream: async () => {
      throw new Error('本用例不发流式请求')
    },
  },
  secureStore: (() => {
    const map = new Map()
    return {
      async get(key) {
        return map.has(key) ? map.get(key) : null
      },
      async set(key, value) {
        map.set(key, value)
      },
      async remove(key) {
        map.delete(key)
      },
    }
  })(),
  adapters: (() => {
    const capability = () => ({ status: 'available', reason: 'supported', detail: '' })
    return {
      lifecycle: { capability, snapshot: () => ({ foreground: true, networkOnline: true, updatedAt: T0 }), subscribe: () => () => {} },
      clipboardAudio: { capability: () => ({ clipboard: capability(), audio: capability() }), writeText: async () => {}, readText: async () => '', playCue: async () => {} },
      checkout: { capability, openPayPage: async () => ({ status: 'opened' }), verifyPayment: async () => ({ status: 'verified' }) },
      deviceIdentity: { capability, read: async () => ({ deviceId: 'dev', createdAt: T0 }), rotate: async () => ({ deviceId: 'dev2', createdAt: T0 + 1 }) },
      appUpdate: { capability, installed: async () => ({ version: '1.0.0', versionCode: 1 }), check: async () => ({ kind: 'up-to-date', installed: { version: '1.0.0', versionCode: 1 } }), apply: async () => ({ installed: true, versionCode: 2 }) },
    }
  })(),
  baseUrl: 'https://consume.example.com',
  readTombstones: async () => [],
})

test('WIRED | assembleFullMobileEnvironment 暴露 ports.storageSummary；启动迁出的旧 BLOB 立刻体现在用量里', async () => {
  const assembly = await loadTsModule('apps/mobile/src/shell/adapters/productionAssembly.ts')
  const driver = createMemorySqliteDriver()
  await applySqliteSchema(driver, { now: () => T0 })
  const clock = { now: T0 }
  const files = createPort(clock)
  const legacy = blob(2048, 5)
  // 会话引用它（saveSession 建元数据 + 引用），再补一行未迁移的旧 BLOB 登记
  await createSqliteSessionRepository(driver, { now: () => T0 }).saveSession(
    sessionWith('s-boot', [fileOf('att-boot', legacy.length)]),
  )
  await (
    await driver.prepare('INSERT INTO file_objects (attachment_id, sha256, byte_length, mime_type, bytes, storage_path, created_at) VALUES (?, ?, ?, ?, ?, NULL, ?)')
  ).run(['att-boot', await sha256Hex(legacy), legacy.length, 'application/octet-stream', legacy, T0])

  const env = await assembly.assembleFullMobileEnvironment({ ...createMemoryHostPorts(files), driver })
  const port = env.ports.storageSummary
  assert.equal(typeof port?.readSummary, 'function', 'ports.storageSummary.readSummary 必须存在')
  assert.equal(typeof port?.clearTempCache, 'function', 'ports.storageSummary.clearTempCache 必须存在')

  const migrated = await (await driver.prepare('SELECT storage_path FROM file_objects WHERE attachment_id = ?')).get(['att-boot'])
  assert.ok(migrated.storage_path, '启动迁移已把旧 BLOB 搬进内容寻址仓')
  const summary = await port.readSummary()
  assert.ok(summary.usedBytes > legacy.length, '用量 = 会话正文 + 刚迁出的 2048 字节对象（读的是装配出来的真仓储）')
  assert.equal(summary.dedupeSavedBytes, 0)
  assert.deepEqual(await port.clearTempCache().then((r) => typeof r.freedBytes), 'number')
})

// ═════════════════════════ 孤儿备份归档（设备验收偏差 2）
//
// 「孤儿」= `backups/**` 下有 `b-<ms>.zip` / `b-<ms>.attachments.zip`，同目录却没有 `b-<ms>.manifest.json`
// （清单最后提交：没有清单就永远不会成为恢复点）。回收条件：无清单 + 超过宽限期没动过。
// 「不在计数索引（backups.index）里」**不是**孤儿：清单在、归档在的备份集是有效恢复点，只是显示计数缺一行。

test('ORPHAN-RECLAIM | 无清单且超宽限期的归档被回收；有清单的备份集（含不在计数索引里的）一个字节都不动', async () => {
  const h = await setup()
  const stale = T0 - 60 * MIN
  const older = await h.makeBackup(T0 - 2 * 24 * 60 * MIN, 100)
  const latest = await h.makeBackup(T0 - 24 * 60 * MIN, 120)
  // 计数索引里只有 older：latest 是「有清单但不在索引」的有效备份集（设备上 b-…538204 的形态）
  h.port.put('backups.index/k.json', utf8(JSON.stringify({ schema: 1, scopeId: 'x', sets: { [older]: { sessions: 1 } } })))
  // 孤儿：只有归档没有清单（平铺目录与账号分区目录各一份），都超过宽限期
  h.port.put('backups/b-111.zip', blob(310, 1))
  h.port.put('backups/b-111.attachments.zip', blob(90, 2))
  h.port.put(`backups/${SCOPE}/b-222.zip`, blob(410, 3))
  for (const path of ['backups/b-111.zip', 'backups/b-111.attachments.zip', `backups/${SCOPE}/b-222.zip`]) {
    h.port.mtimes.set(path, stale)
  }
  // 刚写的（一分钟前）：可能正是正在提交的那一份，清单还没落地 ⇒ 不能碰
  h.port.put('backups/b-333.zip', blob(77, 4))
  h.port.mtimes.set('backups/b-333.zip', T0 - MIN)
  // 清单损坏（被适配器拒绝）但清单文件在：不是孤儿，原样保留给人排查
  h.port.put('backups/b-444.zip', blob(66, 5))
  h.port.put('backups/b-444.manifest.json', utf8('not json'))
  for (const path of ['backups/b-444.zip', 'backups/b-444.manifest.json']) h.port.mtimes.set(path, stale)
  const validBefore = [...backupPaths(older), ...backupPaths(latest)].map((p) => [p, h.port.files.get(p)])

  const result = await h.makePort().clearTempCache()

  assert.equal(result.freedBytes, 310 + 90 + 410, 'freedBytes = 三个孤儿归档的实际字节，不多不少')
  for (const path of ['backups/b-111.zip', 'backups/b-111.attachments.zip', `backups/${SCOPE}/b-222.zip`]) {
    assert.ok(!h.port.files.has(path), `孤儿归档应回收 ${path}`)
  }
  for (const path of ['backups/b-333.zip', 'backups/b-444.zip', 'backups/b-444.manifest.json', 'backups.index/k.json']) {
    assert.ok(h.port.files.has(path), `不该动 ${path}（宽限期内 / 清单文件在 / 计数索引）`)
  }
  for (const [path, bytes] of validBefore) {
    assert.deepEqual(h.port.files.get(path), bytes, `索引内外的有效备份集都原样保留 ${path}`)
  }
  const listed = await h.adapter.listBackupSets()
  assert.deepEqual(listed.sets.map((set) => set.id).sort(), [older, latest].sort(), '最新有效恢复点仍可列出')
  assert.deepEqual(await h.makePort().clearTempCache(), { freedBytes: 0 }, '幂等：再清一次没有新东西')
})

test('ORPHAN-RECLAIM | 没有 stat 能力（拿不到 mtime）时孤儿归档一律按「可能在用」保留', async () => {
  const h = await setup()
  await h.makeBackup(T0 - 24 * 60 * MIN, 100)
  h.port.put('backups/b-555.zip', blob(50, 1))
  h.port.mtimes.set('backups/b-555.zip', T0 - 60 * MIN)
  const noStat = { ...h.port, stat: undefined }
  const result = await h.makePort({ durableFiles: noStat }).clearTempCache()
  assert.equal(result.freedBytes, 0)
  assert.ok(h.port.files.has('backups/b-555.zip'))
})
