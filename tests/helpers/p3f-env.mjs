// P3-f 测试公共装配：fake-indexeddb（缺依赖直接抛错，不 skip）、合成数据（含二进制附件与「缺图」）、现场/快照库转储。
// 全是合成数据，不含任何真实用户内容。fake-indexeddb 不是真机 IDB：强杀/断电/真实磁盘满仍是 NOT_RUN。
import { installTsResolve } from './dom-env.mjs'

installTsResolve()
await import('fake-indexeddb/auto')

export const { openDB } = await import('idb')
export const backends = await import('../../src/services/chat/protection/idbBackends.ts')
export const { createHistoryCommitGuard } = await import('../../src/services/chat/protection/guard.ts')
export const { DEVICE_SCOPE_ID, createIdbSnapshotPort, readLiveCountsFrom } = await import('../../src/services/chat/protection/idbAdapter.ts')
export const { canonicalBytes, webCryptoSha256 } = await import('../../src/services/chat/protection/canonical.ts')
export const { createSnapshotKeyRing } = await import('../../src/services/chat/protection/snapshotCrypto.ts')

/**
 * W9-03：默认加密端口（快照密钥环）。
 *
 * 为什么恢复侧需要它：W9-03 之后恢复入口先过判定，其中一道是「这一代声明的密钥版本是否已被擦除」。
 * 没有密钥环端口 ⇒ 判定不了 ⇒ `key-ring-unreadable` **拒绝恢复**（正确行为，见
 * `snapshotKeyManager.openHostSnapshotSecureStore` 在 Node 里抛 `unavailable`）。
 * 所以单测必须显式注入一对端口 —— 复用 W8-00 的 `snapshot-crypto-fixture.mjs`（内存 SecureStore +
 * node:crypto），不另造一套。整个进程只造一份：同一个 `store` 才能同时被「写快照」与「判可读性」看到。
 */
const cryptoFixtureModule = await import('./snapshot-crypto-fixture.mjs')
let cryptoFixture
export const snapshotCrypto = async () => (cryptoFixture ??= await cryptoFixtureModule.createSnapshotCryptoFixture())
/** 与 {@link snapshotCrypto} 同一个 store 的密钥环视图（恢复判定用的只读端口）。 */
export const snapshotKeyRing = async () => createSnapshotKeyRing((await snapshotCrypto()).store)

const wipeOne = (name) =>
  new Promise((resolve) => {
    const r = indexedDB.deleteDatabase(name)
    r.onsuccess = resolve
    r.onerror = resolve
    r.onblocked = resolve
  })
export const reset = async () => {
  await wipeOne(backends.LIVE_DB_NAME)
  await wipeOne(backends.PROTECTION_DB_NAME)
}

/** 确定性伪随机字节（线性同余），覆盖 0..255 全部取值。 */
export const bytesOf = (seed, length) => {
  const out = new Uint8Array(length)
  let x = seed >>> 0
  for (let i = 0; i < length; i += 1) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0
    out[i] = i < 256 ? i : x >>> 24
  }
  return out
}

const userMsg = (id, text, fileIds) => ({
  id, role: 'user', content: text, createdAt: 1,
  files: fileIds.map((f) => ({ id: f, name: `${f}.bin`, mimeType: 'image/png' })),
})
export const sampleSessions = () => [
  { id: 's1', title: '会话一 ✓', createdAt: 10, updatedAt: 20, rootMessageId: 'm1', pinnedAt: 99,
    messages: [userMsg('m1', '带两个附件 🐋', ['f1', 'f2'])] },
  { id: 's2', title: 'missing', createdAt: 11, updatedAt: 21, messages: [userMsg('m2', '引用缺失附件', ['f1', 'fx'])] },
  { id: 's3', title: 'plain', createdAt: 12, updatedAt: 22, messages: [] },
]
export const sampleFiles = () => [
  { id: 'f1', blob: new Blob([bytesOf(7, 300)], { type: 'image/png' }) },
  { id: 'f2', blob: new Blob([bytesOf(9, 70000)], { type: 'image/png' }) },
]

export const seedLive = async ({ sessions = sampleSessions(), files = sampleFiles() } = {}) => {
  const db = await openDB(backends.LIVE_DB_NAME, 12, {
    upgrade(d) {
      d.createObjectStore('sessions', { keyPath: 'id' })
      d.createObjectStore('files', { keyPath: 'id' })
      d.createObjectStore('sessionsStaging', { keyPath: 'id' })
      d.createObjectStore('filesStaging', { keyPath: 'id' })
      d.createObjectStore('sessionSummaries', { keyPath: 'id' }).createIndex('fileIds', 'fileIds', { multiEntry: true })
    },
  })
  for (const s of sessions) {
    await db.put('sessions', s)
    await db.put('sessionSummaries', { id: s.id, title: s.title, createdAt: s.createdAt, updatedAt: s.updatedAt,
      ...(s.pinnedAt === undefined ? {} : { pinnedAt: s.pinnedAt }),
      fileIds: [...new Set(s.messages.flatMap((m) => (m.role === 'user' ? m.files.map((f) => f.id) : [])))] })
  }
  for (const f of files) { await db.put('files', f) }
  db.close()
}

/** 现场全量转储：会话 canonical 字节、摘要、附件字节与 MIME、暂存库条数。逐字节可比。 */
export const dumpLive = async () => {
  const db = await openDB(backends.LIVE_DB_NAME)
  const out = { sessions: {}, summaries: {}, files: {}, staging: 0 }
  for (const s of await db.getAll('sessions')) { out.sessions[s.id] = Buffer.from(canonicalBytes(s)).toString('hex') }
  for (const s of await db.getAll('sessionSummaries')) { out.summaries[s.id] = Buffer.from(canonicalBytes(s)).toString('hex') }
  for (const f of await db.getAll('files')) {
    out.files[f.id] = `${f.blob.type}|${Buffer.from(await f.blob.arrayBuffer()).toString('hex')}`
  }
  out.staging = (await db.count('sessionsStaging')) + (await db.count('filesStaging'))
  db.close()
  return out
}

/** 破坏现场：清空会话/摘要/附件并塞入一条垃圾会话（用来证明恢复真的写回了东西）。 */
export const corruptLive = async () => {
  const db = await openDB(backends.LIVE_DB_NAME)
  for (const n of ['sessions', 'sessionSummaries', 'files']) { await db.clear(n) }
  await db.put('sessions', { id: 'junk', title: 'junk', createdAt: 1, updatedAt: 1, messages: [] })
  await db.put('sessionSummaries', { id: 'junk', title: 'junk', createdAt: 1, updatedAt: 1, fileIds: [] })
  db.close()
}

export const dumpProtection = async () => {
  const db = await openDB(backends.PROTECTION_DB_NAME)
  const gens = (await db.getAll('generations')).sort((a, b) => a.generation - b.generation)
  const objects = {}
  for (const k of await db.getAllKeys('objects')) { objects[String(k)] = Buffer.from(await db.get('objects', k)).toString('hex') }
  db.close()
  return { gens, objects }
}

export const guardFor = (operation, over = {}) => createHistoryCommitGuard(operation, over)
