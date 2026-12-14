/** Native NetworkPort + streaming SSE adapter (incremental UTF-8 decoding, fail-closed on missing body/end-event). */
import { getAppConfig } from '@jingluo/app-config'
import { gzipBytesOrNull } from '../../gzipBytes.js'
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
export type NativeFetchResponse = {
  status: number
  headers?: NativeResponseHeaders
  body: NativeResponseBody | null
  bodyUsed?: boolean
  text?: () => Promise<string>
}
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

const UPLINK_GZIP_MIN_BYTES = 2048
const UPLINK_GZIP_MAX_RATIO = 0.9
const FORBIDDEN_HEADERS = new Set(['x-tenant-id', 'x-user-id', 'x-account-id'])
const unsupportedGzipEndpoints = new Set<string>()
const utf8Encoder = new TextEncoder()

const createTraceId = (): string => {
  const randomUuid = globalThis.crypto?.randomUUID
  if (typeof randomUuid === 'function') {
    return randomUuid.call(globalThis.crypto)
  }
  return `jl-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

const readClientVersion = (): string => {
  const injected = (globalThis as { __APP_VERSION__?: unknown }).__APP_VERSION__
  if (typeof injected === 'string' && injected.trim() !== '') return injected.trim()
  try {
    const v = getAppConfig().version?.version
    if (typeof v === 'string' && v.trim() !== '') return v.trim()
  } catch { /* ignore unconfigured test host */ }
  return 'unknown'
}

const parseUrlSafe = (rawUrl: string): URL | null => {
  try {
    const locOrigin = (globalThis as { location?: { origin?: unknown } }).location?.origin
    return typeof locOrigin === 'string' && locOrigin.startsWith('http')
      ? new URL(rawUrl, locOrigin)
      : new URL(rawUrl)
  } catch {
    return null
  }
}

const isManagedBuiltinRequest = (request: NativeNetworkRequest): boolean => {
  if (request.providerKind === 'ours') return true
  if (
    request.providerKind === 'deepseek' ||
    request.providerKind === 'anthropic' ||
    request.providerKind === 'openai'
  ) {
    return false
  }
  const parsed = parseUrlSafe(request.url)
  if (parsed === null) return false

  // Web 同源反代至受管网关路径（/v1/*、/api/v1/*、/compact-api/*）
  const locOrigin = (globalThis as { location?: { origin?: unknown } }).location?.origin
  if (
    typeof locOrigin === 'string' &&
    parsed.origin === locOrigin &&
    (parsed.pathname.startsWith('/v1/') ||
      parsed.pathname === '/v1' ||
      parsed.pathname.startsWith('/api/v1/') ||
      parsed.pathname === '/api/v1' ||
      parsed.pathname.startsWith('/compact-api/'))
  ) {
    return true
  }

  try {
    const endpoints = getAppConfig().endpoints
    const candidates: readonly (string | undefined)[] = [
      endpoints.chatBaseUrl,
      endpoints.consume?.baseUrl,
      endpoints.pay?.baseUrl,
      typeof (endpoints.contextCompaction as { baseUrl?: unknown } | undefined)?.baseUrl === 'string'
        ? (endpoints.contextCompaction as { baseUrl: string }).baseUrl
        : undefined,
    ]
    for (const candidate of candidates) {
      if (typeof candidate === 'string' && candidate.trim() !== '') {
        try {
          if (new URL(candidate).origin === parsed.origin) return true
        } catch { /* skip invalid candidate */ }
      }
    }
  } catch { /* bare unit test without app-config */ }
  return false
}

const endpointCompressionKey = (rawUrl: string): string => {
  const parsed = parseUrlSafe(rawUrl)
  return parsed ? `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}` : (rawUrl.split(/[?#]/)[0] ?? rawUrl)
}

export const resetNativeUnsupportedGzipCache = (): void => {
  unsupportedGzipEndpoints.clear()
}

const prepareOutboundRequest = async (
  request: NativeNetworkRequest,
  allowCompression = true,
): Promise<{
  readonly headers: Record<string, string> | undefined
  readonly body: unknown
  readonly compressed: boolean
  readonly endpointKey: string
  readonly sentClientRequestId: string | undefined
}> => {
  const builtin = isManagedBuiltinRequest(request)
  const explicitThirdParty =
    request.providerKind === 'deepseek' ||
    request.providerKind === 'anthropic' ||
    request.providerKind === 'openai'
  const method = (request.method ?? 'GET').toUpperCase()
  const endpointKey = endpointCompressionKey(request.url)

  let headers: Record<string, string> | undefined
  let sentClientRequestId: string | undefined
  let hasContentEncoding = false

  if (request.headers !== undefined || builtin) {
    headers = {}
    for (const [key, value] of Object.entries(request.headers ?? {})) {
      const lower = key.toLowerCase()
      if (FORBIDDEN_HEADERS.has(lower) || lower.startsWith('x-internal-')) continue
      if (
        explicitThirdParty &&
        (lower.startsWith('x-jingluo-') || lower.startsWith('x-billing-') || lower === 'x-client-request-id')
      ) {
        continue
      }
      if (lower === 'content-encoding') hasContentEncoding = true
      if (lower === 'x-client-request-id' && value.trim() !== '') sentClientRequestId = value.trim()
      headers[key] = value
    }

    if (builtin) {
      const hasHeader = (targetLower: string) =>
        Object.keys(headers!).some((k) => k.toLowerCase() === targetLower)
      if (!hasHeader('x-request-id')) headers['X-Request-Id'] = createTraceId()
      if (!hasHeader('x-client-version')) headers['X-Client-Version'] = readClientVersion()
      if (!sentClientRequestId) {
        sentClientRequestId = request.clientRequestId?.trim() || createTraceId()
        headers['X-Client-Request-Id'] = sentClientRequestId
      }
      const billingRoundId = request.billingRoundId?.trim()
      if (billingRoundId && !hasHeader('x-billing-round-id')) {
        const attempt =
          typeof request.attempt === 'number' && Number.isFinite(request.attempt) && request.attempt >= 1
            ? Math.trunc(request.attempt)
            : 1
        headers['X-Billing-Round-Id'] = `${billingRoundId}:${attempt}`
      }
      if (request.feature && !hasHeader('x-jingluo-feature')) {
        headers['X-Jingluo-Feature'] = request.feature
      }
    }
  }

  const rawBody = isBinaryRequestBody(request.body) ? request.body : (request.body as unknown)
  const shouldAttemptGzip =
    allowCompression &&
    request.compressBody !== false &&
    (request.compressBody === true || builtin) &&
    (method === 'POST' || method === 'PUT' || method === 'PATCH') &&
    !hasContentEncoding &&
    !unsupportedGzipEndpoints.has(endpointKey)

  if (shouldAttemptGzip) {
    let rawBytes: Uint8Array | null = null
    if (typeof request.body === 'string' && request.body.length >= 512) {
      const encoded = utf8Encoder.encode(request.body)
      if (encoded.byteLength >= UPLINK_GZIP_MIN_BYTES) rawBytes = encoded
    } else if (request.body instanceof Uint8Array && request.compressBody === true && request.body.byteLength >= UPLINK_GZIP_MIN_BYTES) {
      rawBytes = request.body
    }
    if (rawBytes !== null) {
      const compressed = await gzipBytesOrNull(rawBytes)
      if (compressed !== null && compressed.byteLength < rawBytes.byteLength * UPLINK_GZIP_MAX_RATIO) {
        return {
          headers: headers === undefined ? { 'Content-Encoding': 'gzip' } : { ...headers, 'Content-Encoding': 'gzip' },
          body: compressed,
          compressed: true,
          endpointKey,
          sentClientRequestId,
        }
      }
    }
  }

  return { headers, body: rawBody, compressed: false, endpointKey, sentClientRequestId }
}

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
      if (value === undefined) { controller.enqueue(new Uint8Array(0)); return }
      controller.enqueue(value instanceof Uint8Array ? value : new Uint8Array(value as ArrayBufferLike))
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
      if (value === undefined) continue
      const chunk = value instanceof Uint8Array ? value : new Uint8Array(value as ArrayBufferLike)
      text += decoder.decode(chunk, { stream: true })
    }
    text += decoder.decode()
  } catch { /* best-effort error preview */ }
  await Promise.resolve(reader.cancel()).catch(() => undefined)
  return text.slice(0, limit)
}

/** 非 2xx 响应优先走宿主原生 `response.text()` 读取错误正文，绕过 Android `expo/fetch` 流封装丢体风险；必要时回退流式预览。 */
const readNonOkPreview = async (
  response: NativeFetchResponse,
  guard: { readonly signal: AbortSignal },
): Promise<string> => {
  if (typeof response.text === 'function') {
    let onAbort: (() => void) | undefined
    const textPromise = response.text().then(
      (text) => ({ ok: true as const, text: typeof text === 'string' ? text.slice(0, BODY_PREVIEW_LIMIT) : '' }),
      () => ({ ok: false as const, text: '' }),
    )
    const abortPromise = new Promise<{ readonly ok: false; readonly text: string }>((resolve) => {
      if (guard.signal.aborted) {
        resolve({ ok: false, text: '' })
        return
      }
      onAbort = () => resolve({ ok: false, text: '' })
      guard.signal.addEventListener('abort', onAbort, { once: true })
    })
    try {
      const settled = await Promise.race([textPromise, abortPromise])
      if (settled.ok && settled.text !== '') {
        return settled.text
      }
      if (guard.signal.aborted || response.body === null || response.bodyUsed === true) {
        return settled.text
      }
    } finally {
      if (onAbort !== undefined) {
        guard.signal.removeEventListener('abort', onAbort)
      }
    }
  }
  return response.body === null ? '' : await readPreview(response.body, BODY_PREVIEW_LIMIT)
}

export const createNativeNetworkPort = (options: NativeNetSseOptions = {}): NativeNetworkPort => {
  const doFetch: NativeFetch = options.fetch ?? hostFetch
  const send = async (request: NativeNetworkRequest, callOptions?: NetworkCallOptions) => {
    const guard = beginCall(request as NetworkRequest, callOptions?.signal)
    const prepared = await prepareOutboundRequest(request, true)
    try {
      let response = await doFetch(request.url, {
        method: request.method ?? 'GET',
        ...(prepared.headers === undefined ? {} : { headers: prepared.headers }),
        ...(prepared.body === undefined ? {} : { body: prepared.body }),
        signal: guard.signal,
      })
      // 若网关不支持上行 Gzip（返回 415），记住该端点并以原始明文自动重发一次
      if (prepared.compressed && response.status === 415) {
        unsupportedGzipEndpoints.add(prepared.endpointKey)
        if (response.body !== null) {
          await Promise.resolve(response.body.getReader().cancel()).catch(() => undefined)
        }
        const plain = await prepareOutboundRequest(request, false)
        response = await doFetch(request.url, {
          method: request.method ?? 'GET',
          ...(plain.headers === undefined ? {} : { headers: plain.headers }),
          ...(plain.body === undefined ? {} : { body: plain.body }),
          signal: guard.signal,
        })
      }
      return { guard, response, sentClientRequestId: prepared.sentClientRequestId }
    } catch (error) {
      guard.release()
      throw guard.classify(error)
    }
  }
  const toHeadersWithTrace = (response: NativeFetchResponse, sentClientRequestId?: string): Record<string, string> => {
    const headers = normalizeHeaders(response.headers)
    if (sentClientRequestId !== undefined && headers['x-client-request-id'] === undefined) {
      headers['x-client-request-id'] = sentClientRequestId
    }
    return headers
  }
  const toRaw = (response: NativeFetchResponse, headers: Record<string, string>): RawResponse => ({
    status: response.status,
    headers,
    body: response.body === null ? null : toByteStream(response.body),
  })
  const buildHttpStatusError = async (
    guard: ReturnType<typeof beginCall>,
    response: NativeFetchResponse,
    headers: Record<string, string>,
  ): Promise<NetworkError> => {
    const bodyText = await readNonOkPreview(response, guard)
    guard.release()
    const { requestId, clientRequestId } = requestTraceOf(headers)
    return new NetworkError('http-status', `HTTP ${response.status}`, {
      status: response.status,
      headers,
      bodyText,
      ...(clientRequestId === undefined ? {} : { clientRequestId }),
      ...(requestId === undefined ? {} : { serverRequestId: requestId }),
    })
  }

  return {
    async fetchStream(request, callOptions) {
      const { guard, response, sentClientRequestId } = await send(request, callOptions)
      const headers = toHeadersWithTrace(response, sentClientRequestId)
      if (response.status < 200 || response.status > 299) {
        throw await buildHttpStatusError(guard, response, headers)
      }
      return settleStream(guard, toRaw(response, headers))
    },
    async fetchJson<T = unknown>(request: NativeNetworkRequest, callOptions?: NetworkCallOptions): Promise<NetworkJsonResponse<T>> {
      const { guard, response, sentClientRequestId } = await send(request, callOptions)
      const headers = toHeadersWithTrace(response, sentClientRequestId)
      if (response.status < 200 || response.status > 299) {
        throw await buildHttpStatusError(guard, response, headers)
      }
      return settleJson<T>(guard, toRaw(response, headers))
    },
    async openSse(request, sseOptions) {
      if (sseOptions.signal?.aborted === true) {
        throw new NetworkError('aborted', 'request aborted before start', { original: sseOptions.signal.reason })
      }
      const { guard, response, sentClientRequestId } = await send(request, sseOptions)
      guard.clearBudget()
      const status = response.status
      const headers = normalizeHeaders(response.headers)
      if (sentClientRequestId !== undefined && headers['x-client-request-id'] === undefined) {
        headers['x-client-request-id'] = sentClientRequestId
      }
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
          const bodyText = await readNonOkPreview(response, guard)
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
