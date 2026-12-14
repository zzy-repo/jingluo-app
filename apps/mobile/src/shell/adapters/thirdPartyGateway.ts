/**
 * 第三方渠道多协议流式网关适配器：
 *
 *   1. `createThirdPartyAnthropicGateway`：通用 Anthropic Messages API（`POST {baseUrl}/v1/messages`）
 *      - 支持多轮上下文、Base64 图片块与 `thinking: { type: 'enabled', budget_tokens: 4096 }`；
 *      - 对不支持 `thinking` 字段的模型在收到 HTTP 400 时自动剥离思考参数无感重试一次；
 *      - 在 Web 平台跨域访问未放行 `anthropic-version` CORS 头的第三方反代时，自动剥离该头重试一次。
 *   2. `createOpenAIChatCompletionsGateway` + `createThirdPartyOpenAIGateway`：
 *      - 非托管第三方 OpenAI 兼容渠道优先尝试 `/v1/responses`（或命中已验证缓存直连 `/v1/chat/completions`）；
 *      - 当上游未实现 `/v1/responses`（返回 404/405/501、反代回落 HTML 网页、或路由不支持 400/422 且尚未吐出增量）时，
 *        同一轮自动无损回退至 `POST {baseUrl}/v1/chat/completions`，复用 `translateOpenAIStream` 流式解析
 *        `reasoning_content` 思考块、正文与 `usage`，并在成功后记住该基址后续直走 `chat/completions`。
 */
import { ANTHROPIC_VERSION } from './responsesRoundRequest.js'
import {
  formatHtmlPreviewDetail,
  isHtmlContentType,
  isHtmlLikeStatus,
  mapGatewayUpstreamCode,
  OpenAIStreamError,
  readGatewayUpstreamErrorLabels,
  readMessageEvent,
  readServerSentEvents,
  StreamIdleTimeoutError,
  translateOpenAIStream,
  UPSTREAM_HTML_CODE,
  type AttemptEvidence,
  type FetchLike,
  type ResponsesGateway,
  type ResponsesInputItem,
  type ResponsesRequest,
  type RoundResult,
} from './testGatewayProtocol.js'

const THIRD_PARTY_IDLE_TIMEOUT_MS = 60_000
const ANTHROPIC_THINKING_BUDGET = 4_096
const ANTHROPIC_MAX_TOKENS_DEFAULT = 8_192
const ANTHROPIC_MAX_TOKENS_WITH_THINKING = 16_000

const utf8ByteLength = (text: string): number => new TextEncoder().encode(text).byteLength

export const anthropicMessagesUrlOf = (baseUrl: string): string => {
  const base = baseUrl.trim().replace(/\/+$/, '')
  return /\/v\d+$/i.test(base) ? `${base}/messages` : `${base}/v1/messages`
}

export const chatCompletionsUrlOf = (baseUrl: string): string => {
  const base = baseUrl.trim().replace(/\/+$/, '')
  return /\/v\d+$/i.test(base) ? `${base}/chat/completions` : `${base}/v1/chat/completions`
}

const isOfficialAnthropicHost = (baseUrl: string): boolean => {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase()
    return host === 'api.anthropic.com' || host.endsWith('.anthropic.com')
  } catch {
    return false
  }
}

const parseDataUrl = (url: string): { readonly mediaType: string; readonly data: string } | null => {
  const match = /^data:([^;,]+);base64,(.+)$/isu.exec(url.trim())
  if (match === null) return null
  return { mediaType: match[1].trim(), data: match[2].trim() }
}

type AnthropicUserBlock =
  | { readonly type: 'text'; readonly text: string }
  | {
      readonly type: 'image'
      readonly source: {
        readonly type: 'base64'
        readonly media_type: string
        readonly data: string
      }
    }

type AnthropicOutboundMessage =
  | { readonly role: 'user'; readonly content: string | readonly AnthropicUserBlock[] }
  | { readonly role: 'assistant'; readonly content: readonly { readonly type: 'text'; readonly text: string }[] }

const toAnthropicMessages = (items: readonly ResponsesInputItem[]): AnthropicOutboundMessage[] => {
  const out: AnthropicOutboundMessage[] = []
  for (const item of items) {
    const rec = item as Readonly<Record<string, unknown>>
    const role = rec.role
    if (role !== 'user' && role !== 'assistant') continue
    const rawContent = rec.content
    if (typeof rawContent === 'string') {
      if (role === 'user') {
        out.push({ role: 'user', content: rawContent })
      } else {
        out.push({ role: 'assistant', content: [{ type: 'text', text: rawContent }] })
      }
      continue
    }
    if (!Array.isArray(rawContent)) continue
    if (role === 'assistant') {
      const text = rawContent
        .map((part) => {
          const p = part as Readonly<Record<string, unknown>>
          return typeof p?.text === 'string' ? p.text : ''
        })
        .join('')
      out.push({ role: 'assistant', content: [{ type: 'text', text }] })
      continue
    }
    const blocks: AnthropicUserBlock[] = []
    for (const part of rawContent) {
      const p = part as Readonly<Record<string, unknown>>
      if ((p?.type === 'input_text' || p?.type === 'text') && typeof p.text === 'string') {
        blocks.push({ type: 'text', text: p.text })
      } else if (p?.type === 'input_image' && typeof p.image_url === 'string') {
        const parsed = parseDataUrl(p.image_url)
        if (parsed !== null) {
          blocks.push({
            type: 'image',
            source: {
              type: 'base64',
              media_type: parsed.mediaType,
              data: parsed.data,
            },
          })
        }
      }
    }
    if (blocks.length === 1 && blocks[0]?.type === 'text') {
      out.push({ role: 'user', content: blocks[0].text })
    } else if (blocks.length > 0) {
      out.push({ role: 'user', content: blocks })
    }
  }
  return out
}

type OpenAIChatPart =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image_url'; readonly image_url: { readonly url: string } }

type OpenAIOutboundMessage = {
  readonly role: 'system' | 'user' | 'assistant'
  readonly content: string | readonly OpenAIChatPart[]
}

const toOpenAIChatMessages = (
  instructions: string | undefined,
  items: readonly ResponsesInputItem[],
): OpenAIOutboundMessage[] => {
  const out: OpenAIOutboundMessage[] = []
  if (typeof instructions === 'string' && instructions.trim() !== '') {
    out.push({ role: 'system', content: instructions })
  }
  for (const item of items) {
    const rec = item as Readonly<Record<string, unknown>>
    const role = rec.role
    if (role !== 'user' && role !== 'assistant') continue
    const rawContent = rec.content
    if (typeof rawContent === 'string') {
      out.push({ role, content: rawContent })
      continue
    }
    if (!Array.isArray(rawContent)) continue
    if (role === 'assistant') {
      const text = rawContent
        .map((part) => {
          const p = part as Readonly<Record<string, unknown>>
          return typeof p?.text === 'string' ? p.text : ''
        })
        .join('')
      out.push({ role: 'assistant', content: text })
      continue
    }
    const parts: OpenAIChatPart[] = []
    let hasImage = false
    for (const part of rawContent) {
      const p = part as Readonly<Record<string, unknown>>
      if ((p?.type === 'input_text' || p?.type === 'text') && typeof p.text === 'string') {
        parts.push({ type: 'text', text: p.text })
      } else if (p?.type === 'input_image' && typeof p.image_url === 'string') {
        hasImage = true
        parts.push({ type: 'image_url', image_url: { url: p.image_url } })
      }
    }
    if (!hasImage) {
      const joined = parts.map((p) => (p.type === 'text' ? p.text : '')).join('\n\n')
      if (joined !== '') out.push({ role: 'user', content: joined })
    } else if (parts.length > 0) {
      out.push({ role: 'user', content: parts })
    }
  }
  return out
}

const mapUpstreamCode = (status: number | undefined, rawCode: string | undefined, message: string | undefined) =>
  mapGatewayUpstreamCode(status, rawCode, message, { include404ModelNotFound: true })

const readUpstreamErrorLabels = (status: number | undefined, raw: string) =>
  readGatewayUpstreamErrorLabels(status, raw, { include404ModelNotFound: true })

const safeRequestIdOf = (headers: Awaited<ReturnType<FetchLike>>['headers']): string | undefined => {
  try {
    const raw = (headers?.get('x-request-id') ?? headers?.get('request-id'))?.trim()
    return raw && /^[a-z0-9._:-]{1,128}$/iu.test(raw) ? raw : undefined
  } catch {
    return undefined
  }
}

export type ThirdPartyAnthropicGatewayDeps = {
  readonly baseUrl: string
  readonly fetchImpl: FetchLike
  readonly thinking: boolean
  readonly platform?: string
  readonly now?: () => number
}

export const createThirdPartyAnthropicGateway = (
  deps: ThirdPartyAnthropicGatewayDeps,
): Pick<ResponsesGateway, 'sendStatelessRound'> => ({
  async sendStatelessRound(request: ResponsesRequest, options): Promise<RoundResult> {
    const now = deps.now ?? Date.now
    const startedAt = now()
    const signal = options?.signal ?? new AbortController().signal
    const url = anthropicMessagesUrlOf(deps.baseUrl)
    const messages = toAnthropicMessages(request.input)

    const buildBodyText = (withThinking: boolean): string =>
      JSON.stringify({
        model: request.model,
        stream: true,
        max_tokens: withThinking ? ANTHROPIC_MAX_TOKENS_WITH_THINKING : ANTHROPIC_MAX_TOKENS_DEFAULT,
        ...(request.instructions ? { system: request.instructions } : {}),
        messages,
        ...(withThinking
          ? { thinking: { type: 'enabled' as const, budget_tokens: ANTHROPIC_THINKING_BUDGET } }
          : {}),
      })

    let bodyText = buildBodyText(deps.thinking)
    let requestBytes = utf8ByteLength(bodyText)
    let text = ''
    let emitted = false
    let completed = false
    let responseId: string | undefined
    let status = 0
    let requestId: string | undefined

    const makeEvidence = (extra: Partial<AttemptEvidence>): AttemptEvidence => ({
      mode: 'full',
      reason: 'disabled',
      requestBytes,
      inputItems: request.input.length,
      hasPreviousResponseId: false,
      status,
      ...(requestId === undefined ? {} : { requestId }),
      ...(responseId === undefined ? {} : { responseId }),
      text,
      emitted,
      completed,
      streamed: true,
      invalidated: false,
      aborted: Boolean(signal.aborted),
      durationMs: Math.max(0, now() - startedAt),
      ...extra,
    })

    if (signal.aborted) {
      return {
        status: 'stopped',
        mode: 'full',
        reason: 'disabled',
        text: '',
        attempts: [makeEvidence({ aborted: true })],
        committed: false,
      }
    }

    const doPost = async (payload: string, includeVersionHeader: boolean) =>
      deps.fetchImpl(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'text/event-stream',
          ...(includeVersionHeader ? { 'anthropic-version': ANTHROPIC_VERSION } : {}),
        },
        body: payload,
        signal,
      })

    options?.onTiming?.({ phase: 'outbound', at: startedAt })
    let includeVersion = true
    let response: Awaited<ReturnType<FetchLike>>
    try {
      response = await doPost(bodyText, includeVersion)
    } catch (firstError) {
      if (signal.aborted) {
        return {
          status: 'stopped',
          mode: 'full',
          reason: 'disabled',
          text,
          attempts: [makeEvidence({ aborted: true })],
          committed: false,
        }
      }
      // Web 浏览器跨域打部分未将 anthropic-version 列入 CORS Allow-Headers 的第三方中转会触发网络预检异常，自动剥头补试一次
      if (deps.platform === 'web' && !isOfficialAnthropicHost(deps.baseUrl)) {
        try {
          includeVersion = false
          response = await doPost(bodyText, false)
        } catch (retryError) {
          const msg = retryError instanceof Error ? retryError.message : String(retryError)
          const isTimeout = /timeout|timed out/i.test(msg)
          return {
            status: 'error',
            mode: 'full',
            reason: 'disabled',
            text,
            attempts: [makeEvidence({ error: { code: isTimeout ? 'timeout_headers' : 'network', message: msg } })],
            committed: false,
          }
        }
      } else {
        const msg = firstError instanceof Error ? firstError.message : String(firstError)
        const isTimeout = /timeout|timed out/i.test(msg)
        return {
          status: 'error',
          mode: 'full',
          reason: 'disabled',
          text,
          attempts: [makeEvidence({ error: { code: isTimeout ? 'timeout_headers' : 'network', message: msg } })],
          committed: false,
        }
      }
    }

    // 若开启思考的模型或中转不支持 thinking / budget_tokens 参数而返回 HTTP 400，自动剥离 thinking 参数重发一次
    if (response.status === 400 && deps.thinking && !signal.aborted) {
      const firstRaw = await response.text().catch(() => '')
      if (/thinking|budget_tokens/i.test(firstRaw)) {
        bodyText = buildBodyText(false)
        requestBytes = utf8ByteLength(bodyText)
        try {
          response = await doPost(bodyText, includeVersion)
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error)
          return {
            status: 'error',
            mode: 'full',
            reason: 'disabled',
            text,
            attempts: [makeEvidence({ error: { code: 'network', message: msg } })],
            committed: false,
          }
        }
      } else {
        status = 400
        requestId = safeRequestIdOf(response.headers)
        const labels = readUpstreamErrorLabels(400, firstRaw)
        return {
          status: 'error',
          mode: 'full',
          reason: 'disabled',
          text: '',
          attempts: [
            makeEvidence({
              error: {
                code: 'http_400',
                message: labels.message ?? 'HTTP 400',
                ...(labels.upstreamCode === undefined ? {} : { upstreamCode: labels.upstreamCode }),
              },
            }),
          ],
          committed: false,
        }
      }
    }

    status = response.status
    requestId = safeRequestIdOf(response.headers)
    options?.onTiming?.({
      phase: 'headers',
      at: now(),
      ...(requestId === undefined ? {} : { requestId }),
    })

    if (!response.ok) {
      const raw = await response.text().catch(() => '')
      const labels = readUpstreamErrorLabels(status, raw)
      return {
        status: 'error',
        mode: 'full',
        reason: 'disabled',
        text: '',
        attempts: [
          makeEvidence({
            error: {
              code: `http_${status}`,
              message: labels.message ?? `HTTP ${status}`,
              ...(labels.upstreamCode === undefined ? {} : { upstreamCode: labels.upstreamCode }),
            },
          }),
        ],
        committed: false,
      }
    }

    const contentType = response.headers?.get('content-type') ?? ''
    if (isHtmlLikeStatus(status) && isHtmlContentType(contentType)) {
      const rawHtml = await response.text().catch(() => '')
      return {
        status: 'error',
        mode: 'full',
        reason: 'disabled',
        text: '',
        attempts: [
          makeEvidence({
            error: {
              code: UPSTREAM_HTML_CODE,
              message: '服务返回了网页内容',
              detail: formatHtmlPreviewDetail(contentType, rawHtml),
            },
          }),
        ],
        committed: false,
      }
    }
    if (response.body === null || !contentType.toLowerCase().includes('text/event-stream')) {
      return {
        status: 'error',
        mode: 'full',
        reason: 'disabled',
        text: '',
        attempts: [
          makeEvidence({
            error: {
              code: 'invalid_content_type',
              message: `Expected text/event-stream, received ${contentType || 'empty'}`,
            },
          }),
        ],
        committed: false,
      }
    }

    let sawFirstProgress = false
    try {
      for await (const frame of readServerSentEvents(response.body, signal, THIRD_PARTY_IDLE_TIMEOUT_MS)) {
        const trimmed = frame.data.trim()
        if (trimmed === '' || trimmed === '[DONE]') continue
        let parsed: unknown
        try {
          parsed = JSON.parse(trimmed)
        } catch {
          continue
        }
        if (frame.event === 'error' || (typeof parsed === 'object' && parsed !== null && (parsed as { type?: unknown }).type === 'error')) {
          const labels = readUpstreamErrorLabels(undefined, trimmed)
          return {
            status: 'error',
            mode: 'full',
            reason: 'disabled',
            text,
            attempts: [
              makeEvidence({
                error: {
                  code: 'stream_failed',
                  message: labels.message ?? 'Upstream stream error',
                  ...(labels.upstreamCode === undefined ? {} : { upstreamCode: labels.upstreamCode }),
                },
              }),
            ],
            committed: false,
          }
        }
        const event = readMessageEvent(parsed)
        if (event === null) continue
        if (!sawFirstProgress) {
          sawFirstProgress = true
          options?.onTiming?.({
            phase: 'first-progress',
            at: now(),
            ...(requestId === undefined ? {} : { requestId }),
          })
        }
        if (event.type === 'message_start') {
          if (event.message.id.trim() !== '') responseId = event.message.id
        } else if (event.type === 'content_block_delta') {
          emitted = true
          if (event.delta.type === 'text_delta') {
            text += event.delta.text
          }
        } else if (event.type === 'message_stop') {
          completed = true
        }
        options?.onEvent?.(event)
        if (event.type === 'message_stop') break
      }
    } catch (error) {
      if (signal.aborted) {
        return {
          status: 'stopped',
          mode: 'full',
          reason: 'disabled',
          text,
          attempts: [makeEvidence({ aborted: true })],
          committed: false,
        }
      }
      const isIdle = error instanceof StreamIdleTimeoutError
      const msg = error instanceof Error ? error.message : String(error)
      return {
        status: 'error',
        mode: 'full',
        reason: 'disabled',
        text,
        attempts: [
          makeEvidence({
            error: { code: isIdle ? 'timeout_idle' : 'network', message: msg },
          }),
        ],
        committed: false,
      }
    }

    if (signal.aborted) {
      return {
        status: 'stopped',
        mode: 'full',
        reason: 'disabled',
        text,
        attempts: [makeEvidence({ aborted: true })],
        committed: false,
      }
    }

    if (!completed && !emitted) {
      return {
        status: 'error',
        mode: 'full',
        reason: 'disabled',
        text,
        attempts: [
          makeEvidence({
            error: { code: 'empty_stream', message: 'Upstream SSE closed without message events' },
          }),
        ],
        committed: false,
      }
    }

    if (!completed) {
      completed = true
      options?.onEvent?.({ type: 'message_stop' })
    }

    return {
      status: 'done',
      mode: 'full',
      reason: 'disabled',
      text,
      ...(responseId === undefined ? {} : { responseId }),
      attempts: [makeEvidence({})],
      committed: false,
    }
  },
})

export type OpenAIChatCompletionsGatewayDeps = {
  readonly baseUrl: string
  readonly fetchImpl: FetchLike
  readonly now?: () => number
}

export const createOpenAIChatCompletionsGateway = (
  deps: OpenAIChatCompletionsGatewayDeps,
): Pick<ResponsesGateway, 'sendStatelessRound'> => ({
  async sendStatelessRound(request: ResponsesRequest, options): Promise<RoundResult> {
    const now = deps.now ?? Date.now
    const startedAt = now()
    const signal = options?.signal ?? new AbortController().signal
    const url = chatCompletionsUrlOf(deps.baseUrl)
    const messages = toOpenAIChatMessages(request.instructions, request.input)
    const effort = (request.reasoning as { readonly effort?: string } | undefined)?.effort
    const reasoningEffort =
      effort === 'low' || effort === 'medium' || effort === 'high' ? effort : undefined

    const buildBodyText = (includeStreamOptions: boolean): string =>
      JSON.stringify({
        model: request.model,
        messages,
        stream: true,
        ...(includeStreamOptions ? { stream_options: { include_usage: true } } : {}),
        ...(reasoningEffort === undefined ? {} : { reasoning_effort: reasoningEffort }),
      })

    let bodyText = buildBodyText(true)
    let requestBytes = utf8ByteLength(bodyText)
    let text = ''
    let emitted = false
    let completed = false
    let responseId: string | undefined
    let status = 0
    let requestId: string | undefined

    const makeEvidence = (extra: Partial<AttemptEvidence>): AttemptEvidence => ({
      mode: 'full',
      reason: 'disabled',
      requestBytes,
      inputItems: request.input.length,
      hasPreviousResponseId: false,
      status,
      ...(requestId === undefined ? {} : { requestId }),
      ...(responseId === undefined ? {} : { responseId }),
      text,
      emitted,
      completed,
      streamed: true,
      invalidated: false,
      aborted: Boolean(signal.aborted),
      durationMs: Math.max(0, now() - startedAt),
      ...extra,
    })

    if (signal.aborted) {
      return {
        status: 'stopped',
        mode: 'full',
        reason: 'disabled',
        text: '',
        attempts: [makeEvidence({ aborted: true })],
        committed: false,
      }
    }

    const doPost = async (payload: string) =>
      deps.fetchImpl(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'text/event-stream',
        },
        body: payload,
        signal,
      })

    options?.onTiming?.({ phase: 'outbound', at: startedAt })
    let response: Awaited<ReturnType<FetchLike>>
    try {
      response = await doPost(bodyText)
    } catch (error) {
      if (signal.aborted) {
        return {
          status: 'stopped',
          mode: 'full',
          reason: 'disabled',
          text,
          attempts: [makeEvidence({ aborted: true })],
          committed: false,
        }
      }
      const msg = error instanceof Error ? error.message : String(error)
      const isTimeout = /timeout|timed out/i.test(msg)
      return {
        status: 'error',
        mode: 'full',
        reason: 'disabled',
        text,
        attempts: [makeEvidence({ error: { code: isTimeout ? 'timeout_headers' : 'network', message: msg } })],
        committed: false,
      }
    }

    // 部分老旧兼容上游不接受 stream_options 字段并返回 HTTP 400，自动剥离该字段重试一次
    if (response.status === 400 && !signal.aborted) {
      const firstRaw = await response.text().catch(() => '')
      if (/stream_options/i.test(firstRaw)) {
        bodyText = buildBodyText(false)
        requestBytes = utf8ByteLength(bodyText)
        try {
          response = await doPost(bodyText)
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error)
          return {
            status: 'error',
            mode: 'full',
            reason: 'disabled',
            text,
            attempts: [makeEvidence({ error: { code: 'network', message: msg } })],
            committed: false,
          }
        }
      } else {
        status = 400
        requestId = safeRequestIdOf(response.headers)
        const labels = readUpstreamErrorLabels(400, firstRaw)
        return {
          status: 'error',
          mode: 'full',
          reason: 'disabled',
          text: '',
          attempts: [
            makeEvidence({
              error: {
                code: 'http_400',
                message: labels.message ?? 'HTTP 400',
                ...(labels.upstreamCode === undefined ? {} : { upstreamCode: labels.upstreamCode }),
              },
            }),
          ],
          committed: false,
        }
      }
    }

    status = response.status
    requestId = safeRequestIdOf(response.headers)
    options?.onTiming?.({
      phase: 'headers',
      at: now(),
      ...(requestId === undefined ? {} : { requestId }),
    })

    if (!response.ok) {
      const raw = await response.text().catch(() => '')
      const labels = readUpstreamErrorLabels(status, raw)
      return {
        status: 'error',
        mode: 'full',
        reason: 'disabled',
        text: '',
        attempts: [
          makeEvidence({
            error: {
              code: `http_${status}`,
              message: labels.message ?? `HTTP ${status}`,
              ...(labels.upstreamCode === undefined ? {} : { upstreamCode: labels.upstreamCode }),
            },
          }),
        ],
        committed: false,
      }
    }

    const contentType = response.headers?.get('content-type') ?? ''
    if (isHtmlLikeStatus(status) && isHtmlContentType(contentType)) {
      const rawHtml = await response.text().catch(() => '')
      return {
        status: 'error',
        mode: 'full',
        reason: 'disabled',
        text: '',
        attempts: [
          makeEvidence({
            error: {
              code: UPSTREAM_HTML_CODE,
              message: '服务返回了网页内容',
              detail: formatHtmlPreviewDetail(contentType, rawHtml),
            },
          }),
        ],
        committed: false,
      }
    }
    if (response.body === null || !contentType.toLowerCase().includes('text/event-stream')) {
      return {
        status: 'error',
        mode: 'full',
        reason: 'disabled',
        text: '',
        attempts: [
          makeEvidence({
            error: {
              code: 'invalid_content_type',
              message: `Expected text/event-stream, received ${contentType || 'empty'}`,
            },
          }),
        ],
        committed: false,
      }
    }

    let sawFirstProgress = false
    let sawFrames = 0
    const trackedFrames = async function* (body: ReadableStream<Uint8Array>) {
      for await (const frame of readServerSentEvents(body, signal, THIRD_PARTY_IDLE_TIMEOUT_MS)) {
        if (frame.data.trim() !== '') {
          sawFrames += 1
        }
        yield frame
      }
    }

    try {
      for await (const event of translateOpenAIStream(trackedFrames(response.body), {
        model: request.model,
        strictTerminal: false,
      })) {
        if (sawFrames === 0) {
          // translateOpenAIStream 在零有效帧时会合成空收尾事件；此处拦截交由下方 empty_stream 判定
          break
        }
        if (!sawFirstProgress) {
          sawFirstProgress = true
          options?.onTiming?.({
            phase: 'first-progress',
            at: now(),
            ...(requestId === undefined ? {} : { requestId }),
          })
        }
        if (event.type === 'message_start' && event.message.id.trim() !== '') {
          responseId = event.message.id
        } else if (event.type === 'content_block_delta') {
          emitted = true
          if (event.delta.type === 'text_delta') {
            text += event.delta.text
          }
        } else if (event.type === 'message_stop') {
          completed = true
        }
        options?.onEvent?.(event)
      }
    } catch (error) {
      if (signal.aborted) {
        return {
          status: 'stopped',
          mode: 'full',
          reason: 'disabled',
          text,
          attempts: [makeEvidence({ aborted: true })],
          committed: false,
        }
      }
      if (error instanceof OpenAIStreamError) {
        const streamUpstreamCode = mapUpstreamCode(undefined, undefined, error.message)
        return {
          status: 'error',
          mode: 'full',
          reason: 'disabled',
          text,
          attempts: [
            makeEvidence({
              error: {
                code: 'stream_failed',
                message: error.message,
                ...(streamUpstreamCode === undefined ? {} : { upstreamCode: streamUpstreamCode }),
              },
            }),
          ],
          committed: false,
        }
      }
      const isIdle = error instanceof StreamIdleTimeoutError
      const msg = error instanceof Error ? error.message : String(error)
      return {
        status: 'error',
        mode: 'full',
        reason: 'disabled',
        text,
        attempts: [makeEvidence({ error: { code: isIdle ? 'timeout_idle' : 'network', message: msg } })],
        committed: false,
      }
    }

    if (signal.aborted) {
      return {
        status: 'stopped',
        mode: 'full',
        reason: 'disabled',
        text,
        attempts: [makeEvidence({ aborted: true })],
        committed: false,
      }
    }

    if (sawFrames === 0 || (!completed && !emitted)) {
      return {
        status: 'error',
        mode: 'full',
        reason: 'disabled',
        text,
        attempts: [
          makeEvidence({
            error: { code: 'empty_stream', message: 'Upstream SSE closed without completion chunks' },
          }),
        ],
        committed: false,
      }
    }

    return {
      status: 'done',
      mode: 'full',
      reason: 'disabled',
      text,
      ...(responseId === undefined ? {} : { responseId }),
      attempts: [makeEvidence({})],
      committed: false,
    }
  },
})

/**
 * 判断 `/v1/responses` 的失败是否属于「该第三方中转未实现 Responses 端点」，应当在未吐字前自动回退 `/v1/chat/completions`。
 *
 * 严格排除 401/403（鉴权失败）、429（限流）、明确 `model_not_found` 以及已向界面吐出过流式增量的半截断流。
 */
export const shouldFallbackToChatCompletions = (
  result: RoundResult,
  emitted: boolean,
  aborted: boolean,
): boolean => {
  if (result.status !== 'error' || emitted || aborted) return false
  const last = result.attempts[result.attempts.length - 1]
  if (!last || last.emitted || last.aborted) return false
  const status = last.status
  const code = last.error?.code ?? ''
  const upstreamCode = last.error?.upstreamCode
  const msg = last.error?.message ?? ''

  if (
    status === 402 ||
    upstreamCode === 'model_not_found' ||
    upstreamCode === 'insufficient_quota' ||
    upstreamCode === 'invalid_api_key' ||
    upstreamCode === 'content_filter' ||
    upstreamCode === 'context_length_exceeded'
  ) {
    return false
  }
  if (status === 404 || status === 405 || status === 501) {
    return true
  }
  if (code === 'invalid_content_type' || code === UPSTREAM_HTML_CODE || code === 'empty_stream') {
    return true
  }
  if (
    (status === 400 || status === 422) &&
    /responses|unknown.*endpoint|unsupported.*(?:path|route|endpoint)|not.*found|no route|invalid.*url|\bmessages\b.*required/i.test(
      msg,
    )
  ) {
    return true
  }
  return false
}

export type ThirdPartyOpenAIGatewayDeps = {
  readonly baseUrl: string
  readonly primaryGateway: Pick<ResponsesGateway, 'sendStatelessRound'>
  readonly chatCompletionsGateway: Pick<ResponsesGateway, 'sendStatelessRound'>
  readonly isChatCompletionsPreferred?: (baseUrl: string) => boolean | Promise<boolean>
  readonly markChatCompletionsPreferred?: (baseUrl: string) => void | Promise<void>
}

export const createThirdPartyOpenAIGateway = (
  deps: ThirdPartyOpenAIGatewayDeps,
): Pick<ResponsesGateway, 'sendStatelessRound'> => ({
  async sendStatelessRound(request: ResponsesRequest, options): Promise<RoundResult> {
    const signal = options?.signal ?? new AbortController().signal
    if (await deps.isChatCompletionsPreferred?.(deps.baseUrl)) {
      return deps.chatCompletionsGateway.sendStatelessRound(request, options)
    }

    let primaryEmitted = false
    const primaryResult = await deps.primaryGateway.sendStatelessRound(request, {
      ...options,
      onEvent: (event) => {
        if (event.type === 'content_block_delta') {
          primaryEmitted = true
        }
        options?.onEvent?.(event)
      },
    })

    if (!shouldFallbackToChatCompletions(primaryResult, primaryEmitted, Boolean(signal.aborted))) {
      return primaryResult
    }

    const fallbackResult = await deps.chatCompletionsGateway.sendStatelessRound(request, options)
    const fallbackSucceeded =
      fallbackResult.status === 'done' || fallbackResult.attempts.some((attempt) => attempt.emitted)
    if (fallbackSucceeded) {
      try {
        await deps.markChatCompletionsPreferred?.(deps.baseUrl)
      } catch {
        // 缓存落盘异常不影响本轮对话结果
      }
      return {
        ...fallbackResult,
        attempts: [...primaryResult.attempts, ...fallbackResult.attempts],
      }
    }

    // 若 /v1/chat/completions 也失败（如用户整个域名/路径配错导致两边均 404），合并尝试记录并如实上浮失败结果
    return {
      ...fallbackResult,
      attempts: [...primaryResult.attempts, ...fallbackResult.attempts],
    }
  },
})
