/**
 * 内置服务的「托管 Key」对齐状态机（W13-03，上游 1.4.10~1.4.14 的行为补齐）。
 *
 * 上游线上产品把内置服务的 Key 变成**服务端下发**：用户在界面上既看不到、也不需要填。
 * 落到领域层就是三条不可逆的约束，全部在类型 / 实现里可见：
 *
 * 1. **零明文回显**：状态里只有 `keyTail`（后 4 位），没有 `secret` 字段 —— 想把它渲染出来
 *    也拿不到；`ManagedKeyView.showKeyField` 恒为字面量 `false`，内置服务子页**结构上**
 *    没有 Key 输入框（不是「禁用了」而是「不存在」）。
 * 2. **对齐是一次决策，不是一次无条件请求**：启动、登录成功、发送被拦后打开设置、手动重试
 *    四种触发给的处置不同（见 `planAlign`）—— 尤其是「本地有 Key 但缺下发标记」的旧状态，
 *    必须能零网络解开，否则升级上来的用户会看到一把「对得上但永远未对齐」的 Key。
 * 3. **失败必须可见且可重试**：领取失败先自动重试一次（`retrying`），仍失败落到
 *    `retryable-failed`（`canRetry: true`），绝不静默。这是与「静默失败」相反的设计。
 *
 * 纯文件：不读时钟、不发请求、不认识安全存储。时间由调用方通过事件的 `nowMs` 带入。
 */

/** 对齐阶段。`issuing` / `retrying` 都属于「对齐中」，区别只在这是第几次尝试 */
export type ManagedKeyPhase = 'idle' | 'issuing' | 'retrying' | 'aligned' | 'retryable-failed' | 'skipped'

/** 首次下发 + 自动重试一次 = 最多两次尝试；再失败就交给用户点重试 */
export const MANAGED_KEY_MAX_ISSUE_ATTEMPTS = 2

/** 尾号长度：只回显这几位，足够用户核对「是这一把」，又不足以还原 Key */
export const MANAGED_KEY_TAIL_LENGTH = 4

/** 回显遮罩（与 `maskKeyTail` 一起用，界面只显示 `••••1234`） */
export const MANAGED_KEY_TAIL_MASK = '••••'

export type ManagedKeyState = {
  readonly phase: ManagedKeyPhase
  /** **只有尾号**，没有明文。null = 还没有可用 Key */
  readonly keyTail: string | null
  readonly issuedAtMs: number | null
  /** 已经失败的尝试次数（成功不计数、重置为 0 由下一次对齐负责） */
  readonly attempts: number
  /** 需要用户看见的一条提示（如「该服务的 Key 已失效」）；再对齐一次即清空 */
  readonly notice: string | null
  /** 人话原因，诊断 / 埋点用；不含任何 Key 片段 */
  readonly reason: string
}

export const initialManagedKeyState = (): ManagedKeyState => ({
  phase: 'idle',
  keyTail: null,
  issuedAtMs: null,
  attempts: 0,
  notice: null,
  reason: '尚未与登录态对齐',
})

/** 取 Key 的后 4 位。太短（< 8 位）连尾号都不给 —— 否则「尾号」本身就是大半个 Key */
export const maskKeyTail = (secret: string | null | undefined): string | null => {
  if (typeof secret !== 'string') {
    return null
  }
  const trimmed = secret.trim()
  if (trimmed.length < 8) {
    return null
  }
  return trimmed.slice(-MANAGED_KEY_TAIL_LENGTH)
}

/** 展示用：`abcd` → `••••abcd`；没有尾号就 null */
export const maskKeyTailForDisplay = (keyTail: string | null): string | null =>
  keyTail === null || keyTail === '' ? null : `${MANAGED_KEY_TAIL_MASK}${keyTail}`

/** 四种对齐触发。每一种在 `planAlign` 里的处置都不同，不能合并成一个「刷新」 */
export type AlignTrigger = 'startup' | 'login-success' | 'settings-open-after-block' | 'manual-retry'

export type AlignInput = {
  readonly trigger: AlignTrigger
  /** 登录态：未登录时既不下发也不领取（否则会拿到一条不属于任何账号的 Key） */
  readonly signedIn: boolean
  /** 安全存储里是否已经有托管 Key */
  readonly hasLocalKey: boolean
  /**
   * 是否有「服务端下发标记」。旧版本只写了 Key、没写标记 —— 这正是
   * 「Key 对得上但永远显示未对齐」的来源。
   */
  readonly hasIssuedMarker: boolean
  readonly phase: ManagedKeyPhase
}

/**
 * 对齐计划。`issue` = 打一次 `/api/v1/keys`；`verify` 与 `issue` 在传输层是同一件事
 * （先查、查不到再领），分开只是为了诊断能看出「这是核对还是首次建」。
 */
export type AlignPlan =
  | { readonly kind: 'skip'; readonly reason: 'signed-out' }
  | { readonly kind: 'adopt-local'; readonly reason: 'legacy-key-without-marker' }
  | { readonly kind: 'aligned'; readonly reason: 'already-aligned' }
  | {
      readonly kind: 'issue'
      readonly reason: AlignTrigger
      /** 是否允许自动重试一次（只有非用户主动触发的才自动重试） */
      readonly retryOnce: boolean
    }

/**
 * 决定这一次触发要做什么。**顺序敏感**（旧状态优先、主动触发优先于「已经对齐就不动」）：
 *
 * 1. 未登录 → skip（并且清掉提示：那是上一个账号的现场）
 * 2. 有 Key 但缺下发标记 → adopt-local：直接按已对齐处理，补标记，零网络。这条必须排在
 *    「已对齐就不动」之前，否则旧状态永远解不开。
 * 3. 登录成功 / 发送被拦后打开设置 / 手动重试 → 一律 issue：这三条都是「用户此刻在等结果」，
 *    不能因为 `phase === 'aligned'` 就跳过（跳过的话「再对齐一次并清掉提示」就不成立）。
 * 4. 启动且本地已有 Key（且带标记）→ aligned，不重复领取。
 * 5. 其余（启动且本地没有 Key）→ issue。
 */
export const planAlign = (input: AlignInput): AlignPlan => {
  if (!input.signedIn) {
    return { kind: 'skip', reason: 'signed-out' }
  }
  if (input.hasLocalKey && !input.hasIssuedMarker) {
    return { kind: 'adopt-local', reason: 'legacy-key-without-marker' }
  }
  if (
    input.trigger === 'login-success' ||
    input.trigger === 'settings-open-after-block' ||
    input.trigger === 'manual-retry'
  ) {
    return { kind: 'issue', reason: input.trigger, retryOnce: true }
  }
  if (input.hasLocalKey) {
    return { kind: 'aligned', reason: 'already-aligned' }
  }
  return { kind: 'issue', reason: input.trigger, retryOnce: true }
}

export type ManagedKeyEvent =
  /** 按计划推进状态；`localKeyTail` 供 `adopt-local` 用（必须是 `maskKeyTail` 的结果） */
  | { readonly type: 'align'; readonly plan: AlignPlan; readonly localKeyTail?: string | null; readonly nowMs?: number }
  /** 传输层拿回了 Key：`issued` = 新建成功，`existing` = 服务端已有、取回即生效 */
  | { readonly type: 'issue-succeeded'; readonly keyTail: string | null; readonly source: 'issued' | 'existing'; readonly nowMs: number }
  | { readonly type: 'issue-failed'; readonly reason: string; readonly nowMs: number }
  /** 发送被拦时由接线层挂上的提示（如 401） */
  | { readonly type: 'notice'; readonly notice: string }
  | { readonly type: 'clear-notice' }
  /**
   * 账号登出（审计 07-models / MD-3）：**归零界面现场**。
   *
   * 托管 Key 是账号的：登出之后这把 Key、它的尾号、它上一次的失败原因都属于上一个账号。
   * `planAlign` 只在有触发时才跑，而登出本身不产生对齐触发，于是界面上会一直挂着
   * 「已对齐 ••••abcd」直到下一个账号登录 —— 这不是「保留」，是错给了别人的现场。
   * 只清状态，不碰任何存储（设备级凭证槽的策略是另一件事）。
   */
  | { readonly type: 'sign-out' }

/**
 * 状态机。所有迁移都在这里，事件外面拿不到 `phase` 的写入口。
 *
 * 失败语义：第 1 次失败 → `retrying`（自动重试一次，界面显示「对齐中」而不是「失败」）；
 * 第 2 次失败 → `retryable-failed`（可见、可点重试）。不会出现「失败但状态是 idle」。
 */
export const managedKeyReducer = (state: ManagedKeyState, event: ManagedKeyEvent): ManagedKeyState => {
  switch (event.type) {
    case 'align': {
      const plan = event.plan
      if (plan.kind === 'skip') {
        return { ...state, phase: 'skipped', notice: null, attempts: 0, reason: '未登录，不自动对齐' }
      }
      if (plan.kind === 'adopt-local') {
        const tail = event.localKeyTail ?? state.keyTail
        return {
          ...state,
          phase: 'aligned',
          keyTail: tail,
          issuedAtMs: event.nowMs ?? state.issuedAtMs,
          attempts: 0,
          notice: null,
          reason: '本地已有 Key 但缺下发标记（旧状态），已按已对齐处理并补标记',
        }
      }
      if (plan.kind === 'aligned') {
        return { ...state, phase: 'aligned', notice: null, reason: '已对齐，无需重复领取' }
      }
      return {
        ...state,
        phase: 'issuing',
        attempts: 0,
        notice: null,
        reason:
          plan.reason === 'login-success'
            ? '登录成功，正在自动建托管 Key'
            : plan.reason === 'settings-open-after-block'
              ? '发送被拦后打开设置，正在与登录态再对齐一次'
              : plan.reason === 'manual-retry'
                ? '用户点了重试，正在重新领取'
                : '启动对齐：本地没有托管 Key',
      }
    }
    case 'issue-succeeded': {
      const tail = event.keyTail
      return {
        ...state,
        phase: 'aligned',
        keyTail: tail,
        issuedAtMs: event.nowMs,
        attempts: 0,
        notice: null,
        reason: event.source === 'existing' ? '服务端已有 Key，取回即生效' : '托管 Key 已下发',
      }
    }
    case 'issue-failed': {
      const attempts = state.attempts + 1
      if (attempts < MANAGED_KEY_MAX_ISSUE_ATTEMPTS) {
        return {
          ...state,
          phase: 'retrying',
          attempts,
          reason: `首次领取失败（${event.reason}），自动重试一次`,
        }
      }
      return {
        ...state,
        phase: 'retryable-failed',
        attempts,
        reason: `托管 Key 领取失败，已自动重试一次（${event.reason}）`,
      }
    }
    case 'notice':
      return { ...state, notice: event.notice }
    case 'clear-notice':
      return state.notice === null ? state : { ...state, notice: null }
    case 'sign-out':
      // 回到「还没跟任何登录态对齐过」：phase idle、没有尾号、没有失败计数、没有提示
      return { ...initialManagedKeyState(), reason: '已退出登录：托管 Key 现场已清空' }
    default:
      return state
  }
}

/** 是否给用户一个「重试」按钮：只有重试后仍失败才给（对齐中不重复点） */
export const selectCanRetryManagedKey = (state: ManagedKeyState): boolean => state.phase === 'retryable-failed'

/** 是否正在对齐（界面显示进度、禁掉重试按钮） */
export const selectIsAligning = (state: ManagedKeyState): boolean =>
  state.phase === 'issuing' || state.phase === 'retrying'

export type ManagedKeyView = {
  readonly phase: ManagedKeyPhase
  /** 状态文案（i18n key 由界面接；这里只给「说什么」的语义档位） */
  readonly status: 'idle' | 'aligning' | 'ready' | 'needs-retry' | 'signed-out'
  readonly tailText: string | null
  readonly canRetry: boolean
  readonly isAligning: boolean
  readonly notice: string | null
  /** 内置服务子页**结构上**不渲染 Key 区 —— 恒为字面量 false，不是「可以渲染但禁用」 */
  readonly showKeyField: false
}

const statusOf = (phase: ManagedKeyPhase): ManagedKeyView['status'] => {
  switch (phase) {
    case 'issuing':
    case 'retrying':
      return 'aligning'
    case 'aligned':
      return 'ready'
    case 'retryable-failed':
      return 'needs-retry'
    case 'skipped':
      return 'signed-out'
    default:
      return 'idle'
  }
}

/** 界面投影：只出尾号、只出状态档位。没有明文、没有长度、没有前缀 */
export const managedKeyView = (state: ManagedKeyState): ManagedKeyView => ({
  phase: state.phase,
  status: statusOf(state.phase),
  tailText: maskKeyTailForDisplay(state.keyTail),
  canRetry: selectCanRetryManagedKey(state),
  isAligning: selectIsAligning(state),
  notice: state.notice,
  showKeyField: false,
})
