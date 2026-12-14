import { stageLegacyJson, type LegacyJsonStage } from './legacyIdbJsonStage.js'
import { buildLegacyStagedReadHtml } from './legacyIdbStagedWebView.js'
import { LegacyInsufficientSpaceError, LegacyStageError, legacyStageStep } from './legacyStageError.js'

export const LEGACY_STAGED_WIRE_LIMITS = { frameBytes: 512 * 1024, totalBytes: 2 * 1024 * 1024 * 1024, frameCount: 32768 } as const
export const LEGACY_STAGED_OPEN_TIMEOUT_MS = 10 * 60_000

/** Native-only protocol consumer. The production array consumer must not opt in to this path. */
export interface LegacyNativeStagedHandle {
  readonly stageHandle: string
  readonly stageDigest: string
  readonly batches: number
  readonly bytes: number
  readonly stageProtocol?: 'units-v1' | 'fixed-v1'
}

export interface LegacyNativeStagePort {
  pull(handle: string, seq: number): Promise<string>
  release(handle: string): Promise<boolean>
}

const validHandle = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(value)

const safeReceiptCode = (value: unknown): string | undefined =>
  typeof value === 'string' && /^[a-z0-9-]+$/iu.test(value) ? value : undefined

/** A legacy array response cannot masquerade as a sealed native stage. */
export function parseLegacyNativeStageReceipt(raw: unknown): LegacyNativeStagedHandle {
  if (typeof raw !== 'string' || raw.length > 4096) throw new Error('Invalid legacy staging receipt')
  const item: unknown = JSON.parse(raw)
  if (typeof item === 'object' && item !== null && 'ok' in item && item.ok === false) {
    const rec = item as Record<string, unknown>
    if (rec.code === 'insufficient-space') {
      const observed = typeof rec.observedBytes === 'number' && Number.isFinite(rec.observedBytes) ? rec.observedBytes : 0
      const limit = typeof rec.limitBytes === 'number' && Number.isFinite(rec.limitBytes) ? rec.limitBytes : 16 * 1024 * 1024
      const detail = typeof rec.detail === 'string' && rec.detail.length > 0 ? rec.detail : undefined
      throw new LegacyInsufficientSpaceError(observed, limit, detail)
    }
    const code = safeReceiptCode(rec.code)
    throw new Error(code === undefined ? 'Invalid legacy staging receipt' : `Invalid legacy staging receipt (${code})`)
  }
  if (typeof item !== 'object' || item !== null === false ||
      !('ok' in item) || item.ok !== true || !('stageHandle' in item) || !validHandle(item.stageHandle) ||
      !('stageDigest' in item) || typeof item.stageDigest !== 'string' || !/^[a-f0-9]{64}$/u.test(item.stageDigest) ||
      !('batches' in item) || typeof item.batches !== 'number' || !Number.isSafeInteger(item.batches) || item.batches < 1 ||
      !('bytes' in item) || typeof item.bytes !== 'number' || !Number.isSafeInteger(item.bytes) || item.bytes < 1 ||
      !('messages' in item) || !Array.isArray(item.messages) || item.messages.length !== 0) {
    if (typeof item === 'object' && item !== null && 'messages' in item && Array.isArray(item.messages) && item.messages.length === 1) {
      const first = item.messages[0]
      if (typeof first === 'string') {
        try {
          const parsedFirst: unknown = JSON.parse(first)
          if (typeof parsedFirst === 'object' && parsedFirst !== null && 'ok' in parsedFirst && parsedFirst.ok === false) {
            const pageCode = safeReceiptCode((parsedFirst as Record<string, unknown>).code)
            if (pageCode !== undefined) {
              throw new Error(`Invalid legacy staging receipt (page:${pageCode})`)
            }
          }
        } catch (nested) {
          if (nested instanceof Error && nested.message.startsWith('Invalid legacy staging receipt (page:')) {
            throw nested
          }
        }
      }
    }
    throw new Error('Invalid legacy staging receipt')
  }
  const protocol = 'stageProtocol' in item ? item.stageProtocol : undefined
  if (protocol !== undefined && protocol !== 'units-v1' && protocol !== 'fixed-v1') throw new Error('Invalid staging protocol')
  return { stageHandle: item.stageHandle, stageDigest: item.stageDigest, batches: item.batches, bytes: item.bytes,
    ...(protocol === undefined ? {} : { stageProtocol: protocol }) }
}

export type LegacyTransferProgress = Readonly<
  { phase: 'spool'; processedBytes: number; totalBytes?: never } |
  { phase: 'transfer'; processedBytes: number; totalBytes: number }
>

// Each poll is scheduled after the preceding one settles, never accumulating calls.
export function watchLegacySpool(read: () => Promise<number | null>, limit: number,
  report: (value: LegacyTransferProgress) => void, delayMs = 350): () => void {
  let active = true
  let last = 0
  let timer: ReturnType<typeof setTimeout>
  const poll = async () => {
    try {
      const bytes = await read()
      if (active && typeof bytes === 'number' && Number.isSafeInteger(bytes) && bytes > last && bytes <= limit) {
        last = bytes
        report({ phase: 'spool', processedBytes: bytes })
      }
    } catch { /* progress does not affect migration */ }
    if (active) timer = setTimeout(poll, delayMs)
  }
  timer = setTimeout(poll, delayMs)
  return () => { active = false; clearTimeout(timer) }
}

export async function readAndConsumeStagedLegacy(
  native: LegacyNativeStagePort & {
    spoolBytes?(): Promise<number | null>
    open(options: {
      dbName: string; origin: string; locationId: string; html: string; timeoutMs: number
      maxBatchBytes: number; maxHeaderBytes: number; maxAccumulatedBytes: number; maxBatchCount: number
    }): Promise<unknown>
  },
  source: Readonly<{ dbName: string; origin: string; locationId: string }>,
  stage: LegacyJsonStage,
  signal?: AbortSignal,
  progress?: (value: LegacyTransferProgress) => void,
): Promise<void> {
  signal?.throwIfAborted()
  const limits = LEGACY_STAGED_WIRE_LIMITS
  const spoolBytes = native.spoolBytes?.bind(native)
  const stopWatching = progress && spoolBytes ? watchLegacySpool(spoolBytes, limits.totalBytes, progress) : undefined
  let raw: unknown
  try {
    raw = await legacyStageStep('native-open', () => native.open({ ...source,
      html: buildLegacyStagedReadHtml(source.dbName), timeoutMs: LEGACY_STAGED_OPEN_TIMEOUT_MS,
      maxBatchBytes: limits.frameBytes, maxHeaderBytes: limits.frameBytes,
      maxAccumulatedBytes: limits.totalBytes, maxBatchCount: limits.frameCount,
    }))
  } finally {
    stopWatching?.()
  }
  const manifest = await legacyStageStep('native-receipt', () => parseLegacyNativeStageReceipt(raw))
  await consumeLegacyNativeStage(native, manifest, limits, stage, signal, progress)
}

export async function consumeLegacyNativeStage(
  native: LegacyNativeStagePort,
  manifest: LegacyNativeStagedHandle,
  limits: Readonly<{ frameBytes: number; totalBytes: number; frameCount: number }>,
  stage: LegacyJsonStage,
  signal?: AbortSignal,
  progress?: (value: LegacyTransferProgress) => void,
): Promise<void> {
  const { stageHandle: handle, stageDigest: digest, batches: frames, bytes } = manifest
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(handle)) throw new Error('Invalid legacy staging handle')
  let transferred = 0
  let lastReport = 0
  const encoder = new TextEncoder()
  const stream = async function* () {
    for (let seq = 0; seq < frames; seq += 1) {
      signal?.throwIfAborted()
      const text = await legacyStageStep('native-pull', () => native.pull(handle, seq))
      signal?.throwIfAborted()
      if (typeof text !== 'string' || text.length > limits.frameBytes) throw new Error('Invalid native frame size')
      const parsed: unknown = JSON.parse(text)
      if (typeof parsed !== 'object' || parsed === null || !('seq' in parsed) || parsed.seq !== seq ||
          !('ok' in parsed) || parsed.ok !== true) throw new Error('Invalid native legacy frame sequence')
      if (manifest.stageProtocol === 'units-v1') {
        if (!('kind' in parsed) || parsed.kind !== 'legacy-idb-stage-v1' ||
            !('units' in parsed) || !Array.isArray(parsed.units) || parsed.units.length === 0 ||
            'final' in parsed || 'total' in parsed) throw new Error('Invalid native legacy units frame')
      } else if (!('total' in parsed) || parsed.total !== frames) {
        throw new Error('Invalid native legacy frame total')
      }
      yield { seq, text }
      signal?.throwIfAborted()
      transferred += encoder.encode(text).byteLength
      const now = Date.now()
      if (progress && (transferred === bytes || now - lastReport >= 200)) {
        lastReport = now
        // UI observers must never change the outcome of staging.
        try { progress({ phase: 'transfer', processedBytes: transferred, totalBytes: bytes }) } catch { /* observer */ }
      }
    }
  }
  let failed = false
  try {
    await legacyStageStep('frame-validation', () => stageLegacyJson(stream(), { frames, bytes, digest }, limits, stage))
  } catch (error) {
    failed = true
    throw error
  } finally {
    try { await native.release(handle) } catch (error) {
      if (!failed) throw new LegacyStageError('native-release', error)
    }
  }
}
