/**
 * 模型来源屏的 ViewModel（W14-03 子项 A + B）：**一个 reducer + 一组选择器**，纯函数、纯数据。
 *
 * 领域真源不在本文件：三行手风琴（`sourceAccordion`）、托管 Key 对齐（`managedKey`）、
 * 协议五档判定与探测策略（`protocolDetect`）都在 `src/features/models` 里，且是纯领域。
 * 本文件只做三件事：
 *
 *   1. **把领域状态装进一份界面状态**：手风琴 + 托管 Key + 协议草稿 + 探测状态 + 一条轻提示；
 *   2. **把「什么时候做什么」翻译成事件**：启动对齐 / 从设置页再对齐并清旧提示 / 进第三方子页探一次；
 *   3. **投影成界面只读视图**：文案只给 i18n key（本文件不出现任何中文句子）。
 *
 * 四条行为口径（与任务书逐条对应）：
 *   · 三行固定顺序：`rows` 直接取 `rowsView()`，顺序由 `SOURCE_ROW_ORDER` 决定，界面不许自己排；
 *   · 内置服务子页**结构上**没有 Key 区：`alignment.showKeySection` 是字面量 `false`，
 *     `subPage.showKeySection` 对 `builtin` 也恒 `false` —— 两处都堵死，渲染层没有可渲染的入口；
 *   · 切源不丢数据：草稿按行存在手风琴状态下，本文件**只**在用户编辑时写草稿（协议搬家是唯一例外，
 *     它把槽位里的值**写回**同一份草稿，所以界面上不会凭空消失）；
 *   · 协议不再让用户二选一：`protocol.showSelector` 是字面量 `false`，判定结果只作为**结论**显示。
 *
 * 纯性：无时钟、无定时器、无随机数、不碰网络与存储（`nowMs` 一律由事件携带），
 * 因此可被 `node:test` 直接加载逐条断言（见 tests/unit/w14-03-models-vm.test.mjs）。
 */
import {
  PROBE_TIMEOUT_MS,
  SOURCE_ROW_ORDER,
  accordionReducer,
  applyProtocolChange,
  commitProbeResult,
  detectProtocolWithReason,
  draftOf,
  editSlot,
  hostOfBaseUrl,
  initialAccordionState,
  initialManagedKeyState,
  initialProtocolDraft,
  managedKeyReducer,
  managedKeyView,
  maskKeyTailForDisplay,
  planAlign,
  probePolicy,
  rowsView,
  slotOf,
  sourceMetaOf,
  subPageOf,
  type AccordionState,
  type AlignPlan,
  type AlignTrigger,
  type ManagedKeyState,
  type ManagedKeyView,
  type ModelProtocol,
  type ProbeDecision,
  type ProbeSurface,
  type ProtocolDetectResult,
  type ProtocolDraft,
  type ProtocolTier,
  type SourceDraft,
  type SourceRowId,
  type SubPageView,
} from '../../../../../src/features/models/index.js'

// ───────────────────────────── 状态 ─────────────────────────────

/** 后台探测的四个阶段。`failed` 在界面上**静默**（只留内部诊断），不弹错、不改配置 */
export type ProbeState = {
  readonly phase: 'idle' | 'probing' | 'done' | 'failed'
  /** 上次探测得到的结论；null = 没有结论（失败 / 还没探） */
  readonly protocol: ModelProtocol | null
  /** 失败原因（诊断用，不进界面文案） */
  readonly reason: string | null
}

/** 轻提示：界面按 kind 选一句文案，不自己拼句子 */
export type ModelsHint =
  | { readonly kind: 'aligning' }
  | { readonly kind: 'aligned'; readonly tailText: string | null }
  | { readonly kind: 'retry-needed'; readonly reason: string }
  | { readonly kind: 'signed-out' }
  | { readonly kind: 'probing'; readonly timeoutMs: number }
  | { readonly kind: 'protocol-detected'; readonly protocol: ModelProtocol }
  | { readonly kind: 'protocol-changed'; readonly protocol: ModelProtocol }

// ─────────────────── 连通性测试（#68）与模型候选（#69）───────────────────

/**
 * 探测结论的**六档失败 + 一档成功**，与 Legacy `describeProbe`（`ApiConfigFields.tsx` 的
 * `describeProbe`）逐档对应：`invalid` / `timeout` / `network` / `html` / `json` / `http` / 成功。
 * 这里只是判据的形状，文案在 i18n（`models.test*`，逐字取自 Legacy 的 `settingsTest*`）。
 */
export type ConnectivityFailure = 'invalid' | 'timeout' | 'network' | 'html' | 'json' | 'http'

/** 一次探测的结果。`models` 同时是 #69 的候选来源（Legacy 的 `probeKey(...).models` 就是它） */
export type ConnectivityResult = {
  readonly ok: boolean
  /** HTTP 状态码；没拿到响应时为 null（invalid / timeout / network） */
  readonly status: number | null
  /** 解析出的模型 id（成功但空列表 = 「连接成功但没返回模型列表」那一档） */
  readonly models: readonly string[]
  /** 失败档；成功时为 null */
  readonly reason: ConnectivityFailure | null
  /** 原始错误信息（http / json / network 三档才有） */
  readonly message: string | null
}

/**
 * 连通性测试的界面状态。`blocked` 是**本地拦下**（空地址 / 空 Key），
 * 与 Legacy 一样不发请求，也不当成一次探测结果。
 */
export type ConnectivityState =
  | { readonly phase: 'idle' }
  | { readonly phase: 'blocked'; readonly reason: 'base-url-required' | 'api-key-required' }
  | { readonly phase: 'testing' }
  | { readonly phase: 'done'; readonly result: ConnectivityResult }

/** 模型候选的三态（loading / empty / error）+ 就绪态，对应 Legacy `ModelField` 的 `status` */
export type ModelCandidatesState = {
  readonly phase: 'idle' | 'loading' | 'ready' | 'empty' | 'error'
  readonly options: readonly string[]
}

export type ModelsState = {
  /** 三行手风琴（领域真源：行顺序、草稿、子页可见性都由它决定） */
  readonly accordion: AccordionState
  /** 内置服务托管 Key 的对齐状态（只有一个尾号，没有明文） */
  readonly managedKey: ManagedKeyState
  /** 第三方协议的两套槽位（切协议时搬家） */
  readonly protocol: ProtocolDraft
  /** 本地同步判定结果（零网络零等待，界面显示的就是这一条） */
  readonly detect: ProtocolDetectResult
  readonly probe: ProbeState
  readonly signedIn: boolean
  readonly hint: ModelsHint | null
  /** 最近一次对齐的触发源（诊断 + 用例断言「启动一次、从设置页再一次」） */
  readonly alignTrigger: AlignTrigger | null
  /** 已经探过的地址（原样存，比对时由 `probePolicy` 归一化） */
  readonly probedBaseUrls: readonly string[]
  /** 连通性测试（#68）：显式点「测试」的结果，就地常驻，不用一闪而过的 toast */
  readonly connectivity: ConnectivityState
  /** 模型候选（#69）：来源是探测返回的 `models` 数组，三态 + 刷新 */
  readonly candidates: ModelCandidatesState
  /** 各行的内置模型名（内置 / 官方行的只读回显，取目录 `defaults.model`；用户改不了） */
  readonly sourceModels: Readonly<Partial<Record<SourceRowId, string>>>
  /** #161 内置服务「行即动作」的领取状态（基准 `sourceAccordion.ts` 的 `BuiltinClaimState`） */
  readonly claim: BuiltinClaimState
  /**
   * #200：有没有把「已保存的选择」读回来过了。
   *
   * 自动选中内置服务**必须**等这一步读完再判：`readSelection()` 是异步的，读回之前
   * `accordion.activeRow` 恒为 `null`，此时若抢先选中内置就会把用户存过的第三方选择覆盖掉。
   */
  readonly hydrated: boolean
  /** 按主机持久化的协议探测缓存（第三档 `cached` 判据来源） */
  readonly protocolCache: Readonly<Record<string, ModelProtocol>>
  /** 已保存配置的既有协议（第四档 `existing` 判据来源，如上次保存为 `anthropic`） */
  readonly existingProtocol: ModelProtocol | null
}

/**
 * #161：内置服务行内领取的状态机（与基准 `92b87a24:src/components/settings/sourceAccordion.ts`
 * 的 `BuiltinClaimState` 同四态）。`need-login` 时一个请求都不发；`claiming` 时整行禁用；
 * `failed` 不选中、行内给原因 + 重试。「选中」只在领取成功后由运行时派发 `select-row`。
 */
export type BuiltinClaimState =
  | { readonly phase: 'idle' }
  | { readonly phase: 'need-login' }
  | { readonly phase: 'claiming' }
  | { readonly phase: 'failed'; readonly reason: string }

export const IDLE_CLAIM: BuiltinClaimState = { phase: 'idle' }

export const IDLE_PROBE: ProbeState = { phase: 'idle', protocol: null, reason: null }

export const IDLE_CONNECTIVITY: ConnectivityState = { phase: 'idle' }

export const IDLE_CANDIDATES: ModelCandidatesState = { phase: 'idle', options: [] }

export const createModelsState = (overrides: Partial<ModelsState> = {}): ModelsState => ({
  accordion: initialAccordionState(),
  managedKey: initialManagedKeyState(),
  protocol: initialProtocolDraft(),
  detect: detectProtocolWithReason({ baseUrl: '', model: '' }),
  probe: IDLE_PROBE,
  signedIn: false,
  hint: null,
  alignTrigger: null,
  probedBaseUrls: [],
  connectivity: IDLE_CONNECTIVITY,
  candidates: IDLE_CANDIDATES,
  sourceModels: {},
  claim: IDLE_CLAIM,
  hydrated: false,
  protocolCache: {},
  existingProtocol: null,
  ...overrides,
})

/**
 * 深链参数 `?row=` → 首屏就展开的那一行（Issue #113）。
 *
 * 为什么留这个口子：从别处跳到 `/models` 时，如果只能落到三行列表，用户还得自己猜「哪一行能填 Key」。
 * 带上 `?row=deepseek-official` 后，首帧就是那个**真有 Key 输入框**的子页（`models.fieldApiKey`）。
 *
 * 口径：只认三行里存在的 id，别的一律当没传（不抛、不猜、不回落到随便一行）。
 */
export const modelsRowParamOf = (raw: string | string[] | undefined): SourceRowId | null => {
  const value = Array.isArray(raw) ? raw[0] : raw
  if (value === undefined) {
    return null
  }
  return SOURCE_ROW_ORDER.find((row) => row === value) ?? null
}

/** 首屏状态：给了行 id 就展开那一行（其余与 `createModelsState()` 完全一致） */
export const createModelsStateAtRow = (row: SourceRowId | null): ModelsState =>
  createModelsState(
    row === null
      ? {}
      : { accordion: accordionReducer(initialAccordionState(), { type: 'open-row', row }) },
  )

// ───────────────────────────── 事件 ─────────────────────────────

export type ModelsEvent =
  /** #145：确认使用成功 / 重新打开读回已保存的选择 → 只改生效来源，不动展开状态 */
  | { readonly type: 'select-row'; readonly row: SourceRowId }
  /** 屏启动：按 `planAlign('startup')` 决定对齐还是跳过（未登录 → signed-out 提示） */
  | {
      readonly type: 'startup'
      readonly signedIn: boolean
      readonly hasLocalKey: boolean
      readonly hasIssuedMarker: boolean
      readonly localKeyTail?: string | null
      readonly nowMs: number
    }
  /** 从设置页进入：**再对齐一次**（`settings-open-after-block`）并清掉旧提示 */
  | {
      readonly type: 'open-from-settings'
      readonly signedIn: boolean
      readonly hasLocalKey: boolean
      readonly hasIssuedMarker: boolean
      readonly localKeyTail?: string | null
      readonly nowMs: number
    }
  /** #200：「已保存的选择」读完了（无论有没有读回东西）。自动选中内置服务以它为门 */
  | { readonly type: 'hydrated' }
  /** 从持久化存储恢复主机级协议探测缓存与既有保存协议（补齐五档判据第 3、4 档） */
  | {
      readonly type: 'hydrate-protocol-context'
      readonly cache?: Readonly<Record<string, ModelProtocol>>
      readonly existing?: ModelProtocol | null
    }
  /** 点某一行 → 进该行子页（手风琴只有一层） */
  | { readonly type: 'open-row'; readonly row: SourceRowId }
  | { readonly type: 'back' }
  | { readonly type: 'edit-draft'; readonly row: SourceRowId; readonly patch: Partial<SourceDraft> }
  | { readonly type: 'reset-draft'; readonly row: SourceRowId }
  | {
      readonly type: 'retry-align'
      readonly hasLocalKey: boolean
      readonly hasIssuedMarker: boolean
      readonly localKeyTail?: string | null
      readonly nowMs: number
    }
  | { readonly type: 'issue-succeeded'; readonly keyTail: string | null; readonly source: 'issued' | 'existing'; readonly nowMs: number }
  | { readonly type: 'issue-failed'; readonly reason: string; readonly nowMs: number }
  | { readonly type: 'notice'; readonly notice: string }
  | { readonly type: 'probe-started' }
  | { readonly type: 'probe-finished'; readonly protocol: ModelProtocol | null; readonly reason?: string }
  /** 连通性测试（#68）：本地拦下（空地址 / 空 Key，不发请求） */
  | { readonly type: 'test-blocked'; readonly reason: 'base-url-required' | 'api-key-required' }
  | { readonly type: 'test-started' }
  | { readonly type: 'test-finished'; readonly result: ConnectivityResult }
  /** 只刷新模型候选（#69 的「刷新」按钮）：不动上一次的测试结论 */
  | { readonly type: 'candidates-started' }
  | { readonly type: 'candidates-finished'; readonly result: ConnectivityResult }
  /** 内置 / 官方行的只读模型名（来自目录 `defaults.model`） */
  | { readonly type: 'source-model'; readonly row: SourceRowId; readonly model: string }
  /** #161 内置服务领取（基准 `claim-need-login` / `claim-started` / `claim-ok` / `claim-failed`） */
  | { readonly type: 'claim-need-login' }
  | { readonly type: 'claim-started' }
  | { readonly type: 'claim-ok' }
  | { readonly type: 'claim-failed'; readonly reason: string }
  /**
   * 账号登出（审计 07-models / MD-3）：把**本页的界面现场**归零。
   *
   * 清 `managedKey`（含尾号）/ `hint`（带着上一账号的 `••••abcd`）/ `claim`，并把 `signedIn`
   * 置假。设备级的草稿、已保存选择、第三方凭证槽**一律不动** —— 那是凭据归属问题（MD-4），
   * 与本条的「界面现场」是两件事。
   */
  | { readonly type: 'sign-out' }

// ───────────────────────────── reducer ─────────────────────────────

/** 对齐计划 → 轻提示（`issue` 一律「对齐中」：界面此时不给可点按钮） */
const hintOfAlign = (plan: AlignPlan, managedKey: ManagedKeyState): ModelsHint => {
  if (plan.kind === 'skip') {
    return { kind: 'signed-out' }
  }
  if (plan.kind === 'issue') {
    return { kind: 'aligning' }
  }
  return { kind: 'aligned', tailText: maskKeyTailForDisplay(managedKey.keyTail) }
}

const applyAlign = (
  state: ModelsState,
  plan: AlignPlan,
  trigger: AlignTrigger,
  localKeyTail: string | null,
  nowMs: number,
  signedIn: boolean,
): ModelsState => {
  const managedKey = managedKeyReducer(state.managedKey, { type: 'align', plan, localKeyTail, nowMs })
  return {
    ...state,
    managedKey,
    signedIn,
    // 对齐是「清掉旧提示」的时刻：拦截提示属于上一次现场，重对齐后不该再挂着
    hint: hintOfAlign(plan, managedKey),
    alignTrigger: trigger,
  }
}

const detectOf = (
  draft: SourceDraft,
  probed: ModelProtocol | null,
  protocolCache: Readonly<Record<string, ModelProtocol>> = {},
  existingProtocol: ModelProtocol | null = null,
): ProtocolDetectResult => {
  const host = hostOfBaseUrl(draft.baseUrl)
  const cached = probed ?? (host !== '' ? (protocolCache[host] ?? null) : null)
  return detectProtocolWithReason({
    baseUrl: draft.baseUrl,
    model: draft.model,
    cached,
    existing: existingProtocol,
  })
}

/**
 * 探测结果 → 候选三态。Legacy `ModelField` 的口径：
 * 失败 = `error`（可手动输入）、成功但空列表 = `empty`、成功且有列表 = `ready`。
 */
const candidatesOfProbe = (result: ConnectivityResult): ModelCandidatesState => {
  if (!result.ok) {
    return { phase: 'error', options: [] }
  }
  return result.models.length === 0
    ? { phase: 'empty', options: [] }
    : { phase: 'ready', options: result.models }
}

export const reduceModels = (state: ModelsState, event: ModelsEvent): ModelsState => {
  switch (event.type) {
    case 'select-row':
      return { ...state, accordion: accordionReducer(state.accordion, { type: 'select-row', row: event.row }) }
    case 'startup': {
      const plan = planAlign({
        trigger: 'startup',
        signedIn: event.signedIn,
        hasLocalKey: event.hasLocalKey,
        hasIssuedMarker: event.hasIssuedMarker,
        phase: state.managedKey.phase,
      })
      return applyAlign(state, plan, 'startup', event.localKeyTail ?? null, event.nowMs, event.signedIn)
    }

    case 'open-from-settings': {
      const plan = planAlign({
        trigger: 'settings-open-after-block',
        signedIn: event.signedIn,
        hasLocalKey: event.hasLocalKey,
        hasIssuedMarker: event.hasIssuedMarker,
        phase: state.managedKey.phase,
      })
      return applyAlign(state, plan, 'settings-open-after-block', event.localKeyTail ?? null, event.nowMs, event.signedIn)
    }

    case 'open-row':
      // 换一行 = 换了地址 / Key，上一次「通不通」的结论不再属于这一行，留着就是误导
      return {
        ...state,
        accordion: accordionReducer(state.accordion, { type: 'open-row', row: event.row }),
        connectivity: IDLE_CONNECTIVITY,
        candidates: IDLE_CANDIDATES,
      }

    case 'back':
      return { ...state, accordion: accordionReducer(state.accordion, { type: 'back' }) }

    case 'edit-draft': {
      const prevHost = hostOfBaseUrl(draftOf(state.accordion, 'thirdparty').baseUrl)
      const accordion = accordionReducer(state.accordion, {
        type: 'edit-draft',
        row: event.row,
        patch: event.patch,
      })
      const nextThirdParty = draftOf(accordion, 'thirdparty')
      const nextHost = hostOfBaseUrl(nextThirdParty.baseUrl)
      const probe = event.row === 'thirdparty' && event.patch.baseUrl !== undefined && nextHost !== prevHost
        ? IDLE_PROBE
        : state.probe
      // 第三方行同时写进协议槽位：槽位是「切协议时搬家」的那份数据，不写就会搬空
      const editedProtocol =
        event.row === 'thirdparty'
          ? editSlot(state.protocol, { baseUrl: event.patch.baseUrl, model: event.patch.model })
          : state.protocol
      const detect = detectOf(nextThirdParty, probe.protocol, state.protocolCache, state.existingProtocol)
      const protocol =
        event.row === 'thirdparty' && detect.protocol !== editedProtocol.active
          ? applyProtocolChange(editedProtocol, detect.protocol)
          : editedProtocol
      return {
        ...state,
        accordion,
        protocol,
        probe,
        detect,
        // 地址 / Key 一改，旧的测试结论就过期了（Legacy 换渠道时也是直接清空 probe）
        connectivity: IDLE_CONNECTIVITY,
      }
    }

    case 'reset-draft': {
      const accordion = accordionReducer(state.accordion, { type: 'reset-draft', row: event.row })
      return {
        ...state,
        accordion,
        probe: event.row === 'thirdparty' ? IDLE_PROBE : state.probe,
        detect: detectOf(
          draftOf(accordion, 'thirdparty'),
          event.row === 'thirdparty' ? null : state.probe.protocol,
          state.protocolCache,
          state.existingProtocol,
        ),
      }
    }

    case 'retry-align': {
      const plan = planAlign({
        trigger: 'manual-retry',
        signedIn: state.signedIn,
        hasLocalKey: event.hasLocalKey,
        hasIssuedMarker: event.hasIssuedMarker,
        phase: state.managedKey.phase,
      })
      return applyAlign(state, plan, 'manual-retry', event.localKeyTail ?? null, event.nowMs, state.signedIn)
    }

    case 'issue-succeeded': {
      const managedKey = managedKeyReducer(state.managedKey, {
        type: 'issue-succeeded',
        keyTail: event.keyTail,
        source: event.source,
        nowMs: event.nowMs,
      })
      return {
        ...state,
        managedKey,
        hint: { kind: 'aligned', tailText: maskKeyTailForDisplay(managedKey.keyTail) },
      }
    }

    case 'issue-failed': {
      const managedKey = managedKeyReducer(state.managedKey, {
        type: 'issue-failed',
        reason: event.reason,
        nowMs: event.nowMs,
      })
      // 第 1 次失败还在自动重试（retrying）→ 界面仍是「对齐中」，不提前报错
      return {
        ...state,
        managedKey,
        hint: managedKey.phase === 'retrying' ? { kind: 'aligning' } : { kind: 'retry-needed', reason: managedKey.reason },
      }
    }

    case 'sign-out': {
      return {
        ...state,
        signedIn: false,
        managedKey: managedKeyReducer(state.managedKey, { type: 'sign-out' }),
        claim: IDLE_CLAIM,
        // 提示里可能就带着上一账号的尾号（`{kind:'aligned', tailText}`），一并清掉
        hint: null,
        alignTrigger: null,
      }
    }

    case 'notice':
      return {
        ...state,
        managedKey: managedKeyReducer(state.managedKey, { type: 'notice', notice: event.notice }),
      }

    case 'probe-started': {
      const baseUrl = draftOf(state.accordion, 'thirdparty').baseUrl
      return {
        ...state,
        probe: { phase: 'probing', protocol: state.probe.protocol, reason: null },
        probedBaseUrls: baseUrl === '' ? state.probedBaseUrls : [...state.probedBaseUrls, baseUrl],
        hint: { kind: 'probing', timeoutMs: PROBE_TIMEOUT_MS },
      }
    }

    case 'probe-finished': {
      const commit = commitProbeResult({ current: state.protocol.active, probed: event.protocol })
      if (event.protocol === null) {
        // 探测失败：**静默**（不留提示、不写缓存、不动配置）—— 一次网络抖动不该变成一条用户可见的错误
        return {
          ...state,
          probe: { phase: 'failed', protocol: state.probe.protocol, reason: event.reason ?? 'probe-failed' },
          hint: null,
        }
      }
      let protocol = state.protocol
      let accordion = state.accordion
      if (commit.configChanged) {
        // 协议变了：把已填的「服务地址 / 模型」搬进目标槽位，再写回同一份草稿 —— 界面上不许凭空消失
        protocol = applyProtocolChange(state.protocol, commit.protocol)
        const slot = slotOf(protocol)
        accordion = accordionReducer(state.accordion, {
          type: 'edit-draft',
          row: 'thirdparty',
          patch: { baseUrl: slot.baseUrl, model: slot.model },
        })
      }
      const thirdPartyDraft = draftOf(accordion, 'thirdparty')
      const host = hostOfBaseUrl(thirdPartyDraft.baseUrl)
      const protocolCache =
        commit.cacheWrite !== null && host !== ''
          ? { ...state.protocolCache, [host]: commit.cacheWrite }
          : state.protocolCache
      return {
        ...state,
        accordion,
        protocol,
        protocolCache,
        detect: detectOf(thirdPartyDraft, commit.cacheWrite, protocolCache, state.existingProtocol),
        probe: { phase: 'done', protocol: commit.protocol, reason: null },
        hint: commit.configChanged
          ? { kind: 'protocol-changed', protocol: commit.protocol }
          : { kind: 'protocol-detected', protocol: commit.protocol },
      }
    }

    case 'test-blocked':
      return { ...state, connectivity: { phase: 'blocked', reason: event.reason } }

    case 'test-started':
      // 一次探测同时回答两件事：地址 + Key 通不通（#68）、这个上游有哪些模型（#69）——
      // Legacy 的 `probeKey` 本来也是一条请求两个用途，所以候选与结论一起进 loading。
      return {
        ...state,
        connectivity: { phase: 'testing' },
        candidates: { phase: 'loading', options: state.candidates.options },
      }

    case 'test-finished':
      return {
        ...state,
        connectivity: { phase: 'done', result: event.result },
        candidates: candidatesOfProbe(event.result),
      }

    case 'candidates-started':
      return { ...state, candidates: { phase: 'loading', options: state.candidates.options } }

    case 'candidates-finished':
      return { ...state, candidates: candidatesOfProbe(event.result) }

    case 'source-model':
      return { ...state, sourceModels: { ...state.sourceModels, [event.row]: event.model } }

    // #161：`claim-*` 只动 `claim`；真正的选中由运行时在拿到 Key 之后派发 `select-row`
    case 'claim-need-login':
      return { ...state, claim: { phase: 'need-login' } }
    case 'claim-started':
      return { ...state, claim: { phase: 'claiming' } }
    case 'claim-ok':
      return { ...state, claim: IDLE_CLAIM }
    case 'claim-failed':
      return { ...state, claim: { phase: 'failed', reason: event.reason } }
    // #200：只翻一个标志位，不碰选择 —— 「读完了」之后由 `planBuiltinAutoSelect` 决定要不要选
    case 'hydrated':
      return state.hydrated ? state : { ...state, hydrated: true }

    case 'hydrate-protocol-context': {
      const protocolCache = event.cache === undefined ? state.protocolCache : { ...state.protocolCache, ...event.cache }
      const existingProtocol = event.existing === undefined ? state.existingProtocol : event.existing
      const thirdPartyDraft = draftOf(state.accordion, 'thirdparty')
      const detect = detectOf(thirdPartyDraft, state.probe.protocol, protocolCache, existingProtocol)
      const protocol =
        detect.protocol !== state.protocol.active
          ? applyProtocolChange(state.protocol, detect.protocol)
          : state.protocol
      return {
        ...state,
        protocolCache,
        existingProtocol,
        protocol,
        detect,
      }
    }

    default:
      return state
  }
}

// ───────────────────────────── 选择器 ─────────────────────────────

/** 对齐状态 → i18n key（五档一一对应，界面按 key 取文案） */
export type AlignmentStatusKey =
  | 'models.managedKeyIdle'
  | 'models.managedKeyAligning'
  | 'models.managedKeyAligned'
  | 'models.managedKeyRetry'
  | 'models.managedKeySignedOut'

export const alignmentStatusKeyOf = (status: ManagedKeyView['status']): AlignmentStatusKey => {
  switch (status) {
    case 'aligning':
      return 'models.managedKeyAligning'
    case 'ready':
      return 'models.managedKeyAligned'
    case 'needs-retry':
      return 'models.managedKeyRetry'
    case 'signed-out':
      return 'models.managedKeySignedOut'
    default:
      return 'models.managedKeyIdle'
  }
}

export type AlignmentView = {
  readonly status: ManagedKeyView['status']
  readonly statusKey: AlignmentStatusKey
  /** 内置服务 Sub 页**结构上**没有 Key 区：恒 false（不是「渲染了但禁用」） */
  readonly showKeySection: false
  /** Key 由服务下发（= 内置服务行），界面给的是对齐状态而不是输入框 */
  readonly usesManagedKey: boolean
  /** 尾号只在「已对齐」时给：`••••abcd`。其它状态一律 null —— 没对齐就没有可信尾号 */
  readonly tailText: string | null
  readonly canRetry: boolean
  readonly isAligning: boolean
  readonly notice: string | null
  readonly reason: string
}

/** 托管 Key 的界面投影。四态：对齐中（不可操作）/ 已对齐（尾号 + 重新对齐）/ 失败可重试 / 未登录 */
export const alignmentViewOf = (state: ModelsState): AlignmentView => {
  const view = managedKeyView(state.managedKey)
  const sub = subPageOf(state.accordion)
  return {
    status: view.status,
    statusKey: alignmentStatusKeyOf(view.status),
    showKeySection: false,
    usesManagedKey: sub.usesManagedKey,
    tailText: view.status === 'ready' ? view.tailText : null,
    canRetry: view.canRetry,
    isAligning: view.isAligning,
    notice: view.notice,
    reason: state.managedKey.reason,
  }
}

/**
 * 托管 Key → 内置子页面板的四档（审计 07-models / MD-1）。
 *
 * 为什么要有这一层：`AlignmentView` 早就把状态算对了，但渲染层此前只接了 `claim`
 * （#161 的「行内领取」），于是「对齐中 / 失败可重试 / 未接线」三档根本没有节点渲染 ——
 * 领域层契约「失败必须可见**且可重试**」（`src/features/models/domain/managedKey.ts` 文件头第 3 条）
 * 只兑现了「可见」那一半。档位在这里定死，界面只按档位画，不再自己猜。
 *
 * 顺序敏感：未接线排在最前 —— 网关没装配时既不会有请求也不会有失败，显示「对齐中」是撒谎。
 */
export type ManagedKeyPanel =
  | { readonly kind: 'aligning'; readonly statusKey: 'models.managedKeyAligning'; readonly tailText: null }
  | { readonly kind: 'aligned'; readonly statusKey: 'models.managedKeyAligned'; readonly tailText: string | null }
  | { readonly kind: 'needs-retry'; readonly statusKey: 'models.managedKeyRetry'; readonly reason: string; readonly tailText: null }
  | { readonly kind: 'unwired'; readonly statusKey: 'models.alignUnwired'; readonly tailText: null }
  | { readonly kind: 'signed-out'; readonly statusKey: 'models.managedKeySignedOut'; readonly tailText: null }
  | { readonly kind: 'idle'; readonly statusKey: 'models.managedKeyIdle'; readonly tailText: null }

export const managedKeyPanelOf = (alignment: AlignmentView, alignWired: boolean): ManagedKeyPanel => {
  // 未接线：如实说「未接线」，不给重试按钮（点了也没用）。已对齐 / 未登录两档不需要请求，照常显示。
  if (!alignWired && alignment.status !== 'ready' && alignment.status !== 'signed-out') {
    return { kind: 'unwired', statusKey: 'models.alignUnwired', tailText: null }
  }
  if (alignment.isAligning || alignment.status === 'aligning') {
    return { kind: 'aligning', statusKey: 'models.managedKeyAligning', tailText: null }
  }
  if (alignment.status === 'ready') {
    return { kind: 'aligned', statusKey: 'models.managedKeyAligned', tailText: alignment.tailText }
  }
  if (alignment.canRetry || alignment.status === 'needs-retry') {
    return { kind: 'needs-retry', statusKey: 'models.managedKeyRetry', reason: alignment.reason, tailText: null }
  }
  if (alignment.status === 'signed-out') {
    return { kind: 'signed-out', statusKey: 'models.managedKeySignedOut', tailText: null }
  }
  return { kind: 'idle', statusKey: 'models.managedKeyIdle', tailText: null }
}

export type ProtocolLabelKey = 'models.protocolDetectedOpenai' | 'models.protocolDetectedAnthropic'/** 协议结论 → 文案 key。界面上**没有**「请选择协议」这类二选一控件，只显示这一句结论 */
export const protocolLabelKeyOf = (protocol: ModelProtocol): ProtocolLabelKey =>
  protocol === 'anthropic' ? 'models.protocolDetectedAnthropic' : 'models.protocolDetectedOpenai'

export type ProtocolView = {
  /** 取消二选一：界面上不存在协议选择控件（字面量 false，不是「禁用」） */
  readonly showSelector: false
  readonly protocol: ModelProtocol
  readonly labelKey: ProtocolLabelKey
  /** 判定依据的档位（诊断用；界面只显示 labelKey） */
  readonly tier: ProtocolTier
  readonly reason: string
  readonly probe: ProbeState
  /** 探测中给一条轻提示；失败/无事时 null（失败静默） */
  readonly probeHintKey: 'models.protocolProbing' | null
}

export const protocolViewOf = (state: ModelsState): ProtocolView => ({
  showSelector: false,
  protocol: state.detect.protocol,
  labelKey: protocolLabelKeyOf(state.detect.protocol),
  tier: state.detect.tier,
  reason: state.detect.reason,
  probe: state.probe,
  probeHintKey: state.probe.phase === 'probing' ? 'models.protocolProbing' : null,
})

/**
 * 这次进子页要不要后台探一次（≤3s、同址一次）。
 *
 * 只有「停留在第三方子页」才算 `settings-thirdparty-subpage`；其它情形（含发送链路）一律 skip ——
 * 发送链路的 skip 由领域 `probePolicy` 保证，本函数只是把 surface 传对。
 */
export const probeDecisionOf = (state: ModelsState): ProbeDecision => {
  const sub = subPageOf(state.accordion)
  const surface: ProbeSurface = sub.row === 'thirdparty' ? 'settings-thirdparty-subpage' : 'other'
  return probePolicy({
    surface,
    baseUrl: draftOf(state.accordion, 'thirdparty').baseUrl,
    probedBaseUrls: state.probedBaseUrls,
  })
}

/** 三行各自的文案 key（本片段真源）。领域里的 `titleKey` 是旧扁平 key，界面不使用 */
const ROW_LABEL_KEYS: Readonly<Record<SourceRowId, { readonly titleKey: string; readonly subtitleKey: string }>> = {
  builtin: { titleKey: 'models.rowBuiltin', subtitleKey: 'models.rowBuiltinDesc' },
  thirdparty: { titleKey: 'models.rowThirdParty', subtitleKey: 'models.rowThirdPartyDesc' },
  'deepseek-official': { titleKey: 'models.rowOfficial', subtitleKey: 'models.rowOfficialDesc' },
}

/** 某一行的标题 key（子页标题也用它） */
export const rowLabelKeyOf = (row: SourceRowId): string => ROW_LABEL_KEYS[row].titleKey

export type ModelsRowView = {
  readonly id: SourceRowId
  /** 本片段的文案 key（`models.rowXxx`）；领域给的 `titleKey` 是旧扁平 key，界面不用它 */
  readonly titleKey: string
  readonly subtitleKey: string
  readonly isActive: boolean
  readonly isOpen: boolean
  readonly hasDraft: boolean
  /** 必填草稿字段是否已填写完整（避免第三方仅填 Key 缺地址/模型时误标「已配置」） */
  readonly isConfigured: boolean
  /** 是否需要用户自己维护 Key（内置服务为 false —— 那一行子页里没有 Key 区） */
  readonly userManagedKey: boolean
}

export const isRowDraftComplete = (row: SourceRowId, draft: { readonly baseUrl: string; readonly model: string; readonly apiKey: string }): boolean => {
  if (row === 'thirdparty') {
    return draft.baseUrl.trim() !== '' && draft.model.trim() !== ''
  }
  if (row === 'deepseek-official') {
    return draft.apiKey.trim() !== ''
  }
  return false
}

export const canConfirmSubPage = (sub: SubPageView): boolean => {
  if (!sub.visible || sub.row === null) return false
  if (sub.row === 'thirdparty') {
    return (sub.draft?.baseUrl.trim() ?? '') !== '' && (sub.draft?.model.trim() ?? '') !== ''
  }
  return true
}

/**
 * 三行固定顺序的界面投影。
 *
 * 顺序直接取领域 `rowsView()`（= `SOURCE_ROW_ORDER`），**界面不许自己排** ——
 * 「第一行是内置服务」是行为，不是样式。
 */
export const modelsRowViews = (state: ModelsState): readonly ModelsRowView[] =>
  rowsView(state.accordion).map((row) => {
    const draft = draftOf(state.accordion, row.id)
    return {
      id: row.id,
      titleKey: ROW_LABEL_KEYS[row.id].titleKey,
      subtitleKey: ROW_LABEL_KEYS[row.id].subtitleKey,
      isActive: row.isActive,
      isOpen: row.isOpen,
      hasDraft: row.hasDraft,
      isConfigured: isRowDraftComplete(row.id, draft),
      userManagedKey: sourceMetaOf(row.id)?.userManagedKey ?? true,
    }
  })

/**
 * #200：**自动选中内置服务**的判定（纯函数，零网络，不发任何请求）。
 *
 * 基准（`92b87a24:src/components/consume/AccountConsumePage.tsx:393-428`）是登录之后
 * 「领取 + 选中内置渠道」自己发生，用户不需要点任何按钮。本仓的差距在于：
 *   · 启动对齐（`runModelsAlign('startup')`）只负责**把托管 Key 取回来并落安全存储**，
 *     它从不写「当前来源」（那件事在 `selectBuiltinRow` 里，只有「点内置行」那条路走得到）；
 *   · 于是 Key 明明对齐好了，行上仍是「未配置」，用户必须点一下内置行才变成当前来源。
 *
 * 这条判定就是补上的那一步：**Key 已对齐 + 用户还没选过任何来源**时，把内置服务设成当前来源。
 * 每一道门都是为了不把别人的现场改掉：
 *
 * 1. 未登录 → 不选（没 Key 的「当前来源」等于把对话指到一条空通道上）；
 * 2. 没读完已保存的选择 → 不选（`readSelection()` 是异步的，读回之前 `activeRow` 恒 null，
 *    这时候抢选会把用户存过的第三方选择覆盖掉）；
 * 3. 对齐通道未接线 → 不选（拿不到 Key 却把内置设成当前来源 =「看起来能用其实没有 Key」，
 *    正是 #198 之前那种假象；这里宁可如实停在「未配置」）；
 * 4. 已经有当前来源 → 不选（用户自己选的，天王老子也不改）；
 * 5. 正在领取 → 不选（那条路自己会在拿到 Key 之后选中，别抢它的时序）；
 * 6. Key 还没对齐 → 不选（对齐还没跑完 / 失败了，等它）。
 */
export type BuiltinAutoSelectDecision =
  | { readonly kind: 'select' }
  | {
      readonly kind: 'skip'
      readonly reason:
        | 'signed-out'
        | 'not-hydrated'
        | 'align-unwired'
        | 'already-selected'
        | 'claiming'
        | 'key-not-aligned'
    }

export type BuiltinAutoSelectInput = {
  readonly signedIn: boolean
  readonly hydrated: boolean
  readonly alignWired: boolean
  /** 当前生效来源：`null` = 用户还没选过任何一行 */
  readonly activeRow: SourceRowId | null
  readonly claimPhase: BuiltinClaimState['phase']
  /** 托管 Key 是否已经对齐到位（`managedKey.phase === 'aligned'`） */
  readonly keyAligned: boolean
}

export const planBuiltinAutoSelect = (input: BuiltinAutoSelectInput): BuiltinAutoSelectDecision => {
  if (!input.signedIn) {
    return { kind: 'skip', reason: 'signed-out' }
  }
  if (!input.hydrated) {
    return { kind: 'skip', reason: 'not-hydrated' }
  }
  if (!input.alignWired) {
    return { kind: 'skip', reason: 'align-unwired' }
  }
  if (input.activeRow !== null) {
    return { kind: 'skip', reason: 'already-selected' }
  }
  if (input.claimPhase === 'claiming') {
    return { kind: 'skip', reason: 'claiming' }
  }
  if (!input.keyAligned) {
    return { kind: 'skip', reason: 'key-not-aligned' }
  }
  return { kind: 'select' }
}

/**
 * #200 ②：**登录态刚翻正时要不要补一次对齐**（纯函数）。
 *
 * 启动对齐只跑一次（`[deps]`），而冷启动时账号快照常常还是 `signedOut` —— 会话是异步恢复的 ——
 * 那一拍 `planAlign('startup')` 走 `skip('signed-out')`，之后就再没人对齐，内置服务一直停在
 * 「未配置」。领域层的 `AlignTrigger` 早就留了 `login-success` 这一档（刻意排在「已对齐就不动」
 * 之前），只是此前没有调用点。
 *
 * 三道门：
 * 1. 还没登录 → 不对齐（未登录既不领也不发请求）；
 * 2. 之前就是登录态（挂载即登录）→ 不重复对齐（启动对齐已经跑过了，重复等于多打一次 `/api/v1/keys`）；
 * 3. #161 的待办还在（用户是「未登录点过内置行、被送去登录」）→ 让给那条路：它自己会领，
 *    这里再对齐一次就是同一个领取打两次。
 */
export type LoginAlignDecision =
  | { readonly kind: 'align' }
  | { readonly kind: 'skip'; readonly reason: 'signed-out' | 'already-signed-in' | 'claim-pending' }

export const planLoginAlign = (input: {
  readonly signedIn: boolean
  readonly wasSignedIn: boolean
  readonly claimPhase: BuiltinClaimState['phase']
  readonly claimPending: boolean
}): LoginAlignDecision => {
  if (!input.signedIn) {
    return { kind: 'skip', reason: 'signed-out' }
  }
  if (input.wasSignedIn) {
    return { kind: 'skip', reason: 'already-signed-in' }
  }
  if (input.claimPhase === 'need-login' || input.claimPending) {
    return { kind: 'skip', reason: 'claim-pending' }
  }
  return { kind: 'align' }
}

export type ModelsScreenView = {
  /** 三行固定顺序（直接来自领域的 `rowsView`，界面不许重排） */
  readonly rows: readonly ModelsRowView[]
  readonly subPage: SubPageView
  /** 子页标题的文案 key（同样用本片段的 key，不用领域的旧扁平 key） */
  readonly subPageTitleKey: string | null
  readonly alignment: AlignmentView
  readonly protocol: ProtocolView
  readonly hint: ModelsHint | null
  /** 连通性测试的结论（#68） */
  readonly connectivity: ConnectivityView
  /** 模型候选（#69） */
  readonly candidates: ModelCandidatesView
  /** 当前子页那一条内置模型（内置 / 官方行只读回显；第三方行为 null） */
  readonly builtInModel: string | null
  /** #161 内置服务领取状态（领取中整行禁用 / 失败行内原因 + 重试） */
  readonly claim: BuiltinClaimState
}

/** 失败档 → 文案 key（逐档对应 Legacy `describeProbe` 的 switch 分支） */
const TEST_TEXT_KEY: Readonly<Record<ConnectivityFailure, string>> = {
  invalid: 'models.testInvalid',
  timeout: 'models.testTimeout',
  network: 'models.testNetwork',
  html: 'models.testHtml',
  json: 'models.testBadJson',
  http: 'models.testHttp',
}

export type ConnectivityView = {
  readonly phase: ConnectivityState['phase']
  /** 「测试 / 测试中…」的按钮文案 key */
  readonly actionKey: 'models.test' | 'models.testing'
  readonly isTesting: boolean
  /** 结果 / 本地拦下的一句话（i18n key）；null = 还没有结论 */
  readonly textKey: string | null
  /** 文案里的占位符（`{status}` / `{count}` / `{models}` / `{message}`） */
  readonly textParams: Readonly<Record<string, string | number>> | null
  /** 成功档才给候选数量（界面用来决定是否展开候选） */
  readonly modelCount: number
}

/**
 * 连通性结论 → 一句话。
 *
 * 顺序与 Legacy `describeProbe` 一致：先按 `reason` 分六档，再看成功档有没有模型列表。
 * 这里**只给 key 与占位符**，句子在 i18n 片段里（逐字抄自 Legacy，不在组件里造词）。
 */
export const connectivityViewOf = (state: ModelsState): ConnectivityView => {
  const actionKey = state.connectivity.phase === 'testing' ? 'models.testing' : 'models.test'
  const base = {
    phase: state.connectivity.phase,
    actionKey,
    isTesting: state.connectivity.phase === 'testing',
    modelCount: 0,
  } as const
  if (state.connectivity.phase === 'blocked') {
    return {
      ...base,
      textKey: state.connectivity.reason === 'base-url-required' ? 'models.testBaseUrlRequired' : 'models.testApiKeyRequired',
      textParams: null,
      modelCount: 0,
    }
  }
  if (state.connectivity.phase !== 'done') {
    return { ...base, textKey: null, textParams: null, modelCount: 0 }
  }
  const result = state.connectivity.result
  if (result.ok) {
    const status = result.status ?? 0
    if (result.models.length === 0) {
      return { ...base, textKey: 'models.testOkEmpty', textParams: { status }, modelCount: 0 }
    }
    return {
      ...base,
      textKey: 'models.testOk',
      textParams: {
        status,
        count: result.models.length,
        // Legacy 只报前 5 个，避免一整页模型名把这一行撑爆
        models: result.models.slice(0, 5).join(', '),
      },
      modelCount: result.models.length,
    }
  }
  const reason = result.reason ?? 'network'
  const status = result.status ?? 0
  const message = result.message ?? ''
  const params: Record<string, string | number> =
    reason === 'network' || reason === 'json'
      ? { message }
      : reason === 'html'
        ? { status }
        : reason === 'http'
          ? { status, message }
          : {}
  return { ...base, textKey: TEST_TEXT_KEY[reason], textParams: params, modelCount: 0 }
}

export type ModelCandidatesView = {
  readonly phase: ModelCandidatesState['phase']
  readonly options: readonly string[]
  /** 候选的状态说明（loading / empty / error 三态各一句）；就绪 / 未开始为 null */
  readonly statusKey: string | null
  readonly isDangerous: boolean
  /** 刷新按钮文案 key（加载中时按钮本身就说「加载中…」） */
  readonly refreshKey: 'models.modelsLoading' | 'models.modelsRefresh'
  readonly isRefreshing: boolean
}

export const candidatesViewOf = (state: ModelsState): ModelCandidatesView => {
  const phase = state.candidates.phase
  return {
    phase,
    options: state.candidates.options,
    statusKey:
      phase === 'loading'
        ? 'models.modelsLoading'
        : phase === 'empty'
          ? 'models.modelsEmpty'
          : phase === 'error'
            ? 'models.modelsFailed'
            : null,
    isDangerous: phase === 'error',
    refreshKey: phase === 'loading' ? 'models.modelsLoading' : 'models.modelsRefresh',
    isRefreshing: phase === 'loading',
  }
}

export const modelsScreenView = (state: ModelsState): ModelsScreenView => {
  const subPage = subPageOf(state.accordion)
  const row = subPage.row
  return {
    rows: modelsRowViews(state),
    subPage,
    subPageTitleKey: subPage.row === null ? null : rowLabelKeyOf(subPage.row),
    alignment: alignmentViewOf(state),
    protocol: protocolViewOf(state),
    hint: state.hint,
    connectivity: connectivityViewOf(state),
    candidates: candidatesViewOf(state),
    builtInModel: row === null ? null : (state.sourceModels[row] ?? null),
    claim: state.claim,
  }
}

/** 三行顺序的断言口径（用例与界面都从这里读，避免两处各写一份数组） */
export const MODELS_ROW_ORDER: readonly SourceRowId[] = SOURCE_ROW_ORDER
