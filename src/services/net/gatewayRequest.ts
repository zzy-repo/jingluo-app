/**
 * 网关契约头与「一次请求的追踪上下文」（A3 / V1 HTTP 契约的客户端一侧）。
 *
 * 为什么放在网络层而不是每个调用点：`X-Request-Id` 必须**每次请求新生成**并且与后端日志
 * 一一对上，才有端到端排障的价值。它一旦交给各调用点自己拼，早晚会出现「复用上一次那个 id」
 * 或者「忘了带」—— 那种日志比没有更糟，因为看起来有链路，实际对不上。这里把生成点收到
 * 唯一一处：`web.ts` 的 `send()` 是**所有** API 请求（对话流、附件上传、模型列表、朗读、
 * 自动标题）的必经之路，Web 与移动端共用同一个适配器，所以这一处就覆盖了两端。
 *
 * 分层：本文件只做「发请求前加头 / 收到响应后记账」，不认识 store、不认 UI、不判重试。
 * 判定在 `gatewayError.ts`，副作用在编排层 —— 与 `port.ts` 里约定的分层一致。
 */
import { getAppConfig, getAppVersion } from '@jingluo/app-config'
import type { EventKind, LogLevel, LogMeta } from '../diagnostics/types.js'
import type { NetworkProviderKind, NetworkRequestFeature } from './port.js'

/**
 * 契约头的名字（唯一写法，调用方不要自己拼字符串）。
 *
 * `X-Request-Id`：客户端生成的 UUID v4，每次请求新生成；网关会补齐 / 透传，
 *   回显时以网关那个为准（见 `finishGatewayRequest` 的 echoed 字段）。
 * `X-Client-Version`：客户端版本号。网关按它区分「老客户端的行为」与「已修复版本」，
 *   报障时也是「用户到底跑的是哪个包」的第一手证据。
 * `X-Client-Request-Id` / `X-Billing-Round-Id` / `X-Jingluo-Feature` / `X-Jingluo-Wire`：
 *   仅发往内置/自有网关的私有协议头（第三方 BYOK 渠道严禁注入，避免触发 CORS 预检或 400）。
 */
export const GATEWAY_HEADERS = {
  requestId: 'X-Request-Id',
  clientVersion: 'X-Client-Version',
  clientRequestId: 'X-Client-Request-Id',
  billingRoundId: 'X-Billing-Round-Id',
  feature: 'X-Jingluo-Feature',
  wire: 'X-Jingluo-Wire',
} as const

export const JINGLUO_WIRE_COMPACT_V1 = 'compact-v1'

/**
 * **V1 明确不发**的四个头，这里列出来并在合并时强制剔除（纵深防御：调用点误传也发不出去）。
 *
 * - `X-Memory-Project-Id`：V1 不开云端记忆，没有「记忆项目」这个维度。带了只会让网关
 *   以为客户端在请求记忆能力，是多出来的语义面。
 * - `X-Tenant-Id`：租户 / 主体由网关按 API Key 自己解析。客户端说了不算，能被客户端
 *   改写就等于越权（换一个头就切到别人的租户下）。
 * - `X-Internal-Secret` / `X-Internal-Bypass`：这是网关与 Sidecar 之间的**进程间信任凭证**，
 *   只允许在服务端内部传递。客户端一旦能发这两个头，等于把「绕过后端计费、限流、
 *   内容审核」的开关直接交给终端用户 —— 而那三项恰好是我们唯一能拦住的成本与合规边界。
 *   它们永远由服务端自己填，客户端连「传了会被忽略」都不该依赖。
 */
const FORBIDDEN_REQUEST_HEADERS: readonly string[] = [
  'x-memory-project-id',
  'x-tenant-id',
  'x-internal-secret',
  'x-internal-bypass',
  'x-forwarded-user',
]

/** 只在内存里留最近这么多次请求的追踪（够报障时对账，不留长期指纹） */
const RECENT_TRACE_LIMIT = 20

/**
 * `Retry-After` 允许进入退避的时长上限：网关写一个很大的值（或一个远期 HTTP-date）时，
 * 不许把用户卡在那儿干等。超过就按本上限截断，剩下的由用户自己决定还发不发。
 */
const RETRY_AFTER_CAP_MS = 60_000

// ───────────────────────── 诊断写入口（懒加载） ─────────────────────────

type Recorder = (kind: EventKind, level: LogLevel, msg: string, meta?: LogMeta) => void

let recorder: Recorder | null = null
let recorderReady: Promise<void> | null = null

/**
 * 采集层必须**懒加载**：它顶层读构建期注入的 `__ENDPOINTS__`、并依赖 IndexedDB，
 * 而本文件会被 `net/web.ts` 直接拉进裸 Node 单测（端口契约用例）。顶层静态 import
 * 会让那些用例在 import 阶段就 ReferenceError —— 与 `i18n/index.ts` 里 reporter 的口径一致。
 */
const whenRecorderReady = (): Promise<void> => {
  recorderReady ??= import('../diagnostics/collector.js')
    .then((mod) => {
      if (typeof mod.record === 'function') {
        recorder = mod.record
      }
    })
    // 裁剪构建 / 单测环境没有采集层：静默降级，请求本身不受影响
    .catch(() => undefined)
  return recorderReady
}

const log = (kind: EventKind, level: LogLevel, msg: string, meta: LogMeta): void => {
  void whenRecorderReady().then(() => recorder?.(kind, level, msg, meta))
}

/**
 * 给同目录的网络层模块（热态同步传输等）复用的诊断入口：与本文件内部的 `log` 是同一个懒加载口，
 * 采集层缺失 / 未就绪时静默降级，永远不影响请求本身。调用方只许传不含对话正文的字段。
 */
export const logGatewayDiagnostic = (
  kind: EventKind,
  level: LogLevel,
  msg: string,
  meta: LogMeta
): void => {
  log(kind, level, msg, meta)
}

// ───────────────────────── 请求 id 与契约头 ─────────────────────────

/** 16 字节随机数：优先 WebCrypto（Web 与原生端都有），缺失时退回 Math.random */
const randomBytes16 = (): Uint8Array => {
  const out = new Uint8Array(16)
  const source = globalThis.crypto
  if (source !== undefined && typeof source.getRandomValues === 'function') {
    source.getRandomValues(out)
    return out
  }
  for (let index = 0; index < out.length; index += 1) {
    out[index] = Math.floor(Math.random() * 256)
  }
  return out
}

/**
 * 生成一个 UUID v4（`xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx`）。
 *
 * 不直接用 `crypto.randomUUID()`：它在老 WebView / 部分 RN 运行时里缺失，而
 * `X-Request-Id` 是每次请求都要的东西 —— 缺一次就是一条对不上的日志。这里用
 * `getRandomValues` 自己拼，并把第 7 / 9 字节打上 v4 与 variant 标记，
 * 保证格式与标准实现逐字一致（后端按 UUID 校验也过得去）。
 */
export const createGatewayRequestId = (): string => {
  const bytes = randomBytes16()
  // 版本位：高 4 位固定 0100（= 4）；variant 位：高 2 位固定 10（RFC 4122）
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex: string[] = []
  for (const byte of bytes) {
    hex.push(byte.toString(16).padStart(2, '0'))
  }
  return [
    hex.slice(0, 4).join(''),
    hex.slice(4, 6).join(''),
    hex.slice(6, 8).join(''),
    hex.slice(8, 10).join(''),
    hex.slice(10).join(''),
  ].join('-')
}

/**
 * 客户端版本号。
 *
 * Web 端与移动端用的是同一个构建期常量 `__APP_VERSION__`（rspack 的 DefinePlugin 注入；
 * 移动端经 `apps/mobile/src/shell/useStartupUpdateGate.ts` 读的是同一份全局声明）。
 * 取不到时回 `'unknown'` 而不是空串：空串会被网关当成「没带这个头」，而后者明确表达
 * 「这个构建没有版本信息」—— 两者在线上是不同的事实，别混成一个。
 */
export const gatewayClientVersion = (): string => {
  const version = getAppVersion()
  return version === '' ? 'unknown' : version
}

/** 一次请求刚发出时的现场（`requestId` 在生成那一刻就定了，之后不再变） */
export type GatewayRequestStart = {
  readonly requestId: string
  readonly clientRequestId?: string
  readonly builtin: boolean
  /** 要交给底层 fetch 的头（已合并契约头、已剔除禁用头） */
  readonly headers: Record<string, string>
  readonly startedAt: number
}

export type GatewayRequestContext = {
  readonly url?: string
  readonly providerKind?: NetworkProviderKind
  readonly clientRequestId?: string
  readonly billingRoundId?: string
  readonly attempt?: number
  readonly feature?: NetworkRequestFeature
  readonly streamWire?: boolean
  readonly isStream?: boolean
}

const originOf = (rawUrl: string | undefined): string | null => {
  if (typeof rawUrl !== 'string' || rawUrl.trim() === '') {
    return null
  }
  try {
    return new URL(rawUrl).origin
  } catch {
    return null
  }
}

const readBuiltinGatewayOrigins = (): Set<string> => {
  const origins = new Set<string>()
  try {
    const endpoints = getAppConfig().endpoints
    const candidates: (string | undefined)[] = [
      endpoints.chatBaseUrl,
      endpoints.inviteBaseUrl,
      endpoints.feedbackUrl,
      endpoints.consume?.baseUrl,
      endpoints.pay?.baseUrl,
      typeof (endpoints.contextCompaction as { baseUrl?: unknown } | undefined)?.baseUrl === 'string'
        ? (endpoints.contextCompaction as { baseUrl: string }).baseUrl
        : undefined,
    ]
    for (const candidate of candidates) {
      const origin = originOf(candidate)
      if (origin !== null) {
        origins.add(origin)
      }
    }
  } catch {
    // 裸单测环境未注入端点表时返回空集合
  }
  return origins
}

/**
 * 判定请求是否发往内置/自有网关（`providerKind === 'ours'` 或匹配自有网关域名）。
 * 显式声明第三方 BYOK 渠道（deepseek / anthropic / openai）时恒为 false，绝不注入私有头。
 */
export const isBuiltinGatewayRequest = (context?: {
  readonly url?: string
  readonly providerKind?: NetworkProviderKind
}): boolean => {
  if (context?.providerKind === 'ours') {
    return true
  }
  if (
    context?.providerKind === 'deepseek' ||
    context?.providerKind === 'anthropic' ||
    context?.providerKind === 'openai'
  ) {
    return false
  }
  const targetOrigin = originOf(context?.url)
  if (targetOrigin === null) {
    return false
  }
  return readBuiltinGatewayOrigins().has(targetOrigin)
}

const isPrivateProtocolHeader = (lowerKey: string): boolean =>
  lowerKey.startsWith('x-jingluo-') ||
  lowerKey.startsWith('x-billing-') ||
  lowerKey === GATEWAY_HEADERS.clientRequestId.toLowerCase()

/**
 * 发请求前：生成新 id、合并契约头、剔除禁用头，并落一条「请求已发出」的诊断。
 *
 * 剔除禁用头放在这里而不是只写在注释里：注释防不了「以后有人顺手加一个 X-Tenant-Id」，
 * 而这一行会让那种改动直接无效，测试也能断言它真的出不去。
 * 私有协议头（X-Client-Request-Id / X-Billing-Round-Id / X-Jingluo-*）仅对内置/自有网关注入。
 */
export const beginGatewayRequest = (
  headers?: Record<string, string>,
  context?: GatewayRequestContext
): GatewayRequestStart => {
  const requestId = createGatewayRequestId()
  const builtin = isBuiltinGatewayRequest(context)
  const explicitThirdParty =
    context?.providerKind === 'deepseek' ||
    context?.providerKind === 'anthropic' ||
    context?.providerKind === 'openai'
  const merged: Record<string, string> = {}
  for (const [key, value] of Object.entries(headers ?? {})) {
    const lower = key.toLowerCase()
    if (FORBIDDEN_REQUEST_HEADERS.includes(lower)) {
      continue
    }
    if (explicitThirdParty && isPrivateProtocolHeader(lower)) {
      continue
    }
    merged[key] = value
  }
  merged[GATEWAY_HEADERS.requestId] = requestId
  merged[GATEWAY_HEADERS.clientVersion] = gatewayClientVersion()
  let clientRequestId: string | undefined
  if (builtin) {
    clientRequestId = context?.clientRequestId?.trim() || createGatewayRequestId()
    merged[GATEWAY_HEADERS.clientRequestId] = clientRequestId
    const billingRoundId = context?.billingRoundId?.trim()
    if (billingRoundId) {
      const attempt =
        typeof context?.attempt === 'number' && Number.isFinite(context.attempt) && context.attempt >= 1
          ? Math.trunc(context.attempt)
          : 1
      merged[GATEWAY_HEADERS.billingRoundId] = `${billingRoundId}:${attempt}`
    }
    if (context?.feature) {
      merged[GATEWAY_HEADERS.feature] = context.feature
    }
    const isChatStream =
      context?.isStream === true &&
      (context?.providerKind === 'ours' || context?.streamWire === true) &&
      (context?.feature === undefined || context.feature === 'chat')
    if (isChatStream) {
      merged[GATEWAY_HEADERS.wire] = JINGLUO_WIRE_COMPACT_V1
    }
  }
  const startedAt = Date.now()
  // 发请求当下就记一条：请求卡死 / 进程被杀时，日志里也必须已经有这个 id 才能对账
  log('net_request', 'info', 'gateway request sent', {
    'request.id': requestId,
    ...(clientRequestId === undefined ? {} : { clientRequestId }),
    ...(context?.billingRoundId ? { billingRoundId: context.billingRoundId } : {}),
    'client.version': merged[GATEWAY_HEADERS.clientVersion] ?? 'unknown',
  })
  return {
    requestId,
    ...(clientRequestId === undefined ? {} : { clientRequestId }),
    builtin,
    headers: merged,
    startedAt,
  }
}

// ───────────────────────── 响应侧：追踪上下文 ─────────────────────────

/** 一次请求收尾后的追踪上下文（诊断日志与结构化错误的共同数据源） */
export type GatewayRequestTrace = {
  /** 客户端生成的 id（本次请求的本地对账键） */
  readonly requestId: string
  /** 客户端生成的物理请求对账 id（内置/自有网关） */
  readonly clientRequestId?: string
  /** 网关回显的 `X-Request-Id`；没回显为 null。用户报障时提供的是它 */
  readonly echoedRequestId: string | null
  /** 服务端回显的 `x-request-id` / `x-client-request-id` */
  readonly serverRequestId?: string | null
  readonly httpStatus: number | null
  /** 429 的 `Retry-After`（毫秒）；没有该头 / 解析不出为 null */
  readonly retryAfterMs: number | null
  readonly startedAt: number
  readonly durationMs: number
  /** 连接阶段失败时的端口分类（network / timeout / aborted / protocol）；拿到响应头则为 null */
  readonly failureKind: string | null
}

/** 请求收尾时能拿到的东西：拿到响应头就是 status + headers，没拿到就是端口的失败分类 */
export type GatewayRequestOutcome = {
  status?: number
  /** 小写键的响应头（`call.ts` 的 `headersToRecord` 已经小写化） */
  responseHeaders?: Record<string, string>
  failureKind?: string
}

let lastSettled: GatewayRequestTrace | null = null
const recentTraces: GatewayRequestTrace[] = []

/**
 * `Retry-After` 的两种合法写法都要认：秒数（`3`）与 HTTP-date（`Wed, 21 Oct 2015 07:28:00 GMT`）。
 * 解析不出一律返回 null —— 缺这个头不该让重试变得更糟，按调用方自己的退避基数走即可。
 */
const parseRetryAfter = (value: string | undefined): number | null => {
  if (typeof value !== 'string' || value.trim() === '') {
    return null
  }
  const raw = value.trim()
  const seconds = Number(raw)
  if (Number.isFinite(seconds)) {
    return Math.min(Math.max(Math.round(seconds * 1000), 0), RETRY_AFTER_CAP_MS)
  }
  const at = Date.parse(raw)
  if (Number.isNaN(at)) {
    return null
  }
  return Math.min(Math.max(at - Date.now(), 0), RETRY_AFTER_CAP_MS)
}

/**
 * 收到响应头 / 连接失败之后收口：把网关回显的 id、状态码、Retry-After、耗时记进追踪上下文，
 * 并落一条诊断。诊断里**只记 id、状态与耗时**，不记完整 URL —— 域名与路径属于上游内部信息，
 * 而用户导出的日志是要发给我们的，不该顺手把它带出去。
 */
export const finishGatewayRequest = (
  start: GatewayRequestStart,
  outcome: GatewayRequestOutcome
): GatewayRequestTrace => {
  const responseHeaders = outcome.responseHeaders ?? {}
  const echoed = (responseHeaders[GATEWAY_HEADERS.requestId.toLowerCase()] ?? '').trim()
  const echoedClient = (responseHeaders[GATEWAY_HEADERS.clientRequestId.toLowerCase()] ?? '').trim()
  const serverRequestId = echoed !== '' ? echoed : echoedClient !== '' ? echoedClient : null
  const trace: GatewayRequestTrace = {
    requestId: start.requestId,
    ...(start.clientRequestId === undefined ? {} : { clientRequestId: start.clientRequestId }),
    echoedRequestId: echoed === '' ? null : echoed,
    serverRequestId,
    httpStatus: typeof outcome.status === 'number' ? outcome.status : null,
    retryAfterMs: parseRetryAfter(responseHeaders['retry-after']),
    startedAt: start.startedAt,
    durationMs: Date.now() - start.startedAt,
    failureKind: outcome.failureKind ?? null,
  }
  lastSettled = trace
  recentTraces.push(trace)
  if (recentTraces.length > RECENT_TRACE_LIMIT) {
    recentTraces.shift()
  }
  const failed = trace.httpStatus === null || trace.httpStatus >= 400
  log(failed ? 'net_error' : 'net_response', failed ? 'warn' : 'info', 'gateway request settled', {
    'request.id': trace.requestId,
    ...(trace.clientRequestId === undefined ? {} : { clientRequestId: trace.clientRequestId }),
    ...(trace.echoedRequestId === null ? {} : { 'request.id.echoed': trace.echoedRequestId }),
    ...(serverRequestId === null ? {} : { serverRequestId }),
    ...(trace.httpStatus === null ? {} : { 'http.status': trace.httpStatus }),
    ...(trace.failureKind === null ? {} : { 'failure.kind': trace.failureKind }),
    ...(trace.retryAfterMs === null ? {} : { 'retry.after.ms': trace.retryAfterMs }),
    durationMs: trace.durationMs,
  })
  return trace
}

/**
 * 最近一次收尾的请求。
 *
 * 为什么调用方可以直接用「最近一次」：一轮对话里真正的 API 调用是**串行**的
 * （附件补齐 → 发流式请求 → 重试也是一次接一次），所以失败发生时「最近收尾的那次」
 * 就是出问题的那次。能拿到显式 requestId 的调用方应当优先用它
 * （`readGatewayRequestTrace`），这里给拿不到 id 的上层一个够用的默认值，不假装是强关联。
 */
export const readLastGatewayRequestTrace = (): GatewayRequestTrace | null => lastSettled

/** 按客户端 id 或网关回显 id 查最近的追踪（用户报障时给的是后者） */
export const readGatewayRequestTrace = (requestId: string): GatewayRequestTrace | null => {
  const wanted = requestId.trim()
  if (wanted === '') {
    return null
  }
  for (let index = recentTraces.length - 1; index >= 0; index -= 1) {
    const trace = recentTraces[index]
    if (
      trace !== undefined &&
      (trace.requestId === wanted ||
        trace.echoedRequestId === wanted ||
        trace.clientRequestId === wanted ||
        trace.serverRequestId === wanted)
    ) {
      return trace
    }
  }
  return null
}
