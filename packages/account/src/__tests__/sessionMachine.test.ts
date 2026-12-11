import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  applyModelKey,
  applySignedIn,
  applySignedOut,
  applySwitchedIn,
  applyTokenRefresh,
  beginTransition,
  createInitialSnapshot,
  emptyModelKeySlot,
  isStaleEpoch,
} from '../pure/sessionMachine.js'
import {
  selectAccessToken,
  selectAccountId,
  selectIsSignedIn,
  selectModelKey,
  selectNeedsRefresh,
  selectSessionFingerprint,
} from '../pure/selectors.js'
import type { AuthTokens, TokenSlot } from '../types.js'

const tokensFor = (accountId: string, accessToken = 'tok-1'): AuthTokens => ({
  identity: {
    accountId,
    email: `${accountId}@example.com`,
    displayName: `User ${accountId}`,
  },
  accessToken,
  refreshToken: `ref-${accountId}`,
  expiresAtMs: 100_000,
})

describe('sessionMachine', () => {
  it('applySignedOut atomically increments epoch and clears identity, token, and modelKey.ownerAccountId', () => {
    const initial = createInitialSnapshot()
    const signedIn = applySignedIn(
      initial,
      initial.epoch,
      tokensFor('acct-a', 'tok-a'),
      { ownerAccountId: 'acct-a', key: 'sk-a' },
    )
    assert.equal(signedIn.applied, true)
    assert.equal(signedIn.snapshot.phase, 'signedIn')
    assert.equal(signedIn.snapshot.identity?.accountId, 'acct-a')
    assert.equal(signedIn.snapshot.modelKey.ownerAccountId, 'acct-a')

    const beforeEpoch = signedIn.snapshot.epoch
    const signedOut = applySignedOut(signedIn.snapshot)

    assert.equal(signedOut.epoch, beforeEpoch + 1)
    assert.equal(signedOut.phase, 'signedOut')
    assert.equal(signedOut.identity, null)
    assert.equal(signedOut.token, null)
    assert.equal(signedOut.modelKey.ownerAccountId, null)
    assert.equal(signedOut.modelKey.key, null)
    assert.deepEqual(signedOut.modelKey, emptyModelKeySlot)
    assert.equal(signedOut.lastError, null)
    assert.equal(selectAccountId(signedOut), null)
    assert.equal(selectIsSignedIn(signedOut), false)
    assert.equal(selectModelKey(signedOut), null)
  })

  it('applySignedIn increments epoch and keeps modelKey scoped to owner', () => {
    const initial = createInitialSnapshot()
    const res = applySignedIn(
      initial,
      initial.epoch,
      tokensFor('acct-a', 'tok-a'),
      { ownerAccountId: 'acct-a', key: 'sk-a' },
    )
    assert.equal(res.applied, true)
    assert.equal(res.snapshot.epoch, initial.epoch + 1)
    assert.equal(selectAccountId(res.snapshot), 'acct-a')
    assert.equal(selectModelKey(res.snapshot), 'sk-a')

    // Foreign modelKey passed to applySignedIn must NOT leak into new owner's slot
    const leakedAttempt = applySignedIn(
      res.snapshot,
      res.snapshot.epoch,
      tokensFor('acct-b', 'tok-b'),
      { ownerAccountId: 'acct-a', key: 'sk-a-leaked' },
    )
    assert.equal(leakedAttempt.applied, true)
    assert.equal(leakedAttempt.snapshot.epoch, res.snapshot.epoch + 1)
    assert.equal(leakedAttempt.snapshot.modelKey.ownerAccountId, 'acct-b')
    assert.equal(leakedAttempt.snapshot.modelKey.key, null)
    assert.equal(selectModelKey(leakedAttempt.snapshot), null)
  })

  it('applyTokenRefresh rejects stale epoch and preserves modelKey on valid epoch', () => {
    const initial = createInitialSnapshot()
    const signedIn = applySignedIn(
      initial,
      initial.epoch,
      tokensFor('acct-a', 'tok-1'),
      { ownerAccountId: 'acct-a', key: 'sk-a' },
    )
    assert.equal(signedIn.applied, true)

    const validRefreshToken: TokenSlot = {
      accessToken: 'tok-2',
      refreshToken: 'ref-2',
      expiresAtMs: 200_000,
    }

    // Valid epoch applies refresh and keeps modelKey intact
    const refreshed = applyTokenRefresh(signedIn.snapshot, signedIn.snapshot.epoch, validRefreshToken)
    assert.equal(refreshed.applied, true)
    assert.equal(selectAccessToken(refreshed.snapshot), 'tok-2')
    assert.equal(selectModelKey(refreshed.snapshot), 'sk-a')

    // After sign-out (epoch bumped), old epoch refresh must be rejected
    const staleEpoch = refreshed.snapshot.epoch
    const signedOut = applySignedOut(refreshed.snapshot)
    assert.equal(isStaleEpoch(signedOut, staleEpoch), true)

    const staleRefresh = applyTokenRefresh(signedOut, staleEpoch, {
      accessToken: 'tok-stale',
      refreshToken: 'ref-stale',
      expiresAtMs: 300_000,
    })
    assert.equal(staleRefresh.applied, false)
    if (!staleRefresh.applied) {
      assert.equal(staleRefresh.reason, 'stale')
    }
    assert.equal(staleRefresh.snapshot.phase, 'signedOut')
    assert.equal(selectAccessToken(staleRefresh.snapshot), null)
  })

  it('selectors handle signedOut, modelKey mismatch, refresh window, and fingerprint', () => {
    const initial = createInitialSnapshot()
    assert.equal(selectAccountId(initial), null)
    assert.equal(selectNeedsRefresh(initial, 50_000, 10_000), false)
    assert.equal(selectSessionFingerprint(initial), 'anonymous#0#signedOut')

    const transitioning = beginTransition(initial, 'authenticating')
    assert.equal(transitioning.epoch, 1)

    const switched = applySwitchedIn(
      transitioning,
      transitioning.epoch,
      { accountId: 'acct-b', email: 'b@example.com', displayName: 'B' },
      { accessToken: 'tok-b', refreshToken: null, expiresAtMs: 60_000 },
      { ownerAccountId: 'acct-b', key: 'sk-b' },
    )
    assert.equal(switched.applied, true)
    assert.equal(selectNeedsRefresh(switched.snapshot, 55_000, 10_000), true)
    assert.equal(selectNeedsRefresh(switched.snapshot, 40_000, 10_000), false)

    const mismatched = applyModelKey(switched.snapshot, 'acct-other', 'sk-other')
    assert.equal(selectModelKey(mismatched), null)
  })
})
