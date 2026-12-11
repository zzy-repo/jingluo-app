/**
 * 账号域核心服务（`createAccountsService`）。
 *
 * 协调状态机（`sessionMachine`）、安全存储（`SessionStorePort`）、账号缓存（`AccountCachePort`）
 * 与认证网关（`Sub2ApiAuthGateway`）：
 * - `logout()` / `handleSessionLost()` 同步递增 `epoch` 并清零 identity / token / modelKey 归属，
 *   确保 `sessionProvider.getAccountId()` 立刻为 `null`（杜绝跨账号串号与 P3 残留）。
 * - `sessionProvider.refreshOnce()` 内置单飞 + `isStaleEpoch` 防线，切号或登出后旧代刷新结果
 *   一律丢弃，绝不污染当前账号的快照或安全 KV。
 * - `sessionProvider.getModelApiKey()` 严格按当前 `accountId` 读取，登出态恒为 `null`，绝不回退 JWT。
 */
import type { Sub2ApiAuthGateway, GatewayOutcome } from './gateway/sub2apiAuthGateway.js'
import type { AccountCachePort, AuthSessionProvider, SessionStorePort } from './ports.js'
import {
  applyFailure,
  applyModelKey,
  applySignedIn,
  applySignedOut,
  applySwitchedIn,
  applyTokenRefresh,
  beginTransition,
  createInitialSnapshot,
  isStaleEpoch,
} from './pure/sessionMachine.js'
import { SessionPayloadTooLargeError } from './store/secureSessionStore.js'
import type {
  AccountErrorBody,
  AccountErrorKind,
  AccountResult,
  AuthTokens,
  LoginInput,
  RefreshOutcome,
  RegisterInput,
  SessionChangeEvent,
  SessionSnapshot,
  StoredSession,
  TokenSlot,
  TwoFactorInput,
} from './types.js'

export interface AccountsServiceDeps {
  readonly gateway: Pick<
    Sub2ApiAuthGateway,
    'login' | 'loginTwoFactor' | 'register' | 'refresh' | 'revokeAllSessions'
  >
  readonly store: SessionStorePort
  readonly cache: AccountCachePort
  readonly initialSnapshot?: SessionSnapshot
}

export interface AccountsService {
  readonly sessionProvider: AuthSessionProvider
  getSnapshot(): SessionSnapshot
  subscribe(listener: (snapshot: SessionSnapshot) => void): () => void
  prepareInstallSession<T>(prepare: (clearCredentials: () => Promise<boolean>) => Promise<T>): Promise<T>
  restoreLastSession(): Promise<AccountResult>
  login(input: LoginInput): Promise<AccountResult>
  loginTwoFactor(input: TwoFactorInput): Promise<AccountResult>
  register(input: RegisterInput): Promise<AccountResult>
  refresh(): Promise<AccountResult>
  logout(): Promise<SessionSnapshot>
  handleSessionLost(): Promise<SessionSnapshot>
  switchAccount(accountId: string): Promise<AccountResult>
  setModelKey(key: string | null): Promise<AccountResult>
  revokeAllSessions(): Promise<AccountResult>
}

const AUTH_REJECTED_KINDS: ReadonlySet<AccountErrorKind> = new Set([
  'invalidCredentials',
  'noSession',
  'accountSuspended',
  'noPermission',
])

const staleError: AccountErrorBody = {
  kind: 'staleResult',
  i18nKey: 'consumeErrUnknown',
}

const noSessionError: AccountErrorBody = {
  kind: 'noSession',
  i18nKey: 'consumeErrUnauthorized',
}

const notStoredError: AccountErrorBody = {
  kind: 'notStored',
  i18nKey: 'consumeErrUnauthorized',
}

const payloadTooLargeError: AccountErrorBody = {
  kind: 'payloadTooLarge',
  i18nKey: 'consumeErrBadRequest',
}

interface RefreshFlight {
  readonly epoch: number
  readonly promise: Promise<RefreshOutcome>
}

export const createAccountsService = (deps: AccountsServiceDeps): AccountsService => {
  let snapshot: SessionSnapshot = deps.initialSnapshot ?? createInitialSnapshot()
  const snapshotListeners = new Set<(next: SessionSnapshot) => void>()
  const sessionChangeListeners = new Set<(event: SessionChangeEvent) => void>()
  let activeRefreshFlight: RefreshFlight | null = null

  const emitSnapshot = (next: SessionSnapshot, eventType?: SessionChangeEvent['type']): void => {
    snapshot = next
    for (const listener of snapshotListeners) {
      listener(snapshot)
    }
    if (eventType) {
      const event: SessionChangeEvent = {
        type: eventType,
        epoch: snapshot.epoch,
        accountId: snapshot.identity?.accountId ?? null,
      }
      for (const listener of sessionChangeListeners) {
        listener(event)
      }
    }
  }

  let storeQueue: Promise<void> = Promise.resolve()
  let installPreparation: Promise<unknown> | undefined

  const isInstallSessionReady = async (): Promise<boolean> => {
    try {
      await installPreparation
      return true
    } catch {
      return false
    }
  }

  const serializeStore = <T>(op: () => Promise<T>): Promise<T> => {
    const run = storeQueue.then(op, op)
    storeQueue = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  /**
   * 串行化写入会话并在落盘前后双检 epoch：
   * 1. 写入前 epoch 已漂移 → 直接跳过写盘，返回 false；
   * 2. 写入期间被并发登出/切号（epoch 漂移且当前激活账号已不再是该 accountId）→ 立即回滚 dropSession，
   *    确保已登出账号的 refreshToken 绝不残留在安全存储中（S3）。
   */
  const writeSessionIfCurrent = (session: StoredSession, startEpoch: number): Promise<boolean> =>
    serializeStore(async () => {
      if (isStaleEpoch(snapshot, startEpoch)) {
        return false
      }
      await deps.store.writeSession(session)
      if (isStaleEpoch(snapshot, startEpoch)) {
        if (snapshot.identity?.accountId !== session.identity.accountId) {
          await deps.store.dropSession(session.identity.accountId)
        }
        return false
      }
      return true
    })

  const dropSessionSerialized = (accountId: string): Promise<void> =>
    serializeStore(() => deps.store.dropSession(accountId))

  const runAuthFlow = async (
    invoke: () => Promise<GatewayOutcome<AuthTokens>>,
  ): Promise<AccountResult> => {
    const prevAccountId = snapshot.identity?.accountId ?? null
    const transitioning = beginTransition(snapshot, 'authenticating')
    emitSnapshot(transitioning)
    const startEpoch = transitioning.epoch

    if (installPreparation !== undefined && !(await isInstallSessionReady())) {
      const failed = applyFailure(snapshot, startEpoch, staleError)
      if (failed.applied) {
        emitSnapshot(failed.snapshot)
      }
      return { ok: false, error: staleError }
    }
    if (isStaleEpoch(snapshot, startEpoch)) {
      return { ok: false, error: staleError }
    }

    const outcome = await invoke()
    if (isStaleEpoch(snapshot, startEpoch)) {
      return { ok: false, error: staleError }
    }

    if (outcome.kind === 'cancelled') {
      const failed = applyFailure(snapshot, startEpoch, staleError)
      if (failed.applied) {
        emitSnapshot(failed.snapshot)
      }
      return { ok: false, error: staleError }
    }

    if (outcome.kind === 'failed') {
      const failed = applyFailure(snapshot, startEpoch, outcome.error)
      if (failed.applied) {
        emitSnapshot(failed.snapshot)
      }
      return { ok: false, error: outcome.error }
    }

    const tokens = outcome.value
    const tokenSlot: TokenSlot = {
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      expiresAtMs: tokens.expiresAtMs,
    }

    try {
      const committed = await writeSessionIfCurrent(
        {
          identity: tokens.identity,
          token: tokenSlot,
        },
        startEpoch,
      )
      if (!committed) {
        return { ok: false, error: staleError }
      }
    } catch (err) {
      const errorBody =
        err instanceof SessionPayloadTooLargeError ? payloadTooLargeError : staleError
      const failed = applyFailure(snapshot, startEpoch, errorBody)
      if (failed.applied) {
        emitSnapshot(failed.snapshot)
      }
      return { ok: false, error: errorBody }
    }

    const storedModelKey = await deps.store.readModelKey(tokens.identity.accountId)
    if (isStaleEpoch(snapshot, startEpoch)) {
      return { ok: false, error: staleError }
    }

    if (prevAccountId !== null && prevAccountId !== tokens.identity.accountId) {
      await deps.cache.clearAccount(prevAccountId)
      if (isStaleEpoch(snapshot, startEpoch)) {
        return { ok: false, error: staleError }
      }
    }

    const applied = applySignedIn(snapshot, startEpoch, tokens, {
      ownerAccountId: tokens.identity.accountId,
      key: storedModelKey,
    })
    if (!applied.applied) {
      return { ok: false, error: staleError }
    }

    emitSnapshot(applied.snapshot, 'signedIn')
    return { ok: true, snapshot: applied.snapshot }
  }

  const signOutLocally = async (): Promise<SessionSnapshot> => {
    const prevAccountId = snapshot.identity?.accountId ?? null
    const signedOut = applySignedOut(snapshot)
    // 同步提交 signedOut 快照，确保 sessionProvider.getAccountId() 立即变为 null
    emitSnapshot(signedOut, 'signedOut')

    if (prevAccountId !== null) {
      await dropSessionSerialized(prevAccountId)
      await deps.cache.clearAccount(prevAccountId)
    }
    return signedOut
  }

  const refreshOnce = (): Promise<RefreshOutcome> => {
    if (activeRefreshFlight !== null && activeRefreshFlight.epoch === snapshot.epoch) {
      return activeRefreshFlight.promise
    }

    const startEpoch = snapshot.epoch
    const currentIdentity = snapshot.identity
    const refreshToken = snapshot.token?.refreshToken ?? null
    if (currentIdentity === null || refreshToken === null) {
      return Promise.resolve({ status: 'rejected' })
    }

    const execute = async (): Promise<RefreshOutcome> => {
      const outcome = await deps.gateway.refresh(refreshToken)

      // 关键防线（Review Focus #3）：写回存储与快照前必须校验 epoch 未漂移
      if (isStaleEpoch(snapshot, startEpoch)) {
        return { status: 'transient' }
      }

      if (outcome.kind === 'cancelled') {
        return { status: 'transient' }
      }

      if (outcome.kind === 'failed') {
        if (AUTH_REJECTED_KINDS.has(outcome.error.kind)) {
          return { status: 'rejected' }
        }
        return { status: 'transient' }
      }

      const nextToken: TokenSlot = {
        accessToken: outcome.value.accessToken,
        refreshToken: outcome.value.refreshToken ?? refreshToken,
        expiresAtMs: outcome.value.expiresAtMs,
      }

      try {
        const committed = await writeSessionIfCurrent(
          {
            identity: currentIdentity,
            token: nextToken,
          },
          startEpoch,
        )
        if (!committed) {
          return { status: 'transient' }
        }
      } catch {
        return { status: 'transient' }
      }

      const applied = applyTokenRefresh(snapshot, startEpoch, nextToken)
      if (!applied.applied) {
        return { status: 'transient' }
      }

      emitSnapshot(applied.snapshot, 'refreshed')
      return { status: 'refreshed', accessToken: nextToken.accessToken }
    }

    const promise = execute()
    const flight: RefreshFlight = { epoch: startEpoch, promise }
    activeRefreshFlight = flight
    const clear = (): void => {
      if (activeRefreshFlight === flight) {
        activeRefreshFlight = null
      }
    }
    promise.then(clear, clear)
    return promise
  }

  const sessionProvider: AuthSessionProvider = {
    getAccountId: () => snapshot.identity?.accountId ?? null,
    getAccessToken: () => snapshot.token?.accessToken ?? null,
    getRefreshToken: () => snapshot.token?.refreshToken ?? null,
    async getModelApiKey(): Promise<string | null> {
      const accountId = snapshot.identity?.accountId ?? null
      const startEpoch = snapshot.epoch
      if (accountId === null) {
        return null
      }
      if (snapshot.modelKey.ownerAccountId === accountId && snapshot.modelKey.key !== null) {
        return snapshot.modelKey.key
      }
      const stored = await deps.store.readModelKey(accountId)
      if (isStaleEpoch(snapshot, startEpoch) || snapshot.identity?.accountId !== accountId) {
        return null
      }
      return stored
    },
    refreshOnce,
    onSessionChanged(listener: (event: SessionChangeEvent) => void): () => void {
      sessionChangeListeners.add(listener)
      return (): void => {
        sessionChangeListeners.delete(listener)
      }
    },
  }

  const switchAccount = async (accountId: string): Promise<AccountResult> => {
    const prevAccountId = snapshot.identity?.accountId ?? null
    const transitioning = beginTransition(snapshot, 'authenticating')
    emitSnapshot(transitioning)
    const startEpoch = transitioning.epoch

    if (installPreparation !== undefined && !(await isInstallSessionReady())) {
      const failed = applyFailure(snapshot, startEpoch, staleError)
      if (failed.applied) {
        emitSnapshot(failed.snapshot)
      }
      return { ok: false, error: staleError }
    }
    const stored = await deps.store.readSession(accountId)
    if (isStaleEpoch(snapshot, startEpoch)) {
      return { ok: false, error: staleError }
    }
    if (stored === null) {
      const failed = applyFailure(snapshot, startEpoch, notStoredError)
      if (failed.applied) {
        emitSnapshot(failed.snapshot)
      }
      return { ok: false, error: notStoredError }
    }

    const committed = await writeSessionIfCurrent(stored, startEpoch)
    if (!committed) {
      return { ok: false, error: staleError }
    }

    const storedModelKey = await deps.store.readModelKey(accountId)
    if (isStaleEpoch(snapshot, startEpoch)) {
      return { ok: false, error: staleError }
    }

    if (prevAccountId !== null && prevAccountId !== accountId) {
      await deps.cache.clearAccount(prevAccountId)
      if (isStaleEpoch(snapshot, startEpoch)) {
        return { ok: false, error: staleError }
      }
    }

    const applied = applySwitchedIn(snapshot, startEpoch, stored.identity, stored.token, {
      ownerAccountId: accountId,
      key: storedModelKey,
    })
    if (!applied.applied) {
      return { ok: false, error: staleError }
    }

    emitSnapshot(applied.snapshot, 'switched')
    return { ok: true, snapshot: applied.snapshot }
  }

  return {
    sessionProvider,

    getSnapshot(): SessionSnapshot {
      return snapshot
    },

    subscribe(listener: (next: SessionSnapshot) => void): () => void {
      snapshotListeners.add(listener)
      return (): void => {
        snapshotListeners.delete(listener)
      }
    },

    prepareInstallSession<T>(prepare: (clearCredentials: () => Promise<boolean>) => Promise<T>): Promise<T> {
      const preparation = serializeStore(() => prepare(async () => {
        const ids = await deps.store.listAccountIds()
        for (const id of ids) {
          // Keep the index entry until both credentials are gone so a failed removal can retry.
          await deps.store.writeModelKey(id, null)
          await deps.store.dropSession(id)
        }
        return ids.length > 0
      }))
      // Reserve the startup storage operation synchronously, before the marker read awaits I/O.
      installPreparation = preparation
      return preparation
    },

    async restoreLastSession(): Promise<AccountResult> {
      const startEpoch = snapshot.epoch
      if (
        snapshot.phase === 'authenticating' ||
        (installPreparation !== undefined && !(await isInstallSessionReady()))
      ) {
        return { ok: false, error: staleError }
      }
      const ids = await deps.store.listAccountIds()
      if (isStaleEpoch(snapshot, startEpoch)) {
        return { ok: false, error: staleError }
      }
      if (ids.length === 0) {
        return { ok: false, error: notStoredError }
      }
      const lastId = ids[ids.length - 1]
      if (!lastId) {
        return { ok: false, error: notStoredError }
      }
      return switchAccount(lastId)
    },

    login(input: LoginInput): Promise<AccountResult> {
      return runAuthFlow(() => deps.gateway.login(input))
    },

    loginTwoFactor(input: TwoFactorInput): Promise<AccountResult> {
      return runAuthFlow(() => deps.gateway.loginTwoFactor(input))
    },

    register(input: RegisterInput): Promise<AccountResult> {
      return runAuthFlow(() => deps.gateway.register(input))
    },

    async refresh(): Promise<AccountResult> {
      const outcome = await refreshOnce()
      if (outcome.status === 'refreshed') {
        return { ok: true, snapshot }
      }
      if (outcome.status === 'rejected') {
        return {
          ok: false,
          error: { kind: 'invalidCredentials', i18nKey: 'consumeErrUnauthorized' },
        }
      }
      return {
        ok: false,
        error: { kind: 'network', i18nKey: 'consumeErrNetwork' },
      }
    },

    logout(): Promise<SessionSnapshot> {
      return signOutLocally()
    },

    handleSessionLost(): Promise<SessionSnapshot> {
      return signOutLocally()
    },

    switchAccount,

    async setModelKey(key: string | null): Promise<AccountResult> {
      const accountId = snapshot.identity?.accountId ?? null
      const startEpoch = snapshot.epoch
      if (accountId === null) {
        return { ok: false, error: noSessionError }
      }

      try {
        await deps.store.writeModelKey(accountId, key)
      } catch (err) {
        if (err instanceof SessionPayloadTooLargeError) {
          return { ok: false, error: payloadTooLargeError }
        }
        return { ok: false, error: staleError }
      }

      if (isStaleEpoch(snapshot, startEpoch)) {
        return { ok: false, error: staleError }
      }

      const next = applyModelKey(snapshot, accountId, key)
      emitSnapshot(next, 'modelKeyChanged')
      return { ok: true, snapshot: next }
    },

    async revokeAllSessions(): Promise<AccountResult> {
      if (snapshot.identity === null) {
        return { ok: false, error: noSessionError }
      }
      const startEpoch = snapshot.epoch
      const outcome = await deps.gateway.revokeAllSessions()
      if (isStaleEpoch(snapshot, startEpoch)) {
        return { ok: false, error: staleError }
      }
      if (outcome.kind === 'failed') {
        return { ok: false, error: outcome.error }
      }
      if (outcome.kind === 'cancelled') {
        return { ok: false, error: staleError }
      }
      const signedOut = await signOutLocally()
      return { ok: true, snapshot: signedOut }
    },
  }
}
