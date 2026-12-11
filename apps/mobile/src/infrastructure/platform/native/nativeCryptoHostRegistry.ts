/**
 * 原生加密宿主的**登记处**（不 import 任何平台库）。
 *
 * 为什么存在：`quickCryptoNative.ts` 静态 import `react-native-quick-crypto`，该包顶层会触达 NitroModules
 * （`TurboModuleRegistry.getEnforcing`），Web 宿主一 import 就抛 —— 路由模块图里只要有一处静态 import 它，
 * 对应页面在 Web 上就整页「界面加载失败」（#171 验收实测：聊天记录与备份页）。
 * 所以表现层（`useProtectionArchive`）不再自己 import 宿主，而是读这里：
 *   · 原生装配（`app/_layout.tsx` 的 `assembleNativeEnvironment`）动态 import 宿主后 `registerNativeCryptoHost(host)`；
 *   · Web 不登记 ⇒ `getNativeCryptoHost()` 为 `null` ⇒ 归档走 WebCrypto 路径（缺能力如实失败关闭，不降级明文）。
 */
import type { NativeAesGcmHost } from '@jingluo/infrastructure/crypto/native'

let registered: NativeAesGcmHost | null = null

/** 原生装配时登记一次（重复登记以最后一次为准；传 `null` 清空，供测试隔离）。 */
export const registerNativeCryptoHost = (host: NativeAesGcmHost | null): void => {
  registered = host
}

/** 取已登记的宿主；没登记（Web / 单测）= `null`。 */
export const getNativeCryptoHost = (): NativeAesGcmHost | null => registered
