import type { DraftAttachment } from '../../../../../src/features/attachments/index.js'
import { groupSessions, type SessionGroup } from '../../../../../src/features/sessions/index.js'
import type { SessionSummary } from '../../../../../src/services/chat/index.js'
import { isUntouchedSessionTitle } from '../../shell/adapters/autoTitleDeps.js'

import type { RichAttachmentItem } from './chatScreenWiring.js'

export const PINNED_GROUP_KEY = 'pinned'

export const TITLE_DOUBLE_TAP_MS = 380

export const realSessionId = (id: string | null): string | null =>
  id === null || id === '' || id === 'new' ? null : id

export const channelOfSource = (sourceId: string): string =>
  sourceId === 'deepseek-official' || sourceId === 'deepseek'
    ? 'official'
    : sourceId === 'builtin' || sourceId === 'ours'
      ? 'internal'
      : 'third-party'

export const toDraftAttachment = (item: RichAttachmentItem): DraftAttachment => ({
  attachmentId: item.attachmentId,
  name: item.name,
  kind: item.kind ?? 'document',
  ...(item.readable === undefined ? {} : { readable: item.readable }),
})

export const comparePinnedSessions = (a: SessionSummary, b: SessionSummary): number =>
  (b.pinnedAt ?? 0) - (a.pinnedAt ?? 0) ||
  b.updatedAt - a.updatedAt ||
  (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)

export const buildDrawerGroups = (
  summaries: readonly SessionSummary[],
  now: number,
  translate: (key: string) => string
): readonly SessionGroup[] => {
  const pinned = summaries
    .filter((session) => typeof session.pinnedAt === 'number')
    .sort(comparePinnedSessions)
  const rest = summaries.filter((session) => typeof session.pinnedAt !== 'number')
  const byTime = groupSessions(rest, {
    clock: { now: () => now },
    translate,
  })
  if (pinned.length === 0) {
    return byTime
  }
  return [
    { key: PINNED_GROUP_KEY, label: translate('sessionPinnedGroup'), sessions: pinned },
    ...byTime,
  ]
}

export const normalizeTitleQuery = (query: string): string => query.trim().toLowerCase()

export const matchesSessionTitle = (title: string, normalizedQuery: string): boolean =>
  normalizedQuery === '' || title.toLowerCase().includes(normalizedQuery)

export const filterSessionGroups = (
  groups: readonly SessionGroup[],
  query: string
): readonly SessionGroup[] => {
  const needle = normalizeTitleQuery(query)
  if (needle === '') {
    return groups
  }
  const result: SessionGroup[] = []
  for (const group of groups) {
    const hits = group.sessions.filter((session) => matchesSessionTitle(session.title, needle))
    if (hits.length > 0) {
      result.push({ key: group.key, label: group.label, sessions: hits })
    }
  }
  return result
}

export const sessionRowTitle = (title: string, untitledLabel: string): string =>
  title === '' ? untitledLabel : title

export const maxPinnedTimestamp = (summaries: readonly SessionSummary[] | null | undefined): number => {
  if (!summaries) return 0
  let max = 0
  for (const summary of summaries) {
    if (typeof summary.pinnedAt === 'number' && Number.isFinite(summary.pinnedAt)) {
      const value = Math.trunc(summary.pinnedAt)
      if (value > max) max = value
    }
  }
  return max
}

export const nextPinnedAt = (
  current: unknown,
  nowMs: number,
  existingMaxPinnedAt = 0,
): number | undefined =>
  typeof current === 'number'
    ? undefined
    : Math.max(1, Math.trunc(nowMs), Math.trunc(existingMaxPinnedAt) + 1)

export const moveArrayItem = <T>(items: readonly T[], fromIndex: number, toIndex: number): T[] => {
  const count = items.length
  if (
    count <= 1 ||
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= count ||
    toIndex >= count ||
    fromIndex === toIndex
  ) {
    return [...items]
  }
  const copy = [...items]
  const [moved] = copy.splice(fromIndex, 1)
  copy.splice(toIndex, 0, moved!)
  return copy
}

export interface PinnedSessionTimestampUpdate {
  readonly id: string
  readonly pinnedAt: number
}

export interface PinnedReorderPlan {
  readonly changed: boolean
  readonly nextSummaries: readonly SessionSummary[]
  readonly updates: readonly PinnedSessionTimestampUpdate[]
}

/**
 * 将置顶分组按目标 ID 序列重排，并生成满足 SQLite 整数不变量（严格正整数且单调递减）的 `pinnedAt` 更新计划。
 *
 * - 复用现有最大 `pinnedAt` 作为顶部锚点（当 `maxExisting >= n` 时不虚增未来时间戳），
 *   既避免新置顶会话排到旧置顶后面，又让未改变槽位的前缀置顶项零写库；
 * - 所有置顶项获得严格区分的 `pinnedAt`（`topAnchor - index >= 1`），后续聊天刷新 `updatedAt` 绝不打乱用户手调顺序。
 */
export const planPinnedSessionReorder = (
  summaries: readonly SessionSummary[],
  orderedPinnedIds: readonly string[],
  nowMs: number,
): PinnedReorderPlan => {
  const currentPinned = summaries
    .filter((session) => typeof session.pinnedAt === 'number')
    .sort(comparePinnedSessions)
  if (currentPinned.length < 2 || orderedPinnedIds.length === 0) {
    return { changed: false, nextSummaries: summaries, updates: [] }
  }

  const byId = new Map<string, SessionSummary>()
  for (const item of currentPinned) {
    byId.set(item.id, item)
  }

  const seen = new Set<string>()
  const targetPinned: SessionSummary[] = []
  for (const id of orderedPinnedIds) {
    const matched = byId.get(id)
    if (matched !== undefined && !seen.has(id)) {
      seen.add(id)
      targetPinned.push(matched)
    }
  }
  for (const item of currentPinned) {
    if (!seen.has(item.id)) {
      seen.add(item.id)
      targetPinned.push(item)
    }
  }

  const sameOrder = targetPinned.every((item, index) => item.id === currentPinned[index]?.id)
  if (sameOrder) {
    return { changed: false, nextSummaries: summaries, updates: [] }
  }

  const count = targetPinned.length
  const maxExisting = maxPinnedTimestamp(targetPinned)
  const topAnchor = maxExisting >= count ? maxExisting : Math.max(Math.trunc(nowMs), count)

  const targetTimestampById = new Map<string, number>()
  const updates: PinnedSessionTimestampUpdate[] = []
  for (let index = 0; index < count; index += 1) {
    const session = targetPinned[index]!
    const targetPinnedAt = topAnchor - index
    targetTimestampById.set(session.id, targetPinnedAt)
    if (session.pinnedAt !== targetPinnedAt) {
      updates.push({ id: session.id, pinnedAt: targetPinnedAt })
    }
  }

  if (updates.length === 0) {
    return { changed: false, nextSummaries: summaries, updates: [] }
  }

  const nextSummaries = summaries.map((session) => {
    const nextTs = targetTimestampById.get(session.id)
    if (nextTs === undefined || session.pinnedAt === nextTs) {
      return session
    }
    return { ...session, pinnedAt: nextTs }
  })

  return {
    changed: true,
    nextSummaries,
    updates,
  }
}

export const clampPinnedDragOffset = (
  startIndex: number,
  pinnedCount: number,
  rowHeight: number,
  rawDy: number,
): number => {
  'worklet'
  if (pinnedCount <= 1 || rowHeight <= 0 || startIndex < 0 || startIndex >= pinnedCount) {
    return 0
  }
  const minDy = startIndex === 0 ? 0 : -startIndex * rowHeight
  const maxDy = (pinnedCount - 1 - startIndex) * rowHeight
  const clamped = rawDy < minDy ? minDy : rawDy > maxDy ? maxDy : rawDy
  return clamped === 0 ? 0 : clamped
}

export const computePinnedHoverIndex = (
  startIndex: number,
  pinnedCount: number,
  rowHeight: number,
  rawDy: number,
): number => {
  'worklet'
  if (pinnedCount <= 1 || rowHeight <= 0 || startIndex < 0 || startIndex >= pinnedCount) {
    return 0
  }
  const clamped = clampPinnedDragOffset(startIndex, pinnedCount, rowHeight, rawDy)
  const slot = Math.round((startIndex * rowHeight + clamped) / rowHeight)
  return slot < 0 ? 0 : slot >= pinnedCount ? pinnedCount - 1 : slot
}

export const computePinnedSiblingShift = (
  rowIndex: number,
  startIndex: number,
  hoverIndex: number,
  rowHeight: number,
): number => {
  'worklet'
  if (startIndex < 0 || hoverIndex < 0 || rowIndex < 0 || rowIndex === startIndex || startIndex === hoverIndex) {
    return 0
  }
  if (startIndex < hoverIndex && rowIndex > startIndex && rowIndex <= hoverIndex) {
    return -rowHeight
  }
  if (hoverIndex < startIndex && rowIndex >= hoverIndex && rowIndex < startIndex) {
    return rowHeight
  }
  return 0
}

export const drawerPlaceholderKey = (input: {
  readonly loadFailed: boolean

  readonly loaded: boolean
}): 'sessionListLoadFailed' | 'sessionLoading' | null => {
  if (input.loadFailed) {
    return 'sessionListLoadFailed'
  }
  return input.loaded ? null : 'sessionLoading'
}

export const toggleSelectedId = (ids: readonly string[], id: string): readonly string[] =>
  ids.includes(id) ? ids.filter((item) => item !== id) : [...ids, id]

export const createDoubleTapDetector = (
  windowMs: number = TITLE_DOUBLE_TAP_MS
): ((nowMs: number) => boolean) => {
  let last = 0
  return (nowMs: number): boolean => {
    const isSecondTap = nowMs - last < windowMs
    last = isSecondTap ? 0 : nowMs
    return isSecondTap
  }
}

export type AutoTitleInput = {
  readonly streaming: boolean

  readonly messageCount: number

  readonly firstUserText: string

  readonly hasGenerator: boolean

  readonly doneFor: string | null
  readonly sessionId: string | null

  readonly currentTitle: string

  readonly untitledLabel: string
}

export type AutoTitleDecision = {
  readonly generate: boolean
  readonly text: string
}

export const decideAutoTitle = (input: AutoTitleInput): AutoTitleDecision => {
  const skip: AutoTitleDecision = { generate: false, text: '' }
  if (input.streaming || !input.hasGenerator || input.sessionId === null) {
    return skip
  }
  if (input.doneFor === input.sessionId || input.messageCount !== 2) {
    return skip
  }
  const text = input.firstUserText.trim()
  if (text === '') {
    return skip
  }
  // 「能不能覆盖」的判定**不在这里重写**：走 shell 适配层同一份纯函数
  // （「新对话」和「首条消息原文截断」都算未取名，用户改过名就不动）
  return isUntouchedSessionTitle(input.currentTitle, text, input.untitledLabel)
    ? { generate: true, text }
    : skip
}
