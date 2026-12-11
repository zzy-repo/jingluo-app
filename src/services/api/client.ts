import { Capacitor, CapacitorHttp } from '@capacitor/core'
import { translate, type TranslationMessage } from '../../i18n/index.js'
import type { ContextSyncCallOption } from '../../../packages/core/src/contextSync/index.js'
import {
  getBaseUrl,
  getCurrentSpec,
  getFilesUrl,
  getMessagesUrl,
  joinUrl,
  normalizeBaseUrl,
} from './apiConfig.js'
import { markKeyRejected } from './keyRejection.js'
import type { BillingDeliveryFailedInput } from '../diagnostics/collector.js'
import { isNetworkError } from '../net/port.js'
import type {
  NetworkError,
  NetworkErrorKind,
  NetworkRequest,
  NetworkRequestFeature,
  NetworkStreamResponse,
} from '../net/port.js'
import { createWebNetworkPort } from '../net/web.js'
import { resolveNetProbe } from '../net/probe.js'
import type { NetProbeResult } from '../net/probe.js'
import type { ProviderKind, ProviderSpec } from './providers.js'
import type { BillingReceipt } from './sse.js'
export { parseModelPayload, pickModelIds } from './modelPayload.js'
import {
  LIMITS,
  STREAM_FIRST_TOKEN_MS,
  STREAM_FIRST_TOKEN_THINKING_MS,
  STREAM_TOTAL_MS,
} from '../limits.js'

/**
 * 三段流式预算从本模块转出（2026-12）。
 *
 * 为什么在 `client.ts` 再导出一次、而不是让移动壳直接 import `services/limits.ts`：
 * `check:mobile-imports` 的棘轮按**跨层边**记账，多一条深引就多一条债。移动端的
 * `chatDeps.ts` 本来就要从这里取 `apiErrorFromThrown` / `streamTimedOut`，同一模块
 * 加命名导出不新增边；而超时阈值与这两个工厂本就是同一件事的两面，放在一起也更好找。
 */
export { STREAM_FIRST_TOKEN_MS, STREAM_FIRST_TOKEN_THINKING_MS, STREAM_TOTAL_MS }
import type {
  ApiErrorBody,
  CreateMessageRequest,
  FileObject,
  FilePurpose,
  MessageStreamEvent,
} from './types.js'

/**
 * 地址不再写死：每次请求都从当前生效的模型服务配置（providers.ts）取 baseUrl + apiPath，
 * 构建期的 __API_ORIGIN__ 只作为新建配置的预填值。
 */
/** 引用 Files API 上传的图片、调用 Anthropic 兼容 Files API 时必须携带 */
const FILES_BETA = 'files-api-2025-04-14'

/**
 * 上游把网页当接口数据返回（路径不匹配、网关报错页等）
 * 流在 message_start 之后、message_stop 之前结束（连接被掐断、代理超时、读到一半报错）
 * 请求在超时预算内没拿到响应头
 */
export type ApiErrorCode =
  | 'upstream_returned_html'
  | 'stream_interrupted'
  /** 响应头说是 SSE，但一个数据帧都没收到（#324） */
  | 'stream_empty'
  | 'request_timed_out'
  | 'stream_idle'
  /**
   * 「建连 / 首字 / 正文空闲」三段超时（2026-12，基准 `zzy/main` 的 #568 同一个口径）。
   *
   * 三个码必须分开，因为它们决定「能不能自动重试」：前两段一定还没出过字，
   * 重发不会重复内容也不会重复计费；第三段可能已经吐了半句，重发就是重复输出。
   * 界面的错误文案表（`chatErrorText.ts` 的 `pickTier`）也按这三个码分档。
   */
  | 'connect_timeout'
  | 'first_token_timeout'
  | 'idle_timeout'

export type ApiErrorKind =
  /** 非 2xx 响应 */
  | 'http'
  /** 流中返回的错误帧（如等待生成超时），随后连接关闭 */
  | 'stream'
  /** 请求没有到达服务端（断网、跨域被拦截等） */
  | 'network'
  /** 流在 message_stop 之前结束 */
  | 'interrupted'
  /** 响应不符合协议（如非 SSE 响应） */
  | 'protocol'
  /** 预算内没拿到响应头：上游把连接晾着（与没到达服务端、4xx/5xx 都不同） */
  | 'timeout'
  /**
   * 响应头已经到手、正文也开始了，但连续一段时间没有新数据（#150）。
   * 与 timeout 的区别是失败发生的位置，与 interrupted 的区别是连接没断、只是不动。
   */
  | 'idle'

export class ApiError extends Error {
  readonly kind: ApiErrorKind
  readonly status?: number
  /** 机器可读的错误码，给需要精确分支的调用方用 */
  readonly code?: ApiErrorCode
  readonly localMessage?: TranslationMessage
  /** 原始报错原文：只进日志与元信息，不上界面 */
  readonly detail?: string
  /**
   * 上游响应体里自带的机器可读错误码（`error.code` / `error.type` / 顶层 `code`）。
   * 与 `code` 分工不同：`code` 是本客户端自己定义的错误码，这里是**上游原话**，
   * 用来认「额度用完」这一类各家写法不统一的情况（#299）。
   */
  readonly upstreamCode?: string
  /** 本次物理请求的客户端追踪 ID */
  readonly clientRequestId?: string
  /** 服务端回显的请求 ID（x-request-id / x-client-request-id） */
  readonly serverRequestId?: string

  constructor(
    kind: ApiErrorKind,
    message: string | TranslationMessage,
    status?: number,
    code?: ApiErrorCode,
    detail?: string,
    upstreamCode?: string,
    requestMeta?: { clientRequestId?: string; serverRequestId?: string }
  ) {
    // 字段逐个赋值（不用 TS 参数属性）：单测直接在 Node 里 import 这个模块跑真代码。
    super(typeof message === 'string' ? message : translate(message.key, message.params))
    this.name = 'ApiError'
    this.kind = kind
    this.status = status
    this.code = code
    this.detail = detail
    this.upstreamCode = upstreamCode
    this.clientRequestId = requestMeta?.clientRequestId
    this.serverRequestId = requestMeta?.serverRequestId
    this.localMessage = typeof message === 'string' ? undefined : message
  }
}

/**
 * **映射表（G5）**：NetworkPort 的五档错误 → ApiError.kind。
 *
 * 为什么要有这张表（T4 链路 5 实测的三个缺口）：
 * - `stream`（上游 SSE 错误帧）、`interrupted`（流没走到 message_stop）、`idle`（正文阶段空闲超时）
 *   在端口里**没有也不该有**落点：它们是 SSE 语义，端口只管字节。这三项由本层/SSE 层定 kind，
 *   见下面的 `UPPER_LAYER_API_KINDS`；
 * - 反向上端口有 `aborted` 而 ApiError 没有这个 kind —— 这里取 `null`：**取消不进 ApiError**。
 *   用户点停止不是「接口失败」，上层（store.ts）按 `signal.aborted` 判定 `stopped`，
 *   `request()` 则把调用方自己的取消原因（AbortError）原样抛出去，与走端口之前一致；
 * - `http` 那格是压平的：端口只给 status / headers / bodyText，401/402/413/429 的分档仍在
 *   `api/errors.ts` 的 `classifyStatus`，401 → `markKeyRejected` 的副作用在本层（见 `httpStatusError`）。
 */
export const NETWORK_ERROR_KINDS: Record<NetworkErrorKind, ApiErrorKind | null> = {
  network: 'network',
  timeout: 'timeout',
  'http-status': 'http',
  protocol: 'protocol',
  aborted: null,
}

/**
 * 反方向：这 3 个 ApiError.kind 在端口里没有落点，由上层定（端口只管字节，不懂 SSE 语义）。
 * - `stream`：上游在流里回的错误帧，`streamMessage` / `streamOpenAIMessage` 判定后直接抛；
 * - `interrupted`：流没走到 message_stop（含 `stream_empty` 的 0 帧），`frames` 计数与收尾逻辑判定；
 * - `idle`：正文阶段连续没有新数据，接 `sse.ts` 的 `StreamIdleTimeoutError`（#150）。
 */
export const UPPER_LAYER_API_KINDS: readonly ApiErrorKind[] = ['stream', 'interrupted', 'idle']

/**
 * 断流：流在 message_start 之后、message_stop 之前结束，或被读到一半掐断。
 * 与「请求没发出去」的网络错误分开：界面要明说连接中断，而不是「网络异常」。
 * 原因不猜测，原始报错只放 detail 给日志。
 */
const streamInterrupted = (detail?: string): ApiError =>
  new ApiError(
    'interrupted',
    { key: 'replyStreamInterrupted' },
    undefined,
    'stream_interrupted',
    detail
  )

/**
 * 空流（#324）：响应头说这是 `text/event-stream`，却一个数据帧都没来。
 *
 * 实测形态（官方端点 2026-11-19）：`200 + text/event-stream` 的响应，body 里连
 * `message_start` 都没有（或 200 + JSON 而不是 SSE）。改前它与「说到一半断了」共用
 * 「连接中断」，用户会以为是自己网络；两者该重试的理由不同，所以单独给一个 code：
 * `kind` 仍是 interrupted（都属于「流没有正常收尾」），但文案说「上游这次什么都没返回，可以重试」。
 */
const streamEmpty = (detail?: string): ApiError =>
  new ApiError('interrupted', { key: 'replyEmptyStream' }, undefined, 'stream_empty', detail)

const isErrorBody = (value: unknown): value is ApiErrorBody =>
  typeof value === 'object' &&
  value !== null &&
  'error' in value &&
  typeof (value as ApiErrorBody).error?.message === 'string'

/** 从 `{ code, type }` 这类对象里取第一个非空字符串（上游 code 的两种放法） */
const readCodeField = (value: unknown): string | undefined => {
  if (typeof value !== 'object' || value === null) {
    return undefined
  }
  const entry = value as { code?: unknown; type?: unknown }
  for (const candidate of [entry.code, entry.type]) {
    if (typeof candidate === 'string' && candidate.trim() !== '') {
      return candidate.trim()
    }
  }
  return undefined
}

/**
 * 上游错误体里的机器可读错误码：优先 `error.code` / `error.type`（OpenAI 与多数网关），
 * 再看顶层 `code`（部分网关的写法）。不看顶层 `type`——Anthropic 的 `type` 恒为 "error"，
 * 取它只会得到一个没信息量的字符串。
 */
const readUpstreamCode = (body: unknown): string | undefined => {
  if (typeof body !== 'object' || body === null) {
    return undefined
  }
  const fromError = readCodeField((body as { error?: unknown }).error)
  if (fromError) {
    return fromError
  }
  const top = (body as { code?: unknown }).code
  return typeof top === 'string' && top.trim() !== '' ? top.trim() : undefined
}

/**
 * 错误响应正文 → 展示文案 + 上游机器可读 code。
 * HTTP（端口给的 bodyText 预览）与 protocol（接线层读到的正文）两条路共用同一口径，
 * 免得「端口报的 http 错误」与「协议错误」对同一份上游报错给出两种文案。
 */
const readErrorText = (text: string, fallback = ''): { message: string; upstreamCode?: string } => {
  let message = text || fallback
  let upstreamCode: string | undefined
  try {
    const body: unknown = JSON.parse(text)
    if (isErrorBody(body)) {
      message = body.error.message
    }
    upstreamCode = readUpstreamCode(body)
  } catch {
    // 非 JSON 响应体直接展示原文
  }
  return { message, upstreamCode }
}

const readErrorResponse = async (
  response: Response,
  kind: 'http' | 'protocol' = 'http',
  fallback = response.statusText
): Promise<ApiError> => {
  const text = await response.text().catch(() => '')
  const { message, upstreamCode } = readErrorText(text, fallback)
  return new ApiError(kind, message, response.status, undefined, undefined, upstreamCode)
}

/**
 * 上游返回了网页（text/html）：路径不匹配时网关常常 200 + 首页 HTML，
 * 这种响应绝不能当成回答渲染，统一转成明确错误。检查在状态码判断之前，
 * 避免 HTML 报错页的正文被当成错误信息展示。
 */
const isHtmlResponse = (response: Response): boolean =>
  (response.headers.get('Content-Type') ?? '').toLowerCase().includes('text/html')

/**
 * 「上游返回网页」时放进折叠区的**响应摘要**（#434）：content-type + 正文前 200 字符。
 *
 * 为什么要留这一份：改前这条失败只说「上游返回了网页」，用户和我们都不知道那个网页是
 * 谁的报错页（网关首页？404 页？证书提示页？）。摘要进折叠区（默认收起）而不是主文案，
 * 既能让用户主动展开核对，又不会把一屏 HTML 糊到界面上。
 */
const HTML_SNIPPET_CHARS = 200
/** 摘要本体：content-type + 正文前 200 字（换行 / 连续空白折叠成单空格） */
const htmlSnippetDetail = (rawContentType: string, body: string): string => {
  const contentType = rawContentType.trim() || '（上游未给出）'
  // 换行 / 连续空白折叠成单空格：HTML 源码里的缩进会把 200 字预算全吃掉
  const head = body.replace(/\s+/g, ' ').trim().slice(0, HTML_SNIPPET_CHARS)
  return head ? `content-type: ${contentType}\n${head}` : `content-type: ${contentType}`
}
const htmlResponseDetail = async (response: Response): Promise<string> =>
  htmlSnippetDetail(response.headers.get('Content-Type') ?? '', await response.text().catch(() => ''))

/**
 * 请求默认超时：与 probeProvider 的连通性探测同一口径（15 秒）—— 探测的默认预算就是这个数，
 * 由 `net/probe.ts` 的 NetProbe 端口计时（与 request() 走的是同一份 `call.ts` 预算实现）。
 * 只约束「拿到响应头」这一段——流式回答可能合法地持续很久，不在这里掐；
 * 正文读到一半断掉仍由 stream_interrupted 那条路负责（#41）。
 */
export const DEFAULT_REQUEST_TIMEOUT_MS = LIMITS.requestTimeoutMs

let requestTimeoutMs: number = DEFAULT_REQUEST_TIMEOUT_MS

/** 全局超时（毫秒）：合法正数生效，0 / NaN / 非数字一律回到默认，不做成「永不超时」 */
export const setRequestTimeout = (ms: number): void => {
  requestTimeoutMs = Number.isFinite(ms) && ms > 0 ? Math.round(ms) : DEFAULT_REQUEST_TIMEOUT_MS
}

export const getRequestTimeout = (): number => requestTimeoutMs

/**
 * 流式正文的空闲超时（#150）：响应头到手之后，到「读到下一段数据」之间最多允许多久没动静。
 *
 * 为什么是 45 秒：
 * - 15 秒（DEFAULT_REQUEST_TIMEOUT_MS）是建连预算，直接套到正文上太紧：弱网下长回答
 *   几十秒才吐下一个分片是常事（#133 的 S3 就是每 3 秒来 1 个字节），照这个数会误杀正常回答；
 * - 仓库里已有「连续 40 秒没有新字节就判死」的口径（history/urlImport.ts 的
 *   DOWNLOAD_STALL_MS），同为弱网下载场景，取同一个量级，不另立一套判据；
 * - 界面 60 秒会提示「等待时间较长，请稍后重试」（streamNotice 的 stalled 档），
 *   超时要在那之前落地，否则用户只看到一句「要不要停」却永远等不到结论；
 * - 这是「空闲」口径不是总时长：每读到一段新数据就重新计时，长回答持续出字永远不会被杀。
 */
export const STREAM_IDLE_TIMEOUT_MS = LIMITS.streamIdleTimeoutMs

let streamIdleTimeoutMs: number = STREAM_IDLE_TIMEOUT_MS

/** 空闲超时（毫秒）：合法正数生效，0 / NaN / 非数字一律回到默认，不做成「永不超时」 */
export const setStreamIdleTimeout = (ms: number): void => {
  streamIdleTimeoutMs = Number.isFinite(ms) && ms > 0 ? Math.round(ms) : STREAM_IDLE_TIMEOUT_MS
}

export const getStreamIdleTimeout = (): number => streamIdleTimeoutMs

/**
 * 空闲超时错误：独立的 kind + code，上层可以（也应该）与「请求超时」「断流」分开处理。
 * 文案复用 replyWaitingStalled（「等待时间较长，请稍后重试」）——语义是
 * 「等了太久、还能重来」，不是 requestTimeout 的「没有响应」；新增 i18n key 会和并行
 * 分支抢同一批文件，这一单先复用，等文案统一时再换专用 key（见 PR 说明）。
 */
const streamIdleTimedOut = (idleMs: number, detail?: string): ApiError =>
  new ApiError(
    'idle',
    { key: 'replyWaitingStalled' },
    undefined,
    'stream_idle',
    detail ?? `no data for ${idleMs}ms`
  )

/**
 * 毫秒 → 文案里的整秒数（下限 1 秒，避免「0 秒没有响应」这种读不通的话）。
 *
 * 抽出来是为了两件事：`requestTimedOut` 与 `streamTimedOut` 共用同一处 `/ 1000`，
 * 以及 `check:limits` 只登记一份换算豁免（它扫的是**字面量出现次数**）。
 */
const secondsOf = (ms: number): number => Math.max(1, Math.round(ms / 1000))

/** 超时与「没到达服务端」「4xx/5xx」分开：它有自己的 kind / code / 文案 */
const requestTimedOut = (timeoutMs: number, detail?: string): ApiError =>
  new ApiError(
    'timeout',
    { key: 'requestTimeout', params: { seconds: secondsOf(timeoutMs) } },
    undefined,
    'request_timed_out',
    detail
  )

/** 一段流式预算卡在哪（`connect` / `first_token` / `idle` / `total`），决定错误码与 kind */
export type StreamTimeoutStage = 'connect' | 'first_token' | 'idle' | 'total'

/**
 * 流式回答某一段预算耗尽的领域错误（2026-12「等 1000+ 秒」）。
 *
 * 为什么要有这个导出、而不是各处自己 `new ApiError`：`code` 与 `kind` 的搭配是有讲究的，
 * 写错一格就会让「零字自动重试」判不出可重试、或者让界面落到兜底档（"未知错误"）：
 * - `connect`（预算内没拿到响应头）→ `kind: 'timeout'` + `connect_timeout`，
 *   与 `requestTimedOut` 同一个语义（请求没发到服务端那一层）；
 * - `first_token` / `idle` / `total`（响应头到手之后的等待）→ `kind: 'idle'`，
 *   这正是 `classifyApiError` 判 `'idle'`、`isRetryableApiError` 判可重试的那一支。
 *
 * 文案复用 `replyWaitingStalled`（「等待时间较长，请稍后重试」）与
 * `requestTimeout`：语义分别是「等了太久、还能重来」和「多少秒没有响应」，
 * 与三段的实际处境一致；新增 i18n key 会与并行分支抢同一批词典文件，这一单先复用。
 */
export const streamTimedOut = (
  stage: StreamTimeoutStage,
  budgetMs: number,
  detail?: string
): ApiError => {
  if (stage === 'connect') {
    return new ApiError(
      'timeout',
      { key: 'requestTimeout', params: { seconds: secondsOf(budgetMs) } },
      undefined,
      'connect_timeout',
      detail ?? `no response headers within ${budgetMs}ms`
    )
  }
  const code: ApiErrorCode = stage === 'first_token' ? 'first_token_timeout' : 'idle_timeout'
  return new ApiError(
    'idle',
    { key: 'replyWaitingStalled' },
    undefined,
    code,
    detail ?? (stage === 'total' ? `stream exceeded total budget ${budgetMs}ms` : `no first token within ${budgetMs}ms`)
  )
}

export type RequestOptions = {
  /** 覆盖本次请求的预算（毫秒）；不传用 getRequestTimeout()。0 / 负数按默认值处理 */
  timeoutMs?: number
  /** V1 热态增量同步：原样透传给 NetworkPort（不传 = 与改动前逐字节相同） */
  contextSync?: ContextSyncCallOption
  /** 客户端追踪 ID（未传时由网络层每次物理请求自动生成） */
  clientRequestId?: string
  /** 计费轮次幂等键 */
  billingRoundId?: string
  /** 重试次数（1 起） */
  attempt?: number
  /** 调用所属业务来源 */
  feature?: NetworkRequestFeature
  /** 渠道类型（用于决定是否注入内置网关私有协议头） */
  providerKind?: ProviderKind
  /** 是否开启上行 Gzip 压缩 */
  compressBody?: boolean
  /** 是否协商紧凑流式帧（compact-v1） */
  streamWire?: boolean
}

type ResponseRequestMeta = {
  readonly clientRequestId?: string
  readonly serverRequestId?: string
}

const responseRequestMetaMap = new WeakMap<Response, ResponseRequestMeta>()

export const readResponseRequestMeta = (response: Response): ResponseRequestMeta => {
  const stored = responseRequestMetaMap.get(response)
  const headerServerId = (
    response.headers.get('x-request-id') ??
    response.headers.get('x-client-request-id') ??
    ''
  ).trim()
  return {
    ...(stored?.clientRequestId ? { clientRequestId: stored.clientRequestId } : {}),
    ...(stored?.serverRequestId
      ? { serverRequestId: stored.serverRequestId }
      : headerServerId
        ? { serverRequestId: headerServerId }
        : {}),
  }
}

const networkMetaOf = (error: NetworkError): { clientRequestId?: string; serverRequestId?: string } => {
  const headerId = (
    error.headers?.['x-request-id'] ??
    error.headers?.['x-client-request-id'] ??
    ''
  ).trim()
  const serverRequestId = error.serverRequestId ?? (headerId || undefined)
  return {
    ...(error.clientRequestId ? { clientRequestId: error.clientRequestId } : {}),
    ...(serverRequestId ? { serverRequestId } : {}),
  }
}

const attachRequestMetaToError = (error: ApiError, meta: ResponseRequestMeta): ApiError => {
  const clientRequestId = error.clientRequestId ?? meta.clientRequestId
  const serverRequestId = error.serverRequestId ?? meta.serverRequestId
  if (clientRequestId === error.clientRequestId && serverRequestId === error.serverRequestId) {
    return error
  }
  return new ApiError(
    error.kind,
    error.localMessage ?? error.message,
    error.status,
    error.code,
    error.detail,
    error.upstreamCode,
    { clientRequestId, serverRequestId }
  )
}

/**
 * 生产环境用的网络端口：Web 适配器包装全局 fetch。
 *
 * `createWebNetworkPort()` 内部的 fetch 是**调用时**才解析的（`web.ts` 里 `(input, init) => fetch(...)`），
 * 所以单测直接换 `globalThis.fetch` 依然生效，不需要给这里加注入开关。
 */
const networkPort = createWebNetworkPort()

/** 调用方取消时的原样错误（与 fetch 的 AbortError 同形）：取消不是接口失败，不包装成 ApiError */
const abortError = (): DOMException => new DOMException('The operation was aborted.', 'AbortError')

/**
 * 端口响应 → `Response` 形状。
 *
 * 为什么还原成 Response、而不是让调用点改用端口自己的类型：上传 / 删除附件 / 语音 / 嵌入 /
 * 自动标题 / 两条流式路径一共 6 个调用点全部按 `Response` 用（`.ok` / `.text()` / `.json()` / `.body`）。
 * 接线只该换「谁去发请求」，不该顺带改掉每个调用点的协议。
 *
 * `hadBody` 决定 body 是否为 null：端口把「底层没有正文」归一成空流（G4），这里用 hadBody
 * 把它还原成 null —— 下游那两处 `!response.body` 守卫（网页 / 非 SSE 落 protocol）才不是死代码。
 */
const toResponse = (response: NetworkStreamResponse): Response =>
  new Response(response.hadBody ? response.body : null, {
    status: response.status,
    headers: response.headers,
  })

/**
 * 非 2xx 的归一：先认「上游返回的是网页」（#434），再认 401 的 Key 记账（#303 问题 3），
 * 最后按状态码成档（401/402/413/429 的分档留给 `api/errors.ts` 的 classifyStatus）。
 *
 * 顺序与走端口之前一致：html 判定在 401 之前，所以网关那张 401 HTML 报错页不会被当成「Key 失效」。
 */
const httpStatusError = (error: NetworkError): ApiError => {
  const rawContentType = error.headers?.['content-type'] ?? ''
  const bodyText = error.bodyText ?? ''
  const reqMeta = networkMetaOf(error)
  if (rawContentType.toLowerCase().includes('text/html')) {
    return new ApiError(
      'protocol',
      { key: 'upstreamReturnedHtml' },
      error.status,
      'upstream_returned_html',
      // 折叠区的响应摘要（#434）：content-type + 正文前 200 字（端口给的是有上限的预览）
      htmlSnippetDetail(rawContentType, bodyText),
      undefined,
      reqMeta
    )
  }
  if (error.status === 401) {
    // 401 = 上游明确说这把 Key 不行：所有请求都走这里，所以在这里统一记一次，模型列表的
    // 自动探测随即停止。端口刻意无副作用（见 net/port.ts 的分层约定），记账只能落在这一层。
    markKeyRejected('request')
  }
  const { message, upstreamCode } = readErrorText(bodyText)
  return new ApiError('http', message, error.status, undefined, undefined, upstreamCode, reqMeta)
}

/**
 * 按 `NETWORK_ERROR_KINDS` 把端口错误翻成 ApiError（只收端口契约里的 NetworkError）。
 * `aborted` 那一格是 null：取消不进 ApiError，原样上抛（`request()` 已先把它换成调用方的原因）。
 */
const apiErrorFromNetwork = (error: NetworkError, timeoutMs: number): ApiError => {
  const apiKind = NETWORK_ERROR_KINDS[error.kind]
  const reqMeta = networkMetaOf(error)
  if (apiKind === null) {
    // 取消：不是接口失败，不包装
    throw error
  }
  if (error.kind === 'timeout') {
    // 文案要带预算秒数（「{seconds} 秒内没有响应」），端口的 message 只进 detail
    return attachRequestMetaToError(requestTimedOut(timeoutMs, error.message), reqMeta)
  }
  if (error.kind === 'http-status') {
    return httpStatusError(error)
  }
  if (error.kind === 'protocol') {
    return new ApiError('protocol', error.message, error.status, undefined, undefined, undefined, reqMeta)
  }
  return new ApiError(apiKind, error.message, undefined, undefined, undefined, undefined, reqMeta)
}

/**
 * 端口抛上来的**原始**错误 → ApiError（`NETWORK_ERROR_KINDS` 的第二处入口）。
 *
 * 为什么需要它：`request()` 是映射的常规入口，但移动端的对话传输自己开 SSE
 * （`apps/mobile/src/shell/adapters/chatDeps.ts` 直接调 `networkPort.fetchStream`），
 * 端口抛的 `NetworkError` 会原样冒到用例层。而 `toReplyError` 只认 `ApiError.kind`
 * （`API_ERROR_KINDS`），端口的 `kind: 'http-status'` 不在那张表里 —— 整条错误就被压成
 * `{ kind: 'stream', message: 'HTTP 401' }`：**状态码、上游 code、响应摘要全部消失**，
 * 「错误码 → 人话」那张表只能落进兜底档（四种 HTTP 失败一律显示「未知错误」）。
 *
 * 所以这里把 `apiErrorFromNetwork` 摊开成可复用的出口：两处入口共用同一张映射表，
 * 不各自维护一份（`httpStatusError` 里的 401 记账、HTML 判死、`readErrorText` 也就都跟着复用）。
 * 不是端口错误（已经是 ApiError / 业务自己的 ReplyError / 调用方取消）时返回 null，由调用方原样上抛。
 */
export const apiErrorFromThrown = (error: unknown, timeoutMs: number = requestTimeoutMs): ApiError | null => {
  if (error instanceof ApiError || !isNetworkError(error)) {
    return null
  }
  try {
    return apiErrorFromNetwork(error, timeoutMs)
  } catch {
    // `NETWORK_ERROR_KINDS['aborted'] === null`：取消不是接口失败，原样上抛（与 request() 同口径）
    return null
  }
}

/**
 * 所有接口请求的唯一出口：统一带超时，统一走 NetworkPort（P3-i 接线）。
 *
 * 分层：端口只管传输（预算 / abort / 字节流 / http-status，**无副作用**）；本层负责
 * ① 错误映射（`NETWORK_ERROR_KINDS`）② 401 的 Key 记账 ③ 把端口响应还原成 `Response` 形状。
 * 调用方取消仍抛原始 abort（不是接口错误），超时抛 kind='timeout' 的 ApiError。
 */
export const request = async (
  url: string,
  init: RequestInit,
  options: RequestOptions = {}
): Promise<Response> => {
  const timeoutMs =
    options.timeoutMs !== undefined && options.timeoutMs > 0 ? options.timeoutMs : requestTimeoutMs
  const callerSignal = init.signal ?? undefined
  let portResponse: NetworkStreamResponse
  try {
    portResponse = await networkPort.fetchStream(
      {
        url,
        method: (init.method as NetworkRequest['method'] | undefined) ?? 'GET',
        headers: init.headers as Record<string, string> | undefined,
        body: init.body as NetworkRequest['body'],
        timeoutMs,
        ...(options.clientRequestId === undefined ? {} : { clientRequestId: options.clientRequestId }),
        ...(options.billingRoundId === undefined ? {} : { billingRoundId: options.billingRoundId }),
        ...(options.attempt === undefined ? {} : { attempt: options.attempt }),
        ...(options.feature === undefined ? {} : { feature: options.feature }),
        ...(options.providerKind === undefined ? {} : { providerKind: options.providerKind }),
        ...(options.compressBody === undefined ? {} : { compressBody: options.compressBody }),
        ...(options.streamWire === undefined ? {} : { streamWire: options.streamWire }),
      },
      {
        signal: callerSignal,
        ...(options.contextSync === undefined ? {} : { contextSync: options.contextSync }),
      }
    )
  } catch (caught) {
    // 取消不进 ApiError（G5）：端口把「调用方取消」归一成 NetworkError('aborted')，
    // 这一支换回调用方自己的取消原因（AbortError），上层按 signal.aborted 认「用户主动停止」。
    const error = callerSignal?.aborted ? (callerSignal.reason ?? abortError()) : caught
    if (callerSignal?.aborted) {
      throw error
    }
    if (!isNetworkError(error)) {
      // 不是端口契约里的错误（例如响应对象本身畸形、读 headers 时炸的 TypeError）：
      // 原样上抛，不伪装成 network —— 上层按「未知故障」处理，与接线前一致。
      throw error
    }
    throw apiErrorFromNetwork(error, timeoutMs)
  }
  const response = toResponse(portResponse)
  const reqMeta: ResponseRequestMeta = {
    ...(portResponse.clientRequestId === undefined ? {} : { clientRequestId: portResponse.clientRequestId }),
    ...(portResponse.serverRequestId === undefined ? {} : { serverRequestId: portResponse.serverRequestId }),
  }
  responseRequestMetaMap.set(response, reqMeta)
  // 上游把网页当接口数据返回（路径不匹配、网关报错页）：判定留在接线层，端口不做 content-type 语义
  if (isHtmlResponse(response)) {
    throw new ApiError(
      'protocol',
      { key: 'upstreamReturnedHtml' },
      response.status,
      'upstream_returned_html',
      // 折叠区的响应摘要（#434）：content-type + 正文前 200 字
      await htmlResponseDetail(response),
      undefined,
      reqMeta
    )
  }
  return response
}

/** 没配服务地址时（Anthropic 协议必须自己填）先拦下，避免打到应用自身的相对路径 */
const ensureBaseUrl = (): void => {
  if (!getBaseUrl()) {
    throw new ApiError('network', { key: 'settingsBaseUrlRequired' })
  }
}

/**
 * 鉴权头完全按当前服务类型的 spec.auth 决定：
 * - 'x-api-key' → x-api-key + anthropic-version（Anthropic 风格，DeepSeek 官方同样接受）
 * - 'bearer'    → Authorization: Bearer（OpenAI 兼容服务类型）
 * beta 为 true 时附带 Files API 的 anthropic-beta。
 */
const sameHost = (url: string, other: string): boolean => {
  try {
    return new URL(url).host === new URL(other).host
  } catch {
    return false
  }
}

/**
 * anthropic-version 只在打「官方端点」时带：协议要求它，官方 CORS 白名单也放行；
 * 用户自填的中转大多只放行 x-api-key，带上会让浏览器预检失败（60010 实测）。
 */
const needsAnthropicVersion = (spec: ProviderSpec, baseUrl: string): boolean =>
  Boolean(
    spec.anthropicVersion && spec.defaults?.baseUrl && sameHost(baseUrl, spec.defaults.baseUrl)
  )

/**
 * 鉴权头完全按服务类型的 spec.auth 决定：
 * - 'x-api-key' → x-api-key（官方端点另带 anthropic-version，Anthropic 风格）
 * - 'bearer'    → Authorization: Bearer（OpenAI 兼容服务类型）
 * beta 为 true 时附带 Files API 的 anthropic-beta。
 *
 * `spec` 由调用方传入时就用它：探测/刷新这类「一次请求要同时决定路径和鉴权头」的场景，
 * 必须让两者来自**同一份 spec**，否则会拼出「A 渠道的路径 + B 渠道的鉴权头」这种请求。
 */
export const authHeaders = (
  apiKey: string,
  options: { beta?: boolean; baseUrl?: string; spec?: ProviderSpec } = {}
): Record<string, string> => {
  const spec = options.spec ?? getCurrentSpec()
  const baseUrl = options.baseUrl ?? getBaseUrl()
  const headers: Record<string, string> =
    spec.auth === 'bearer'
      ? { Authorization: `Bearer ${apiKey}` }
      : {
          'x-api-key': apiKey,
          ...(needsAnthropicVersion(spec, baseUrl)
            ? { 'anthropic-version': spec.anthropicVersion as string }
            : {}),
        }
  if (options.beta) {
    // Files API 和通过 file_id 引用图片时必传；纯文本聊天无需携带。
    headers['anthropic-beta'] = FILES_BETA
  }
  return headers
}

/** 用 GET {paths.models} 校验 API Key（不产生费用）；地址与鉴权头都取当前 spec，且同源解析一次 */
export const verifyApiKey = async (apiKey: string, signal?: AbortSignal): Promise<void> => {
  ensureBaseUrl()
  const spec = getCurrentSpec()
  const baseUrl = getBaseUrl()
  await request(joinUrl(baseUrl, spec.paths.models), {
    method: 'GET',
    headers: authHeaders(apiKey, { baseUrl, spec }),
    signal,
  })
}

/**
 * 当前渠道没有 Files API 时的本地失败（**不发任何请求**）：入口应当已经禁用，
 * 走到这里说明有别的调用路径绕过了入口——照样按不可上传处理，绝不猜一个端点去试。
 */
const uploadUnsupported = (): ApiError => new ApiError('protocol', { key: 'uploadChannelUnsupported' })

/** 当前渠道是否支持附件上传（`paths.files` 声明了才算） */
export const supportsFileUpload = (): boolean => Boolean(getCurrentSpec().paths.files)

/** 附件上传地址；没有能力时为 null（调用方必须先判，本模块不再猜路径） */
export const getUploadUrl = (): string | null => getFilesUrl()

/**
 * POST {paths.files} 上传附件（不设过期时间，会话里的历史附件一直可用）。
 * purpose 为 null 时不传该字段（图片）；purpose 必须排在 file 之前。
 *
 * 端点来自 spec 的显式声明（官方渠道 = `/anthropic/v1/files`），**不再是 `{messages}/files`**：
 * 那个拼接在 OpenAI 协议渠道下会变成 `/v1/chat/completions/files`（网关无此路由，404，#303）。
 */
export const uploadFile = async (
  apiKey: string,
  file: File,
  purpose: FilePurpose | null,
  signal?: AbortSignal
): Promise<FileObject> => {
  ensureBaseUrl()
  const url = getFilesUrl()
  if (!url) {
    throw uploadUnsupported()
  }
  const form = new FormData()
  if (purpose) {
    form.append('purpose', purpose)
  }
  form.append('file', file)
  const response = await request(url, {
    method: 'POST',
    headers: authHeaders(apiKey, { beta: true }),
    body: form,
    signal,
  })
  return (await response.json()) as FileObject
}

/** DELETE {paths.files}/{file_id}（无上传能力的渠道直接按不可上传失败，不发请求） */
export const deleteFile = async (apiKey: string, fileId: string): Promise<void> => {
  ensureBaseUrl()
  const url = getFilesUrl()
  if (!url) {
    throw uploadUnsupported()
  }
  await request(`${url}/${encodeURIComponent(fileId)}`, {
    method: 'DELETE',
    headers: authHeaders(apiKey, { beta: true }),
  })
}

const hasFile = (body: CreateMessageRequest) =>
  body.messages.some(
    (message) =>
      typeof message.content !== 'string' &&
      message.content.some((block) => block.type === 'image' || block.type === 'document')
  )

/**
 * 流式请求的耗时探针（Issue #306）：只报「什么时候到的」，不碰数据本身。
 *
 * 放在这一层而不是 store 里，是因为「响应头到手」这个时刻只有这里知道 ——
 * 调用方拿到的第一个事件已经是首字了，把两者混成一个时间点就永远分不出
 * 「上游排队慢」和「弱网吐字慢」（#101 的三条候选慢因）。
 */
export type StreamTimingHook = {
  /** 响应头到手（拿到 body 之前）：TTFB 到此为止 */
  onHeaders?: () => void
  /** 每收到一个流式事件（尚未 yield 给调用方） */
  onEvent?: () => void
}

export type StreamDeliveryVerdict = 'delivered' | 'partial' | 'undelivered'

export type StreamCallOptions = {
  readonly billingRoundId?: string
  readonly attempt?: number
  readonly clientRequestId?: string
  readonly feature?: NetworkRequestFeature
  readonly compressBody?: boolean
  readonly cancelNotifyUrl?: string
  readonly onReceipt?: (receipt: BillingReceipt) => void
  readonly onDeliveryVerdict?: (verdict: {
    readonly deliveryVerdict: StreamDeliveryVerdict
    readonly receivedAnswerChars: number
    readonly clientRequestId?: string
    readonly serverRequestId?: string
    readonly billingRoundId?: string
    readonly receipt?: BillingReceipt
    readonly stopReason?: 'user_stop'
  }) => void
}

const errorCodeForBilling = (error: ApiError): string =>
  error.code ?? error.upstreamCode ?? (error.status !== undefined ? `http_${error.status}` : error.kind)

const notifyCancelBestEffort = (
  url: string | undefined,
  apiKey: string,
  spec: ProviderSpec,
  payload: { clientRequestId?: string; billingRoundId?: string; stopReason: 'user_stop'; receivedAnswerChars: number }
): void => {
  if (!url) {
    return
  }
  void networkPort
    .fetchJson({
      url,
      method: 'POST',
      headers: {
        ...authHeaders(apiKey, { spec }),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
      timeoutMs: 3_000,
      providerKind: spec.kind,
      feature: 'chat',
      ...(payload.clientRequestId ? { clientRequestId: payload.clientRequestId } : {}),
      ...(payload.billingRoundId ? { billingRoundId: payload.billingRoundId } : {}),
    })
    .catch(() => undefined)
}

let billingDeliveryFailedRecorder: ((input: BillingDeliveryFailedInput) => unknown) | null = null
let billingRecorderReady: Promise<void> | null = null

const whenBillingRecorderReady = (): Promise<void> => {
  billingRecorderReady ??= import('../diagnostics/collector.js')
    .then((mod) => {
      const candidate = (mod as { recordBillingDeliveryFailed?: unknown }).recordBillingDeliveryFailed
      if (typeof candidate === 'function') {
        billingDeliveryFailedRecorder = candidate as (input: BillingDeliveryFailedInput) => unknown
      }
    })
    .catch(() => undefined)
  return billingRecorderReady
}

const reportStreamOutcome = async (
  isBuiltinBilling: boolean,
  streamOptions: StreamCallOptions | undefined,
  outcome: {
    deliveryVerdict: StreamDeliveryVerdict
    receivedAnswerChars: number
    clientRequestId?: string
    serverRequestId?: string
    receipt?: BillingReceipt
    error?: ApiError
    stopReason?: 'user_stop'
  }
): Promise<void> => {
  streamOptions?.onDeliveryVerdict?.({
    deliveryVerdict: outcome.deliveryVerdict,
    receivedAnswerChars: outcome.receivedAnswerChars,
    ...(outcome.clientRequestId === undefined ? {} : { clientRequestId: outcome.clientRequestId }),
    ...(outcome.serverRequestId === undefined ? {} : { serverRequestId: outcome.serverRequestId }),
    ...(streamOptions?.billingRoundId === undefined ? {} : { billingRoundId: streamOptions.billingRoundId }),
    ...(outcome.receipt === undefined ? {} : { receipt: outcome.receipt }),
    ...(outcome.stopReason === undefined ? {} : { stopReason: outcome.stopReason }),
  })
  if (
    outcome.deliveryVerdict === 'undelivered' &&
    outcome.stopReason !== 'user_stop' &&
    isBuiltinBilling
  ) {
    await whenBillingRecorderReady()
    billingDeliveryFailedRecorder?.({
      ...(outcome.clientRequestId === undefined ? {} : { clientRequestId: outcome.clientRequestId }),
      ...(streamOptions?.billingRoundId === undefined ? {} : { billingRoundId: streamOptions.billingRoundId }),
      ...(outcome.error ? { errorCode: errorCodeForBilling(outcome.error) } : {}),
      receivedAnswerChars: outcome.receivedAnswerChars,
      ...(outcome.error?.message ? { detail: outcome.error.message } : {}),
    })
  }
}

/**
 * OpenAI 兼容上游（spec.protocol = 'openai'）：POST {paths.messages}（通常 /v1/chat/completions）。
 * 请求体与响应流都经 openaiAdapter 双向翻译，向上层产出的仍是 Anthropic 风格事件，
 * 因此 UI 与 store 不需要任何分支。断流/脏数据由翻译器收尾，这里只把错误帧转成 ApiError。
 */
async function* streamOpenAIMessage(
  apiKey: string,
  body: CreateMessageRequest,
  signal: AbortSignal,
  timing?: StreamTimingHook,
  contextSync?: ContextSyncCallOption,
  streamOptions?: StreamCallOptions
): AsyncGenerator<MessageStreamEvent> {
  ensureBaseUrl()
  // spec 与地址/鉴权头来自同一份当前 spec：思考参数按它翻译（#297）
  const spec = getCurrentSpec()
  const isBuiltinBilling = spec.kind === 'ours' || Boolean(streamOptions?.billingRoundId)
  const messagesUrl = getMessagesUrl()
  const { OpenAIStreamError, toOpenAIRequest, translateOpenAIStream } = await import('./openaiAdapter.js')
  const { StreamIdleTimeoutError, readServerSentEvents } = await import('./sse.js')
  let response: Response
  try {
    response = await request(
      messagesUrl,
      {
        method: 'POST',
        headers: {
          ...authHeaders(apiKey, { spec }),
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
        },
        body: JSON.stringify(toOpenAIRequest(body, spec)),
        signal,
      },
      {
        ...(contextSync === undefined ? {} : { contextSync }),
        feature: streamOptions?.feature ?? 'chat',
        providerKind: spec.kind,
        streamWire: spec.kind === 'ours',
        ...(streamOptions?.compressBody !== undefined
          ? { compressBody: streamOptions.compressBody }
          : spec.kind === 'ours'
            ? { compressBody: true }
            : {}),
        ...(streamOptions?.clientRequestId === undefined ? {} : { clientRequestId: streamOptions.clientRequestId }),
        ...(streamOptions?.billingRoundId === undefined ? {} : { billingRoundId: streamOptions.billingRoundId }),
        ...(streamOptions?.attempt === undefined ? {} : { attempt: streamOptions.attempt }),
      }
    )
  } catch (error) {
    if (signal.aborted) {
      notifyCancelBestEffort(streamOptions?.cancelNotifyUrl, apiKey, spec, {
        clientRequestId: streamOptions?.clientRequestId,
        billingRoundId: streamOptions?.billingRoundId,
        stopReason: 'user_stop',
        receivedAnswerChars: 0,
      })
      await reportStreamOutcome(isBuiltinBilling, streamOptions, {
        deliveryVerdict: 'undelivered',
        receivedAnswerChars: 0,
        clientRequestId: streamOptions?.clientRequestId,
        stopReason: 'user_stop',
      })
    } else if (error instanceof ApiError) {
      await reportStreamOutcome(isBuiltinBilling, streamOptions, {
        deliveryVerdict: 'undelivered',
        receivedAnswerChars: 0,
        clientRequestId: error.clientRequestId ?? streamOptions?.clientRequestId,
        serverRequestId: error.serverRequestId,
        error,
      })
    }
    throw error
  }
  const reqMeta = readResponseRequestMeta(response)
  const clientRequestId = reqMeta.clientRequestId ?? streamOptions?.clientRequestId
  const serverRequestId = reqMeta.serverRequestId
  timing?.onHeaders?.()
  const contentType = response.headers.get('Content-Type') ?? ''
  if (!response.body || !contentType.includes('text/event-stream')) {
    const err = attachRequestMetaToError(await readErrorResponse(response, 'protocol', ''), {
      clientRequestId,
      serverRequestId,
    })
    await reportStreamOutcome(isBuiltinBilling, streamOptions, {
      deliveryVerdict: 'undelivered',
      receivedAnswerChars: 0,
      clientRequestId,
      serverRequestId,
      error: err,
    })
    throw err
  }
  let receivedAnswerChars = 0
  let hasThinking = false
  let sawMessageStop = false
  let latestReceipt: BillingReceipt | undefined
  let incompleteInfo: { frames: number; sawTerminal: boolean } = { frames: 0, sawTerminal: false }
  try {
    for await (const event of translateOpenAIStream(
      readServerSentEvents(response.body, signal, getStreamIdleTimeout()),
      {
        model: body.model,
        strictTerminal: true,
        onReceipt: (receipt) => {
          latestReceipt = receipt
          streamOptions?.onReceipt?.(receipt)
        },
        onIncomplete: (info) => {
          incompleteInfo = info
        },
      }
    )) {
      if (event.type === 'content_block_start') {
        if (event.content_block.type === 'text') {
          receivedAnswerChars += event.content_block.text.length
        } else if (event.content_block.type === 'thinking') {
          hasThinking = true
        }
      } else if (event.type === 'content_block_delta') {
        if (event.delta.type === 'text_delta') {
          receivedAnswerChars += event.delta.text.length
        } else if (event.delta.type === 'thinking_delta') {
          hasThinking = true
        }
      } else if (event.type === 'message_stop') {
        sawMessageStop = true
      }
      timing?.onEvent?.()
      yield event
      if (event.type === 'message_stop') {
        if (hasThinking && receivedAnswerChars === 0 && !signal.aborted) {
          throw attachRequestMetaToError(streamInterrupted('only thinking received without answer text'), {
            clientRequestId,
            serverRequestId,
          })
        }
        await reportStreamOutcome(isBuiltinBilling, streamOptions, {
          deliveryVerdict: 'delivered',
          receivedAnswerChars,
          clientRequestId,
          serverRequestId,
          receipt: latestReceipt,
        })
        return
      }
    }
  } catch (error) {
    if (signal.aborted) {
      notifyCancelBestEffort(streamOptions?.cancelNotifyUrl, apiKey, spec, {
        clientRequestId,
        billingRoundId: streamOptions?.billingRoundId,
        stopReason: 'user_stop',
        receivedAnswerChars,
      })
      await reportStreamOutcome(isBuiltinBilling, streamOptions, {
        deliveryVerdict: receivedAnswerChars > 0 ? 'partial' : 'undelivered',
        receivedAnswerChars,
        clientRequestId,
        serverRequestId,
        receipt: latestReceipt,
        stopReason: 'user_stop',
      })
      throw error
    }
    let mapped: ApiError
    // 正文阶段长时间没有新数据（#150）：先认它，别并进「断流」
    if (error instanceof StreamIdleTimeoutError) {
      mapped = streamIdleTimedOut(error.idleMs, error.message)
    } else if (error instanceof OpenAIStreamError) {
      mapped = new ApiError('stream', error.message)
    } else if (error instanceof ApiError) {
      mapped = error
    } else {
      // 与 Anthropic 路径一致：读到一半断掉也是断流，原文只进日志。
      mapped = streamInterrupted(error instanceof Error ? error.message : String(error))
    }
    const enriched = attachRequestMetaToError(mapped, { clientRequestId, serverRequestId })
    await reportStreamOutcome(isBuiltinBilling, streamOptions, {
      deliveryVerdict: 'undelivered',
      receivedAnswerChars,
      clientRequestId,
      serverRequestId,
      receipt: latestReceipt,
      error: enriched,
    })
    throw enriched
  }
  if (signal.aborted) {
    notifyCancelBestEffort(streamOptions?.cancelNotifyUrl, apiKey, spec, {
      clientRequestId,
      billingRoundId: streamOptions?.billingRoundId,
      stopReason: 'user_stop',
      receivedAnswerChars,
    })
    await reportStreamOutcome(isBuiltinBilling, streamOptions, {
      deliveryVerdict: receivedAnswerChars > 0 ? 'partial' : 'undelivered',
      receivedAnswerChars,
      clientRequestId,
      serverRequestId,
      receipt: latestReceipt,
      stopReason: 'user_stop',
    })
    throw signal.reason ?? abortError()
  }
  if (!sawMessageStop) {
    const err = attachRequestMetaToError(
      incompleteInfo.frames === 0 ? streamEmpty() : streamInterrupted(),
      { clientRequestId, serverRequestId }
    )
    await reportStreamOutcome(isBuiltinBilling, streamOptions, {
      deliveryVerdict: 'undelivered',
      receivedAnswerChars,
      clientRequestId,
      serverRequestId,
      receipt: latestReceipt,
      error: err,
    })
    throw err
  }
}

/**
 * POST /anthropic/v1/messages（stream: true），逐个产出流式事件，收到 message_stop 时结束。
 * ping、保活注释与无法解析的内容不产出；中止请求时抛出 signal 的 AbortError。
 * OpenAI 兼容协议走 streamOpenAIMessage，其余协议这一段的代码与 1.2.3 完全一致。
 */
export async function* streamMessage(
  apiKey: string,
  body: CreateMessageRequest,
  signal: AbortSignal,
  timing?: StreamTimingHook,
  contextSync?: ContextSyncCallOption,
  streamOptions?: StreamCallOptions
): AsyncGenerator<MessageStreamEvent> {
  ensureBaseUrl()
  const spec = getCurrentSpec()
  if (spec.protocol === 'openai') {
    yield* streamOpenAIMessage(apiKey, body, signal, timing, contextSync, streamOptions)
    return
  }
  const isBuiltinBilling = Boolean(streamOptions?.billingRoundId)
  const messagesUrl = getMessagesUrl()
  const { readMessageEvent } = await import('./parseEvent.js')
  const { StreamIdleTimeoutError, parseBillingReceipt, readServerSentEvents } = await import('./sse.js')
  let response: Response
  try {
    response = await request(
      messagesUrl,
      {
        method: 'POST',
        headers: {
          ...authHeaders(apiKey, { beta: hasFile(body) }),
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
        },
        body: JSON.stringify({ ...body, stream: true }),
        signal,
      },
      {
        ...(contextSync === undefined ? {} : { contextSync }),
        feature: streamOptions?.feature ?? 'chat',
        providerKind: spec.kind,
        ...(streamOptions?.compressBody === undefined ? {} : { compressBody: streamOptions.compressBody }),
        ...(streamOptions?.clientRequestId === undefined ? {} : { clientRequestId: streamOptions.clientRequestId }),
        ...(streamOptions?.billingRoundId === undefined ? {} : { billingRoundId: streamOptions.billingRoundId }),
        ...(streamOptions?.attempt === undefined ? {} : { attempt: streamOptions.attempt }),
      }
    )
  } catch (error) {
    if (signal.aborted) {
      await reportStreamOutcome(isBuiltinBilling, streamOptions, {
        deliveryVerdict: 'undelivered',
        receivedAnswerChars: 0,
        clientRequestId: streamOptions?.clientRequestId,
        stopReason: 'user_stop',
      })
    } else if (error instanceof ApiError) {
      await reportStreamOutcome(isBuiltinBilling, streamOptions, {
        deliveryVerdict: 'undelivered',
        receivedAnswerChars: 0,
        clientRequestId: error.clientRequestId ?? streamOptions?.clientRequestId,
        serverRequestId: error.serverRequestId,
        error,
      })
    }
    throw error
  }
  const reqMeta = readResponseRequestMeta(response)
  const clientRequestId = reqMeta.clientRequestId ?? streamOptions?.clientRequestId
  const serverRequestId = reqMeta.serverRequestId
  // 响应头到手：TTFB 到此为止（此后每一次读数据的间隔才是「吐字」）
  timing?.onHeaders?.()
  const contentType = response.headers.get('Content-Type') ?? ''
  if (!response.body || !contentType.includes('text/event-stream')) {
    const err = attachRequestMetaToError(await readErrorResponse(response, 'protocol', ''), {
      clientRequestId,
      serverRequestId,
    })
    await reportStreamOutcome(isBuiltinBilling, streamOptions, {
      deliveryVerdict: 'undelivered',
      receivedAnswerChars: 0,
      clientRequestId,
      serverRequestId,
      error: err,
    })
    throw err
  }
  /**
   * 收到的 SSE 数据帧数（#324）：只用来在流结束时区分「一个帧都没来（空流）」
   * 与「说到一半断了」。ping / 无法解析的帧也算数——它们证明上游确实在说话。
   */
  let frames = 0
  let receivedAnswerChars = 0
  let hasThinking = false
  let latestReceipt: BillingReceipt | undefined
  try {
    for await (const { event: eventName, data } of readServerSentEvents(
      response.body,
      signal,
      getStreamIdleTimeout()
    )) {
      frames += 1
      let payload: unknown
      try {
        payload = JSON.parse(data)
      } catch {
        if (eventName !== 'error') {
          continue
        }
      }
      if (isErrorBody(payload)) {
        // 有的网关把额度不足写在流内的 error 帧里：上游 code 一并带上，界面才能给出充值出路（#299）
        throw new ApiError(
          'stream',
          payload.error.message,
          undefined,
          undefined,
          undefined,
          readUpstreamCode(payload)
        )
      }
      if (eventName === 'error') {
        throw new ApiError('stream', data)
      }
      if (payload !== null && typeof payload === 'object') {
        const rawObj = payload as Record<string, unknown>
        const receipt = parseBillingReceipt(rawObj.billing_receipt ?? rawObj.receipt ?? rawObj.br)
        if (receipt !== undefined) {
          latestReceipt = receipt
          streamOptions?.onReceipt?.(receipt)
        }
      }
      const event = readMessageEvent(payload)
      if (!event) {
        continue
      }
      if (event.billing_receipt !== undefined) {
        latestReceipt = event.billing_receipt
        streamOptions?.onReceipt?.(event.billing_receipt)
      }
      if (event.type === 'content_block_start') {
        if (event.content_block.type === 'text') {
          receivedAnswerChars += event.content_block.text.length
        } else if (event.content_block.type === 'thinking') {
          hasThinking = true
        }
      } else if (event.type === 'content_block_delta') {
        if (event.delta.type === 'text_delta') {
          receivedAnswerChars += event.delta.text.length
        } else if (event.delta.type === 'thinking_delta') {
          hasThinking = true
        }
      }
      timing?.onEvent?.()
      yield event
      if (event.type === 'message_stop') {
        if (hasThinking && receivedAnswerChars === 0 && !signal.aborted) {
          throw streamInterrupted('only thinking received without answer text')
        }
        await reportStreamOutcome(isBuiltinBilling, streamOptions, {
          deliveryVerdict: 'delivered',
          receivedAnswerChars,
          clientRequestId,
          serverRequestId,
          receipt: latestReceipt,
        })
        return
      }
    }
  } catch (error) {
    if (signal.aborted) {
      await reportStreamOutcome(isBuiltinBilling, streamOptions, {
        deliveryVerdict: receivedAnswerChars > 0 ? 'partial' : 'undelivered',
        receivedAnswerChars,
        clientRequestId,
        serverRequestId,
        receipt: latestReceipt,
        stopReason: 'user_stop',
      })
      throw error
    }
    let mapped: ApiError
    // 正文阶段长时间没有新数据（#150）：单独一类错误，保留已收内容并允许重试；
    // 不能落到下面的 streamInterrupted，那会把「不动」说成「断了」。
    if (error instanceof StreamIdleTimeoutError) {
      mapped = streamIdleTimedOut(error.idleMs, error.message)
    } else if (error instanceof ApiError) {
      // 上面的错误帧与中止请求已经有明确分类，原样上抛
      mapped = error
    } else {
      // 响应体读到一半报错（连接被掐断、代理超时）：和「缺 message_stop」一样是断流，
      // 原文只进 detail 给日志，界面用固定文案。
      mapped = streamInterrupted(error instanceof Error ? error.message : String(error))
    }
    const enriched = attachRequestMetaToError(mapped, { clientRequestId, serverRequestId })
    await reportStreamOutcome(isBuiltinBilling, streamOptions, {
      deliveryVerdict: 'undelivered',
      receivedAnswerChars,
      clientRequestId,
      serverRequestId,
      receipt: latestReceipt,
      error: enriched,
    })
    throw enriched
  }
  // 流在 message_stop 之前结束了。用户主动停止不算断流，先看 signal。
  if (signal.aborted) {
    await reportStreamOutcome(isBuiltinBilling, streamOptions, {
      deliveryVerdict: receivedAnswerChars > 0 ? 'partial' : 'undelivered',
      receivedAnswerChars,
      clientRequestId,
      serverRequestId,
      receipt: latestReceipt,
      stopReason: 'user_stop',
    })
    throw signal.reason ?? new DOMException('The operation was aborted.', 'AbortError')
  }
  // 一帧都没收到 = 空流（#324）：上游给了 200 + SSE 头却什么都没说。
  // 与「说到一半断了」分开说：那种是连接问题，这种是上游这次没给内容，两者都该重试，但文案不能一样。
  const err = attachRequestMetaToError(frames === 0 ? streamEmpty() : streamInterrupted(), {
    clientRequestId,
    serverRequestId,
  })
  await reportStreamOutcome(isBuiltinBilling, streamOptions, {
    deliveryVerdict: 'undelivered',
    receivedAnswerChars,
    clientRequestId,
    serverRequestId,
    receipt: latestReceipt,
    error: err,
  })
  throw err
}

/** 连通性测试结果；失败时 reason 区分非法地址、超时、网络（含跨域）、HTTP 错误、非 JSON */
export type ProviderProbeResult = NetProbeResult

/**
 * 连通性测试：GET {baseUrl}{paths.models}，鉴权头按当前 spec。
 * 超时、断网/跨域、非 2xx、返回网页、非 JSON 分别给出可读原因，不抛异常。
 *
 * **传输走 `NetProbe` 端口（W6-c）**：探测在原生端必须走原生桥（WebView 里 fetch 跨域会被拦），
 * 这条平台分叉现在是 `net/probe.ts` 里的两个适配器（web / native），本函数不再自己拼请求、
 * 不再自己判平台做传输 —— 它只把平台的两个零件（`isNativePlatform()` 与原生 HTTP 桥）**注入**给端口。
 * 本层剩下的还是那三件「端口外侧」的事：① 地址规范化与非法地址；② 路径与鉴权头**同源解析一次 spec**；
 * ③ 401 的 `markKeyRejected('probe')` 副作用（端口无副作用，见 net/port.ts 的分层约定）。
 *
 * 失败分类与 `request()` 同口径：端口把传输失败归一成 `NetworkErrorKind` 五档，探测的 `reason`
 * 是同一套五档的投影（`net/probe.ts` 的 `PROBE_REASON_OF_NETWORK_KIND`），不是另一套错误词汇。
 */
export const probeProvider = async (
  config: { baseUrl: string; apiKey: string },
  timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS
): Promise<ProviderProbeResult> => {
  const baseUrl = normalizeBaseUrl(config.baseUrl)
  if (!baseUrl) {
    return { ok: false, models: [], reason: 'invalid' }
  }
  // 路径与鉴权头只解析一次 spec：两者必须同源，不能各读一遍当前渠道
  const spec = getCurrentSpec()
  const probe = resolveNetProbe({
    modelsPath: spec.paths.models,
    headers: (input) => authHeaders(input.apiKey, { baseUrl: input.baseUrl, spec }),
    // 平台的两个零件在这里注入（组合根知道宿主，net/ 不知道）：判定「是不是原生」+ 原生 HTTP 桥。
    // 传输本身在 net/probe.ts 的适配器里，本函数不再直接调 fetch / 原生桥。
    isNative: () => Capacitor.isNativePlatform(),
    http: CapacitorHttp,
  })
  let result: ProviderProbeResult
  try {
    result = await probe.probe({ baseUrl, apiKey: config.apiKey, timeoutMs })
  } catch (error) {
    // 端口契约里失败都以结果返回；这里只兜「端口自己炸了」（与接线前 probeProvider 的 catch 同档）
    return {
      ok: false,
      models: [],
      reason: 'network',
      message: error instanceof Error ? error.message : String(error),
    }
  }
  // 401 = 上游明确说这把 Key 不行：探测与 request() 的 401 记账同属「端口外层」，
  // 否则「打开设置页 → 自动探测」会永远打下去（#303 问题 3）。
  // 注意只有 reason 落在 http 档才记：401 + HTML 报错页说的是「地址配错了」，不算 Key 失效（#434）。
  if (result.reason === 'http' && result.status === 401) {
    markKeyRejected('probe')
  }
  return result
}
