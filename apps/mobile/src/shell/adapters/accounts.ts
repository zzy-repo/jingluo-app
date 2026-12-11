/**
 * F01 accounts 的薄适配器：将宿主 `SecureStorePort` + `NetworkPort` 桥接到 `@jingluo/account`。
 *
 * 链路：
 *   - `SecureStorePort` → `createSecureSessionStore`（UTF-8 2KiB 校验 + LRU 索引 + 双槽隔离）
 *   - `NetworkPort` → `HttpClientPort` → `createAuthenticatedTransport`（双通道鉴权 + 401 单飞刷新 + onSessionLost）
 *   - `createSub2ApiAuthGateway` → `createAccountsService`（原子 epoch 状态机 + `AuthSessionProvider`）
 */
import {
  createAccountsService,
  createAuthenticatedTransport,
  createSecureSessionStore,
  createSub2ApiAuthGateway,
  type AccountCachePort,
  type AccountsService,
  type AuthSessionProvider,
  type AuthenticatedTransport,
  type ClockPort,
  type HttpClientPort,
  type HttpOutcome,
  type HttpRequest,
  type SecureKvPort,
  type SessionStorePort,
  type Sub2ApiAuthGateway,
} from '@jingluo/account'
import { isNetworkError, type NetworkPort } from '../../../../../src/services/net/port.js'
import type { SecureStorePort } from '@jingluo/contracts/security'
import {
  AccountScopeError,
  assertScopeMatch,
  createAccountScopeGuard,
  normalizeScopeId,
  type AccountSwitchHooks,
  type AccountSwitchResult,
  type ScopeStorageView,
} from '../accountScopeGuard.js'
import { SHELL_DEVICE_SCOPE_ID } from '../deletionTombstoneWiring.js'

const DEFAULT_CONSUME_TIMEOUTS = {
  read: 10_000,
  write: 15_000,
  redeem: 30_000,
} as const

const hasContentTypeHeader = (headers: Readonly<Record<string, string>>): boolean => {
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === 'content-type') {
      return true
    }
  }
  return false
}

const parseErrorBody = (bodyText: string | undefined): unknown => {
  if (bodyText === undefined || bodyText.trim() === '') {
    return null
  }
  try {
    return JSON.parse(bodyText)
  } catch {
    return bodyText
  }
}

/** 将 `NetworkPort` 适配为 `@jingluo/account` / `@jingluo/billing` 的 `HttpClientPort`。 */
export const createNetworkHttpClient = (network: NetworkPort): HttpClientPort => ({
  async requestJson(req: HttpRequest): Promise<HttpOutcome> {
    if (req.signal?.cancelled) {
      return { kind: 'aborted' }
    }

    const headers: Record<string, string> = { ...(req.headers ?? {}) }
    let body: string | undefined
    if (req.body !== undefined) {
      body = typeof req.body === 'string' ? req.body : JSON.stringify(req.body)
      if (!hasContentTypeHeader(headers)) {
        headers['Content-Type'] = 'application/json'
      }
    }

    let controller: AbortController | undefined
    let unsubscribeCancel: (() => void) | undefined
    if (req.signal !== undefined && typeof AbortController !== 'undefined') {
      controller = new AbortController()
      unsubscribeCancel = req.signal.onCancel(() => {
        controller?.abort()
      })
    }

    try {
      const res = await network.fetchJson<unknown>(
        {
          url: req.url,
          method: req.method,
          headers,
          ...(body === undefined ? {} : { body }),
          timeoutMs: req.timeoutMs,
        },
        controller === undefined ? undefined : { signal: controller.signal },
      )
      return {
        kind: 'response',
        response: {
          status: res.status,
          headers: res.headers,
          body: res.data,
        },
      }
    } catch (error) {
      if (isNetworkError(error)) {
        if (error.kind === 'http-status') {
          return {
            kind: 'response',
            response: {
              status: error.status ?? 500,
              headers: error.headers ?? {},
              body: parseErrorBody(error.bodyText),
            },
          }
        }
        if (error.kind === 'timeout') {
          return { kind: 'timeout' }
        }
        if (error.kind === 'aborted') {
          return { kind: 'aborted' }
        }
        if (error.kind === 'protocol') {
          return { kind: 'protocol' }
        }
        return { kind: 'network' }
      }
      return { kind: 'network' }
    } finally {
      unsubscribeCancel?.()
    }
  },
})

/** 将 `SecureStorePort` 适配为 `SecureKvPort`，并归一键名字符以兼容 `expo-secure-store`。 */
export const createSecureKvFromPort = (secureStore: SecureStorePort): SecureKvPort => {
  const sanitizeKey = (key: string): string => key.replace(/[^A-Za-z0-9._-]/g, '.')
  return {
    get: (key) => secureStore.get(sanitizeKey(key)),
    set: (key, value) => secureStore.set(sanitizeKey(key), value),
    remove: (key) => secureStore.remove(sanitizeKey(key)),
  }
}

/** P0-06：装配层交给本适配器的 scope 句柄与视图（暂存区 / 快照索引 / 恢复点目录 / 内容寻址仓 scope 根）。 */
export type MobileAccountScopeStorage = {
  close(scopeId: string): void
  open(scopeId: string): void
  inspect(scopeId: string): ScopeStorageView
}

/** 一次 scope 切换的记录（诊断 / 测试用）。 */
export type AccountScopeSwitchRecord = {
  readonly atMs: number
  readonly reason: 'login' | 'restore' | 'logout'
  readonly result: AccountSwitchResult
}

export interface MobileAccountsBundleInput {
  readonly network: NetworkPort
  readonly secureStore: SecureStorePort
  readonly baseUrl: string
  readonly clock?: ClockPort
  readonly timeouts?: {
    readonly read: number
    readonly write: number
    readonly redeem: number
  }
  readonly store?: SessionStorePort
  readonly cache?: AccountCachePort
  /** 登出或切号时触发的账务缓存清理钩子（默认由 productionAssembly 接入 SQLite BillingStoragePort） */
  readonly onClearAccountCache?: (accountId: string) => Promise<void>
  readonly onSessionLost?: () => void
  readonly sleep?: (ms: number) => Promise<void>
  /** P0-06：scope 句柄/视图端口（不给就不校验）。 */
  readonly scopeStorage?: MobileAccountScopeStorage
  /** S06：生产装配 = `true`：缺 `scopeStorage` 直接装配失败（失败关闭，不许「切号不校验」的半切）。 */
  readonly requireScopeStorage?: boolean
}

export interface MobileAccountsBundle {
  readonly service: AccountsService
  readonly gateway: Sub2ApiAuthGateway
  readonly transport: AuthenticatedTransport
  readonly sessionProvider: AuthSessionProvider
  readonly store: SessionStorePort
  readonly cache: AccountCachePort
  readonly readAccessToken: () => string | null
  readonly readAccountId: () => string | null
  /** 当前活动 scope（没有会话 = 游客作用域 `default`，不是某个具体账号）。 */
  readonly readScopeId: () => string
  readonly lastScopeSwitch: () => AccountScopeSwitchRecord | null
}

export const createMobileAccountsBundle = (
  input: MobileAccountsBundleInput,
): MobileAccountsBundle => {
  const clock: ClockPort = input.clock ?? { nowMs: () => Date.now() }
  if (input.requireScopeStorage === true && input.scopeStorage === undefined) {
    throw new AccountScopeError(
      'scope-verification-missing',
      '未注入 scopeStorage 端口（scope 句柄的关闭/打开/校验）：拒绝在「切号不校验」的状态下装配账号层',
    )
  }
  const http = createNetworkHttpClient(input.network)
  const rawStore: SessionStorePort =
    input.store ?? createSecureSessionStore(createSecureKvFromPort(input.secureStore))

  /** 活动 scope 的唯一真源：`null` = 没有会话 ⇒ 游客作用域。 */
  let activeAccountId: string | null = null
  let lastSwitch: AccountScopeSwitchRecord | null = null
  const scopeHooks: AccountSwitchHooks = {
    // 在途请求的防串由 `@jingluo/account` 的 epoch 状态机负责（旧代结果一律丢弃），这里没有额外任务可取消
    cancelInFlight: () => 0,
    ...(input.scopeStorage === undefined
      ? {}
      : {
          closeScopeHandles: (scopeId: string): void => input.scopeStorage?.close(scopeId),
          openScopeHandles: (scopeId: string): void => input.scopeStorage?.open(scopeId),
          inspectScope: (scopeId: string): ScopeStorageView => {
            const storage = input.scopeStorage
            if (storage === undefined) {
              throw new Error('scope storage disappeared mid-switch')
            }
            return storage.inspect(scopeId)
          },
        }),
  }
  /**
   * 守卫的初始 scope 也钉成设备 scope：否则守卫内部 active 会从 `'default'` 起步，
   * 而数据恒在 `device-global` —— 隔离校验（`inspect`）校验的会是另一个分区，看着在管、其实空转。
   */
  const scopeGuard = createAccountScopeGuard(scopeHooks, SHELL_DEVICE_SCOPE_ID)
  /**
   * 本机数据的作用域：**恒为设备本机 scope（`device-global`），不随登录账号变化**。
   *
   * 用户口径（2026-12-04）：「数据存本机，不管登录哪个账号，数据都归给当前账号。」
   * 落到实现就是：本机库里的会话 / 附件 / 备份属于**这台设备**，不属于某个账号 id。
   *
   * 改之前这里是 `normalizeScopeId(activeAccountId) ?? GUEST_SCOPE_ID`，于是登录那一刻作用域
   * 从 `default` 跳到账号 id：
   *   · 主库会话没有 scope 列，归属只认 `account_object_ownership`。旧数据迁移时登记的是
   *     `device-global`，换成账号 id 之后一条都匹配不上 ⇒ 会话列表全空（用户报的「登录后数据没了」）；
   *   · 备份目录 / 恢复点索引都按 scopeKey 分区，同一份手动备份落到另一个分区 ⇒ 列表里也看不到。
   * 而 `claim()` 的契约是「同一个对象换成另一个 scope 登记 = 抛错（不改归属）」，所以
   * 「登录时把归属改到账号」这条路走不通 —— 只能让 scope 本身不跟着账号走。
   */
  const currentScope = (): string => SHELL_DEVICE_SCOPE_ID

  /**
   * 活动 scope 的**唯一切换点**（登录 / 恢复会话 / 注销 / 会话失效都走这里）。失败 ⇒ 切换不生效。
   *
   * 同 scope 再 apply（刷新 token 后的 `writeSession`、`readSession` 的复核、同一账号重复登录）
   * 走的是同一条路径，**不再早退**：守卫在 `prev === to` 时本来就不会关旧句柄
   * （`mustReopen = prevScope !== null && prevScope !== to` 为 false），所以「再 apply 一次」的
   * 契约结果就是四步 `cancel-in-flight → open-handles → clear-memory → verify-isolation`，
   * 一步不少、也不多一步 `close-handles`。
   *
   * 为什么不能早退：`lastScopeSwitch()` 是切号现场的唯一诊断出口（`@jingluo/account` 的 epoch
   * 状态机只防旧代结果，不留 scope 切换的步骤痕迹）。早退会让这条记录丢掉，只留下上一次跨
   * scope 的现场 —— 用户报「切完号数据串了」时就无从复核「这一次到底有没有校验过新视图」。
   *
   * 语义边界：**scope 本身不变**（守卫的 active 与 `activeAccountId` 都停在原处，绝不因为一次
   * 同 scope apply 就换人），**也不关任何句柄**；只有句柄 `open`（重算同一个 scope 的句柄，
   * 纯内存且幂等）与视图校验（`inspect`）会真的跑。若布局本身违反了隔离（共享暂存区 / 共享
   * 索引键 / 原件仓重叠），同 scope 这里会像跨 scope 一样**如实失败**——这是失败关闭，不要吞。
   */
  const applyScope = (next: string | null, reason: AccountScopeSwitchRecord['reason']): AccountScopeSwitchRecord => {
    /**
     * 切号 target **恒为设备 scope**：本机数据不随账号迁移（用户口径「数据存本机，登录哪个账号都归当前账号」），
     * 所以每一次 apply 都是「同 scope 再 apply」——守卫不会关旧句柄，`close-handles` 永不发生，
     * `inspect` 校验的就是真的在用的那个分区。`next` 只用来更新 `activeAccountId`（会话键位用）。
     */
    const target = SHELL_DEVICE_SCOPE_ID
    const result = scopeGuard.switchTo(target, input.scopeStorage === undefined ? {} : { requireVerification: true })
    if (result.ok) {
      activeAccountId = normalizeScopeId(next)
    }
    const record: AccountScopeSwitchRecord = { atMs: clock.nowMs(), reason, result }
    lastSwitch = record
    return record
  }

  const store: SessionStorePort = {
    readSession: async (accountId) => {
      const session = await rawStore.readSession(accountId)
      if (session !== null) {
        // 读回来的会话必须就是请求的那个账号：键位串了 / 存档被改过时拒绝，别让活动 scope 悄悄换人
        assertScopeMatch(accountId, session.identity.accountId, `readSession(${accountId})`)
        const record = applyScope(session.identity.accountId, 'restore')
        if (!record.result.ok) {
          throw new AccountScopeError(
            record.result.code,
            `readSession(${accountId}) blocked by account scope guard: ${record.result.detail}`,
          )
        }
      }
      return session
    },
    writeSession: async (session) => {
      const accountId = normalizeScopeId(session.identity.accountId)
      if (accountId === null) {
        throw new AccountScopeError('scope-unknown', 'writeSession: session identity has no usable accountId')
      }
      // 先落盘再切 scope：写失败就什么都不变；切不过去就撤销刚写下的会话（整次登录不生效）
      await rawStore.writeSession(session)
      const record = applyScope(accountId, 'login')
      if (!record.result.ok) {
        await rawStore.dropSession(accountId).catch(() => undefined)
        throw new AccountScopeError(
          record.result.code,
          `writeSession(${accountId}) blocked by account scope guard: ${record.result.detail}`,
        )
      }
    },
    dropSession: async (accountId) => {
      await rawStore.dropSession(accountId)
      if (normalizeScopeId(accountId) === activeAccountId) {
        // 注销必须把活动 scope 收回游客区；守卫失败也不许停在已注销账号上
        const record = applyScope(null, 'logout')
        if (!record.result.ok) {
          activeAccountId = null
        }
      }
    },
    readModelKey: (accountId) => rawStore.readModelKey(accountId),
    writeModelKey: (accountId, key) => rawStore.writeModelKey(accountId, key),
    listAccountIds: () => rawStore.listAccountIds(),
  }
  const cache: AccountCachePort = input.cache ?? {
    async clearAccount(accountId: string): Promise<number> {
      if (input.onClearAccountCache !== undefined) {
        await input.onClearAccountCache(accountId)
        return 1
      }
      return 0
    },
    async clearAll(): Promise<number> {
      return 0
    },
  }

  let serviceRef: AccountsService | null = null
  const lazySessionProvider: AuthSessionProvider = {
    getAccountId: () => serviceRef?.sessionProvider.getAccountId() ?? null,
    getAccessToken: () => serviceRef?.sessionProvider.getAccessToken() ?? null,
    getRefreshToken: () => serviceRef?.sessionProvider.getRefreshToken() ?? null,
    getModelApiKey: () =>
      serviceRef === null ? Promise.resolve(null) : serviceRef.sessionProvider.getModelApiKey(),
    refreshOnce: () =>
      serviceRef === null
        ? Promise.resolve({ status: 'rejected' })
        : serviceRef.sessionProvider.refreshOnce(),
    onSessionChanged: (listener) => {
      if (serviceRef === null) {
        throw new Error('AccountsService has not been initialized yet')
      }
      return serviceRef.sessionProvider.onSessionChanged(listener)
    },
  }

  const transport = createAuthenticatedTransport({
    http,
    session: lazySessionProvider,
    baseUrl: input.baseUrl,
    timeouts: input.timeouts ?? DEFAULT_CONSUME_TIMEOUTS,
    onSessionLost: () => {
      void serviceRef?.handleSessionLost()
      input.onSessionLost?.()
    },
    ...(input.sleep === undefined ? {} : { sleep: input.sleep }),
  })

  const gateway = createSub2ApiAuthGateway({
    transport,
    clock,
  })

  const service = createAccountsService({
    gateway,
    store,
    cache,
  })
  serviceRef = service

  return {
    service,
    gateway,
    transport,
    sessionProvider: service.sessionProvider,
    store,
    cache,
    readAccessToken: () => service.sessionProvider.getAccessToken(),
    readAccountId: () => service.sessionProvider.getAccountId(),
    readScopeId: () => currentScope(),
    lastScopeSwitch: () => lastSwitch,
  }
}
