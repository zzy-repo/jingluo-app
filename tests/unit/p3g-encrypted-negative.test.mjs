// [layer: unit | 依赖: 无（纯 Node） | 耗时: <30s]
// P3-g 加密归档负向：错误口令 / 逐字节篡改扫描 / 截断 / 魔数 / 未知版本 / 降级参数，一律拒绝且不泄漏。
//   node --import ./tests/helpers/injected.mjs tests/unit/p3g-encrypted-negative.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createNodePort } from '../helpers/p3g-node-port.mjs'
import { referenceEncrypt } from '../helpers/p3g-reference.mjs'
import { installTsResolve } from '../helpers/dom-env.mjs'

// 加密信封已下沉到 `@jingluo/infrastructure/archive`（Phase 4，9d2b350）；旧路径是 `export *` 门面，
// 门面里的相对 import 写的是 `.js`（NodeNext 约定），裸 Node 不会自己换后缀 —— 与 p3g-encrypted-archive 同一套钩子。
installTsResolve()

const enc = await import('../../src/services/chat/history/encryptedArchive.ts')
const { encryptArchive, decryptArchive, EncryptedArchiveError } = enc
const ITER = enc.MIN_PBKDF2_ITERATIONS
const PASS = 'correct horse battery'
const port = createNodePort()
const PLAIN = Uint8Array.from({ length: 40 }, (_, i) => (i * 7 + 3) & 0xff)
const sealed = await encryptArchive(PLAIN, PASS, port, { iterations: ITER })
const GENERIC = 'wrong-passphrase-or-corrupt'

/** 结果：成功返回 'OK'，否则返回结构化 kind；非结构化错误直接让测试红。 */
const outcome = async (bytes, pass = PASS, p = port) => {
  try {
    await decryptArchive(bytes, pass, p)
    return 'OK'
  } catch (error) {
    assert.ok(error instanceof EncryptedArchiveError, `非结构化错误：${error && error.stack}`)
    assert.equal(typeof error.kind, 'string')
    return error.kind
  }
}
const flip = (bytes, at, mask) => {
  const copy = Uint8Array.from(bytes)
  copy[at] ^= mask
  return copy
}
/** 头部字段表（与 README 一致）：[名称, 起, 止, 允许的 kind 集合]。 */
const FIELDS = [
  ['magic', 0, 8, [GENERIC]],
  ['headerVersion', 8, 10, ['unsupported-version']],
  ['headerLen', 10, 12, ['truncated', GENERIC]],
  ['cipherId', 12, 13, ['unsupported-version']],
  ['contentNonce', 13, 25, [GENERIC]],
  ['plainLen', 25, 29, ['truncated', GENERIC]],
  ['kdfId', 29, 30, ['unsupported-version']],
  ['kdfParamsLen', 30, 31, [GENERIC]],
  ['kdfIterations', 31, 35, [GENERIC, 'weak-params', 'unsupported-version']],
  ['kdfSalt', 35, 51, [GENERIC]],
  ['wrapNonce', 51, 63, [GENERIC]],
  ['wrappedCek', 63, 111, [GENERIC]],
  ['ciphertext+tag', 111, sealed.length, [GENERIC]],
]

test('夹具自检：正确口令可解', async () => {
  assert.equal(await outcome(sealed), 'OK')
  assert.equal(sealed.length, 111 + PLAIN.length + 16)
})

test('错误口令 / 空口令 / 近似口令：同一个 kind，且错误文本相同（不泄漏）', async () => {
  const wrong = []
  for (const pass of ['wrong', '', ' ', PASS + ' ', PASS.toUpperCase(), PASS.slice(1)]) {
    wrong.push(await outcome(sealed, pass))
  }
  assert.deepEqual([...new Set(wrong)], [GENERIC])
  const message = async (bytes, pass) => {
    try {
      await decryptArchive(bytes, pass, port)
    } catch (error) {
      return `${error.name}|${error.kind}|${error.message}`
    }
    return 'OK'
  }
  const wrongPass = await message(sealed, 'nope')
  assert.equal(await message(flip(sealed, sealed.length - 1, 1), PASS), wrongPass, '篡改密文')
  assert.equal(await message(flip(sealed, 70, 1), PASS), wrongPass, '篡改包裹的内容密钥')
  assert.equal(await message(flip(sealed, 40, 1), PASS), wrongPass, '篡改盐')
  assert.ok(!wrongPass.includes('nope') && !wrongPass.includes(PASS), '错误文本不含口令')
})

test('逐字节篡改扫描：每个字节（头部每个字段 + 全部密文）翻转后一律拒绝，kind 落在该字段允许集内', async () => {
  const covered = new Set()
  for (const [name, from, to, allowed] of FIELDS) {
    for (let at = from; at < to; at += 1) {
      for (const mask of [0x01, 0xff]) {
        const kind = await outcome(flip(sealed, at, mask))
        assert.notEqual(kind, 'OK', `${name}@${at} ^${mask} 被接受`)
        assert.ok(allowed.includes(kind), `${name}@${at} ^${mask} → ${kind}，允许 ${allowed}`)
      }
      covered.add(at)
    }
  }
  assert.equal(covered.size, sealed.length, '必须覆盖每一个字节')
  assert.deepEqual([...FIELDS.map((f) => f[1])], [0, 8, 10, 12, 13, 25, 29, 30, 31, 35, 51, 63, 111])
})

test('尾部追加字节 / 任意两处同时篡改：拒绝', async () => {
  assert.equal(await outcome(Uint8Array.from([...sealed, 0])), GENERIC)
  assert.equal(await outcome(flip(flip(sealed, 5, 1), 120, 1)), GENERIC)
})

test('截断：每一个长度 0..N-1 都拒绝且 kind=truncated（含空输入）', async () => {
  for (let length = 0; length < sealed.length; length += 1) {
    assert.equal(await outcome(sealed.subarray(0, length)), 'truncated', `长度 ${length}`)
  }
})

test('魔数错：zip 头 / 全零 / 随机 / 短输入 → 通用拒绝；魔数前缀 → truncated', async () => {
  const zipLike = Uint8Array.from({ length: 200 }, (_, i) => [0x50, 0x4b, 3, 4][i] ?? i)
  assert.equal(await outcome(zipLike), GENERIC)
  assert.equal(await outcome(new Uint8Array(200)), GENERIC)
  assert.equal(await outcome(Uint8Array.from([0x50, 0x4b, 3, 4, 0])), GENERIC)
  assert.equal(await outcome(new TextEncoder().encode('JLENC')), 'truncated')
})

test('非字节输入：结构化 invalid-input', async () => {
  for (const bad of ['text', null, undefined, 42, {}]) {
    try {
      await decryptArchive(bad, PASS, port)
      assert.fail('应拒绝')
    } catch (error) {
      assert.ok(error instanceof EncryptedArchiveError)
      assert.equal(error.kind, 'invalid-input')
    }
  }
})

/** 记录 KDF 是否被调用的端口：校验类拒绝必须发生在昂贵的 KDF 之前。 */
const spyPort = () => {
  const calls = { kdf: 0 }
  return { calls, port: { ...port, pbkdf2Sha256: (...args) => (calls.kdf += 1, port.pbkdf2Sha256(...args)) } }
}
const setU16 = (bytes, at, value) => {
  const copy = Uint8Array.from(bytes)
  new DataView(copy.buffer).setUint16(at, value)
  return copy
}
const setU32 = (bytes, at, value) => {
  const copy = Uint8Array.from(bytes)
  new DataView(copy.buffer).setUint32(at, value)
  return copy
}

test('未知头部版本（0、2、65535）→ unsupported-version，且不跑 KDF', async () => {
  for (const version of [0, 2, 3, 0xffff]) {
    const spy = spyPort()
    assert.equal(await outcome(setU16(sealed, 8, version), PASS, spy.port), 'unsupported-version')
    assert.equal(spy.calls.kdf, 0, `版本 ${version} 不应触发 KDF`)
  }
})

test('未知 KDF / 未知加密算法标识 → unsupported-version，且不跑 KDF', async () => {
  for (const [at, value] of [[29, 2], [29, 0], [29, 255], [12, 2], [12, 0]]) {
    const spy = spyPort()
    const bytes = Uint8Array.from(sealed)
    bytes[at] = value
    assert.equal(await outcome(bytes, PASS, spy.port), 'unsupported-version', `@${at}=${value}`)
    assert.equal(spy.calls.kdf, 0)
  }
})

test('降级：头部迭代次数被改低（含 0、1、下限-1）→ weak-params，且不跑 KDF', async () => {
  for (const iterations of [0, 1, 1000, ITER - 1]) {
    const spy = spyPort()
    assert.equal(await outcome(setU32(sealed, 31, iterations), PASS, spy.port), 'weak-params', String(iterations))
    assert.equal(spy.calls.kdf, 0)
  }
})

test('降级：口令正确、认证也通过的低迭代归档（参考实现生成 1000 次）仍被拒 weak-params', async () => {
  const weak = referenceEncrypt(PLAIN, PASS, 1000)
  const spy = spyPort()
  assert.equal(await outcome(weak, PASS, spy.port), 'weak-params')
  assert.equal(spy.calls.kdf, 0)
  const atFloor = referenceEncrypt(PLAIN, PASS, ITER)
  assert.equal(await outcome(atFloor), 'OK', '恰好等于下限的合法归档应可解（参考实现与 src 对账）')
})

test('迭代次数超过上限（DoS 防护）→ unsupported-version，且不跑 KDF', async () => {
  const spy = spyPort()
  const tooMany = enc.MAX_PBKDF2_ITERATIONS + 1
  assert.equal(await outcome(setU32(sealed, 31, tooMany), PASS, spy.port), 'unsupported-version')
  assert.equal(spy.calls.kdf, 0)
})

test('端口里 GCM 解密抛任何错误（OperationError / 内部异常）都映射为同一通用 kind', async () => {
  for (const make of [() => new Error('x'), () => new TypeError('y'), () => 'str']) {
    const broken = {
      ...port,
      aesGcmDecrypt: async () => {
        throw make()
      },
    }
    assert.equal(await outcome(sealed, PASS, broken), GENERIC)
  }
})

test('解密永不返回部分明文：篡改密文时抛错而非返回', async () => {
  let returned = false
  try {
    await decryptArchive(flip(sealed, 120, 1), PASS, port)
    returned = true
  } catch {}
  assert.equal(returned, false)
})
