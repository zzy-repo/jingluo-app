import assert from 'node:assert/strict'
import test from 'node:test'
import type { OrderSnapshot, OrderStatus } from '../types.js'
import {
  ALLOWED_ORDER_TRANSITIONS,
  adoptServerOrder,
  canTransitionOrder,
  isTerminalOrderStatus,
} from '../purchases/pure/orderMachine.js'
import { planCheckoutReturn } from '../purchases/pure/returnPolicy.js'

const makeOrder = (overrides: Partial<OrderSnapshot> = {}): OrderSnapshot => ({
  orderId: 'ord-1001',
  planId: 'plan-pro',
  status: 'created',
  amountYuan: 30,
  payUrl: 'https://pay.example.com/checkout/ord-1001',
  createdAtMs: 1_000,
  updatedAtMs: 1_000,
  revision: 1,
  ...overrides,
})

test('isTerminalOrderStatus identifies fulfilled, expired, and failed as terminal', () => {
  const terminal: readonly OrderStatus[] = ['fulfilled', 'expired', 'failed']
  const nonTerminal: readonly OrderStatus[] = ['created', 'paying', 'paid']

  for (const status of terminal) {
    assert.equal(isTerminalOrderStatus(status), true)
    assert.deepEqual(ALLOWED_ORDER_TRANSITIONS[status], [])
  }
  for (const status of nonTerminal) {
    assert.equal(isTerminalOrderStatus(status), false)
    assert.ok(ALLOWED_ORDER_TRANSITIONS[status].length > 0)
  }
})

test('canTransitionOrder allows monotonic forward transitions and rejects backward or post-terminal transitions', () => {
  assert.equal(canTransitionOrder('created', 'paying'), true)
  assert.equal(canTransitionOrder('created', 'paid'), true)
  assert.equal(canTransitionOrder('paying', 'paid'), true)
  assert.equal(canTransitionOrder('paid', 'fulfilled'), true)
  assert.equal(canTransitionOrder('paying', 'expired'), true)
  assert.equal(canTransitionOrder('paid', 'failed'), true)

  // Backward transitions rejected
  assert.equal(canTransitionOrder('paying', 'created'), false)
  assert.equal(canTransitionOrder('paid', 'paying'), false)
  assert.equal(canTransitionOrder('paid', 'created'), false)

  // Post-terminal transitions rejected
  assert.equal(canTransitionOrder('fulfilled', 'paid'), false)
  assert.equal(canTransitionOrder('fulfilled', 'failed'), false)
  assert.equal(canTransitionOrder('expired', 'paying'), false)
  assert.equal(canTransitionOrder('expired', 'paid'), false)
  assert.equal(canTransitionOrder('failed', 'paid'), false)
})

test('adoptServerOrder adopts new order, increments revision on forward transition, and clears payUrl on terminal status', () => {
  const first = adoptServerOrder(null, makeOrder({ status: 'created', revision: 0 }))
  assert.equal(first.ok, true)
  assert.equal(first.changed, true)
  assert.equal(first.order.revision, 1)
  assert.equal(first.order.payUrl, 'https://pay.example.com/checkout/ord-1001')

  const paying = adoptServerOrder(
    first.order,
    makeOrder({ status: 'paying', updatedAtMs: 2_000 }),
  )
  assert.equal(paying.ok, true)
  assert.equal(paying.changed, true)
  assert.equal(paying.order.revision, 2)
  assert.equal(paying.order.status, 'paying')

  const fulfilled = adoptServerOrder(
    paying.order,
    makeOrder({
      status: 'fulfilled',
      updatedAtMs: 3_000,
      payUrl: 'https://pay.example.com/should-be-cleared',
    }),
  )
  assert.equal(fulfilled.ok, true)
  assert.equal(fulfilled.changed, true)
  assert.equal(fulfilled.order.revision, 3)
  assert.equal(fulfilled.order.status, 'fulfilled')
  assert.equal(fulfilled.order.payUrl, null)
})

test('adoptServerOrder rejects backward and post-terminal transitions with illegalTransition', () => {
  const paid = makeOrder({ status: 'paid', updatedAtMs: 2_000, revision: 2 })
  const backward = adoptServerOrder(paid, makeOrder({ status: 'paying', updatedAtMs: 3_000 }))
  assert.deepEqual(backward, { ok: false, reason: 'illegalTransition' })

  const expired = makeOrder({ status: 'expired', payUrl: null, updatedAtMs: 4_000, revision: 3 })
  const resurrect = adoptServerOrder(expired, makeOrder({ status: 'paid', updatedAtMs: 5_000 }))
  assert.deepEqual(resurrect, { ok: false, reason: 'illegalTransition' })
})

test('adoptServerOrder allows same-status metadata update if newer and clears payUrl on terminal', () => {
  const local = makeOrder({ status: 'expired', payUrl: null, updatedAtMs: 2_000, revision: 2 })
  const sameOlder = adoptServerOrder(
    local,
    makeOrder({ status: 'expired', payUrl: 'https://pay.example.com/stale', updatedAtMs: 1_500 }),
  )
  assert.equal(sameOlder.ok, true)
  assert.equal(sameOlder.changed, false)
  assert.equal(sameOlder.order.payUrl, null)
  assert.equal(sameOlder.order.revision, 2)

  const sameNewer = adoptServerOrder(
    local,
    makeOrder({ status: 'expired', payUrl: 'https://pay.example.com/stale', updatedAtMs: 3_000 }),
  )
  assert.equal(sameNewer.ok, true)
  assert.equal(sameNewer.changed, true)
  assert.equal(sameNewer.order.payUrl, null)
  assert.equal(sameNewer.order.revision, 3)
})

test('planCheckoutReturn enforces refreshOrders + refreshBalance and forbids autoRedeem', () => {
  assert.deepEqual(planCheckoutReturn(), {
    refreshOrders: true,
    refreshBalance: true,
    autoRedeem: false,
  })
})
