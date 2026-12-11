import type { SessionSummary } from '../../../services/contracts/chat.js'

/**
 * 标题不变量：只做「去掉首尾空白」与「不能为空」。
 *
 * 为什么这里不设长度上限：上限是产品口径（设置页/输入框的 maxlength），
 * 域里再立一个数字就会与界面校验分叉（两处不一致时用户会遇到「输入框放得下、用例拒绝」）。
 * 这里只拒绝「写完等于没写」的空标题。
 */
export const normalizeTitle = (raw: string): string => raw.trim()

export const isTitleAcceptable = (title: string): boolean => title.length > 0

/**
 * 会话列表顺序：置顶优先 → updatedAt 倒序。
 *
 * 前两级与 `src/services/chat/store.ts:169` 的口径完全一致：两处一旦分叉，
 * 同一次刷新在列表里就会跳位。第三级按 id 是兜底 —— store 侧依赖
 * `Array.prototype.sort` 的稳定性，而存储实现换成 SQLite 之后同一毫秒的两条会话
 * 拿到的相对顺序不再有保证，补一条显式比较就能让顺序只取决于数据。
 */
export const sortSessionSummaries = (summaries: readonly SessionSummary[]): SessionSummary[] =>
  [...summaries].sort(
    (a, b) =>
      (b.pinnedAt ?? 0) - (a.pinnedAt ?? 0) ||
      b.updatedAt - a.updatedAt ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  )
