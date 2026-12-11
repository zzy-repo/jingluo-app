/**
 * NetworkPort 的 Web 适配器：包装全局 fetch。
 * fetch 通过选项注入（测试给假 fetch），默认取全局 fetch；本文件不引用任何浏览器宿主对象。
 *
 * A3（V1 HTTP 契约）起，这里同时是**契约头与请求追踪的唯一注入点**：
 * Web 端与移动端共用这一个适配器（移动端也是包一层全局 fetch），所以
 * 「每次 API 请求都带一个新的 X-Request-Id」只需在这里做一次，两端天然一致 ——
 * 交给各调用点自己拼，早晚会出现复用同一个 id 或漏带，那种日志比没有更糟。
 */
import { beginCall, headersToRecord, readServerRequestId, settleJson, settleStream } from './call.js'
import type { RawResponse } from './call.js'
import { markCompressionUnsupported, prepareCompressedRequest } from './compress.js'
import { beginGatewayRequest, finishGatewayRequest, isBuiltinGatewayRequest } from './gatewayRequest.js'
import { NetworkError } from './port.js'
import type { NetworkCallOptions, NetworkPort, NetworkRequest } from './port.js'

export type WebNetworkOptions = {
  /** 缺省用全局 fetch */
  fetch?: typeof fetch
}

const withClientId = (error: NetworkError, clientRequestId?: string): NetworkError =>
  clientRequestId === undefined || error.clientRequestId !== undefined
    ? error
    : new NetworkError(error.kind, error.message, {
        status: error.status,
        headers: error.headers,
        bodyText: error.bodyText,
        clientRequestId,
        serverRequestId: error.serverRequestId,
        original: error.cause,
      })

export const createWebNetworkPort = (options: WebNetworkOptions = {}): NetworkPort => {
  const doFetch: typeof fetch = options.fetch ?? ((input, init) => fetch(input as string, init))

  /** 发一次物理 HTTP 请求并拿到响应头；调用失败时已归一成 NetworkError 并释放守卫 */
  const sendPhysicalOnce = async (
    request: NetworkRequest,
    callOptions: NetworkCallOptions | undefined,
    isStream: boolean
  ) => {
    // 先建守卫：调用方已经取消时 beginCall 会直接抛，此时不该白生成一个 request id
    const guard = beginCall(request, callOptions?.signal)
    // 契约头：X-Request-Id / X-Client-Version，并对内置/自有网关注入 X-Client-Request-Id / X-Billing-Round-Id / X-Jingluo-*
    const gateway = beginGatewayRequest(request.headers, {
      url: request.url,
      providerKind: request.providerKind,
      clientRequestId: request.clientRequestId,
      billingRoundId: request.billingRoundId,
      attempt: request.attempt,
      feature: request.feature,
      streamWire: request.streamWire,
      isStream,
    })
    let response: Response
    try {
      response = await doFetch(request.url, {
        method: request.method ?? 'GET',
        headers: gateway.headers,
        body: request.body as BodyInit | undefined,
        signal: guard.signal,
      })
    } catch (error) {
      guard.release()
      const classified = withClientId(guard.classify(error), gateway.clientRequestId)
      // 没拿到响应头也要收口：否则「DNS 失败 / 连不上」这类请求在日志里没有 id 可对账
      finishGatewayRequest(gateway, { failureKind: classified.kind })
      throw classified
    }
    const raw: RawResponse = {
      status: response.status,
      headers: headersToRecord(response.headers),
      body: response.body,
    }
    // 响应头到手即记账：网关回显的 X-Request-Id、状态码、Retry-After 都进这次请求的追踪上下文
    finishGatewayRequest(gateway, { status: raw.status, responseHeaders: raw.headers })
    return {
      guard,
      raw,
      requestId: gateway.requestId,
      clientRequestId: gateway.clientRequestId,
      serverRequestId: readServerRequestId(raw.headers),
    }
  }

  /** 带上行 Gzip 压缩与 415 自动明文降级重试 */
  const sendOnce = async (
    request: NetworkRequest,
    callOptions: NetworkCallOptions | undefined,
    isStream: boolean
  ) => {
    const builtin = isBuiltinGatewayRequest({ url: request.url, providerKind: request.providerKind })
    const prepared = prepareCompressedRequest(request, builtin)
    const first = await sendPhysicalOnce(prepared.request, callOptions, isStream)
    if (prepared.compressed && first.raw.status === 415) {
      await first.raw.body?.cancel().catch(() => undefined)
      first.guard.release()
      markCompressionUnsupported(prepared.endpointKey)
      if (callOptions?.signal?.aborted) {
        throw new NetworkError('aborted', 'request aborted', {
          clientRequestId: first.clientRequestId,
          original: callOptions.signal.reason,
        })
      }
      // 降级明文重发一次（不带 Content-Encoding: gzip），并分配新的物理请求 ID
      return sendPhysicalOnce({ ...request, clientRequestId: undefined, compressBody: false }, callOptions, isStream)
    }
    return first
  }

  /**
   * 热态增量同步（V1）只在这里接线：命中条件的对话请求由 `contextSyncTransport.ts` 应用 prepare、
   * 观测响应头并在 409 时静默重发；其余请求原样走 `sendOnce`，与接入前完全一致。
   */
  const send = async (request: NetworkRequest, callOptions: NetworkCallOptions | undefined, isStream: boolean) => {
    if (callOptions?.contextSync?.eligible !== true) {
      return sendOnce(request, callOptions, isStream)
    }
    const { sendWithContextSync } = await import('./contextSyncTransport.js')
    return sendWithContextSync((req, opts) => sendOnce(req, opts, isStream), request, callOptions)
  }

  return {
    async fetchStream(request, callOptions) {
      const { guard, raw, clientRequestId } = await send(request, callOptions, true)
      return settleStream(guard, raw, false, { clientRequestId })
    },
    async fetchJson(request, callOptions) {
      const { guard, raw, clientRequestId } = await send(request, callOptions, false)
      return settleJson(guard, raw, { clientRequestId })
    },
  }
}
