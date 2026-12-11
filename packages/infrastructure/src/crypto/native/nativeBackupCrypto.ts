/**
 * S02：`BackupCryptoPort` 的**原生适配器**。
 *
 * 这个文件只做一件事：把「原生引擎」塞进**同一个** `createBackupCrypto`。于是容器头（`JBK1` /
 * v2：魔数 + 容器版本 + 算法码 + keyVersion + KDF 版本 + 迭代次数 + createdAt + nonce）、AAD 字符串、
 * KDF 参数登记与逐项校验全部沿用 WebCrypto 那条路径的同一份代码 —— 只换底层实现，
 * **格式一个字节都不动**（这正是「既有的加密备份必须继续能解」的落地方式）。
 *
 * 为什么不在本文件里重写一遍 encrypt/decrypt：重写就要复制 AAD 拼装与容器解析，
 * 复制出来的第二份迟早与第一份漂移（改一处忘一处 = 老备份当场解不开）。宁可让引擎接口
 * 只有「派生 / 封 / 开」三件事，格式留在原处。
 *
 * 装配示例（生产：`react-native-quick-crypto`，已在 apps/mobile 依赖里）：
 * ```ts
 * const quick = require('react-native-quick-crypto')
 * const crypto = createNativeBackupCrypto({
 *   host: { id: REACT_NATIVE_QUICK_CRYPTO_HOST_ID, api: quick },
 *   keyRefSource: keyStore,          // SecureStore 里的密钥记录
 * })
 * ```
 * 本文件不 import 任何平台库：宿主由装配层注入（MONO-PLATFORM-ISOLATION）。
 */

import {
  createBackupCrypto,
  type BackupCryptoOptions,
  type BackupCryptoPort,
} from '../../backup/crypto.js'

import {
  REACT_NATIVE_QUICK_CRYPTO_HOST_ID,
  createNativeAesGcmEngine,
  type NativeAesGcmHost,
} from './nativeGcmEngine.js'

/** 原生适配器的构造入参：`host` 是已审查实现的 node:crypto 形状 API，其余与 WebCrypto 端口同口径。 */
export type NativeBackupCryptoOptions = Omit<BackupCryptoOptions, 'engine'> & {
  readonly host: NativeAesGcmHost
}

/**
 * 造一个**原生**备份认证加密端口。
 *
 * 接口、参数、容器格式与 `createBackupCrypto()` 完全一致；调用方（备份适配器 / 可移植归档）
 * 只需按 `BackupCryptoPort` 用，不知道底下换成了原生实现。
 *
 * 失败方式也一致：宿主缺方法、自检不通过 ⇒ 第一次 `encrypt` / `decrypt` 抛
 * `BackupCryptoError('unavailable')`，**绝不**降级为明文、绝不换算法。
 */
export const createNativeBackupCrypto = (options: NativeBackupCryptoOptions): BackupCryptoPort => {
  const { host, ...rest } = options
  return createBackupCrypto({ ...rest, engine: createNativeAesGcmEngine(host) })
}

export { REACT_NATIVE_QUICK_CRYPTO_HOST_ID }
export type { NativeAesGcmHost }
