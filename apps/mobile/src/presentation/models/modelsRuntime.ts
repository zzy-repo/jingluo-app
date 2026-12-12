/**
 * 模型来源屏的运行时控制器（W15-03 子项 A）：把 `modelsViewModel` 的纯状态机接上
 * 托管 Key 下发（`/api/v1/keys` + 本地安全存储）与第三方 3 秒协议探测（`probeProtocol`）。
 *
 * 设计纪律（与 `accountsRuntime.ts` 同一条口径）：
 *   1. **鸭子类型结构接口，不 import `src/shell/**`**：presentation 不反向依赖壳；
 *   2. **活开关由端口驱动**：`isAlignWired(deps)` / `isProbeWired(deps)` 由 `deps` 是否提供
 *      真实函数动态决定，消除路由层硬编码的 `ALIGN_WIRED = false` / `PROBE_WIRED = false`；
 *   3. **零明文进 ViewModel**：`issueManagedKey` 返回的 `apiKey` 只通过 `saveManagedKey` 写入
 *      安全存储回调，dispatch 进 ViewModel 的只有 `maskKeyTail` 截出的 4 位 `keyTail`；
 *   4. **W13-03 自动重试一次契约**：`planAlign` 给出 `issue` 时首次失败自动重试一次，
 *      二次仍失败才落到 `retryable-failed`（交给用户手动点重试）；
 *   5. **3000ms 协议探测静默降级**：进第三方子页且 `probeDecisionOf(state).kind === 'probe'` 时
 *      触发一次 ≤3000ms 探测；成功写入缓存并按需搬移槽位，超时/异常静默 dispatch `protocol: null`
 *      （不改配置、不写缓存、不弹错）。
 */
import { getConsumeConfig } from '@jingluo/app-config'
import {
  CLAUDE_MODEL_PREFIX, PROBE_TIMEOUT_MS,
  detectProtocol,
  draftOf,
  hostOfBaseUrl,
  maskKeyTail,
  planAlign,
  type AlignPlan,
  type AlignTrigger,
  type ModelProtocol,
  type SourceRowId,
} from '../../../../../src/features/models/index.js'
import {
  createConsumeCommercialGateway,
  type ConsumeCommercialGateway,
} from '../../../../../src/infrastructure/providers/consumeCommercialGateway.js'
import type { NetworkPort } from '../../../../../src/services/net/port.js'
import { createWebNetProbe } from '../../../../../src/services/net/probe.js'
import {
  planBuiltinAutoSelect,
  probeDecisionOf,
  type BuiltinAutoSelectDecision,
  type ConnectivityFailure,
  type ConnectivityResult,
  type ModelsEvent,
  type ModelsState,
} from './modelsViewModel.js'

// ───────────────────────────── 端口契约 ─────────────────────────────

export type AuthSnapshotLike = {
  readonly signedIn: boolean
  readonly hasLocalKey: boolean
  readonly hasIssuedMarker: boolean
  readonly localKeyTail?: string
}

export type IssueManagedKeyResult =
  | {
      readonly ok: true
      readonly apiKey: string
      readonly keyTail: string
      readonly source?: 'issued' | 'existing' | 'remote'
    }
  | {
      readonly ok: false
      readonly reason: string
    }

export interface ModelsRuntimeDeps {
  /** 对接 `ConsumeCommercialGateway.fetchManagedKey` / `claimManagedKey` + 写入本地安全存储 */
  readonly issueManagedKey?: () => Promise<IssueManagedKeyResult>
  /** 安全存储落盘回调（当 `issueManagedKey` 返回明文 `apiKey` 时，可额外由控制器写入安全存储，绝不进 VM state） */
  readonly saveManagedKey?: (input: { readonly apiKey: string; readonly keyTail: string }) => Promise<void> | void
  /** 对接 ≤3s 超时的协议探测 */
  readonly probeProtocol?: (input: {
    readonly baseUrl: string
    readonly timeoutMs: number
    /** 这把 Key：**必须带上**（#68）—— 不带鉴权的探测分不清 401/403 与地址写错 */
    readonly apiKey?: string
  }) => Promise<ModelProtocol | null>
  /** 读某一行来源的目录事实（鉴权方式 / 内置地址与模型）；缺了就不发测试请求（不猜渠道） */
  readonly readSourceFacts?: (sourceId: string) => Promise<SourceFactsLike | null>
  /** 连通性测试的传输（#68）：带鉴权头的一次 `GET {baseUrl}{modelsPath}`，失败以结果返回、不抛异常 */
  readonly probeConnectivity?: (input: ConnectivityProbeInput) => Promise<ConnectivityProbeResultLike>
  /** 读取当前登录态与本地托管 Key 状态快照 */
  readonly readAuthSnapshot?: () => AuthSnapshotLike
  /** 探测成功后按主机写入协议缓存（失败/超时绝不调用） */
  readonly saveProtocolCache?: (host: string, protocol: ModelProtocol) => Promise<void> | void
  /** 时钟注入（测试用确定性时钟，生产缺省 `Date.now`） */
  readonly nowMs?: () => number
  /** 消费服务根地址（注入优先；缺省回落到生产网关常量，不读死地址字面量以外的来源） */
  readonly consumeBaseUrl?: string
  /**
   * 「确认」落库：把来源（地址 / 模型）写进 `features.models` 的当前选择，把 Key 写进该来源自己的凭证槽。
   * 聊天侧的 `models.selection.read()` + `credentials.read()` 读的是同一份，所以确认之后下一条消息就按它走。
   * 未提供（容器没装配）时「确认」只收起表单并如实提示「未保存」。
   */
  readonly saveSource?: (input: SaveSourceInput) => Promise<SaveSourceResult>
  /** 读回已保存的当前选择（打开页面时预填地址 / 模型；Key 永不回显） */
  readonly readSelection?: () => Promise<SavedSelectionLike | null>
}

export type SaveSourceInput = {
  readonly sourceId: string
  /** 仅「可自填地址」的来源才给；其它来源不传，领域层会拒绝多余字段 */
  readonly baseUrl?: string
  readonly model?: string
  /** 明文只在这条调用里经过，进凭证端口后即丢；不进 ViewModel、不进日志 */
  readonly apiKey?: string
}

export type SaveSourceResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: 'credential-missing' | 'invalid' | 'failed' }

export type SavedSelectionLike = {
  readonly sourceId: string
  readonly baseUrl: string
  readonly model: string
  readonly explicitModel: boolean
}

/** 端点注入的最小形状（壳容器里若有 `endpoints` 就按这个读） */
export interface ModelsEndpointsLike {
  readonly consume?: { readonly baseUrl?: string } | null
  readonly consumeBaseUrl?: string
}

/** 消费服务生产网关（从 `@jingluo/app-config` 读取 `config/endpoints.json` 的 `consume.baseUrl`）；注入缺失时才用 */
export const getDefaultConsumeBaseUrl = (): string => getConsumeConfig().baseUrl
export const DEFAULT_CONSUME_BASE_URL = getDefaultConsumeBaseUrl()

export interface ModelsRuntimeDeps {
  /** 读取持久化存储中的主机级协议探测缓存 */
  readonly readProtocolCache?: () => Promise<Readonly<Record<string, ModelProtocol>>> | Readonly<Record<string, ModelProtocol>>
}

/** 壳容器的最小鸭子类型结构（无需 import `src/shell/**`） */
export interface ModelsContainerLike {
  readonly modelsRuntime?: ModelsRuntimeDeps | null
  readonly features?: {
    readonly accounts?: {
      readonly service?: {
        getSnapshot?: () => {
          readonly phase?: string
          readonly identity?: { readonly accountId: string } | null
          readonly modelKey?: { readonly key: string | null }
        }
        setModelKey?: (key: string | null) => Promise<void>
      }
    }
    readonly models?: {
      readonly probe?: (input: { readonly sourceId?: string; readonly baseUrl?: string; readonly timeoutMs?: number }) => Promise<unknown>
      readonly select?: (input: {
        readonly sourceId: string
        readonly baseUrl?: string
        readonly model?: string
      }) => Promise<unknown>
      readonly current?: () => Promise<SavedSelectionLike | null>
    }
  }
  readonly ports?: {
    readonly network?: unknown
    readonly features?: {
      readonly accounts?: {
        /** 只有单测 / 独立挂载会直接给这一格；生产端口面上没有它（见 `createModelsRuntimeDeps` 的说明） */
        readonly readAccessToken?: () => string | null
        /**
         * 生产端口面上真正在的那一格（`FeaturePorts.accounts.sessionProvider`）：令牌从它取。
         * #198 之前本文件只认 `readAccessToken`，于是生产装配恒判「未接线」。
         */
        readonly sessionProvider?: {
          readonly getAccessToken?: () => string | null
        }
      }
      readonly models?: {
        /** 目录：`locked` 判断「来源不需要用户自己的 Key」；其余字段供测试请求取路径与鉴权头 */
        readonly catalog?: {
          get(sourceId: string): Promise<(SourceFactsLike & { readonly locked: boolean }) | undefined>
        }
        readonly credentials?: {
          read(sourceId: string): Promise<string | null>
          write(sourceId: string, secret: string): Promise<void>
        }
      }
      readonly settings?: {
        readonly store?: {
          read(key: string): Promise<string | null>
          write(key: string, value: string): Promise<void>
        }
      }
    }
  }
  /** 端点表（若有：`endpoints.consume.baseUrl` 就是消费服务根） */
  readonly endpoints?: ModelsEndpointsLike | null
  /** 端点表的扁平写法（与 `endpoints` 二选一，注入方给哪个就用哪个） */
  readonly consumeBaseUrl?: string
}

export type ModelsDispatch = (event: ModelsEvent) => void

export type RunModelsAlignOutcome = {
  readonly aligned: boolean
  readonly plan: AlignPlan
  readonly attempts: number
  readonly keyTail: string | null
  readonly reason: string | null
}

export type RunModelsProbeOutcome = {
  readonly probed: boolean
  readonly protocol: ModelProtocol | null
  readonly host: string
}

// ─────────────────── 连通性测试（#68）与模型候选（#69）的端口 ───────────────────

/**
 * 目录事实的最小形状（`ProviderCatalogPort.get()` 的子集）。
 *
 * 为什么要它：请求的**路径与鉴权头必须来自同一份渠道事实**（Legacy 的 spec.auth / spec.paths
 * 就是这件事）。缺了它只能在界面里手写渠道知识，那正是 #297 那类「两处各写一遍」的病因。
 */
export type SourceFactsLike = {
  readonly sourceId: string
  /** 线上协议标识（`anthropic` / `openai`…） */
  readonly protocol: string
  /** 鉴权方式标识（`x-api-key` / `bearer`）—— 决定鉴权头，与 Legacy `spec.auth` 同义 */
  readonly auth: string
  readonly defaults: { readonly baseUrl?: string; readonly model?: string }
}

/** 探测输入：地址 + Key + 鉴权方式 + 模型列表路径（四者必须同源，见 `SourceFactsLike`） */
export type ConnectivityProbeInput = {
  /** 已规范化的服务地址（不含尾部斜杠） */
  readonly baseUrl: string
  readonly apiKey: string
  /** 目录事实里的 `auth`：`bearer` → `Authorization: Bearer`，其余 → `x-api-key` */
  readonly auth: string
  /** 模型列表路径（`/v1/models` / 官方 `/models`） */
  readonly modelsPath: string
  readonly timeoutMs?: number
}

/** 探测结果：与 Legacy `ProviderProbeResult` 同形（七档 `reason` 逐字相同） */
export type ConnectivityProbeResultLike = {
  readonly ok: boolean
  readonly status?: number
  readonly models: string[]
  readonly billingMultipliers?: ReadonlyMap<string, number>
  readonly reason?: ConnectivityFailure
  readonly message?: string
}

/** 显式连通性测试的预算：与 Legacy `probeProvider` 的默认口径一致（15s），不是协议探测的 3s */
export const CONNECTIVITY_TIMEOUT_MS = 15_000

// ───────────────────────────── 活开关判定 ─────────────────────────────

export const isAlignWired = (deps: ModelsRuntimeDeps | null | undefined): boolean =>
  typeof deps?.issueManagedKey === 'function'

export const isProbeWired = (deps: ModelsRuntimeDeps | null | undefined): boolean =>
  typeof deps?.probeProtocol === 'function'

const nonEmptyString = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() !== '' ? value.trim() : null

// ───────────────── 测试请求的构造（#68：路径与鉴权头同源）─────────────────

/**
 * 服务地址规范化：只接受 `http(s)://` 且能被 URL 解析的地址。
 * 返回 null 就落到 Legacy 的 `invalid` 那一档（`settingsBaseUrlInvalid`），**不发请求**。
 */
export const normalizeProbeBaseUrl = (raw: string): string | null => {
  const trimmed = raw.trim()
  if (!/^https?:\/\//i.test(trimmed)) {
    return null
  }
  try {
    // 解析只是为了证明它合法（端口自己不再判）
    const url = new URL(trimmed)
    if (url.hostname === '') {
      return null
    }
  } catch {
    return null
  }
  return trimmed.replace(/\/+$/, '')
}

/** 协议探测缓存的持久化设置表键名 */
export const MODEL_PROTOCOL_CACHE_SETTING_KEY = 'jingluo.models.protocolCache.v1'

const isOfficialAnthropicBase = (baseUrl?: string): boolean => {
  if (typeof baseUrl !== 'string' || baseUrl.trim() === '') return false
  const host = hostOfBaseUrl(baseUrl)
  return host === 'api.anthropic.com' || host.endsWith('.anthropic.com')
}

/** 鉴权头：按目录事实的 `auth` 决定；直连官方 Anthropic 主机时附带必填的 `anthropic-version` */
export const authHeaderOf = (auth: string, apiKey: string, baseUrl?: string): Record<string, string> =>
  auth === 'x-api-key'
    ? {
        'x-api-key': apiKey,
        ...(isOfficialAnthropicBase(baseUrl) ? { 'anthropic-version': '2023-06-01' } : {}),
      }
    : { Authorization: `Bearer ${apiKey}` }

/**
 * 模型列表路径：官方渠道是 `{base}/models`（Legacy `deepseek.paths.models`），
 * 其余渠道是 `{base}/v1/models`；地址本身已经以 `/v1`、`/v3` 等版本前缀结尾时不再重复拼一层。
 */
export const modelsPathOfRow = (row: SourceRowId, baseUrl: string): string => {
  if (row === 'deepseek-official') {
    return '/models'
  }
  return /\/v\d+$/i.test(baseUrl.trim().replace(/\/+$/, '')) ? '/models' : '/v1/models'
}

/** 行 → 目录来源 id（三行手风琴与目录 id 同名） */
export const catalogSourceIdOfRow = (row: SourceRowId): string => row

/** 读指定来源 id 的目录事实；读不到就如实给 null */
const readFactsBySourceId = async (deps: ModelsRuntimeDeps, sourceId: string): Promise<SourceFactsLike | null> => {
  if (typeof deps.readSourceFacts !== 'function') {
    return null
  }
  try {
    return await deps.readSourceFacts(sourceId)
  } catch {
    return null
  }
}

/** 读一行来源的目录事实；第三方行优先按当前已识别协议读取对应目录项（`anthropic` vs `thirdparty`） */
const readFactsOf = async (
  deps: ModelsRuntimeDeps,
  row: SourceRowId,
  protocol?: ModelProtocol,
): Promise<SourceFactsLike | null> => {
  const preferredId =
    row === 'thirdparty' && protocol === 'anthropic' ? 'anthropic' : catalogSourceIdOfRow(row)
  const primary = await readFactsBySourceId(deps, preferredId)
  if (primary !== null) {
    return primary
  }
  if (preferredId !== catalogSourceIdOfRow(row)) {
    return readFactsBySourceId(deps, catalogSourceIdOfRow(row))
  }
  return null
}

const isAllClaudeModels = (models: readonly string[]): boolean =>
  models.length > 0 && models.every((item) => item.trim().toLowerCase().startsWith(CLAUDE_MODEL_PREFIX))

/**
 * 零推理消耗的端点指纹探针：当第三方反代未开放 `GET /v1/models`（返 404/405）时，
 * 发送空对象 `{}` 触发网关前置 schema 校验，区分 Anthropic Messages（`type: 'error'` + `error.type`）
 * 与 OpenAI Chat Completions，不产生任何上游模型推理计费。
 */
const probeEndpointFingerprint = async (
  network: NetworkPort | undefined,
  baseUrl: string,
  apiKey: string,
  timeoutMs: number,
): Promise<ModelProtocol | null> => {
  if (!network || typeof network.fetchJson !== 'function') return null
  const base = baseUrl.trim().replace(/\/+$/, '')
  const versioned = /\/v\d+$/i.test(base)
  const messagesUrl = versioned ? `${base}/messages` : `${base}/v1/messages`
  const budget = Math.max(500, Math.min(1_500, timeoutMs))
  try {
    const res = await network.fetchJson<unknown>({
      url: messagesUrl,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        ...authHeaderOf('x-api-key', apiKey, base),
        'anthropic-version': '2023-06-01',
      },
      body: '{}',
      timeoutMs: budget,
    })
    const data = res.data as Record<string, unknown> | undefined
    if (res.status !== 404 && res.status !== 405 && data && data.type === 'error' && typeof data.error === 'object') {
      return 'anthropic'
    }
  } catch (err: unknown) {
    const status = (err as { status?: unknown } | null)?.status
    const message = err instanceof Error ? err.message : String(err)
    if (status === 400 && /anthropic|messages.*required|max_tokens.*required|invalid_request_error/i.test(message)) {
      return 'anthropic'
    }
  }
  const chatUrl = versioned ? `${base}/chat/completions` : `${base}/v1/chat/completions`
  try {
    const res = await network.fetchJson<unknown>({
      url: chatUrl,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        ...authHeaderOf('bearer', apiKey, base),
      },
      body: '{}',
      timeoutMs: budget,
    })
    if (res.status !== 404 && res.status !== 405) {
      return 'openai-compatible'
    }
  } catch (err: unknown) {
    const status = (err as { status?: unknown } | null)?.status
    if (status === 400 || status === 422) {
      return 'openai-compatible'
    }
  }
  return null
}

/** 探测结果 → ViewModel 的结论形状（null 一律收敛成 null，界面不用再判 undefined） */
const toConnectivityResult = (raw: ConnectivityProbeResultLike): ConnectivityResult => ({
  ok: raw.ok,
  status: typeof raw.status === 'number' ? raw.status : null,
  models: Array.isArray(raw.models) ? raw.models : [],
  reason: raw.ok ? null : (raw.reason ?? 'network'),
  message: typeof raw.message === 'string' ? raw.message : null,
})

/** 没接线时的兜底结果：如实按「无法连接」返回，绝不伪造成功 */
const unwiredProbeResult = (): ConnectivityResult => ({
  ok: false,
  status: null,
  models: [],
  reason: 'network',
  message: 'probe-unwired',
})

/**
 * 消费服务根地址解析：**注入优先，常量兜底**。
 *
 * 读取顺序：`injected`（显式注入） → `container.consumeBaseUrl`（宿主事实） →
 * `endpoints.consume.baseUrl` → `endpoints.consumeBaseUrl` → `DEFAULT_CONSUME_BASE_URL`。
 *
 * **为什么容器值必须排在 `endpoints.consume.baseUrl` 之前**（曾经反了，Web 上托管 Key 领不到）：
 * `container.consumeBaseUrl` 是装配入口按平台解析过的**宿主事实** ——
 * `app/_layout.tsx` 的 `resolveConsumeBaseUrl()` 在 Web 上给本页 `location.origin`，
 * 在原生上给 `config/endpoints.json` 的绝对地址。而 `endpoints.consume.baseUrl` 永远是配置表里
 * 注入的那个绝对地址（消费 API 来源取 app-config 注入；本文件不写域名字面量），它**不发 CORS 头、`OPTIONS` 回 403**，
 * 浏览器里拿它发 `POST /api/v1/keys` 会在预检阶段被挡死 —— 请求根本没发出去，
 * 表现出来就是「托管 Key 领取失败（network）」，而登录 / 账本走的是同源那条，看着一切正常。
 *
 * **为什么不在这里再判一次 `Platform.OS`**：平台分流已经在 `app/_layout.tsx` 做完了，
 * 容器带下来的就是**该平台正确的那个值**（原生 = 绝对地址，Web = 同源 origin）。
 * 在这里再判一次等于把同一个口径写两处，迟早不一致；判据只有一处才守得住。
 * 因此原生端行为不变：它拿到的仍是配置里的绝对地址（`resolveConsumeBaseUrl()` 的非 Web 分支），
 * 顺序调整对原生是恒等变换。
 *
 * 缺省（旧装配路径 / 单测没接容器事实）仍回落到 `endpoints.consume.baseUrl` 与常量，
 * 也就是**保持原来那条绝对地址的路**，不静默指向一个不存在的反代。
 *
 * 为什么不再看 `__ENDPOINTS__.chatBaseUrl`：它是**对话上游**地址（`providers.ts` 的
 * `ours.defaults.baseUrl`），不是消费服务网关；拿它当 `/api/v1/keys` 的根会打错主机。
 * 原来那段三元的两条分支字面量相同，等于永远只用常量，属于死代码。
 */
export const resolveConsumeBaseUrl = (
  container: ModelsContainerLike | null | undefined,
  injected: string | undefined | null,
): string => {
  const endpoints = container?.endpoints ?? null
  return (
    // 显式注入最优先：单测 / 独立挂载要能指向自己的假服务器
    nonEmptyString(injected) ??
    // 宿主事实（已按平台解析：Web = 本页 origin，原生 = 配置绝对地址）
    nonEmptyString(container?.consumeBaseUrl) ??
    // 配置表原样（绝对地址）：只有容器没给时才用
    nonEmptyString(endpoints?.consume?.baseUrl) ??
    nonEmptyString(endpoints?.consumeBaseUrl) ??
    DEFAULT_CONSUME_BASE_URL
  )
}

/**
 * 从壳容器提取 `ModelsRuntimeDeps`。
 * 容器为 `null` 或未装配对应网关时安全退回空对象（开关保持 `false`，如实显示未接线）。
 */
export const createModelsRuntimeDeps = (
  container: ModelsContainerLike | null | undefined,
  overrides: ModelsRuntimeDeps = {},
): ModelsRuntimeDeps => {
  const fromContainer: ModelsRuntimeDeps = container?.modelsRuntime ?? {}
  const accountService = container?.features?.accounts?.service

  const getSnapshotFn = accountService?.getSnapshot
  const readAuthSnapshot: (() => AuthSnapshotLike) | undefined =
    overrides.readAuthSnapshot ??
    fromContainer.readAuthSnapshot ??
    (typeof getSnapshotFn === 'function'
      ? () => {
          const snap = getSnapshotFn.call(accountService)
          const signedIn = snap.phase === 'signedIn' && snap.identity !== null && snap.identity !== undefined
          const key = snap.modelKey?.key ?? null
          const hasLocalKey = typeof key === 'string' && key.trim().length > 0
          const tail = maskKeyTail(key) ?? undefined
          return {
            signedIn,
            hasLocalKey,
            hasIssuedMarker: hasLocalKey,
            ...(tail === undefined ? {} : { localKeyTail: tail }),
          }
        }
      : undefined)

  const network = container?.ports?.network as NetworkPort | undefined
  /**
   * 访问令牌读口（#198）。
   *
   * 原来这一句是 `container?.ports?.features?.accounts?.readAccessToken`，但**端口面上没有这一格**：
   * 生产装配的 `ports.features.accounts` 逐成员转发五项 —— `service` / `gateway` / `transport` /
   * `sessionProvider` / `store`（`apps/mobile/src/shell/adapters/productionAssembly.ts:2478-2492`，
   * 那里刻意不铺整个适配器对象，见 `FeaturePorts.accounts` 的头注）。`readAccessToken` 只挂在
   * **适配器对象**上（`apps/mobile/src/shell/adapters/accounts.ts:374`），而它自己也只是
   * `service.sessionProvider.getAccessToken()` 的转发。
   *
   * 于是三元判定恒落在 `undefined` 那一支：托管 Key 网关在生产装配里从来没接上线，
   * 界面恒报「领取失败：align-unwired」——不是服务端拒绝，也不是时序问题（那一格从来就不存在）。
   *
   * 现在按端口面上的真源取：`sessionProvider.getAccessToken()`（`packages/account/src/ports.ts:102`）。
   * 显式 `readAccessToken` 仍然优先（单测 / 独立挂载能只注入一个函数），两者都没有才算未接线。
   * 取的是**现读现发**的闭包 —— 网关每次请求时才调 `accessToken()`，所以登录成功之后不需要
   * 重新装配 deps，也不存在「首帧 undefined 就永久 undefined」的时序陷阱。
   */
  const accountsPort = container?.ports?.features?.accounts
  const sessionProvider = accountsPort?.sessionProvider
  const tokenReader = sessionProvider?.getAccessToken
  const readAccessToken: (() => string | null) | undefined =
    typeof accountsPort?.readAccessToken === 'function'
      ? accountsPort.readAccessToken
      : typeof tokenReader === 'function'
        ? () => tokenReader.call(sessionProvider)
        : undefined
  const consumedBaseUrl = resolveConsumeBaseUrl(container, overrides.consumeBaseUrl ?? fromContainer.consumeBaseUrl)

  const autoIssueManagedKey: (() => Promise<IssueManagedKeyResult>) | undefined =
    overrides.issueManagedKey ??
    fromContainer.issueManagedKey ??
    (network !== undefined && typeof network.fetchJson === 'function' && typeof readAccessToken === 'function'
      ? createGatewayIssueManagedKey({
          gateway: createConsumeCommercialGateway({
            network,
            baseUrl: consumedBaseUrl,
            accessToken: () => readAccessToken(),
          }),
          writeSecureKey: async (secret) => {
            await accountService?.setModelKey?.(secret)
          },
        })
      : undefined)

  const modelsFeature = container?.features?.models
  const credentials = container?.ports?.features?.models?.credentials
  const catalog = container?.ports?.features?.models?.catalog

  /** 目录事实：路径与鉴权头的唯一来源（读不到就不发请求，绝不猜渠道） */
  const autoReadSourceFacts: ModelsRuntimeDeps['readSourceFacts'] =
    overrides.readSourceFacts ??
    fromContainer.readSourceFacts ??
    (catalog !== undefined && typeof catalog.get === 'function'
      ? async (sourceId) => {
          const facts = await catalog.get(sourceId)
          if (facts === undefined || facts === null) {
            return null
          }
          return {
            sourceId: facts.sourceId,
            protocol: facts.protocol,
            auth: facts.auth,
            defaults: facts.defaults ?? {},
          }
        }
      : undefined)

  /**
   * 连通性测试的传输（#68）：`GET {baseUrl}{modelsPath}`，鉴权头按目录事实的 `auth`。
   *
   * 传输走 `src/services/net/probe.ts` 的 NetProbe 端口 —— 它已经把「超时 / 断网 / 网页 /
   * 非 JSON / 非 2xx」归一成 Legacy 那七档 `reason`，界面只是把 `reason` 翻成一句话。
   */
  const settingsStore = container?.ports?.features?.settings?.store

  const parseProtocolCacheJson = (raw: string | null): Record<string, ModelProtocol> => {
    if (!raw) return {}
    try {
      const parsed: unknown = JSON.parse(raw)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
      const out: Record<string, ModelProtocol> = {}
      for (const [host, proto] of Object.entries(parsed as Record<string, unknown>)) {
        const cleanHost = host.trim().toLowerCase()
        if (cleanHost !== '' && (proto === 'anthropic' || proto === 'openai-compatible')) {
          out[cleanHost] = proto
        }
      }
      return out
    } catch {
      return {}
    }
  }

  const autoReadProtocolCache: ModelsRuntimeDeps['readProtocolCache'] | undefined =
    overrides.readProtocolCache ??
    fromContainer.readProtocolCache ??
    (settingsStore !== undefined && typeof settingsStore.read === 'function'
      ? async () => {
          const raw = await settingsStore.read(MODEL_PROTOCOL_CACHE_SETTING_KEY).catch(() => null)
          return parseProtocolCacheJson(raw)
        }
      : undefined)

  const autoSaveProtocolCache: ModelsRuntimeDeps['saveProtocolCache'] | undefined =
    overrides.saveProtocolCache ??
    fromContainer.saveProtocolCache ??
    (settingsStore !== undefined &&
    typeof settingsStore.read === 'function' &&
    typeof settingsStore.write === 'function'
      ? async (host, protocol) => {
          const cleanHost = host.trim().toLowerCase()
          if (cleanHost === '' || (protocol !== 'anthropic' && protocol !== 'openai-compatible')) return
          const raw = await settingsStore.read(MODEL_PROTOCOL_CACHE_SETTING_KEY).catch(() => null)
          const current = parseProtocolCacheJson(raw)
          delete current[cleanHost]
          current[cleanHost] = protocol
          const entries = Object.entries(current)
          const bounded = entries.length > 64 ? Object.fromEntries(entries.slice(entries.length - 64)) : current
          await settingsStore.write(MODEL_PROTOCOL_CACHE_SETTING_KEY, JSON.stringify(bounded)).catch(() => undefined)
        }
      : undefined)

  const autoProbeConnectivity: ModelsRuntimeDeps['probeConnectivity'] =
    overrides.probeConnectivity ??
    fromContainer.probeConnectivity ??
    (async (input) => {
      const probe = createWebNetProbe({
        modelsPath: input.modelsPath,
        headers: ({ apiKey }) => authHeaderOf(input.auth, apiKey, input.baseUrl),
      })
      const result = await probe.probe({
        baseUrl: input.baseUrl,
        apiKey: input.apiKey,
        ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
      })
      return result
    })

  const autoReadSelection: ModelsRuntimeDeps['readSelection'] | undefined =
    overrides.readSelection ??
    fromContainer.readSelection ??
    (typeof modelsFeature?.current === 'function' ? () => modelsFeature.current!() : undefined)

  /**
   * 真实网络协议探测（≤3s）：
   *   · 无可用 Key（草稿未填且同主机无已保存第三方凭证）时零网络返回 `null`；
   *   · 域名含 `anthropic` 时用 `x-api-key` 验证；
   *   · 自定义域名先用 `Bearer` 探 `/models`，若返回全 `claude-*` 模型判 `anthropic`；
   *     若 `Bearer` 401/403 则自动换 `x-api-key` 复探，200 即实锤 `anthropic`；
   *     若 `/models` 404/405 则发送零推理消耗的参数指纹校验区分 `anthropic` 与 `openai-compatible`。
   */
  const autoProbeProtocol: NonNullable<ModelsRuntimeDeps['probeProtocol']> | undefined =
    overrides.probeProtocol ??
    fromContainer.probeProtocol ??
    (typeof autoProbeConnectivity === 'function' && autoReadSourceFacts !== undefined
      ? async ({ baseUrl, timeoutMs, apiKey }) => {
          const normalized = normalizeProbeBaseUrl(baseUrl)
          if (normalized === null) {
            return null
          }
          let effectiveKey = (apiKey ?? '').trim()
          if (effectiveKey === '' && credentials !== undefined && autoReadSelection !== undefined) {
            try {
              const saved = await autoReadSelection()
              if (
                saved !== null &&
                (saved.sourceId === 'thirdparty' || saved.sourceId === 'anthropic' || saved.sourceId === 'openai') &&
                hostOfBaseUrl(saved.baseUrl) !== '' &&
                hostOfBaseUrl(saved.baseUrl) === hostOfBaseUrl(normalized)
              ) {
                effectiveKey = ((await credentials.read(saved.sourceId)) ?? '').trim()
              }
            } catch {
              effectiveKey = ''
            }
          }
          if (effectiveKey === '') {
            return null
          }
          const modelsPath = modelsPathOfRow('thirdparty', normalized)
          const localGuess = detectProtocol({ baseUrl: normalized, model: '' })
          if (localGuess === 'anthropic') {
            const anthropicFacts = await autoReadSourceFacts('anthropic')
            const res = await autoProbeConnectivity({
              baseUrl: normalized,
              apiKey: effectiveKey,
              auth: anthropicFacts?.auth ?? 'x-api-key',
              modelsPath,
              timeoutMs,
            })
            if (res.ok) return 'anthropic'
            if (res.status === 404 || res.status === 405) {
              return (await probeEndpointFingerprint(network, normalized, effectiveKey, timeoutMs)) ?? 'anthropic'
            }
            return null
          }

          const thirdPartyFacts = await autoReadSourceFacts('thirdparty')
          const primaryAuth = thirdPartyFacts?.auth ?? 'bearer'
          const first = await autoProbeConnectivity({
            baseUrl: normalized,
            apiKey: effectiveKey,
            auth: primaryAuth,
            modelsPath,
            timeoutMs,
          })
          if (first.ok) {
            return isAllClaudeModels(first.models) ? 'anthropic' : 'openai-compatible'
          }
          if (first.status === 401 || first.status === 403) {
            const altAuth = primaryAuth === 'x-api-key' ? 'bearer' : 'x-api-key'
            const second = await autoProbeConnectivity({
              baseUrl: normalized,
              apiKey: effectiveKey,
              auth: altAuth,
              modelsPath,
              timeoutMs: Math.max(800, Math.floor(timeoutMs / 2)),
            })
            if (second.ok) {
              return altAuth === 'x-api-key' ? 'anthropic' : 'openai-compatible'
            }
          }
          if (first.status === 404 || first.status === 405) {
            return probeEndpointFingerprint(network, normalized, effectiveKey, timeoutMs)
          }
          return null
        }
      : undefined)

  const autoSaveSource: ModelsRuntimeDeps['saveSource'] | undefined =
    overrides.saveSource ??
    fromContainer.saveSource ??
    (typeof modelsFeature?.select === 'function' && credentials !== undefined
      ? async (input) => {
          const select = modelsFeature.select
          if (typeof select !== 'function') {
            return { ok: false, reason: 'failed' }
          }
          try {
            const typed = (input.apiKey ?? '').trim()
            const facts = catalog === undefined ? undefined : await catalog.get(input.sourceId)
            const managed = facts?.locked === true
            if (typed === '' && !managed) {
              let existing = await credentials.read(input.sourceId)
              // 同一第三方服务主机下仅切换模型导致协议在 thirdparty <-> anthropic 间自动切换时，
              // 自动继承先前已确认保存的同主机兄弟槽位凭证，无需用户重复粘贴同一把 Key；不同主机或其它渠道严禁借用。
              if (
                (existing === null || existing.trim() === '') &&
                (input.sourceId === 'thirdparty' || input.sourceId === 'anthropic') &&
                typeof input.baseUrl === 'string' &&
                hostOfBaseUrl(input.baseUrl) !== '' &&
                typeof modelsFeature.current === 'function'
              ) {
                const prev = await modelsFeature.current().catch(() => null)
                if (
                  prev !== null &&
                  (prev.sourceId === 'thirdparty' || prev.sourceId === 'anthropic' || prev.sourceId === 'openai') &&
                  prev.sourceId !== input.sourceId &&
                  hostOfBaseUrl(prev.baseUrl) === hostOfBaseUrl(input.baseUrl)
                ) {
                  const siblingKey = await credentials.read(prev.sourceId)
                  if (siblingKey !== null && siblingKey.trim() !== '') {
                    await credentials.write(input.sourceId, siblingKey.trim())
                    existing = siblingKey.trim()
                  }
                }
              }
              if (existing === null || existing.trim() === '') {
                return { ok: false, reason: 'credential-missing' }
              }
            }
            if (typed !== '' && !managed) {
              await credentials.write(input.sourceId, typed)
            }
            await select.call(modelsFeature, {
              sourceId: input.sourceId,
              ...(input.baseUrl === undefined ? {} : { baseUrl: input.baseUrl.trim() }),
              ...(input.model === undefined ? {} : { model: input.model.trim() }),
            })
            return { ok: true }
          } catch (error: unknown) {
            const code = (error as { code?: unknown } | null)?.code
            return { ok: false, reason: code === 'field-required' || code === 'field-not-allowed' ? 'invalid' : 'failed' }
          }
        }
      : undefined)

  return {
    ...fromContainer,
    ...overrides,
    ...(autoSaveSource === undefined ? {} : { saveSource: autoSaveSource }),
    ...(autoReadSelection === undefined ? {} : { readSelection: autoReadSelection }),
    ...(autoReadSourceFacts === undefined ? {} : { readSourceFacts: autoReadSourceFacts }),
    ...(autoProbeConnectivity === undefined ? {} : { probeConnectivity: autoProbeConnectivity }),
    ...(readAuthSnapshot === undefined ? {} : { readAuthSnapshot }),
    ...(autoIssueManagedKey === undefined ? {} : { issueManagedKey: autoIssueManagedKey }),
    ...(autoProbeProtocol === undefined ? {} : { probeProtocol: autoProbeProtocol }),
    ...(autoSaveProtocolCache === undefined ? {} : { saveProtocolCache: autoSaveProtocolCache }),
    ...(autoReadProtocolCache === undefined ? {} : { readProtocolCache: autoReadProtocolCache }),
  }
}

/**
 * 将 `ConsumeCommercialGateway`（`/api/v1/keys`）与安全存储回调装配成 `issueManagedKey` 端口：
 * 先 `fetchManagedKey()`（取回已有 Key），若 `not-found` 再 `claimManagedKey()`（新建下发），
 * 拿到明文 `secret` 后立即写入安全存储，对外只暴露结果与 4 位尾号。
 *
 * 「服务端还没有 Key」由网关侧落成 `not-found`（`data.items` 为空数组就是这一档），
 * 所以下面的 `error.kind === 'not-found'` 分支是**首次领用**的唯一入口 —— 网关若把它
 * 误报成 `bad-response`，`claimManagedKey()` 就永远走不到。
 */
export const createGatewayIssueManagedKey = (input: {
  readonly gateway: Pick<ConsumeCommercialGateway, 'fetchManagedKey' | 'claimManagedKey'>
  readonly writeSecureKey?: (secret: string, tail: string) => Promise<void> | void
}): (() => Promise<IssueManagedKeyResult>) => {
  return async (): Promise<IssueManagedKeyResult> => {
    const existing = await input.gateway.fetchManagedKey()
    if (existing.ok) {
      const tail = maskKeyTail(existing.value.secret) ?? existing.value.tail
      await input.writeSecureKey?.(existing.value.secret, tail)
      return {
        ok: true,
        apiKey: existing.value.secret,
        keyTail: tail,
        source: 'existing',
      }
    }
    if (existing.error.kind !== 'not-found') {
      return { ok: false, reason: existing.error.kind }
    }
    const claimed = await input.gateway.claimManagedKey()
    if (!claimed.ok) {
      return { ok: false, reason: claimed.error.kind }
    }
    const tail = maskKeyTail(claimed.value.secret) ?? claimed.value.tail
    await input.writeSecureKey?.(claimed.value.secret, tail)
    return {
      ok: true,
      apiKey: claimed.value.secret,
      keyTail: tail,
      source: 'issued',
    }
  }
}

// ───────────────────────────── 控制器函数 ─────────────────────────────

const DEFAULT_AUTH_SNAPSHOT: AuthSnapshotLike = {
  signedIn: false,
  hasLocalKey: false,
  hasIssuedMarker: false,
}

const sanitizeTail = (keyTail: string, apiKey: string): string => {
  const fromTail = keyTail.trim()
  if (fromTail.length > 0 && fromTail.length <= 4 && !fromTail.startsWith('sk-')) {
    return fromTail
  }
  return maskKeyTail(apiKey) ?? fromTail.slice(-4)
}

const callIssueOnce = async (deps: ModelsRuntimeDeps): Promise<IssueManagedKeyResult> => {
  if (typeof deps.issueManagedKey !== 'function') {
    return { ok: false, reason: 'align-unwired' }
  }
  try {
    const res = await deps.issueManagedKey()
    if (!res.ok) {
      return { ok: false, reason: res.reason || 'issue-failed' }
    }
    const tail = sanitizeTail(res.keyTail, res.apiKey)
    await deps.saveManagedKey?.({ apiKey: res.apiKey, keyTail: tail })
    return { ok: true, apiKey: res.apiKey, keyTail: tail, source: res.source }
  } catch (error: unknown) {
    const reason = error instanceof Error && error.message.trim() !== '' ? error.message.trim() : 'network'
    return { ok: false, reason }
  }
}

/**
 * 驱动一次托管 Key 对齐（启动 / 从设置页进入 / 手动重试 / 登录成功）。
 *
 * 流程：
 *   1. 读取 `readAuthSnapshot()`，向 ViewModel 派发对齐触发事件（`startup` / `open-from-settings` / `retry-align`）；
 *   2. 用同一套 `planAlign` 计算对齐计划：
 *      - `skip` / `adopt-local` / `aligned`：同步落位，零网络请求；
 *      - `issue`（远程下发）：当 `deps.issueManagedKey` 已接线时真正发起调用：
 *        - 首次失败 → dispatch `issue-failed`（进入 `retrying`，界面保持「对齐中」）并**自动重试一次**；
 *        - 任一次成功 → dispatch `{ type: 'issue-succeeded', keyTail, source, nowMs }`
 *          （明文 `apiKey` 只进 `saveManagedKey` 安全存储回调，绝不进入 ViewModel state）；
 *        - 二次仍失败 → dispatch 第二次 `issue-failed`（落 `retryable-failed`，亮起手动重试按钮）。
 */
export const runModelsAlign = async (
  state: ModelsState,
  dispatch: ModelsDispatch,
  deps: ModelsRuntimeDeps = {},
  trigger: AlignTrigger = 'startup',
): Promise<RunModelsAlignOutcome> => {
  const now = deps.nowMs ?? (() => Date.now())
  const snapshot: AuthSnapshotLike = deps.readAuthSnapshot
    ? deps.readAuthSnapshot()
    : trigger === 'manual-retry'
      ? { signedIn: state.signedIn, hasLocalKey: false, hasIssuedMarker: false }
      : DEFAULT_AUTH_SNAPSHOT
  const signedIn = trigger === 'manual-retry' && !deps.readAuthSnapshot ? state.signedIn : snapshot.signedIn
  const localKeyTail = snapshot.localKeyTail ?? null
  const t0 = now()

  if (trigger === 'settings-open-after-block') {
    dispatch({
      type: 'open-from-settings',
      signedIn,
      hasLocalKey: snapshot.hasLocalKey,
      hasIssuedMarker: snapshot.hasIssuedMarker,
      localKeyTail,
      nowMs: t0,
    })
  } else if (trigger === 'manual-retry') {
    dispatch({
      type: 'retry-align',
      hasLocalKey: snapshot.hasLocalKey,
      hasIssuedMarker: snapshot.hasIssuedMarker,
      localKeyTail,
      nowMs: t0,
    })
  } else {
    dispatch({
      type: 'startup',
      signedIn,
      hasLocalKey: snapshot.hasLocalKey,
      hasIssuedMarker: snapshot.hasIssuedMarker,
      localKeyTail,
      nowMs: t0,
    })
  }

  const plan = planAlign({
    trigger,
    signedIn,
    hasLocalKey: snapshot.hasLocalKey,
    hasIssuedMarker: snapshot.hasIssuedMarker,
    phase: state.managedKey.phase,
  })

  if (plan.kind !== 'issue') {
    return {
      aligned: plan.kind === 'aligned' || plan.kind === 'adopt-local',
      plan,
      attempts: 0,
      keyTail: plan.kind === 'adopt-local' ? localKeyTail : state.managedKey.keyTail,
      reason: null,
    }
  }

  if (!isAlignWired(deps)) {
    return {
      aligned: false,
      plan,
      attempts: 0,
      keyTail: null,
      reason: 'align-unwired',
    }
  }

  // 第 1 次尝试
  const first = await callIssueOnce(deps)
  if (first.ok) {
    dispatch({
      type: 'issue-succeeded',
      keyTail: first.keyTail,
      source: first.source === 'existing' ? 'existing' : 'issued',
      nowMs: now(),
    })
    return {
      aligned: true,
      plan,
      attempts: 1,
      keyTail: first.keyTail,
      reason: null,
    }
  }

  // 第 1 次失败：按 W13-03 契约先落 `retrying`，自动重试一次
  dispatch({
    type: 'issue-failed',
    reason: first.reason,
    nowMs: now(),
  })

  if (!plan.retryOnce) {
    return {
      aligned: false,
      plan,
      attempts: 1,
      keyTail: null,
      reason: first.reason,
    }
  }

  // 第 2 次尝试（自动重试一次）
  const second = await callIssueOnce(deps)
  if (second.ok) {
    dispatch({
      type: 'issue-succeeded',
      keyTail: second.keyTail,
      source: second.source === 'existing' ? 'existing' : 'issued',
      nowMs: now(),
    })
    return {
      aligned: true,
      plan,
      attempts: 2,
      keyTail: second.keyTail,
      reason: null,
    }
  }

  // 二次仍失败：落 `retryable-failed`，交给用户手动点重试
  dispatch({
    type: 'issue-failed',
    reason: second.reason,
    nowMs: now(),
  })
  return {
    aligned: false,
    plan,
    attempts: 2,
    keyTail: null,
    reason: second.reason,
  }
}

/** 带 3000ms 硬超时保护的探测调用：超时或抛错一律静默返回 `null` */
const invokeProbeWithTimeout = async (
  probeProtocol: NonNullable<ModelsRuntimeDeps['probeProtocol']>,
  baseUrl: string,
  timeoutMs: number,
  apiKey: string,
): Promise<ModelProtocol | null> => {
  let timer: ReturnType<typeof setTimeout> | null = null
  try {
    const timeoutPromise = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), timeoutMs)
    })
    // Key 只在真的填了才进输入对象：没有 Key 时那一次请求**不该发**（#68），
    // 端口契约保持 `{ baseUrl, timeoutMs }` 不变（既有用例零改动）。
    const result = await Promise.race([
      probeProtocol({ baseUrl, timeoutMs, ...(apiKey.trim() === '' ? {} : { apiKey: apiKey.trim() }) }),
      timeoutPromise,
    ])
    return result === 'anthropic' || result === 'openai-compatible' ? result : null
  } catch {
    return null
  } finally {
    if (timer !== null) {
      clearTimeout(timer)
    }
  }
}

/**
 * 驱动一次第三方子页的后台协议探测（≤3000ms、同一地址只探一次）。
 *
 * 流程：
 *   1. 若 `deps.probeProtocol` 未提供或 `probeDecisionOf(state).kind !== 'probe'`，零网络直接返回；
 *   2. dispatch `probe-started`；
 *   3. 调 `deps.probeProtocol({ baseUrl, timeoutMs: 3000 })`；
 *   4. 成功返回协议 → dispatch `{ type: 'probe-finished', protocol }` 并写入 `saveProtocolCache(host, protocol)`；
 *   5. 返回 `null` / 超时 / 抛异常 → dispatch `{ type: 'probe-finished', protocol: null }`（静默、不改配置、不写缓存）。
 */
export const runModelsProbe = async (
  state: ModelsState,
  dispatch: ModelsDispatch,
  deps: ModelsRuntimeDeps = {},
): Promise<RunModelsProbeOutcome> => {
  const decision = probeDecisionOf(state)
  const baseUrl = draftOf(state.accordion, 'thirdparty').baseUrl.trim()
  const host = hostOfBaseUrl(baseUrl)

  const probeFn = deps.probeProtocol
  if (!isProbeWired(deps) || typeof probeFn !== 'function' || decision.kind !== 'probe') {
    return { probed: false, protocol: null, host }
  }

  dispatch({ type: 'probe-started' })
  const timeoutMs = decision.timeoutMs ?? PROBE_TIMEOUT_MS
  const apiKey = draftOf(state.accordion, 'thirdparty').apiKey
  const protocol = await invokeProbeWithTimeout(probeFn, baseUrl, timeoutMs, apiKey)

  if (protocol === null) {
    dispatch({ type: 'probe-finished', protocol: null })
    return { probed: true, protocol: null, host }
  }

  dispatch({ type: 'probe-finished', protocol })
  if (host !== '') {
    try {
      await deps.saveProtocolCache?.(host, protocol)
    } catch {
      // 缓存写入异常不回滚已探测出的协议结论
    }
  }
  return { probed: true, protocol, host }
}

// ───────────────────────────── 连通性测试（#68）与模型候选（#69）─────────────────────────────

/** 测试通道是否接线：既要有传输，也要能读到渠道事实（否则路径与鉴权头无从得来） */
export const isConnectivityWired = (deps: ModelsRuntimeDeps | null | undefined): boolean =>
  typeof deps?.probeConnectivity === 'function' && typeof deps?.readSourceFacts === 'function'

export type RunModelsTestOutcome = {
  /** 是否真的发出了请求（本地拦下 / 未接线 = false） */
  readonly tested: boolean
  /** 本地拦下的原因；没拦下就 null */
  readonly blocked: 'base-url-required' | 'api-key-required' | 'unwired' | 'no-row' | null
  readonly result: ConnectivityResult | null
}

/** 一次测试要用的目标：地址 / Key 以**草稿**为准（还没点「确认」也能测，与 Legacy 一致） */
type ConnectivityTarget = {
  readonly row: SourceRowId
  readonly baseUrl: string
  readonly apiKey: string
  readonly auth: string
  readonly modelsPath: string
}

const resolveTarget = async (
  state: ModelsState,
  deps: ModelsRuntimeDeps,
): Promise<
  | { readonly ok: true; readonly target: ConnectivityTarget }
  | { readonly ok: false; readonly reason: 'no-row' | 'base-url-required' | 'api-key-required' }
> => {
  const row = state.accordion.openRow
  if (row === null) {
    return { ok: false, reason: 'no-row' }
  }
  const draft = draftOf(state.accordion, row)
  const detectedProtocol = row === 'thirdparty' ? state.detect.protocol : undefined
  const facts = await readFactsOf(deps, row, detectedProtocol)
  const baseUrlFallback = row === 'thirdparty' ? '' : (facts?.defaults.baseUrl ?? '')
  const baseUrl = normalizeProbeBaseUrl(draft.baseUrl.trim() || baseUrlFallback)
  if (baseUrl === null) {
    return { ok: false, reason: 'base-url-required' }
  }
  const apiKey = draft.apiKey.trim()
  if (apiKey === '') {
    return { ok: false, reason: 'api-key-required' }
  }
  const expectedSourceId = row === 'thirdparty' ? sourceIdOfRow(row, state.detect.protocol) : row
  const resolvedAuth =
    row === 'thirdparty'
      ? facts?.sourceId === expectedSourceId
        ? facts.auth
        : state.detect.protocol === 'anthropic'
          ? 'x-api-key'
          : (facts?.auth ?? 'bearer')
      : (facts?.auth ?? 'bearer')
  return {
    ok: true,
    target: {
      row,
      baseUrl,
      apiKey,
      auth: resolvedAuth,
      modelsPath: modelsPathOfRow(row, baseUrl),
    },
  }
}

const probeConnectivityWithProtocolCalibration = async (
  target: ConnectivityTarget,
  probeConnectivity: NonNullable<ModelsRuntimeDeps['probeConnectivity']>,
  dispatch: ModelsDispatch,
  deps: ModelsRuntimeDeps,
): Promise<ConnectivityResult> => {
  const first = toConnectivityResult(
    await probeConnectivity({
      baseUrl: target.baseUrl,
      apiKey: target.apiKey,
      auth: target.auth,
      modelsPath: target.modelsPath,
      timeoutMs: CONNECTIVITY_TIMEOUT_MS,
    }),
  )
  if (target.row !== 'thirdparty') {
    return first
  }
  const host = hostOfBaseUrl(target.baseUrl)
  const commitCalibration = async (protocol: ModelProtocol): Promise<void> => {
    dispatch({ type: 'probe-finished', protocol })
    if (host !== '') {
      try {
        await deps.saveProtocolCache?.(host, protocol)
      } catch {
        // 缓存写入失败不影响连通性结论
      }
    }
  }
  if (first.ok) {
    if (target.auth === 'x-api-key' || isAllClaudeModels(first.models)) {
      await commitCalibration('anthropic')
    }
    return first
  }
  // 自定义域名第三方中转在未填 claude 前缀模型时默认走 Bearer，若上游是只认 x-api-key 的 Anthropic 中转会回 401/403，
  // 此处自动翻转鉴权头复测一次并在成功时校准协议与持久化缓存。
  if (first.status === 401 || first.status === 403) {
    const altAuth = target.auth === 'x-api-key' ? 'bearer' : 'x-api-key'
    const second = toConnectivityResult(
      await probeConnectivity({
        baseUrl: target.baseUrl,
        apiKey: target.apiKey,
        auth: altAuth,
        modelsPath: target.modelsPath,
        timeoutMs: CONNECTIVITY_TIMEOUT_MS,
      }),
    )
    if (second.ok) {
      await commitCalibration(altAuth === 'x-api-key' ? 'anthropic' : 'openai-compatible')
      return second
    }
  }
  return first
}

export const runModelsConnectivityTest = async (
  state: ModelsState,
  dispatch: ModelsDispatch,
  deps: ModelsRuntimeDeps = {},
): Promise<RunModelsTestOutcome> => {
  if (typeof deps.probeConnectivity !== 'function') {
    return { tested: false, blocked: 'unwired', result: null }
  }
  const target = await resolveTarget(state, deps)
  if (!target.ok) {
    if (target.reason === 'no-row') {
      return { tested: false, blocked: 'no-row', result: null }
    }
    dispatch({ type: 'test-blocked', reason: target.reason })
    return { tested: false, blocked: target.reason, result: null }
  }
  dispatch({ type: 'test-started' })
  let result: ConnectivityResult
  try {
    result = await probeConnectivityWithProtocolCalibration(
      target.target,
      deps.probeConnectivity,
      dispatch,
      deps,
    )
  } catch (error: unknown) {
    result = {
      ok: false,
      status: null,
      models: [],
      reason: 'network',
      message: error instanceof Error ? error.message : String(error),
    }
  }
  dispatch({ type: 'test-finished', result })
  return { tested: true, blocked: null, result }
}

export const runModelsCandidatesRefresh = async (
  state: ModelsState,
  dispatch: ModelsDispatch,
  deps: ModelsRuntimeDeps = {},
): Promise<RunModelsTestOutcome> => {
  let result = unwiredProbeResult()
  if (typeof deps.probeConnectivity === 'function') {
    const target = await resolveTarget(state, deps)
    if (target.ok) {
      dispatch({ type: 'candidates-started' })
      try {
        result = await probeConnectivityWithProtocolCalibration(
          target.target,
          deps.probeConnectivity,
          dispatch,
          deps,
        )
      } catch (error: unknown) {
        result = {
          ok: false,
          status: null,
          models: [],
          reason: 'network',
          message: error instanceof Error ? error.message : String(error),
        }
      }
      dispatch({ type: 'candidates-finished', result })
      return { tested: true, blocked: null, result }
    }
    if (target.reason === 'no-row') {
      return { tested: false, blocked: 'no-row', result: null }
    }
  }
  // 拦下 / 未接线：候选落 error 三态（不伪造列表，也不弹错）
  dispatch({ type: 'candidates-started' })
  dispatch({ type: 'candidates-finished', result })
  return { tested: false, blocked: typeof deps.probeConnectivity === 'function' ? null : 'unwired', result: null }
}

/**
 * 读内置 / 官方行的只读模型名（#69，Legacy `showsBuiltInModel` 那一支的等价物）。
 *
 * 值取目录事实的 `defaults.model`（`deepseek-official` → `deepseek-flash`、
 * `builtin` → `deepseek-v4.1-flash`）；读不到就不显示，绝不编一个模型名出来。
 */
export const runModelsSourceModels = async (
  dispatch: ModelsDispatch,
  deps: ModelsRuntimeDeps = {},
): Promise<Readonly<Partial<Record<SourceRowId, string>>>> => {
  const found: Partial<Record<SourceRowId, string>> = {}
  for (const row of ['builtin', 'deepseek-official'] as const) {
    const facts = await readFactsOf(deps, row)
    const model = facts?.defaults.model ?? ''
    if (model.trim() !== '') {
      found[row] = model.trim()
      dispatch({ type: 'source-model', row, model: model.trim() })
    }
  }
  return found
}

// ─────────────────── #161 内置服务：行即动作（领取） ───────────────────

/**
 * 「登录成功后自动继续领取」的待办标记（基准 `92b87a24:src/components/settings/sourceAccordionRuntime.ts:80-106`）。
 *
 * 放在模块作用域而不是组件 state：未登录点内置行会把用户送去「账户与消费 → 账号」页登录，
 * 模型来源这一屏可能被卸载再挂载；一个布尔待办放在这里最稳，单测也能直接断言。
 */
let pendingBuiltinClaim = false

export const markPendingBuiltinClaim = (): void => {
  pendingBuiltinClaim = true
}

export const hasPendingBuiltinClaim = (): boolean => pendingBuiltinClaim

/** 取出并清空（只消费一次：领取真正开始之后就没人再欠这一次了） */
export const takePendingBuiltinClaim = (): boolean => {
  const value = pendingBuiltinClaim
  pendingBuiltinClaim = false
  return value
}

/** 测试 / 退出登录时清掉，避免上一次的待办漏到下一次 */
export const resetPendingBuiltinClaim = (): void => {
  pendingBuiltinClaim = false
}

/** 点内置行会发生什么（基准 `sourceAccordion.ts` 的 `planBuiltinClick`） */
export type BuiltinClickPlan =
  | { readonly action: 'need-login'; readonly resume: true }
  | { readonly action: 'select' }
  | { readonly action: 'claim' }

export const planBuiltinClick = (input: { readonly signedIn: boolean; readonly hasKey: boolean }): BuiltinClickPlan =>
  !input.signedIn ? { action: 'need-login', resume: true } : input.hasKey ? { action: 'select' } : { action: 'claim' }

export type BuiltinClaimOutcome =
  | { readonly kind: 'need-login' }
  | { readonly kind: 'claimed' }
  | { readonly kind: 'failed'; readonly reason: string }

/** 拿到 Key 之后才选中：落库「当前来源 = 内置服务」+ 打 ✓（失败时如实返回原因，不选中） */
const selectBuiltinRow = async (dispatch: ModelsDispatch, deps: ModelsRuntimeDeps): Promise<string | null> => {
  if (typeof deps.saveSource === 'function') {
    const saved = await deps.saveSource({ sourceId: 'builtin' })
    if (!saved.ok) {
      return saved.reason
    }
  }
  dispatch({ type: 'select-row', row: 'builtin' })
  return null
}

/**
 * #161 内置服务**行内领取**（基准 `AccountConsumePage.tsx:344-386` 的 `runBuiltinClaim`）。
 *
 * 顺序不许调换：
 *  1. 未登录 → `need-login`，**一个请求都不发**，同时记下「登录后自动继续领取」；
 *  2. 领取中 → `claim-started`（界面整行禁用，防重复领取）；
 *  3. 成功 → 先落 Key，再 `select-row`，✓ 只会落在拿到 Key 之后；
 *  4. 失败 → `claim-failed`，不选中，行内给原因 + 重试。
 */
export const runBuiltinClaim = async (
  dispatch: ModelsDispatch,
  deps: ModelsRuntimeDeps,
  input: { readonly signedIn: boolean },
): Promise<BuiltinClaimOutcome> => {
  if (!input.signedIn) {
    markPendingBuiltinClaim()
    dispatch({ type: 'claim-need-login' })
    return { kind: 'need-login' }
  }
  dispatch({ type: 'claim-started' })
  const now = deps.nowMs ?? (() => Date.now())
  const issued = await callIssueOnce(deps)
  if (!issued.ok) {
    dispatch({ type: 'claim-failed', reason: issued.reason })
    return { kind: 'failed', reason: issued.reason }
  }
  dispatch({
    type: 'issue-succeeded',
    keyTail: issued.keyTail,
    source: issued.source === 'existing' ? 'existing' : 'issued',
    nowMs: now(),
  })
  const selectFailure = await selectBuiltinRow(dispatch, deps)
  if (selectFailure !== null) {
    dispatch({ type: 'claim-failed', reason: selectFailure })
    return { kind: 'failed', reason: selectFailure }
  }
  resetPendingBuiltinClaim()
  dispatch({ type: 'claim-ok' })
  return { kind: 'claimed' }
}

/** 已经握着服务端那把 Key：点内置行直接设成当前来源（不再领取、不发领取请求） */
export const runBuiltinSelect = async (
  dispatch: ModelsDispatch,
  deps: ModelsRuntimeDeps,
): Promise<BuiltinClaimOutcome> => {
  const selectFailure = await selectBuiltinRow(dispatch, deps)
  if (selectFailure !== null) {
    dispatch({ type: 'claim-failed', reason: selectFailure })
    return { kind: 'failed', reason: selectFailure }
  }
  dispatch({ type: 'claim-ok' })
  return { kind: 'claimed' }
}

/**
 * #200：**自动选中内置服务**（登录之后不需要点任何按钮的那一步）。
 *
 * 与 `runBuiltinClaim` 的分工：领 Key 由对齐（`runModelsAlign`）负责，这里只做「选」——
 * 一个请求都不发（只 `saveSource({sourceId:'builtin'})` + `select-row`）。这样冷启动的
 * 请求总数不变：`GET /api/v1/keys` 一次，没有第二次。
 *
 * 判定全在纯函数 `planBuiltinAutoSelect` 里（六道门逐条有注释），本函数只负责
 * 「把判定结果变成副作用」。判定为 `select` 但保存失败时如实返回原因、不选中。
 */
export type BuiltinAutoSelectOutcome =
  | { readonly kind: 'selected' }
  | { readonly kind: 'skipped'; readonly reason: Exclude<BuiltinAutoSelectDecision, { kind: 'select' }>['reason'] }
  | { readonly kind: 'failed'; readonly reason: string }

export const runModelsAutoSelectBuiltin = async (
  state: ModelsState,
  dispatch: ModelsDispatch,
  deps: ModelsRuntimeDeps,
  input: { readonly signedIn: boolean; readonly hydrated: boolean },
): Promise<BuiltinAutoSelectOutcome> => {
  const decision = planBuiltinAutoSelect({
    signedIn: input.signedIn,
    hydrated: input.hydrated,
    alignWired: isAlignWired(deps),
    activeRow: state.accordion.activeRow,
    claimPhase: state.claim.phase,
    keyAligned: state.managedKey.phase === 'aligned',
  })
  if (decision.kind === 'skip') {
    return { kind: 'skipped', reason: decision.reason }
  }
  const outcome = await runBuiltinSelect(dispatch, deps)
  return outcome.kind === 'claimed'
    ? { kind: 'selected' }
    : { kind: 'failed', reason: outcome.kind === 'failed' ? outcome.reason : 'unknown' }
}

// ───────────────────────────── 确认落库 ─────────────────────────────

export type ConfirmOutcome =
  | { readonly status: 'saved'; readonly sourceId: string }
  | { readonly status: 'unwired' }
  | { readonly status: 'nothing-to-save' }
  | { readonly status: 'failed'; readonly reason: 'credential-missing' | 'invalid' | 'failed' }

/** 草稿行 → 领域来源 id。第三方且已识别为 Anthropic 协议时用 `anthropic` 来源（协议/鉴权头才对得上）。 */
const sourceIdOfRow = (row: SourceRowId, protocol: ModelProtocol): string =>
  row === 'thirdparty' ? (protocol === 'anthropic' ? 'anthropic' : 'thirdparty') : row

/** 已保存选择 → 草稿行（反向映射，预填用） */
export const rowOfSavedSource = (sourceId: string): SourceRowId | null => {
  if (sourceId === 'builtin' || sourceId === 'ours') {
    return 'builtin'
  }
  if (sourceId === 'thirdparty' || sourceId === 'openai' || sourceId === 'anthropic') {
    return 'thirdparty'
  }
  if (sourceId === 'deepseek-official' || sourceId === 'deepseek') {
    return 'deepseek-official'
  }
  return null
}

/**
 * 「确认」：把当前打开的那一行（地址 / 模型 / Key）写进 `features.models`。
 *
 *   · 内置服务：只写「当前选择 = builtin」，没有任何用户字段（Key 走托管下发，不在此处）；
 *   · 第三方：地址 + 模型必填，Key 必须是新填的或该来源槽里已有；
 *   · 官方：只有 Key 是用户字段（地址与模型由内置值钉死，领域层拒绝自填），草稿里的地址/模型不会写入。
 *
 * 成功后清掉草稿里的明文 Key（reducer 的 `edit-draft` 把 apiKey 置空），界面不再持有它。
 */
export const runModelsConfirm = async (
  state: ModelsState,
  dispatch: ModelsDispatch,
  deps: ModelsRuntimeDeps = {},
): Promise<ConfirmOutcome> => {
  const row = state.accordion.openRow
  if (row === null) {
    return { status: 'nothing-to-save' }
  }
  if (typeof deps.saveSource !== 'function') {
    return { status: 'unwired' }
  }
  const draft = draftOf(state.accordion, row)
  const sourceId = sourceIdOfRow(row, state.detect.protocol)
  let input: SaveSourceInput
  const trimmedBaseUrl = draft.baseUrl.trim()
  const trimmedModel = draft.model.trim()
  const trimmedApiKey = draft.apiKey.trim()
  if (row === 'builtin') {
    input = { sourceId }
  } else if (row === 'thirdparty') {
    if (trimmedBaseUrl === '' || trimmedModel === '') {
      return { status: 'failed', reason: 'invalid' }
    }
    input = { sourceId, baseUrl: trimmedBaseUrl, model: trimmedModel, apiKey: trimmedApiKey }
  } else {
    input = { sourceId, apiKey: trimmedApiKey }
  }
  const result = await deps.saveSource(input)
  if (!result.ok) {
    return { status: 'failed', reason: result.reason }
  }
  const postSavePatch: { apiKey?: string; baseUrl?: string; model?: string } = {}
  if (draft.apiKey !== '') {
    postSavePatch.apiKey = ''
  }
  if (row === 'thirdparty') {
    if (draft.baseUrl !== trimmedBaseUrl) postSavePatch.baseUrl = trimmedBaseUrl
    if (draft.model !== trimmedModel) postSavePatch.model = trimmedModel
  }
  if (Object.keys(postSavePatch).length > 0) {
    dispatch({ type: 'edit-draft', row, patch: postSavePatch })
  }
  /**
   * #145：保存成功 = 用户确认采用这个来源 → 标记落到这一行。
   * **与连通性测试结果无关**（基准：测试失败照样落「✓ 当前使用」，错误提示同时还在）。
   * 这是 `activeRow` 的唯一入口：展开任何行都走不到这里。
   */
  dispatch({ type: 'select-row', row })
  return { status: 'saved', sourceId }
}

/** 打开页面时把已保存的选择预填进草稿（只含地址 / 模型；Key 永不回显） */
export const runModelsHydrate = async (
  dispatch: ModelsDispatch,
  deps: ModelsRuntimeDeps = {},
): Promise<void> => {
  let cachedProtocols: Readonly<Record<string, ModelProtocol>> = {}
  if (typeof deps.readProtocolCache === 'function') {
    try {
      cachedProtocols = (await deps.readProtocolCache()) ?? {}
    } catch {
      cachedProtocols = {}
    }
  }
  const hasCachedProtocols = Object.keys(cachedProtocols).length > 0

  if (typeof deps.readSelection !== 'function') {
    if (hasCachedProtocols) {
      dispatch({ type: 'hydrate-protocol-context', cache: cachedProtocols })
    }
    dispatch({ type: 'hydrated' })
    return
  }
  let saved: SavedSelectionLike | null
  try {
    saved = await deps.readSelection()
  } catch {
    if (hasCachedProtocols) {
      dispatch({ type: 'hydrate-protocol-context', cache: cachedProtocols })
    }
    dispatch({ type: 'hydrated' })
    return
  }
  const existingProtocol: ModelProtocol | null =
    saved?.sourceId === 'anthropic'
      ? 'anthropic'
      : saved?.sourceId === 'thirdparty' || saved?.sourceId === 'openai'
        ? 'openai-compatible'
        : null

  if (saved !== null) {
    const row = rowOfSavedSource(saved.sourceId)
    if (row !== null) {
      if (row === 'thirdparty') {
        dispatch({ type: 'edit-draft', row, patch: { baseUrl: saved.baseUrl, model: saved.model } })
      }
      if (hasCachedProtocols || existingProtocol === 'anthropic') {
        dispatch({
          type: 'hydrate-protocol-context',
          ...(hasCachedProtocols ? { cache: cachedProtocols } : {}),
          ...(existingProtocol !== null ? { existing: existingProtocol } : {}),
        })
      }
      dispatch({ type: 'select-row', row })
    } else if (hasCachedProtocols) {
      dispatch({ type: 'hydrate-protocol-context', cache: cachedProtocols })
    }
  } else if (hasCachedProtocols) {
    dispatch({ type: 'hydrate-protocol-context', cache: cachedProtocols })
  }
  dispatch({ type: 'hydrated' })
}
