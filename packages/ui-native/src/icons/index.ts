/**
 * `@jingluo/ui-native` 图标集桶文件。
 *
 * 复刻旧版 `src/components/base/icons.tsx` 全部 51 个图标（Web SVG → `react-native-svg`）。
 *
 * 用法：
 * ```tsx
 * import { IconSendOutline16 } from '@jingluo/ui-native/icons'
 * import { useTokens } from '@jingluo/ui-native'
 *
 * const t = useTokens()
 * <IconSendOutline16 size={16} color={t.color.textPrimary} />
 * ```
 *
 * 两条约定（原因见 `./types.ts` 文件头）：
 * 1. **颜色必须显式传**，且来自 token；RN 没有 `currentColor` 继承，默认 `#000000` 只是兜底；
 * 2. `size` 默认值等于旧版该图标的 `width`，不传即与 Web 版同尺寸。
 */

export type { IconProps } from './types.js'
export { DEFAULT_ICON_COLOR } from './types.js'

/** 14px 档（名字以 `14` 结尾） */
export * from './icons14.js'
/** 16px 档（名字以 `16` 结尾） */
export * from './icons16.js'
/** 20px 档（名字以 `20` 结尾） */
export * from './icons20.js'
/** 旧版无尺寸后缀的图标（`NewChatIcon`） */
export * from './iconsMisc.js'
