import { allowDiagnosticValue as allowed } from './safeDiagnosticValues.js'

const NATIVE_REASONS = [
  'capability-blocked', 'host-unavailable', 'timeout', 'webview-load-failed', 'payload-not-json',
  'payload-shape', 'db-name-mismatch', 'unknown-schema-version', 'missing-required-store',
  'read-failed', 'db-would-be-created', 'db-not-observed', 'identity-uncertain', 'location-not-inspected',
  'attachment-batch-incomplete', 'attachment-memory-cap', 'attachment-too-large', 'closed', 'concurrent-read',
] as const
const NATIVE_BRIDGE_CODES = [
  'timeout', 'webview-unavailable', 'bridge-missing', 'page-error', 'load-failed', 'render-process-gone',
  'batch-too-large', 'header-too-large', 'batch-count-cap', 'accumulated-cap', 'insufficient-space',
  'protocol', 'concurrent-read', 'bad-options',
  'native-threw', 'host-malformed-payload',
] as const
export const allowLegacyNativeBridgeCode = (code: unknown) => allowed(NATIVE_BRIDGE_CODES, code)

const NATIVE_STAGES = ['inspect-locations', 'inspect-identity', 'webview-exchange', 'parse-messages'] as const
const GATE_PHASES = ['probe-failed', 'unreadable', 'version-unknown', 'capability-blocked'] as const
const GATE_STEPS = ['check-migration-marker', 'check-fresh-install-marker', 'probe-legacy-store',
  'write-fresh-install-marker', 'open-sqlite', 'init-schema'] as const
const BACKUP_STATUSES = ['available', 'absent', 'unknown'] as const
const TARGET_STATUSES = ['absent', 'empty', 'has-sessions', 'unknown'] as const

const LEGACY_PROBE_FAILURES = GATE_PHASES.flatMap((phase) => [
  `legacy-store-${phase}`,
  `legacy-store-${phase}-backup-available`,
  `legacy-store-${phase}-backup-unknown`,
])
export const isLegacyProbeFailure = (code: unknown): boolean =>
  typeof code === 'string' && LEGACY_PROBE_FAILURES.includes(code)

// Only fixed-vocabulary facts, never reasons/details as free text, timestamps, paths or records.
export const sanitizeStartupRescueEvidence = (input: {
  readonly nativeReason?: unknown
  readonly nativeBridgeCode?: unknown
  readonly nativeStage?: unknown
  readonly gatePhase?: unknown
  readonly gateTrace?: unknown
  readonly backupStatus?: unknown
  readonly targetStatus?: unknown
  readonly observedBytes?: unknown
  readonly limitBytes?: unknown
}) => {
  const gateTrace: Array<(typeof GATE_STEPS)[number]> = []
  if (Array.isArray(input.gateTrace)) {
    for (const raw of input.gateTrace) {
      const step = allowed(GATE_STEPS, raw)
      if (step !== null && !gateTrace.includes(step)) gateTrace.push(step)
    }
  }
  const nativeBridgeCode = allowLegacyNativeBridgeCode(input.nativeBridgeCode)
  const { observedBytes, limitBytes } = input
  const validBytes =
    typeof observedBytes === 'number' && Number.isSafeInteger(observedBytes) && observedBytes >= 0 &&
    typeof limitBytes === 'number' && Number.isSafeInteger(limitBytes) && limitBytes > 0
  const sizeEvidence =
    validBytes && (
      ((nativeBridgeCode === 'header-too-large' || nativeBridgeCode === 'batch-too-large' || nativeBridgeCode === 'accumulated-cap') && observedBytes > limitBytes) ||
      (nativeBridgeCode === 'insufficient-space' && observedBytes < limitBytes)
    )
      ? { observedBytes, limitBytes }
      : {}
  return {
    nativeReason: allowed(NATIVE_REASONS, input.nativeReason),
    nativeBridgeCode,
    ...sizeEvidence,
    nativeStage: allowed(NATIVE_STAGES, input.nativeStage),
    gatePhase: allowed(GATE_PHASES, input.gatePhase),
    gateTrace,
    backupStatus: allowed(BACKUP_STATUSES, input.backupStatus),
    targetStatus: allowed(TARGET_STATUSES, input.targetStatus),
  }
}

export type StartupRescueEvidence = ReturnType<typeof sanitizeStartupRescueEvidence>
