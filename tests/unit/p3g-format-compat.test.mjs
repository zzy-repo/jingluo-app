// [layer: unit | 依赖: 无（纯 Node，只替换 IndexedDB 边界） | 耗时: <10s]
// P3-g 与现有未加密归档的兼容：未加密路径字节不变、isEncryptedArchive 判别、加密文件不会被当成 zip、端口边界。
//   node --import ./tests/helpers/injected.mjs tests/unit/p3g-format-compat.test.mjs
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { createNodePort } from '../helpers/p3g-node-port.mjs'

const { installBuildDefines, installHooks, stubOf } = await import('../fixtures/domain05/hooks.mjs')
const { png } = await import('../fixtures/domain05/archive.mjs')
const fakeDB = `data:text/javascript,${encodeURIComponent(`
export const originals = new Map()
export const addStagingSession = async () => {}
export const saveStagingFiles = async () => {}
export const updateStagingFileTypes = async () => {}
export const clearStaging = async () => {}
export const loadFile = async (id) => originals.get(id)
export const reportStorageError = () => () => {}
globalThis.__p3gCompatDB = { originals }
`)}`
const errorsStub = new URL('../fixtures/import-archive-stubs/errors.mjs', import.meta.url).href
installHooks((specifier, parent) => {
  if (specifier === './errors.js') return errorsStub
  if (specifier === '../db.js' && /\/history\/(export|import)Archive\.ts$/.test(parent)) return fakeDB
  if (specifier === '@capacitor/core') return stubOf('../url-import-stubs/capacitor.mjs')
  return null
})
await installBuildDefines()
// 加密信封已下沉到 `@jingluo/infrastructure/archive`（Phase 4，9d2b350）；门面里是 `.js` 相对 import，
// 必须在上面的 installHooks（内含 .js→.ts 解析）装好之后再动态 import。
const enc = await import('../../src/services/chat/history/encryptedArchive.ts')
const { exportArchive } = await import('../../src/services/chat/history/exportArchive.ts')
const { importArchive } = await import('../../src/services/chat/history/importArchive.ts')
const { listArchivePaths } = await import('../../src/services/chat/history/zipReader.ts')
const T = 1_760_000_000_000
const port = createNodePort()
const ITER = enc.MIN_PBKDF2_ITERATIONS
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')
/** 基线（P3-g 之前的 exportArchive）对固定输入的产物 SHA-256。 */
const PINNED_ZIP_SHA256 = '14cd21445c260efc03938a34210b2e1555d54ab6ad2391e8986f5b982ed54f8e'

const fixedExport = async () => {
  const p = png(512)
  globalThis.__p3gCompatDB.originals.set('f1', new Blob([p], { type: 'image/png' }))
  const files = [{ id: 'f1', serverId: null, name: 'f1.png', size: p.length, isImage: true, mimeType: 'image/png' }]
  const session = {
    id: 's1', title: 'compat-标题', createdAt: T, updatedAt: T,
    messages: [
      { id: 'u1', role: 'user', content: '问题', files, createdAt: T },
      { id: 'a1', role: 'assistant', createdAt: T + 1, model: null, prefix: false, status: 'done',
        blocks: [{ type: 'text', text: '回答' }] },
    ],
  }
  return new Uint8Array(await (await exportArchive([session])).arrayBuffer())
}

test('未加密归档字节不变：同输入两次导出逐字节相同，且等于基线固定哈希；仍是 zip + manifest v3 首条', async () => {
  const a = await fixedExport()
  const b = await fixedExport()
  assert.equal(sha(a), sha(b), '导出必须确定')
  assert.equal(sha(a), PINNED_ZIP_SHA256, '未加密导出字节相对基线漂移')
  assert.deepEqual([...a.subarray(0, 4)], [0x50, 0x4b, 0x03, 0x04])
  const paths = await listArchivePaths(new File([a], 'x.zip'))
  assert.equal(paths[0], 'manifest.json')
  assert.equal((await import('../../src/services/chat/history/format.ts')).EXPORT_FORMAT_VERSION, 3)
})

test('encrypt / decrypt / rewrap 不修改传入的字节数组', async () => {
  const plain = new Uint8Array(randomBytes(500))
  const plainHash = sha(plain)
  const sealed = await enc.encryptArchive(plain, 'p', port, { iterations: ITER })
  assert.equal(sha(plain), plainHash)
  const sealedHash = sha(sealed)
  await enc.decryptArchive(sealed, 'p', port)
  await enc.rewrapArchive(sealed, 'p', 'q', port, { iterations: ITER })
  assert.equal(sha(sealed), sealedHash)
})

test('isEncryptedArchive：加密输出 true；zip / 随机 / 空 / 短输入 / 非字节 false；对子视图有效', async () => {
  const zip = await fixedExport()
  const sealed = await enc.encryptArchive(zip, 'p', port, { iterations: ITER })
  assert.equal(enc.isEncryptedArchive(sealed), true)
  assert.equal(enc.isEncryptedArchive(zip), false)
  assert.equal(enc.isEncryptedArchive(new Uint8Array(0)), false)
  assert.equal(enc.isEncryptedArchive(sealed.subarray(0, 7)), false)
  assert.equal(enc.isEncryptedArchive(new Uint8Array(randomBytes(4096)).fill(0x4b, 0, 1)), false)
  for (const bad of [null, undefined, 'JLENCARC', 12, {}]) assert.equal(enc.isEncryptedArchive(bad), false)
  const padded = new Uint8Array(sealed.length + 5)
  padded.set(sealed, 5)
  assert.equal(enc.isEncryptedArchive(padded.subarray(5)), true, '带偏移的视图')
  assert.notDeepEqual([...sealed.subarray(0, 2)], [0x50, 0x4b], '魔数与 zip 不冲突')
})

test('加密文件不会被 importArchive 当成 zip（走现有「无法识别」拒绝路径）；不含明文痕迹', async () => {
  const zip = await fixedExport()
  const sealed = await enc.encryptArchive(zip, 'p', port, { iterations: ITER })
  await assert.rejects(() => importArchive(new File([sealed], 'deepseek_data.zip')))
  const text = Buffer.from(sealed).toString('latin1')
  for (const needle of ['manifest.json', 'compat-标题', 'chat_sessions', 'PK\x03\x04']) {
    assert.ok(!text.includes(Buffer.from(needle).toString('latin1')), `密文里不应出现 ${needle}`)
  }
})

test('端口边界：加密核心文件不直接触碰 crypto / 时钟 / Math.random / window / node: / 运行时 import', () => {
  // 真源已在 9d2b350 迁到 packages/infrastructure/src/archive/（src/services/chat/history/ 下只剩 `export *` 门面），
  // 端口边界钉真源：门面本身只有一行 re-export，读它等于什么都没测。
  const dir = new URL('../../packages/infrastructure/src/archive/', import.meta.url)
  const core = readFileSync(new URL('encryptedArchive.ts', dir), 'utf8')
  const stripped = core.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '')
  for (const re of [/\bcrypto\b/, /\bDate\b/, /Math\.random/, /\bwindow\b/, /\bsetTimeout\b/, /\bnode:/, /^import(?!\s+type)/m]) {
    assert.ok(!re.test(stripped), `encryptedArchive.ts 不得出现 ${re}`)
  }
  const adapter = readFileSync(new URL('encryptedArchiveWebCrypto.ts', dir), 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '')
  assert.ok(!/\bwindow\b/.test(adapter), 'WebCrypto 适配器不得引用 window')
  assert.ok(/globalThis\.crypto/.test(adapter), '适配器应只经 globalThis.crypto')
})
