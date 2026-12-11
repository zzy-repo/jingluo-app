/**
 * NetworkPort：流式网络的端口（P3-c）。
 *
 * 只描述「发请求、拿按字节的流 / JSON」和「出错时长什么样」，不含任何平台代码。
 * 适配器：web.ts（包装注入的 fetch）、fake.ts（回放脚本 / fixture，供测试）。
 * 合同见 tests/helpers/network-port-contract.mjs，两个适配器必须同时通过。
 *
 * 两条**分层**约定（P3-i 接线时定的，改动前先读 evidence/w5-1-report.md）：
 * 1. **端口无副作用**：401 之后要「记一次这把 Key 已失效」（#303 问题 3）这类副作用不在这里做。
 *    端口只把 `status: 401` 如实交给调用方，由接线层（`api/client.ts` 的 request 包装）决定记账与文案
 *    —— 端口不认识 store、不认识诊断、不认识 Key 状态。
 * 2. **端口的错误分类只管「网络与字节」**：NetworkErrorKind 是传输层的五档，
 *    SSE 语义（上游错误帧 / 未到 message_stop / 正文空闲超时）不在端口里，由上层定 kind。
 *    `ApiError.kind ↔ NetworkErrorKind` 的整张映射表见 `api/client.ts` 的 `NETWORK_ERROR_KINDS`。
 */
import type { ContextSyncCallOption } from '../../../packages/core/src/contextSync/index.js'

/** 统一错误分类：network 连接/读取失败；timeout 超预算；aborted 调用方取消；http-status 非 2xx；protocol 响应体不是约定格式 */
export type NetworkErrorKind = 'network' | 'timeout' | 'aborted' | 'http-status' | 'protocol'

/** http-status 错误里保留的响应正文预览上限（字节）；防止把整个错误页读进内存 */
export const BODY_PREVIEW_LIMIT = 8192

export type NetworkErrorInit = {
  /** 仅 http-status：状态码 */
  status?: number
  /** 仅 http-status：响应头（键小写） */
  headers?: Record<string, string>
  /** 仅 http-status：响应正文的前 BODY_PREVIEW_LIMIT 字节（UTF-8 解码，读不到为空串） */
  bodyText?: string
  /** 本次物理请求的客户端追踪 ID */
  clientRequestId?: string
  /** 服务端回显的请求 ID（x-request-id / x-client-request-id） */
  serverRequestId?: string
  original?: unknown
}

export class NetworkError extends Error {
  readonly kind: NetworkErrorKind
  /** 底层原始错误。不用 Error 的 cause 构造选项：它被能力盘点登记为高于 WebView 83 基线的 API（docs/capabilities/api.md） */
  override readonly cause?: unknown
  readonly status?: number
  readonly headers?: Record<string, string>
  readonly bodyText?: string
  readonly clientRequestId?: string
  readonly serverRequestId?: string

  constructor(kind: NetworkErrorKind, message: string, init: NetworkErrorInit = {}) {
    super(message)
    this.name = 'NetworkError'
    this.kind = kind
    this.status = init.status
    this.headers = init.headers
    this.bodyText = init.bodyText
    this.clientRequestId = init.clientRequestId
    this.serverRequestId = init.serverRequestId
    this.cause = init.original
  }
}

export const isNetworkError = (value: unknown): value is NetworkError => value instanceof NetworkError

/** 请求体：只要适配器能原样交给底层即可（上传走 FormData，语音合成 / 对话走字符串） */
export type NetworkBody = string | Uint8Array | FormData | Blob | URLSearchParams

export type NetworkRequestFeature =
  | 'chat'
  | 'auto_title'
  | 'compaction'
  | 'billing'
  | 'auth'
  | 'telemetry'

export type NetworkProviderKind = 'deepseek' | 'anthropic' | 'openai' | 'ours'

export type NetworkRequest = {
  url: string
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  headers?: Record<string, string>
  body?: NetworkBody
  /**
   * 预算（毫秒）。fetchStream 只覆盖「到响应头」，之后长回答的正文不受它限制（空闲超时由 SSE 层负责）；
   * fetchJson 覆盖到正文读完。不传 / 非正数表示不设限。
   */
  timeoutMs?: number
  /** 客户端为本次请求指定的追踪 ID（未传时由传输层每次物理请求自动生成） */
  clientRequestId?: string
  /** 计费轮次幂等键（发往内置/自有网关时自动编码为 `${billingRoundId}:${attempt ?? 1}`） */
  billingRoundId?: string
  /** 当前重试尝试序号（1 起，缺省为 1） */
  attempt?: number
  /** 调用所属业务来源 */
  feature?: NetworkRequestFeature
  /** 是否开启上行 Gzip 压缩（默认对内置网关在 body >= 2048B 时生效） */
  compressBody?: boolean
  /** 显式标识请求指向的渠道类型；第三方渠道严禁注入私有协议头 */
  providerKind?: NetworkProviderKind
  /** 显式开启紧凑流式帧协商（X-Jingluo-Wire: compact-v1） */
  streamWire?: boolean
}

export type NetworkCallOptions = {
  /** 调用方取消：请求前就已 aborted 直接抛 aborted；正文读取阶段 abort 让读取以 aborted 失败 */
  signal?: AbortSignal
  /**
   * V1 热态增量同步（Delta Sync）：调用方声明「这次对话请求参与同步」。
   * 缺省 = 逐字节同旧路径；是否真正生效由 `contextSyncTransport.ts` 按 URL / 方法 / 请求体判定。
   * 端口本身不持有 tracker（由调用方注入，Web 与移动端各建各的实例）。
   */
  contextSync?: ContextSyncCallOption
}

export type NetworkStreamResponse = {
  status: number
  /** 响应头，键小写 */
  headers: Record<string, string>
  /** 按字节的正文；读取失败以 NetworkError（network / aborted）拒绝；cancel 会断开连接 */
  body: ReadableStream<Uint8Array>
  /**
   * 底层是否真的给了响应体（`raw.body !== null`）。
   *
   * 为什么必须单独回一个布尔：`body` 在本契约里**永远非空**（null 被归一成空流，见 call.ts 的
   * settleStream），只看 `body` 分不出两种完全不同的现场——
   *   · `hadBody: false` → 上游给了 200 却没有正文（网关空壳 / 非 SSE 的 HTML 首页），
   *     接线层应当按 protocol / 空响应处理，不能当「一帧都没来」的流读完就算了；
   *   · `hadBody: true` + 读到 0 字节 → 正文确实是空的，靠 SSE 帧计数判 stream_empty。
   * T4 链路 4（G4）实测的就是这个坑：接线后 `!response.body` 恒不成立，这条分支会变死代码。
   */
  hadBody: boolean
  /** 本次物理请求使用的客户端追踪 ID */
  clientRequestId?: string
  /** 服务端回显的请求 ID（x-request-id / x-client-request-id） */
  serverRequestId?: string
}

export type NetworkJsonResponse<T> = {
  status: number
  headers: Record<string, string>
  /** 空正文为 null */
  data: T | null
  /** 本次物理请求使用的客户端追踪 ID */
  clientRequestId?: string
  /** 服务端回显的请求 ID（x-request-id / x-client-request-id） */
  serverRequestId?: string
}

export interface NetworkPort {
  /** 只在 2xx 时返回；非 2xx 抛 http-status（带 status / headers / bodyText）。 */
  fetchStream(request: NetworkRequest, options?: NetworkCallOptions): Promise<NetworkStreamResponse>
  /** 同 fetchStream 的错误口径；正文不是合法 JSON 抛 protocol。 */
  fetchJson<T = unknown>(
    request: NetworkRequest,
    options?: NetworkCallOptions
  ): Promise<NetworkJsonResponse<T>>
}
