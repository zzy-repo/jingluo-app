/** Startup update-gate projection & timeout-bounded manifest fetch with stale-snapshot fail-open fallback. */
import {
  decideGate, decideStartupGate, fetchManifestWithTimeout, confirmForcedUpdate, MANIFEST_TIMEOUT_MS, planStartupCheck, releaseUrl,
} from '../../../../src/features/updates/index.js'
import type {
  StartupGateInput, GateDecision, ManifestFetchDeps, ManifestFetchOutcome, StartupSnapshot,
} from '../../../../src/features/updates/index.js'
import { readOnlyModeForGate, toShellSnapshot } from '../../../../src/features/updates/index.js'
import type { ShellReadOnlySnapshot, ArtifactVariant, UpdateChannel, UpdateManifestPort } from '../../../../src/features/updates/index.js'

export { fetchManifestWithTimeout, confirmForcedUpdate, MANIFEST_TIMEOUT_MS, releaseUrl }
export type { ArtifactVariant, UpdateChannel, UpdateManifestPort, StartupSnapshot, StartupGateInput, GateDecision, ShellReadOnlySnapshot }

export type StartupUpdateGateState = {
  readonly gate: GateDecision
  readonly readOnly: ShellReadOnlySnapshot
  readonly fromSnapshot: boolean
  readonly fallbackReason?: 'timeout' | 'network' | 'manifest'
}

export const deriveStartupUpdateGate = (input: StartupGateInput): StartupUpdateGateState => {
  const result = decideStartupGate(input)
  return {
    gate: result.decision,
    readOnly: toShellSnapshot(readOnlyModeForGate(result.decision, input.now)),
    fromSnapshot: result.fromSnapshot,
  }
}

export type StartupUpdateCheckFallbackInput = Omit<StartupGateInput, 'fetchOutcome'> & {
  readonly port: ManifestFetchDeps['port']
  readonly timeoutMs?: number
  readonly setTimeoutFn?: ManifestFetchDeps['setTimeoutFn']
  readonly clearTimeoutFn?: ManifestFetchDeps['clearTimeoutFn']
}

export const resolveStartupUpdateGateWithFallback = async (
  input: StartupUpdateCheckFallbackInput,
): Promise<StartupUpdateGateState> => {
  const plan = planStartupCheck({
    versionCode: input.versionCode, platform: input.platform,
    lastCheckedAt: input.lastCheckedAt, now: input.now, snapshot: input.snapshot,
  })
  if (plan.action !== 'fetch') return deriveStartupUpdateGate(input)

  let outcome: ManifestFetchOutcome
  try {
    outcome = await fetchManifestWithTimeout({
      port: input.port,
      ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
      ...(input.setTimeoutFn === undefined ? {} : { setTimeoutFn: input.setTimeoutFn }),
      ...(input.clearTimeoutFn === undefined ? {} : { clearTimeoutFn: input.clearTimeoutFn }),
    })
  } catch {
    outcome = { ok: false, reason: 'network', detail: 'manifest fetch threw unexpectedly' }
  }
  if (outcome.ok) return deriveStartupUpdateGate({ ...input, fetchOutcome: outcome })

  const snapshot = input.snapshot
  if (snapshot !== null && Array.isArray(snapshot.rows) && Number.isFinite(snapshot.savedAt)) {
    const decision = decideGate({
      manifestRows: snapshot.rows, versionCode: input.versionCode, variant: input.variant,
      channel: input.channel, platform: input.platform, now: input.now,
      fromSnapshot: true, snapshotAgeMs: Math.max(0, input.now - snapshot.savedAt), snoozeUntil: input.snoozeUntil,
    })
    return {
      gate: decision,
      readOnly: toShellSnapshot(readOnlyModeForGate(decision, input.now)),
      fromSnapshot: true,
      fallbackReason: outcome.reason,
    }
  }
  return { ...deriveStartupUpdateGate({ ...input, fetchOutcome: outcome }), fallbackReason: outcome.reason }
}
