/**
 * `jingluo-native` 本地 Expo Module 的 JS 入口（L1：设备指纹 / 收银台 / 应用内更新 / 旧库只读读取 / 液态玻璃原生透镜）。
 *
 * 只有这一个出口是给 `apps/mobile` 用的：`loadJingluoNativeHandles()` 取句柄，
 * 取不到就是 `null`（端口据此诚实报 `blocked`）。原生实现见
 * `android/src/main/java/expo/modules/jingluonative/JingluoNativeModule.kt`
 * 与同目录的 `LiquidGlassTargetView.kt` / `LiquidGlassLensView.kt`。
 *
 * `LEGACY_IDB_WEBVIEW_ORIGIN` 是旧壳 WebView 的 origin（`https://localhost`）：装配旧库读取器时
 * **逐字**传给 WebView 的 `loadDataWithBaseURL`。它出现在这里（而不是装配层）的理由见常量自己的注释。
 */
export {
  CHECKOUT_RETURN_EVENT,
  DOWNLOAD_PROGRESS_EVENT,
  JINGLUO_NATIVE_MODULE_NAME,
  LEGACY_IDB_WEBVIEW_ORIGIN,
  loadJingluoNativeHandles,
} from './JingluoNativeHandles.js'
export {
  loadLiquidGlassNativeSuite,
  type LiquidGlassNativeCapabilities,
  type LiquidGlassNativeLensProps,
  type LiquidGlassNativeSuite,
  type LiquidGlassNativeTargetProps,
} from './LiquidGlassNativeViews.js'
export type {
  JingluoAppUpdateHandle,
  JingluoBackupArchiveHandle,
  JingluoBackupArchiveKeySpec,
  JingluoBackupArchiveVerifyEntry,
  JingluoBackupArchiveVerifyOutcome,
  JingluoCheckoutHandle,
  JingluoDeviceIdentityHandle,
  JingluoLegacyIdbHandle,
  JingluoLegacyIdbReadRequest,
  JingluoLegacyIdbReadResponse,
  JingluoNativeHandles,
} from './JingluoNativeHandles.js'
