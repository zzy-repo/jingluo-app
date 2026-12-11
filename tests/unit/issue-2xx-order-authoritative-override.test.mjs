/**
 * 审计条目「钱包-02」（P1）回归：**服务端快照是权威**。
 *
 * 现场：本地快照先落终态 `expired`（订单已过期判定），稍后服务端把同一订单改成真实
 * `paid` / `fulfilled`（支付回调晚于过期判定）。旧实现把它判成 `illegalTransition` 并在
 * `purchases/service.ts` 里 `continue` 静默丢弃 → 界面永久显示「已过期」、余额也不刷新。
 *
 * 本文件把审计里的纯函数序列固化成断言：
 *   1. 默认（本地驱动方向）**仍然**拒收终态之后的迁移 —— 旧的本地语义不许被这单删掉；
 *   2. 显式声明「这一侧是服务端权威快照」时，`expired → paid` / `expired → fulfilled` /
 *      `failed → paid` 必须被采纳；
 *   3. 采纳只允许「向上收敛到 paid/fulfilled 且时间不早于本地」，倒退（paid → created）与
 *      时间更早的快照一律照旧拒绝；
 *   4. 服务层：采纳后必须置位 `newlyPaidOrFulfilled` 并触发一次余额刷新；
 *      被拒的迁移**不得静默**，必须经 `onOrderTransitionRejected` 报出来。
 *
 * 资金红线：本文件只用内存 fake（零网络、零真实订单）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const orderMachine = await loadTsModule('packages/billing/src/purchases/pure/orderMachine.ts')
const purchasesServiceModule = await loadTsModule('packages/billing/src/purchases/service.ts')

const { adoptServerOrder, canTransitionOrder } = orderMachine
const { createPurchasesService } = purchasesServiceModule

const makeOrder = (overrides = {}) => ({
  orderId: 'ORD-1',
  planId: 'plan-1',
  status: 'created',
  amountYuan: 5,
  payUrl: null,
  createdAtMs: 1_000,
  updatedAtMs: 1_000,
  revision: 1,
  ...overrides,
})

// ───────────────────────── 1. 旧的本地语义必须留着 ─────────────────────────

test('默认调用仍把终态之后的迁移判成 illegalTransition（本地驱动方向不变）', () => {
  const expired = makeOrder({ status: 'expired', updatedAtMs: 2_000, revision: 2 })

  assert.deepEqual(adoptServerOrder(expired, makeOrder({ status: 'paid', updatedAtMs: 3_000 })), {
    ok: false,
    reason: 'illegalTransition',
  })
  assert.deepEqual(
    adoptServerOrder(expired, makeOrder({ status: 'fulfilled', updatedAtMs: 3_000 })),
    { ok: false, reason: 'illegalTransition' },
  )
  assert.deepEqual(
    adoptServerOrder(makeOrder({ status: 'failed', updatedAtMs: 2_000 }), makeOrder({ status: 'paid', updatedAtMs: 3_000 })),
    { ok: false, reason: 'illegalTransition' },
  )

  // 本地方向的白名单本身不变：终态没有任何出边
  assert.equal(canTransitionOrder('expired', 'paid'), false)
  assert.equal(canTransitionOrder('expired', 'fulfilled'), false)
  assert.equal(canTransitionOrder('failed', 'paid'), false)
})

// ───────────────── 2. 服务端权威快照可以覆盖本地终态（钱包-02 修复） ─────────────────

test('服务端权威快照：expired → paid 被采纳，且 payUrl 按终态/非终态规则处理', () => {
  const expired = makeOrder({ status: 'expired', updatedAtMs: 2_000, revision: 2 })
  const res = adoptServerOrder(
    expired,
    makeOrder({ status: 'paid', updatedAtMs: 3_000, payUrl: 'https://pay.example.com/ok' }),
    { source: 'server' },
  )

  assert.equal(res.ok, true, '服务端后到的 paid 必须被采纳')
  assert.equal(res.order.status, 'paid')
  assert.equal(res.changed, true)
  assert.equal(res.order.revision, expired.revision + 1)
  assert.equal(res.order.payUrl, 'https://pay.example.com/ok')
})

test('服务端权威快照：expired → fulfilled、failed → paid 同样被采纳', () => {
  const expired = makeOrder({ status: 'expired', updatedAtMs: 2_000 })
  const fulfilled = adoptServerOrder(expired, makeOrder({ status: 'fulfilled', updatedAtMs: 3_000 }), {
    source: 'server',
  })
  assert.equal(fulfilled.ok, true)
  assert.equal(fulfilled.order.status, 'fulfilled')
  assert.equal(fulfilled.order.payUrl, null, '终态必须清空 payUrl')

  const failed = makeOrder({ status: 'failed', updatedAtMs: 2_000 })
  const paid = adoptServerOrder(failed, makeOrder({ status: 'paid', updatedAtMs: 3_000 }), {
    source: 'server',
  })
  assert.equal(paid.ok, true)
  assert.equal(paid.order.status, 'paid')
})

test('服务端权威快照只放开「向上收敛到 paid/fulfilled」：倒退与更早的快照照样拒绝', () => {
  const paid = makeOrder({ status: 'paid', updatedAtMs: 5_000 })

  // 倒退：已支付 → 待支付
  assert.deepEqual(
    adoptServerOrder(paid, makeOrder({ status: 'created', updatedAtMs: 6_000 }), {
      source: 'server',
    }),
    { ok: false, reason: 'illegalTransition' },
  )

  // 时间更早：服务端给的 paid 比本地终态还旧，不算「后到」
  assert.deepEqual(
    adoptServerOrder(makeOrder({ status: 'expired', updatedAtMs: 5_000 }), makeOrder({ status: 'paid', updatedAtMs: 4_000 }), {
      source: 'server',
    }),
    { ok: false, reason: 'illegalTransition' },
  )

  // 非 paid/fulfilled 的覆盖一律不放行（expired → expired 之外的状态不猜）
  assert.deepEqual(
    adoptServerOrder(makeOrder({ status: 'expired', updatedAtMs: 2_000 }), makeOrder({ status: 'paying', updatedAtMs: 3_000 }), {
      source: 'server',
    }),
    { ok: false, reason: 'illegalTransition' },
  )
})

// ───────────────────────── 3. 服务层：采纳 + 刷余额 + 不静默 ─────────────────────────

const makePurchasesDeps = ({ cachedOrders, serverOrders }) => {
  const stored = []
  const balanceRefreshes = []
  const rejected = []
  return {
    stored,
    balanceRefreshes,
    rejected,
    deps: {
      allowFakeCheckoutForTests: true,
      payGateway: {
        listOrders: async () => ({ ok: true, data: { kind: 'orders', orders: serverOrders, total: serverOrders.length } }),
      },
      session: {
        getAccountId: () => 'acct-A',
        onSessionChanged: () => () => {},
      },
      storage: {
        listCachedOrders: async () => cachedOrders,
        upsertOrders: async (_accountId, orders) => {
          stored.push(...orders)
        },
        listCompensations: async () => [],
        readIdempotency: async () => null,
        writeIdempotency: async () => {},
        listIdempotencyByKind: async () => [],
        writeBalanceCache: async () => {},
        readBalanceCache: async () => null,
        writeCompensation: async () => {},
        clearAccountBillingCache: async () => {},
      },
      clock: { nowMs: () => 10_000 },
      onBalanceRefreshRequested: async () => {
        balanceRefreshes.push('refresh')
      },
      onOrderTransitionRejected: (info) => {
        rejected.push(info)
      },
    },
  }
}

test('服务层：本地 expired 遇服务端 fulfilled 被采纳、落库并触发一次余额刷新', async () => {
  const cached = makeOrder({ status: 'expired', updatedAtMs: 2_000, revision: 2 })
  const server = makeOrder({ status: 'fulfilled', updatedAtMs: 3_000 })
  const { deps, stored, balanceRefreshes, rejected } = makePurchasesDeps({
    cachedOrders: [cached],
    serverOrders: [server],
  })

  const service = createPurchasesService(deps)
  await service.hydrateFromStorage()
  const res = await service.refreshOrders()

  assert.equal(res.ok, true)
  const orders = service.getOrders()
  assert.equal(orders.length, 1)
  assert.equal(orders[0].status, 'fulfilled', '服务端权威结果必须覆盖本地终态')
  assert.equal(balanceRefreshes.length, 1, '新到账必须触发余额刷新')
  assert.equal(rejected.length, 0)
  const persisted = stored.filter((order) => order.orderId === 'ORD-1').at(-1)
  assert.equal(persisted.status, 'fulfilled', '采纳结果必须落库')
  if (service.dispose !== undefined) {
    service.dispose()
  }
})

test('服务层：被拒的迁移不再静默 —— 经 onOrderTransitionRejected 报出，且订单保持本地值', async () => {
  const cached = makeOrder({ status: 'paid', updatedAtMs: 5_000, revision: 3 })
  const server = makeOrder({ status: 'created', updatedAtMs: 6_000 })
  const { deps, balanceRefreshes, rejected } = makePurchasesDeps({
    cachedOrders: [cached],
    serverOrders: [server],
  })

  const service = createPurchasesService(deps)
  await service.hydrateFromStorage()
  await service.refreshOrders()

  assert.equal(rejected.length, 1, '非法迁移必须被报出来，不许静默丢弃')
  assert.equal(rejected[0].orderId, 'ORD-1')
  assert.equal(rejected[0].localStatus, 'paid')
  assert.equal(rejected[0].incomingStatus, 'created')
  assert.equal(rejected[0].reason, 'illegalTransition')
  assert.equal(service.getOrders()[0].status, 'paid', '本地已知的更好的状态不被倒退覆盖')
  assert.equal(balanceRefreshes.length, 0)
  if (service.dispose !== undefined) {
    service.dispose()
  }
})
