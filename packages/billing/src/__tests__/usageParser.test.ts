import assert from 'node:assert/strict'
import test from 'node:test'
import { parseV1UsagePayload } from '../wallet/pure/usageParser.js'

test('parseV1UsagePayload parses mode=quota_limited shape', () => {
  const parsed = parseV1UsagePayload({
    mode: 'quota_limited',
    quota: {
      limit: 50,
      used: 12.5,
      remaining: 37.5,
      unit: 'USD',
    },
    rate_limits: [{ window: '1m', limit: 60 }],
  })

  assert.deepEqual(parsed, {
    kind: 'quota_limited',
    limitUsd: 50,
    usedUsd: 12.5,
    remainingUsd: 37.5,
    unit: 'USD',
    rateLimits: [{ window: '1m', limit: 60 }],
  })
})

test('parseV1UsagePayload parses mode=unrestricted + subscription shape', () => {
  const subscription = {
    plan_name: 'pro',
    daily_usage_usd: 3.25,
    expires_at: '2026-12-31T00:00:00Z',
  }
  const parsed = parseV1UsagePayload({
    mode: 'unrestricted',
    subscription,
  })

  assert.deepEqual(parsed, {
    kind: 'subscription',
    dailyUsageUsd: 3.25,
    raw: subscription,
  })
})

test('parseV1UsagePayload parses mode=unrestricted + balance shape', () => {
  const parsed = parseV1UsagePayload({
    mode: 'unrestricted',
    balance: 24.8,
    remaining: 24.8,
    unit: 'USD',
  })

  assert.deepEqual(parsed, {
    kind: 'balance',
    balanceUsd: 24.8,
    remainingUsd: 24.8,
    unit: 'USD',
  })
})

test('parseV1UsagePayload parses flat balance/remaining without explicit mode', () => {
  const parsed = parseV1UsagePayload({
    balance: 9.5,
    remaining: 9.5,
  })

  assert.deepEqual(parsed, {
    kind: 'balance',
    balanceUsd: 9.5,
    remainingUsd: 9.5,
    unit: 'USD',
  })
})

test('parseV1UsagePayload returns null for invalid, non-object, or enveloped inputs', () => {
  assert.equal(parseV1UsagePayload(null), null)
  assert.equal(parseV1UsagePayload(undefined), null)
  assert.equal(parseV1UsagePayload('not-an-object'), null)
  assert.equal(parseV1UsagePayload(123), null)
  assert.equal(parseV1UsagePayload([]), null)
  assert.equal(parseV1UsagePayload({ unknown: true }), null)
  // Flat JSON contract: wrapped { data: ... } is not a valid /v1/usage payload
  assert.equal(parseV1UsagePayload({ code: 0, data: { balance: 10 } }), null)
  // Missing numeric fields in quota_limited must NOT fabricate 0
  assert.equal(
    parseV1UsagePayload({ mode: 'quota_limited', quota: { limit: 10 } }),
    null,
  )
})
