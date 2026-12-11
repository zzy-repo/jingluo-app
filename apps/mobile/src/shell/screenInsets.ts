/**
 * **已迁走**：safe-area 真源在 Issue #41 收口到 `@jingluo/ui-native`
 * （`packages/ui-native/src/safeArea/screenInsets.ts`）。
 *
 * 为什么还留这个文件：`apps/mobile` 里有 10 处 `import { useScreenInsets } from '.../shell/screenInsets.js'`
 * （路由页、设置壳、聊天面板等）。它们是**消费方**，不是真源；把 10 个 import 路径改一遍不会让
 * 任何一个多拿到一分安全区，只会让这次改动多 10 个出错点。所以这里改成纯转发：
 * 实现只有一份，路径暂时保留。
 *
 * 新代码请直接 `import { useScreenInsets } from '@jingluo/ui-native'` —— 那才是公开接口。
 * 本文件**不许**再写 `useSafeAreaInsets()` 调用或任何 `?? 0` / `paddingTop: 24` 兜底；
 * 一旦出现，就是第二个真源，Issue #41 会重新开。
 */
export { useScreenInsets, type ScreenInsets } from '@jingluo/ui-native'
