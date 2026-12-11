import type { ReactNode } from 'react'

import { translate } from './chatI18n.js'
// Wave2 / lane-c-chat：聊天域入口统一走 services/chat 的公开契约面（index.ts），
// 不再分别深引 pure/thinkingDisplay、pure/waitStage、describe.ts、view.ts 四个实现文件。
import {
  buildReplyView,
  composeWaitNotice,
  describeReply,
  getAreaTitle,
  hasThinkingContent,
  isDeepSearchKind,
  resolveThinkingLayout,
  selectVisibleSteps,
  waitTierLine,
  type ReplyView,
  type Source,
  type Step,
  type ThinkingDisplay,
  type WaitStage,
} from '../../../../../src/services/chat/index.js'
import type {
  ReplyAreaStep,
  ReplyAreaTitle,
  ReplyNoticeAction,
  ReplyNoticeTone,
} from '@jingluo/ui-native'

import type { ChatMessage } from './chatScreenModel.js'
import type { ChatWorkbenchReplyExtras } from './ChatWorkbench.js'

export type ChatReplyMessage = Extract<ChatMessage, { role: 'assistant' }>

export interface ChatReplyNoticeHandlers {
  readonly openSettings?: () => void

  readonly openServices?: () => void

  readonly copyDiagnostics?: (text: string) => void
}

export interface ChatReplyExtrasInput {
  readonly message: ChatReplyMessage

  readonly streaming: boolean

  readonly nowMs: number

  readonly thinkingDisplay: ThinkingDisplay

  readonly opened: boolean | null

  readonly renderThumbs?: (sources: readonly Source[]) => ReactNode
  readonly noticeHandlers?: ChatReplyNoticeHandlers
}

export interface ChatReplyExtras extends ChatWorkbenchReplyExtras {
  readonly expanded: boolean
}

const thumbsOf = (
  sources: readonly Source[],
  render: ChatReplyExtrasInput['renderThumbs']
): ReactNode => (render === undefined || sources.length === 0 ? undefined : render(sources))

const toSearchStep = (
  step: Extract<Step, { type: 'search' }>,
  message: ChatReplyMessage,
  streaming: boolean,
  input: ChatReplyExtrasInput
): ReplyAreaStep => {
  const wip = step.status === 'wip'
  const count = step.results.length
  const failed = step.status === 'failed'

  const interrupted = failed && !streaming && message.status === 'stopped'
  const deep = isDeepSearchKind(step.kind)
  let label: string | undefined
  if (wip || step.queries.length > 0) {
    label = undefined
  } else if (interrupted) {
    label = translate('searchIncomplete')
  } else if (failed) {
    label = translate('toolSearchFail')
  } else if (count === 0) {
    label = translate(deep ? 'toolSearchNoResult' : 'messageSearchNoResult')
  } else {
    label = translate(
      deep
        ? count === 1
          ? 'toolSearch1Result'
          : 'toolSearchResults'
        : count === 1
          ? 'messageSearchResult'
          : 'messageSearchResults',
      count === 1 ? undefined : { count }
    )
  }
  return {
    kind: 'search',
    key: step.key,

    ...(wip ? { intro: translate('toolSearchIntro') } : {}),
    ...(wip && step.queries.length > 0 ? { queries: step.queries } : {}),
    ...(label === undefined ? {} : { label }),
    status: step.status,
    ...(wip ? {} : { thumbs: thumbsOf(step.results, input.renderThumbs) }),
  }
}

const toOpenStep = (step: Extract<Step, { type: 'open' }>): ReplyAreaStep => {
  const allFailed = step.pages.every((page) => page.status === 'failed')
  const count = step.pages.length
  return {
    kind: 'open',
    key: `open-${step.pages[0]?.id ?? 'none'}`,
    intro: translate(count === 1 ? 'toolOpenOneIntro' : 'toolOpensIntro', { count }),
    pages: step.pages.slice(0, 5).map((page) => ({
      id: page.id,
      title: page.title,
      status: page.status,
      failedHint: translate('toolOpenFailTooltip'),
    })),
    allFailed,
    failLabel: translate('toolOpenFail'),
    // 「查看全部」在新 shell 里还没有落点（搜索结果面板未接入聊天页），先只给文案，不假装能点
    ...(count > 5 ? { overflowLabel: translate('toolOpenViewAll') } : {}),
  }
}

const toFindStep = (step: Extract<Step, { type: 'find' }>): ReplyAreaStep => ({
  kind: 'find',
  key: `find-${step.patterns[0]?.id ?? 'none'}`,
  intro: translate('toolFindIntro'),
  patterns: step.patterns.map((item) => ({ id: item.id, pattern: item.pattern, status: item.status })),
  allFailed: step.patterns.every((item) => item.status === 'failed'),
  failLabel: translate('toolFindFail'),
})

const toReadLinkStep = (step: Extract<Step, { type: 'read_link' }>): ReplyAreaStep => ({
  kind: 'readLink',
  key: `read-link-${step.links[0]?.id ?? 'none'}`,
  label: translate('readingLink'),
  pages: step.links.map((link) => ({ id: link.id, title: link.title, status: link.status })),
})

const toReplyStep = (
  step: Step,
  message: ChatReplyMessage,
  streaming: boolean,
  input: ChatReplyExtrasInput,
  isLast: boolean
): ReplyAreaStep | null => {
  switch (step.type) {
    case 'thinking': {
      const lastBlock = step.blocks.at(-1)
      const active = streaming && lastBlock?.startedAt !== undefined && lastBlock.endedAt === undefined
      return {
        kind: 'thinking',
        key: step.key,
        text: step.blocks.map((block) => block.thinking).join(''),
        ...(active ? { active } : {}),
      }
    }
    case 'text':
      return {
        kind: 'text',
        key: step.key,
        text: step.markdown,
        ...(streaming && isLast ? { active: false } : {}),
      }
    case 'search':
      return toSearchStep(step, message, streaming, input)
    case 'open':
      return toOpenStep(step)
    case 'find':
      return toFindStep(step)
    case 'read_link':
      return toReadLinkStep(step)
    default:
      return null
  }
}

const noticeActionsOf = (
  notice: NonNullable<ReturnType<typeof describeReply>>,
  message: ChatReplyMessage,
  handlers: ChatReplyNoticeHandlers | undefined
): readonly ReplyNoticeAction[] => {
  const actions: ReplyNoticeAction[] = []
  const push = (label: string, testID: string, onPress: (() => void) | undefined): void => {
    if (onPress === undefined) {
      return
    }
    actions.push({ label, testID, onPress })
  }
  if (notice.action === 'settings') {
    push(translate('openSettingsEntry'), `chat-notice-settings-${message.id}`, handlers?.openSettings)
  }
  if (notice.action === 'apiKey') {
    push(translate('changeApiKey'), `chat-notice-api-key-${message.id}`, handlers?.openSettings)
  }
  if (notice.action === 'topUp') {
    push(
      translate(handlers?.openServices === undefined ? 'topUp' : 'quotaTopUpEntry'),
      `chat-notice-top-up-${message.id}`,
      handlers?.openServices
    )
  }
  if (notice.quotaAction === true) {
    push(translate('openQuotaPanel'), `chat-notice-quota-${message.id}`, handlers?.openServices)
  }
  if (notice.diagnostics !== undefined) {
    const diagnostics = notice.diagnostics
    push(translate('errorScreenCopyDiagnostics'), `chat-notice-diagnostics-${message.id}`, () =>
      handlers?.copyDiagnostics?.(diagnostics)
    )
  }
  return actions
}

const waitStageOf = (view: ReplyView): WaitStage =>
  view.steps.some((step) => step.type === 'thinking') ? 'thinking' : 'awaitingFirstToken'

export const buildReplyExtras = (
  input: ChatReplyExtrasInput
): ChatReplyExtras | null => {
  const { message, streaming, nowMs, thinkingDisplay, opened } = input
  const view = buildReplyView(message, streaming)
  const hasResponse = view.answer !== null
  const titleActive = streaming && !hasResponse
  const thinking = hasThinkingContent(message.thinking, view.steps)
  const layout = resolveThinkingLayout({
    mode: thinkingDisplay,
    hasThinking: thinking,
    streaming,
    hasResponse,
    open: opened,
  })
  const steps = selectVisibleSteps(view.steps, layout)

  const showTitle = layout.showTitle && !(streaming && view.steps.length === 0)

  const waitHint = composeWaitNotice({
    stage: waitStageOf(view),
    startedAt: message.createdAt,
    now: nowMs,
  })
  const tierKey = waitTierLine(waitHint?.stage ?? null, waitHint?.tier ?? null)
  const wait =
    waitHint === null
      ? null
      : {
          phaseLabel: translate(waitHint.key, waitHint.params),
          startedAtMs: waitHint.startedAt,
          formatElapsed: (seconds: number): string => translate('waitElapsed', { seconds }),
          ...(tierKey === null ? {} : { tierLabel: translate(tierKey) }),
        }
  if (steps.length === 0 && !showTitle && wait === null) {
    return null
  }
  const title: ReplyAreaTitle | null = showTitle
    ? {
        text: getAreaTitle(
          view,
          streaming,
          nowMs,
          hasResponse,
          titleActive ? message.createdAt : undefined
        ),
        ...(titleActive ? { shimmer: true } : {}),
        ...(!streaming && !hasResponse ? { stopped: true } : {}),
      }
    : null

  const mappedSteps = steps
    .map((step, index) => toReplyStep(step, message, streaming, input, index === steps.length - 1))
    .filter((step): step is ReplyAreaStep => step !== null)

  const described = streaming ? null : describeReply(message)
  const notice =
    described === null || described.presentation === 'response'
      ? null
      : {
          tone: (message.status === 'error' ? 'error' : 'soft') as ReplyNoticeTone,
          text: described.text,
          actions: noticeActionsOf(described, message, input.noticeHandlers),
          upstreamLabel: translate('upstreamDetailToggle'),
          ...(described.upstream === undefined ? {} : { upstream: described.upstream }),
        }

  const sources =
    streaming || view.searchResults.length === 0
      ? null
      : {
          label: translate(
            view.searchResults.length === 1 ? 'messageSearchSummary' : 'messageSearchSummaries',
            view.searchResults.length === 1 ? undefined : { count: view.searchResults.length }
          ),
          thumbs: thumbsOf(view.searchResults, input.renderThumbs),
        }

  return {
    title,
    steps: mappedSteps,
    wait,
    notice,
    sources,
    expanded: layout.showSteps || layout.dropThinkingSteps,
  }
}
