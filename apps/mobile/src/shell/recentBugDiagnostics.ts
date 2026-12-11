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
] as const

export const RECENT_BUG_LIMIT = 20
export const RECENT_DIAGNOSTIC_LOG_LIMIT = 30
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
    const capped = Math.max(1, Math.min(RECENT_DIAGNOSTIC_LOG_LIMIT, Math.floor(limit)))
    const merged: { readonly sortAt: number; readonly event: SanitizedDiagnosticEvent }[] = []
    for (const item of runtime.recent(RECENT_BUG_LIMIT)) {
      merged.push({
        sortAt: item.time,
        event: {
          source: 'bug',
          kind: 'bug',
          level: 'error',
          message: item.code,
          code: item.code,
          utcMinute: item.utcMinute,
        },
      })
    }
    for (const startup of startupFeedbackDiagnostics.entries()) {
      const code = startup.failureCode ?? startup.outcome
      const parsedAt = Date.parse(startup.utcMinute)
      const sortAt = Number.isFinite(parsedAt) ? parsedAt : 0
      merged.push({
        sortAt,
        event: {
          source: 'startup',
          kind: 'startup',
          level: startup.outcome === 'blocked' ? 'error' : 'warn',
          message: redact(startup.stage ? `${startup.stage}:${code}` : code),
          code: redact(code),
          utcMinute: startup.utcMinute,
        },
      })
    }
    for (const entry of getOfflineTelemetryEntries(capped)) {
      const reqId = typeof entry.meta?.requestId === 'string' ? entry.meta.requestId : undefined
      const code = typeof entry.meta?.upstreamCode === 'string'
        ? entry.meta.upstreamCode
        : typeof entry.meta?.reason === 'string'
          ? entry.meta.reason
          : undefined
      merged.push({
        sortAt: entry.t,
        event: {
          source: 'telemetry',
          kind: entry.kind,
          level: entry.level,
          message: redact(entry.msg),
          utcMinute: toUtcMinute(entry.t),
          ...(reqId === undefined ? {} : { requestId: reqId }),
          ...(code === undefined ? {} : { code }),
        },
      })
    }
    merged.sort((a, b) => a.sortAt - b.sortAt)
    return merged.slice(Math.max(0, merged.length - capped)).map((item) => item.event)
  },
  text() {
    const text = runtime.text()
    const startup = startupFeedbackDiagnostics.entries()
    if (startup.length === 0) return text
    return JSON.stringify({ schemaVersion: 1, events: text === null ? [] : JSON.parse(text).events, startup }, null, 2)
  },
}
