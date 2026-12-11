/**
 * 启动控制器 —— 把「拿到端口 → 装配 → 五态拦截」串成一次可观测的启动，交给根布局去渲染。
 *
 * 为什么单独一层，而不是让 `app/_layout.tsx` 自己调 composeRoot：
 *   1. 根布局里有 react-native / expo 的 import，Node 单测进不去；本文件**不 import 任何宿主模块**，
 *      于是同一段启动逻辑可以被 fake 端口逐态驱动（tests/unit/w9-05-platform-shell-wiring.test.mjs）。
 *   2. 「端口从哪来」必须是一个可替换的**接缝**（P4 会在这里接 expo-sqlite / SecureStore 的真实现）。
 *      接缝缺省是抛错，不是空实现 —— 这是公约第 4 条在启动路径上的落点：宁可给一张
 *      「本机装配失败」的界面，也不许用假端口把启动走绿。
 *   3. 迁就「迁移失败不许自动重试、不许清库」：本文件只跑一次 `runBootstrap`，**没有**任何
 *      重试/清库分支；重试是用户在恢复页点的动作（decision.recovery.options 已含 retry-migration）。
 */
import { runBootstrap } from './bootstrap.js'
import type { BootstrapHooks, BootstrapOutcome, BootPhase } from './bootstrap.js'

import { composeRoot } from './composeRoot.js'
import type { RootContainer, RootEnvironment } from './composeRoot.js'
import type { AccountsService } from '@jingluo/account'

/** 构建身份标记只在该构建的账号凭据清理完成后写入。 */
export const INSTALL_BUILD_KEY = 'jingluo.install.lastBuild'

/** 结果只用于日志与测试断言；调用方不需要分支处理。 */
export type InstallUpgradeOutcome =
  | 'skipped-no-identity'
  | 'skipped-same-build'
  | 'storage-read-failed'
  | 'recorded'
  | 'marker-write-failed'
  | 'cleared'
  | 'cleanup-failed'

export const clearSessionOnInstallUpgrade = async (
  container: RootContainer,
  installIdentity: string,
): Promise<InstallUpgradeOutcome> => {
  const current = installIdentity.trim()
  if (current === '') {
    // 拿不到版本（Web / 测试宿主）就整体跳过：绝不拿「读不到版本」去猜着登出
    return 'skipped-no-identity'
  }
  const secureStore = container.ports.secureStore
  const service: AccountsService = container.features.accounts.service
  let failure: InstallUpgradeOutcome = 'storage-read-failed'
  try {
    return await service.prepareInstallSession(async (clearCredentials): Promise<InstallUpgradeOutcome> => {
      const previous = await secureStore.get(INSTALL_BUILD_KEY)
      if (previous === current) {
        return 'skipped-same-build'
      }

      failure = 'cleanup-failed'
      const hadCredentials = await clearCredentials()
      failure = 'marker-write-failed'
      await secureStore.set(INSTALL_BUILD_KEY, current)
      return hadCredentials ? 'cleared' : 'recorded'
    })
  } catch (error) {
    console.warn(`[install] 账号凭据升级未完成（${failure}）`, error)
    return failure
  }
}

/**
 * 壳的四个状态。注意 `recovery` 同时覆盖「迁移失败」与「只读安全模式」：
 * 两者**渲染同一个恢复入口**，区别只在 `bootstrap.phase` 与 `bootstrap.recoveryOptions`
 * （一个能重试、一个只能导出），界面按那份事实展示，不再自己编第三种分支。
 */
export const SHELL_STATES = ['loading', 'ready', 'recovery', 'unavailable'] as const
export type ShellState = (typeof SHELL_STATES)[number]

export type ShellFailure = {
  /** 机器可读的原因码（`missing-port` / `unknown-platform` / 钩子抛错的 code …） */
  readonly code: string
  /** 给人看的一句话；界面上要原样展示，不许换成「加载失败，请重试」。 */
  readonly message: string
}

export type ShellResult = {
  readonly state: ShellState
  /** 启动拦截的完整结论；`unavailable` 时没有（装配就没成功，谈不上判定）。 */
  readonly bootstrap: BootstrapOutcome | null
  /** 装配成功的容器；`unavailable` 时为 null。调用方负责在 destroy 时 dispose。 */
  readonly container: RootContainer | null
  /** 走到过的全部阶段（含 `checking`），诊断与测试都用它。 */
  readonly phases: readonly BootPhase[]
  readonly failure: ShellFailure | null
}

/** 启动环境加载器：P4 在这里返回真实端口；本包缺省实现是 {@link unavailableEnvironment}。 */
export type ShellEnvironmentLoader = () => Promise<RootEnvironment>

/**
 * 缺省加载器：**抛错**。整个 P4 之前移动端壳没有真端口实现，与其返回一份假端口让启动「看起来成功」，
 * 不如让壳如实显示「本机装配失败」。
 */
export const unavailableEnvironment: ShellEnvironmentLoader = async () => {
  throw new Error(
    '移动端真端口实现未接入（P4）：需要 expo-sqlite 的 SourcePort/TargetPort、SecureStore、FileSystem 等'
  )
}

const errorCode = (error: unknown): string => {
  const code = (error as { code?: unknown } | null)?.code
  if (typeof code === 'string' && code.length > 0) {
    return code
  }
  // TypeError 基本都是装配层的契约错误（缺端口 / 未知平台），单列一个码便于界面对症说话。
  if (error instanceof TypeError) {
    return 'assembly-contract'
  }
  return 'unknown'
}

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/**
 * 跑一次启动。
 *
 * 三条不可退让的口径（每一条都有对应的负向对照在 w9-05 的测试里）：
 *   · 装配失败 → `unavailable`，**不重试、不降级**；
 *   · 迁移失败 → `recovery`，**不自动重跑迁移、不清库**（本文件根本没有那两条语句）；
 *   · `normal` 之外的四态一律给恢复入口，不进应用。
 */
export const startShell = async (
  load: ShellEnvironmentLoader = unavailableEnvironment,
  hooks: BootstrapHooks = {},
): Promise<ShellResult> => {
  const phases: BootPhase[] = []
  const onPhase = (phase: BootPhase): void => {
    phases.push(phase)
    hooks.onPhase?.(phase)
  }

  let container: RootContainer
  try {
    container = composeRoot(await load())
  } catch (error) {
    // 失败关闭：没有容器就没有用例，界面只能拿到「为什么不可用」。
    return {
      state: 'unavailable',
      bootstrap: null,
      container: null,
      phases,
      failure: { code: errorCode(error), message: errorMessage(error) },
    }
  }

  let bootstrap: BootstrapOutcome
  try {
    bootstrap = await runBootstrap(container, {
      onPhase,
      ...(hooks.initializeEmptyDatabase === undefined
        ? {}
        : { initializeEmptyDatabase: hooks.initializeEmptyDatabase }),
    })
  } catch (error) {
    // runBootstrap 本身不抛（读不出来也落成 state-unknown）；能抛的只有调用方塞进来的钩子。
    // 钩子炸了同样不许「当作正常启动」：给恢复入口，并保留已经装好的容器供用户导出。
    return {
      state: 'recovery',
      bootstrap: null,
      container,
      phases,
      failure: { code: errorCode(error), message: errorMessage(error) },
    }
  }

  /**
   * 覆盖更新后清登录态**不在这里做**：`startShell` 在生产里是 fallback（`app/_layout.tsx`
   * 的 `typeof runStartupSequence === 'function'` 恒真，永远走另一支），把登录态清理挂在这条
   * 死路径上等于没做——真机上表现就是「装完账号还在」。
   * 真正的调用点在生产活路径：`_layout.tsx` 拿到 `ready` 之后、恢复会话之前调
   * `clearSessionOnInstallUpgrade()`。
   */
  return {
    state: bootstrap.phase === 'normal' ? 'ready' : 'recovery',
    bootstrap,
    container,
    phases,
    failure: null,
  }
}
