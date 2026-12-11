/**
 * 审计条目「钱包-01 / 04 / 05 / 06 / 09」+「钱包-03」回归。
 *
 * 现场（见 `audit/domains/08-wallet.md`）：
 *   · 01 卡密/订单列表加载失败被渲染成「暂无订单」空态（`cardsError` 全仓无人赋值）；
 *   · 04 兑换到账提示在没有面额时回落成**账户总余额**；
 *   · 05 金额/成本字段缺失或非法时被填 0（`¥0.00` / `−¥0.0000`）；
 *   · 06 契约外订单状态（含退款）被压成 `created` → 界面「待支付」；
 *   · 09 `formatUsd` 先 round 再 toFixed，`.005` 少一分；
 *   · 03 兑换 pending 永久悬空，`reconcilePendingRedeem` 生产零调用者。
 *
 * 资金红线：全部为纯函数与内存 fake（零网络、零真实余额/订单/卡密请求）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const vm = await loadTsModule('apps/mobile/src/presentation/wallet/walletViewModel.ts')
const runtime = await loadTsModule('apps/mobile/src/presentation/wallet/walletRuntime.ts')
const walletServiceModule = await loadTsModule('packages/billing/src/wallet/service.ts')
const money = await loadTsModule('src/utils/money.ts')

const {
  createWalletState,
  reduceWallet,
  walletScreenView,
  orderRowOf,
  orderStatusKeyOf,
  formatUsageCostUsd,
  formatUsd,
  formatBalanceYuanWithSymbol,
  UNKNOWN_AMOUNT_TEXT,
} = vm
const { createWalletService } = walletServiceModule

const fmt = (ms) => (ms === null ? '—' : `t${ms}`)

// ───────────────── 钱包-01：失败态与空态必须分开 ─────────────────

test('钱包-01：订单/卡密加载失败时 cardsError 必须被赋值，且不再冒充「暂无订单」空态', () => {
  const failed = reduceWallet(createWalletState(), {
    type: 'loaded',
    balanceUsd: 10,
    balanceUpdatedAtMs: 1_000,
    orders: [],
    cardsErrorKey: 'consumeErrNetwork',
    cardsErrorRetryable: true,
  })
  const failedView = walletScreenView(failed, fmt)

  assert.notEqual(failedView.cardsError, null, '加载失败必须有错误态')
  assert.equal(failedView.cardsError.key, 'consumeErrNetwork')
  assert.equal(failedView.cardsError.retryable, true, '网络类失败要给重试')
  assert.equal(failedView.emptyKey, null, '失败不许同时渲染「暂无订单」')

  // 真的没有记录时：空态 + 无错误
  const empty = reduceWallet(createWalletState(), {
    type: 'loaded',
    balanceUsd: 10,
    balanceUpdatedAtMs: 1_000,
    orders: [],
  })
  const emptyView = walletScreenView(empty, fmt)
  assert.equal(emptyView.cardsError, null)
  assert.equal(emptyView.emptyKey, 'wallet.empty')

  // 重新加载成功后错误态必须被清掉
  const recovered = reduceWallet(failed, {
    type: 'loaded',
    balanceUsd: 12,
    balanceUpdatedAtMs: 2_000,
    orders: [{ orderId: 'ORD-1', status: 'fulfilled', amountYuan: 5, createdAtMs: 1_000 }],
  })
  assert.equal(walletScreenView(recovered, fmt).cardsError, null, '重试成功后不许残留错误块')
})

// ───────────────── 钱包-05：缺失金额显示 — ，不是 ¥0.00 ─────────────────

test('钱包-05：订单金额未知时行内显示 —，不显示 ¥0.00', () => {
  const unknownAmount = orderRowOf(
    { orderId: 'ORD-1', status: 'paid', amountYuan: 0, amountYuanKnown: false, createdAtMs: 1_000, cardTailText: null },
    { formatTimestamp: fmt },
  )
  assert.equal(unknownAmount.amountText, UNKNOWN_AMOUNT_TEXT)
  assert.equal(unknownAmount.payAmountText, UNKNOWN_AMOUNT_TEXT)

  const known = orderRowOf(
    { orderId: 'ORD-2', status: 'paid', amountYuan: 12.5, createdAtMs: 1_000, cardTailText: null },
    { formatTimestamp: fmt },
  )
  assert.equal(known.amountText, '¥12.50')
  assert.equal(known.payAmountText, '¥12.50')
})

test('钱包-05：消费流水成本缺失显示 —，精确成本保留有效小数并去除多余尾零', () => {
  assert.equal(formatUsageCostUsd(null), UNKNOWN_AMOUNT_TEXT)
  assert.equal(formatUsageCostUsd(Number.NaN), UNKNOWN_AMOUNT_TEXT)
  assert.equal(formatUsageCostUsd(0), '−¥0.00', '真的是 0 成本的行仍然显示为零')
  assert.equal(formatUsageCostUsd(0.01234567), '−¥0.0123', '小于 1 时保留 3 位有效数字')
  assert.equal(formatUsageCostUsd(0.0026), '−¥0.0026', '去除无意义尾零')
  assert.equal(formatUsageCostUsd(0.00000122), '−¥0.00000122', '极微额扣费仍保留有效小数')
  assert.equal(formatUsageCostUsd(0.0000062), '−¥0.0000062', '不因固定小数位把小额抹成 0')
})

test('钱包-05：钱包服务层不再把缺失的订单金额/成本兜成 0', async () => {
  const service = createWalletService({
    gateway: {
      fetchMyCardOrders: async () => ({
        ok: true,
        data: [
          { out_trade_no: 'A1', status: 'PAID', amount_yuan: '', pay_amount: null, created_at_ms: 1_000 },
          { out_trade_no: 'A2', status: 'PAID', amount_yuan: 30, pay_amount: 20, created_at_ms: 2_000 },
        ],
      }),
      fetchUsageList: async () => ({
        ok: true,
        data: [
          { id: 'u1', model: 'gpt-4o', created_at_ms: 1_000 },
          { id: 'u2', model: 'gpt-4o', actual_cost: 0.5, created_at_ms: 2_000 },
        ],
      }),
    },
    session: { getAccountId: () => 'acct-A', onSessionChanged: () => () => {} },
    storage: {
      listIdempotencyByKind: async () => [],
      readBalanceCache: async () => null,
      writeBalanceCache: async () => {},
      clearAccountBillingCache: async () => {},
    },
    clock: { nowMs: () => 10_000 },
  })

  const orders = await service.listMyCardOrders({ page: 1, pageSize: 20 })
  assert.equal(orders.ok, true)
  const orderById = new Map(orders.data.map((row) => [row.orderId, row]))
  assert.equal(orderById.get('A1').amountYuan, null, '缺失金额必须是「未知」')
  assert.equal(orderById.get('A1').payAmountYuan, null)
  assert.equal(orderById.get('A2').amountYuan, 30)

  const usage = await service.listUsage({ page: 1, pageSize: 50 })
  assert.equal(usage.ok, true)
  const byId = new Map(usage.data.map((row) => [row.id, row]))
  assert.equal(byId.get('u1').costUsd, null, '缺失成本必须是「未知」')
  assert.equal(byId.get('u2').costUsd, 0.5)
  service.dispose()
})

// ───────────────── 钱包-06：未知/退款状态不许压成「待支付」 ─────────────────

test('钱包-06：unknown / refunded 各自有独立状态与文案，不再落到 created', async () => {
  assert.equal(orderStatusKeyOf('unknown'), 'wallet.orderStatusUnknown')
  assert.equal(orderStatusKeyOf('refunded'), 'wallet.orderStatusRefunded')
  assert.equal(orderStatusKeyOf('created'), 'wallet.orderStatusCreated')

  const service = createWalletService({
    gateway: {
      fetchMyCardOrders: async () => ({
        ok: true,
        data: [
          { out_trade_no: 'R1', status: 'REFUNDED', amount_yuan: 10, created_at_ms: 1_000 },
          { out_trade_no: 'R2', status: 'WEIRD_FUTURE_STATE', amount_yuan: 10, created_at_ms: 2_000 },
          { out_trade_no: 'R3', status: 'CREATED', amount_yuan: 10, created_at_ms: 3_000 },
        ],
      }),
    },
    session: { getAccountId: () => 'acct-A', onSessionChanged: () => () => {} },
    storage: {
      listIdempotencyByKind: async () => [],
      readBalanceCache: async () => null,
      writeBalanceCache: async () => {},
      clearAccountBillingCache: async () => {},
    },
    clock: { nowMs: () => 10_000 },
  })

  const res = await service.listMyCardOrders({ page: 1, pageSize: 20 })
  assert.equal(res.ok, true)
  const byId = new Map(res.data.map((row) => [row.orderId, row.status]))
  assert.equal(byId.get('R1'), 'refunded', '退款态必须保留，不许显示成待支付')
  assert.equal(byId.get('R2'), 'unknown', '认不出的状态必须是 unknown')
  assert.equal(byId.get('R3'), 'created')
  service.dispose()
})

// ───────────────── 钱包-09：金额格式化不再先 round ─────────────────

test('钱包-09：金额格式化收敛到唯一出口（不再两份实现各算各的），非有限值不冒充 ¥0.00', () => {
  // 唯一出口是 `src/utils/money.ts` 的 formatMoneyValue：逐值比对，防止钱包层再漂出第二套规则
  for (const value of [0, 1, 1.005, 2.675, 1234.5, -2.5, 0.1 + 0.2, 1e6 + 0.005]) {
    assert.equal(formatUsd(value), money.formatMoneyValue(value), `formatUsd(${value}) 必须与唯一出口一致`)
  }
  assert.equal(formatUsd(1234.5), '1,234.50')
  assert.equal(formatUsd(-2.5), '-2.50')
  assert.equal(formatUsd(0), '0.00')
  assert.equal(formatBalanceYuanWithSymbol(Number.NaN), UNKNOWN_AMOUNT_TEXT)
  assert.equal(formatBalanceYuanWithSymbol(Number.POSITIVE_INFINITY), UNKNOWN_AMOUNT_TEXT)
})

// ───────────────── 钱包-03：pending 兑换必须有对账出口 ─────────────────

test('钱包-03：有 pending 记录 → 只跑一次对账并收敛成「已到账」；无 pending → 零请求', async () => {
  const dispatched = []
  const dispatch = (event) => dispatched.push(event)

  // 无 pending：零请求
  let reconcileCalls = 0
  const none = await runtime.runWalletPendingRedeemReconcile(dispatch, {
    listPendingRedeemKeys: async () => [],
    reconcilePendingRedeem: async () => {
      reconcileCalls += 1
      return { ok: true, data: { status: 'credited', localKey: 'k', cardTail4: '••••1234', balanceUsd: 1, addedUsd: 1, note: '' } }
    },
  })
  assert.equal(none.checked, 0)
  assert.equal(none.requests, 0, '没有 pending 时一次请求都不许发')
  assert.equal(reconcileCalls, 0)
  assert.equal(dispatched.length, 0)

  // 有 pending：对账一次，收敛成 credited，且提示**不**拿总余额当到账额
  const outcome = await runtime.runWalletPendingRedeemReconcile(dispatch, {
    listPendingRedeemKeys: async () => ['redeem_local_abc'],
    reconcilePendingRedeem: async (localKey) => {
      reconcileCalls += 1
      assert.equal(localKey, 'redeem_local_abc')
      return {
        ok: true,
        data: {
          status: 'reconciled_credited',
          localKey,
          cardTail4: '••••1234',
          balanceUsd: 100,
          addedUsd: null,
          note: 'reconciled_from_history',
        },
      }
    },
  })
  assert.equal(reconcileCalls, 1)
  assert.equal(outcome.checked, 1)
  assert.equal(outcome.requests, 1)
  assert.equal(outcome.credited, 1)
  const credited = dispatched.at(-1)
  assert.equal(credited.type, 'redeem-feedback')
  assert.equal(credited.redeem.kind, 'credited')
  assert.equal(credited.redeem.noticeKey, 'wallet.redeemReconciledCredited')
  assert.equal(credited.redeem.amountText, null, '缺面额时不许回落成账户总余额')
})

test('钱包-03：对账仍不明确时给出「仍在确认中」人话提示，不谎称到账', async () => {
  const dispatched = []
  const outcome = await runtime.runWalletPendingRedeemReconcile((event) => dispatched.push(event), {
    listPendingRedeemKeys: async () => ['redeem_local_unknown'],
    reconcilePendingRedeem: async (localKey) => ({
      ok: true,
      data: { status: 'unknown_needs_manual_confirm', localKey, cardTail4: '••••9999', note: 'no_match' },
    }),
  })

  assert.equal(outcome.stillUnknown, 1)
  assert.equal(outcome.credited, 0)
  const feedback = dispatched.at(-1)
  assert.equal(feedback.redeem.kind, 'needs-manual-confirm')
  assert.equal(feedback.redeem.noticeKey, 'wallet.redeemStillUnknown')
})

test('钱包-03：钱包服务只把 pending 的兑换记录交出来，已结算的不再重复对账', async () => {
  const service = createWalletService({
    gateway: {},
    session: { getAccountId: () => 'acct-A', onSessionChanged: () => () => {} },
    storage: {
      listIdempotencyByKind: async (_accountId, kind) => {
        assert.equal(kind, 'redeem_local')
        return [
          { idemKey: 'settled-1', kind: 'redeem_local', status: 'settled', payload: {}, createdAtMs: 1, updatedAtMs: 1 },
          { idemKey: 'pending-1', kind: 'redeem_local', status: 'pending', payload: {}, createdAtMs: 2, updatedAtMs: 2 },
          { idemKey: 'pending-2', kind: 'redeem_local', status: 'pending', payload: {}, createdAtMs: 3, updatedAtMs: 3 },
        ]
      },
      readBalanceCache: async () => null,
      writeBalanceCache: async () => {},
      clearAccountBillingCache: async () => {},
    },
    clock: { nowMs: () => 10_000 },
  })

  const keys = await service.listPendingRedeemKeys()
  assert.deepEqual([...keys].sort(), ['pending-1', 'pending-2'])
  service.dispose()
})
