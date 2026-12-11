/**
 * **全站唯一**的 safe-area 真源（Issue #41「平台安全区单真源收口」）。
 *
 * 旧版 Web 用 CSS `env(safe-area-inset-top)` 表达平台安全区（如 `Toast.module.css:3`
 * `top: calc(40px + env(safe-area-inset-top))`）。RN 侧取不到 `env()`：这个值只能由宿主
 * （react-native-safe-area-context 的 `SafeAreaProvider`，expo-router 的 `ExpoRoot` 已在最外层包好，
 * 见 `expo-router/build/ExpoRoot.js:124` 的 `AppWrapper`）量出来，再由我们用 hook 读走。
 *
 * 于是它必须先是一个**可被所有调用方 import 到的公开接口**，否则每个调用方只能：
 *   a) 不给组件传 inset（= 静默退化为 0，界面被状态栏压住），或
 *   b) 各写一套自己的实现（= 第二套真源，刘海屏 / 手势导航 / 横屏左右耳各错一遍）。
 * 本文件就是为了堵住这两条路：真源只有这一处，`Toast` / `ImagePreview` / `SettingsDialogShell`
 * 之类「需要宿主安全区」的组件一律由调用方 `useScreenInsets()` 灌值。
 *
 * 为什么缺陷的根因**不是**缺 `SafeAreaProvider`：`ExpoRoot` 已经包了，且 native 侧传的
 * `initialMetrics` 是 `undefined`（`ExpoRoot.js:93`：只有 `web` / `test` 才用全 0 常量），
 * 真值由原生 provider 量到后经 `onInsetsChange` 灌进 context
 * （`react-native-safe-area-context/src/SafeAreaContext.tsx`：insets 为 null 时整棵子树不渲染，
 * 所以「界面能出来」本身就证明真机上 `useSafeAreaInsets()` 拿得到非 0 的值）。
 * 真正断掉的是**把值传到 UI 的那一段接线**：路由页把 `ZERO_INSETS` 字面量喂给屏幕，
 * 屏幕再把 `insets.top` 加到 padding 上 —— 系统栏那 24dp 从来没进过布局。
 *
 * 只导出这一个 hook（加上它的返回类型），**不导出** `useSafeAreaInsets` 本体：
 * 一旦有人直接拿原始四边，`top/bottom` 的收敛口径就又散开了。
 *
 * 依赖说明：`react-native-safe-area-context` 只装在 `apps/mobile/node_modules`（pnpm 按 importer 装），
 * 与本包其它 RN 依赖（`react-native` / `react-native-svg` / `react-native-reanimated`）同一种处理方式 ——
 * 本包不 install、不钉版本，解析靠 `packages/ui-native/tsconfig.json` 的 paths 与 Metro 的
 * `resolver.nodeModulesPaths`（`apps/mobile/metro.config.js` 已登记两处 node_modules）。
 */
import { useMemo } from 'react'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

/**
 * 屏幕安全区。横屏和分屏时，调用方可用左右边避开缺口及系统栏。
 */
export type ScreenInsets = {
  readonly top: number
  readonly bottom: number
  readonly left: number
  readonly right: number
}

/**
 * 平台安全区（顶部状态栏 / 底部导航条）。
 *
 * 用法：`const insets = useScreenInsets()` → `<Toast topInset={insets.top} />` /
 * `paddingTop: insets.top` / `paddingBottom: insets.bottom`。
 *
 * 值恒为 `number`（provider 未就绪时整棵子树根本不渲染，所以不存在「可能是 undefined 所以要 ?? 0」）。
 * 调用方**不许**再写字面量兜底（`paddingTop: 24` / `insets?.top ?? 0`）：那正是这个 hook 要消灭的东西。
 */
export const useScreenInsets = (): ScreenInsets => {
  const insets = useSafeAreaInsets()
  const { top, bottom, left, right } = insets
  return useMemo(() => ({ top, bottom, left, right }), [top, bottom, left, right])
}
