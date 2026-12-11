/**
 * S02-2：原生加密宿主的**唯一**接线点（`react-native-quick-crypto`）。
 *
 * 为什么需要一个单独的文件：Hermes 没有 `crypto.subtle`，`WebCrypto` 那条路在这台机器上
 * 第一天就走不通（`probeBackupCryptoCapability()` 会如实报 `no-subtle`，装配失败关闭）。
 * 原生侧用 `react-native-quick-crypto`（node:crypto 的 JSI 移植：`pbkdf2Sync` /
 * `createCipheriv('aes-256-gcm')` / `randomBytes` 与 Node 同名同参）。
 *
 * 三条口径：
 *   1. **平台库只在这一处 import**（与 `packages/infrastructure/src/security/native.ts` 对 `expo-secure-store`、
 *      `filesystem/native.ts` 对 `expo-file-system` 同一纪律）：`packages/infrastructure`
 *      只认注入进来的一份 API，自己绝不 import 平台库。
 *   2. **不在这里假装可用**：形状不全（缺 `pbkdf2Sync` / `createCipheriv` …）由
 *      `createNativeAesGcmEngine` 当场点名抛出 `BackupCryptoError('unavailable')`；
 *      自检不过同样抛 —— 上层装配失败关闭，**绝不降级明文**。
 *   3. **取不到就返回 null**：`require`/import 失败（模块没装、原生没链接）不等于「可以退回明文」，
 *      而是交给装配层走 WebCrypto 路径并如实报 `no-subtle`（同样是失败关闭，但原因说得清）。
 *
 * 真机验证：**NOT_RUN**（本文件只做接线，行为由 `tests/unit/s02-*.test.mjs` 用真 `node:crypto`
 * 驱动同一份引擎逻辑覆盖；「Android 上 quick-crypto 是否真的这么表现」必须真机确认）。
 */
import * as QuickCrypto from 'react-native-quick-crypto'

import type { NativeAesGcmHost, NodeLikeCryptoApi } from '@jingluo/infrastructure/crypto/native'

/** 生产宿主标识（与 `nativeGcmEngine.ts` 的 `REACT_NATIVE_QUICK_CRYPTO_HOST_ID` 同值）。 */
export const QUICK_CRYPTO_HOST_ID = 'react-native-quick-crypto'

/**
 * 造原生加密宿主。**不做可用性判断**（那是引擎自检的事）：这里只把模块对象按 node:crypto 形状
 * 交出去，缺方法/自检不过由 `createNativeAesGcmEngine` → `ensureAvailable()` 失败关闭。
 */
export const createQuickCryptoHost = (): NativeAesGcmHost => ({
  id: QUICK_CRYPTO_HOST_ID,
  // 形状断言而非复制：quick-crypto 的类型面比本仓用到的四个方法宽得多（Buffer / 各类 overload），
  // 逐字段抄一遍只会造出第二份要同步的签名。缺方法由引擎的 REQUIRED_API 核验兜底。
  api: QuickCrypto as unknown as NodeLikeCryptoApi,
})
