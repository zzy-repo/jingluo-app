/**
 * F13 公告：**缓存与刷新策略**（纯函数，时钟由调用方注入）。
 *
 * 三条上游口径，都在这里定死：
 *   1. **冷启动先吃缓存**：首帧就用缓存里的条目和未读数渲染（`hydrateFromCache`），
 *      绝不用「空列表 + 0 未读」开屏 —— 那会让红点先消失再出现，用户看到的是一次假刷新。
 *   2. **失败静默**：`applyListResult` 在 `ok:false` 时只更新 `degraded`，`items` / `unread`
 *      **原样保留**。公告拉不到不是故障：不弹错误、不清列表、不把「3 条未读」抹成 0。
 *   3. **1 小时 TTL + 页面重新可见**：距上次成功超过 `ANNOUNCEMENT_REFRESH_TTL_MS` 才再拉一次；
 *      页面不可见时不拉（后台刷新没有意义，只会白耗流量）。
 *
 * 本文件零 import 之外的东西、不读 `Date.now()`、不碰存储与 UI。
 */
import type { AnnouncementFailure, AnnouncementItem, AnnouncementListResult } from './types.js'

/** 刷新 TTL：1 小时。上游同值。 */
export const ANNOUNCEMENT_REFRESH_TTL_MS = 60 * 60 * 1000

export type RefreshInput = {
  /** 上次**成功**拉到列表的时刻；`null` = 从没成功过（没有缓存可用） */
  lastSuccessAt: number | null
  now: number
  /** 页面当前是否可见（前台）。不可见时不主动拉 */
  visible: boolean
}

/** 为什么刷 / 为什么不刷（机器可读，供诊断与单测断言）。 */
export type RefreshReason = 'never-succeeded' | 'ttl-expired' | 'fresh' | 'hidden'

const isTime = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)

/**
 * 判定理由。`shouldRefresh` 只是它的布尔投影 —— 只有一份实现，不会出现「口径两处不一致」。
 *
 * 时钟回拨（`now < lastSuccessAt`）按 `fresh` 处理：算出来是负数，本来也不超过 TTL，
 * 顺手少发一次请求；宁可晚刷一次，也不要在时间倒退时把接口打成筛子。
 */
export const refreshReason = (input: RefreshInput): RefreshReason => {
  if (!input.visible) {
    return 'hidden'
  }
  if (!isTime(input.lastSuccessAt)) {
    return 'never-succeeded'
  }
  const age = input.now - input.lastSuccessAt
  return age > ANNOUNCEMENT_REFRESH_TTL_MS ? 'ttl-expired' : 'fresh'
}

/** 该不该再拉一次（`true` = 发请求）。 */
export const shouldRefresh = (input: RefreshInput): boolean => {
  const reason = refreshReason(input)
  return reason === 'never-succeeded' || reason === 'ttl-expired'
}

/**
 * 界面拿到的最终形状：条目、未读数、降级信息一起给，界面不再自己算。
 * `unread: null` = **未知**（保持现有徽标），不是 0。
 */
export type AnnouncementsView = {
  readonly items: readonly AnnouncementItem[]
  readonly unread: number | null
  /** 上次成功的时刻；`null` = 这份列表还从没成功拉到过 */
  readonly lastSuccessAt: number | null
  /** 上次失败的降级原因；成功一次就清回 `null` */
  readonly degraded: { readonly reason: AnnouncementFailure; readonly detail: string } | null
  /** 适配器宽松解析时标出来的坏行（见 `src/infrastructure/announcements/remoteAdapter.ts`） */
  readonly invalidRows: readonly { readonly index: number; readonly problem: string }[]
}

export const emptyAnnouncementsView: AnnouncementsView = Object.freeze({
  items: Object.freeze([]) as readonly AnnouncementItem[],
  unread: null,
  lastSuccessAt: null,
  degraded: null,
  invalidRows: Object.freeze([]) as readonly { index: number; problem: string }[],
})

const countUnread = (items: readonly AnnouncementItem[]): number => items.filter((item) => !item.read).length

/**
 * 冷启动首帧：用缓存直接拼出完整视图（未读数在这里一次算完）。
 *
 * 为什么不是「先给空列表再补」：那会让徽标先归零再跳回来，用户以为公告被撤了。
 */
export const hydrateFromCache = (cached: {
  items: readonly AnnouncementItem[]
  lastSuccessAt: number | null
  invalidRows?: readonly { index: number; problem: string }[]
}): AnnouncementsView => ({
  items: cached.items,
  unread: countUnread(cached.items),
  lastSuccessAt: isTime(cached.lastSuccessAt) ? cached.lastSuccessAt : null,
  degraded: null,
  invalidRows: cached.invalidRows ?? (Object.freeze([]) as readonly { index: number; problem: string }[]),
})

/**
 * 把一次拉取结果合进视图。
 *
 * 成功：整体替换，`lastSuccessAt` = `now`（下一次 TTL 从这一刻起算）。
 * 失败：**只**记降级原因 —— `items` / `unread` / `lastSuccessAt` 一个都不动。
 * 这就是「断网保持上次未读数」的实现位置：抹成 0 的唯一途径被结构挡住了。
 */
export const applyListResult = (
  view: AnnouncementsView,
  result: AnnouncementListResult,
  now: number
): AnnouncementsView => {
  if (!result.ok) {
    return { ...view, degraded: result.degraded }
  }
  return {
    items: result.items,
    unread: result.unread,
    lastSuccessAt: isTime(now) ? now : view.lastSuccessAt,
    degraded: null,
    invalidRows: view.invalidRows,
  }
}

/** 缓存里该存什么（条目 + 上次成功时刻；不存未读数 —— 它由条目派生，两个真源会打架）。 */
export const cachePayloadOf = (view: AnnouncementsView): {
  items: readonly AnnouncementItem[]
  lastSuccessAt: number | null
} => ({ items: view.items, lastSuccessAt: view.lastSuccessAt })
