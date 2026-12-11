/**
 * `src/infrastructure/platform/native` 的公开面（barrel）。
 *
 * 为什么需要它：`apps/mobile` 的壳适配层（`src/shell/adapters/productionPorts.ts`）要用三个原生端口工厂，
 * 原先分别深引 `./appUpdateNative.js` / `./checkoutNative.js` / `./deviceIdentityNative.js` —— 每多一条
 * 这种深引，`check-mobile-imports.mjs` 的「深引边」就多记一条，而这张表只减不增。
 * 从本入口取实现，壳侧只留一条跨层边、零深引；以后换实现（例如整包搬进 `packages/infrastructure`）
 * 也只需要改这一个文件的 re-export，壳侧不动。
 *
 * 口径：这里**只做转发**，不写任何逻辑。导出面是「壳侧真正用到的工厂 + 它们的入参类型」，
 * 不是把三个模块全量 `export *` —— 全量转发会把 `javaDeviceFingerprint` 这类只给用例/诊断用的
 * 纯函数也放进生产可见面，反而让人误以为壳可以自己算指纹。
 */
export { createNativeAppUpdatePort } from './appUpdateNative.js'
export type { NativeAppUpdateOptions, AppUpdateModule } from './appUpdateNative.js'

export { createNativeCheckoutPort, createNativeCheckoutReturnWatcher } from './checkoutNative.js'
export type { NativeCheckoutOptions, CheckoutBrowserModule } from './checkoutNative.js'

export { createNativeDeviceIdentityPort } from './deviceIdentityNative.js'
export type { NativeDeviceIdentityOptions, DeviceFingerprintModule } from './deviceIdentityNative.js'

export { createNativeLifecyclePort, appStateLifecycleHost } from './lifecycleNative.js'
export type { NativeLifecycleOptions, AppStateHandle } from './lifecycleNative.js'
