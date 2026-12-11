/**
 * 公告栏域（旧版 `src/components/announcements/`）在 RN 侧的复刻入口。
 *
 *   · `AnnouncementBadge` —— 一级入口右侧的未读徽标（旧 `AnnouncementBadge.tsx` + `.module.css:162-183`）
 *   · `AnnouncementList`  —— 公告列表「红点 + 标题 + 相对时间 + 摘要 + 已读」（旧 `AnnouncementList.tsx`
 *     + `.module.css:7-160 / 232-265`）
 *   · `AnnouncementPopup` —— 首次进入的强制阅读弹窗（旧 `AnnouncementPopup.tsx` + `.module.css:185-230`）
 *   · `useForcedReadCountdown` —— 5 秒倒计时（旧 `useForcedReadTimer.ts` 的墙钟口径）
 *
 * 旧版同目录还有 `useAnnouncements.ts` / `relativeTime.ts` 与 `services/announcements/store.ts`：
 * 前者是数据订阅（RN 侧由壳容器的 `features.announcements` 承接，不在这里重复一份 store），
 * 相对时间收成 `formatAnnouncementTime`（纯函数，文案由 `labels` 注入）。
 */
export { AnnouncementBadge, type AnnouncementBadgeProps } from './AnnouncementBadge.js'
export { AnnouncementList, type AnnouncementListProps } from './AnnouncementList.js'
export { AnnouncementPopup, type AnnouncementPopupProps } from './AnnouncementPopup.js'
export {
  useForcedReadCountdown,
  FORCED_READ_DURATION_MS,
  type ForcedReadCountdown,
  type ForcedReadCountdownOptions,
} from './useForcedReadCountdown.js'
export {
  ANNOUNCEMENT_LABELS_EN,
  ANNOUNCEMENT_LABELS_ZH,
  COLLAPSIBLE_MIN_LENGTH,
  formatAnnouncementTime,
  type AnnouncementLabels,
  type AnnouncementLevel,
  type AnnouncementView,
} from './types.js'
