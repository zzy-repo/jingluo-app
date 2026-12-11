/**
 * 钱包核心服务（`createWalletService`）。
 *
 * 严格约束：
 * - 订阅 `session.onSessionChanged`：登出或切号时立刻清空内存快照并递增代次计数器，
 *   丢弃旧账号的在途 `refreshBalance()` / `fetchKeyUsage()` / `redeemCard()` 结果，绝不串号写缓存。
 * - S6：`refreshBalance()` 仅在 `projection.amountUsd !== null` 时写入本地缓存，缺失余额绝不写 0。
 * - S4 & S7：`redeemCard()` 仅持久化 `{ cardTail4, attemptStartedAtMs }`，绝不存储或返回明文卡密；
 *   超时/断网时 0 自动重试，查一次 `/api/v1/redeem/history` 并按严格对账策略判定结果。
 */
import type { ConsumeGateway } from '../gateway/consumeGateway.js'
import type {
  AuthSessionProvider,
  BillingStoragePort,
  ClockPort,
  CryptoHashPort,
} from '../ports.js'
import { buildRedeemLocalKey } from '../security/idempotencyKey.js'
import { maskCardTail4 } from '../security/redact.js'
import type {
  BalanceProjection,
  BillingAnomalyEvent,
  BillingErrorBody,
  BillingResult,
  CardOrderRecord,
  KeyUsageSummary,
  OnBillingAnomaly,
  OrderStatus,
  RedeemOutcome,
  UsageRecord,
} from '../types.js'
import { projectFromCache, projectFromServer } from './pure/balancePolicy.js'
import { reconcileRedeemHistory } from './pure/redeemPolicy.js'

export interface WalletSnapshot {
  readonly accountId: string | null
  readonly balance: BalanceProjection
  readonly keyUsage: KeyUsageSummary | null
  readonly loading: boolean
  readonly lastError: BillingErrorBody | null
}

export interface WalletServiceDeps {
  readonly gateway: ConsumeGateway
  readonly session: AuthSessionProvider
  readonly storage: BillingStoragePort
  readonly clock: ClockPort
  readonly hash?: CryptoHashPort
  readonly onBillingAnomaly?: OnBillingAnomaly
}

export interface WalletService {
  getSnapshot(): WalletSnapshot
  subscribe(listener: (snapshot: WalletSnapshot) => void): () => void
  restoreFromCache(): Promise<BalanceProjection>
  refreshBalance(): Promise<BillingResult<BalanceProjection>>
  fetchKeyUsage(): Promise<BillingResult<KeyUsageSummary>>
  listUsage(query?: { readonly page?: number; readonly pageSize?: number }): Promise<BillingResult<readonly UsageRecord[]>>
  listMyCardOrders(query?: { readonly page?: number; readonly pageSize?: number }): Promise<BillingResult<readonly CardOrderRecord[]>>
  redeemCard(cardNo: string): Promise<BillingResult<RedeemOutcome>>
  /**
   * 本账号所有 `status: 'pending'` 的兑换幂等记录键（钱包-03）。
   *
   * 兑换超时/`processing` 时会留下 pending 记录；它必须有人在下一次进钱包时读出来跑一次对账，
   * 否则「处理中」永久悬空 —— 用户永远不知道卡密到底到账没有。
   */
  listPendingRedeemKeys(): Promise<readonly string[]>
  reconcilePendingRedeem(localKey: string): Promise<BillingResult<RedeemOutcome>>
  dispose(): void
}

const createEmptyBalance = (): BalanceProjection => ({
  amountUsd: null,
  source: 'cache',
  authoritative: false,
  asOfMs: null,
  note: '',
})

const createEmptySnapshot = (accountId: string | null): WalletSnapshot => ({
  accountId,
  balance: createEmptyBalance(),
  keyUsage: null,
  loading: false,
  lastError: null,
})

const emitAnomalySafely = (
  callback: OnBillingAnomaly | undefined,
  event: BillingAnomalyEvent,
): void => {
  if (typeof callback !== 'function') {
    return
  }
  try {
    callback(event)
  } catch {
    // 安全旁路：上报回调抛错不得影响钱包服务
  }
}

const noSessionError: BillingErrorBody = {
  kind: 'noSession',
  i18nKey: 'consumeErrUnauthorized',
}

const cancelledError: BillingErrorBody = {
  kind: 'cancelled',
  i18nKey: 'consumeErrCancelled',
}

const readFiniteNum = (value: unknown): number | null => {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) {
      return parsed
    }
  }
  return null
}

const readTimestampMs = (value: unknown): number => {
  const num = readFiniteNum(value)
  if (num !== null && num > 0) {
    return num < 1_000_000_000_000 ? Math.round(num * 1000) : Math.round(num)
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Date.parse(value.trim())
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed
    }
  }
  return 0
}

const normalizeUsageRecord = (raw: Readonly<Record<string, unknown>>, index: number): UsageRecord => {
  const createdAtMs = readTimestampMs(
    raw.created_at_ms ?? raw.createdAtMs ?? raw.created_at ?? raw.createdAt ?? raw.timestamp,
  )
  const rawId = raw.id ?? raw.usage_id ?? raw.usageId ?? raw.request_id ?? raw.requestId
  const id =
    (typeof rawId === 'string' && rawId.trim().length > 0) || typeof rawId === 'number'
      ? String(rawId).trim()
      : `usage-${index}-${createdAtMs}`
  const rawModel = raw.model ?? raw.model_name ?? raw.modelName
  const model =
    typeof rawModel === 'string' && rawModel.trim().length > 0 ? rawModel.trim() : '—'
  // 钱包-05：缺失/非法/负数成本一律「未知」（null），界面渲染 `—` 而不是 `−¥0.0000`
  const rawCost =
    readFiniteNum(raw.actual_cost) ??
    readFiniteNum(raw.total_cost) ??
    readFiniteNum(raw.cost_usd) ??
    readFiniteNum(raw.costUsd) ??
    readFiniteNum(raw.cost)
  const costUsd = rawCost !== null && rawCost >= 0 ? rawCost : null
  return {
    id,
    model,
    costUsd,
    createdAtMs,
  }
}

export const createWalletService = (deps: WalletServiceDeps): WalletService => {
  let generation = 0
  let keyUsageGeneration = 0
  let snapshot: WalletSnapshot = createEmptySnapshot(deps.session.getAccountId())
  const listeners = new Set<(next: WalletSnapshot) => void>()

  const notify = (): void => {
    for (const listener of [...listeners]) {
      listener(snapshot)
    }
  }

  const setSnapshot = (next: WalletSnapshot): void => {
    snapshot = next
    notify()
  }

  const isStale = (expectedGen: number, expectedAccountId: string): boolean =>
    expectedGen !== generation || deps.session.getAccountId() !== expectedAccountId

  let storageQueue: Promise<void> = Promise.resolve()

  const serializeStorage = <T>(op: () => Promise<T>): Promise<T> => {
    const run = storageQueue.then(op, op)
    storageQueue = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  /**
   * 串行化写余额缓存并在落盘前后双检代次：
   * 写前已漂移直接跳过；写盘挂起期间若发生并发登出/切号，立即回滚清理该账号账务缓存，
   * 防止已登出账号的余额投影残留到本地存储（S3）。
   */
  const writeBalanceCacheIfCurrent = (
    accountId: string,
    gen: number,
    projection: BalanceProjection,
  ): Promise<boolean> =>
    serializeStorage(async () => {
      if (isStale(gen, accountId)) {
        return false
      }
      await deps.storage.writeBalanceCache(accountId, projection)
      if (isStale(gen, accountId)) {
        if (deps.session.getAccountId() !== accountId) {
          await deps.storage.clearAccountBillingCache(accountId)
        }
        return false
      }
      return true
    })

  const unsubscribeSession = deps.session.onSessionChanged((event) => {
    if (event.type === 'signedOut' || event.type === 'switched') {
      generation += 1
      keyUsageGeneration += 1
      setSnapshot(createEmptySnapshot(event.accountId))
      return
    }
    if (event.type === 'signedIn' && event.accountId !== snapshot.accountId) {
      generation += 1
      keyUsageGeneration += 1
      setSnapshot(createEmptySnapshot(event.accountId))
      return
    }
    if (event.type === 'modelKeyChanged') {
      keyUsageGeneration += 1
      setSnapshot({
        ...snapshot,
        keyUsage: null,
      })
    }
  })

  const refreshBalanceImpl = async (): Promise<BillingResult<BalanceProjection>> => {
    const accountId = deps.session.getAccountId()
    if (!accountId) {
      return { ok: false, error: noSessionError }
    }
    const gen = generation
    setSnapshot({ ...snapshot, accountId, loading: true })

    const res = await deps.gateway.fetchProfileBalance()
    if (isStale(gen, accountId)) {
      return { ok: false, error: cancelledError }
    }

    if (!res.ok) {
      setSnapshot({
        ...snapshot,
        loading: false,
        lastError: res.error,
      })
      return res
    }

    if (res.data.balanceUsd !== null && !Number.isFinite(res.data.balanceUsd)) {
      emitAnomalySafely(deps.onBillingAnomaly, {
        kind: 'balance_or_usage_corrupt',
        requestId: res.requestId ?? null,
        detail: 'balance_non_finite',
      })
    }

    const projection = projectFromServer(res.data.balanceUsd, deps.clock.nowMs())
    if (projection.amountUsd !== null) {
      const committed = await writeBalanceCacheIfCurrent(accountId, gen, projection)
      if (!committed) {
        return { ok: false, error: cancelledError }
      }
    }

    setSnapshot({
      ...snapshot,
      accountId,
      balance: projection,
      loading: false,
      lastError: null,
    })
    return {
      ok: true,
      data: projection,
      ...(res.requestId === undefined ? {} : { requestId: res.requestId }),
    }
  }

  const settleWithHistory = async (params: {
    readonly accountId: string
    readonly gen: number
    readonly localKey: string
    readonly cardTail4: string
    readonly attemptStartedAtMs: number
    readonly cardNo?: string
  }): Promise<BillingResult<RedeemOutcome>> => {
    const { accountId, gen, localKey, cardTail4, attemptStartedAtMs, cardNo } = params
    const historyRes = await deps.gateway.fetchRedeemHistory()
    if (isStale(gen, accountId)) {
      return { ok: false, error: cancelledError }
    }

    if (!historyRes.ok) {
      return {
        ok: true,
        data: {
          status: 'unknown_needs_manual_confirm',
          localKey,
          cardTail4,
          note: 'history_unavailable',
        },
        ...(historyRes.error.requestId === undefined ? {} : { requestId: historyRes.error.requestId }),
      }
    }

    const decision = reconcileRedeemHistory(historyRes.data, {
      cardNo,
      cardTail4,
      attemptStartedAtMs,
    })

    if (decision.status === 'reconciled_credited') {
      const nowMs = deps.clock.nowMs()
      await deps.storage.writeIdempotency(accountId, {
        idemKey: localKey,
        kind: 'redeem_local',
        status: 'settled',
        payload: {
          cardTail4,
          attemptStartedAtMs,
          status: 'reconciled_credited',
          valueUsd: decision.entry.valueUsd,
        },
        createdAtMs: attemptStartedAtMs,
        updatedAtMs: nowMs,
      })
      if (isStale(gen, accountId)) {
        return { ok: false, error: cancelledError }
      }

      const balRes = await refreshBalanceImpl()
      if (isStale(gen, accountId)) {
        return { ok: false, error: cancelledError }
      }
      const balanceUsd = balRes.ok ? balRes.data.amountUsd : snapshot.balance.amountUsd
      return {
        ok: true,
        data: {
          status: 'reconciled_credited',
          localKey,
          cardTail4,
          balanceUsd,
          addedUsd: decision.entry.valueUsd,
          note: 'reconciled_from_history',
        },
        ...(historyRes.requestId === undefined ? {} : { requestId: historyRes.requestId }),
      }
    }

    await deps.storage.writeIdempotency(accountId, {
      idemKey: localKey,
      kind: 'redeem_local',
      status: 'pending',
      payload: {
        cardTail4,
        attemptStartedAtMs,
      },
      createdAtMs: attemptStartedAtMs,
      updatedAtMs: deps.clock.nowMs(),
    })
    if (isStale(gen, accountId)) {
      return { ok: false, error: cancelledError }
    }

    return {
      ok: true,
      data: {
        status: 'unknown_needs_manual_confirm',
        localKey,
        cardTail4,
        note: decision.reason,
      },
      ...(historyRes.requestId === undefined ? {} : { requestId: historyRes.requestId }),
    }
  }

  return {
    getSnapshot(): WalletSnapshot {
      return snapshot
    },

    subscribe(listener): () => void {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },

    async restoreFromCache(): Promise<BalanceProjection> {
      const accountId = deps.session.getAccountId()
      if (!accountId) {
        return projectFromCache(null)
      }
      const gen = generation
      const cached = await deps.storage.readBalanceCache(accountId)
      const projection = projectFromCache(cached)
      if (!isStale(gen, accountId) && !snapshot.balance.authoritative) {
        setSnapshot({
          ...snapshot,
          accountId,
          balance: projection,
        })
      }
      return projection
    },

    refreshBalance: refreshBalanceImpl,

    async fetchKeyUsage(): Promise<BillingResult<KeyUsageSummary>> {
      const accountId = deps.session.getAccountId()
      if (!accountId) {
        return { ok: false, error: noSessionError }
      }
      const gen = generation
      const usageGen = keyUsageGeneration
      const res = await deps.gateway.fetchKeyUsage()
      if (isStale(gen, accountId) || usageGen !== keyUsageGeneration) {
        return { ok: false, error: cancelledError }
      }
      if (!res.ok) {
        setSnapshot({
          ...snapshot,
          lastError: res.error,
        })
        return res
      }
      setSnapshot({
        ...snapshot,
        accountId,
        keyUsage: res.data,
        lastError: null,
      })
      return res
    },

    async listUsage(
      query?: { readonly page?: number; readonly pageSize?: number },
    ): Promise<BillingResult<readonly UsageRecord[]>> {
      const accountId = deps.session.getAccountId()
      if (!accountId) {
        return { ok: false, error: noSessionError }
      }
      const gen = generation
      const res = await deps.gateway.fetchUsageList(query ?? { page: 1, pageSize: 50 })
      if (isStale(gen, accountId)) {
        return { ok: false, error: cancelledError }
      }
      if (!res.ok) {
        return res
      }
      const records = res.data
        .map((item, index) => normalizeUsageRecord(item, index))
        .sort((a, b) => b.createdAtMs - a.createdAtMs)
      return {
        ok: true,
        data: records,
        ...(res.requestId === undefined ? {} : { requestId: res.requestId }),
      }
    },

    async listMyCardOrders(
      query?: { readonly page?: number; readonly pageSize?: number },
    ): Promise<BillingResult<readonly CardOrderRecord[]>> {
      const accountId = deps.session.getAccountId()
      if (!accountId) {
        return { ok: false, error: noSessionError }
      }
      const gen = generation
      const res = await deps.gateway.fetchMyCardOrders(query ?? { page: 1, pageSize: 20 })
      if (isStale(gen, accountId)) {
        return { ok: false, error: cancelledError }
      }
      if (!res.ok) {
        return res
      }
      const records: CardOrderRecord[] = []
      for (const item of res.data) {
        const orderIdRaw = item.out_trade_no ?? item.outTradeNo ?? item.order_id ?? item.orderId ?? item.id
        const orderId =
          typeof orderIdRaw === 'string' && orderIdRaw.trim() !== ''
            ? orderIdRaw.trim()
            : typeof orderIdRaw === 'number' && Number.isFinite(orderIdRaw)
              ? String(orderIdRaw)
              : null
        if (orderId === null) {
          continue
        }
        const rawStatus = typeof item.status === 'string' ? item.status.trim().toUpperCase() : ''
        // 钱包-06：认不出的状态保留 `unknown`、退款族单列 `refunded`，
        // 不再压成 `created`（压成 created 会让已退款订单显示成「待支付」）。
        const status: OrderStatus =
          rawStatus === 'COMPLETED' || rawStatus === 'FULFILLED' || rawStatus === 'REDEEMED'
            ? 'fulfilled'
            : rawStatus === 'PAID'
              ? 'paid'
              : rawStatus === 'PENDING' || rawStatus === 'PAYING'
                ? 'paying'
                : rawStatus === 'EXPIRED'
                  ? 'expired'
                  : rawStatus === 'FAILED' || rawStatus === 'CANCELLED'
                    ? 'failed'
                    : rawStatus === 'REFUND' ||
                        rawStatus === 'REFUNDED' ||
                        rawStatus === 'REFUNDING' ||
                        rawStatus === 'PARTIAL_REFUND' ||
                        rawStatus === 'PARTIALLY_REFUNDED'
                      ? 'refunded'
                      : rawStatus === 'CREATED'
                        ? 'created'
                        : 'unknown'
        // 钱包-05：缺失/非法金额返回 null（界面渲染 `—`），不兜成 0 假装「这笔没花钱」
        const readNum = (v: unknown): number | null => {
          if (typeof v === 'number' && Number.isFinite(v)) {
            return v
          }
          if (typeof v === 'string' && v.trim() !== '') {
            const p = Number(v.trim())
            if (Number.isFinite(p)) {
              return p
            }
          }
          return null
        }
        const amountYuan = readNum(item.amount ?? item.amount_yuan ?? item.amountYuan)
        const payAmountYuan = readNum(item.pay_amount ?? item.payAmount ?? item.pay_amount_yuan ?? item.payAmountYuan)
        const rawCode = item.recharge_code ?? item.rechargeCode
        const rechargeCode =
          status === 'fulfilled' && typeof rawCode === 'string' && rawCode.trim() !== ''
            ? rawCode.trim()
            : undefined
        const rawTs = item.created_at_ms ?? item.createdAtMs ?? item.created_at ?? item.createdAt
        let createdAtMs: number | null = null
        if (typeof rawTs === 'number' && Number.isFinite(rawTs)) {
          createdAtMs = rawTs < 1_000_000_000_000 ? rawTs * 1000 : rawTs
        } else if (typeof rawTs === 'string' && rawTs.trim() !== '') {
          const parsed = Date.parse(rawTs.trim())
          if (Number.isFinite(parsed)) {
            createdAtMs = parsed
          }
        }
        const knownAmount = amountYuan !== null && amountYuan > 0 ? amountYuan : null
        const knownPayAmount = payAmountYuan !== null && payAmountYuan > 0 ? payAmountYuan : null
        records.push({
          orderId,
          status,
          amountYuan: knownAmount ?? knownPayAmount,
          payAmountYuan: knownPayAmount ?? knownAmount,
          ...(rechargeCode === undefined ? {} : { rechargeCode }),
          createdAtMs,
        })
      }
      records.sort((a, b) => (b.createdAtMs ?? 0) - (a.createdAtMs ?? 0))
      return {
        ok: true,
        data: records,
        ...(res.requestId === undefined ? {} : { requestId: res.requestId }),
      }
    },

    async redeemCard(cardNo: string): Promise<BillingResult<RedeemOutcome>> {
      const accountId = deps.session.getAccountId()
      if (!accountId) {
        return { ok: false, error: noSessionError }
      }
      const trimmed = cardNo.trim()
      if (trimmed.length === 0) {
        return { ok: false, error: { kind: 'invalidCard', i18nKey: 'consumeErrBadRequest' } }
      }

      const gen = generation
      const localKey = buildRedeemLocalKey(trimmed, deps.hash)
      const cardTail4 = maskCardTail4(trimmed)
      const attemptStartedAtMs = deps.clock.nowMs()

      // 仅持久化脱敏尾号与尝试时间戳，绝不落盘原始卡密
      await deps.storage.writeIdempotency(accountId, {
        idemKey: localKey,
        kind: 'redeem_local',
        status: 'pending',
        payload: {
          cardTail4,
          attemptStartedAtMs,
        },
        createdAtMs: attemptStartedAtMs,
        updatedAtMs: attemptStartedAtMs,
      })
      if (isStale(gen, accountId)) {
        return { ok: false, error: cancelledError }
      }

      const res = await deps.gateway.redeem(trimmed)
      if (isStale(gen, accountId)) {
        return { ok: false, error: cancelledError }
      }

      if (res.ok) {
        if (res.data.kind === 'processing') {
          await deps.storage.writeIdempotency(accountId, {
            idemKey: localKey,
            kind: 'redeem_local',
            status: 'pending',
            payload: {
              cardTail4,
              attemptStartedAtMs,
            },
            createdAtMs: attemptStartedAtMs,
            updatedAtMs: deps.clock.nowMs(),
          })
          if (isStale(gen, accountId)) {
            return { ok: false, error: cancelledError }
          }
          return {
            ok: true,
            data: {
              status: 'processing',
              localKey,
              cardTail4,
              note: 'consumeRedeemProcessing',
            },
          }
        }

        const settledAtMs = deps.clock.nowMs()
        await deps.storage.writeIdempotency(accountId, {
          idemKey: localKey,
          kind: 'redeem_local',
          status: 'settled',
          payload: {
            cardTail4,
            attemptStartedAtMs,
            status: 'credited',
            valueUsd: res.data.valueUsd,
            newBalanceUsd: res.data.newBalanceUsd,
          },
          createdAtMs: attemptStartedAtMs,
          updatedAtMs: settledAtMs,
        })
        if (isStale(gen, accountId)) {
          return { ok: false, error: cancelledError }
        }

        let balanceUsd = res.data.newBalanceUsd
        if (balanceUsd !== null) {
          const projection = projectFromServer(balanceUsd, settledAtMs)
          if (projection.amountUsd !== null) {
            const committed = await writeBalanceCacheIfCurrent(accountId, gen, projection)
            if (!committed) {
              return { ok: false, error: cancelledError }
            }
          }
          setSnapshot({
            ...snapshot,
            accountId,
            balance: projection,
            lastError: null,
          })
        } else {
          const balRes = await refreshBalanceImpl()
          if (isStale(gen, accountId)) {
            return { ok: false, error: cancelledError }
          }
          if (balRes.ok) {
            balanceUsd = balRes.data.amountUsd
          }
        }

        return {
          ok: true,
          data: {
            status: 'credited',
            localKey,
            cardTail4,
            balanceUsd,
            addedUsd: res.data.valueUsd,
            note: 'redeem_credited',
          },
          ...(res.requestId === undefined ? {} : { requestId: res.requestId }),
        }
      }

      if (res.error.kind === 'timeout' || res.error.kind === 'network') {
        return settleWithHistory({
          accountId,
          gen,
          localKey,
          cardTail4,
          attemptStartedAtMs,
          cardNo: trimmed,
        })
      }

      await deps.storage.writeIdempotency(accountId, {
        idemKey: localKey,
        kind: 'redeem_local',
        status: 'failed',
        payload: {
          cardTail4,
          attemptStartedAtMs,
          errorKind: res.error.kind,
        },
        createdAtMs: attemptStartedAtMs,
        updatedAtMs: deps.clock.nowMs(),
      })
      if (isStale(gen, accountId)) {
        return { ok: false, error: cancelledError }
      }
      setSnapshot({
        ...snapshot,
        lastError: res.error,
      })
      return res
    },

    async listPendingRedeemKeys(): Promise<readonly string[]> {
      const accountId = deps.session.getAccountId()
      if (!accountId) {
        return []
      }
      const gen = generation
      const records = await deps.storage.listIdempotencyByKind(accountId, 'redeem_local')
      if (isStale(gen, accountId)) {
        return []
      }
      return records.filter((record) => record.status === 'pending').map((record) => record.idemKey)
    },

    async reconcilePendingRedeem(localKey: string): Promise<BillingResult<RedeemOutcome>> {
      const accountId = deps.session.getAccountId()
      if (!accountId) {
        return { ok: false, error: noSessionError }
      }
      const gen = generation
      const record = await deps.storage.readIdempotency(accountId, localKey)
      if (isStale(gen, accountId)) {
        return { ok: false, error: cancelledError }
      }
      if (!record || record.kind !== 'redeem_local') {
        return { ok: false, error: { kind: 'notFound', i18nKey: 'consumeErrUnknown' } }
      }

      const cardTail4 =
        typeof record.payload.cardTail4 === 'string' ? record.payload.cardTail4 : '••••'
      const attemptStartedAtMs =
        typeof record.payload.attemptStartedAtMs === 'number' &&
        Number.isFinite(record.payload.attemptStartedAtMs)
          ? record.payload.attemptStartedAtMs
          : record.createdAtMs

      const outcome = await settleWithHistory({
        accountId,
        gen,
        localKey,
        cardTail4,
        attemptStartedAtMs,
      })
      if (!outcome.ok) {
        emitAnomalySafely(deps.onBillingAnomaly, {
          kind: 'pending_redeem_stuck',
          orderId: localKey,
          requestId: outcome.error.requestId ?? null,
          httpStatus: outcome.error.status ?? null,
          detail: outcome.error.kind,
        })
      } else if (outcome.data.status !== 'reconciled_credited' && outcome.data.status !== 'credited') {
        emitAnomalySafely(deps.onBillingAnomaly, {
          kind: 'pending_redeem_stuck',
          orderId: localKey,
          requestId: outcome.requestId ?? null,
          detail: outcome.data.note,
        })
      }
      return outcome
    },

    dispose(): void {
      unsubscribeSession()
      listeners.clear()
    },
  }
}
