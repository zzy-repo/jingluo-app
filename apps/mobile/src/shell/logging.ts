/**
 * 诊断日志在移动壳里的**唯一入口**（门面 + 离线环形埋点持久化与抢刷）。
 *
 * 约定：对 `../../../../src/services/diagnostics/public.js` 全文件只保留**一条** import，
 * 确保 `check-mono-boundaries` 的 `MONO-CROSS-PKG-REL` 计数不变。
 */
import {
  record as rawRecord,
  recordAction as rawRecordAction,
  recordError as rawRecordError,
  buildMeta,
  REASON,
  type LogReason,
  FEEDBACK_SCHEMA_VERSION,
  type EventKind,
  type LogEntry,
  type LogLevel,
  type LogSnapshot,
  type SystemInfo,
  buildLogView,
  formatEntryForCopy,
  isFilterActive,
  kindsPresent,
  toggleSelection,
  type LogFamily,
  buildFeedbackExport,
  redact,
} from '../../../../src/services/diagnostics/public.js'

export {
  buildMeta,
  REASON,
  type LogReason,
  FEEDBACK_SCHEMA_VERSION,
  type EventKind,
  type LogEntry,
  type LogLevel,
  type LogSnapshot,
  type SystemInfo,
  buildLogView,
  formatEntryForCopy,
  isFilterActive,
  kindsPresent,
  toggleSelection,
  type LogFamily,
  buildFeedbackExport,
  redact,
}

export const OFFLINE_TELEMETRY_LIMIT = 200
export const TELEMETRY_QUEUE_STORAGE_KEY = 'jingluo.telemetry.ring.v1'

export type TelemetryPersistence = {
  read(): Promise<string | null> | string | null
  write(value: string): Promise<void> | void
  erase?: () => Promise<void> | void
}

export type TelemetryBatchReporter = (entries: readonly LogEntry[], reason: string) => Promise<void> | void

export type LastFailureDiagnostic = {
  readonly requestId?: string
  readonly category: string
  readonly code?: string
  readonly at: number
  readonly msg: string
}

const FORBIDDEN_TELEMETRY_KEY =
  /(?:api[_-]?key|token|secret|password|authorization|cookie|signature|credential|card(?:no|key|code)?|kami|pin|phone|device[_-]?id|android[_-]?id|imei|oaid|chat.*(?:body|content|text)|prompt|messagecontent|^(?:content|body|text|message|messages|userText|assistantText|reply|response)$)/i
const FORBIDDEN_VALUE_PATTERNS: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{12,}/,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/i,
  /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}/,
]

const clipTelemetryText = (value: string, max = 300): string =>
  value.length > max ? `${value.slice(0, max)}…` : value

const scrubStringValue = (value: string): string => {
  let out = redact(value)
  for (const pattern of FORBIDDEN_VALUE_PATTERNS) {
    out = out.replace(pattern, '[REDACTED]')
  }
  return clipTelemetryText(out, 300)
}

const scrubMetaRecord = (
  meta: Record<string, string | number | boolean> | undefined,
): Record<string, string | number | boolean> | undefined => {
  if (meta === undefined) return undefined
  const out: Record<string, string | number | boolean> = {}
  let count = 0
  for (const [key, value] of Object.entries(meta)) {
    if (count >= 24) break
    if (FORBIDDEN_TELEMETRY_KEY.test(key)) continue
    if (typeof value === 'string') {
      out[key] = scrubStringValue(value)
      count += 1
    } else if (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) {
      out[key] = value
      count += 1
    }
  }
  return count > 0 ? out : undefined
}

const scrubEntry = (entry: LogEntry): LogEntry => {
  const meta = scrubMetaRecord(entry.meta)
  return {
    t: Number.isFinite(entry.t) ? entry.t : Date.now(),
    kind: entry.kind,
    level: entry.level,
    msg: scrubStringValue(entry.msg),
    ...(meta === undefined ? {} : { meta }),
  }
}

let telemetryRing: LogEntry[] = []
let lastFailure: LastFailureDiagnostic | null = null
let persistence: TelemetryPersistence | null = null
let batchReporter: TelemetryBatchReporter | null = null
let persistChain: Promise<void> = Promise.resolve()

const pushTelemetryRing = (entry: LogEntry): void => {
  const safe = scrubEntry(entry)
  telemetryRing.push(safe)
  if (telemetryRing.length > OFFLINE_TELEMETRY_LIMIT) {
    telemetryRing = telemetryRing.slice(telemetryRing.length - OFFLINE_TELEMETRY_LIMIT)
  }
  const meta = safe.meta
  const reqIdRaw = meta?.requestId ?? meta?.['gateway.requestId'] ?? meta?.['request.id']
  const requestId = typeof reqIdRaw === 'string' && reqIdRaw.trim() !== '' ? reqIdRaw.trim() : undefined
  const codeRaw = meta?.upstreamCode ?? meta?.reason
  const code = typeof codeRaw === 'string' && codeRaw.trim() !== '' ? codeRaw.trim() : undefined
  if (safe.level === 'error' || safe.kind === 'error' || safe.kind === 'net_error' ||
      (safe.level === 'warn' && (code !== undefined || requestId !== undefined))) {
    const category =
      safe.kind === 'net_error' ? 'network'
        : typeof meta?.stage === 'string' && meta.stage !== '' ? meta.stage
          : safe.kind
    lastFailure = {
      ...(requestId === undefined ? {} : { requestId }),
      category,
      ...(code === undefined ? {} : { code }),
      at: safe.t,
      msg: safe.msg,
    }
  }
}

const schedulePersist = (): void => {
  const store = persistence
  if (store === null) return
  const snapshot = JSON.stringify(telemetryRing)
  persistChain = persistChain
    .then(async () => {
      await store.write(snapshot)
    })
    .catch(() => undefined)
}

export const bindTelemetryPersistence = (store: TelemetryPersistence | null): void => {
  persistence = store
}

export const bindTelemetryBatchReporter = (reporter: TelemetryBatchReporter | null): void => {
  batchReporter = reporter
}

export const restoreOfflineTelemetry = async (): Promise<number> => {
  const store = persistence
  if (store === null) return 0
  try {
    const raw = await store.read()
    if (typeof raw !== 'string' || raw.trim() === '') return 0
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return 0
    const restored: LogEntry[] = []
    for (const item of parsed) {
      if (typeof item !== 'object' || item === null) continue
      const candidate = item as Partial<LogEntry>
      if (typeof candidate.t !== 'number' || typeof candidate.kind !== 'string' ||
          typeof candidate.level !== 'string' || typeof candidate.msg !== 'string') {
        continue
      }
      restored.push(scrubEntry(candidate as LogEntry))
    }
    if (restored.length === 0) return 0
    const merged = [...restored, ...telemetryRing]
    telemetryRing = merged.slice(Math.max(0, merged.length - OFFLINE_TELEMETRY_LIMIT))
    return restored.length
  } catch {
    return 0
  }
}

export const flushOfflineTelemetry = async (
  options: { readonly reason?: string } = {},
): Promise<{ readonly persisted: boolean; readonly reported: boolean; readonly count: number }> => {
  const snapshot = telemetryRing.map((entry) => ({ ...entry }))
  let persisted = false
  if (persistence !== null) {
    try {
      await persistence.write(JSON.stringify(snapshot))
      persisted = true
    } catch {
      persisted = false
    }
  }
  let reported = false
  if (batchReporter !== null && snapshot.length > 0) {
    try {
      await batchReporter(snapshot, options.reason ?? 'flush')
      reported = true
    } catch {
      reported = false
    }
  }
  return { persisted, reported, count: snapshot.length }
}

export const getOfflineTelemetryEntries = (limit = OFFLINE_TELEMETRY_LIMIT): readonly LogEntry[] => {
  const capped = Math.max(0, Math.floor(limit))
  if (capped === 0 || telemetryRing.length === 0) return []
  return telemetryRing.slice(Math.max(0, telemetryRing.length - capped)).map((entry) => ({ ...entry }))
}

export const getLastFailureDiagnostic = (): LastFailureDiagnostic | null =>
  lastFailure === null ? null : { ...lastFailure }

export const clearOfflineTelemetry = async (): Promise<void> => {
  telemetryRing = []
  lastFailure = null
  if (persistence !== null) {
    try {
      if (persistence.erase !== undefined) await persistence.erase()
      else await persistence.write('[]')
    } catch {
      // ignore storage errors
    }
  }
}

export const record = (
  ...args: Parameters<typeof rawRecord>
): ReturnType<typeof rawRecord> => {
  const entry = rawRecord(...args)
  pushTelemetryRing({
    ...entry,
    ...(args[3] === undefined ? {} : { meta: { ...args[3], ...entry.meta } }),
  })
  schedulePersist()
  return entry
}

export const recordAction = (
  ...args: Parameters<typeof rawRecordAction>
): ReturnType<typeof rawRecordAction> => {
  const entry = rawRecordAction(...args)
  const meta = args[2]
  pushTelemetryRing({
    t: Date.now(),
    kind: 'nav',
    level: 'info',
    msg: args[1] === undefined ? `action:${args[0]}` : `action:${args[0]}:${args[1]}`,
    ...(meta === undefined ? {} : { meta }),
  })
  schedulePersist()
  return entry
}

export const recordError = (
  ...args: Parameters<typeof rawRecordError>
): ReturnType<typeof rawRecordError> => {
  const entry = rawRecordError(...args)
  pushTelemetryRing({
    ...entry,
    ...(args[1] === undefined ? {} : { meta: { ...args[1], ...entry.meta } }),
  })
  schedulePersist()
  return entry
}
