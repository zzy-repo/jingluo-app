import { allowDiagnosticValue as allowed } from './safeDiagnosticValues.js'
import { isLegacyProbeFailure, sanitizeStartupRescueEvidence } from './startupRescueEvidence.js'

export const STARTUP_FEEDBACK_KEY = 'startup-feedback-v1'
const RETAIN = 3
const DAY = 86_400_000
const STEPS = ['assemble', 'read-persistence', 'migrate', 'enter-ui'] as const
const SUB_STAGES = [
  'legacy-gate', 'sqlite-open', 'sqlite-schema', 'revision-ensure',
  'backup-crypto-probe', 'backup-key-store', 'file-objects-migration',
  'pending-import-settle', 'native-bridge-verify', 'isolated-merge',
  'feature-ports', 'legacy-slot', 'read-persistence', 'migrate', 'verify-ready',
] as const
const OUTCOMES = ['ready', 'blocked', 'recovering', 'version-too-new'] as const
const CODES = [
  'assembly-contract', 'assembly-failed', 'missing-port', 'unknown-platform',
  'main-database-unverified', 'migration-failed', 'legacy-migration-refused', 'legacy-migration-failed',
  'recovery-failed', 'legacy-migration-incomplete', 'legacy-migration-interrupted',
  'legacy-migration-interrupted-backup-available', 'sqlite-open-failed', 'sqlite-pragma-failed',
  'sqlite-verify-failed', 'sqlite-schema-failed', 'sqlite-revision-failed',
  'backup-crypto-probe-failed', 'backup-key-store-failed', 'backup-key-provision-failed',
  'native-bridge-marker-missing', 'native-bridge-source-missing', 'native-staged-object-store-missing',
  'native-bridge-verify-failed', 'file-objects-migration-failed', 'pending-import-settle-failed',
  'isolated-merge-failed', 'startup-data-unreadable', 'legacy-slot-unverified',
  'port-assembly-failed', 'environment-assembly-failed',
  'legacy-bytes-unreadable', 'digest-conflict', 'staging-unverified', 'publish-unverified',
  'commit-raced', 'reconcile-mismatch', 'protection-unavailable', 'protection-unverified',
  'clear-not-approved', 'clear-precondition-failed',
  'schema-not-applied', 'assembly-unavailable', 'restore-not-committed',
  'file-port-unavailable', 'file-port-corrupt', 'file-port-not-found', 'file-port-invalid-path',
  'first-run-marker-write-failed', 'backup-recovery-unverified',
  'startup-session-list-unreadable', 'startup-session-unreadable', 'startup-migrated-sessions-missing',
] as const
export interface StartupFeedbackPort {
  get(key: string): Promise<string | null>
  set(key: string, value: string): Promise<void>
}
const object = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' ? value as Record<string, unknown> : {}
const numericVersion = (value: unknown) =>
  typeof value === 'string' && /^\d{1,10}(?:\.\d{1,10}){0,3}$/u.test(value) ? value : null
const sanitize = (value: unknown) => {
  const v = object(value)
  const time = v.time
  const outcome = allowed(OUTCOMES, v.outcome)
  if (typeof time !== 'number' || !Number.isSafeInteger(time) || time < 0 || time > 8.64e15 || outcome === null) return null
  const probe = sanitizeStartupRescueEvidence(object(v.legacyProbe))
  const subStage = allowed(SUB_STAGES, v.subStage)
  return {
    time, outcome, retry: v.retry === true,
    isolated: v.isolated === true,
    stage: allowed(STEPS, v.stage),
    ...(subStage !== null ? { subStage } : {}),
    failureCode: outcome === 'ready' ? null : isLegacyProbeFailure(v.failureCode) ? v.failureCode as string : allowed(CODES, v.failureCode) ?? 'unknown',
    buildVersion: numericVersion(v.buildVersion),
    buildNumber: numericVersion(v.buildNumber),
    ...(probe.nativeStage || probe.nativeBridgeCode || probe.gatePhase ? { legacyProbe: probe } : {}),
  }
}

type Event = NonNullable<ReturnType<typeof sanitize>>

/** Best-effort diagnostics. Never gates boot or opens conversation storage. */
export function createStartupFeedbackDiagnostics(now = Date.now) {
  let events: Event[] = []
  let port: StartupFeedbackPort | undefined
  let queue = Promise.resolve()
  const listeners = new Set<() => void>()
  let revision = 0
  const publish = () => {
    revision++
    listeners.forEach((listener) => listener())
  }
  const recent = () => {
    const current = now()
    return events.filter(({ time }) => time <= current && current - time <= DAY)
  }
  const enqueue = (work: () => Promise<void>) => {
    queue = queue.then(work).catch(() => undefined)
    return queue
  }
  return {
    attach(next: StartupFeedbackPort) {
      if (port !== undefined) return queue
      port = next
      return enqueue(async () => {
        const raw = await next.get(STARTUP_FEEDBACK_KEY)
        if (!raw || raw.length > 2048) return
        const parsed: unknown = JSON.parse(raw)
        if (!Array.isArray(parsed) || parsed.length > RETAIN) return
        events = [...parsed.map(sanitize).filter((v) => v !== null), ...events]
          .sort((a, b) => a.time - b.time).slice(-RETAIN)
        events = recent()
        publish()
      })
    },
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    snapshot: () => revision,
    record(input: object) {
      const event = sanitize({ ...input, time: Math.floor(now() / 60_000) * 60_000 })
      if (event === null || (event.outcome === 'ready' && !event.retry && !event.isolated)) return queue
      events = [...recent(), event].slice(-RETAIN)
      publish()
      return enqueue(async () => {
        let retained = recent()
        while (retained.length > 1 && JSON.stringify(retained).length > 2048) retained = retained.slice(1)
        const payload = JSON.stringify(retained)
        if (payload.length <= 2048) await port?.set(STARTUP_FEEDBACK_KEY, payload)
      })
    },
    entries() {
      return recent().map(({ time, ...event }) => ({ ...event, utcMinute: new Date(time).toISOString().slice(0, 16) + 'Z' }))
    },
  }
}

export const startupFeedbackDiagnostics = createStartupFeedbackDiagnostics()
