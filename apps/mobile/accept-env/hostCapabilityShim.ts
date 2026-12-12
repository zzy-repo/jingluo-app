/**
 * 验收构建专用 shim —— **不参与产品构建**。
 *
 * 只在 `JINGLUO_ACCEPT_NATIVE=1` 时生效：`metro.config.js` 会把
 * `presentation/settings/hostCapabilityAdapter` 的解析结果替换成本文件，
 * 从而让「原生端才渲染」的门禁在 Web 验收包里也成立，用浏览器就能看见那些入口。
 *
 * 为什么只换这一个模块：`isNativeRuntime()` 是那两块 UI 的唯一门禁
 * （`SettingsScreen.tsx` / `FeedbackSheet.tsx` / `shareFetchAdapter.ts` 三处消费者），
 * 换它不会把 `Platform.OS` 一起翻成 android，因此存储、加密、网络等按平台分叉的
 * 逻辑仍走 Web 分支 —— 验收环境不会因为伪装平台而起不来。
 *
 * 能力边界：入口能看见，**但点下去仍然走原生下载通道**，在浏览器里必然失败。
 * 这个构建只用于验收「入口在不在、布局对不对」，不用于验收这条链路能不能跑通。
 */

export const isNativeRuntime = (): boolean => true

export const isAndroidUpdate = (): boolean => false

export const shareBrowserUserAgent = (): string | undefined => undefined
