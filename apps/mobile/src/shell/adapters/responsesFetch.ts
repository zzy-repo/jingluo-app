/**
 * 把 App 的 `NetworkPort` 接到 SDK 的 `FetchLike` 上。
 *
 * 为什么不直接用 `globalThis.fetch`：RN 的 `fetch` 响应体**不保证**是标准 `ReadableStream`
 * （见 `infrastructure/platform/native/netSseNative.ts` 开头那段），SDK 的流式解析要的就是
 * ReadableStream。App 里已经有真流式通路：`NetworkPort.fetchStream`（Web = net/web.ts，
 * 原生 = expo/fetch 包装），返回 `{ status, headers, body: ReadableStream<Uint8Array>, hadBody }`。
 * 这里只做形状转换，不另开一条网络路径。
 *
 * 认证**按轮**：`readAuthorization()` 每次出站前现取同一模型来源的凭据，
 * 不在适配器里缓存 token、也不持有任何可变字段 —— 切号 / 换 Key 后下一轮自动生效，
 * 不存在「共享 mutable token」被两轮同时改写的窗口。
 *
 * 这个文件**不打印**任何 header / token / 正文。
 */
import type { FetchLike } from '../../../../../src/services/api/responses/index.js'
import { isNetworkError, type NetworkPort, type NetworkRequest } from '../../../../../src/services/net/port.js'
import { createStreamCadence } from '../../infrastructure/streamCadence.js'

type BodyCadence = ReturnType<ReturnType<typeof createStreamCadence>['snapshot']>

const observeBody = (
  body: ReadableStream<Uint8Array>,
  report: (summary: BodyCadence) => void,
): ReadableStream<Uint8Array> => {
  const cadence = createStreamCadence()
  const reader = body.getReader()
  let cancelled = false
  const finish = () => {
    reader.releaseLock()
    try { report(cadence.snapshot()) } catch { /* diagnostic only */ }
  }
  return new ReadableStream({
    async pull(controller) {
      let chunk: ReadableStreamReadResult<Uint8Array>
      try {
        chunk = await reader.read()
      } catch (error) {
        if (cancelled) return
        controller.error(error)
        finish()
        return
      }
      if (cancelled) return
      if (chunk.done) {
        controller.close()
        finish()
      } else {
        cadence.record(chunk.value.byteLength)
        controller.enqueue(chunk.value)
      }
    },
    async cancel(reason) {
      cancelled = true
      try { await reader.cancel(reason) } finally { finish() }
    },
  }, { highWaterMark: 0 })
}

const readAll = async (body: ReadableStream<Uint8Array>): Promise<string> => {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let text = ''
  for (;;) {
    const chunk = await reader.read()
    if (chunk.done) break
    text += decoder.decode(chunk.value, { stream: true })
  }
  text += decoder.decode()
  return text
}

export type ResponsesFetchDeps = {
  readonly network: NetworkPort
  /** 每轮现取；空/null = 不带 authorization（由上层决定该不该报错） */
  readonly readAuthorization: () => Promise<string | null> | string | null
  /** 访问令牌的头部形态（默认 Bearer；x-api-key 渠道传 'x-api-key'） */
  readonly authHeader?: 'bearer' | 'x-api-key'
  readonly onBodyCadence?: (summary: BodyCadence) => void
  readonly providerKind?: NetworkRequest['providerKind']
  readonly feature?: NetworkRequest['feature']
  readonly billingRoundId?: string
  readonly attempt?: number
  readonly compressBody?: boolean
  readonly createClientRequestId?: () => string
  readonly onOutboundClientRequestId?: (clientRequestId: string) => void
}

export const createResponsesFetch = (deps: ResponsesFetchDeps): FetchLike => async (url, init) => {
  if (init.signal?.aborted) throw new Error('Responses request aborted')
  const token = await deps.readAuthorization()
  // Credentials can resolve after the gateway has already timed out or stopped.
  if (init.signal?.aborted) throw new Error('Responses request aborted')
  const headers: Record<string, string> = { ...init.headers }
  const trimmed = (token ?? '').trim()
  if (trimmed !== '') {
    if (deps.authHeader === 'x-api-key') headers['x-api-key'] = trimmed
    else headers.authorization = `Bearer ${trimmed}`
  }

  let outboundClientRequestId: string | undefined
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === 'x-client-request-id' && v.trim() !== '') {
      outboundClientRequestId = v.trim()
      break
    }
  }
  if (outboundClientRequestId === undefined && init.method !== 'GET' && typeof deps.createClientRequestId === 'function') {
    const generated = deps.createClientRequestId().trim()
    if (generated !== '') {
      outboundClientRequestId = generated
      headers['X-Client-Request-Id'] = generated
    }
  }
  if (outboundClientRequestId !== undefined) {
    try {
      deps.onOutboundClientRequestId?.(outboundClientRequestId)
    } catch {
      // Observer must never fail outbound fetch.
    }
  }

  let response
  try {
    const request: NetworkRequest = {
      url,
      method: init.method as NetworkRequest['method'],
      headers,
      ...(init.method === 'GET' ? {} : { body: init.body }),
      ...(outboundClientRequestId === undefined ? {} : { clientRequestId: outboundClientRequestId }),
      ...(deps.providerKind === undefined ? {} : { providerKind: deps.providerKind }),
      ...(deps.feature === undefined ? {} : { feature: deps.feature }),
      ...(deps.billingRoundId === undefined ? {} : { billingRoundId: deps.billingRoundId }),
      ...(deps.attempt === undefined ? {} : { attempt: deps.attempt }),
      ...(deps.compressBody === undefined ? {} : { compressBody: deps.compressBody }),
    }
    response = await deps.network.fetchStream(request, init.signal === undefined ? {} : { signal: init.signal })
  } catch (error) {
    // 端口把非 2xx 视为错误（带 status / bodyText）：翻回 FetchLike 的 `ok:false` 形状，
    // 让 SDK 自己按 HTTP 语义决定怎么判 —— 这里不替它改写状态码，也不吞掉其它网络错误。
    if (isNetworkError(error) && error.kind === 'http-status') {
      const status = error.status ?? 0
      const bodyText = error.bodyText ?? ''
      return {
        ok: false,
        status,
        headers: { get: (name) => error.headers?.[name.toLowerCase()] ?? null },
        text: async () => bodyText,
        body: null,
      }
    }
    throw error
  }

  const status = response.status
  const body = deps.onBodyCadence !== undefined && status >= 200 && status < 300
    ? observeBody(response.body, deps.onBodyCadence)
    : response.body
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => response.headers?.[name.toLowerCase()] ?? null },
    text: () => readAll(body),
    body,
  }
}
