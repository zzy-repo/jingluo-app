/**
 * 搜索域（旧版 `src/components/search/`）在 RN 侧的复刻入口。
 *
 * 只导出「屏幕能用」的四个组件 + 它们的数据类型：
 *   · `SourceCard`   —— 搜索结果卡片（旧 `SourceCard.tsx` / `.module.css` 72 行）
 *   · `SiteLogo`     —— 站点图标与重叠缩略图（旧 `SiteLogo.tsx` / `.module.css` 51 行）
 *   · `SearchPanel`  —— 右侧结果面板（旧 `SearchPanel.tsx` / `.module.css` 66 行）
 *   · `HoverCard`    —— 锚定浮层（旧 `HoverCard.tsx` / `.module.css` 11 行；RN 无 hover → 点开）
 *
 * 旧版同目录还有 `searchPanelState.ts`（状态 store）与 `FallbackImage.tsx`（图片三态）：
 * 前者属于状态层，由屏幕层自己的 Model 承接；后者的三态行为已内联进 `SiteLogo`。
 */
export {
  SourceCard,
  type SourceCardProps,
  type SourceCardSource,
  type SourceCardVariant,
} from './SourceCard.js'
export { SiteLogo, SiteThumbnails, type SiteLogoProps, type SiteThumbnailsProps } from './SiteLogo.js'
export { SearchPanel, type SearchPanelProps } from './SearchPanel.js'
export { HoverCard, type HoverCardProps, type HoverCardTrigger, type HoverCardTriggerProps } from './HoverCard.js'
