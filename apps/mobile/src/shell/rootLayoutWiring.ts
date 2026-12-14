/**
 * 根布局（`app/_layout.tsx`）的启动装配 —— **壳装配层**，不是视图、不是路由。
 *
 * 与 `sessionsScreenWiring.ts`（`createSessionsPortsFromContainer`）同一个解法，只是对象换成
 * 根布局这一侧的三件事：
 *   1. **启动恢复端口**（`registerChatRecoveryPort`）—— 它要的是「一个能跑
 *      `recoverInterruptedReplies` 的函数」，而 `recoverInterruptedReplies` 需要
 *      `features.sessions.store` + `ports.clock.now()`；
 *   2. **冷启动会话恢复**（`restoreAccountSession`）—— 需要 `features.accounts.service` +
 *      `ports.features.accounts.store`；
 *   3. **外观偏好冷启动读回**（`attachSettingsPersistence`）—— 需要 `ports.features.settings.store`。
 *
 * 为什么搬出来（Issue #18 的 UI-ROUTE-NO-STORE）：这三件事原先都在根布局里直接取
 * `container.ports.features.*` / `environment.ports.features.*`，门禁逐行报红，
 * 而它们的语义是**装配**（「从复合根取 store 并构造能力」），不是**渲染**。
 * 路由只该做一件事：调装配函数拿到结果，然后渲染。
 *
 * 逻辑一字未改 —— 连时钟来源都保持原样（恢复用 `ports.clock.now()` 注入，
 * 会话恢复用 `Date.now()`），这样 `_layout.tsx` 的启动序列（端口装配 → 加载 → 首屏）与改前一致。
 * 本文件不 import react / react-native / expo：它只认识两个装配产物（`RootEnvironment` /
 * `RootContainer`）与 presentation 侧的用例入口。
 */
import { restoreAccountSession } from '../presentation/accounts/sessionRestore.js'
import type { SessionRestoreOutcome, SessionVerify } from '../presentation/accounts/sessionRestore.js'
import { recoverInterruptedReplies } from '../presentation/chat/chatScreenWiring.js'
import { attachSettingsPersistence, flushSettingsPersistence, themePersistenceForPlatform } from '../presentation/settings/settingsStore.js'
import { seedReplyFixture } from '../dev/replyFixture.js'
import { createCancelScope } from '@jingluo/account'
import type { AccountErrorBody, CancelSignal } from '@jingluo/account'

import { verifyStartupSessionReadiness } from '../bootstrap/startupSequence.js'
import { clearSessionOnInstallUpgrade } from './bootController.js'
import type { RootContainer, RootEnvironment } from './composeRoot.js'
import type { ChatRecoveryPort } from './startupRecovery.js'
import { tagBootStageError } from './startupStageError.js'

/**
 * 启动恢复端口：**未装配环境**版本。
 *
 * `createProductionHostLoader` 在 `composeRoot` 之前就能拿到 `environment`（driver 已开、schema 已建），
 * 所以这一版用环境里的同一份 `sessions.store` 先注册一次，避免「装配前一律 not-wired」。
 * 容器装出来之后由 {@link createChatRecoveryPortFromContainer} 覆盖。
 */
export const createChatRecoveryPortFromEnvironment = (environment: RootEnvironment): ChatRecoveryPort => {
  const store = environment.ports.features.sessions.store
  return () =>
    recoverInterruptedReplies({
      store,
      now: () => environment.ports.clock.now(),
    })
}

/** 启动恢复端口：**容器**版本（装配完成后覆盖上面那一版，用的是同一个 store 实例）。 */
export const createChatRecoveryPortFromContainer = (container: RootContainer): ChatRecoveryPort => {
  const store = container.ports.features.sessions.store
  return () =>
    recoverInterruptedReplies({
      store,
      now: () => container.ports.clock.now(),
    })
}

/**
 * Issue #77 / #78 的**验证夹具**播种（默认关闭）。
 *
 * 为什么放在 shell 而不是直接写在 `app/_layout.tsx`：路由文件不许出现 `ports.features`
 *（门禁 `UI-ROUTE-NO-STORE`）。这里做的是「把环境的仓储交给夹具」，与上面两个恢复端口同一套写法；
 * 场景变量没开时 `seedReplyFixture` 直接返回空数组，生产路径一行都不执行。
 */
export const applyReplyFixture = async (environment: RootEnvironment): Promise<readonly string[]> =>
  seedReplyFixture(environment.ports.features.sessions.store)

/**
 * 冷启动会话恢复：SecureStore → 账号快照 + 内存 token。过期则刷新，被拒则回 `expired`
 * （由调用方提示「登录已过期，请重新登录」）。`nowMs` 与原实现一致取 `Date.now()`。
 *
 * **Issue #152**：恢复完还要问服务端一次（`GET /api/v1/user/profile`，即网关的 `fetchProfile`）。
 * 本地校验只看「格式完整 + `expiresAtMs` 没到」，服务端吊销 / 踢下线 / 封禁时这两项都成立，
 * 于是坏会话会被当成好会话继续用 —— 判定必须由服务端给。
 * 401（网关归一成 `kind: 'noSession'`）→ `rejected`；断网 / 5xx / 超时 → `transient`（不降级）。
 */
const prewarmSubscribedContainers = new WeakSet<object>()

const attachModelDirectoryPrewarm = (container: RootContainer): void => {
  const prewarmDir = (container as { ports?: { readManagedModelDirectory?: () => Promise<unknown> } }).ports
    ?.readManagedModelDirectory
  if (typeof prewarmDir !== 'function') return
  const service = container.features.accounts.service
  if (!prewarmSubscribedContainers.has(container as unknown as object) && typeof service.subscribe === 'function') {
    prewarmSubscribedContainers.add(container as unknown as object)
    let lastEpoch = service.getSnapshot().epoch
    service.subscribe((snap) => {
      if (snap.identity !== null && snap.epoch !== lastEpoch) {
        lastEpoch = snap.epoch
        void prewarmDir().catch(() => undefined)
      }
    })
  }
  if (service.getSnapshot().identity !== null) {
    void prewarmDir().catch(() => undefined)
  }
}

export const restoreAccountSessionFromContainer = async (
  container: RootContainer,
  installIdentity?: string,
): Promise<SessionRestoreOutcome> => {
  if (installIdentity !== undefined) {
    const upgrade = await clearSessionOnInstallUpgrade(container, installIdentity)
    if (upgrade !== 'skipped-no-identity' && upgrade !== 'skipped-same-build') {
      return { status: 'none' }
    }
  }
  const service = container.features.accounts.service
  let restoredEpoch: number | undefined
  let signedOutEpoch: number | undefined
  const outcome = await restoreAccountSession({
    service: {
      ...service,
      async restoreLastSession() {
        const result = await service.restoreLastSession()
        if (result.ok) restoredEpoch = result.snapshot.epoch
        return result
      },
      async logout() {
        const snapshot = service.getSnapshot()
        if (snapshot.epoch !== restoredEpoch) return snapshot
        const signedOut = await service.logout()
        signedOutEpoch = signedOut.epoch
        return signedOut
      },
    },
    nowMs: () => Date.now(),
    verify: createSessionVerify(container),
  })
  const expectedEpoch = outcome.status === 'expired' ? signedOutEpoch : restoredEpoch
  const finalOutcome = service.getSnapshot().epoch === expectedEpoch ? outcome : { status: 'none' as const }
  // 壳层启动恢复与后续交互登录完成后后台静默预热托管模型 API Key 与 /v1/models 目录，且不干扰无壳层单测容器
  attachModelDirectoryPrewarm(container)
  return finalOutcome
}

/** `fetchProfile` 的结构化判定：网关的扩展方法不在 `AccountGateway` 四方法契约里，运行时认形状 */
type ProfileVerifyingGateway = {
  readonly fetchProfile: (signal: CancelSignal) => Promise<
    | { readonly kind: 'ok'; readonly value: unknown }
    | { readonly kind: 'cancelled' }
    | { readonly kind: 'failed'; readonly error: AccountErrorBody }
  >
}

const isProfileVerifyingGateway = (candidate: unknown): candidate is ProfileVerifyingGateway =>
  typeof candidate === 'object' &&
  candidate !== null &&
  typeof (candidate as { fetchProfile?: unknown }).fetchProfile === 'function'

/**
 * 恢复验证端口：把网关的 `fetchProfile` 结果翻成三态裁决。
 *
 * 只把「服务端明确说这份凭据不行」认成 `rejected`；其余一律 `transient` ——
 * 降级写成「永远降级」同样致命（一次断网就把所有用户踢下线）。
 */
const createSessionVerify = (container: RootContainer): SessionVerify => async () => {
  const gateway: unknown = container.features.accounts.gateway
  if (!isProfileVerifyingGateway(gateway)) {
    // 没接扩展网关：没有可信的裁决来源，按「没问到」处理（不降级，也不谎称验过）
    return { kind: 'transient' }
  }
  const outcome = await gateway.fetchProfile(createCancelScope())
  if (outcome.kind === 'ok') {
    return { kind: 'accepted' }
  }
  if (outcome.kind === 'cancelled') {
    return { kind: 'transient' }
  }
  const status = outcome.error.status
  if (outcome.error.kind === 'noSession' || status === 401) {
    // 降级不等于吞异常：判定理由要在开发者侧留痕（不带 token 明文）
    console.warn(
      `[auth] 服务端拒绝了本机会话（${String(status ?? 401)} ${outcome.error.kind}），回落未登录：${outcome.error.i18nKey}`,
    )
    return { kind: 'rejected' }
  }
  console.warn(`[auth] 会话校验暂时失败（${outcome.error.kind}），带旧会话进应用：${outcome.error.i18nKey}`)
  return { kind: 'transient' }
}

/**
 * 外观偏好冷启动读回：`attachSettingsPersistence` 本身幂等（同一端口只订一次、只读回一次），
 * 读失败由调用方决定要不要吞掉（根布局是 `.catch(() => undefined)`，保持缺省）。
 */
export const hydrateSettingsPersistenceFromContainer = (container: RootContainer): Promise<void> =>
  attachSettingsPersistence(container.ports.features.settings.store, themePersistenceForPlatform(container.platform))

type BackgroundPersistenceFlusher = () => Promise<void>
let registeredWalCheckpointer: BackgroundPersistenceFlusher | null = null

export const registerWalCheckpointer = (flusher: BackgroundPersistenceFlusher | null): void => {
  registeredWalCheckpointer = flusher
}

/**
 * Flush in-flight streaming checkpoints first, then passively checkpoint SQLite WAL back into `jingluo-main.db`
 * so Huawei PowerGenie / HarmonyOS background kills or Huawei Phone Clone copies never lose recent turns.
 */
export const flushBackgroundPersistenceFromContainer = async (
  container: RootContainer | null | undefined,
): Promise<void> => {
  try {
    await container?.ports.features.chat.registry.flushCheckpoints?.()
  } catch {
    // Non-fatal: continue to WAL checkpoint even if no round flusher or round already settled.
  }
  try {
    await flushSettingsPersistence()
  } catch {
    // Settings persistence queue handles its own error capture; continue to WAL checkpoint.
  }
  try {
    await registeredWalCheckpointer?.()
  } catch {
    // Passive WAL checkpoint is best-effort and must never crash lifecycle transitions.
  }
}

/**
 * Pre-verify primary session repository readability inside `openSelectedWorkspace.primary()`
 * so an unreadable primary DB triggers isolated recovery fallback (preserving the primary DB untouched)
 * instead of escaping later in `verifyReady` and locking the user on an unavailable read-only shell.
 */
export const verifyPrimaryEnvironmentSessionReadiness = async (
  environment: RootEnvironment,
  expectedSessionIds: readonly string[] = [],
): Promise<void> => {
  const store = environment.ports.features.sessions.store
  const sessionsPort = {
    list: async () => {
      try {
        return { ok: true as const, value: await store.loadSessionSummaries() }
      } catch (error) {
        return {
          ok: false as const,
          error: {
            code: 'session-list-unreadable',
            message: error instanceof Error ? error.message : String(error),
          },
        } as never
      }
    },
    open: async (id: string) => {
      try {
        const loaded = await store.loadSession(id)
        if (loaded === null || loaded === undefined) {
          return {
            ok: false as const,
            error: { code: 'session-not-found' as const, message: id },
          } as never
        }
        return { ok: true as const, value: loaded as never }
      } catch (error) {
        return {
          ok: false as const,
          error: {
            code: 'corrupt-payload' as const,
            message: error instanceof Error ? error.message : String(error),
          },
        } as never
      }
    },
  }
  const probeReadable = async (sessionId: string): Promise<boolean> => {
    const pagedStore = store as typeof store & {
      loadRecentHistoryPage?: (id: string, limit: number) => Promise<unknown>
    }
    if (typeof pagedStore.loadRecentHistoryPage === 'function') {
      const page = await pagedStore.loadRecentHistoryPage(sessionId, 1)
      if (page !== undefined) return true
    }
    const loaded = await store.loadSession(sessionId)
    return loaded !== null && loaded !== undefined
  }
  try {
    await verifyStartupSessionReadiness(
      sessionsPort,
      null,
      expectedSessionIds,
      store.loadStartupSessionSample,
      probeReadable,
    )
  } catch (error) {
    const rawMsg = error instanceof Error ? error.message : String(error)
    const knownCode =
      rawMsg === 'startup-session-list-unreadable' ||
      rawMsg === 'startup-session-unreadable' ||
      rawMsg === 'startup-migrated-sessions-missing'
        ? rawMsg
        : 'startup-data-unreadable'
    throw tagBootStageError(error, knownCode, 'verify-ready')
  }
}

export const flushBackgroundPersistenceFromEnvironment = async (
  environment: RootEnvironment | null | undefined,
): Promise<void> => {
  try {
    await environment?.ports.features.chat.registry.flushCheckpoints?.()
  } catch {
    // Non-fatal: continue to passive WAL checkpoint.
  }
  try {
    await registeredWalCheckpointer?.()
  } catch {
    // Best-effort passive WAL checkpoint.
  }
}

