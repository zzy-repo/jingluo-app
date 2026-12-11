/** Native NetworkPort + streaming SSE adapter (incremental UTF-8 decoding, fail-closed on missing body/end-event). */
import { ServerSentEventDecoder, type ServerSentEvent } from '../../../../../../src/services/api/sse.js'
import { beginCall, settleJson, settleStream, type RawResponse } from '../../../../../../src/services/net/call.js'
import {
  BODY_PREVIEW_LIMIT, NetworkError,
  type NetworkCallOptions, type NetworkErrorInit, type NetworkErrorKind, type NetworkJsonResponse, type NetworkPort, type NetworkRequest,
} from '../../../../../../src/services/net/port.js'

export type NativeStreamReader = { read(): Promise<{ done: boolean; value?: Uint8Array | undefined }>; cancel(reason?: unknown): Promise<void> | void }
export type NativeResponseBody = { getReader(): NativeStreamReader }
export type NativeResponseHeaders =
  | { forEach(callback: (value: string, key: string) => void): void; get?(name: string): string | null }
  | { get(name: string): string | null }
  | Record<string, string>
export type NativeFetchResponse = { status: number; headers?: NativeResponseHeaders; body: NativeResponseBody | null }
export type NativeBinaryBody = Uint8Array | ArrayBuffer
export type NativeNetworkRequest = Omit<NetworkRequest, 'body'> & { body?: NetworkRequest['body'] | ArrayBuffer }
export type NativeFetchInit = { method?: string; headers?: Record<string, string>; body?: unknown; signal?: AbortSignal }
export type NativeFetch = (url: string, init: NativeFetchInit) => Promise<NativeFetchResponse>
export type NativeNetSseOptions = { fetch?: NativeFetch }
export type NativeSseOptions = NetworkCallOptions & { onEvent: (event: ServerSentEvent) => void; expectEndEvent?: string }
export type NativeSseSummary = {
  status: number
  headers: Record<string, string>
  events: number
  lastEventId: string
  requestId?: string
  clientRequestId?: string
  bytesReceived: number
}
export type NativeSseDiagnosticContext = {
  readonly requestId: string | undefined
  readonly clientRequestId?: string | undefined
  readonly eventsReceived: number
  readonly bytesReceived: number
}
export type NativeNetworkPort = Omit<NetworkPort, 'fetchStream' | 'fetchJson'> & {
  fetchStream(request: NativeNetworkRequest, options?: NetworkCallOptions): Promise<Awaited<ReturnType<NetworkPort['fetchStream']>>>
  fetchJson<T = unknown>(request: NativeNetworkRequest, options?: NetworkCallOptions): Promise<NetworkJsonResponse<T>>
  openSse(request: NativeNetworkRequest, options: NativeSseOptions): Promise<NativeSseSummary>
}

export class NativeSseError extends NetworkError {
  readonly requestId: string | undefined
  readonly eventsReceived: number
  readonly bytesReceived: number
  readonly context: NativeSseDiagnosticContext

  constructor(
    kind: NetworkErrorKind,
    message: string,
    init: NetworkErrorInit,
    context: NativeSseDiagnosticContext,
  ) {
    super(kind, message, {
      ...init,
      ...(context.clientRequestId === undefined ? {} : { clientRequestId: context.clientRequestId }),
      ...(context.requestId === undefined ? {} : { serverRequestId: context.requestId }),
    })
    this.requestId = context.requestId
    this.eventsReceived = context.eventsReceived
    this.bytesReceived = context.bytesReceived
    this.context = context
  }
}

const hostFetch: NativeFetch = async (url, init) => (await fetch(url, init as unknown as RequestInit)) as unknown as NativeFetchResponse
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

const isBinaryRequestBody = (body: unknown): body is Uint8Array | ArrayBuffer =>
  body instanceof Uint8Array || body instanceof ArrayBuffer || ArrayBuffer.isView(body)

const normalizeHeaders = (headers: NativeResponseHeaders | undefined): Record<string, string> => {
  const out: Record<string, string> = {}
  if (headers === undefined) return out
  const iterable = headers as { forEach?: (callback: (value: string, key: string) => void) => void; get?: (name: string) => string | null }
  if (typeof iterable.forEach === 'function') {
    iterable.forEach((value, key) => { out[key.toLowerCase()] = value })
  } else if (typeof iterable.get !== 'function') {
    for (const [key, value] of Object.entries(headers as Record<string, string>)) {
      out[key.toLowerCase()] = value
    }
  }
  if (typeof iterable.get === 'function') {
    for (const traceKey of ['x-request-id', 'x-client-request-id']) {
      if (out[traceKey] === undefined) {
        const val = iterable.get(traceKey)
        if (typeof val === 'string' && val.trim() !== '') out[traceKey] = val.trim()
      }
    }
  }
  return out
}

const requestTraceOf = (headers: Record<string, string>): { readonly requestId: string | undefined; readonly clientRequestId: string | undefined } => {
  const xRequestId = headers['x-request-id']?.trim()
  const xClientRequestId = headers['x-client-request-id']?.trim()
  const requestId = xRequestId && xRequestId !== '' ? xRequestId : (xClientRequestId && xClientRequestId !== '' ? xClientRequestId : undefined)
  const clientRequestId = xClientRequestId && xClientRequestId !== '' ? xClientRequestId : undefined
  return { requestId, clientRequestId }
}

const toByteStream = (body: NativeResponseBody): ReadableStream<Uint8Array> => {
  const Stream = (globalThis as { ReadableStream?: typeof ReadableStream }).ReadableStream
  if (typeof Stream !== 'function') throw new NetworkError('protocol', 'ReadableStream is not available in this runtime')
  const reader = body.getReader()
  return new Stream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await reader.read()
      if (done) { controller.close(); return }
      controller.enqueue(value ?? new Uint8Array(0))
    },
    async cancel(reason) { await reader.cancel(reason) },
  })
}

const readPreview = async (body: NativeResponseBody, limit: number): Promise<string> => {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let text = ''
  try {
    while (text.length < limit) {
      const { done, value } = await reader.read()
      if (done) break
      if (value !== undefined) text += decoder.decode(value, { stream: true })
    }
  } catch { /* best-effort error preview */ }
  await Promise.resolve(reader.cancel()).catch(() => undefined)
  return text.slice(0, limit)
}

export const createNativeNetworkPort = (options: NativeNetSseOptions = {}): NativeNetworkPort => {
  const doFetch: NativeFetch = options.fetch ?? hostFetch
  const send = async (request: NativeNetworkRequest, callOptions?: NetworkCallOptions) => {
    const guard = beginCall(request as NetworkRequest, callOptions?.signal)
    // 二进制/压缩载荷（Uint8Array / ArrayBuffer）原样直传 fetch，绝不强制转成字符串
    const body = isBinaryRequestBody(request.body) ? request.body : (request.body as unknown)
    try {
      const response = await doFetch(request.url, {
        method: request.method ?? 'GET',
        ...(request.headers === undefined ? {} : { headers: request.headers }),
        ...(body === undefined ? {} : { body }),
        signal: guard.signal,
      })
      return { guard, response }
    } catch (error) {
      guard.release()
      throw guard.classify(error)
    }
  }
  const toRaw = (response: NativeFetchResponse): RawResponse => ({
    status: response.status,
    headers: normalizeHeaders(response.headers),
    body: response.body === null ? null : toByteStream(response.body),
  })

  return {
    async fetchStream(request, callOptions) {
      const { guard, response } = await send(request, callOptions)
      return settleStream(guard, toRaw(response))
    },
    async fetchJson<T = unknown>(request: NativeNetworkRequest, callOptions?: NetworkCallOptions): Promise<NetworkJsonResponse<T>> {
      const { guard, response } = await send(request, callOptions)
      return settleJson<T>(guard, toRaw(response))
    },
    async openSse(request, sseOptions) {
      if (sseOptions.signal?.aborted === true) {
        throw new NetworkError('aborted', 'request aborted before start', { original: sseOptions.signal.reason })
      }
      const { guard, response } = await send(request, sseOptions)
      guard.clearBudget()
      const status = response.status
      const headers = normalizeHeaders(response.headers)
      const { requestId, clientRequestId } = requestTraceOf(headers)
      const aborted = (): boolean => sseOptions.signal?.aborted === true
      const abortedError = (original?: unknown): NetworkError => new NetworkError('aborted', 'stream aborted by caller', { original })
      let eventsReceived = 0
      let bytesReceived = 0
      const sseContext = (): NativeSseDiagnosticContext => ({
        requestId,
        ...(clientRequestId === undefined ? {} : { clientRequestId }),
        eventsReceived,
        bytesReceived,
      })
      try {
        if (status < 200 || status > 299) {
          const bodyText = response.body === null ? '' : await readPreview(response.body, BODY_PREVIEW_LIMIT)
          throw new NativeSseError('http-status', `HTTP ${status}`, { status, headers, bodyText }, sseContext())
        }
        if (response.body === null) {
          throw new NativeSseError('protocol', 'response has no body (expected text/event-stream)', { status, headers }, sseContext())
        }
        const reader = response.body.getReader()
        if (aborted()) {
          await Promise.resolve(reader.cancel(sseOptions.signal?.reason)).catch(() => undefined)
          throw abortedError(sseOptions.signal?.reason)
        }
        const textDecoder = new TextDecoder('utf-8', { fatal: true })
        const framer = new ServerSentEventDecoder()
        let lastEventId = ''
        let sawEndEvent = false
        const onAbort = (): void => { Promise.resolve(reader.cancel(sseOptions.signal?.reason)).catch(() => undefined) }
        sseOptions.signal?.addEventListener('abort', onAbort, { once: true })
        const emit = (batch: ServerSentEvent[]): void => {
          for (const event of batch) {
            if (aborted()) throw abortedError(sseOptions.signal?.reason)
            eventsReceived += 1
            lastEventId = event.lastEventId
            if (sseOptions.expectEndEvent !== undefined && event.event === sseOptions.expectEndEvent) sawEndEvent = true
            sseOptions.onEvent(event)
          }
        }
        const frame = (text: string): ServerSentEvent[] => {
          try { return framer.push(text) } catch (error) {
            throw new NativeSseError('protocol', `SSE framing failed: ${messageOf(error)}`, { status, headers, original: error }, sseContext())
          }
        }
        try {
          for (;;) {
            let chunk: { done: boolean; value?: Uint8Array | undefined }
            try { chunk = await reader.read() } catch (error) {
              if (aborted()) throw abortedError(error)
              const classified = guard.classify(error)
              throw new NativeSseError(
                classified.kind,
                classified.message,
                { status, headers, original: classified.cause ?? error },
                sseContext(),
              )
            }
            if (aborted()) throw abortedError(sseOptions.signal?.reason)
            if (chunk.done) {
              let tail: string
              try { tail = textDecoder.decode() } catch (error) {
                throw new NativeSseError('protocol', 'response body ended mid-character (invalid UTF-8)', { status, headers, original: error }, sseContext())
              }
              emit(frame(tail))
              framer.end()
              if (sseOptions.expectEndEvent !== undefined && !sawEndEvent) {
                throw new NativeSseError(
                  'protocol',
                  `stream ended before "${sseOptions.expectEndEvent}" (${eventsReceived} events, ${bytesReceived} bytes)`,
                  { status, headers },
                  sseContext(),
                )
              }
              return {
                status,
                headers,
                events: eventsReceived,
                lastEventId,
                ...(requestId === undefined ? {} : { requestId }),
                ...(clientRequestId === undefined ? {} : { clientRequestId }),
                bytesReceived,
              }
            }
            if (chunk.value === undefined) continue
            bytesReceived += chunk.value.byteLength
            let text: string
            try { text = textDecoder.decode(chunk.value, { stream: true }) } catch (error) {
              throw new NativeSseError('protocol', 'response body is not valid UTF-8', { status, headers, original: error }, sseContext())
            }
            emit(frame(text))
          }
        } finally {
          sseOptions.signal?.removeEventListener('abort', onAbort)
          if (aborted()) await Promise.resolve(reader.cancel(sseOptions.signal?.reason)).catch(() => undefined)
        }
      } finally {
        guard.release()
      }
    },
  }
}
