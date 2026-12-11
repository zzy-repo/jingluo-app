/**
 * 设置页用到的两条**宿主能力**判断（`check:ui-layers` 的 UI-PLATFORM-CAPABILITY：问宿主能力，
 * 不问平台身份）。平台分支只许落在 `*Adapter.ts`，屏幕只调这里的函数。
 *
 * 为什么不能只看 `Platform.OS`：8086 / 8095 的浏览器宿主会把 `Platform.OS` 伪装成 `'android'`
 * 跑在浏览器里。那里的正确行为是走 Web 分支（基准里 `Capacitor.isNativePlatform()` 在浏览器
 * 恒为 false），而 `Platform.OS !== 'web'` 会把它误判成原生端，于是 Web 端的数据管理页渲染出
 * 「从链接导入」「导入分享会话」。宿主是不是 DOM 渲染器，统一问 ui-native 的 `isDomHost()`。
 */
import { Platform } from 'react-native'

import { isDomHost } from '@jingluo/ui-native'

/**
 * 宿主是否原生端（Android / iOS 的原生渲染器）。
 * 基准等价物：`canImportFromUrl()` = `Capacitor.isNativePlatform()`（`services/chat/history/urlImport.ts:218`）。
 */
export const isNativeRuntime = (): boolean => !isDomHost()

/**
 * 宿主是否具备内置更新（下载 / 安装 APK）能力：只有原生 Android 宿主有。
 * 基准等价物：`isAndroidUpdate()` = `Capacitor.getPlatform() === 'android'`（`services/appUpdate.ts:43`），
 * 浏览器里 `getPlatform()` 恒为 `'web'`，所以 DOM 宿主一律为 false，哪怕 `Platform.OS` 被伪装成 android。
 */
export const isAndroidUpdate = (): boolean => !isDomHost() && Platform.OS === 'android'

export const shareBrowserUserAgent = (): string | undefined =>
  isAndroidUpdate()
    ? 'Mozilla/5.0 (Linux; Android 14; Mobile) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36'
    : undefined
