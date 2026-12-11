/**
 * 第三方服务的协议自动适配（W13-03）：把「让用户二选一（OpenAI 兼容 / Anthropic）」取消掉。
 *
 * 判据是**有序五档**，顺序不可换（换了就会出现「上次缓存压过主机事实」这类回归）：
 *
 *   1. 服务地址的**主机**含 `anthropic` → anthropic
 *   2. 模型名以 `claude` 开头（忽略大小写 / 前后空格）→ anthropic
 *   3. 上次判定缓存（`cached`）→ 用它
 *   4. 既有配置（`existing`，从已保存的设置读出来的）→ 用它
 *   5. 兜底 openai-compatible
 *
 * 为什么第 1 档只看主机、不看整条 URL：`https://relay.example.com/anthropic/v1` 这种
 * 反向代理路径里带 anthropic 的地址，实际打的仍是 OpenAI 兼容口 —— 拿路径当证据会判错。
 *
 * 三个边界也在本文件里：
 *   - `probePolicy`：**发送链路零网络零等待**（`surface: 'send-path'` 永远 skip），
 *     只有进入第三方子页才允许在后台探一次（≤3 秒、同一地址只探一次）；
 *   - `commitProbeResult`：探测**失败不改配置、不落缓存**；
 *   - `applyProtocolChange`：协议变了要把已填的「服务地址 / 模型」搬到对应槽位，不凭空消失。
 *
 * 纯文件：不发请求、不读时钟、不读存储。
 */

import { ANTHROPIC_PROVIDER_KIND } from '../../../services/api/providers.js'

/** 渠道标识来自 services/api/providers.ts 的 PROVIDER_KINDS（单一来源） */
export type ModelProtocol = 'openai-compatible' | typeof ANTHROPIC_PROVIDER_KIND

export const DEFAULT_PROTOCOL: ModelProtocol = 'openai-compatible'

/** 第 1 档：主机名里的标记 */
export const ANTHROPIC_HOST_MARKER: string = ANTHROPIC_PROVIDER_KIND

/** 第 2 档：模型名前缀 */
export const CLAUDE_MODEL_PREFIX = 'claude'

/** 后台探测的一次性预算（上游口径 ≤3 秒）；发送链路**不用**它，因为发送链路根本不探 */
export const PROBE_TIMEOUT_MS = 3000

/** 判据档位名（诊断 / 用例断言用；顺序即优先级） */
export type ProtocolTier = 'host-marker' | 'model-prefix' | 'cached' | 'existing' | 'fallback'

export type ProtocolDetectInput = {
  /** 服务地址（完整 URL 或裸主机都接受；只看主机部分） */
  readonly baseUrl?: string | null
  readonly model?: string | null
  /** 上次判定缓存（本地存过的结论） */
  readonly cached?: ModelProtocol | null
  /** 既有配置（用户上次保存的协议） */
  readonly existing?: ModelProtocol | null
}

/** 从地址里取主机：去 scheme、去 userinfo、去端口、去路径、转小写。空 → '' */
export const hostOfBaseUrl = (baseUrl: string | null | undefined): string => {
  if (typeof baseUrl !== 'string') {
    return ''
  }
  let rest = baseUrl.trim().toLowerCase()
  if (rest === '') {
    return ''
  }
  const schemeAt = rest.indexOf('://')
  if (schemeAt >= 0) {
    rest = rest.slice(schemeAt + 3)
  }
  const at = rest.lastIndexOf('@')
  if (at >= 0) {
    rest = rest.slice(at + 1)
  }
  const stop = rest.search(/[/?#]/)
  if (stop >= 0) {
    rest = rest.slice(0, stop)
  }
  const colon = rest.indexOf(':')
  if (colon >= 0) {
    rest = rest.slice(0, colon)
  }
  return rest
}

/** 归一化地址：去空格、去末尾斜杠、小写主机。`probePolicy` 的「同一地址只探一次」按它比较 */
export const normalizeBaseUrl = (baseUrl: string | null | undefined): string => {
  if (typeof baseUrl !== 'string') {
    return ''
  }
  const trimmed = baseUrl.trim().replace(/\/+$/, '')
  if (trimmed === '') {
    return ''
  }
  const schemeAt = trimmed.indexOf('://')
  if (schemeAt < 0) {
    return trimmed.toLowerCase()
  }
  const head = trimmed.slice(0, schemeAt + 3).toLowerCase()
  return `${head}${trimmed.slice(schemeAt + 3)}`
}

const isProtocol = (value: unknown): value is ModelProtocol =>
  value === 'openai-compatible' || value === ANTHROPIC_PROVIDER_KIND

export type ProtocolDetectResult = {
  readonly protocol: ModelProtocol
  readonly tier: ProtocolTier
  /** 人话依据（不含任何 Key / 令牌） */
  readonly reason: string
}

/** 五档判定，带依据。`detectProtocol` 是它的投影 */
export const detectProtocolWithReason = (input: ProtocolDetectInput): ProtocolDetectResult => {
  const host = hostOfBaseUrl(input.baseUrl)
  if (host.includes(ANTHROPIC_HOST_MARKER)) {
    return { protocol: ANTHROPIC_PROVIDER_KIND, tier: 'host-marker', reason: `服务地址主机含 ${ANTHROPIC_HOST_MARKER}` }
  }

  const model = typeof input.model === 'string' ? input.model.trim().toLowerCase() : ''
  if (model.startsWith(CLAUDE_MODEL_PREFIX)) {
    return { protocol: ANTHROPIC_PROVIDER_KIND, tier: 'model-prefix', reason: `模型名以 ${CLAUDE_MODEL_PREFIX} 开头` }
  }

  if (isProtocol(input.cached)) {
    return { protocol: input.cached, tier: 'cached', reason: '沿用上次判定缓存' }
  }

  if (isProtocol(input.existing)) {
    return { protocol: input.existing, tier: 'existing', reason: '沿用既有配置' }
  }

  return { protocol: DEFAULT_PROTOCOL, tier: 'fallback', reason: '无证据，兜底 OpenAI 兼容' }
}

/** 只要结论（发送链路用这个：同步、零网络、零等待） */
export const detectProtocol = (input: ProtocolDetectInput): ModelProtocol =>
  detectProtocolWithReason(input).protocol

/** 探测发生的场景。发送链路**只有**这一个值会被 skip 掉，其余场景也不许乱探 */
export type ProbeSurface = 'send-path' | 'settings-thirdparty-subpage' | 'other'

export type ProbePolicyInput = {
  readonly surface: ProbeSurface
  readonly baseUrl?: string | null
  /** 已经探过的地址（归一化前后均可，内部按 `normalizeBaseUrl` 比对） */
  readonly probedBaseUrls?: readonly string[]
}

export type ProbeDecision =
  | {
      readonly kind: 'probe'
      readonly reason: 'settings-subpage-first-visit'
      /** 后台探测预算：一次最多这么久，超时就当没结论 */
      readonly timeoutMs: number
    }
  | {
      readonly kind: 'skip'
      readonly reason: 'send-path-never-probes' | 'not-settings-subpage' | 'no-base-url' | 'already-probed'
    }

/**
 * 「何时该后台探一次」的纯判定。
 *
 * 发送链路永远 skip —— 这是硬约束：发消息时多一次网络往返就是多一次可感知的等待，
 * 而且探不通还不该拦住发送。所以探测只发生在「用户正在这个子页上」的时刻。
 */
export const probePolicy = (input: ProbePolicyInput): ProbeDecision => {
  if (input.surface === 'send-path') {
    return { kind: 'skip', reason: 'send-path-never-probes' }
  }
  if (input.surface !== 'settings-thirdparty-subpage') {
    return { kind: 'skip', reason: 'not-settings-subpage' }
  }
  const normalized = normalizeBaseUrl(input.baseUrl)
  if (normalized === '') {
    return { kind: 'skip', reason: 'no-base-url' }
  }
  const probed = (input.probedBaseUrls ?? []).map((entry) => normalizeBaseUrl(entry))
  if (probed.includes(normalized)) {
    return { kind: 'skip', reason: 'already-probed' }
  }
  return { kind: 'probe', reason: 'settings-subpage-first-visit', timeoutMs: PROBE_TIMEOUT_MS }
}

export type ProbeCommitInput = {
  /** 探测前生效的协议（失败时它必须原样保留） */
  readonly current: ModelProtocol
  /** 探测结论；null = 探测失败 / 超时 / 没结论 */
  readonly probed: ModelProtocol | null
}

export type ProbeCommitResult = {
  readonly protocol: ModelProtocol
  /** 可写入的缓存结论；null = **不落缓存**（失败不落，避免把一次网络抖动固化下来） */
  readonly cacheWrite: ModelProtocol | null
  /** 是否真的改了生效协议（改了才需要提示用户「已切换协议」） */
  readonly configChanged: boolean
  /** 是否保留了原配置（失败时恒 true） */
  readonly keepPrevious: boolean
}

export const commitProbeResult = (input: ProbeCommitInput): ProbeCommitResult => {
  if (!isProtocol(input.probed)) {
    return { protocol: input.current, cacheWrite: null, configChanged: false, keepPrevious: true }
  }
  return {
    protocol: input.probed,
    cacheWrite: input.probed,
    configChanged: input.probed !== input.current,
    keepPrevious: false,
  }
}

/** 一个协议槽位：用户在这套协议下填过的地址与模型 */
export type ProtocolSlot = {
  readonly baseUrl: string
  readonly model: string
}

export const EMPTY_SLOT: ProtocolSlot = { baseUrl: '', model: '' }

/** 第三方子页的草稿：两套槽位各存一份，切协议不覆盖对方 */
export type ProtocolDraft = {
  readonly active: ModelProtocol
  readonly slots: Readonly<Record<ModelProtocol, ProtocolSlot>>
}

export const initialProtocolDraft = (protocol: ModelProtocol = DEFAULT_PROTOCOL): ProtocolDraft => ({
  active: protocol,
  slots: { 'openai-compatible': EMPTY_SLOT, anthropic: EMPTY_SLOT },
})

export const slotOf = (draft: ProtocolDraft): ProtocolSlot => draft.slots[draft.active] ?? EMPTY_SLOT

export const editSlot = (draft: ProtocolDraft, patch: Partial<ProtocolSlot>): ProtocolDraft => {
  const current = slotOf(draft)
  const next: ProtocolSlot = {
    baseUrl: patch.baseUrl ?? current.baseUrl,
    model: patch.model ?? current.model,
  }
  return { ...draft, slots: { ...draft.slots, [draft.active]: next } }
}

/**
 * 切协议：把已填的「服务地址 / 模型」搬到目标槽位。
 *
 * 两条子规则，缺一条都会让用户觉得「我刚填的东西没了」：
 *   - 目标槽为空 → 把当前槽的值搬过去（搬家，不是复制后清空：源槽保留，来回切还能切回来）；
 *   - 目标槽已有值 → 不动它（用户在该协议下填过的更可信）。
 */
export const applyProtocolChange = (draft: ProtocolDraft, next: ModelProtocol): ProtocolDraft => {
  if (draft.active === next) {
    return draft
  }
  const source = slotOf(draft)
  const target = draft.slots[next] ?? EMPTY_SLOT
  const carried: ProtocolSlot = {
    baseUrl: target.baseUrl !== '' ? target.baseUrl : source.baseUrl,
    model: target.model !== '' ? target.model : source.model,
  }
  return { ...draft, active: next, slots: { ...draft.slots, [next]: carried } }
}
