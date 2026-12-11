/**
 * 图标集的公共类型与默认值。
 *
 * 对应旧版 `src/components/base/icons.tsx`：旧版每个图标都是一个无 props 的
 * `<svg width={16} height={16} stroke="currentColor" ...>`，颜色靠 CSS 的
 * `currentColor` 从父级 `color` 继承。RN 里**没有** `currentColor` 这个概念
 * （`react-native-svg` 的 `color` 只作用于 `fill="currentColor"` 的字符串用法，
 * 且不随父级 Text/View 的 color 继承），所以：
 *
 * 1. `color` 默认值设为 `#000000`，保证忘传色时图标仍可见（而不是渲染出透明）；
 * 2. **约定：调用方必须显式传 `color`**，且必须来自 `useTokens()` / `pickTokens()`
 *    的 token（如 `tokens.color.textPrimary`），不允许在业务代码里写死颜色。
 *
 * 为什么不把默认值也做成 token：这个包是纯展示层，拿不到当前 ColorScheme
 * （token 的取值依赖 light/dark，见 `theme/tokens.ts` 的 `pickTokens`）；
 * 唯一一处字面量 hex 就是下面这个 `DEFAULT_ICON_COLOR`，**仅**作兜底，
 * 不参与任何主题计算。
 */

import type { StyleProp, ViewStyle } from 'react-native'

/** 所有图标的统一 props。旧版无 props（尺寸/颜色写死），这里把两者提成可覆盖项。 */
export interface IconProps {
  /** 边长（px）。默认值 = 旧版该图标的 `width`；非方形图标按旧版长宽比缩放宽（见各图标注释）。 */
  size?: number
  /** 描边/填充色。**必须显式传**：RN 没有 currentColor 继承，默认 `#000000` 只是兜底。 */
  color?: string
  /** 外层样式（对齐/外边距等）。旧版由 CSS 类控制，这里是等价出口。 */
  style?: StyleProp<ViewStyle>
}

/**
 * 唯一允许存在的颜色字面量：旧版 `currentColor` 的等价兜底值。
 * 业务调用必须传 token 颜色覆盖它（见文件头说明）。
 */
export const DEFAULT_ICON_COLOR = '#000000'
