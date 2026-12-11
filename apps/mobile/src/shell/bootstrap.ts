/**
 * 启动五态拦截 —— 03 §2「Application Shell 负责生命周期、启动迁移」/ 10 §5.8「启动发现主库损坏或
 * 迁移不完整：保护现状、进入恢复安全模式」在移动端壳上的唯一入口。
 *
 * 五态与产品语义的对应（**不是**另造一套状态机，判定全部复用 migration/launch.ts + boot.ts）：
 *   正常            ← fresh-install（首次安装，唯一允许建空库）/ migrated（已迁移稳态）
 *   发现旧数据      ← legacy-data-found：有旧数据、目标未提交，需要迁移
 *   迁移中          ← 上一态的直接后续，本态只表示「迁移正在跑」
 *   迁移失败        ← migration-failed（上次没写完 / 上次失败）或本次迁移抛错
 *   只读安全模式    ← state-unknown / refuse：状态读不懂、读不了或三方矛盾
 *
 * 两条不可退让的口径（本文件存在的主要理由）：
 *   1. **清库初始化只属于 fresh-install**，且还要再过一道 `mayInitializeEmptyDatabase()`（它同时要求
 *      state 恰是 fresh-install）。上游把布尔字段错写成 true 也走不通 —— 这是 w4-b/boot.ts 双保险在
 *      移动端壳上的复制，不是重新实现判定。
 *   2. **迁移失败不自动重跑、更不清库**。自动重跑会把「上次失败」变成一条新的失败记录，用户看不到
 *      究竟发生过什么；规范只要求「可重试」，重试权交给恢复入口（decision.recovery.options）。
 *
 * 本文件是纯逻辑：不 import react/react-native/expo，能被 Node 单测用 fake 端口逐态驱动。
 */
import { refuseBoot, type BootContinuation, type LaunchDecision } from '../../../../src/services/chat/storage/migration/index.js'
import type { SafeModeResult } from '@jingluo/core/data-protection'
import type { RootContainer } from './composeRoot.js'

/** 五态 + 判定中的过渡态 `checking`（它不是一个可见界面，只是让调用方能画进度）。 */
export const BOOT_PHASES = [
  'checking',
  'normal',
  'legacy-data-found',
  'migrating',
  'migration-failed',
  'read-only-safe-mode',
] as const
export type BootPhase = (typeof BOOT_PHASES)[number]

export type BootstrapOutcome = {
  /** 终态。调用方只许按它决定渲染哪个入口（应用 / 恢复页），不许自己再判一次。 */
  readonly phase: BootPhase
  /** 走到的**全部**阶段（按顺序）。诊断与测试都用它，避免「只看到结果猜不到路径」。 */
  readonly phases: readonly BootPhase[]
  /** 最后一次启动判定的原文（恢复页要展示 reason，不能只展示一句「出错了」）。 */
  readonly decision: LaunchDecision
  /** boot.ts 的走向：`app` 继续渲染 / `recovery` 只读恢复入口。 */
  readonly continuation: BootContinuation
  /** 本次启动是否允许初始化空库。除 fresh-install 外恒为 false。 */
  readonly initializeEmptyDatabase: boolean
  /** 本包没有任何清库路径；这里写成字面量 false，让「清库」在类型上也写不出来。 */
  readonly clearedData: false
  /** 恢复入口可用的路径（来自 decision，不在这里新增选项）。 */
  readonly recoveryOptions: LaunchDecision['recovery']['options']
  /** 迁移失败的原因码；只有 migration-failed 态有。 */
  readonly failure?: { readonly code: string; readonly message: string }
  /** 迁移成功的摘要（只含计数与 id，不含用户内容）。 */
  readonly migration?: { readonly attemptId: string; readonly copied: Readonly<Record<string, number>> }
  /** 只读安全模式的附加证据；读不出来时 reasons 里会有 `safe-mode-detect-failed`。 */
  readonly safeMode?: SafeModeResult
}

export type BootstrapHooks = {
  /** 阶段变化回调：用来切启动动画 / 写入诊断。抛错会影响启动，调用方自己保证不抛。 */
  readonly onPhase?: (phase: BootPhase) => void
  /**
   * 「首次安装时建空库」的唯一落点。只有判定为 fresh-install **且** mayInitializeEmptyDatabase()
   * 同意时才被调用一次；其余四态一次都不调用（这就是负向对照要钉住的行为）。
   */
  readonly initializeEmptyDatabase?: () => Promise<void>
}

const errorCode = (error: unknown): string => {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' && code.length > 0 ? code : 'unknown'
}

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/** 迁移失败态的统一出口：`initializeEmptyDatabase` 恒 false，且没有任何清库动作。 */
const migrationFailed = (
  decision: LaunchDecision,
  phases: BootPhase[],
  options: { readonly code: string; readonly message: string; readonly outcome?: BootstrapOutcome['migration'] },
): BootstrapOutcome => ({
  phase: 'migration-failed',
  phases,
  decision,
  continuation: 'recovery',
  initializeEmptyDatabase: false,
  clearedData: false,
  recoveryOptions: decision.recovery.options,
  failure: { code: options.code, message: options.message },
  // 失败时恢复入口仍然要能说「哪些路径可选」；撤掉 retry-migration 会让用户无路可走。
  ...(options.outcome === undefined ? {} : { migration: options.outcome }),
})

/**
 * 跑一次启动拦截。**不抛错给 UI**：任何读取失败都已由 boot.ts 落成 `state-unknown` 决策
 * （fail-closed），这里只负责按决策分支，并把事实原样交给调用方。
 */
export const runBootstrap = async (container: RootContainer, hooks: BootstrapHooks = {}): Promise<BootstrapOutcome> => {
  const phases: BootPhase[] = []
  const visit = (phase: BootPhase): void => {
    phases.push(phase)
    hooks.onPhase?.(phase)
  }

  const { boot, migration, dataProtection } = container.features

  visit('checking')
  // 取事实本身抛错（端口读不出来）也必须落成「拒启动 → 只读」，而不是让异常穿到 UI 变白屏：
  // boot.ts 的 refuseBoot 就是为此存在，这里只是把它接进来。
  let decision: LaunchDecision
  try {
    decision = await boot.decide()
  } catch (error) {
    decision = refuseBoot(`boot-facts-unreadable:${errorMessage(error)}`)
  }

  // **先按 state 判「迁移失败」，再看 continuation**。原因：boot.ts 的 continuation 把
  // `migration-failed` 也算 recovery（Web 侧那里就是只读恢复入口），但移动端壳要把
  // 「迁移失败（数据原样、可重试）」与「只读安全模式（状态不可信、不许写）」分成两个界面。
  // 若先看 continuation，迁移失败会被并进只读态，用户就看不到「重试」这条路。
  if (decision.state === 'migration-failed') {
    // 不自动重跑：重试是用户在恢复入口的显式动作（decision.recovery.options 已含 retry-migration）。
    visit('migration-failed')
    return migrationFailed(decision, phases, {
      code: decision.reasons[0] ?? 'migration-failed',
      message: '上次迁移未完成或失败；数据保持原样，请从恢复入口重试或导出',
    })
  }

  const continuation = boot.continuation(decision)

  // 拒启动 / 落在只读状态：连「能不能建库」这个问题都不回答，直接给恢复入口。
  if (continuation === 'recovery') {
    visit('read-only-safe-mode')
    let safeMode: SafeModeResult
    try {
      safeMode = await dataProtection.detect()
    } catch (error) {
      // 附加证据读失败不改变结论（已经进只读）；但也不许静默，reason 里如实留痕。
      safeMode = { safeMode: true, reasons: [`safe-mode-detect-failed:${errorMessage(error)}`], warnings: [], restorable: [] }
    }
    return {
      phase: 'read-only-safe-mode',
      phases,
      decision,
      continuation,
      initializeEmptyDatabase: false,
      clearedData: false,
      recoveryOptions: decision.recovery.options,
      safeMode,
    }
  }

  switch (decision.state) {
    case 'fresh-install': {
      // 双保险：状态要与布尔值同时成立才建库（boot.mayInitializeEmptyDatabase 已内含这条）。
      const allowed = boot.mayInitializeEmptyDatabase(decision)
      if (allowed && hooks.initializeEmptyDatabase !== undefined) {
        await hooks.initializeEmptyDatabase()
      }
      visit('normal')
      return {
        phase: 'normal',
        phases,
        decision,
        continuation,
        initializeEmptyDatabase: allowed,
        clearedData: false,
        recoveryOptions: decision.recovery.options,
      }
    }
    case 'legacy-data-found': {
      visit('legacy-data-found')
      visit('migrating')
      try {
        const result = await migration.run({ label: 'mobile-boot' })
        // 迁移说成功不算数：复判一次，只有稳态 migrated 才允许进应用（不拿「它说成了」当证据）。
        const after = await boot.decide()
        if (after.state === 'migrated') {
          visit('normal')
          return {
            phase: 'normal',
            phases,
            decision: after,
            continuation: boot.continuation(after),
            initializeEmptyDatabase: false,
            clearedData: false,
            recoveryOptions: after.recovery.options,
            migration: { attemptId: result.attemptId, copied: result.copied },
          }
        }
        return migrationFailed(after, phases, {
          code: 'post-migration-state-not-steady',
          message: `迁移返回后复判为 ${after.state}，不冒充正常启动`,
          outcome: { attemptId: result.attemptId, copied: result.copied },
        })
      } catch (error) {
        // 迁移失败后事实已经变了（journal 记了 failed、状态文件写了 failed），所以**复判一次**：
        // 恢复入口该给哪些路径（能否 retry / 有无快照）要以最新判定为准，不能沿用迁移前的决策
        // —— 迁移前的 `legacy-data-found` 根本没有任何恢复选项，直接用它等于不给用户出路。
        const settled = await boot.decide().catch(() => undefined)
        return migrationFailed(settled ?? decision, phases, {
          code: errorCode(error),
          message:
            settled === undefined
              ? `${errorMessage(error)}（失败后复判也读不出来）`
              : `${errorMessage(error)}（失败后复判为 ${settled.state}）`,
        })
      }
    }
    case 'migrated': {
      visit('normal')
      return {
        phase: 'normal',
        phases,
        decision,
        continuation,
        initializeEmptyDatabase: false,
        clearedData: false,
        recoveryOptions: decision.recovery.options,
      }
    }
    default: {
      // 决策里出现了本壳不认识的态：按最坏情况处理（只读），不猜、不进应用。
      visit('read-only-safe-mode')
      return {
        phase: 'read-only-safe-mode',
        phases,
        decision,
        continuation: 'recovery',
        initializeEmptyDatabase: false,
        clearedData: false,
        recoveryOptions: decision.recovery.options,
        safeMode: { safeMode: true, reasons: ['unknown-launch-state'], warnings: [], restorable: [] },
      }
    }
  }
}
