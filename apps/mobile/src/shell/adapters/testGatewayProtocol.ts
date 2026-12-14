import {
  extractGatewayUpstreamLabels,
  formatHtmlPreviewDetail,
  isHtmlContentType,
  isHtmlLikeStatus,
  mapGatewayUpstreamSignal,
  UPSTREAM_HTML_CODE,
  type GatewayUpstreamCode,
} from '@jingluo/contracts/gatewayErrors'
import { OpenAIStreamError, translateOpenAIStream } from '../../../../../src/services/api/openaiAdapter.js'
import { readMessageEvent } from '../../../../../src/services/api/parseEvent.js'
import { readServerSentEvents, StreamIdleTimeoutError } from '../../../../../src/services/api/sse.js'
import type { AttemptEvidence, FetchLike, ResponsesGateway, ResponsesInputItem, ResponsesRequest, RoundResult } from '../../../../../src/services/api/responses/index.js'
export {
  formatHtmlPreviewDetail,
  isHtmlContentType,
  isHtmlLikeStatus,
  OpenAIStreamError,
  readMessageEvent,
  readServerSentEvents,
  StreamIdleTimeoutError,
  translateOpenAIStream,
  UPSTREAM_HTML_CODE,
}
export type { AttemptEvidence, FetchLike, GatewayUpstreamCode, ResponsesGateway, ResponsesInputItem, ResponsesRequest, RoundResult }

export const mapGatewayUpstreamCode = (
  status: number | undefined,
  rawCode: string | undefined,
  message: string | undefined,
  options?: { readonly include404ModelNotFound?: boolean },
): GatewayUpstreamCode | undefined => mapGatewayUpstreamSignal(status, rawCode, message, options)

export const readGatewayUpstreamErrorLabels = (
  status: number | undefined,
  raw: string,
  options?: { readonly include404ModelNotFound?: boolean },
): { readonly upstreamCode?: GatewayUpstreamCode; readonly message?: string } => {
  const { upstreamCode, message } = extractGatewayUpstreamLabels(status, raw, options)
  return {
    ...(upstreamCode === undefined ? {} : { upstreamCode }),
    ...(message === undefined ? {} : { message }),
  }
}

export type TestChatProtocol = 'openai-chat' | 'claude' | 'deepseek'

export const readTestGatewayProfile = (baseUrl: string) => {
  if (typeof __DEV__ === 'undefined' || !__DEV__ || process.env.EXPO_PUBLIC_JINGLUO_TEST_GATEWAY !== '1') return undefined
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(baseUrl)) throw new Error('test-gateway-loopback-required')
  const setting = process.env.EXPO_PUBLIC_JINGLUO_TEST_GATEWAY_PROTOCOL
  const protocol: TestChatProtocol | undefined = setting === 'openai-chat' || setting === 'claude' || setting === 'deepseek' ? setting : undefined
  const model = protocol === 'claude' ? 'mock-claude' : protocol === 'deepseek' ? 'mock-deepseek' : 'mock-openai'
  return { protocol, model }
}

export const createTestGatewayProtocol = (
  baseUrl: string,
  protocol: TestChatProtocol,
): Pick<ResponsesGateway, 'sendStatelessRound'> => ({
  async sendStatelessRound(request, options) {
    const anthropic = protocol === 'claude'
    const messages = request.input.map((item) => {
      if ((item.role !== 'user' && item.role !== 'assistant') || typeof item.content !== 'string') {
        throw new Error('test-gateway-text-conversations-only')
      }
      return { role: item.role, content: item.content }
    })
    const system = request.instructions
    const payload = anthropic
      ? { model: request.model, stream: true, max_tokens: 1024, messages, system }
      : { model: request.model, stream: true, stream_options: { include_usage: true },
          messages: system ? [{ role: 'system', content: system }, ...messages] : messages }
    const result = { mode: 'full', reason: 'disabled', text: '', attempts: [], committed: false } as const
    const signal = options?.signal ?? new AbortController().signal
    const response = await fetch(`${baseUrl}/v1/${anthropic ? 'messages' : 'chat/completions'}`, {
      method: 'POST',
      headers: { authorization: 'Bearer test-gateway-proxy', 'content-type': 'application/json' },
      body: JSON.stringify(payload), redirect: 'error', signal,
    })
    if (!response.ok) throw { kind: 'http', status: response.status, message: `HTTP ${response.status}` }
    if (!response.body || !response.headers.get('content-type')?.includes('text/event-stream')) {
      throw new Error('test-gateway-invalid-event-stream')
    }
    const frames = readServerSentEvents(response.body, signal, 30_000)
    if (anthropic) {
      for await (const frame of frames) {
        if (frame.event === 'error') throw new Error('test-gateway-stream-error')
        const event = readMessageEvent(JSON.parse(frame.data))
        if (!event) continue
        options?.onEvent?.(event)
        if (event.type === 'message_stop') return { ...result, status: 'done' }
      }
    } else {
      let sawDone = false
      const source = async function* () {
        for await (const frame of frames) {
          if (frame.data.trim() === '[DONE]') sawDone = true
          yield frame
        }
      }
      for await (const event of translateOpenAIStream(source(), { model: request.model })) options?.onEvent?.(event)
      if (sawDone) return { ...result, status: 'done' }
    }
    throw new Error('test-gateway-incomplete-event-stream')
  },
})
