/**
 * S02：**原生** AES-256-GCM 引擎（`react-native-quick-crypto` 的 node:crypto 形状 API）。
 *
 * 为什么选 `react-native-quick-crypto`（而不是 expo-crypto 的 AES-GCM）：
 *   · 格式兼容的硬门槛是 **PBKDF2-HMAC-SHA256（600k 迭代）**。`expo-crypto@58.0.9` 提供了
 *     完整的 AES-256-GCM（含 AAD 与 16 字节 tag），但**没有 PBKDF2** —— 用它就得在本仓手写
 *     PBKDF2 的 HMAC 迭代（§4.5 明令禁止自制密码算法，且 600k 次跨 JS↔原生的 digest 往返
 *     在真机上不可用）。所以只换一次：选一个同时提供 pbkdf2 + AES-GCM + CSPRNG 的实现。
 *   · `react-native-quick-crypto`（1.1.10）是 node:crypto 的 JSI 移植：`pbkdf2Sync` /
 *     `createCipheriv('aes-256-gcm')` / `setAAD` / `getAuthTag` / `randomBytes` 与 Node 同名同参，
 *     因此本引擎**在 Node 里可以用真正的 `node:crypto` 跑同一段代码** —— 跨实现互解不是模拟，
 *     而是同一份引擎逻辑在两侧各跑一遍（见 `tests/unit/s02-*.test.mjs`）。
 *
 * 三条口径：
 *   1. **不自制密码学**：本文件只做「把参数搬进已审查实现的 API」，没有自写分组模式、
 *      没有自写 padding、没有自写 KDF。PBKDF2 / GCM 全部由底层实现算。
 *   2. **输出布局与 WebCrypto 一致**：`seal` 返回 `密文 || 16 字节 tag`（Node 的 GCM 把 tag
 *      单独给，这里按 WebCrypto 的顺序拼回去），`open` 从尾部切 16 字节当 tag。于是同一份容器
 *      （`JBK1` / v2 头 / AAD 字符串）两边都能解。
 *   3. **失败关闭**：`ensureAvailable()` 做一次**真实**自检（PBKDF2 真派生 + 往返 + 篡改被拒 +
 *      CSPRNG 两次不同），任一步不成立就抛 `unavailable`；绝不返回「假装能加密」的引擎。
 */

import {
  BACKUP_GCM_TAG_BYTES,
  BackupCryptoError,
  type BackupCryptoEngine,
  type BackupEngineKey,
  type BackupKdfParams,
} from '../../backup/crypto.js'

/** Node / react-native-quick-crypto 的 cipher 句柄（只用到这四个方法）。 */
export type NodeLikeCipherHandle = {
  setAAD(aad: Uint8Array): unknown
  update(input: Uint8Array): Uint8Array
  final(): Uint8Array
}

export type NodeLikeDecipherHandle = NodeLikeCipherHandle & {
  setAuthTag(tag: Uint8Array): unknown
}

export type NodeLikeCipherHandleWithTag = NodeLikeCipherHandle & {
  getAuthTag(): Uint8Array
}

/**
 * node:crypto 形状的底层 API（`react-native-quick-crypto` 提供同一组名字与参数）。
 *
 * 字段全部是函数而不是「随便什么对象」：装配层把 `require('react-native-quick-crypto')`
 * 的结果直接塞进来，缺一个方法就会在第一次加密时炸 —— 所以 `createNativeAesGcmEngine` 一进来
 * 就先核这四个函数，缺哪个点名报哪个。
 */
export type NodeLikeCryptoApi = {
  randomBytes(size: number): Uint8Array
  pbkdf2Sync(password: Uint8Array, salt: Uint8Array, iterations: number, keylen: number, digest: string): Uint8Array
  createCipheriv(
    algorithm: string,
    key: Uint8Array,
    iv: Uint8Array,
    options?: { readonly authTagLength?: number },
  ): NodeLikeCipherHandleWithTag
  createDecipheriv(
    algorithm: string,
    key: Uint8Array,
    iv: Uint8Array,
    options?: { readonly authTagLength?: number },
  ): NodeLikeDecipherHandle
  createHash?(algorithm: string): {
    update(input: Uint8Array): unknown
    digest(encoding: 'hex'): string
  }
}

/** 原生宿主：一个已审查实现的 node:crypto 形状 API + 它的名字（进日志/诊断）。 */
export type NativeAesGcmHost = {
  readonly id: string
  readonly api: NodeLikeCryptoApi
}

/** 生产宿主的标识（`react-native-quick-crypto`）。 */
export const REACT_NATIVE_QUICK_CRYPTO_HOST_ID = 'react-native-quick-crypto'
/** 单元测试里用真 `node:crypto` 驱动同一份引擎逻辑时的标识。 */
export const NODE_CRYPTO_HOST_ID = 'node:crypto'
/** GCM 算法名（256 位密钥）。 */
const ALGORITHM = 'aes-256-gcm'
/** AES-256 的密钥字节数。 */
const AES_KEY_BYTES = 32
/** 自检用的 PBKDF2 迭代次数：只证明「跑得动」，故意远低于生产默认值（600k）。 */
const PROBE_ITERATIONS = 1_000

const REQUIRED_API: readonly (keyof NodeLikeCryptoApi)[] = [
  'randomBytes',
  'pbkdf2Sync',
  'createCipheriv',
  'createDecipheriv',
]

const concatBytes = (head: Uint8Array, tail: Uint8Array): Uint8Array => {
  const out = new Uint8Array(head.length + tail.length)
  out.set(head, 0)
  out.set(tail, head.length)
  return out
}

const bytesEqual = (a: Uint8Array, b: Uint8Array): boolean =>
  a.length === b.length && a.every((value, index) => value === b[index])

const describe = (error: unknown): string => (error instanceof Error ? `${error.name}: ${error.message}` : String(error))

/**
 * 造一个原生引擎。
 *
 * `Host` 缺方法 / 自检不过都抛 `BackupCryptoError('unavailable')` —— 上层（`createBackupCrypto`）
 * 会把它原样抛给调用方，不降级明文、不换算法。
 */
export const createNativeAesGcmEngine = (host: NativeAesGcmHost): BackupCryptoEngine => {
  const missing = REQUIRED_API.filter((method) => typeof (host.api as unknown as Record<string, unknown>)[method] !== 'function')
  if (missing.length > 0) {
    throw new BackupCryptoError(
      'unavailable',
      `原生加密宿主 ${host.id} 缺少方法 ${missing.join(' / ')}：这台设备的原生加密实现不可用（拒绝降级为明文）`,
    )
  }
  const api = host.api
  /** 自检结论缓存（`null` = 还没探过）。自检要真跑 PBKDF2，不能放在每次加密里。 */
  let probed: { readonly ok: true } | { readonly ok: false; readonly detail: string } | null = null

  const selfTest = async (): Promise<void> => {
    if (probed === null) {
      probed = await runSelfTest()
    }
    if (!probed.ok) {
      throw new BackupCryptoError('unavailable', `原生加密自检未通过（${host.id}）：${probed.detail}`)
    }
  }

  const runSelfTest = async (): Promise<{ readonly ok: true } | { readonly ok: false; readonly detail: string }> => {
    try {
      // ① CSPRNG：两次取样必须不同（防「确定性 randomBytes」的实现）。
      const first = new Uint8Array(api.randomBytes(12))
      const second = new Uint8Array(api.randomBytes(12))
      if (first.length !== 12) {
        return { ok: false, detail: `randomBytes(12) 返回 ${first.length} 字节` }
      }
      if (bytesEqual(first, second)) {
        return { ok: false, detail: 'randomBytes 连续两次返回相同字节：CSPRNG 不可信（nonce 复用会摧毁 GCM 认证性）' }
      }
      // ② PBKDF2 真派生 32 字节 KEK（不是看函数存在）。
      const salt = Uint8Array.from({ length: 16 }, (_, index) => (index * 17 + 5) & 0xff)
      const key = new Uint8Array(api.pbkdf2Sync(new TextEncoder().encode('native-selftest'), salt, PROBE_ITERATIONS, AES_KEY_BYTES, 'sha256'))
      if (key.length !== AES_KEY_BYTES) {
        return { ok: false, detail: `pbkdf2Sync 返回 ${key.length} 字节（期望 ${AES_KEY_BYTES}）` }
      }
      // ③ AES-256-GCM 往返。
      const nonce = new Uint8Array(api.randomBytes(12))
      const aad = new TextEncoder().encode('jingluo.native.aes-gcm.selftest')
      const plaintext = new TextEncoder().encode('jingluo.native.aes-gcm.selftest.v1')
      const sealed = sealBytes(api, key, nonce, aad, plaintext)
      if (sealed.length !== plaintext.length + BACKUP_GCM_TAG_BYTES) {
        return { ok: false, detail: `GCM 密文长度 ${sealed.length} ≠ 明文 ${plaintext.length} + tag ${BACKUP_GCM_TAG_BYTES}` }
      }
      const opened = openBytes(api, key, nonce, aad, sealed)
      if (!bytesEqual(opened, plaintext)) {
        return { ok: false, detail: 'AES-256-GCM 往返明文不一致：原生实现有缺陷，拒绝用它保存用户数据' }
      }
      // ④ 认证性必须真的生效：改 1 bit ⇒ 必须失败。
      const tampered = sealed.slice()
      tampered[tampered.length - 1] = (tampered[tampered.length - 1] ?? 0) ^ 0x01
      let rejected = false
      try {
        openBytes(api, key, nonce, aad, tampered)
      } catch {
        rejected = true
      }
      if (!rejected) {
        return { ok: false, detail: 'AES-256-GCM 没有拒绝被篡改的密文：原生实现缺认证性，拒绝使用' }
      }
      return { ok: true }
    } catch (error) {
      return { ok: false, detail: `自检抛错：${describe(error)}` }
    }
  }

  return {
    id: host.id,
    ensureAvailable: async () => {
      await selfTest()
    },
    randomBytes: (length) => new Uint8Array(api.randomBytes(length)),
    deriveAesKey: async (passphrase, salt, params: BackupKdfParams) =>
      // 口令 NFKC 归一后 UTF-8 编码（与 WebCrypto 引擎逐字同口径，否则同一口令派生不出同一把 KEK）。
      new Uint8Array(
        api.pbkdf2Sync(
          new TextEncoder().encode(passphrase.normalize('NFKC')),
          salt,
          params.iterations,
          AES_KEY_BYTES,
          'sha256',
        ),
      ),
    seal: async (key: BackupEngineKey, nonce, aad, plaintext) =>
      sealBytes(api, keyBytesOf(key), nonce, aad, plaintext),
    open: async (key: BackupEngineKey, nonce, aad, ciphertext) =>
      openBytes(api, keyBytesOf(key), nonce, aad, ciphertext),
  }
}

/** 引擎密钥句柄必须是 32 字节 KEK —— 不是的话说明有人把别的引擎的句柄塞进来了。 */
const keyBytesOf = (key: BackupEngineKey): Uint8Array => {
  if (!(key instanceof Uint8Array) || key.length !== AES_KEY_BYTES) {
    throw new BackupCryptoError(
      'unavailable',
      `原生引擎拿到的密钥句柄不是 ${AES_KEY_BYTES} 字节 KEK：拒绝用它加密（不猜、不补齐、不截断）`,
    )
  }
  return key
}

const sealBytes = (
  api: NodeLikeCryptoApi,
  key: Uint8Array,
  nonce: Uint8Array,
  aad: Uint8Array,
  plaintext: Uint8Array,
): Uint8Array => {
  const cipher = api.createCipheriv(ALGORITHM, key, nonce, { authTagLength: BACKUP_GCM_TAG_BYTES })
  cipher.setAAD(aad)
  const body = concatBytes(new Uint8Array(cipher.update(plaintext)), new Uint8Array(cipher.final()))
  const tag = new Uint8Array(cipher.getAuthTag())
  if (tag.length !== BACKUP_GCM_TAG_BYTES) {
    throw new BackupCryptoError(
      'unavailable',
      `原生实现给的 GCM tag 是 ${tag.length} 字节（契约是 ${BACKUP_GCM_TAG_BYTES}）：与容器格式不兼容，拒绝使用`,
    )
  }
  return concatBytes(body, tag)
}

const openBytes = (
  api: NodeLikeCryptoApi,
  key: Uint8Array,
  nonce: Uint8Array,
  aad: Uint8Array,
  ciphertext: Uint8Array,
): Uint8Array => {
  if (ciphertext.length < BACKUP_GCM_TAG_BYTES) {
    throw new BackupCryptoError('invalid-input', `密文只有 ${ciphertext.length} 字节：连 tag 都不够`)
  }
  const body = ciphertext.subarray(0, ciphertext.length - BACKUP_GCM_TAG_BYTES)
  const tag = ciphertext.subarray(ciphertext.length - BACKUP_GCM_TAG_BYTES)
  const decipher = api.createDecipheriv(ALGORITHM, key, nonce, { authTagLength: BACKUP_GCM_TAG_BYTES })
  decipher.setAAD(aad)
  decipher.setAuthTag(tag)
  return concatBytes(new Uint8Array(decipher.update(body)), new Uint8Array(decipher.final()))
}
