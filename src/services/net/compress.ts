/**
 * 上行请求体 Gzip 压缩与 415 降级记忆（进程内）。
 *
 * - 当请求开启 `compressBody: true`（或发往内置/自有网关且未显式关闭）且序列化后的
 *   UTF-8 请求体 >= 2048 字节时，使用 `fflate.gzipSync` 将正文压为 `Uint8Array`，
 *   自动附加 `Content-Encoding: gzip`。
 * - 若网关返回 `415 Unsupported Media Type`，由传输层降级明文重发一次并在进程内记住
 *   该端点不支持上行压缩，后续发往同一端点的请求直接跳过压缩。
 */
import { gzipSync } from 'fflate'
import type { NetworkRequest } from './port.js'

export const UPLINK_GZIP_MIN_BYTES = 2048

const unsupportedCompressionEndpoints = new Set<string>()
const encoder = new TextEncoder()

export const compressionEndpointKey = (url: string): string => {
  try {
    const parsed = new URL(url)
    return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`
  } catch {
    return url.split(/[?#]/)[0] ?? url
  }
}

export const isCompressionUnsupported = (url: string): boolean =>
  unsupportedCompressionEndpoints.has(compressionEndpointKey(url))

export const markCompressionUnsupported = (url: string): void => {
  unsupportedCompressionEndpoints.add(compressionEndpointKey(url))
}

export const resetCompressionCache = (): void => {
  unsupportedCompressionEndpoints.clear()
}

const hasContentEncoding = (headers?: Record<string, string>): boolean => {
  if (!headers) {
    return false
  }
  return Object.keys(headers).some((key) => key.toLowerCase() === 'content-encoding')
}

export type CompressedRequestPlan = {
  readonly request: NetworkRequest
  readonly compressed: boolean
  readonly endpointKey: string
}

/** 按规则决定是否对请求体执行 gzip 压缩；不修改入参对象 */
export const prepareCompressedRequest = (
  request: NetworkRequest,
  builtin: boolean
): CompressedRequestPlan => {
  const endpointKey = compressionEndpointKey(request.url)
  if (request.compressBody === false) {
    return { request, compressed: false, endpointKey }
  }
  const enabled = request.compressBody === true || (request.compressBody !== false && builtin)
  if (!enabled || unsupportedCompressionEndpoints.has(endpointKey) || hasContentEncoding(request.headers)) {
    return { request, compressed: false, endpointKey }
  }
  let rawBytes: Uint8Array | null = null
  if (typeof request.body === 'string') {
    rawBytes = encoder.encode(request.body)
  } else if (request.body instanceof Uint8Array && request.compressBody === true) {
    rawBytes = request.body
  }
  if (rawBytes === null || rawBytes.byteLength < UPLINK_GZIP_MIN_BYTES) {
    return { request, compressed: false, endpointKey }
  }
  const gz = gzipSync(rawBytes)
  const headers: Record<string, string> = { ...(request.headers ?? {}), 'Content-Encoding': 'gzip' }
  return {
    request: { ...request, headers, body: gz },
    compressed: true,
    endpointKey,
  }
}
