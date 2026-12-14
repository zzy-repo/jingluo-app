/**
 * F14 更新：**启动检查 + 更新闸门**（纯函数，时钟与网络都注入）。
 *
 * 这一层只回答两个问题：
 *   1. 「启动时要不要发请求？」→ `planStartupCheck`（节流 / 缓存快照）
 *   2. 「拿到清单之后该弹哪一档？」→ `decideGate`（none / soft / forced）
 * 判定顺序**照抄上游 `updateGate`**，一步都不许挪（顺序本身是安全语义，见下）：
 *
 *   0. `versionCode` 非正整数（构建期没注入 / 被改坏）→ `none`。
 *      **本机版本号读不出来不是「你必须升级」的证据** —— 拿一个坏值去比清单，得到的
 *      「有新版」是假的，据此锁人更是事故。
 *   1. **节流**：距上次检查 < 6 小时 → **不发请求**，改用本地清单快照判定。
 *   2. **拉清单**：2.5 秒 `AbortController` 超时。拉不到 / 超时 / 解析失败一律 `none`
 *      （fail-open：服务端挂了不许把人锁死）。
 *   3. **选版本**：抛错 / 没有候选 → `none`（不发一个「已是最新」的假结论，就是 none）。
 *   4. **判策略**：`normal` → `none`；`soft` → 再过一层 snooze 判定；`forced` → 进第 5、6 条。
 *   5. **平台**：非 Android（网页）→ **永不 `forced`**。网页刷新即最新，弹一个关不掉的
 *      「请更新」会把网页用户彻底锁死。
 *   6. **快照时效**：本次判定若来自**缓存快照**且快照距今 > 24 小时 → **不判 `forced`**
 *      （陈旧策略不许拦人）。同一条快照若是 `soft`，仍照常展示「有新版」——
 *      可关闭的那一档不受 24 小时限制。
 *
 * 两条刻意的取舍：
 *   · **拉清单失败不回落到快照**：失败就是 `none`。快照兜底是设置页「检查失败」那一屏的事
 *     （那里能标「上次检查于 …」），启动闸门拿一份可能几十天前的策略去拦人是另一回事。
 *   · **判定不重新实现策略**：选版本 / 渠道过滤 / 变体相等 / 完整性闸门全部走
 *     `policy.ts` 的 `evaluateUpdate`（真源是 `services/updateManifest.ts` 的 `selectUpdate`）。
 *     本文件只加「档位、平台、快照时效、snooze」这四条它不管的判定。
 */
import { evaluateUpdate } from './policy.js'
import type { ArtifactVariant, UpdateChannel, UpdateRelease } from '../../services/updateManifest.js'
import type { UpdateDecision } from './types.js'

/** 清单请求预算：2.5 秒（上游同值）。超时 = `none`，不重试、不阻塞启动。 */
export const MANIFEST_TIMEOUT_MS = 2_500

/** 检查节流：6 小时。窗口内不发请求，直接用快照判。 */
export const CHECK_THROTTLE_MS = 6 * 60 * 60 * 1000

/** 快照时效：超过 24 小时的快照不许判 `forced`（陈旧策略不许拦人）。 */
export const SNAPSHOT_FORCED_MAX_AGE_MS = 24 * 60 * 60 * 1000

/** `soft` 档「稍后提醒」默认冷却：7 天。 */
export const DEFAULT_SNOOZE_MS = 7 * 24 * 60 * 60 * 1000

/** 更新档位：清单里每条版本自己声明的「该有多强硬」。缺省 `normal`（不打扰）。 */
export type UpdateTier = 'normal' | 'soft' | 'forced'

const TIERS: readonly string[] = ['normal', 'soft', 'forced']

/** 清单行 + 档位。档位不是 `services/updateManifest.ts` 的字段（那是发版数据），由本层解释。 */
export type StartupManifestRow = UpdateRelease & { readonly updateTier?: UpdateTier }

/** 本地清单快照（设置页缓存的那份；`savedAt` = 上次真正拉到清单的时刻）。 */
export type StartupSnapshot = {
  readonly rows: readonly StartupManifestRow[]
  readonly savedAt: number
  readonly minRequiredVersionCode?: number
}

const isTime = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)
const isPositiveCode = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) > 0

/** 只有 Android 才允许 `forced`（网页 / iOS 刷新即最新，不允许锁人）。 */
export const isAndroidPlatform = (platform: string): boolean => platform.toLowerCase() === 'android'

// ───────────────────────────────────────── 第 0～2 条：启不启请求

export type StartupPlanAction = 'skip-throttled' | 'fetch' | 'none'

export type StartupPlan = {
  readonly action: StartupPlanAction
  readonly reason: string
  /** `skip-throttled` 时用来判定的那份快照（`action: 'fetch'` 时为 `null`） */
  readonly snapshot: StartupSnapshot | null
}

/**
 * 启动检查计划。
 *
 * 顺序：版本号合法性（第 0 条）→ 节流（第 1 条）→ 发请求（第 2 条）。
 * 节流命中且**没有**快照可用时给 `none`（不是 `skip-throttled`）：没有可判的东西，
 * 既不该发请求，也不该假装判过 —— 且绝不能因为「没快照」就升级成 `forced`。
 */
export const planStartupCheck = (input: {
  versionCode: number
  platform: string
  lastCheckedAt: number | null
  now: number
  snapshot: StartupSnapshot | null
}): StartupPlan => {
  if (!isPositiveCode(input.versionCode)) {
    return { action: 'none', reason: 'invalid-version-code', snapshot: null }
  }
  const last = input.lastCheckedAt
  if (isTime(last)) {
    const sinceLast = input.now - last
    // 时钟回拨（sinceLast < 0）也按「刚检查过」处理：宁可晚一点再问，也不要因为时间倒退狂拉清单。
    if (sinceLast < CHECK_THROTTLE_MS) {
      const snapshot = input.snapshot
      if (!snapshot || !Array.isArray(snapshot.rows) || !isTime(snapshot.savedAt)) {
        return { action: 'none', reason: 'throttled-without-snapshot', snapshot: null }
      }
      return { action: 'skip-throttled', reason: 'checked-within-throttle', snapshot }
    }
    return { action: 'fetch', reason: 'throttle-expired', snapshot: null }
  }
  return { action: 'fetch', reason: 'never-checked', snapshot: null }
}

// ───────────────────────────────────────── 第 2 条：拉清单（2.5 秒超时，失败即 none）

export type ManifestFetchOutcome =
  | {
      readonly ok: true
      readonly rows: readonly StartupManifestRow[]
      readonly base: string
      readonly minRequiredVersionCode?: number
    }
  | { readonly ok: false; readonly reason: 'timeout' | 'network' | 'manifest'; readonly detail: string }

export type ManifestFetchDeps = {
  /** 清单端口：生产 = `features/updates` 的 `UpdateManifestPort`（每个工作包自己注入实现） */
  port: {
    fetch(signal: AbortSignal): Promise<{
      rows: readonly UpdateRelease[]
      base: string
      minRequiredVersionCode?: number
    }>
  }
  timeoutMs?: number
  /** 计时器注入：缺省真 `setTimeout`；单测传假实现，免得每个用例真等 2.5 秒 */
  setTimeoutFn?: (handler: () => void, ms: number) => unknown
  clearTimeoutFn?: (handle: unknown) => void
}

const MANIFEST_FAULT = /INVALID_MANIFEST|INVALID_RELEASE|MANIFEST_TOO_LARGE|MANIFEST_HTTP|AMBIGUOUS|INVALID_CURRENT_VERSION/

/**
 * 带超时的清单拉取。
 *
 * 超时用 `AbortController` 让底层请求真的断掉（不是「先返回、请求还在跑」）；
 * 三种失败分开记：`timeout`（超时 / 被 abort）/ `network`（连不上）/ `manifest`（拿到字节但不可信）。
 * **永不抛错**：任何异常都收成 `ok:false`，由 `decideStartupGate` 翻成 `none`。
 */
export const fetchManifestWithTimeout = async (deps: ManifestFetchDeps): Promise<ManifestFetchOutcome> => {
  const timeoutMs = deps.timeoutMs ?? MANIFEST_TIMEOUT_MS
  const schedule = deps.setTimeoutFn ?? ((handler: () => void, ms: number) => setTimeout(handler, ms))
  const cancel = deps.clearTimeoutFn ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>))
  const controller = new AbortController()
  let timedOut = false
  const handle = schedule(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)
  try {
    const result = await deps.port.fetch(controller.signal)
    return {
      ok: true,
      rows: result.rows,
      base: result.base,
      ...(result.minRequiredVersionCode !== undefined ? { minRequiredVersionCode: result.minRequiredVersionCode } : {}),
    }
  } catch (error) {
    if (timedOut || controller.signal.aborted) {
      return { ok: false, reason: 'timeout', detail: `清单请求超过 ${timeoutMs}ms` }
    }
    const detail = String(error).slice(0, 200)
    return { ok: false, reason: MANIFEST_FAULT.test(detail) ? 'manifest' : 'network', detail }
  } finally {
    cancel(handle)
  }
}

/** 拉清单失败 → `none`。**不回落快照**（见文件头两条取舍中的第一条）。 */
export const gateForFailedFetch = (
  reason: 'timeout' | 'network' | 'manifest' | 'missing'
): { tier: 'none'; reason: string } => ({ tier: 'none', reason: `fetch-${reason}` })

// ───────────────────────────────────────── 第 3～6 条：判档位

export type GateTier = 'none' | 'soft' | 'forced'

export type GateDecision = {
  readonly tier: GateTier
  /** 机器可读原因（`forced` / `soft` / `snoozed` / `tier-normal` / `fetch-timeout` / …） */
  readonly reason: string
  /** 服务端下发的面向用户的强更说明（来自 `updatePolicy.reason`）。 */
  readonly forcedReason?: string
  /** 选中且通过完整性闸门的那条版本；`tier: 'none'` 时可能不带 */
  readonly release?: UpdateRelease
  /** 服务端要求的最低版本号（当顶层 `minRequiredVersionCode` 触发时附带）。 */
  readonly requiredVersionCode?: number
  /** `soft` 时建议的 snooze 截止时刻（`now + DEFAULT_SNOOZE_MS`） */
  readonly snoozeUntil?: number
}

export type DecideGateInput = {
  manifestRows: readonly StartupManifestRow[]
  minRequiredVersionCode?: number
  versionCode: number
  variant: ArtifactVariant
  channel: UpdateChannel
  platform: string
  now: number
  /** 本次判定是不是来自缓存快照（决定第 6 条要不要生效） */
  fromSnapshot: boolean
  /** 快照距今多久（`fromSnapshot` 为 true 时必须给；给不出就当陈旧处理 = 不 forced） */
  snapshotAgeMs: number | null
  /** 用户「稍后提醒」到哪个时刻（`null` / 缺省 = 没 snooze 过） */
  snoozeUntil?: number | null
}

const tierOf = (release: UpdateRelease, now: number): UpdateTier => {
  const policy = release.updatePolicy
  if (policy !== undefined && policy.expiresAt !== undefined) {
    const expiresAtMs = Date.parse(policy.expiresAt)
    if (Number.isFinite(expiresAtMs) && now > expiresAtMs) {
      return 'normal'
    }
  }
  const declared = (release as StartupManifestRow).updateTier
  if (typeof declared === 'string' && TIERS.includes(declared)) {
    return declared as UpdateTier
  }
  if (policy !== undefined && TIERS.includes(policy.mode)) {
    return policy.mode
  }
  // 未知档位按 normal 处理（fail-open）：清单里冒出一个不认识的档位值，不该变成「强制更新」。
  return 'normal'
}

const snapshotIsStale = (ageMs: number | null): boolean => !isTime(ageMs) || ageMs > SNAPSHOT_FORCED_MAX_AGE_MS

/**
 * 判档位（第 3～6 条）。**顺序即语义**：先把版本号合法性、候选、档位判掉，再谈平台与快照时效。
 */
export const decideGate = (input: DecideGateInput): GateDecision => {
  if (!isPositiveCode(input.versionCode)) {
    return { tier: 'none', reason: 'invalid-version-code' }
  }
  const minRequired = isPositiveCode(input.minRequiredVersionCode) ? input.minRequiredVersionCode : undefined
  const belowMinRequired = minRequired !== undefined && minRequired > input.versionCode
  let decision: UpdateDecision
  try {
    decision = evaluateUpdate({
      rows: [...input.manifestRows],
      installed: { versionCode: input.versionCode, artifactVariant: input.variant },
      channel: input.channel,
    })
  } catch (error) {
    // evaluateUpdate 自己就吞了 selectUpdate 的抛错；这里再兜一层，保证「抛错 → none」恒成立。
    return { tier: 'none', reason: `policy-error:${String(error).slice(0, 80)}` }
  }
  if (!decision.ok) {
    if (belowMinRequired) {
      if (!isAndroidPlatform(input.platform)) {
        return { tier: 'none', reason: 'forced-platform-not-android' }
      }
      if (input.fromSnapshot && snapshotIsStale(input.snapshotAgeMs)) {
        return { tier: 'none', reason: 'forced-stale-snapshot' }
      }
      return { tier: 'forced', reason: 'forced-min-version', requiredVersionCode: minRequired }
    }
    // up-to-date / no-installable-variant / integrity / policy-error 全部是「没有候选」这一族。
    return { tier: 'none', reason: decision.reason }
  }
  const release = decision.release
  const rowTier = tierOf(release, input.now)
  const policyMinSupported = release.updatePolicy?.minSupportedVersionCode
  const policyExemptsCurrent =
    !belowMinRequired &&
    rowTier === 'forced' &&
    isPositiveCode(policyMinSupported) &&
    input.versionCode >= policyMinSupported

  // Also enforce any skipped intermediate forced release in the same channel/variant above current version.
  const skippedForced =
    !belowMinRequired && rowTier !== 'forced'
      ? input.manifestRows
          .filter((row) => {
            if (!isPositiveCode(row.versionCode) || row.versionCode <= input.versionCode) return false
            if (row.artifactVariant !== input.variant) return false
            if (input.channel === 'stable' && row.buildType !== 'stable') return false
            if (row.buildType !== 'stable' && row.buildType !== 'prerelease') return false
            if (tierOf(row, input.now) !== 'forced') return false
            const req = isPositiveCode(row.updatePolicy?.minSupportedVersionCode)
              ? row.updatePolicy!.minSupportedVersionCode!
              : row.versionCode
            return req > input.versionCode
          })
          .sort((a, b) => b.versionCode - a.versionCode)[0]
      : undefined

  const tier: UpdateTier =
    belowMinRequired || skippedForced !== undefined
      ? 'forced'
      : policyExemptsCurrent
        ? 'normal'
        : rowTier

  if (tier === 'normal') {
    return { tier: 'none', reason: 'tier-normal', release }
  }

  if (tier === 'soft') {
    const snoozeUntil = input.snoozeUntil
    if (isTime(snoozeUntil) && input.now < snoozeUntil) {
      return { tier: 'none', reason: 'snoozed', release, snoozeUntil }
    }
    // 快照时效**不**约束 soft：可关闭的那一档，多旧都照常告诉用户「有新版」。
    return { tier: 'soft', reason: 'soft', release, snoozeUntil: input.now + DEFAULT_SNOOZE_MS }
  }

  // forced：第 5 条平台
  if (!isAndroidPlatform(input.platform)) {
    return { tier: 'none', reason: 'forced-platform-not-android', release }
  }
  // 第 6 条快照时效
  if (input.fromSnapshot && snapshotIsStale(input.snapshotAgeMs)) {
    return { tier: 'none', reason: 'forced-stale-snapshot', release }
  }
  const skippedReq =
    skippedForced !== undefined
      ? (isPositiveCode(skippedForced.updatePolicy?.minSupportedVersionCode)
          ? skippedForced.updatePolicy!.minSupportedVersionCode!
          : skippedForced.versionCode)
      : undefined
  const baseRequired = isPositiveCode(policyMinSupported) ? policyMinSupported : skippedReq
  const effectiveRequired =
    belowMinRequired && minRequired !== undefined
      ? Math.max(baseRequired ?? release.versionCode, minRequired)
      : baseRequired
  const forcedReason = release.updatePolicy?.reason ?? skippedForced?.updatePolicy?.reason
  return {
    tier: 'forced',
    reason: belowMinRequired && rowTier !== 'forced' && skippedForced === undefined ? 'forced-min-version' : 'forced',
    ...(forcedReason !== undefined ? { forcedReason } : {}),
    release,
    ...(effectiveRequired !== undefined ? { requiredVersionCode: effectiveRequired } : {}),
  }
}

// ───────────────────────────────────────── 编排：计划 → 拉取 → 判定

export type StartupGateInput = {
  versionCode: number
  variant: ArtifactVariant
  channel: UpdateChannel
  platform: string
  now: number
  lastCheckedAt: number | null
  snapshot: StartupSnapshot | null
  /** 只有 `plan.action === 'fetch'` 时才需要（节流命中时给什么都不看） */
  fetchOutcome?: ManifestFetchOutcome | null
  snoozeUntil?: number | null
}

export type StartupGateResult = {
  readonly plan: StartupPlan
  readonly decision: GateDecision
  /** 这次判定用的是不是缓存快照（界面据此标「缓存数据」） */
  readonly fromSnapshot: boolean
}

/**
 * 启动闸门的完整编排（纯函数：网络结果由调用方 `fetchManifestWithTimeout` 拿好再传进来）。
 *
 * 三条必须成立的性质，单测逐条钉：
 *   · 节流命中 → **不发请求**（`fetchOutcome` 给不给都不看）；
 *   · `fetch` 且拉取失败 → `none`，**即使快照里有 `forced`**（失败不回落快照）；
 *   · 拉取成功 → 用新清单判，`fromSnapshot: false`（第 6 条不生效）。
 */
export const decideStartupGate = (input: StartupGateInput): StartupGateResult => {
  const plan = planStartupCheck({
    versionCode: input.versionCode,
    platform: input.platform,
    lastCheckedAt: input.lastCheckedAt,
    now: input.now,
    snapshot: input.snapshot,
  })
  const base = {
    versionCode: input.versionCode,
    variant: input.variant,
    channel: input.channel,
    platform: input.platform,
    now: input.now,
    snoozeUntil: input.snoozeUntil,
  }

  if (plan.action === 'none') {
    return { plan, decision: { tier: 'none', reason: plan.reason }, fromSnapshot: false }
  }

  if (plan.action === 'skip-throttled') {
    const snapshot = plan.snapshot
    if (snapshot === null) {
      return { plan, decision: { tier: 'none', reason: 'throttled-without-snapshot' }, fromSnapshot: false }
    }
    const ageMs = Math.max(0, input.now - snapshot.savedAt)
    return {
      plan,
      fromSnapshot: true,
      decision: decideGate({
        ...base,
        manifestRows: snapshot.rows,
        ...(snapshot.minRequiredVersionCode !== undefined
          ? { minRequiredVersionCode: snapshot.minRequiredVersionCode }
          : {}),
        fromSnapshot: true,
        snapshotAgeMs: ageMs,
      }),
    }
  }

  const outcome = input.fetchOutcome
  if (!outcome || !outcome.ok) {
    // 失败就是 none：不看快照、不看 snooze。
    return { plan, decision: gateForFailedFetch(outcome ? outcome.reason : 'missing'), fromSnapshot: false }
  }
  return {
    plan,
    fromSnapshot: false,
    decision: decideGate({
      ...base,
      manifestRows: outcome.rows,
      ...(outcome.minRequiredVersionCode !== undefined
        ? { minRequiredVersionCode: outcome.minRequiredVersionCode }
      : {}),
      fromSnapshot: false,
      snapshotAgeMs: null,
    }),
  }
}
