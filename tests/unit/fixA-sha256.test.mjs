// [layer: unit | 依赖: 无（纯计算 + node:crypto 作外部基准） | 耗时: <2s]
//
// P0-01：装配层的「SHA-256」必须是**真** SHA-256。
//
// 病灶（修前）：`productionAssembly.ts` 的 `fallbackSha256Hex()` 在 `globalThis.crypto.subtle`
// 不可用时，用「八路 32 位 FNV-1a」拼出 64 位十六进制。长度像 SHA-256（64 个 hex，刚好满足
// `file_objects.sha256` 的长度约束），值完全不是。而这个值被当成**用户数据的身份**用：
//   · 迁移对账逐条比摘要 → 不等价就把「没迁过去」判成「迁过去了」；
//   · 备份完整性校验 → 坏包被判成好包；
//   · 附件去重（内容寻址主键）→ 碰撞即两份不同文件只剩一份。
// 所以本文件钉住五件事：RFC 向量、与官方实现对拍、稳定性、雪崩、以及**FNV 分支不许回来**。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/fixA-sha256.test.mjs
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { installEndpointsGlobals, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
// 装配层一路 import 到 `src/services/api/apiConfig.ts`，它顶层读 rspack 注入的 `__API_ORIGIN__`；
// 单测没有打包器，必须先挂上构建期注入值（同一份常量，不是被测逻辑）。
installEndpointsGlobals()

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const { sha256Hex, SHA256_TEST_VECTORS } = await loadTsModule('packages/infrastructure/src/crypto/sha256.ts')
const { fallbackSha256Hex } = await loadTsModule('apps/mobile/src/shell/adapters/productionAssembly.ts')

const utf8 = (text) => new TextEncoder().encode(text)
const oracleHex = (bytes) => createHash('sha256').update(bytes).digest('hex')
const HEX64 = /^[0-9a-f]{64}$/

/** 修前那个「八路 32 位 FNV-1a」的输出（逐字复刻旧实现，只为证明它不再出现）。 */
const legacyFnvHex = (bytes) => {
  const seeds = [0x811c9dc5, 0x9e3779b9, 0x85ebca6b, 0xc2b2ae35, 0x27d4eb2f, 0x165667b1, 0xd3a2646c, 0xfd7046c5]
  for (let i = 0; i < bytes.length; i += 1) {
    const b = bytes[i] ?? 0
    for (let s = 0; s < seeds.length; s += 1) {
      seeds[s] = Math.imul((seeds[s] ?? 0) ^ (b + s * 31), 0x01000193) >>> 0
    }
  }
  return seeds.map((h) => h.toString(16).padStart(8, '0')).join('')
}

/** 在没有 WebCrypto 的宿主上跑（返回还原函数）：这正是原 FNV 分支的触发条件。 */
const withoutWebCrypto = () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'crypto')
  Object.defineProperty(globalThis, 'crypto', { value: undefined, configurable: true, writable: true })
  return () => {
    if (descriptor === undefined) {
      delete globalThis.crypto
      return
    }
    Object.defineProperty(globalThis, 'crypto', descriptor)
  }
}

test('① RFC 6234 / FIPS 180-4 三组官方向量（空串 / abc / 448-bit 边界 56 字节）', () => {
  assert.equal(SHA256_TEST_VECTORS.length, 3, '三组向量是底线，少一组就少一种填充形状')
  for (const vector of SHA256_TEST_VECTORS) {
    const actual = sha256Hex(utf8(vector.ascii))
    assert.equal(actual, vector.hex, `${vector.name}: 摘要与官方向量不符`)
    assert.match(actual, HEX64, `${vector.name}: 必须是 64 个低位 hex`)
    assert.equal(actual.length, 64, `${vector.name}: 长度必须 64`)
  }
  // 手写字面量再钉一次（防止有人「顺手」改 SHA256_TEST_VECTORS 让测试自洽）
  assert.equal(sha256Hex(utf8('abc')), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
  assert.equal(sha256Hex(utf8('')), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')
})

test('② 与 node:crypto 官方实现逐字节对拍（覆盖 55/56/57/63/64/65 三个填充边界前后）', () => {
  const sizes = [0, 1, 2, 15, 16, 31, 32, 54, 55, 56, 57, 63, 64, 65, 119, 128, 1000]
  for (const size of sizes) {
    const bytes = new Uint8Array(size)
    for (let i = 0; i < size; i += 1) {
      bytes[i] = (i * 31 + 7) & 0xff
    }
    assert.equal(sha256Hex(bytes), oracleHex(bytes), `${size} 字节输入与官方实现对不上`)
  }
})

test('③ 同输入稳定：同一份字节重复算 5 次给同一个值', () => {
  const bytes = utf8('精络会话正文 · stability · 稳定')
  const first = sha256Hex(bytes)
  for (let i = 0; i < 5; i += 1) {
    assert.equal(sha256Hex(bytes), first, '同一输入必须恒定')
    assert.equal(sha256Hex(Uint8Array.from(bytes)), first, '等值副本必须恒等')
  }
})

test('④ 1 字节差异 → 摘要全变（雪崩；不是「差一个字节差一位」）', () => {
  const base = utf8('jingluo migration reconcile row #1')
  const digestA = sha256Hex(base)
  for (const [index, replacement] of [[0, 0x4a], [7, 0x00], [base.length - 1, 0xff]]) {
    const mutated = Uint8Array.from(base)
    mutated[index] = replacement
    const digestB = sha256Hex(mutated)
    assert.notEqual(digestA, digestB, `第 ${index} 字节改动后摘要居然没变`)
    const differing = [...digestA].filter((char, i) => char !== digestB[i]).length
    assert.ok(differing >= 48, `第 ${index} 字节改动只变了 ${differing}/64 个 hex 位，不像 SHA-256 的雪崩`)
  }
})

test('⑤ 空输入：Uint8Array(0) 与零长度视图都给空串的 RFC 值', () => {
  const empty = sha256Hex(new Uint8Array(0))
  assert.equal(empty, 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')
  const backing = new Uint8Array([1, 2, 3, 4, 5])
  assert.equal(sha256Hex(backing.subarray(2, 2)), empty, '零长度视图也必须是同一个值')
})

test('⑥ fallbackSha256Hex：WebCrypto 有/无两条路都是真 SHA-256，且不再是 FNV 特征值', async () => {
  const payload = utf8('abc')
  const fnvFingerprint = legacyFnvHex(payload)
  assert.equal(fnvFingerprint, '1a47e90b31fa7624acc098cf82522b5ebcc78c654023d500cdcb1942c7995afa')

  // ① 正常宿主：走 WebCrypto
  const withSubtle = await fallbackSha256Hex(payload)
  assert.equal(withSubtle, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')

  // ② No WebCrypto（原 FNV 分支的触发条件）：必须还是同一个值
  const restore = withoutWebCrypto()
  try {
    assert.equal(globalThis.crypto, undefined, '用例前提：WebCrypto 已摘掉')
    const withoutSubtle = await fallbackSha256Hex(payload)
    assert.equal(withoutSubtle, withSubtle, '两条分支必须算出同一个摘要（换实现不换算法）')
    assert.notEqual(withoutSubtle, fnvFingerprint, '又出现八路 FNV-1a 的特征值了：降级算法后门回来了')
    assert.equal(await fallbackSha256Hex(utf8('')), oracleHex(new Uint8Array(0)))
    const bytes = new Uint8Array(300)
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = (i * 17) & 0xff
    }
    assert.equal(await fallbackSha256Hex(bytes), oracleHex(bytes), '无 WebCrypto 时多块输入必须与官方实现一致')
  } finally {
    restore()
  }
  // 还原后 WebCrypto 仍可用（别把全局改坏了影响同进程的其它用例）
  assert.notEqual(globalThis.crypto?.subtle, undefined)
})

test('⑦ 源码里已经没有「降级算法」后门：FNV 常量与旧注释都不许回来', async () => {
  const source = await readFile(path.join(ROOT, 'apps/mobile/src/shell/adapters/productionAssembly.ts'), 'utf8')
  for (const fingerprint of ['0x811c9dc5', '0x01000193', '0x9e3779b9', '0x85ebca6b', '0xfd7046c5']) {
    assert.equal(source.includes(fingerprint), false, `productionAssembly.ts 里仍有 FNV 常量 ${fingerprint}`)
  }
  assert.equal(source.includes('8 路 32-bit FNV-1a'), false, 'FNV 分支的注释还在，说明分支可能被注释掉了而不是删掉')
  assert.equal(source.includes("from '@jingluo/infrastructure/crypto/sha256'"), true, '摘要真源必须来自包内纯 TS SHA-256')
})
