// [layer: unit | 依赖: 无（纯 Node） | 耗时: <10s]
// P3-g 密钥轮换：只重新包裹内容密钥，不重加密内容。
//   node --import ./tests/helpers/injected.mjs tests/unit/p3g-rewrap.test.mjs
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { test } from 'node:test'
import { createNodePort } from '../helpers/p3g-node-port.mjs'
import { installTsResolve } from '../helpers/dom-env.mjs'

// 加密信封已下沉到 `@jingluo/infrastructure/archive`（Phase 4，9d2b350）；旧路径是 `export *` 门面，
// 门面里的相对 import 写的是 `.js`（NodeNext 约定），裸 Node 不会自己换后缀 —— 与 p3g-encrypted-archive 同一套钩子。
installTsResolve()

const enc = await import('../../src/services/chat/history/encryptedArchive.ts')
const web = await import('../../src/services/chat/history/encryptedArchiveWebCrypto.ts')
const { encryptArchive, decryptArchive, rewrapArchive, EncryptedArchiveError } = enc
const ITER = enc.MIN_PBKDF2_ITERATIONS
const OLD = 'old passphrase'
const NEW = 'new passphrase ✓'
const GENERIC = 'wrong-passphrase-or-corrupt'
const port = createNodePort()
const PLAIN = new Uint8Array(randomBytes(2 * 1024 * 1024))
const sealed = await encryptArchive(PLAIN, OLD, port, { iterations: ITER })
const eq = (a, b) => Buffer.from(a).equals(Buffer.from(b))
const kindOf = async (fn) => {
  try {
    await fn()
    return 'OK'
  } catch (error) {
    assert.ok(error instanceof EncryptedArchiveError, String(error && error.stack))
    return error.kind
  }
}
const rotated = await rewrapArchive(sealed, OLD, NEW, port, { iterations: ITER })

test('轮换后新口令可解且明文逐字节一致；旧口令被拒', async () => {
  assert.ok(eq(await decryptArchive(rotated, NEW, port), PLAIN))
  assert.ok(eq(await decryptArchive(rotated, NEW, web.createWebCryptoPort()), PLAIN), 'WebCrypto 端口同样可解')
  assert.equal(await kindOf(() => decryptArchive(rotated, OLD, port)), GENERIC)
})

test('内容未被重加密：密文段（头部之后）逐字节不变，contentDigest 相同', async () => {
  assert.equal(rotated.length, sealed.length)
  assert.ok(eq(rotated.subarray(111), sealed.subarray(111)), '密文段必须不变')
  assert.ok(eq(await enc.contentDigest(rotated, port), await enc.contentDigest(sealed, port)))
  // 内容相关的头部字段不变：魔数/版本/算法/内容 nonce/明文长度
  assert.ok(eq(rotated.subarray(0, 10), sealed.subarray(0, 10)))
  assert.ok(eq(rotated.subarray(12, 29), sealed.subarray(12, 29)))
})

test('包裹部分确实更新：盐、包裹 nonce、包裹后的内容密钥都变了', () => {
  assert.ok(!eq(rotated.subarray(35, 51), sealed.subarray(35, 51)), '新盐')
  assert.ok(!eq(rotated.subarray(51, 63), sealed.subarray(51, 63)), '新包裹 nonce')
  assert.ok(!eq(rotated.subarray(63, 111), sealed.subarray(63, 111)), '新包裹')
})

test('只做一次包裹加密与一次解包，不碰内容；只取盐与 nonce 随机数（不生成新内容密钥）', async () => {
  const calls = { enc: 0, dec: 0, rnd: [] }
  const spy = {
    ...port,
    aesGcmEncrypt: (...a) => (calls.enc += 1, port.aesGcmEncrypt(...a)),
    aesGcmDecrypt: (...a) => (calls.dec += 1, port.aesGcmDecrypt(...a)),
    getRandomBytes: (n) => (calls.rnd.push(n), port.getRandomBytes(n)),
  }
  await rewrapArchive(sealed, OLD, NEW, spy, { iterations: ITER })
  assert.equal(calls.enc, 1)
  assert.equal(calls.dec, 1)
  assert.deepEqual(calls.rnd, [16, 12])
})

test('旧口令错 / 空新口令 / 低于下限迭代 / 非加密输入：拒绝，不产出', async () => {
  assert.equal(await kindOf(() => rewrapArchive(sealed, 'bad', NEW, port, { iterations: ITER })), GENERIC)
  assert.equal(await kindOf(() => rewrapArchive(sealed, OLD, '', port, { iterations: ITER })), 'invalid-input')
  assert.equal(await kindOf(() => rewrapArchive(sealed, OLD, NEW, port, { iterations: ITER - 1 })), 'weak-params')
  assert.equal(await kindOf(() => rewrapArchive(new Uint8Array(300), OLD, NEW, port)), GENERIC)
  assert.equal(await kindOf(() => rewrapArchive(sealed.subarray(0, 50), OLD, NEW, port)), 'truncated')
})

test('篡改的头部或尾部 tag 在轮换时被发现（包裹认证绑定头部与内容 tag）', async () => {
  for (const at of [0, 9, 20, 40, 55, 70, sealed.length - 1]) {
    const bad = Uint8Array.from(sealed)
    bad[at] ^= 1
    assert.notEqual(await kindOf(() => rewrapArchive(bad, OLD, NEW, port, { iterations: ITER })), 'OK', `@${at}`)
  }
})

test('轮换输出同样经得起逐字节头部篡改；原输入未被修改，旧口令仍能解原文件', async () => {
  for (let at = 0; at < 111; at += 1) {
    const bad = Uint8Array.from(rotated)
    bad[at] ^= 1
    assert.notEqual(await kindOf(() => decryptArchive(bad, NEW, port)), 'OK', `@${at}`)
  }
  assert.ok(eq(await decryptArchive(sealed, OLD, port), PLAIN))
})

test('连续轮换 A→B→C：只有最后口令可解，密文段始终不变；可更新迭代次数', async () => {
  const b = await rewrapArchive(sealed, OLD, 'B-pass', port, { iterations: ITER })
  const c = await rewrapArchive(b, 'B-pass', 'C-pass', port, { iterations: ITER + 5000 })
  assert.equal(new DataView(c.buffer, c.byteOffset).getUint32(31), ITER + 5000)
  assert.ok(eq(c.subarray(111), sealed.subarray(111)))
  assert.ok(eq(await decryptArchive(c, 'C-pass', port), PLAIN))
  for (const stale of [OLD, 'B-pass']) assert.equal(await kindOf(() => decryptArchive(c, stale, port)), GENERIC)
})
