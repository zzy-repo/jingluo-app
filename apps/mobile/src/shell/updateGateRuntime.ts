/**
 * 强制更新门禁的**壳层编排**（无 React、无 react-native，可被 node 单测直接加载）。
 *
 * 数据流（一次冷启动一次检查）：
 *   ① 谁拉取：`fetchManifestWithTimeout`（2.5 秒超时，永不抛）经注入的清单端口取 `releases.json`；
 *   ② 谁判档：`deriveStartupUpdateGate`（`bootstrap/updateGate.ts` → W13-06 `decideStartupGate`，
 *      判定顺序不在这里重写）；
 *   ③ 谁比较：`confirmForcedUpdate`（`features/updates/requiredVersion.ts`）——闸门说 forced 之后，
 *      再核一次「requiredVersionCode > 本机 versionCode」，两处同时成立才锁；
 *   ④ 谁渲染：`useStartupUpdateGate`（拿结果）→ `app/_layout.tsx` 放进 `ShellRuntime.updateGate`
 *      → `ForcedUpdateDialog`（弹窗）。
 *
 * 为什么不塞进 `runStartupSequence` 的 `updateGate` 依赖：启动序列文件头明确写了「不在启动序列里发网络请求」，
 * 而且它是 await 的，等清单会把首屏最多拖 2.5 秒；门禁结果晚到一点没关系（只读约束作用于判定之后的入口）。
 *
 * 失败一律放行：拉不到 / 超时 / 清单脏 / 版本号读不出来 / 非 Android → `NO_UPDATE_GATE`。
 * 不能因为「检查更新失败」就把用户锁在 App 外面。
 * 但**放行 ≠ 查过了**：结果里带 `checked`，`false` 表示这次根本没查成，由根布局如实告诉用户
 * （以前这个区别被 `useStartupUpdateGate` 的 `.catch(() => undefined)` 抹平了，用户以为已经是最新）。
 */
import {
  fetchManifestWithTimeout,
  confirmForcedUpdate,
  releaseUrl,
  type ArtifactVariant,
  type UpdateChannel,
  type UpdateManifestPort,
  deriveStartupUpdateGate,
} from '../bootstrap/updateGate.js'
import { buildMeta, record, REASON, type LogReason } from './logging.js'

/** 清单拉取失败的三类 → 机器可读原因（`missing` = 连结果都没有，按网络问题记） */
const fetchFailureReason = (reason: 'timeout' | 'network' | 'manifest' | 'missing'): LogReason =>
  reason === 'timeout' ? REASON.timeout : reason === 'manifest' ? REASON.manifestParse : REASON.network

export type ShellUpdateTargetRelease = {
  readonly version: string
  readonly versionCode: number
  readonly channel: UpdateChannel
  readonly url: string
  readonly sha256: string
  readonly size: number
}

/** 放进 `ShellRuntime` 的门禁结果：窄投影，界面只读它，不自己判档位。 */
export type ShellUpdateGate = {
  /** 是否处于强制更新（已通过「档位 + 版本号比较」双重确认） */
  readonly forced: boolean
  /** 服务端要求的最低版本号；未强制时为 `null` */
  readonly requiredVersionCode: number | null
  /** 目标版本名（展示用）；读不到为 `null` */
  readonly requiredVersionName: string | null
  /** 更新说明（来自清单那一条）；没有为空数组 */
  readonly changes: readonly string[]
  /** 服务端声明的强制更新说明原因（来自 `updatePolicy.reason`）。 */
  readonly reason?: string | null
  /** 安装包字节数；没有为 `null` */
  readonly size: number | null
  /** 可直接用于应用内下载/校验/安装的目标版本信息（清单字段完整且版本达标时可用）。 */
  readonly targetRelease?: ShellUpdateTargetRelease | null
}

/** 「不拦」的唯一实例（冻结，可安全共享）。 */
export const NO_UPDATE_GATE: ShellUpdateGate = Object.freeze({
  forced: false,
  requiredVersionCode: null,
  requiredVersionName: null,
  changes: Object.freeze([]) as readonly string[],
  size: null,
  targetRelease: null,
})

export type StartupUpdateCheckDeps = {
  readonly port: UpdateManifestPort
  /** 本机 versionCode（构建期注入）；非正整数时闸门直接 none */
  readonly installedVersionCode: number
  readonly variant: ArtifactVariant
  readonly channel: UpdateChannel
  /** 平台名；只有 `android` 才可能 forced（网页 / iOS 刷新即最新，不许锁） */
  readonly platform: string
  readonly now: () => number
  readonly timeoutMs?: number
  readonly setTimeoutFn?: (handler: () => void, ms: number) => unknown
  readonly clearTimeoutFn?: (handle: unknown) => void
}

/**
 * 渠道默认值：版本名带 `-`（如 `1.4.0-beta.10`）说明装的是预发布包。
 * 与旧版 `updateGate.ts` 的 `defaultChannel` 同一口径（旧版注释：设置页同一条口径）。
 */
export const defaultChannelForVersion = (versionName: string): UpdateChannel =>
  /-/.test(versionName) ? 'prerelease' : 'stable'

/**
 * 一次启动检查的**完整结论**：不只是「拦不拦」，还有「这次到底查成了没有」。
 *
 * `checked === false` 的场合（清单拉不到 / 超时 / 清单脏 / 真抛了）：闸门仍然放行，
 * 但这与「查过了、服务端说不用更新」是两件不同的事 —— 前者必须让用户知道，
 * 否则「没查过」就被无声地讲成了「已是最新」（与设置页「检查日志完整性」列出
 * 不可用能力同一口径：能力缺失要说出来，不静默 `return`）。
 */
export type StartupUpdateCheckResult = {
  /** 放进 `ShellRuntime` 的门禁结果（`checked === false` 时恒为 `NO_UPDATE_GATE`） */
  readonly gate: ShellUpdateGate
  /** 这次清单拉到了、判定真的做过 = true；没查成 = false */
  readonly checked: boolean
}

export const FOREGROUND_RECHECK_COOLDOWN_MS = 30_000

export const shouldRecheckUpdateGateOnForeground = (input: {
  readonly nextState: string
  readonly previousState: string
  readonly inFlight: boolean
  readonly lastAttemptAt: number | null
  readonly now: number
}): boolean => {
  if (input.nextState !== 'active' || input.previousState === 'active' || input.inFlight) {
    return false
  }
  if (input.lastAttemptAt === null) {
    return true
  }
  return input.now - input.lastAttemptAt >= FOREGROUND_RECHECK_COOLDOWN_MS
}

/**
 * 启动时检查一次。**永不抛错**：任何异常都收成 `{ gate: NO_UPDATE_GATE, checked: false }`。
 *
 * `lastCheckedAt` / `snapshot` 固定传 `null`：移动端没有 `localStorage`，节流与快照的持久化属于
 * 设置页「检查更新」那条链路；这里每次冷启动问一次（2.5 秒超时、失败放行），宁可多问也不用陈旧快照锁人。
 */
export const checkStartupUpdateGate = async (deps: StartupUpdateCheckDeps): Promise<StartupUpdateCheckResult> => {
  const startedAt = deps.now()
  try {
    const outcome = await fetchManifestWithTimeout({
      port: deps.port,
      ...(deps.timeoutMs === undefined ? {} : { timeoutMs: deps.timeoutMs }),
      ...(deps.setTimeoutFn === undefined ? {} : { setTimeoutFn: deps.setTimeoutFn }),
      ...(deps.clearTimeoutFn === undefined ? {} : { clearTimeoutFn: deps.clearTimeoutFn }),
    })
    const state = deriveStartupUpdateGate({
      versionCode: deps.installedVersionCode,
      variant: deps.variant,
      channel: deps.channel,
      platform: deps.platform,
      now: deps.now(),
      lastCheckedAt: null,
      snapshot: null,
      fetchOutcome: outcome,
      snoozeUntil: null,
    })
    const verdict = confirmForcedUpdate({
      gate: state.readOnly,
      installedVersionCode: deps.installedVersionCode,
    })
    // 清单没拉到时 `decideStartupGate` 也只会给 `none`：判定没法做，这里如实记成「没查成」
    const checked = outcome.ok
    // #311 检查节点（冷启动唯一一次真实检查）：渠道 / 本机 versionCode / 目标版本 / 是否强制 / 结果。
    // 记在这里而不是纯函数层：`channel` 与 `installedVersionCode` 只有本层拿得到（`startupGate.ts`
    // 的判定函数不认识渠道）。`checked === false` 记 error 级 —— 「没查成」不许被记成「查过了」。
    try {
      record('nav', 'info', 'update: startup gate decided', {
        ...buildMeta({
          flow: 'update',
          stage: 'update.check.select',
          attempt: 1,
          status: checked ? 'ok' : 'error',
          durationMs: Math.max(0, deps.now() - startedAt),
          ...(outcome.ok ? {} : { reason: fetchFailureReason(outcome.reason), retryable: true }),
        }),
        buildType: deps.channel,
        versionCode: deps.installedVersionCode,
        platform: deps.platform,
        ...(state.gate.release === undefined ? {} : { target: state.gate.release.version }),
        result: verdict.blocked ? 'forced' : 'none',
      })
    } catch {
      // 诊断出口自己炸了也不许把启动闸门搞挂（本函数对外承诺「永不抛错」）
    }
    if (!verdict.blocked) {
      return { gate: NO_UPDATE_GATE, checked }
    }
    const release = state.gate.release
    let targetRelease: ShellUpdateTargetRelease | null = null
    if (
      outcome.ok &&
      release !== undefined &&
      release.sha256 !== undefined &&
      release.buildType !== undefined &&
      (verdict.requiredVersionCode === null || release.versionCode >= verdict.requiredVersionCode)
    ) {
      try {
        targetRelease = {
          version: release.version,
          versionCode: release.versionCode,
          channel: release.buildType,
          url: releaseUrl(release.file, outcome.base),
          sha256: release.sha256,
          size: release.size,
        }
      } catch {
        targetRelease = null
      }
    }
    return {
      gate: {
        forced: true,
        requiredVersionCode: verdict.requiredVersionCode,
        requiredVersionName: release?.version ?? null,
        changes: release?.changes ?? [],
        reason: state.gate.forcedReason ?? null,
        size: typeof release?.size === 'number' ? release.size : null,
        targetRelease,
      },
      checked,
    }
  } catch {
    // 闸门自己宣称永不抛；真抛了也只当「没什么要拦的」（fail-open 的第二道保险），但标记成「没查成」
    return { gate: NO_UPDATE_GATE, checked: false }
  }
}
