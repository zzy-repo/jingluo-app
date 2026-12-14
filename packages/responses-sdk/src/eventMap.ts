import type { MessageStreamEvent, MessageUsage } from '@jingluo/contracts/apiWire'

/**
 * Responses / SR 的 SSE 帧 → 鲸落内部事件。
 *
 * 只做**形状翻译**：不判断重试、不打点、不碰取消 —— 那些是传输层既有职责。
 * 一帧可能翻成多个事件（`response.completed` 同时给 message_delta 与 message_stop），
 * 所以返回数组；翻译不了的帧返回空数组，由调用方原样跳过（SR 会发一些纯元数据帧）。
 */

/** 一帧 SSE：`event` 是 event 名，`data` 是已解析的 JSON。 */
export type ResponsesStreamFrame = {
  readonly event?: string
  readonly data: unknown
}

/**
 * 上游明确报错。沿用既有错误分类的思路：带 `code` 让上层能分辨
 * 「协议层失败」和「网络层失败」，不要把所有失败都塌成一个 unknown。
 */
export class ResponsesStreamError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'ResponsesStreamError'
    this.code = code
  }
}

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined

const asString = (value: unknown): string | undefined =>
  typeof value === 'string' ? value : undefined

const asNumber = (value: unknown, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) ? value : fallback

/**
 * Responses 的 usage → 内部 MessageUsage。
 *
 * Responses 把缓存命中放在 `input_tokens_details.cached_tokens`，而内部口径是
 * 「未命中缓存的输入」单独算，所以这里要把命中量从 input_tokens 里减掉，
 * 否则上层的成本统计会把缓存部分重复计价。
 */
export const toMessageUsage = (value: unknown): MessageUsage | undefined => {
  const usage = asRecord(value)
  if (usage === undefined) {
    return undefined
  }
  const details = asRecord(usage['input_tokens_details'])
  const cached = details === undefined ? 0 : asNumber(details['cached_tokens'], 0)
  const inputTotal = asNumber(usage['input_tokens'], 0)
  return {
    input_tokens: Math.max(0, inputTotal - cached),
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: cached,
    output_tokens: asNumber(usage['output_tokens'], 0),
  }
}

/** Per-stream translator for public text and summaries, never raw reasoning items. */
export const createResponsesFrameMapper = () => {
  const textParts = new Map<string, { index: number; text: string }>()
  let nextTextIndex = 0
  const textEvents = (outputIndex: number, contentIndex: number, text: string, finalized: boolean): MessageStreamEvent[] => {
    const key = `${outputIndex}:${contentIndex}`
    let state = textParts.get(key)
    const events: MessageStreamEvent[] = []
    if (state === undefined) {
      if (text === '') return events
      state = { index: nextTextIndex++, text: '' }
      textParts.set(key, state)
      events.push({ type: 'content_block_start', index: state.index, content_block: { type: 'text', text: '' } })
    }
    if (finalized && !text.startsWith(state.text)) {
      throw new ResponsesStreamError('response_text_mismatch', '流式正文与最终正文不一致')
    }
    const delta = finalized ? text.slice(state.text.length) : text
    if (delta !== '') {
      state.text += delta
      events.push({ type: 'content_block_delta', index: state.index, delta: { type: 'text_delta', text: delta } })
    }
    return events
  }
  const itemTextEvents = (item: Record<string, unknown> | undefined, outputIndex: number): MessageStreamEvent[] => {
    const content = item?.['content']
    if (item?.['type'] !== 'message' || !Array.isArray(content)) return []
    return content.flatMap((entry, contentIndex) => {
      const part = asRecord(entry)
      const text = asString(part?.['text'])
      return part?.['type'] === 'output_text' && text !== undefined
        ? textEvents(outputIndex, contentIndex, text, true)
        : []
    })
  }
  const parts = new Map<string, { index: number; done: boolean }>()
  // Responses output indices are nonnegative. Keep summaries from colliding with text blocks.
  let nextIndex = -1
  const summaryEvents = (
    outputIndex: number, summaryIndex: number, text: string | undefined, delta: boolean,
  ): readonly MessageStreamEvent[] => {
    if (!Number.isSafeInteger(outputIndex) || outputIndex < 0 ||
        !Number.isSafeInteger(summaryIndex) || summaryIndex < 0) return []
    const key = `${outputIndex}:${summaryIndex}`
    let state = parts.get(key)
    if (state?.done) return []
    const events: MessageStreamEvent[] = []
    if (state === undefined) {
      if (text === undefined || text === '') return []
      state = { index: nextIndex--, done: false }
      parts.set(key, state)
      events.push({ type: 'content_block_start', index: state.index, content_block: { type: 'thinking', thinking: '', signature: '' } })
      events.push({ type: 'content_block_delta', index: state.index, delta: { type: 'thinking_delta', thinking: text } })
    } else if (delta && text !== undefined && text !== '') {
      events.push({ type: 'content_block_delta', index: state.index, delta: { type: 'thinking_delta', thinking: text } })
    }
    // The done frames repeat the accumulated text. Use it only when no delta opened the block.
    if (!delta) {
      state.done = true
      events.push({ type: 'content_block_stop', index: state.index })
    }
    return events
  }
  return (frame: ResponsesStreamFrame): readonly MessageStreamEvent[] => {
    const payload = asRecord(frame.data)
    const type = asString(payload?.['type']) ?? frame.event
    const outputIndex = asNumber(payload?.['output_index'], -1)
    const summaryIndex = asNumber(payload?.['summary_index'], -1)
    const textOutputIndex = asNumber(payload?.['output_index'], 0)
    const contentIndex = asNumber(payload?.['content_index'], 0)
    switch (type) {
      case 'response.output_item.added':
        return [] // A message item can contain more than one text part.
      case 'response.output_text.delta':
        return textEvents(textOutputIndex, contentIndex, asString(payload?.['delta']) ?? '', false)
      case 'response.output_text.done': {
        const text = asString(payload?.['text'])
        return text === undefined ? [] : textEvents(textOutputIndex, contentIndex, text, true)
      }
      case 'response.content_part.done': {
        const part = asRecord(payload?.['part'])
        const text = asString(part?.['text'])
        return part?.['type'] === 'output_text' && text !== undefined
          ? textEvents(textOutputIndex, contentIndex, text, true)
          : []
      }
      case 'response.completed':
      case 'response.incomplete': {
        const response = asRecord(payload?.['response'])
        if (type === 'response.completed' && response?.['status'] === 'incomplete') {
          throw new ResponsesStreamError('response_incomplete', '响应未完整生成')
        }
        const output = response?.['output']
        return [
          ...(Array.isArray(output) ? output.flatMap((entry, index) => itemTextEvents(asRecord(entry), index)) : []),
          ...Array.from(textParts.values(), ({ index }): MessageStreamEvent => ({ type: 'content_block_stop', index })),
          ...mapResponsesFrame(frame),
        ]
      }
      case 'response.reasoning_summary_text.delta':
        return summaryEvents(outputIndex, summaryIndex, asString(payload?.['delta']), true)
      case 'response.reasoning_summary_text.done':
        return summaryEvents(outputIndex, summaryIndex, asString(payload?.['text']), false)
      case 'response.reasoning_summary_part.done': {
        const part = asRecord(payload?.['part'])
        return part?.['type'] === 'summary_text'
          ? summaryEvents(outputIndex, summaryIndex, asString(part['text']), false)
          : []
      }
      case 'response.output_item.done': {
        const item = asRecord(payload?.['item'])
        const summary = item?.['summary']
        if (item?.['type'] !== 'reasoning' || !Array.isArray(summary)) return itemTextEvents(item, textOutputIndex)
        // The finalized item's public summary is a fallback for streams omitting summary events.
        return summary.flatMap((entry, index) => {
          const part = asRecord(entry)
          return part?.['type'] === 'summary_text'
            ? summaryEvents(outputIndex, index, asString(part['text']), false)
            : []
        })
      }
      default:
        return mapResponsesFrame(frame)
    }
  }
}

/** Translate ordinary Responses events without stream state. */
export const mapResponsesFrame = (frame: ResponsesStreamFrame): readonly MessageStreamEvent[] => {
  const payload = asRecord(frame.data)
  const type = asString(payload?.['type']) ?? frame.event ?? ''

  switch (type) {
    case 'response.created': {
      const response = asRecord(payload?.['response']) ?? {}
      const id = asString(response['id']) ?? ''
      const model = asString(response['model']) ?? ''
      return [{ type: 'message_start', message: { id, model } }]
    }
    case 'response.output_item.added': {
      const item = asRecord(payload?.['item']) ?? {}
      // 只对文本消息开块；工具调用等块型本轮没验收，交给上层按不支持处理。
      if (asString(item['type']) !== 'message') {
        return []
      }
      const index = asNumber(payload?.['output_index'], 0)
      return [{ type: 'content_block_start', index, content_block: { type: 'text', text: '' } }]
    }
    case 'response.output_text.delta': {
      const text = asString(payload?.['delta']) ?? ''
      if (text === '') {
        return []
      }
      const index = asNumber(payload?.['output_index'], 0)
      return [{ type: 'content_block_delta', index, delta: { type: 'text_delta', text } }]
    }
    case 'response.output_item.done': {
      const item = asRecord(payload?.['item']) ?? {}
      if (asString(item['type']) !== 'message') {
        return []
      }
      return [{ type: 'content_block_stop', index: asNumber(payload?.['output_index'], 0) }]
    }
    // A text part ending does not establish a successful response terminal.
    case 'response.output_text.done': {
      return [{ type: 'content_block_stop', index: asNumber(payload?.['output_index'], 0) }]
    }
    case 'response.completed': {
      const response = asRecord(payload?.['response']) ?? {}
      const usage = toMessageUsage(response['usage'])
      return [
        {
          type: 'message_delta',
          delta: { stop_reason: 'end_turn', stop_sequence: null },
          ...(usage === undefined ? {} : { usage }),
        },
        { type: 'message_stop' },
      ]
    }
    case 'response.incomplete': {
      const response = asRecord(payload?.['response']) ?? {}
      const usage = toMessageUsage(response['usage'])
      return [
        {
          type: 'message_delta',
          delta: { stop_reason: 'max_tokens', stop_sequence: null },
          ...(usage === undefined ? {} : { usage }),
        },
        { type: 'message_stop' },
      ]
    }
    case 'response.failed': {
      const response = asRecord(payload?.['response']) ?? {}
      const error = asRecord(response['error']) ?? {}
      throw new ResponsesStreamError(
        asString(error['code']) ?? asString(error['type']) ?? 'response_failed',
        asString(error['message']) ?? 'SR 报告本轮失败',
      )
    }
    case 'error': {
      const error = asRecord(payload?.['error']) ?? payload ?? {}
      throw new ResponsesStreamError(
        asString(error['code']) ?? asString(error['type']) ?? 'stream_error',
        asString(error['message']) ?? 'SR 流内报错',
      )
    }
    case 'ping':
      return [{ type: 'ping' }]
    default:
      return []
  }
}

/**
 * 是否属于「旧 id 失效」。
 *
 * 必须同时满足：HTTP 404 且响应体明确写 `previous_response_not_found`。
 * 只凭 404 就重建是危险的 —— 端点配错、路径打歪也会 404，
 * 那种情况重建一版全量只是把错误变成双倍计费。
 */
export const isContinuationInvalid = (
  status: number | undefined,
  bodyText: string | undefined,
): boolean => {
  if (status !== 404) {
    return false
  }
  try {
    const payload = asRecord(JSON.parse(bodyText ?? ''))
    return asString(asRecord(payload?.['error'])?.['code']) === 'previous_response_not_found'
  } catch {
    return false
  }
}

/**
 * 判定是否为 6h 增量续接服务端要求的「需回退全量上下文」（`409 need_full_context`）。
 */
export const isNeedFullContext = (
  status: number | undefined,
  bodyText: string | undefined,
): boolean => {
  if (status !== 409) {
    return false
  }
  try {
    const payload = asRecord(JSON.parse(bodyText ?? ''))
    const err = asRecord(payload?.['error'])
    const code =
      asString(err?.['code']) ??
      asString(err?.['type']) ??
      asString(payload?.['code']) ??
      asString(payload?.['type'])
    return code === 'need_full_context'
  } catch {
    return false
  }
}

/**
 * 提取服务端在 `409 need_full_context` 响应中签发的一次性全量重传许可（`permit`），
 * 以便在同一 `Idempotency-Key`（`turn_id`）下携带 `X-Jingluo-Full-Context-Permit` 无缝恢复。
 */
export const extractNeedFullContextPermit = (
  status: number | undefined,
  bodyText: string | undefined,
): string | undefined => {
  if (!isNeedFullContext(status, bodyText)) {
    return undefined
  }
  try {
    const payload = asRecord(JSON.parse(bodyText ?? ''))
    const err = asRecord(payload?.['error'])
    const permit = (asString(err?.['permit']) ?? asString(payload?.['permit']))?.trim()
    return permit && permit !== '' ? permit : undefined
  } catch {
    return undefined
  }
}
