// [layer: unit | 依赖: 无（纯 Node） | 耗时: <10s]
// P3-g 加密归档：往返 / 已知答案(KAT) / 格式字段 / 与真实 exportArchive 的衔接。
//   node --import ./tests/helpers/injected.mjs tests/unit/p3g-encrypted-archive.test.mjs
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { test } from 'node:test'
import { installTsResolve } from '../helpers/dom-env.mjs'
import { createDeterministicPort, createNodePort } from '../helpers/p3g-node-port.mjs'
import { referenceEncrypt } from '../helpers/p3g-reference.mjs'

// 加密信封已下沉到 `@jingluo/infrastructure/archive`（Phase 4）；旧路径是 `export *` 门面，
// 门面里的相对 import 写的是 `.js`（NodeNext 约定），裸 Node 不会自己换后缀 —— 与本域其它用例同一套钩子。
installTsResolve()

const enc = await import('../../src/services/chat/history/encryptedArchive.ts')
const web = await import('../../src/services/chat/history/encryptedArchiveWebCrypto.ts')
const { encryptArchive, decryptArchive, isEncryptedArchive } = enc

const ITER = enc.MIN_PBKDF2_ITERATIONS
const PASS = 'correct horse battery'
const port = createNodePort()
const same = (a, b, msg) => assert.ok(Buffer.from(a).equals(Buffer.from(b)), msg)

const KAT_HEX =
  '4a4c454e434152430001006f013d3e3f4041424344454647480000000f0114000186a02122232425262728292a2b2c2d2e2f303132333435363738393a3b3c99046b0468334eaf55beaf955a78e11c736939dd766e15ee34f119709ab59070545c2d5d3c685e138f8b41e60d09ccf188a89db141d51268a368619627933c33f96bd8b5dea9ddcdf1f1fa139b03e0'
const KAT_PLAIN = new TextEncoder().encode('jingluo-p3g-kat')

test('常量：下限 100000、默认 600000', () => {
  assert.equal(enc.MIN_PBKDF2_ITERATIONS, 100_000)
  assert.equal(enc.DEFAULT_PBKDF2_ITERATIONS, 600_000)
  assert.ok(enc.MAX_PBKDF2_ITERATIONS >= enc.DEFAULT_PBKDF2_ITERATIONS)
})

test('往返逐字节一致：空 / 1 字节 / 小 / 二进制全值 / 3MiB 大载荷', async () => {
  const everyByte = Uint8Array.from({ length: 512 }, (_, i) => i & 0xff)
  const cases = [
    new Uint8Array(0),
    new Uint8Array([0]),
    new Uint8Array(randomBytes(1000)),
    everyByte,
    new Uint8Array(randomBytes(3 * 1024 * 1024)),
  ]
  for (const plain of cases) {
    const sealed = await encryptArchive(plain, PASS, port, { iterations: ITER })
    assert.equal(sealed.length, 111 + plain.length + 16, `长度 ${plain.length}`)
    same(await decryptArchive(sealed, PASS, port), plain, `往返 ${plain.length}`)
  }
})

test('同一明文两次加密密文不同（随机 CEK/盐/nonce），都可解', async () => {
  const plain = new Uint8Array(randomBytes(64))
  const a = await encryptArchive(plain, PASS, port, { iterations: ITER })
  const b = await encryptArchive(plain, PASS, port, { iterations: ITER })
  assert.ok(!Buffer.from(a).equals(Buffer.from(b)))
  same(await decryptArchive(a, PASS, port), plain)
  same(await decryptArchive(b, PASS, port), plain)
})

test('口令按 NFKC 归一：全角与半角等价，Unicode 口令可往返', async () => {
  const plain = new Uint8Array([1, 2, 3])
  const sealed = await encryptArchive(plain, 'ｐａｓｓ１２３', port, { iterations: ITER })
  same(await decryptArchive(sealed, 'pass123', port), plain)
  const uni = await encryptArchive(plain, '鲸落🐋口令', port, { iterations: ITER })
  same(await decryptArchive(uni, '鲸落🐋口令', port), plain)
})

test('KAT：固定随机序列下输出字节写死（node 端口 / WebCrypto 端口 / 独立参考实现三方一致）', async () => {
  const viaNode = await encryptArchive(KAT_PLAIN, PASS, createDeterministicPort(), { iterations: ITER })
  assert.equal(Buffer.from(viaNode).toString('hex'), KAT_HEX, 'node 端口输出漂移')
  const detWeb = { ...web.createWebCryptoPort(), getRandomBytes: createDeterministicPort().getRandomBytes }
  const viaWeb = await encryptArchive(KAT_PLAIN, PASS, detWeb, { iterations: ITER })
  assert.equal(Buffer.from(viaWeb).toString('hex'), KAT_HEX, 'WebCrypto 端口输出漂移')
  assert.equal(Buffer.from(referenceEncrypt(KAT_PLAIN, PASS, ITER)).toString('hex'), KAT_HEX, '参考实现')
})

test('KAT 字节可被两个端口互相解密', async () => {
  const bytes = Uint8Array.from(Buffer.from(KAT_HEX, 'hex'))
  same(await decryptArchive(bytes, PASS, port), KAT_PLAIN)
  same(await decryptArchive(bytes, PASS, web.createWebCryptoPort()), KAT_PLAIN)
})

test('头部字段表：魔数 / 版本 / 头长 / 算法 / KDF 参数 / 明文长度', async () => {
  const b = Uint8Array.from(Buffer.from(KAT_HEX, 'hex'))
  const dv = new DataView(b.buffer)
  assert.equal(Buffer.from(b.subarray(0, 8)).toString('ascii'), 'JLENCARC')
  assert.equal(dv.getUint16(8), 1, '头部版本')
  assert.equal(dv.getUint16(10), 111, '头长')
  assert.equal(b[12], 1, '加密算法 AES-256-GCM')
  assert.equal(dv.getUint32(25), KAT_PLAIN.length, '明文长度')
  assert.equal(b[29], 1, 'KDF PBKDF2-HMAC-SHA256')
  assert.equal(b[30], 20, 'KDF 参数长度')
  assert.equal(dv.getUint32(31), ITER, '迭代次数')
  assert.equal(b.length, 111 + KAT_PLAIN.length + 16)
})

test('默认迭代次数写入头部为 600000', async () => {
  const sealed = await encryptArchive(KAT_PLAIN, PASS, port)
  assert.equal(new DataView(sealed.buffer, sealed.byteOffset).getUint32(31), 600_000)
  same(await decryptArchive(sealed, PASS, port), KAT_PLAIN)
})

test('encrypt 拒绝：空口令 / 低于下限的迭代 / 非字节输入（结构化错误）', async () => {
  const kind = async (fn) => {
    try {
      await fn()
    } catch (error) {
      assert.ok(error instanceof enc.EncryptedArchiveError, String(error))
      return error.kind
    }
    return 'NO-THROW'
  }
  assert.equal(await kind(() => encryptArchive(KAT_PLAIN, '', port, { iterations: ITER })), 'invalid-input')
  assert.equal(await kind(() => encryptArchive(KAT_PLAIN, PASS, port, { iterations: ITER - 1 })), 'weak-params')
  assert.equal(await kind(() => encryptArchive(KAT_PLAIN, PASS, port, { iterations: 0 })), 'weak-params')
  assert.equal(await kind(() => encryptArchive('x', PASS, port)), 'invalid-input')
})

test('contentDigest：密文段 SHA-256，长度 32，对加密结果稳定', async () => {
  const sealed = await encryptArchive(KAT_PLAIN, PASS, port, { iterations: ITER })
  const d1 = await enc.contentDigest(sealed, port)
  assert.equal(d1.length, 32)
  same(d1, await port.sha256(sealed.subarray(111)))
})

// ── 与真实 exportArchive / importArchive 衔接（只替换 IndexedDB 边界，与 domain05 往返用例同一套替身） ──
const { installBuildDefines, installHooks, stubOf } = await import('../fixtures/domain05/hooks.mjs')
const { png } = await import('../fixtures/domain05/archive.mjs')
const fakeDB = `data:text/javascript,${encodeURIComponent(`
export const originals = new Map()
export const stagingSessions = []
export const storedFiles = []
export const addStagingSession = async (s) => { stagingSessions.push(JSON.parse(JSON.stringify(s))) }
export const saveStagingFiles = async (fs) => { for (const f of fs) storedFiles.push({ id: f.id, type: f.blob?.type ?? '', size: f.blob?.size ?? 0 }) }
export const updateStagingFileTypes = async (types) => { for (const s of stagingSessions) for (const m of s.messages) if (m.role === 'user') for (const f of m.files) f.mimeType = types.get(f.id) ?? '' }
export const clearStaging = async () => { stagingSessions.length = 0; storedFiles.length = 0 }
export const loadFile = async (id) => originals.get(id)
export const reportStorageError = () => () => {}
globalThis.__p3gDB = { originals, stagingSessions, storedFiles }
`)}`
const errorsStub = new URL('../fixtures/import-archive-stubs/errors.mjs', import.meta.url).href
installHooks((specifier, parent) => {
  if (specifier === './errors.js') return errorsStub
  if (specifier === '../db.js' && /\/history\/(export|import)Archive\.ts$/.test(parent)) return fakeDB
  if (specifier === '@capacitor/core') return stubOf('../url-import-stubs/capacitor.mjs')
  return null
})
await installBuildDefines()
const { exportArchive } = await import('../../src/services/chat/history/exportArchive.ts')
const { importArchive } = await import('../../src/services/chat/history/importArchive.ts')
const db = globalThis.__p3gDB
const T = 1_760_000_000_000
const att = (id, bytes) => ({ id, serverId: null, name: `${id}.png`, size: bytes.length, isImage: true, mimeType: 'image/png' })
const mkSession = (id, files) => ({
  id, title: `标题-${id}`, createdAt: T, updatedAt: T,
  messages: [
    { id: 'u1', role: 'user', content: `${id} 的问题 🐋`, files, createdAt: T },
    { id: 'a1', role: 'assistant', createdAt: T + 1, model: null, prefix: false, status: 'done',
      blocks: [{ type: 'text', text: `${id} 的回答` }] },
  ],
})
const importBytes = async (bytes) => {
  db.stagingSessions.length = 0
  db.storedFiles.length = 0
  await importArchive(new File([bytes], 'deepseek_data.zip', { type: 'application/zip' }))
  return { sessions: structuredClone(db.stagingSessions), files: structuredClone(db.storedFiles) }
}

test('真实 exportArchive 输出（含二进制附件）加密→解密后逐字节一致，且 importArchive 导入无损', async () => {
  const p1 = png(4096)
  const p2 = png(200_000)
  db.originals.set('f1', new Blob([p1], { type: 'image/png' }))
  db.originals.set('f2', new Blob([p2], { type: 'image/png' }))
  const origin = [mkSession('s-a', [att('f1', p1), att('f2', p2)]), mkSession('s-b', [])]
  const zip = new Uint8Array(await (await exportArchive(origin)).arrayBuffer())
  assert.equal(isEncryptedArchive(zip), false, 'zip 不是加密归档')
  const before = await importBytes(zip)
  const sealed = await encryptArchive(zip, PASS, port, { iterations: ITER })
  assert.equal(isEncryptedArchive(sealed), true)
  const opened = await decryptArchive(sealed, PASS, port)
  same(opened, zip, '解密结果必须与导出字节逐字节一致')
  const after = await importBytes(opened)
  assert.deepEqual(after, before, '经加密往返后导入结果必须与直接导入一致')
  assert.equal(after.sessions.length, 2)
  assert.equal(after.files.length, 2, '两个二进制原件都落库')
  assert.deepEqual(after.files.map((f) => f.size).sort((x, y) => x - y), [4096, 200_000])
})
