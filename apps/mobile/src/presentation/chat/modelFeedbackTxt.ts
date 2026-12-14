import { humanizeChatError, type ChatErrorTier } from './chatErrorText.js'
import type { ChatMessage } from './chatScreenModel.js'
import type { RoundDiagnosticChannel, RoundDiagnosticMeta } from './roundDiagnosticMeta.js'

export type AssistantChatMessage = Extract<ChatMessage, { role: 'assistant' }>

export interface ChatErrorFeedbackContextInput {
  readonly messageId?: string | null
  readonly requestId: string | null
  readonly errorTier: ChatErrorTier | null
  readonly errorCode?: string | null
  readonly upstreamSummary?: string | null
}

export interface SanitizedDiagnosticEventInput {
  readonly source: string
  readonly kind: string
  readonly level?: string
  readonly message: string
  readonly utcMinute: string
  readonly requestId?: string
  readonly code?: string
}

export interface ModelFeedbackDiagnosticInput {
  readonly exportedAt: string
  readonly fileStamp: string
  readonly appVersion: string
  readonly appVersionCode: number | string
  readonly platform: 'android' | 'ios' | 'web'
  readonly connectivity: string
  readonly channel?: RoundDiagnosticChannel | null
  readonly managedBilling?: boolean | null
  readonly fallbackModel?: string | null
  readonly message?: AssistantChatMessage | null
  readonly roundMeta?: RoundDiagnosticMeta | null
  readonly errorContext?: ChatErrorFeedbackContextInput | null
  readonly recentEvents?: readonly SanitizedDiagnosticEventInput[]
  readonly redactText?: (value: string) => string
}

export interface ModelFeedbackStructuredDiagnostics {
  readonly scope: 'reply' | 'error-banner'
  readonly fileName: string
  readonly channel?: string
  readonly managedBilling?: boolean
  readonly messageId?: string
  readonly createdAt?: number
  readonly clientRequestId?: string
  readonly requestId?: string
  readonly billingRoundId?: string
  readonly model?: string
  readonly thinking?: string
  readonly search?: string
  readonly status?: string
  readonly stopReason?: string
  readonly errorTier?: string
  readonly ttftMs?: number
  readonly durationMs?: number
  readonly thinkingMs?: number
  readonly thinkingChars?: number
  readonly answerChars?: number
  readonly searchHits?: number
  readonly usageSummary?: string
  readonly errorSummary?: string
  readonly diagnosticReportTxt: string
}

export interface ModelFeedbackDiagnosticPack {
  readonly fileName: string
  readonly content: string
  readonly structured: ModelFeedbackStructuredDiagnostics
}

const MAX_RECENT_EVENTS = 20
const MAX_LINE_VALUE_CHARS = 240

const SCRUB_PATTERNS: readonly (readonly [RegExp, string])[] = [
  [/(?:https?|wss?):\/\/[^\s"'<>)\]}]+/gi, '[REDACTED_URL]'],
  [/(\b|[^A-Za-z0-9_-])sk-[A-Za-z0-9_-]{8,}/g, '$1[REDACTED]'],
  [/\bBearer\s+\S+/gi, 'Bearer [REDACTED]'],
  [/\beyJ[A-Za-z0-9_-]{6,}(?:\.[A-Za-z0-9_-]{4,})+/g, '[REDACTED]'],
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[REDACTED_EMAIL]'],
  [/\b(?:password|passwd|pwd|secret|token|api[_-]?key|authorization|card(?:_?no)?)\s*[:=]\s*\S+/gi, '[REDACTED]'],
]

export const scrubDiagnosticText = (
  value: string,
  redactText?: (input: string) => string,
): string => {
  const collapsed = value.replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim()
  if (collapsed === '') return ''
  let next = redactText ? redactText(collapsed) : collapsed
  for (const [pattern, replacement] of SCRUB_PATTERNS) {
    next = next.replace(pattern, replacement)
  }
  return next.length > MAX_LINE_VALUE_CHARS
    ? `${next.slice(0, MAX_LINE_VALUE_CHARS)}…`
    : next
}

const sanitizeFileStamp = (raw: string): string => {
  const cleaned = raw.trim().replace(/[^0-9A-Za-z_-]+/g, '-')
  const stripped = cleaned.replace(/^-+|-+$/g, '')
  return stripped === '' ? 'export' : stripped
}

interface MessageStats {
  readonly thinkingMs: number
  readonly thinkingChars: number
  readonly answerChars: number
  readonly searchHits: number
}

const extractMessageStats = (message: AssistantChatMessage): MessageStats => {
  let thinkingMs = 0
  let thinkingChars = 0
  let answerChars = 0
  let searchHits = 0
  for (const block of message.blocks) {
    if (block.type === 'thinking') {
      thinkingChars += block.thinking.length
      if (
        typeof block.startedAt === 'number' &&
        typeof block.endedAt === 'number' &&
        block.endedAt >= block.startedAt
      ) {
        thinkingMs += block.endedAt - block.startedAt
      } else if (
        typeof block.elapsedSeconds === 'number' &&
        Number.isFinite(block.elapsedSeconds) &&
        block.elapsedSeconds >= 0
      ) {
        thinkingMs += Math.round(block.elapsedSeconds * 1000)
      }
      continue
    }
    if (block.type === 'text') {
      answerChars += block.text.length
      continue
    }
    if (block.type === 'web_search_tool_result' && Array.isArray(block.content)) {
      for (const entry of block.content) {
        if (entry.type === 'web_search_result') searchHits += 1
      }
    }
  }
  return { thinkingMs, thinkingChars, answerChars, searchHits }
}

const resolveErrorSummary = (
  message: AssistantChatMessage | null | undefined,
  errorContext: ChatErrorFeedbackContextInput | null | undefined,
  redactText?: (input: string) => string,
): { readonly tier: string; readonly summary: string } => {
  const error = message?.error
  if (error !== undefined) {
    const humanized = humanizeChatError({
      code: error.kind === 'upload' ? 'chat-upload-error' : 'chat-round-error',
      kind: error.kind,
      message: error.message,
      ...(error.code === undefined ? {} : { apiCode: error.code }),
      ...(error.status === undefined ? {} : { status: error.status }),
      ...(error.upstreamCode === undefined ? {} : { upstreamCode: error.upstreamCode }),
      ...(error.detail === undefined ? {} : { detail: error.detail }),
    })
    const parts = [
      error.status === undefined ? undefined : `status=${error.status}`,
      error.upstreamCode ? `upstream=${error.upstreamCode}` : undefined,
      error.code ? `code=${error.code}` : undefined,
      error.message,
      error.detail,
    ].filter((item): item is string => typeof item === 'string' && item.trim() !== '')
    const scrubbed = scrubDiagnosticText(parts.join(' | '), redactText)
    return {
      tier: humanized.tier,
      summary: scrubbed === '' ? 'unavailable' : scrubbed,
    }
  }
  if (errorContext !== undefined && errorContext !== null) {
    const parts = [
      errorContext.errorCode ? `code=${errorContext.errorCode}` : undefined,
      errorContext.upstreamSummary ?? undefined,
    ].filter((item): item is string => typeof item === 'string' && item.trim() !== '')
    const scrubbed = scrubDiagnosticText(parts.join(' | '), redactText)
    if (errorContext.errorTier || scrubbed !== '') {
      return {
        tier: errorContext.errorTier ?? 'unavailable',
        summary: scrubbed === '' ? 'none' : scrubbed,
      }
    }
  }
  if (message !== undefined && message !== null && message.status === 'done') {
    return { tier: 'none', summary: 'none' }
  }
  return { tier: 'unavailable', summary: 'unavailable' }
}

/**
 * 纯函数拼装零聊天正文、双重脱敏的 `.txt` 模型反馈诊断包。
 * 不调用时钟、随机数或平台 API，确保 UI-VM-PURE 静态纯度与测试可复现。
 */
export const buildModelFeedbackDiagnosticPack = (
  input: ModelFeedbackDiagnosticInput,
): ModelFeedbackDiagnosticPack => {
  const { message, roundMeta, errorContext, redactText } = input
  const resolvedChannel = roundMeta?.channel ?? input.channel ?? 'unavailable'
  const resolvedManagedBilling =
    roundMeta?.managedBilling ?? input.managedBilling ?? null
  const isErrorBannerOnly =
    (message === undefined || message === null) &&
    roundMeta == null &&
    (errorContext?.messageId == null || errorContext.messageId.trim() === '')

  const stats = message ? extractMessageStats(message) : null
  const errorInfo = resolveErrorSummary(message, errorContext, redactText)

  const messageId =
    message?.id ?? roundMeta?.messageId ?? errorContext?.messageId?.trim() ?? ''
  const modelValue =
    message?.model ?? roundMeta?.model ?? input.fallbackModel ?? ''
  const thinkingValue =
    message === undefined || message === null
      ? 'unavailable'
      : message.reasoning ??
        (message.thinking === undefined ? 'unavailable' : message.thinking ? 'on' : 'off')
  const searchValue =
    message === undefined || message === null || message.search === undefined
      ? 'unavailable'
      : message.search
        ? 'on'
        : 'off'
  const statusValue =
    message?.status ?? (isErrorBannerOnly ? 'error' : 'unavailable')
  const billingRoundValue =
    roundMeta?.billingRoundId === undefined || roundMeta.billingRoundId.trim() === ''
      ? 'unavailable'
      : roundMeta.attempt === undefined
        ? roundMeta.billingRoundId
        : `${roundMeta.billingRoundId}:${roundMeta.attempt}`
  const requestIdValue =
    roundMeta?.requestId ?? errorContext?.requestId ?? 'unavailable'
  const usage = message?.usage
  const tokensLine =
    usage === undefined
      ? 'in=unavailable out=unavailable cache_read=unavailable cache_write=unavailable'
      : `in=${usage.input_tokens} out=${usage.output_tokens} cache_read=${usage.cache_read_input_tokens} cache_write=${usage.cache_creation_input_tokens}`

  const envLines = [
    '[环境摘要]',
    `exported_at: ${scrubDiagnosticText(input.exportedAt, redactText) || 'unavailable'}`,
    `app_version: ${scrubDiagnosticText(input.appVersion, redactText) || 'unavailable'} (${String(input.appVersionCode)})`,
    `platform: ${input.platform}`,
    `connectivity: ${scrubDiagnosticText(input.connectivity, redactText) || 'unknown'}`,
    `channel: ${resolvedChannel}`,
    `managed_billing: ${resolvedManagedBilling === null ? 'unavailable' : resolvedManagedBilling ? 'yes' : 'no'}`,
  ]

  const targetHeader = isErrorBannerOnly ? '[当前报错指纹]' : '[目标回复指纹]'
  const targetLines = [
    targetHeader,
    `message_id: ${messageId === '' ? 'unavailable' : scrubDiagnosticText(messageId, redactText)}`,
    `created_at: ${typeof message?.createdAt === 'number' && Number.isFinite(message.createdAt) ? String(message.createdAt) : 'unavailable'}`,
    `client_request_id: ${roundMeta?.clientRequestId ? scrubDiagnosticText(roundMeta.clientRequestId, redactText) : 'unavailable'}`,
    `request_id: ${requestIdValue ? scrubDiagnosticText(requestIdValue, redactText) : 'unavailable'}`,
    `billing_round_id: ${scrubDiagnosticText(billingRoundValue, redactText)}`,
    `model: ${modelValue.trim() === '' ? 'unavailable' : scrubDiagnosticText(modelValue, redactText)}`,
    `thinking: ${thinkingValue}`,
    `search: ${searchValue}`,
    `status: ${statusValue}`,
    `stop_reason: ${message?.stopReason ?? 'unavailable'}`,
    `error_tier: ${errorInfo.tier}`,
    `ttft_ms: ${typeof roundMeta?.ttftMs === 'number' ? String(roundMeta.ttftMs) : 'unavailable'}`,
    `duration_ms: ${typeof roundMeta?.durationMs === 'number' ? String(roundMeta.durationMs) : 'unavailable'}`,
    `thinking_ms: ${stats === null ? 'unavailable' : String(stats.thinkingMs)}`,
    `thinking_chars: ${stats === null ? 'unavailable' : String(stats.thinkingChars)}`,
    `answer_chars: ${stats === null ? 'unavailable' : String(stats.answerChars)}`,
    `search_hits: ${stats === null ? 'unavailable' : String(stats.searchHits)}`,
    `tokens: ${tokensLine}`,
    `error_summary: ${errorInfo.summary}`,
  ]

  const recentSlice = (input.recentEvents ?? []).slice(-MAX_RECENT_EVENTS)
  const eventLines =
    recentSlice.length === 0
      ? ['[最近运行事件 (最新 20 条)]', '(none)']
      : [
          '[最近运行事件 (最新 20 条)]',
          ...recentSlice.map((event) => {
            const parts = [
              scrubDiagnosticText(event.utcMinute, redactText) || 'unknown-time',
              `[${scrubDiagnosticText(event.source, redactText)}/${scrubDiagnosticText(event.level ?? 'info', redactText)}/${scrubDiagnosticText(event.kind, redactText)}]`,
              ...(event.code ? [`code=${scrubDiagnosticText(event.code, redactText)}`] : []),
              ...(event.requestId ? [`req=${scrubDiagnosticText(event.requestId, redactText)}`] : []),
              scrubDiagnosticText(event.message, redactText),
            ].filter((part) => part !== '')
            return parts.join(' ')
          }),
        ]

  const fileName = `jingluo-diag-${sanitizeFileStamp(input.fileStamp)}.txt`
  const content = [...envLines, '', ...targetLines, '', ...eventLines, ''].join('\n')
  const pickDefinedText = (value: string | undefined): string | undefined => {
    if (value === undefined) {
      return undefined
    }
    const trimmed = value.trim()
    if (trimmed === '' || trimmed === 'unavailable' || trimmed === 'none') {
      return undefined
    }
    return trimmed
  }
  const safeMessageId = pickDefinedText(messageId === '' ? undefined : scrubDiagnosticText(messageId, redactText))
  const safeClientRequestId = pickDefinedText(
    roundMeta?.clientRequestId ? scrubDiagnosticText(roundMeta.clientRequestId, redactText) : undefined,
  )
  const safeRequestId = pickDefinedText(
    requestIdValue ? scrubDiagnosticText(requestIdValue, redactText) : undefined,
  )
  const safeBillingRoundId = pickDefinedText(scrubDiagnosticText(billingRoundValue, redactText))
  const safeModel = pickDefinedText(modelValue.trim() === '' ? undefined : scrubDiagnosticText(modelValue, redactText))
  const safeChannel = pickDefinedText(resolvedChannel)
  const safeThinking = pickDefinedText(thinkingValue)
  const safeSearch = pickDefinedText(searchValue)
  const safeStatus = pickDefinedText(statusValue)
  const safeStopReason = pickDefinedText(message?.stopReason ?? undefined)
  const safeErrorTier = pickDefinedText(errorInfo.tier)
  const safeErrorSummary = pickDefinedText(errorInfo.summary)
  const safeUsageSummary = usage === undefined ? undefined : tokensLine

  return {
    fileName,
    content,
    structured: {
      scope: isErrorBannerOnly ? 'error-banner' : 'reply',
      fileName,
      ...(safeChannel === undefined ? {} : { channel: safeChannel }),
      ...(typeof resolvedManagedBilling === 'boolean' ? { managedBilling: resolvedManagedBilling } : {}),
      ...(safeMessageId === undefined ? {} : { messageId: safeMessageId }),
      ...(typeof message?.createdAt === 'number' && Number.isFinite(message.createdAt)
        ? { createdAt: message.createdAt }
        : {}),
      ...(safeClientRequestId === undefined ? {} : { clientRequestId: safeClientRequestId }),
      ...(safeRequestId === undefined ? {} : { requestId: safeRequestId }),
      ...(safeBillingRoundId === undefined ? {} : { billingRoundId: safeBillingRoundId }),
      ...(safeModel === undefined ? {} : { model: safeModel }),
      ...(safeThinking === undefined ? {} : { thinking: safeThinking }),
      ...(safeSearch === undefined ? {} : { search: safeSearch }),
      ...(safeStatus === undefined ? {} : { status: safeStatus }),
      ...(safeStopReason === undefined ? {} : { stopReason: safeStopReason }),
      ...(safeErrorTier === undefined ? {} : { errorTier: safeErrorTier }),
      ...(typeof roundMeta?.ttftMs === 'number' ? { ttftMs: roundMeta.ttftMs } : {}),
      ...(typeof roundMeta?.durationMs === 'number' ? { durationMs: roundMeta.durationMs } : {}),
      ...(stats === null ? {} : { thinkingMs: stats.thinkingMs }),
      ...(stats === null ? {} : { thinkingChars: stats.thinkingChars }),
      ...(stats === null ? {} : { answerChars: stats.answerChars }),
      ...(stats === null ? {} : { searchHits: stats.searchHits }),
      ...(safeUsageSummary === undefined ? {} : { usageSummary: safeUsageSummary }),
      ...(safeErrorSummary === undefined ? {} : { errorSummary: safeErrorSummary }),
      diagnosticReportTxt: content,
    },
  }
}
