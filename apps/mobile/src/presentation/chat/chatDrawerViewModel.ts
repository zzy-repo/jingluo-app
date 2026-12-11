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

export const buildDrawerGroups = (
  summaries: readonly SessionSummary[],
  now: number,
  translate: (key: string) => string
): readonly SessionGroup[] => {
  const pinned = summaries.filter((session) => typeof session.pinnedAt === 'number')
  const rest = summaries.filter((session) => typeof session.pinnedAt !== 'number')
  const byTime = groupSessions(rest, {
    clock: { now: () => now },
    translate,
  })
  if (pinned.length === 0) {
    return byTime
  }
  return [
    { key: PINNED_GROUP_KEY, label: translate('sessionPinnedGroup'), sessions: [...pinned] },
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

export const nextPinnedAt = (current: unknown, nowMs: number): number | undefined =>
  typeof current === 'number' ? undefined : nowMs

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
