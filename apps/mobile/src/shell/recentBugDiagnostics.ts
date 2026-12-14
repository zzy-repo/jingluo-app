import { getOfflineTelemetryEntries, redact } from './logging.js'
import { allowDiagnosticValue } from './safeDiagnosticValues.js'
import { startupFeedbackDiagnostics } from './startupFeedbackDiagnostics.js'

const BUG_CODES = [
  'startupUpdateCheckFailed',
  'chatModelSelectionReadFailed',
  'backupCryptoUnavailableInsecureContext',
  'accountSessionExpired',
  'accountSessionRestoreFailed',
  'installSessionCleanupFailed',
  'chatAssemblyUnavailable',
  'chatCheckpointReadFailed',
  'settingsUiStall',
] as const

export const RECENT_BUG_LIMIT = 20
export const RECENT_DIAGNOSTIC_LOG_LIMIT = 12
const MAX_SANITIZED_EVENT_LIMIT = 30
const TELEMETRY_SCAN_LIMIT = 60
const RECENT_WINDOW_MS = 24 * 60 * 60 * 1000
const MINUTE_MS = 60 * 1000

type BugCode = typeof BUG_CODES[number]
interface BugEvent {
  readonly code: BugCode
  readonly time: number
}

export interface SanitizedDiagnosticEvent {
  readonly source: 'bug' | 'startup' | 'telemetry'
  readonly kind: string
  readonly level?: string
  readonly message: string
  readonly utcMinute: string
  readonly requestId?: string
  readonly code?: string
}

const isRecent = (time: number, current: number): boolean =>
  time <= current && current - time <= RECENT_WINDOW_MS

const toUtcMinute = (time: number): string =>
  new Date(Math.floor(time / MINUTE_MS) * MINUTE_MS).toISOString().slice(0, 16) + 'Z'

/** Process-local only. No raw logs or payloads are read, stored or exported. */
export function createRecentBugDiagnostics(now: () => number = Date.now) {
  const events: BugEvent[] = []
  return {
    record(candidate: unknown): void {
      const code = allowDiagnosticValue(BUG_CODES, candidate)
      if (code === null) return
      const time = now()
      if (!Number.isFinite(time) || time < 0 || time > 8.64e15) return
      events.push({ code, time })
      if (events.length > RECENT_BUG_LIMIT) events.shift()
    },
    hasRecent(): boolean {
      const current = now()
      return events.some(({ time }) => isRecent(time, current))
    },
    recent(limit = RECENT_BUG_LIMIT): readonly { readonly code: BugCode; readonly time: number; readonly utcMinute: string }[] {
      const current = now()
      const recent = events.filter(({ time }) => isRecent(time, current))
      const capped = Math.max(0, Math.floor(limit))
      return recent.slice(Math.max(0, recent.length - capped)).map(({ code, time }) => ({
        code,
        time,
        utcMinute: toUtcMinute(time),
      }))
    },
    text(): string | null {
      const recent = this.recent(RECENT_BUG_LIMIT)
      if (recent.length === 0) return null
      return JSON.stringify({
        schemaVersion: 1,
        events: recent.map(({ code, utcMinute }) => ({ code, utcMinute })),
      }, null, 2)
    },
  }
}

const runtime = createRecentBugDiagnostics()
export const recentBugDiagnostics = {
  record: runtime.record,
  subscribeStartup: startupFeedbackDiagnostics.subscribe,
  startupSnapshot: startupFeedbackDiagnostics.snapshot,
  hasRecent: () => runtime.hasRecent() || startupFeedbackDiagnostics.entries().length > 0,
  recentSanitizedEvents(limit = RECENT_DIAGNOSTIC_LOG_LIMIT): readonly SanitizedDiagnosticEvent[] {
    const capped = Math.max(1, Math.min(MAX_SANITIZED_EVENT_LIMIT, Math.floor(limit)))
    const startupEntries = startupFeedbackDiagnostics.entries()
    const hasConcreteStartupFailure = startupEntries.some(
      (entry) =>
        entry.outcome === 'blocked' &&
        typeof entry.failureCode === 'string' &&
        entry.failureCode !== '' &&
        entry.failureCode !== 'unknown',
    )
    const merged: { readonly sortAt: number; readonly event: SanitizedDiagnosticEvent }[] = []
    for (const item of runtime.recent(RECENT_BUG_LIMIT)) {
      if (hasConcreteStartupFailure && item.code === 'chatAssemblyUnavailable') {
        continue
      }
      merged.push({
        sortAt: item.time,
        event: {
          source: 'bug',
          kind: 'bug',
          level: 'error',
          message: item.code,
          utcMinute: item.utcMinute,
        },
      })
    }
    for (const startup of startupEntries) {
      const code = startup.failureCode ?? startup.outcome
      const parsedAt = Date.parse(startup.utcMinute)
      const sortAt = Number.isFinite(parsedAt) ? parsedAt : 0
      const parts: string[] = [startup.stage ? `${startup.stage}:${code}` : code]
      if (startup.subStage) {
        parts.push(`sub=${startup.subStage}`)
      }
      if (startup.isolated) {
        parts.push('isolated=true')
      }
      if (startup.legacyProbe) {
        const probe = startup.legacyProbe
        if (probe.nativeReason) {
          parts.push(`reason=${probe.nativeReason}`)
        }
        if (probe.nativeBridgeCode) {
          parts.push(`bridge=${probe.nativeBridgeCode}`)
        }
        if (probe.targetStatus) {
          parts.push(`target=${probe.targetStatus}`)
        }
        if (probe.backupStatus) {
          parts.push(`backup=${probe.backupStatus}`)
        }
      }
      merged.push({
        sortAt,
        event: {
          source: 'startup',
          kind: 'startup',
          level: startup.outcome === 'blocked' ? 'error' : 'warn',
          message: redact(parts.join(' ')),
          utcMinute: startup.utcMinute,
        },
      })
    }
    for (const entry of getOfflineTelemetryEntries(TELEMETRY_SCAN_LIMIT)) {
      if (entry.level !== 'error' && entry.level !== 'warn') {
        continue
      }
      if (hasConcreteStartupFailure && entry.msg === 'app.boot.outcome') {
        continue
      }
      const reqId = typeof entry.meta?.requestId === 'string' ? entry.meta.requestId : undefined
      const extraTag = typeof entry.meta?.upstreamCode === 'string'
        ? entry.meta.upstreamCode
        : typeof entry.meta?.reason === 'string'
          ? entry.meta.reason
          : undefined
      const baseMsg = redact(entry.msg)
      const safeTag = extraTag !== undefined ? redact(extraTag) : undefined
      const message =
        safeTag !== undefined && safeTag !== '' && !baseMsg.includes(safeTag)
          ? `${baseMsg} (${safeTag})`
          : baseMsg
      merged.push({
        sortAt: entry.t,
        event: {
          source: 'telemetry',
          kind: entry.kind,
          level: entry.level,
          message,
          utcMinute: toUtcMinute(entry.t),
          ...(reqId === undefined ? {} : { requestId: reqId }),
        },
      })
    }
    merged.sort((a, b) => a.sortAt - b.sortAt)
    const folded: { event: SanitizedDiagnosticEvent; count: number }[] = []
    for (const item of merged) {
      const prev = folded[folded.length - 1]
      if (
        prev !== undefined &&
        prev.event.source === item.event.source &&
        prev.event.kind === item.event.kind &&
        prev.event.level === item.event.level &&
        prev.event.message === item.event.message &&
        prev.event.utcMinute === item.event.utcMinute &&
        prev.event.requestId === item.event.requestId
      ) {
        prev.count += 1
      } else {
        folded.push({ event: item.event, count: 1 })
      }
    }
    return folded
      .slice(Math.max(0, folded.length - capped))
      .map(({ event, count }) => (count > 1 ? { ...event, message: `${event.message} (x${count})` } : event))
  },
  text() {
    const text = runtime.text()
    const startup = startupFeedbackDiagnostics.entries()
    if (startup.length === 0) return text
    return JSON.stringify({ schemaVersion: 1, events: text === null ? [] : JSON.parse(text).events, startup }, null, 2)
  },
}
