/**
 * NetProbe：**连通性探测**的端口（W6-c）。
 *
 * 为什么单独开一个端口，而不是塞进 `NetworkPort`：探测要的东西和 `request()` 不一样 ——
 * 它只要「一次 GET → 一个可读的结论（模型列表 / 失败原因）」，不产生 Response、不进 SSE、
 * 不写 ApiError。反过来 `NetworkPort` 只有 Web 适配器，而探测在原生端**必须**走 CapacitorHttp
 * （WebView 里 fetch 跨域会被拦）。两者的传输方式因此是分叉的，端口把这条分叉关在里面。
 *
 * 分层：
 * - 本文件只管传输 + 把结果归成 `reason` 六档，**无副作用**：401 之后要「记一次这把 Key 已失效」
 *   那种记账由 `api/client.ts` 的 `probeProvider` 在端口外层做（与 `request()` 的 401 记账同一位置）。
 * - 失败分类**复用 `port.ts` 的五档 NetworkErrorKind**：`PROBE_REASON_OF_NETWORK_KIND` 是它到探测
 *   `reason` 的投影，`api/client.ts` 的 `NETWORK_ERROR_KINDS` 是它到 `ApiError.kind` 的投影 ——
 *   两边同键同源，不新开一套错误词汇。预算 / 取消 / 网络失败的判定直接走 `call.ts` 的 `beginCall`，
 *   与两个 `NetworkPort` 适配器共用同一份实现，所以超时口径天然一致。
 * - 端口不 import `api/client.ts`（那会成环）：模型列表解析用 `api/modelPayload.ts` 这个无依赖的
 *   叶子模块，网页判定 / 上游错误文案是本文件里的小函数（判据与 api 层同名函数逐字一致）。
 *
 * 适配器：`createWebNetProbe()`（fetch）/ `createNativeNetProbe()`（原生桥的 HTTP 能力），
 * 按平台选一个的是 `createNetProbe()`。三者都接受注入（fetch / http / isNative），测试不碰真网络。
 *
 * **net/ 保持平台无关**（`tests/unit/p3c-network-port.test.mjs` 的 W1 守卫会扫这一层，见
 * `src/services/net/` 与 `tests/unit/p3c-network-port.test.mjs`）：本文件**不 import 任何平台包**，
 * 「当前是不是原生宿主」与「原生 HTTP 桥长什么样」都由组合根（`api/client.ts`）注入 —— 与
 * `services/ours/transport.ts` 把原生/Web 两条传输接在同一个入口的做法一致。平台分支的**判定**
 * 在 `createNetProbe` 里，平台分支的**零件**在组合根上，两者不混。
 */
import { parseModelPayload, readModelBillingMultipliers, readModelDetails } from '../api/modelPayload.js'
import type { ModelDetails } from '../api/modelPayload.js'
import { beginCall, wrapBody } from './call.js'
import type { CallGuard } from './call.js'
import { isNetworkError } from './port.js'
import type { NetworkError, NetworkErrorKind, NetworkPort } from './port.js'

/** 探测失败的原因（与 `ProviderProbeResult.reason` 逐字相同） */
export type NetProbeReason =
  /** 服务地址非法（空 / 拼不出 URL） */
  | 'invalid'
  /** 超预算：拿到响应头之前或读完正文之前就超时（探针没有「调用方取消」这条路） */
  | 'timeout'
  /** 请求没到达服务端（断网 / DNS / 跨域被拦 / 连接被掐断） */
  | 'network'
  /** 非 2xx */
  | 'http'
  /** 2xx 但正文不是 JSON */
  | 'json'
  /** 上游把网页当接口数据返回（网关首页 / 报错页） */
  | 'html'

/**
 * 探测结果。字段形状由 `api/client.ts` 的 `ProviderProbeResult` **原样引用**（那边是同一个类型），
 * 所以两个调用点（`ApiConfigFields.tsx`）与既有用例零改动。
 */
export type NetProbeResult = {
  ok: boolean
  /** HTTP 状态码，未收到响应时缺省 */
  status?: number
  /** 解析出的模型 id；空数组表示接口通但没给列表 */
  models: string[]
  billingMultipliers?: ReadonlyMap<string, number>
  modelDetails?: ReadonlyMap<string, ModelDetails>
  retryable?: boolean
  reason?: NetProbeReason
  /** 原始错误信息（HTTP 与 JSON 情形） */
  message?: string
}

/**
 * `port.ts` 的五档 NetworkErrorKind → 探测的 `reason`。
 *
 * 为什么 `aborted` 落到 `timeout`：探测没有调用方取消这条路，能触发 abort 的只有预算计时器；
 * 而 `request()` 那一侧 `aborted` 映射成 `null`（取消不进 ApiError）。两边都只是同一套五档的投影，
 * 词汇表本身仍只有 `port.ts` 那一份（`tests/unit/w6c-probe-and-autotitle.test.mjs` 断言两张表同键）。
 */
export const PROBE_REASON_OF_NETWORK_KIND: Record<NetworkErrorKind, NetProbeReason> = {
  network: 'network',
  timeout: 'timeout',
  'http-status': 'http',
  protocol: 'json',
  aborted: 'timeout',
}

/** 探测输入：服务地址 + 鉴权用的 Key + 预算 */
export type NetProbeInput = {
  /** 已规范化的服务地址（不含尾部斜杠）；`reason: 'invalid'` 的判定在 api 层做，端口不重复 */
  baseUrl: string
  /** API Key：交给下面的 `headers` 构造器落成鉴权头（端口不认识渠道，不自己拼头） */
  apiKey: string
  /** 预算（毫秒），覆盖「拿到响应头 + 读完正文」。缺省 / 非正数表示不设限 */
  timeoutMs?: number
}

/**
 * 鉴权头构造：由 api 层按「同一份 spec」给出（`spec.auth` 决定 `x-api-key` 还是 `Bearer`）。
 * 端口只把它放到请求上 —— 渠道语义不进传输层。
 */
export type NetProbeHeaders = (input: { baseUrl: string; apiKey: string }) => Record<string, string>

/** CapacitorHttp 里探测用到的最小形状（只 GET） */
export type NativeProbeHttp = {
  get(options: { url: string; headers: Record<string, string> }): Promise<{ status: number; data?: unknown }>
}

export type NetProbeOptions = {
  /** 模型列表路径（来自 spec.paths.models，与鉴权头同源）。缺省 `/v1/models` */
  modelsPath?: string
  /** Opt into the user gateway detail endpoint and its compatibility fallback. */
  modelDetails?: boolean
  /** 鉴权头构造；缺省不带鉴权头（探测会拿到 401，那是配置问题，不是端口该猜的） */
  headers?: NetProbeHeaders
  /** Web 适配器用：缺省取全局 fetch */
  fetch?: typeof fetch
  /** 原生适配器用：CapacitorHttp 形状的桥，**由组合根注入**（net 层不 import 平台包） */
  http?: NativeProbeHttp
  /** 平台判定：**由组合根注入**，缺省 false（= web）。net 层不知道宿主是哪个 */
  isNative?: () => boolean
}

/** 原生适配器必须拿到桥：缺了就是组合根接线错误，不是端口能自愈的事 */
export type NativeNetProbeOptions = NetProbeOptions & { http: NativeProbeHttp }

export interface NetProbe {
  /** 永不上抛：失败一律以 `{ ok: false, reason }` 返回（调用点是设置页的即时反馈） */
  probe(input: NetProbeInput): Promise<NetProbeResult>
}

const DEFAULT_MODELS_PATH = '/v1/models'

/** 原生端没有 content-type 可读（CapacitorHttp 只给 data），按接口数据当 JSON —— 与探测接线前的口径一致 */
const NATIVE_CONTENT_TYPE = 'application/json'

const budgetOf = (input: NetProbeInput): number =>
  input.timeoutMs !== undefined && input.timeoutMs > 0 ? input.timeoutMs : 0

const probeUrl = (input: NetProbeInput, options: NetProbeOptions): string =>
  `${input.baseUrl}${options.modelsPath ?? DEFAULT_MODELS_PATH}`

const headersOf = (input: NetProbeInput, options: NetProbeOptions): Record<string, string> =>
  options.headers ? options.headers({ baseUrl: input.baseUrl, apiKey: input.apiKey }) : {}

/**
 * 「上游返回的是网页」：判据与 `api/client.ts` 的 `isHtmlResponse` 逐字一致（content-type 含
 * `text/html`）。阈值文档里这两个判定必须同口径，否则同一份响应在探测里算 html、在请求里算
 * protocol。不复用那份实现是因为 net 层不能反向 import api 层（`ARCH-CYCLE`）。
 */
const isWebPage = (contentType: string): boolean => contentType.toLowerCase().includes('text/html')

/**
 * 上游错误文案：错误体是 `{ error: { message } }` 就取那句话，否则退到响应原文 / 状态行。
 * 与 `api/client.ts` 的 `readErrorText` 同判据（那边还要取 upstreamCode，探测不需要）。
 */
const upstreamMessage = (text: string, fallback: string): string => {
  let message = text || fallback
  try {
    const body: unknown = JSON.parse(text)
    const error = (body as { error?: { message?: unknown } } | null)?.error
    if (typeof error?.message === 'string') {
      message = error.message
    }
  } catch {
    // 非 JSON 错误体直接展示原文
  }
  return message
}

/** 失败结果：只有 network 带原文（其余几档的原因本身就是可读结论） */
const probeFailure = (error: NetworkError): NetProbeResult => {
  const reason = PROBE_REASON_OF_NETWORK_KIND[error.kind]
  return reason === 'network'
    ? { ok: false, models: [], reason, message: error.message }
    : { ok: false, models: [], reason }
}

/** 端口自身意外抛错（端口实现违约 / 宿主炸了）：按网络失败兜底，绝不让探测把界面带崩 */
const unexpectedFailure = (error: unknown): NetProbeResult => ({
  ok: false,
  models: [],
  reason: 'network',
  message: error instanceof Error ? error.message : String(error),
})

/** 一次探测的原始响应（两个适配器把各自的形状归一到这里，收口只写一份） */
type ProbeRaw = {
  status: number
  statusText: string
  contentType: string
  /** 读正文（读失败以 NetworkError 拒绝：预算到点 → timeout，其余 → network） */
  readText: () => Promise<string>
}

/**
 * 拿到正文之后的统一收口：网页 → 非 2xx → 解析 JSON → 取模型列表。
 *
 * 顺序与接线前逐条一致：**先认网页再认状态码**（网关那张 401/502 的 HTML 报错页说的是「地址配错」，
 * 比状态码更可操作，也是 `probeProvider` 从 #434 起就在用的口径），所以 401 + HTML 不会进 http 档，
 * 也就不会触发 api 层「这把 Key 已失效」的记账。
 */
type SettledProbe = NetProbeResult & { detailUnsupported?: boolean }

const settleProbe = async (raw: ProbeRaw, detailed: boolean, requireModelList = false): Promise<SettledProbe> => {
  let text: string
  try {
    text = await raw.readText()
  } catch (error) {
    if (isNetworkError(error)) {
      return probeFailure(error)
    }
    return unexpectedFailure(error)
  }
  if (isWebPage(raw.contentType)) {
    return { ok: false, status: raw.status, models: [], reason: 'html' }
  }
  if (raw.status < 200 || raw.status >= 300) {
    let errorType: unknown
    try {
      errorType = JSON.parse(text)?.error?.type
    } catch {
      // A non-JSON response has no gateway error type.
    }
    return {
      ok: false, status: raw.status, models: [], reason: 'http', message: upstreamMessage(text, raw.statusText),
      ...(detailed && raw.status === 400 && errorType === 'invalid_request_error' ? { detailUnsupported: true } : {}),
      ...(raw.status === 503 && errorType === 'api_error' ? { retryable: true } : {}),
    }
  }
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    return { ok: false, status: raw.status, models: [], reason: 'json', message: text.slice(0, 200) }
  }
  const models = parseModelPayload(body)
  const lists = body !== null && typeof body === 'object'
    ? Object.entries(body).filter(([key]) => ['data', 'models', 'model_list', 'result'].includes(key)).map(([, value]) => value)
    : []
  if (requireModelList && !models.some((model) => model.trim() !== '') &&
    !(Array.isArray(body) && body.length === 0) && !lists.some((value) => Array.isArray(value) && value.length === 0)) {
    return { ok: false, status: raw.status, models: [], reason: 'json' }
  }
  const billingMultipliers = readModelBillingMultipliers(body)
  const modelDetails = detailed ? readModelDetails(body) : undefined
  return {
    ok: true, status: raw.status, models,
    ...(billingMultipliers.size > 0 ? { billingMultipliers } : {}),
    ...(modelDetails && modelDetails.size > 0 ? { modelDetails } : {}),
  }
}

/** 空正文的流（`raw.body === null` 时用）：读完即结束 */
const emptyStream = (): ReadableStream<Uint8Array> =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      controller.close()
    },
  })

/** 读完一个字节流（`wrapBody` 已把读失败归一成 NetworkError） */
const readAllText = async (body: ReadableStream<Uint8Array>): Promise<string> => {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let text = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done) {
      break
    }
    text += decoder.decode(value, { stream: true })
  }
  return text + decoder.decode()
}

/** 让一个不支持 signal 的调用也跟着守卫中止（原生桥没有 AbortSignal） */
const racingAbort = <T>(guard: CallGuard, work: Promise<T>): Promise<T> =>
  Promise.race([
    work,
    new Promise<never>((_, reject) => {
      const fail = () => reject(guard.signal.reason)
      if (guard.signal.aborted) {
        fail()
        return
      }
      guard.signal.addEventListener('abort', fail, { once: true })
    }),
  ])

/** Both transports use a single budget for the detail request and compatibility fallback. */
const withModelDetails = (
  options: NetProbeOptions,
  request: (input: NetProbeInput, url: string, detailed: boolean) => Promise<SettledProbe>,
): NetProbe => ({
  async probe(input) {
    const standardUrl = probeUrl(input, options)
    if (options.modelDetails !== true) {
      return request(input, standardUrl, false)
    }
    const startedAt = Date.now()
    let detailUrl: URL
    try {
      detailUrl = new URL(standardUrl)
      detailUrl.searchParams.set('detail', 'full')
    } catch {
      return { ok: false, reason: 'invalid', models: [] }
    }
    const { detailUnsupported, ...result } = await request(input, detailUrl.toString(), true)
    if (!detailUnsupported) {
      return result
    }
    const budget = budgetOf(input)
    const remaining = budget - (Date.now() - startedAt)
    if (budget > 0 && remaining <= 0) {
      return { ok: false, reason: 'timeout', models: [] }
    }
    return request({ ...input, timeoutMs: budget > 0 ? remaining : undefined }, standardUrl, false)
  },
})

/** Web 适配器：裸 fetch（跨域在 WebView 里会被拦，所以只在 Web 端用） */
export const createWebNetProbe = (options: NetProbeOptions = {}): NetProbe => {
  const doFetch: typeof fetch = options.fetch ?? ((input, init) => fetch(input as string, init))
  return withModelDetails(options, async (input, url, detailed) => {
    const guard = beginCall({ url, timeoutMs: budgetOf(input) })
    let response: Response
    try {
      response = await doFetch(url, { method: 'GET', headers: headersOf(input, options), signal: guard.signal })
    } catch (error) {
      guard.release()
      return probeFailure(guard.classify(error))
    }
    return settleProbe({
      status: response.status,
      statusText: response.statusText,
      contentType: response.headers.get('content-type') ?? '',
      readText: () => readAllText(wrapBody(response.body ?? emptyStream(), guard)),
    }, detailed, options.modelDetails === true)
  })
}

/** 原生适配器：走注入的原生 HTTP 桥（WebView 里 fetch 受同源限制，原生端只能走桥） */
export const createNativeNetProbe = (options: NativeNetProbeOptions): NetProbe => {
  const http = options.http
  return withModelDetails(options, async (input, url, detailed) => {
    const guard = beginCall({ url, timeoutMs: budgetOf(input) })
    let response: { status: number; data?: unknown }
    try {
      response = await racingAbort(guard, http.get({ url, headers: headersOf(input, options) }))
    } catch (error) {
      guard.release()
      return probeFailure(guard.classify(error))
    }
    guard.release()
    // 原生桥把正文解析好了（对象或字符串）：字符串原样用，对象回序列化 —— 与接线前一致
    const text = typeof response.data === 'string' ? response.data : JSON.stringify(response.data ?? '')
    return settleProbe({
      status: response.status,
      statusText: String(response.status),
      contentType: NATIVE_CONTENT_TYPE,
      readText: async () => text,
    }, detailed, options.modelDetails === true)
  })
}

export const createNetworkNetProbe = (network: NetworkPort, options: NetProbeOptions): NetProbe =>
  withModelDetails(options, async (input, url, detailed) => {
    const guard = beginCall({ url, timeoutMs: budgetOf(input) })
    try {
      const { status, headers, body } = await network.fetchStream({ url, headers: headersOf(input, options) }, { signal: guard.signal })
      return await settleProbe({
        status, statusText: String(status), contentType: headers['content-type'] ?? '',
        readText: () => readAllText(wrapBody(body, guard)),
      }, detailed, options.modelDetails === true)
    } catch (error) {
      if (isNetworkError(error) && error.kind === 'http-status' && error.status !== undefined) {
        return settleProbe({
          status: error.status, statusText: error.message, contentType: error.headers?.['content-type'] ?? '',
          readText: async () => error.bodyText ?? '',
        }, detailed, options.modelDetails === true)
      }
      return probeFailure(guard.classify(error))
    } finally {
      guard.release()
    }
  })

export type NetProbeFactory = (options?: NetProbeOptions) => NetProbe

/** 缺原生桥时的替身：按网络失败回一档结果（端口契约：永不上抛） */
const missingBridgeProbe = (): NetProbe => ({
  probe: async () => ({
    ok: false,
    models: [],
    reason: 'network',
    message: 'native probe bridge is not injected',
  }),
})

/** 按平台选一个适配器（这是「平台分支」唯一存在的地方；平台判定由注入的 isNative 说） */
export const createNetProbe: NetProbeFactory = (options = {}) => {
  const isNative = options.isNative ?? (() => false)
  if (!isNative()) {
    return createWebNetProbe(options)
  }
  const http = options.http
  return http ? createNativeNetProbe({ ...options, http }) : missingBridgeProbe()
}

let factory: NetProbeFactory = createNetProbe

/**
 * 换掉「按平台选适配器」这一步：**只给接线测试用**（把探测端口换成 fake，验证 `probeProvider`
 * 的对外行为没变），生产不调用。传 `null` 回到按平台选。
 */
export const setNetProbeFactory = (next: NetProbeFactory | null): void => {
  factory = next ?? createNetProbe
}

/** 取一个探测端口（缺省：按平台选） */
export const resolveNetProbe = (options: NetProbeOptions = {}): NetProbe => factory(options)
