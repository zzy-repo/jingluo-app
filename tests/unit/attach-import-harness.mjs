// [layer: unit | 辅助模块，不是用例] 带附件导入的真仓储装配：
//   内存 SQLite 驱动（默认 foreign_keys OFF，贴近真机事务连接）+ 真会话仓储 + 真附件仓储
//   + 内容寻址仓（内存 DurableFilePort，路径过 normalizeLogicalPath：含冒号即拒绝，与 Android 口径一致）
//   + 真 createMobileHistoryDeps（journal / 撤销记录 / 结清全是生产实现）。
import { createHash } from 'node:crypto'
import { unzipSync, zipSync } from 'fflate'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

export const { createMemorySqliteDriver } = await loadTsModule('packages/infrastructure/src/storage/sqlite/memoryDriver.ts')
export const schema = await loadTsModule('packages/infrastructure/src/storage/sqlite/dbSchema.ts')
export const history = await loadTsModule('packages/core/src/history/index.ts')
export const hd = await loadTsModule('apps/mobile/src/shell/adapters/historyDeps.ts')
const sessionStoreModule = await loadTsModule('apps/mobile/src/shell/adapters/sessionStore.ts')
const attachmentDepsModule = await loadTsModule('apps/mobile/src/shell/adapters/attachmentDeps.ts')
const { createContentAddressedStore } = await loadTsModule('packages/infrastructure/src/filesystem/content-store.ts')
const { FilePortError, normalizeLogicalPath } = await loadTsModule('packages/contracts/src/files.ts')

export const NOW = 1_764_500_000_000
export const SCOPE = 'default-933b5bde'
export const sha256Hex = async (bytes) => createHash('sha256').update(Buffer.from(bytes)).digest('hex')
export const sameBytes = (a, b) => a instanceof Uint8Array && b instanceof Uint8Array && Buffer.from(a).equals(Buffer.from(b))

/** 内存 DurableFilePort：每个入口都过 normalizeLogicalPath（真机文件端口同口径）。 */
export const createDurableMemoryPort = () => {
  const files = new Map()
  const port = {
    async readBytes(path) {
      const key = normalizeLogicalPath(path)
      const value = files.get(key)
      if (value === undefined) throw new FilePortError('not_found', `no such file: ${key}`)
      return value.slice()
    },
    async writeBytes(path, bytes) {
      files.set(normalizeLogicalPath(path), bytes.slice())
    },
    async exists(path) {
      return files.has(normalizeLogicalPath(path))
    },
    async remove(path) {
      files.delete(normalizeLogicalPath(path))
    },
    async list(prefix = '') {
      const head = prefix === '' ? '' : `${normalizeLogicalPath(prefix)}/`
      return [...files.keys()].filter((key) => head === '' || key.startsWith(head)).sort()
    },
    async writeAtomic(targetPath, bytes) {
      const key = normalizeLogicalPath(targetPath)
      files.set(key, bytes.slice())
      return { path: key, byteLength: bytes.byteLength, sha256: createHash('sha256').update(Buffer.from(bytes)).digest('hex') }
    },
    async renameAtomic(fromPath, toPath) {
      const from = normalizeLogicalPath(fromPath)
      const value = files.get(from)
      if (value === undefined) throw new FilePortError('not_found', `no such file: ${from}`)
      files.set(normalizeLogicalPath(toPath), value)
      files.delete(from)
    },
    async copyStream(fromPath, toPath) {
      const value = await port.readBytes(fromPath)
      files.set(normalizeLogicalPath(toPath), value)
      return { byteLength: value.byteLength, sha256: createHash('sha256').update(Buffer.from(value)).digest('hex') }
    },
    async stat(path) {
      const value = files.get(normalizeLogicalPath(path))
      return value === undefined ? null : { byteLength: value.byteLength, mtimeMs: 0 }
    },
    async availableDiskBytes() {
      return null
    },
  }
  return { files, port }
}

/**
 * 装配一套「真机形状」环境。
 *   foreignKeys: 'off'（默认，真机事务连接）| 'on'
 *   bind: 是否绑内容寻址仓（false = 兼容窗口老路径，原件进 file_objects.bytes）
 */
export const createEnv = async ({ foreignKeys = 'off', bind = true, hook, sessionStoreWrap, attachmentWrap } = {}) => {
  const driver = createMemorySqliteDriver(foreignKeys === 'on' ? { transactionConnectionForeignKeys: true } : {})
  await schema.applySqliteSchema(driver, { now: () => NOW })
  if (foreignKeys === 'on') {
    await driver.exec('PRAGMA foreign_keys = ON')
  }
  const memory = createDurableMemoryPort()
  const store = createContentAddressedStore({ files: memory.port, now: () => NOW, hash: sha256Hex })
  const objects = bind ? { store, scopeId: SCOPE } : undefined
  const repoOptions = { now: () => NOW, hasher: sha256Hex, ...(objects === undefined ? {} : { objects }) }
  let sessionStore = sessionStoreModule.createMobileSessionStore(driver, repoOptions)
  const attachments = attachmentDepsModule.createMobileAttachmentDeps({ driver, hash: sha256Hex, options: repoOptions })
  let attachmentPorts = attachments.port
  if (sessionStoreWrap !== undefined) sessionStore = sessionStoreWrap(sessionStore)
  if (attachmentWrap !== undefined) attachmentPorts = attachmentWrap(attachmentPorts)
  const deps = hd.createMobileHistoryDeps({
    sessionStore,
    attachmentPorts,
    hash: sha256Hex,
    files: memory.port,
    scopeId: SCOPE,
    now: () => NOW,
    ...(hook === undefined ? {} : { txnHook: hook }),
  })
  const recovery = { sessionStore, attachmentPorts, files: memory.port, scopeId: SCOPE, now: () => NOW, hash: sha256Hex }
  return { driver, memory, store, sessionStore, attachmentPorts, deps, recovery, repoOptions }
}

export const rows = async (driver, sql, params = []) => (await driver.prepare(sql)).all(params)
export const count = async (driver, table) => (await rows(driver, `SELECT * FROM ${table}`)).length

export const tableCounts = async (driver) => ({
  sessions: await count(driver, 'sessions'),
  messages: await count(driver, 'messages'),
  message_attachments: await count(driver, 'message_attachments'),
  attachment_meta: await count(driver, 'attachment_meta'),
  file_objects: await count(driver, 'file_objects'),
})

export const readJournal = async (env) => {
  const key = (await env.memory.port.list()).find((path) => path.endsWith('import.journal.json'))
  return key === undefined ? undefined : JSON.parse(new TextDecoder().decode(await env.memory.port.readBytes(key)))
}

// ───────────── fixture：与 /tmp/fixtures/make-fixture.mjs 同形状（3 会话 / 8 消息 / 4 引用 / 3 唯一原件）─────────────

const prng = (seed) => () => {
  seed = (seed + 0x6d2b79f5) >>> 0
  let t = seed
  t = Math.imul(t ^ (t >>> 15), t | 1)
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}
const randomBytes = (size, seed) => {
  const rnd = prng(seed)
  const out = new Uint8Array(size)
  for (let i = 0; i < size; i += 1) out[i] = (rnd() * 256) & 255
  return out
}

export const buildFixtureArchive = async () => {
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...randomBytes(27_269, 1)])
  const txt = new TextEncoder().encode('中文说明 📝\n'.repeat(500)).slice(0, 5863)
  const bin = randomBytes(307_200, 2)
  const defs = [
    { name: 'fixture-图片.png', mimeType: 'image/png', bytes: png },
    { name: 'fixture-说明.txt', mimeType: 'text/plain', bytes: txt },
    { name: 'fixture-随机300KB.bin', mimeType: 'application/octet-stream', bytes: bin },
  ]
  const atts = []
  for (const def of defs) {
    const sha = await sha256Hex(def.bytes)
    atts.push({ id: `att:${sha}`, name: def.name, mimeType: def.mimeType, size: def.bytes.byteLength, sha256: sha, bytes: def.bytes })
  }
  const [aPng, aTxt, aBin] = atts
  const ref = (a) => ({ id: a.id, name: a.name, mimeType: a.mimeType, size: a.size, sha256: a.sha256 })
  let t = Date.parse('2026-11-30T08:00:00Z')
  const mkSession = (n, title, items) => {
    const id = `fx-s${n}`
    const messages = []
    let parent = null
    items.forEach(([role, content, files], index) => {
      const msgId = `${id}-m${index + 1}`
      messages.push({
        id: msgId,
        role,
        parentId: parent,
        content,
        createdAt: (t += 1000),
        attachments: (files ?? []).map(ref),
      })
      parent = msgId
    })
    return { id, title, rootMessageId: messages[0].id, createdAt: messages[0].createdAt, updatedAt: t, messages }
  }
  const sessions = [
    mkSession(1, 'fixture-01 图片与文本附件 🖼️', [['user', '请看看这张图和这份说明 😀', [aPng, aTxt]], ['assistant', '收到 ✅']]),
    mkSession(2, 'fixture-02 共享图片与大文件 📎', [
      ['user', '同一张图 + 300KB 二进制 🔧', [aPng, aBin]],
      ['assistant', '同一份图片按内容去重。'],
      ['user', '你好，世界 🌏'],
      ['assistant', '确认无误 👍'],
    ]),
    mkSession(3, 'fixture-03 无附件纯文本 💬', [['user', '今天天气怎么样？☀️'], ['assistant', '这是一份无附件会话的回复 🙂']]),
  ]
  const doc = { formatVersion: 1, requiredFeatures: ['sessions', 'message-tree', 'attachments'], sessions }
  const originals = new Map(atts.map((a) => [a.id, a.bytes]))
  const entries = history.encodeArchive(doc, originals)
  // 与移动端同路径：ZIP（manifest 在首位）→ unzip → inspectArchive
  const zipped = zipSync(Object.fromEntries(entries.map((e) => [e.path, e.bytes])), { level: 6 })
  const back = unzipSync(zipped)
  const readEntries = entries.map((e) => ({ path: e.path, bytes: back[e.path] }))
  return { atts, sessions, entries: readEntries }
}

/** inspect → plan(merge) → commitImport（真保护点守卫由 deps.protection 提供）。 */
export const runImport = async (env, entries) => {
  const inspection = history.inspectArchive(entries)
  const plan = history.planImport(inspection, { sessionIds: [], attachments: [] }, { strategy: 'merge' })
  return history.commitImport(
    { plan, document: inspection.document, originals: inspection.originals },
    env.deps.commit,
    env.deps.protection,
  )
}

export const exportAll = async (env) => history.exportHistory(env.deps.export)
