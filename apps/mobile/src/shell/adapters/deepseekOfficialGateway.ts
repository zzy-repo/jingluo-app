/**
 * DeepSeek 官方渠道（`deepseek-official` / `deepseek`）流式网关适配器。
 *
 * 为什么单独适配：
 *   · 新壳默认 `ResponsesGateway` 发往 `{baseUrl}/v1/responses`，仅内置消费网关与 OpenAI Responses 兼容上游支持；
 *   · DeepSeek 官方端点（`https://api.deepseek.com`）的真实对话路径为 `{baseUrl}/anthropic/v1/messages`
 *     （`x-api-key` + `anthropic-version: 2023-06-01`，见 `src/services/api/providers.ts`）；
 *   · 复用 `createResponsesFetch` 走统一的 `NetworkPort.fetchStream`，再用既有 `readServerSentEvents` +
 *     `readMessageEvent` 将官方 SSE 帧无损翻译为 `MessageStreamEvent`，使官方渠道自填 Key 后能完整流式对话。
 */
import { ANTHROPIC_VERSION, SAFETY_CHECK, serverTools } from './responsesRoundRequest.js'
import {
  readMessageEvent,
  readServerSentEvents,
  StreamIdleTimeoutError,
  type AttemptEvidence,
  type FetchLike,
  type ResponsesGateway,
  type ResponsesInputItem,
  type ResponsesRequest,
  type RoundResult,
} from './testGatewayProtocol.js'

const OFFICIAL_IDLE_TIMEOUT_MS = 60_000

const utf8ByteLength = (text: string): number => new TextEncoder().encode(text).byteLength

type OfficialUpstreamCode = NonNullable<AttemptEvidence['error']>['upstreamCode']

const parseDataUrl = (url: string): { readonly mediaType: string; readonly data: string } | null => {
  const match = /^data:([^;,]+);base64,(.+)$/isu.exec(url.trim())
  if (match === null) return null
  return { mediaType: match[1].trim(), data: match[2].trim() }
}

type OutboundUserBlock =
  | { readonly type: 'text'; readonly text: string }
  | {
      readonly type: 'image'
      readonly source: {
        readonly type: 'base64'
        readonly media_type: string
        readonly data: string
      }
    }

type OutboundMessage =
  | { readonly role: 'user'; readonly content: string | readonly OutboundUserBlock[] }
  | { readonly role: 'assistant'; readonly content: readonly { readonly type: 'text'; readonly text: string }[] }

const toAnthropicMessages = (items: readonly ResponsesInputItem[]): OutboundMessage[] => {
  const out: OutboundMessage[] = []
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
    const blocks: OutboundUserBlock[] = []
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

const mapUpstreamCode = (status: number, rawCode: string | undefined, message: string | undefined): OfficialUpstreamCode => {
  if (
    rawCode === 'invalid_image' ||
    rawCode === 'invalid_reasoning_control' ||
    rawCode === 'model_not_found' ||
    rawCode === 'unsupported_reasoning_control' ||
    rawCode === 'upstream_error'
  ) {
    return rawCode
  }
  if (status === 400 && message && /supported api model names|model.*not found|unknown model/i.test(message)) {
    return 'model_not_found'
  }
  if (status >= 500) {
    return 'upstream_error'
  }
  return undefined
}

const readUpstreamErrorLabels = (
  status: number,
  raw: string,
): { readonly upstreamCode?: OfficialUpstreamCode; readonly message?: string } => {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>
    const err =
      typeof parsed?.error === 'object' && parsed.error !== null
        ? (parsed.error as Record<string, unknown>)
        : parsed
    const rawCode =
      typeof err?.code === 'string' && err.code.trim() !== ''
        ? err.code.trim()
        : typeof err?.type === 'string' && err.type.trim() !== ''
          ? err.type.trim()
          : undefined
    const msg = typeof err?.message === 'string' && err.message.trim() !== '' ? err.message.trim() : undefined
    const upstreamCode = mapUpstreamCode(status, rawCode, msg)
    return {
      ...(upstreamCode === undefined ? {} : { upstreamCode }),
      ...(msg === undefined ? {} : { message: msg }),
    }
  } catch {
    return status >= 500 ? { upstreamCode: 'upstream_error' } : {}
  }
}

const safeRequestIdOf = (headers: Awaited<ReturnType<FetchLike>>['headers']): string | undefined => {
  try {
    const raw = headers?.get('x-request-id')?.trim()
    return raw && /^[a-z0-9._:-]{1,128}$/iu.test(raw) ? raw : undefined
  } catch {
    return undefined
  }
}

export type DeepSeekOfficialGatewayDeps = {
  readonly baseUrl: string
  readonly fetchImpl: FetchLike
  readonly thinking: boolean
  readonly search: boolean
  readonly now?: () => number
}

export const createDeepSeekOfficialGateway = (
  deps: DeepSeekOfficialGatewayDeps,
): Pick<ResponsesGateway, 'sendStatelessRound'> => ({
  async sendStatelessRound(request: ResponsesRequest, options): Promise<RoundResult> {
    const now = deps.now ?? Date.now
    const startedAt = now()
    const signal = options?.signal ?? new AbortController().signal
    const base = deps.baseUrl.trim().replace(/\/+$/, '')
    const url = `${base}/anthropic/v1/messages`

    const bodyObj = {
      model: request.model,
      stream: true,
      ...(request.instructions ? { system: request.instructions } : {}),
      messages: toAnthropicMessages(request.input),
      thinking: { type: deps.thinking ? ('enabled' as const) : ('disabled' as const) },
      safety_check: SAFETY_CHECK,
      tools: serverTools(deps.search),
    }
    const bodyText = JSON.stringify(bodyObj)
    const requestBytes = utf8ByteLength(bodyText)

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

    options?.onTiming?.({ phase: 'outbound', at: startedAt })
    let response: Awaited<ReturnType<FetchLike>>
    try {
      response = await deps.fetchImpl(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'text/event-stream',
          'anthropic-version': ANTHROPIC_VERSION,
        },
        body: bodyText,
        signal,
      })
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
        attempts: [
          makeEvidence({
            error: { code: isTimeout ? 'timeout_headers' : 'network', message: msg },
          }),
        ],
        committed: false,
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
    if (response.body === null || !contentType.toLowerCase().includes('text/event-stream')) {
      return {
        status: 'error',
        mode: 'full',
        reason: 'disabled',
        text: '',
        attempts: [
          makeEvidence({
            error: { code: 'no_body', message: '响应不是有效的 text/event-stream' },
          }),
        ],
        committed: false,
      }
    }

    try {
      const frames = readServerSentEvents(response.body, signal, OFFICIAL_IDLE_TIMEOUT_MS)
      for await (const frame of frames) {
        if (signal.aborted) {
          return {
            status: 'stopped',
            mode: 'full',
            reason: 'disabled',
            text,
            ...(responseId === undefined ? {} : { responseId }),
            attempts: [makeEvidence({ aborted: true })],
            committed: false,
          }
        }
        if (frame.event === 'error') {
          const labels = readUpstreamErrorLabels(500, frame.data)
          return {
            status: 'error',
            mode: 'full',
            reason: 'disabled',
            text,
            ...(responseId === undefined ? {} : { responseId }),
            attempts: [
              makeEvidence({
                error: {
                  code: 'stream_error',
                  message: labels.message ?? '响应流错误',
                  ...(labels.upstreamCode === undefined ? {} : { upstreamCode: labels.upstreamCode }),
                },
              }),
            ],
            committed: false,
          }
        }
        let parsed: unknown
        try {
          parsed = JSON.parse(frame.data)
        } catch {
          continue
        }
        const event = readMessageEvent(parsed)
        if (event === null) continue
        if (event.type === 'message_start' && event.message.id) {
          responseId = event.message.id
        }
        if (event.type === 'content_block_delta') {
          if (!emitted) {
            emitted = true
            options?.onTiming?.({
              phase: 'first-progress',
              at: now(),
              ...(requestId === undefined ? {} : { requestId }),
            })
          }
          if (event.delta.type === 'text_delta') {
            text += event.delta.text
          }
        }
        options?.onEvent?.(event)
        if (event.type === 'message_stop') {
          completed = true
          return {
            status: 'done',
            mode: 'full',
            reason: 'disabled',
            text,
            ...(responseId === undefined ? {} : { responseId }),
            attempts: [makeEvidence({ completed: true })],
            committed: false,
          }
        }
      }
    } catch (error) {
      if (signal.aborted) {
        return {
          status: 'stopped',
          mode: 'full',
          reason: 'disabled',
          text,
          ...(responseId === undefined ? {} : { responseId }),
          attempts: [makeEvidence({ aborted: true })],
          committed: false,
        }
      }
      if (error instanceof StreamIdleTimeoutError) {
        return {
          status: 'error',
          mode: 'full',
          reason: 'disabled',
          text,
          ...(responseId === undefined ? {} : { responseId }),
          attempts: [
            makeEvidence({
              error: { code: 'timeout_idle', message: error.message },
            }),
          ],
          committed: false,
        }
      }
      const msg = error instanceof Error ? error.message : String(error)
      return {
        status: 'error',
        mode: 'full',
        reason: 'disabled',
        text,
        ...(responseId === undefined ? {} : { responseId }),
        attempts: [
          makeEvidence({
            error: { code: 'stream_interrupted', message: msg },
          }),
        ],
        committed: false,
      }
    }

    return {
      status: signal.aborted ? 'stopped' : 'error',
      mode: 'full',
      reason: 'disabled',
      text,
      ...(responseId === undefined ? {} : { responseId }),
      attempts: [
        makeEvidence(
          signal.aborted
            ? { aborted: true }
            : { error: { code: 'stream_interrupted', message: '流未收到 message_stop 即结束' } },
        ),
      ],
      committed: false,
    }
  },
})
