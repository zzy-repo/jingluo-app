import type {
  NativeAttachmentFormat,
  NativeAttachmentHost,
  NativeParseFailureCode,
} from '@jingluo/attachment-sdk/ports'
import { REASON, record as recordDiagnostic } from '../logging.js'

/** Private shell-to-Expo contract. Never import this adapter in chat business code. */
export type SpecializedAttachmentModule = {
  capabilities(): unknown
  extract(format: string, bytes: Uint8Array, maxChars: number): Promise<unknown>
}

export type SpecializedAttachmentHostOptions = {
  readonly recordTelemetry?: typeof recordDiagnostic
}

const FORMATS = ['pdf', 'docx', 'xlsx', 'pptx'] as const satisfies readonly NativeAttachmentFormat[]
const FAILURES: readonly NativeParseFailureCode[] = [
  'encrypted', 'corrupt', 'unsupported', 'too-large', 'no-capability', 'cancelled', 'native-crash',
]
const recordOf = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined

const sanitizeExtractDiag = (
  raw: unknown,
  fallbackFormat: NativeAttachmentFormat,
  fallbackEngine: string,
): string => {
  const rec = recordOf(raw)
  const format = typeof rec?.format === 'string' && rec.format.trim() !== '' ? rec.format.trim().slice(0, 16) : fallbackFormat
  const sizeBucket = typeof rec?.sizeBucket === 'string' && rec.sizeBucket.trim() !== '' ? rec.sizeBucket.trim().slice(0, 24) : 'unknown'
  const sdkInt = typeof rec?.sdkInt === 'number' && Number.isFinite(rec.sdkInt) ? Math.trunc(rec.sdkInt) : -1
  const engine = typeof rec?.engine === 'string' && rec.engine.trim() !== '' ? rec.engine.trim().slice(0, 64) : fallbackEngine
  return `format=${format};sizeBucket=${sizeBucket};sdkInt=${sdkInt};engine=${engine}`
}

// An ordered, synchronous description of installed engines is essential for cache identity.
// A missing or malformed module must not steal routing from the legacy parsers.
export const createSpecializedAttachmentHost = (
  module: SpecializedAttachmentModule | null | undefined,
  options: SpecializedAttachmentHostOptions = {},
): NativeAttachmentHost | undefined => {
  if (!module) return undefined
  let capabilities: Record<string, unknown> | undefined
  try {
    capabilities = recordOf(module.capabilities())
  } catch {
    return undefined
  }
  const engines = recordOf(capabilities?.engines)
  const maxBytes = capabilities?.maxBytes
  if (capabilities?.abi !== 1 || !engines || typeof maxBytes !== 'number' ||
      !Number.isSafeInteger(maxBytes) || maxBytes <= 0) return undefined
  const formats = FORMATS.filter((format) => Object.hasOwn(engines, format))
  if (formats.length === 0 || formats.length !== Object.keys(engines).length) return undefined
  const entries: string[] = []
  for (const format of formats) {
    const version = engines[format]
    if (typeof version !== 'string' || !/^[a-z][a-z0-9-]*-[0-9][a-z0-9.-]*$/.test(version)) return undefined
    entries.push(`${format}=${version}`)
  }
  const recordTelemetry = options.recordTelemetry ?? recordDiagnostic
  const reportFailure = (
    rawCode: string,
    format: NativeAttachmentFormat,
    diag: unknown,
  ): void => {
    try {
      recordTelemetry('warning', 'warn', 'attachment.native.extract_failed', {
        stage: 'chat.upload',
        event: 'attachment.native.extract_failed',
        reason: REASON.fileInvalid,
        upstreamCode: rawCode,
        detail: sanitizeExtractDiag(diag, format, String(engines[format] ?? 'unknown')),
      })
    } catch {
      // Telemetry must never break parser failure semantics.
    }
  }

  return {
    formats,
    engineVersion: entries.join(';'),
    parse: async ({ bytes, maxChars, name, mimeType }, signal) => {
      if (signal?.aborted) return { ok: false, code: 'cancelled' }
      if (bytes.byteLength > maxBytes || !Number.isSafeInteger(maxChars) || maxChars <= 0) {
        return { ok: false, code: 'too-large' }
      }
      // SDK routes by extension first, then MIME. Use the same public MIME set for these
      // formats so a MIME-only selection cannot accidentally reach the wrong native engine.
      const dot = name.lastIndexOf('.')
      const extension = dot < 0 ? '' : name.slice(dot + 1).toLowerCase()
      const mime = mimeType.toLowerCase()
      const mimeFormat = FORMATS.find((candidate) => MIME[candidate] === mime)
      const format = FORMATS.find((candidate) => candidate === extension) ??
        (NON_NATIVE_EXTENSIONS.has(extension) ? undefined : mimeFormat)
      if (!format || !formats.includes(format)) return { ok: false, code: 'unsupported' }
      let result: Record<string, unknown> | undefined
      try {
        result = recordOf(await module.extract(format, bytes, maxChars))
      } catch {
        reportFailure('native-crash', format, undefined)
        return { ok: false, code: 'native-crash' }
      }
      if (signal?.aborted) return { ok: false, code: 'cancelled' }
      if (result?.ok === false) {
        const rawCode = typeof result.code === 'string' && result.code !== '' ? result.code : 'corrupt'
        reportFailure(rawCode, format, result.diag)
        if (FAILURES.includes(rawCode as NativeParseFailureCode)) {
          return { ok: false, code: rawCode as NativeParseFailureCode }
        }
        return { ok: false, code: rawCode === 'busy' ? 'native-crash' : 'corrupt' }
      }
      if (result?.ok !== true || typeof result.text !== 'string' || result.text.trim().length === 0) {
        reportFailure('corrupt', format, result?.diag)
        return { ok: false, code: 'corrupt' }
      }
      if (result.text.length > maxChars) return { ok: false, code: 'too-large' }
      return { ok: true, format, text: result.text, warnings: [] }
    },
  }
}

const NON_NATIVE_EXTENSIONS = new Set(['doc', 'xls', 'ppt', 'txt', 'log', 'md', 'markdown', 'htm', 'html'])

const MIME = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
} as const
