/**
 * P0-06：账号切换后的存储隔离守卫（**纯逻辑**：注入钩子、不碰 IO、不读时钟、零依赖）。
 *
 * 为什么需要它：备份、恢复点、暂存区、附件去重仓都落在同一台设备上，而账号可以切换、可以注销。
 * 只把 scope 传对了还不够 —— 切换本身是一个**多步事务**，中间任何一步失败就会留下
 * 「A 的句柄还开着 / B 的内存态没清 / 索引还是 A 的」这种半切状态。半切比不切更危险：
 * 它会让下一次写入落在错误的 scope 上，而且事后无法从数据本身看出它错了。
 *
 * 四件事，顺序不可调换（每一步的失败都必须在下一步开始前暴露）：
 *   1. {@link AccountSwitchHooks.cancelInFlight}      取消在途任务（写备份 / 生成归档 / 刷新 token）
 *   2. close → open scope 绑定的存储句柄（暂存区、恢复点目录、内容寻址仓的 scope 根）
 *   3. {@link AccountSwitchHooks.clearMemoryState}    清理内存态（会话、缓存、待写队列）
 *   4. {@link AccountSwitchHooks.inspectScope}        校验新 scope 的暂存区 / 快照索引 / 恢复点
 *      **互不可见**（新 scope 的视图里不允许出现任何一条不属于它的条目）
 *
 * 失败语义：任一步失败 ⇒ **阻止切换完成**（返回 `ok: false`，不是抛半截）：
 *   · 还没有改动任何状态时失败 ⇒ `rollback: 'not-needed'`，可直接重试；
 *   · 句柄/内存/校验失败 ⇒ 先关掉新句柄、重开旧句柄、尽可能恢复内存态，再返回
 *     `rollback: 'restored'`（重试即可）或 `rollback: 'incomplete'`（必须人工介入，不许重试掩盖）。
 * 一个例外：**取消在途任务不可逆**（一旦取消就不能复活），所以它就排在最前面 —— 取消成功之后
 * 即使后面失败、切回原 scope，那批任务也必须由调用方重新起，不存在「取消了一半」的状态。
 *
 * 本模块刻意不 import 任何东西：`apps/mobile` 只能按包名引 `packages/*`，而账号切换的时序判定
 * 属于壳层（谁持有句柄谁负责编排）。逐对象的 scope 判定在
 * `packages/core/src/data-protection/policy/scopeIsolation.ts`（那边管「这段字节属于谁」，
 * 这边管「换人的那一刻按什么顺序动」）。
 */

/** 游客（未登录 / 已注销）的设备作用域。
 *
 * 取历史值 `default` 而不是新造一个字符串：它已经有本地数据落在下面，
 * 换名等于让老游客数据变成孤儿（而且没有任何迁移路径）。新代码请用这个常量，不要再写字面量。 */
export const GUEST_SCOPE_ID = 'default'

/** 被当作「游客作用域」的取值集合（`guest` 为文档/测试里的别名，读旧存档时也要认）。 */
export const GUEST_SCOPE_IDS: readonly string[] = Object.freeze([GUEST_SCOPE_ID, 'guest'])

export type AccountScopeCode =
  /** 判定不了「现在是谁」：空串 / 非字符串 / 缺失 scope。 */
  | 'scope-unknown'
  /** 声明的 scope 与当前 scope 不一致：跨账号。 */
  | 'scope-mismatch'
  /** 两个 scope 落在同一份存储上（同路径 / 同索引键 / 目录嵌套）：隔离根本没成立。 */
  | 'scope-shared-storage'
  /** 新 scope 的视图里出现了别的 scope 的条目（暂存区 / 快照索引 / 恢复点目录）。 */
  | 'scope-leak'
  /** 要求校验，但没有注入 scope 视图端口：宁可挡住，也不许「假装校验过」。 */
  | 'scope-verification-missing'
  /** 取消在途任务这一步就失败了。 */
  | 'switch-cancel-failed'
  /** 关旧句柄 / 开新句柄失败。 */
  | 'switch-handle-failed'
  /** 清理内存态失败。 */
  | 'switch-memory-failed'
  /** 回滚也没能完成：现场是半切的，必须人工处理。 */
  | 'switch-partial'
  /** 游客 → 正式账号默认拒绝（不做隐式迁移）。 */
  | 'guest-migration-denied'
  /** 批准了迁移但没有审计出口：可审计性是迁移的前提，缺了就不许迁。 */
  | 'guest-migration-unaudited'
  /** 归属未确认（没有登记过这条数据属于谁）：不得自动归入当前账号。 */
  | 'scope-unclaimed'

export class AccountScopeError extends Error {
  readonly code: AccountScopeCode

  constructor(code: AccountScopeCode, detail: string) {
    super(`account scope (${code}): ${detail}`)
    this.name = 'AccountScopeError'
    this.code = code
  }
}

/**
 * scope 规范化：只有「非空字符串（去空白后）」才算已知。
 * 返回 `null` = **判定不了** —— 调用方必须据此拒绝，不许回落成某个默认账号。
 */
export const normalizeScopeId = (raw: unknown): string | null => {
  if (typeof raw !== 'string') {
    return null
  }
  const trimmed = raw.trim()
  return trimmed === '' ? null : trimmed
}

/** 是否游客作用域。未知 scope 一律 `false`（未知 ≠ 游客：未知必须拒绝，游客是合法身份）。 */
export const isGuestScope = (raw: unknown): boolean => {
  const scope = normalizeScopeId(raw)
  return scope !== null && GUEST_SCOPE_IDS.includes(scope)
}

/**
 * 断言 `actual`（现场真实 scope）就是 `expected`（调用方声明的 scope）。
 * 两侧任一未知 → `scope-unknown`；不相等 → `scope-mismatch`。返回规范化的 scope。
 */
export const assertScopeMatch = (expected: unknown, actual: unknown, what = 'scope'): string => {
  const want = normalizeScopeId(expected)
  if (want === null) {
    throw new AccountScopeError('scope-unknown', `${what}: expected scope is unknown; refusing`)
  }
  const have = normalizeScopeId(actual)
  if (have === null) {
    throw new AccountScopeError('scope-unknown', `${what}: actual scope is unknown; refusing`)
  }
  if (want !== have) {
    throw new AccountScopeError('scope-mismatch', `${what}: data belongs to scope ${have}, active scope is ${want}`)
  }
  return have
}

// ───────────────────────────────────────────────────────── 视图（切换第 4 步的输入）

/** 一条「归属某个 scope」的条目（暂存区文件 / 快照索引项 / 恢复点）。 */
export type ScopeEntry = {
  readonly id: string
  readonly scopeId: string
}

/**
 * 某个 scope 眼里的存储视图。由调用方（装配层 / 端口）如实给出：
 * 这里**不猜**，读到什么就报什么 —— 校验的意义正是「把端口说谎的地方抓出来」。
 */
export type ScopeStorageView = {
  /** 该视图所属的 scope（必须与请求的 scope 一致）。 */
  readonly scopeId: string
  /** scope 绑定的暂存区根（必须含 scopeKey，且两个 scope 不能相同/嵌套）。 */
  readonly stagingRoot: string
  /** scope 绑定的快照索引标识（文件名或键；同样必须按 scope 分开）。 */
  readonly snapshotIndexKey: string
  /** 快照索引里看得见的条目（恢复点回收按它决定删谁）。 */
  readonly snapshotIndex: readonly ScopeEntry[]
  /** 恢复点目录（API 侧 `catalog.list()` 的返回）。 */
  readonly recoveryPoints: readonly ScopeEntry[]
}

// ───────────────────────────────────────────────────────── 切换

export type SwitchContext = {
  /** 切换前的 scope（游客/未登录为 `GUEST_SCOPE_ID` 或 `null`）。 */
  readonly from: string | null
  /** 切换后的 scope（已规范化，必为已知值）。 */
  readonly to: string
}

/**
 * 切换钩子。**全部同步**：让四步之间不许插入一次 `await`。
 *
 * 这不是偷懒：切换是一个临界区，只要有任何一步是异步的，「切了一半」就有了发生窗口，
 * 而半切状态（A 的句柄开着、scope 已是 B）是最难查的一类串味。
 * 需要异步等待的关闭动作，调用方必须自己在进入本函数**之前**（或在一个同步的 `close()` 里）
 * 完成，别把 await 塞进临界区。
 */
export type AccountSwitchHooks = {
  /** 1. 取消在途任务，返回被取消的条数（用于「真的取消了」的断言）。 */
  cancelInFlight?: (ctx: SwitchContext) => number | void
  /** 2a. 关掉属于 `scopeId` 的存储句柄（暂存区 / 索引 / 内容寻址仓的 scope 根）。 */
  closeScopeHandles?: (scopeId: string) => void
  /** 2b. 打开 `scopeId` 的存储句柄。失败必须抛（不能静默返回「没打开」）。 */
  openScopeHandles?: (scopeId: string) => void
  /** 3. 清理内存态（会话、缓存、待写队列）。 */
  clearMemoryState?: (ctx: SwitchContext) => void
  /** 回滚时尽量把内存态恢复（做不到就让回滚如实报 `incomplete`）。 */
  restoreMemoryState?: (ctx: SwitchContext) => void
  /** 4. 如实读出 `scopeId` 的存储视图（暂存区 / 索引 / 恢复点目录）。 */
  inspectScope?: (scopeId: string) => ScopeStorageView
}

export type AccountSwitchOptions = {
  /**
   * 要求第 4 步必须真的校验过。
   * 装配层自己能给 `inspectScope` 时传 `true`（生产应当如此）；给不了就必须如实
   * 得到 `verified: false`，而不是靠这一层「默认安全」。
   */
  readonly requireVerification?: boolean
}

export type AccountSwitchStep =
  | 'cancel-in-flight'
  | 'close-handles'
  | 'open-handles'
  | 'clear-memory'
  | 'verify-isolation'

export type AccountSwitchFailure = {
  readonly ok: false
  readonly from: string | null
  readonly to: string | null
  readonly code: AccountScopeCode
  readonly detail: string
  readonly cancelled: number
  /** not-needed = 还没动过现场；restored = 已回到切换前；incomplete = 半切，需人工。 */
  readonly rollback: 'not-needed' | 'restored' | 'incomplete'
  readonly retryable: boolean
  readonly steps: readonly AccountSwitchStep[]
}

export type AccountSwitchSuccess = {
  readonly ok: true
  readonly from: string | null
  readonly to: string
  readonly cancelled: number
  /** 第 4 步是否真的跑过（`false` 只代表这层没校验，不代表隔离成立）。 */
  readonly verified: boolean
  readonly steps: readonly AccountSwitchStep[]
}

export type AccountSwitchResult = AccountSwitchSuccess | AccountSwitchFailure

const describe = (error: unknown): string =>
  error instanceof Error ? error.message : typeof error === 'string' ? error : 'unknown error'

/** 路径 A 是否是 B 的前缀（含相等）—— 用来抓「B 的目录嵌在 A 的目录里」。 */
const overlapsPath = (a: string, b: string): boolean => {
  if (a === b) {
    return true
  }
  const norm = (path: string): string => path.replace(/[\\/]+$/, '')
  const left = norm(a)
  const right = norm(b)
  return left.startsWith(`${right}/`) || right.startsWith(`${left}/`)
}

const entriesOutside = (entries: readonly ScopeEntry[], scopeId: string): readonly string[] =>
  entries.filter((entry) => normalizeScopeId(entry.scopeId) !== scopeId).map((entry) => `${entry.scopeId}:${entry.id}`)

/**
 * 第 4 步的判定本体：新 scope 的视图里**不许**出现任何不属于它的东西。
 * 返回 `null` = 通过；返回 `{ code, detail }` = 拒绝。
 */
const judgeView = (
  next: string,
  prev: string | null,
  prevView: ScopeStorageView | null,
  view: ScopeStorageView,
): { readonly code: AccountScopeCode; readonly detail: string } | null => {
  if (normalizeScopeId(view.scopeId) !== next) {
    return { code: 'scope-mismatch', detail: `scope view reports ${String(view.scopeId)}, expected ${next}` }
  }
  if (normalizeScopeId(view.stagingRoot) === null) {
    return { code: 'scope-shared-storage', detail: 'scope view has no staging root: staging area is unscoped' }
  }
  if (normalizeScopeId(view.snapshotIndexKey) === null) {
    return { code: 'scope-shared-storage', detail: 'scope view has no snapshot index key: index is unscoped' }
  }
  if (prev !== null && prev !== next && prevView !== null) {
    if (overlapsPath(view.stagingRoot, prevView.stagingRoot)) {
      return {
        code: 'scope-shared-storage',
        detail: `staging roots overlap between ${prev} and ${next} (${prevView.stagingRoot} / ${view.stagingRoot})`,
      }
    }
    if (view.snapshotIndexKey === prevView.snapshotIndexKey) {
      return {
        code: 'scope-shared-storage',
        detail: `snapshot index key ${view.snapshotIndexKey} is shared by ${prev} and ${next}`,
      }
    }
  }
  const leakedIndex = entriesOutside(view.snapshotIndex, next)
  if (leakedIndex.length > 0) {
    return { code: 'scope-leak', detail: `snapshot index of ${next} exposes foreign entries: ${leakedIndex.join(', ')}` }
  }
  const leakedPoints = entriesOutside(view.recoveryPoints, next)
  if (leakedPoints.length > 0) {
    return {
      code: 'scope-leak',
      detail: `recovery point catalogue of ${next} exposes foreign entries: ${leakedPoints.join(', ')}`,
    }
  }
  if (prevView !== null) {
    const backflow = prevView.snapshotIndex.filter((entry) => normalizeScopeId(entry.scopeId) === next)
    if (backflow.length > 0) {
      return {
        code: 'scope-leak',
        detail: `snapshot index of ${String(prev)} exposes entries of ${next}: ${backflow.map((e) => e.id).join(', ')}`,
      }
    }
  }
  return null
}

/**
 * 账号切换：四步按序执行，任一步失败即**阻止切换完成**。
 *
 * 纯函数（不持有状态）：`prev`/`next` 由调用方给，全部副作用都在注入的钩子上。
 * 需要「记住当前 scope」的场景用 {@link createAccountScopeGuard}。
 */
export const onAccountSwitch = (
  prev: unknown,
  next: unknown,
  hooks: AccountSwitchHooks,
  options: AccountSwitchOptions = {},
): AccountSwitchResult => {
  const from = normalizeScopeId(prev)
  const to = normalizeScopeId(next)
  const steps: AccountSwitchStep[] = []
  const empty = (code: AccountScopeCode, detail: string, rollback: AccountSwitchFailure['rollback'], retryable: boolean): AccountSwitchFailure => ({
    ok: false,
    from,
    to,
    code,
    detail,
    cancelled: 0,
    rollback,
    retryable,
    steps: [...steps],
  })

  // 判定不了新 scope：一个字节都不要动（不是「切到 default」）。
  if (to === null) {
    return empty('scope-unknown', 'next scope is unknown (empty / non-string): refusing to switch', 'not-needed', true)
  }
  // prev 未知（例如启动时还没读会话）：不算错误，但也不许「假装有旧 scope」——
  // 没有旧 scope 就没有旧句柄可关，取消在途任务与清理内存态照做（它们与 scope 无关）。
  const prevScope = from

  // ── 1. 取消在途任务
  let cancelled = 0
  try {
    const outcome = hooks.cancelInFlight?.({ from: prevScope, to })
    cancelled = typeof outcome === 'number' && Number.isFinite(outcome) ? outcome : 0
  } catch (error) {
    return empty('switch-cancel-failed', `cancel in-flight failed: ${describe(error)}`, 'not-needed', true)
  }
  steps.push('cancel-in-flight')

  const prevView: ScopeStorageView | null =
    prevScope === null || prevScope === to || hooks.inspectScope === undefined
      ? null
      : hooks.inspectScope(prevScope)

  // 回滚：关掉新句柄 → 重开旧句柄 → 尽量恢复内存态。返回是否真的回到了切换前。
  const rollback = (cause: { code: AccountScopeCode; detail: string }, opened: boolean): AccountSwitchFailure => {
    const problems: string[] = []
    if (opened) {
      try {
        hooks.closeScopeHandles?.(to)
      } catch (error) {
        problems.push(`close new handles: ${describe(error)}`)
      }
    }
    if (prevScope !== null && prevScope !== to) {
      try {
        hooks.openScopeHandles?.(prevScope)
      } catch (error) {
        problems.push(`reopen old handles: ${describe(error)}`)
      }
    }
    try {
      hooks.restoreMemoryState?.({ from: prevScope, to })
    } catch (error) {
      problems.push(`restore memory state: ${describe(error)}`)
    }
    if (problems.length === 0) {
      return {
        ok: false,
        from: prevScope,
        to,
        code: cause.code,
        detail: `${cause.detail}（已回滚到 ${String(prevScope)}，可重试）`,
        cancelled,
        rollback: 'restored',
        retryable: true,
        steps: [...steps],
      }
    }
    return {
      ok: false,
      from: prevScope,
      to,
      code: 'switch-partial',
      detail: `${cause.detail}；回滚未完成：${problems.join('; ')}`,
      cancelled,
      rollback: 'incomplete',
      retryable: false,
      steps: [...steps],
    }
  }

  // ── 2. 关旧句柄 → 开新句柄
  const mustReopen = prevScope !== null && prevScope !== to
  if (mustReopen) {
    try {
      hooks.closeScopeHandles?.(prevScope)
    } catch (error) {
      return {
        ok: false,
        from: prevScope,
        to,
        code: 'switch-handle-failed',
        detail: `close scope handles of ${prevScope} failed: ${describe(error)}`,
        cancelled,
        // 旧句柄没关成：现场仍是旧 scope，什么都没变。
        rollback: 'not-needed',
        retryable: true,
        steps: [...steps],
      }
    }
    steps.push('close-handles')
  }

  try {
    hooks.openScopeHandles?.(to)
  } catch (error) {
    return rollback({ code: 'switch-handle-failed', detail: `open scope handles of ${to} failed: ${describe(error)}` }, false)
  }
  steps.push('open-handles')

  // ── 3. 清理内存态
  try {
    hooks.clearMemoryState?.({ from: prevScope, to })
  } catch (error) {
    return rollback({ code: 'switch-memory-failed', detail: `clear memory state failed: ${describe(error)}` }, true)
  }
  steps.push('clear-memory')

  // ── 4. 校验新 scope 的暂存区 / 索引 / 恢复点互不可见
  if (hooks.inspectScope === undefined) {
    if (options.requireVerification === true) {
      return rollback(
        { code: 'scope-verification-missing', detail: 'requireVerification=true but no inspectScope hook was injected' },
        true,
      )
    }
    // 没校验能力：如实报 verified=false，不冒充隔离成立。
    return { ok: true, from: prevScope, to, cancelled, verified: false, steps: [...steps] }
  }

  let view: ScopeStorageView
  try {
    view = hooks.inspectScope(to)
  } catch (error) {
    return rollback(
      { code: 'scope-verification-missing', detail: `inspect scope ${to} failed: ${describe(error)}` },
      true,
    )
  }
  const verdict = judgeView(to, prevScope, prevView, view)
  if (verdict !== null) {
    return rollback(verdict, true)
  }
  steps.push('verify-isolation')

  return { ok: true, from: prevScope, to, cancelled, verified: true, steps: [...steps] }
}

// ───────────────────────────────────────────────────────── 游客 → 正式账号

export type GuestMigrationAudit = {
  readonly from: string
  readonly to: string
  readonly at: number
  /** 批准迁移的政策/工单引用（空值不许迁移 —— 否则「谁批准的」无从追溯）。 */
  readonly policyRef: string
  readonly reason: string
  /** 已知会被搬走的对象数（未知就如实写 0，不猜）。 */
  readonly objectCount: number
}

export type GuestMigrationOptions = {
  /** 产品侧显式批准（缺省 = 拒绝）。两个字段都必须非空。 */
  readonly approve?: { readonly policyRef?: unknown; readonly reason?: unknown }
  /** 审计出口：迁移必须留下可查记录。没给就等于不许迁。 */
  readonly audit?: (record: GuestMigrationAudit) => void
  readonly now?: () => number
  /** 本次迁移涉及的对象数（装配层自己知道就填）。 */
  readonly objectCount?: number
}

export type GuestMigrationDenied = {
  readonly ok: false
  readonly from: string | null
  readonly to: string | null
  readonly code: AccountScopeCode
  readonly reason: string
}

export type GuestMigrationApproved = {
  readonly ok: true
  readonly from: string
  readonly to: string
  readonly explicit: true
  readonly audit: GuestMigrationAudit
}

export type GuestMigrationDecision = GuestMigrationApproved | GuestMigrationDenied

/**
 * 游客 → 正式用户：**默认拒绝**，并给出原因。
 *
 * 为什么默认拒绝：游客数据与账号数据是两个 scope。若「登录后自动继承游客数据」，
 * 那么 (a) 同一台设备上下一个登录的账号会拿到前一个游客的内容，(b) 「这条数据属于谁」
 * 从此只能靠时间猜测 —— 备份、墓碑、附件引用计数都会跟着错。
 *
 * 只有产品**显式批准**（`approve.policyRef` + `approve.reason` 都非空）**且**给了审计出口时才允许，
 * 且返回的是「显式的、可审计的迁移记录」，不是把两个 scope 悄悄并成一个。
 */
export const guestToAccount = (prev: unknown, next: unknown, options: GuestMigrationOptions = {}): GuestMigrationDecision => {
  const from = normalizeScopeId(prev)
  const to = normalizeScopeId(next)
  const deny = (code: AccountScopeCode, reason: string): GuestMigrationDenied => ({ ok: false, from, to, code, reason })

  if (from === null || to === null) {
    return deny('scope-unknown', '游客/账号任一 scope 未知：无法判定归属，拒绝迁移')
  }
  if (to === from || isGuestScope(to)) {
    return deny('scope-mismatch', `${to} 不是正式账号 scope（或与原 scope 相同）：这不是游客转正式账号`)
  }
  if (!isGuestScope(from)) {
    return deny('scope-mismatch', `${from} 不是游客 scope：账号之间的切换走 onAccountSwitch，不走迁移`)
  }

  const policyRef = normalizeScopeId(options.approve?.policyRef)
  const reason = normalizeScopeId(options.approve?.reason)
  if (policyRef === null || reason === null) {
    return deny(
      'guest-migration-denied',
      '游客数据不随登录迁移（默认拒绝）：迁移会让后续账号继承上一个游客的内容，且归属只能靠时间猜测。' +
        '如产品批准，必须显式提供 approve.policyRef + approve.reason 与 audit 出口',
    )
  }
  if (options.audit === undefined) {
    return deny(
      'guest-migration-unaudited',
      '批准了游客迁移但没有审计出口（audit）：可审计是迁移的前提，缺了就只能拒绝',
    )
  }

  const at = (options.now ?? Date.now)()
  const objectCount = typeof options.objectCount === 'number' && options.objectCount >= 0 ? options.objectCount : 0
  const record: GuestMigrationAudit = { from, to, at, policyRef, reason, objectCount }
  options.audit(record)
  return { ok: true, from, to, explicit: true, audit: record }
}

// ───────────────────────────────────────────────────────── 有状态的守卫（装配层用）

export type AccountScopeGuard = {
  /** 当前活动 scope（`null` = 还没判定过 / 未登录且未指定游客 scope）。 */
  current(): string | null
  /** 切到 `next`：内部用上一次的 `current()` 当 `prev`，成功后更新 `current()`。 */
  switchTo(next: unknown, options?: AccountSwitchOptions): AccountSwitchResult
  /** 断言现场就是 `expected`：不一致就抛（`AccountScopeError`）。 */
  assertCurrent(expected: unknown, what?: string): string
}

/**
 * 有状态的守卫：只在成功切换后记住新 scope —— 失败（含回滚）时 `current()` 保持旧值，
 * 「切了一半」从这一层的状态上也读不出来。
 */
export const createAccountScopeGuard = (
  hooks: AccountSwitchHooks,
  initial: unknown = null,
): AccountScopeGuard => {
  let active = normalizeScopeId(initial)
  return {
    current: () => active,
    switchTo(next: unknown, options: AccountSwitchOptions = {}): AccountSwitchResult {
      const result = onAccountSwitch(active, next, hooks, options)
      if (result.ok) {
        active = result.to
      }
      return result
    },
    assertCurrent(expected: unknown, what = 'scope'): string {
      return assertScopeMatch(expected, active, what)
    },
  }
}

// ───────────────────────────────────────────────────────── 派生句柄的切号事务

/**
 * 「派生（B 类）句柄」的切号事务 —— 与 {@link onAccountSwitch} 的四步**同一套顺序纪律**，
 * 只是作用对象换成「按账号作用域一对一绑定、切号必须换实例」的那些句柄
 *（上下文压缩的纪元库 `session_compactions` 是典型：复用旧实例会当场 `cross-scope`，
 * 而旧实例上在途的压缩请求会把上一个账号的摘要写到新账号名下）。
 *
 * 为什么不并进 `onAccountSwitch` 的钩子：
 *   · 那四步里的 `closeScopeHandles` / `openScopeHandles` 描述的是「暂存区 / 快照索引 /
 *     内容寻址仓」那一组，第 4 步要按它们的**视图**做隔离校验；派生句柄没有视图要校验；
 *   · 但派生句柄的第 1 步**多一件事**：必须取消在途请求（否则旧 scope 的压缩请求会跑到底）。
 *     硬塞进同一组钩子会让「取消」与「关句柄」的失败语义混在一起（一个是不可逆、一个可回滚）。
 *
 * 失败语义（比四步更严格）：
 *   · `cancel` 不可逆 —— 取消之后无法复活，所以它排在最前，失败即抛（`switch-cancel-failed`）；
 *   · `open` 失败 ⇒ 抛 `switch-partial`：旧句柄已关、新句柄没开，而且取消已经发生。
 *     调用方必须按 **`rollback: 'incomplete'`** 处理（不可重试掩盖），
 *     并且**不许**在这一层「顺手清内存表」把半切现场洗成干净的样子。
 */
export type DerivedScopeSwap = {
  /** 1. 取消在途（压缩 = `cancelAll`）。不可逆，失败即中止。 */
  readonly cancel: (reason: string) => void
  /** 2a. 关掉与 `scopeId` 绑定的旧句柄（`null` = 还没有句柄，什么也不用关）。 */
  readonly close: (scopeId: string | null) => void
  /** 2b. 为 `to` 建新句柄。**失败必须抛**（不许静默返回「没打开」）。 */
  readonly open: (scopeId: string) => void
  /** 3. 清掉与 scope 绑定的内存表（迟滞锚点、冻结候选快照等）。 */
  readonly clearMemory: () => void
}

export type DerivedScopeSwapContext = {
  readonly from: string | null
  readonly to: string
  /** 触发原因（`account-login` / `account-logout` / `account-session-lost` …），只进日志 */
  readonly reason: string
  /** 观察口（可选）：拿到每一步的落地情况，便于把「切了几个」写进诊断 */
  readonly onStep?: (step: 'cancel' | 'close' | 'open' | 'clear') => void
}

/**
 * 执行派生句柄的切号事务。**同步**（与四步切换同一个理由：临界区里不许插 `await`）。
 * `from === to` 时直接返回 `false`（没有切号，什么都不动）。
 */
export const swapDerivedScope = (swap: DerivedScopeSwap, ctx: DerivedScopeSwapContext): boolean => {
  const to = normalizeScopeId(ctx.to)
  if (to === null) {
    // 判定不了新 scope ⇒ 一个字节都不要动（与 `onAccountSwitch` 的第一步拒绝同口径）
    throw new AccountScopeError('scope-unknown', 'derived scope swap: target scope is unknown; refusing')
  }
  const from = normalizeScopeId(ctx.from)
  if (from !== null && from === to) {
    return false
  }

  // 1. 取消在途：不可逆，排最前 —— 取消成功之后，即使后面失败、切回原 scope，
  //    那批任务也必须由调用方重新起（不存在「取消了一半」的状态）。
  try {
    swap.cancel(ctx.reason)
  } catch (error) {
    throw new AccountScopeError('switch-cancel-failed', `derived cancel in-flight failed: ${describe(error)}`)
  }
  ctx.onStep?.('cancel')

  // 2. 关旧句柄 → 开新句柄（旧句柄没关成 = 现场还在旧 scope，什么都没变，可重试）
  if (from !== null) {
    try {
      swap.close(from)
    } catch (error) {
      throw new AccountScopeError(
        'switch-handle-failed',
        `close derived handles of ${from} failed: ${describe(error)}`,
      )
    }
    ctx.onStep?.('close')
  }
  try {
    swap.open(to)
  } catch (error) {
    throw new AccountScopeError(
      'switch-partial',
      `open derived handles of ${to} failed after cancel（rollback: incomplete，不可重试）: ${describe(error)}`,
    )
  }
  ctx.onStep?.('open')

  // 3. 清内存表
  try {
    swap.clearMemory()
  } catch (error) {
    throw new AccountScopeError('switch-memory-failed', `clear derived memory failed: ${describe(error)}`)
  }
  ctx.onStep?.('clear')
  return true
}

// ───────────────────────────────────────────────────────── scope 句柄（装配层注入的 `scopeStorage`）

/**
 * 把 scope 映射成「三块按账号分开的存储落点」的布局函数。
 *
 * 三个落点必须**按 scope 唯一**：暂存区根、快照索引键、内容寻址仓的 scope 根。
 * 只要其中任意两个 scope 落在同一处（同路径 / 目录嵌套 / 同一个索引键），隔离就没有成立，
 * 剩下的所有校验都是自我安慰 —— 数据本来就写进同一个地方了。
 */
export type AccountScopeLayout = {
  readonly stagingRoot: (scopeId: string) => string
  readonly snapshotIndexKey: (scopeId: string) => string
  /** 内容寻址仓的 scope 根（可选：不给 = 本布局不声明原件仓分区）。 */
  readonly objectsRoot?: (scopeId: string) => string
}

/** 一次「本进程在这个 scope 下见过哪些条目」的登记（校验用的同步视图来源）。 */
export type AccountScopeLedgerEntry = {
  readonly id: string
  /** 这条条目**自称**属于谁（如实记，不替它改）。 */
  readonly scopeId: string
  readonly kind: 'snapshot' | 'recovery-point'
}

/**
 * `MobileAccountScopeStorage` 的纯实现：**句柄关闭 / 打开 / 校验**。
 *
 * 为什么句柄要显式关开而不是「反正每次现读 scope」：备份、暂存区、索引、恢复点目录在真机上
 * 是**打开着的资源**（目录句柄、索引文件、原件仓根）。只改内存里的 scope 字符串而不关句柄，
 * 上一个账号的写入会顺着已经打开的通道继续跑到底（切号时序里的第 2 步就是为此存在）。
 *
 * 失败语义（三条都抛 {@link AccountScopeError}，调用方据此**阻止切换完成**）：
 *   · scope 判不出来 ⇒ `scope-unknown`；
 *   · 派生出空落点（没按 scope 分区）⇒ `scope-shared-storage`；
 *   · 与**任何曾经打开过的** scope 落点重叠 ⇒ `scope-shared-storage`
 *     （关掉也要留着比对：关掉不等于隔离成立，`open` 之后还会再写）。
 *
 * 为什么用「曾经打开过」而不是「当前打开着」：两个账号交替开放/关闭时，只要落点是同一处，
 * 就一定会在某一个时刻同时写过 —— 这类共用布局必须在第一次 open 时就被抓住，而不是等下一次。
 */
export type AccountScopeHandles = {
  readonly open: (scopeId: string) => void
  readonly close: (scopeId: string) => void
  readonly inspect: (scopeId: string) => ScopeStorageView
  readonly isOpen: (scopeId: string) => boolean
  readonly openScopes: () => readonly string[]
  readonly recordEntry: (entry: AccountScopeLedgerEntry) => void
}

type DerivedScopeHandle = {
  readonly scopeId: string
  readonly stagingRoot: string
  readonly snapshotIndexKey: string
  readonly objectsRoot: string | null
}

export const createAccountScopeHandles = (layout: AccountScopeLayout): AccountScopeHandles => {
  const open = new Map<string, DerivedScopeHandle>()
  const everOpened = new Map<string, DerivedScopeHandle>()
  const ledger: { id: string; scopeId: string; kind: AccountScopeLedgerEntry['kind']; indexKey: string }[] = []

  const derive = (rawScope: unknown): DerivedScopeHandle => {
    const scope = normalizeScopeId(rawScope)
    if (scope === null) {
      throw new AccountScopeError('scope-unknown', 'scope handle requested for an unknown scope; refusing')
    }
    const stagingRoot = layout.stagingRoot(scope)
    const snapshotIndexKey = layout.snapshotIndexKey(scope)
    if (normalizeScopeId(stagingRoot) === null || normalizeScopeId(snapshotIndexKey) === null) {
      throw new AccountScopeError(
        'scope-shared-storage',
        `scope ${scope} has an unscoped handle (staging "${stagingRoot}" / index "${snapshotIndexKey}")`,
      )
    }
    return { scopeId: scope, stagingRoot, snapshotIndexKey, objectsRoot: layout.objectsRoot?.(scope) ?? null }
  }

  return {
    open: (rawScope) => {
      const next = derive(rawScope)
      for (const [other, handle] of everOpened) {
        if (other === next.scopeId) {
          continue
        }
        if (overlapsPath(next.stagingRoot, handle.stagingRoot)) {
          throw new AccountScopeError(
            'scope-shared-storage',
            `staging root of ${next.scopeId} overlaps ${other} (${next.stagingRoot} / ${handle.stagingRoot})`,
          )
        }
        if (next.snapshotIndexKey === handle.snapshotIndexKey) {
          throw new AccountScopeError(
            'scope-shared-storage',
            `snapshot index key ${next.snapshotIndexKey} is shared by ${next.scopeId} and ${other}`,
          )
        }
        if (next.objectsRoot !== null && handle.objectsRoot !== null && overlapsPath(next.objectsRoot, handle.objectsRoot)) {
          throw new AccountScopeError(
            'scope-shared-storage',
            `objects root of ${next.scopeId} overlaps ${other} (${next.objectsRoot} / ${handle.objectsRoot})`,
          )
        }
      }
      everOpened.set(next.scopeId, next)
      open.set(next.scopeId, next)
    },
    // 关一个本来就没打开的 scope 不是错误（现场确实没有它的句柄）；但判不出 scope 仍然要拒。
    close: (rawScope) => {
      const scope = normalizeScopeId(rawScope)
      if (scope === null) {
        throw new AccountScopeError('scope-unknown', 'closeScopeHandles called with an unknown scope; refusing')
      }
      open.delete(scope)
    },
    inspect: (rawScope) => {
      const handle = derive(rawScope)
      // 条目按**物理落点**（登记时的索引键）归属：登记时自称别的 scope 的条目会在这里原形毕露，
      // 交给 accountScopeGuard 的 judgeView 判成 `scope-leak`。
      const visible = ledger.filter((entry) => entry.indexKey === handle.snapshotIndexKey)
      return {
        scopeId: handle.scopeId,
        stagingRoot: handle.stagingRoot,
        snapshotIndexKey: handle.snapshotIndexKey,
        snapshotIndex: visible.filter((entry) => entry.kind === 'snapshot').map((entry) => ({ id: entry.id, scopeId: entry.scopeId })),
        recoveryPoints: visible
          .filter((entry) => entry.kind === 'recovery-point')
          .map((entry) => ({ id: entry.id, scopeId: entry.scopeId })),
      }
    },
    isOpen: (rawScope) => {
      const scope = normalizeScopeId(rawScope)
      return scope !== null && open.has(scope)
    },
    openScopes: () => [...open.keys()].sort(),
    recordEntry: (entry) => {
      const scope = normalizeScopeId(entry.scopeId)
      if (scope === null) {
        throw new AccountScopeError('scope-unknown', 'scope ledger entry without a scope; refusing to record it')
      }
      if (normalizeScopeId(entry.id) === null) {
        throw new AccountScopeError('scope-shared-storage', 'scope ledger entry without an id; refusing to record it')
      }
      ledger.push({ id: entry.id, scopeId: scope, kind: entry.kind, indexKey: layout.snapshotIndexKey(scope) })
    },
  }
}

/**
 * 装配层必须用这个函数把句柄端口交出去：**拿不到就装配失败关闭**。
 *
 * 为什么不允许「没有就算了」：没有句柄端口时 `accounts` 只能做「取消在途任务 + 清内存态」两步，
 * 切换照样报成功（`verified: false`），于是「A 的句柄还开着、scope 已是 B」这种半切状态
 * 会一直留在真机上，且从数据本身看不出来（P0-06 最难查的一类串味）。
 */
export const requireAccountScopeStorage = <T>(built: T | null | undefined, detail = ''): T => {
  if (built === null || built === undefined) {
    throw new AccountScopeError(
      'scope-verification-missing',
      `账号 scope 句柄端口装配失败：拒绝在「切号不校验」的状态下启动${detail === '' ? '' : `（${detail}）`}`,
    )
  }
  return built
}

// ───────────────────────────────────────────────────────── 主库归属（单库强制 scope）

/**
 * 归属登记端口（实现见 `@jingluo/infrastructure/storage/tombstone` 的 `scopeOwnership`）。
 * 本模块只做判定，不认识 SQL。
 */
export type ScopeOwnershipLookupPort = {
  claim(input: { readonly kind: string; readonly objectId: string; readonly scopeId: string; readonly at: number }): Promise<unknown>
  claimBatch?(input: {
    readonly kind: string
    readonly objectIds: readonly string[]
    readonly scopeId: string
    readonly at: number
    readonly ignoreConflicts?: boolean
  }): Promise<void>
  ownerOf(kind: string, objectId: string): Promise<string | null>
  ownersOf(kind: string, objectIds: readonly string[]): Promise<ReadonlyMap<string, string>>
}

/** 会话仓储的结构形状（只用到 5 个方法；不改类型，见下面的泛型返回）。 */
export type ScopedSessionStoreLike = {
  loadRecentHistoryPage?(sessionId: string, limit: number, beforeMessageId?: string): Promise<unknown>
  loadSessionSummaries(): Promise<readonly { readonly id: string }[]>
  loadStartupSessionSample?(requestedId?: string): Promise<readonly { readonly id: string }[]>
  loadSessionMeta?(id: string): Promise<{ readonly title: string; readonly pinnedAt?: number } | undefined>
  searchHistory?(query: string, limit?: number, offset?: number): Promise<unknown>
  loadInterruptedReplySessionIds?(): Promise<readonly string[]>
  loadSession(id: string): Promise<{ readonly id: string } | null | undefined>
  loadSessionsBatch?(ids: readonly string[]): Promise<ReadonlyMap<string, { readonly id: string }>>
  saveSession(session: { readonly id: string }, guard?: () => boolean): Promise<void>
  saveSessionsBatch?(sessions: readonly { readonly id: string }[]): Promise<void>
  saveRoundChanges?(session: { readonly id: string }, replyId: string, previous?: { readonly id: string }, guard?: () => boolean): Promise<void>
  pinSession?(id: string, pinnedAt: number | undefined): Promise<void>
  updateSelectedChild?(sessionId: string, parentId: string | null, childId: string, activeTipId: string | null): Promise<void>
  renameSession(id: string, title: string): Promise<void>
  deleteSession(id: string): Promise<void>
}

/**
 * 主库会话仓的 **scope 记账层**（方案 B：一台手机只有一个库）。
 *
 * 现行口径见 `docs/DEVICE-DATA-INHERITANCE.md` §5：本机只存在一份会话数据，登录哪个账号看到的
 * 都是同一份，**多账号隔离在本机是有意取消的**。所以这一层**不做**归属过滤、也**不做**归属断言：
 *   · `loadSessionSummaries` / `loadSession` / `renameSession` / `deleteSession` 全部直通底层仓储 ——
 *     不会因为「归属记在别的 scope 名下」抛 `scope-mismatch`，也不会把不属于当前 scope 的行过滤掉
 *     （旧版本那两条断言 `assertWritable` / `assertOwnedOrUnclaimed` 已随方案 B 删除）；
 *   · `saveSession` 仍 `claim()` 登记归属：幂等、无副作用，是排查时唯一能查「这条属于谁」的书面凭证。
 *     登记冲突（`claim-conflict`：历史行记在旧账号 id 上）视为「已经登记过、只是记在旧 scope 名下」，
 *     **不上抛**——否则旧会话会变成只读，编辑/改名/删除全部失败；
 *   · `activeScope()` 只用在上面那条登记路径：活动 scope 判不出来时抛 `scope-unknown`
 *     （不折成任何默认账号），但这条**不拦读**。
 *
 * 隔离仍然生效的地方不在这里：备份目录分区、原件仓 `scopeRoot`、墓碑与删除契约
 * （`packages/core/src/data-protection`）。
 *
 * 要恢复按账号隔离，必须按 `docs/DEVICE-DATA-INHERITANCE.md` §5「如果将来要恢复隔离」那三处一起回退，
 * 并处理存量 `scope_id`；只在本层加回过滤会再次出现「会话列表为空」。
 */
export const createScopedSessionStore = <T extends ScopedSessionStoreLike>(input: {
  readonly store: T
  readonly readScopeId: () => string
  readonly ownership: ScopeOwnershipLookupPort
  readonly now?: () => number
  /** 登记用的对象类型（缺省 `session`）。 */
  readonly kind?: string
}): T => {
  const kind = input.kind ?? 'session'
  const now = input.now ?? Date.now
  const activeScope = (): string => {
    const scope = normalizeScopeId(input.readScopeId())
    if (scope === null) {
      throw new AccountScopeError('scope-unknown', '主库读写需要一个可判定的活动 scope；当前判定不了，拒绝')
    }
    return scope
  }
  /**
   * `claim()` 的「同一个对象已经登记在别的 scope 名下」这一类错误。
   *
   * 真机上的文案形如 `scope ownership (claim-conflict): session:id-17963`；有的实现把码放在
   * `code` 上，有的只写进 `message`，所以两处都认。**只认这一种**：别的归属错误照旧上抛，
   * 数据库坏了这类问题不许被这里吞掉。
   */
  const isClaimConflict = (error: unknown): boolean => {
    if (typeof error !== 'object' || error === null) {
      return false
    }
    const code = (error as { code?: unknown }).code
    if (typeof code === 'string' && code.includes('claim-conflict')) {
      return true
    }
    const message = (error as { message?: unknown }).message
    return typeof message === 'string' && /claim[- _]?conflict/i.test(message)
  }

  const wrapped: ScopedSessionStoreLike = {
    /**
     * 方案 B（一台手机只有一个库）：**列表全量返回，不按归属过滤**。
     *
     * 旧数据是登录前那次迁移写进来的，归属登记的是当时的账号 id；作用域后来又钉成设备级，
     * 两者天然对不上 —— 按归属筛选会把用户自己迁过来的会话整个筛没（表现就是「内容不见了」）。
     * 这台机器上只存在一份会话数据，没有第二个账号的会话需要区分，所以这一层不再看归属。
     */
    loadSessionSummaries: async () => input.store.loadSessionSummaries(),
    ...(input.store.loadStartupSessionSample === undefined ? {} : {
      loadStartupSessionSample: input.store.loadStartupSessionSample.bind(input.store),
    }),
    ...(input.store.loadSessionMeta === undefined ? {} : {
      loadSessionMeta: input.store.loadSessionMeta.bind(input.store),
    }),
    ...(input.store.searchHistory === undefined ? {} : {
      searchHistory: input.store.searchHistory.bind(input.store),
    }),
    ...(input.store.loadRecentHistoryPage === undefined ? {} : {
      loadRecentHistoryPage: input.store.loadRecentHistoryPage.bind(input.store),
    }),
    ...(input.store.loadInterruptedReplySessionIds === undefined ? {} : {
      loadInterruptedReplySessionIds: input.store.loadInterruptedReplySessionIds.bind(input.store),
    }),
    loadSession: async (id) => input.store.loadSession(id),
    ...(typeof input.store.loadSessionsBatch === 'function' &&
    (input.store as { __batchLoadOwner?: unknown }).__batchLoadOwner === input.store.loadSession
      ? { loadSessionsBatch: (ids: readonly string[]) => input.store.loadSessionsBatch!(ids) }
      : {}),
    ...(input.store.saveRoundChanges === undefined ? {} : {
      saveRoundChanges: input.store.saveRoundChanges.bind(input.store),
    }),
    ...(input.store.pinSession === undefined ? {} : {
      pinSession: input.store.pinSession.bind(input.store),
    }),
    ...(input.store.updateSelectedChild === undefined ? {} : {
      updateSelectedChild: input.store.updateSelectedChild.bind(input.store),
    }),
    saveSession: async (session, guard) => {
      await input.store.saveSession(session, guard)
      if (guard?.() === false) return
      /**
       * 写入仍然登记归属：这条记录幂等、无副作用，是「本机会话属于谁」唯一的书面凭证，
       * 排查时只能靠它。读的时候不看它，不影响上面「全量返回」的行为。
       */
      /**
       * 登记失败**不许反过来阻断写入**（这条只成立在方案 B 之后）：
       * 旧会话登记的是登录前那次迁移写入时的账号 id，作用域现在钉成设备级，
       * `claim()` 看到「同一个对象换一个 scope 登记」就抛 `claim-conflict`。
       * 这层断言本来是「连读也按 scope 过滤」那个时代的守门人；现在读根本不看归属，
       * 还让它挡在写路径上，结果就是旧会话只读不可写 —— 编辑、发消息、改名、删除全部失败
       * （真机报错原文：`saveSession failed: scope ownership (claim-conflict): session:id-17963`）。
       *
       * 所以这里只**尽力**登记：冲突视为「已经登记过、只是记在旧 scope 名下」，不再上抛；
       * 其余错误照旧抛。
       */
      try {
        await input.ownership.claim({ kind, objectId: session.id, scopeId: activeScope(), at: now() })
      } catch (error) {
        if (!isClaimConflict(error)) {
          throw error
        }
      }
    },
    ...(typeof input.store.saveSessionsBatch === 'function' &&
    (input.store as { __batchSaveOwner?: unknown }).__batchSaveOwner === input.store.saveSession
      ? {
          saveSessionsBatch: async (sessions: readonly { readonly id: string }[]) => {
            if (sessions.length === 0) return
            await input.store.saveSessionsBatch!(sessions)
            const scopeId = activeScope()
            const timestamp = now()
            if (typeof input.ownership.claimBatch === 'function') {
              await input.ownership.claimBatch({
                kind,
                objectIds: sessions.map((s) => s.id),
                scopeId,
                at: timestamp,
                ignoreConflicts: true,
              })
            } else {
              for (const session of sessions) {
                try {
                  await input.ownership.claim({ kind, objectId: session.id, scopeId, at: timestamp })
                } catch (error) {
                  if (!isClaimConflict(error)) throw error
                }
              }
            }
          },
        }
      : {}),
    renameSession: async (id, title) => input.store.renameSession(id, title),
    deleteSession: async (id) => input.store.deleteSession(id),
  }
  if (typeof wrapped.loadSessionsBatch === 'function') {
    Object.defineProperty(wrapped, '__batchLoadOwner', { value: wrapped.loadSession, enumerable: false })
  }
  if (typeof wrapped.saveSessionsBatch === 'function') {
    Object.defineProperty(wrapped, '__batchSaveOwner', { value: wrapped.saveSession, enumerable: false })
  }
  return wrapped as unknown as T
}
