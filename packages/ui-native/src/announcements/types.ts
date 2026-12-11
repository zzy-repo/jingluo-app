/**
 * 公告栏（设置 → 公告 → 公告栏 + 首次进入弹窗）在 RN 侧的入参形状与文案表。
 *
 * 旧 Web 版真源：`src/components/announcements/`（`Announcements.module.css` 265 行 +
 * `AnnouncementBadge.tsx` / `AnnouncementList.tsx` / `AnnouncementPopup.tsx`）。
 * 旧版文案全部走主词典（`src/i18n/zh.ts:298-323` 的 `settingsAnnouncement*` / `announceTime*`），
 * 但 RN 侧的主词典（`src/i18n/`）里**没有**这些 key，而本任务不允许动 i18n 表 —— 所以文案改成
 * 由调用方注入的 `AnnouncementLabels`，默认值就是旧词典里那几条中文原文（`ANNOUNCEMENT_LABELS_ZH`），
 * 英文档照抄旧 `en.ts:305-323`。
 *
 * 数据形状刻意不 import `src/features/announcements`：`packages/ui-native` 是设计系统包，
 * 不认识业务层。`AnnouncementView` 与 `src/features/announcements/types.ts:27` 的
 * `AnnouncementItem` 字段一一对应，业务层的对象可以**直接**传进来（结构类型兼容）。
 */

/** 公告级别：只影响徽标颜色 / 感叹号是否出现，不参与过滤（重要公告也在列表里） */
export type AnnouncementLevel = 'info' | 'warning' | 'important'

/** 列表 / 弹窗要画的一条公告（= 领域层 `AnnouncementItem` 的字段集） */
export interface AnnouncementView {
  readonly id: string
  readonly title: string
  readonly body: string
  readonly level: AnnouncementLevel
  /** 发布时间（毫秒时间戳；旧版是 ISO 串，RN 侧统一成毫秒数与领域层一致） */
  readonly publishedAt: number
  readonly read: boolean
}

/**
 * 公告栏用到的全部文案。默认 `ANNOUNCEMENT_LABELS_ZH`，切语言时整份传 `ANNOUNCEMENT_LABELS_EN`
 * 或自己按主词典现拼一份。
 */
export interface AnnouncementLabels {
  /** 一级入口 / 分组标题：旧 `settingsRowAnnouncement: '公告栏'`（`zh.ts:297`） */
  readonly sectionTitle: string
  /** 空态：旧 `settingsAnnouncementEmpty`（`zh.ts:299`） */
  readonly empty: string
  /** 未读红点的读屏文案：旧 `settingsAnnouncementUnread`（`zh.ts:305`） */
  readonly unread: string
  /** 重要公告感叹号的读屏文案：旧 `settingsAnnouncementImportant`（`zh.ts:307`） */
  readonly important: string
  /** 展开全文：旧 `settingsAnnouncementExpand`（`zh.ts:308`） */
  readonly expand: string
  /** 收起：旧 `settingsAnnouncementCollapse`（`zh.ts:309`） */
  readonly collapse: string
  /** 单条「已读」：旧 `settingsAnnouncementMarkRead`（`zh.ts:301`） */
  readonly markRead: string
  /** 全部已读：旧 `settingsAnnouncementMarkAllRead`（`zh.ts:300`；#125 之前是设置页里的硬编码「一键已读」） */
  readonly markAllRead: string
  /** 弹窗「知道了」：旧 `settingsAnnouncementPopupDismiss`（`zh.ts:310`） */
  readonly dismiss: string
  /** 倒计时期间的按钮文案：旧 `settingsAnnouncementPopupDismissCount`（`zh.ts:312`，`{seconds}` 现填） */
  readonly dismissCount: (seconds: number) => string
  /** 徽标读屏文案：旧 `settingsAnnouncementUnreadCount`（`zh.ts:306`，`{count}` 现填） */
  readonly unreadCount: (count: number) => string
  /** 相对时间四档：旧 `announceTime*`（`zh.ts:314-317`） */
  readonly timeJustNow: string
  readonly timeMinutesAgo: (count: number) => string
  readonly timeHoursAgo: (count: number) => string
  readonly timeDaysAgo: (count: number) => string
}

/** 默认文案（中文）：逐条照抄旧 `src/i18n/zh.ts:297-317` */
export const ANNOUNCEMENT_LABELS_ZH: AnnouncementLabels = Object.freeze({
  sectionTitle: '公告栏',
  empty: '暂无公告',
  unread: '未读',
  important: '重要公告',
  expand: '展开全文',
  collapse: '收起',
  markRead: '已读',
  markAllRead: '一键已读',
  dismiss: '知道了',
  dismissCount: (seconds: number) => `知道了（${seconds}s）`,
  unreadCount: (count: number) => `${count} 条未读公告`,
  timeJustNow: '刚刚',
  timeMinutesAgo: (count: number) => `${count} 分钟前`,
  timeHoursAgo: (count: number) => `${count} 小时前`,
  timeDaysAgo: (count: number) => `${count} 天前`,
})

/** 英文档：逐条照抄旧 `src/i18n/en.ts:305-323` */
export const ANNOUNCEMENT_LABELS_EN: AnnouncementLabels = Object.freeze({
  sectionTitle: 'Announcements',
  empty: 'No announcements yet',
  unread: 'Unread',
  important: 'Important announcement',
  expand: 'Show full text',
  collapse: 'Show less',
  markRead: 'Mark as read',
  markAllRead: 'Mark all as read',
  dismiss: 'Got it',
  dismissCount: (seconds: number) => `Got it (${seconds}s)`,
  unreadCount: (count: number) => `${count} unread announcement(s)`,
  timeJustNow: 'Just now',
  timeMinutesAgo: (count: number) => `${count} min ago`,
  timeHoursAgo: (count: number) => `${count} h ago`,
  timeDaysAgo: (count: number) => `${count} d ago`,
})

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

/**
 * 相对时间（旧 `src/components/announcements/relativeTime.ts:13-31` 的同一条分档规则）。
 *
 * 旧版返回「词条 + 参数」交给 `t()` 翻；RN 侧没有这些 key，所以这里直接把 `labels` 里对应的
 * 模板填成字符串。解析不出来 / 发布时间在未来（时钟不同步）一律算「刚刚」—— 不显示负号。
 */
export const formatAnnouncementTime = (
  publishedAt: number,
  now: number,
  labels: AnnouncementLabels = ANNOUNCEMENT_LABELS_ZH
): string => {
  const at = Number.isFinite(publishedAt) ? publishedAt : Number.NaN
  if (Number.isNaN(at)) {
    return labels.timeJustNow
  }
  const elapsed = now - at
  if (elapsed < MINUTE) {
    return labels.timeJustNow
  }
  if (elapsed < HOUR) {
    return labels.timeMinutesAgo(Math.floor(elapsed / MINUTE))
  }
  if (elapsed < DAY) {
    return labels.timeHoursAgo(Math.floor(elapsed / HOUR))
  }
  return labels.timeDaysAgo(Math.floor(elapsed / DAY))
}

/** 摘要超过这个字数才给「展开全文」（旧 `AnnouncementList.tsx:12` 同值） */
export const COLLAPSIBLE_MIN_LENGTH = 60
