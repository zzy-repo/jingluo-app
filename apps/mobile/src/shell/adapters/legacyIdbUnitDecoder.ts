import type { LegacyJsonStage } from './legacyIdbJsonStage.js'

export type LegacyUnitKind = 'database' | 'setting' | 'store' | 'row' | 'blob-meta' | 'blob'

/** Implementations must stage to an isolated disk location; finish does not publish live data. */
export interface LegacyUnitSink {
  begin(kind: LegacyUnitKind): Promise<void>
  write(bytes: Uint8Array): Promise<void>
  finish(): Promise<void>
  discard(): Promise<void>
}

const kinds = new Set<unknown>(['database', 'setting', 'store', 'row', 'blob-meta', 'blob'])
const base64 = /^[A-Za-z0-9+/]*(?:={1,2})?$/u
const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

/** Validate and decode exactly one bounded fragment; never join fragments of a unit. */
function decodeFragment(text: string, cap: number): Uint8Array {
  if (text.length > Math.ceil(cap / 3) * 4 || text.length % 4 !== 0 || !base64.test(text)) {
    throw new Error('Invalid legacy unit Base64')
  }
  const raw = atob(text)
  const padding = text.endsWith('==') ? 2 : text.endsWith('=') ? 1 : 0
  if (raw.length > cap || (padding > 0 &&
      (alphabet.indexOf(text[text.length - padding - 1] ?? '') & (padding === 2 ? 15 : 3)) !== 0)) {
    throw new Error('Noncanonical or oversized legacy unit fragment')
  }
  const bytes = new Uint8Array(raw.length)
  for (let index = 0; index < raw.length; index += 1) bytes[index] = raw.charCodeAt(index)
  return bytes
}

export type LegacyUnitDecoderOptions = Readonly<{ maxFrameBytes: number; maxPartBytes: number; maxDecodedBytes: number }>

/** Bounded state: one packet, one fragment, no unit-size buffers. Calls must be sequential. */
export function createLegacyUnitDecoder(sink: LegacyUnitSink, options: LegacyUnitDecoderOptions, signal?: AbortSignal) {
  let current: LegacyUnitKind | undefined
  let part = 0
  let totalBytes = 0
  let seq = 0
  let first = true
  let blobsExpected = false
  let closed = false
  const append = async (text: string): Promise<void> => {
    if (closed) throw new Error('Legacy unit decoder is closed')
    signal?.throwIfAborted()
    // The staged WebView emits only ASCII JSON (Base64 data), so chars equal wire bytes.
    if (text.length > options.maxFrameBytes || /[^\x00-\x7f]/u.test(text)) throw new Error('Invalid staged unit frame size')
    const frame: unknown = JSON.parse(text)
    if (typeof frame !== 'object' || frame === null || !('kind' in frame) || frame.kind !== 'legacy-idb-stage-v1' ||
        !('ok' in frame) || frame.ok !== true || !('seq' in frame) || frame.seq !== seq++ ||
        !('units' in frame) || !Array.isArray(frame.units) || frame.units.length === 0) throw new Error('Invalid staged unit frame')
    for (const entry of frame.units as unknown[]) {
      signal?.throwIfAborted()
      if (typeof entry !== 'object' || entry === null || !('unit' in entry) || !kinds.has(entry.unit) ||
          !('part' in entry) || entry.part !== part || !('end' in entry) || typeof entry.end !== 'boolean' ||
          !('data' in entry) || typeof entry.data !== 'string') throw new Error('Invalid legacy unit shape')
      const kind = entry.unit as LegacyUnitKind
      if (current !== undefined ? current !== kind : first !== (kind === 'database') || blobsExpected !== (kind === 'blob')) {
        throw new Error('Invalid legacy unit ordering')
      }
      const bytes = decodeFragment(entry.data, options.maxPartBytes)
      if (bytes.length === 0 && (kind !== 'blob' || part !== 0 || !entry.end)) throw new Error('Empty legacy unit fragment')
      totalBytes += bytes.length
      if (!Number.isSafeInteger(totalBytes) || totalBytes > options.maxDecodedBytes) throw new Error('Legacy decoded bytes exceed budget')
      if (current === undefined) { await sink.begin(kind); first = false; current = kind }
      await sink.write(bytes)
      if (entry.end) {
        await sink.finish()
        current = undefined
        part = 0
        blobsExpected = kind === 'blob-meta'
      } else { part += 1 }
    }
  }
  return {
    append,
    finish(): void {
      signal?.throwIfAborted()
      if (closed || first || current !== undefined || blobsExpected) throw new Error('Incomplete legacy unit stream')
      closed = true
    },
    discard(): Promise<void> { closed = true; return sink.discard() },
  }
}

export interface LegacyWireDigest {
  update(utf8Frame: string): void
  finish(): string
}

import { legacyStageStep } from './legacyStageError.js'

/** Direct native pull adapter: decode into an isolated unit sink while hashing the raw frames. */
export function createLegacyUnitWireStage(
  sink: LegacyUnitSink, digest: LegacyWireDigest, options: LegacyUnitDecoderOptions, signal?: AbortSignal,
): LegacyJsonStage {
  const decoder = createLegacyUnitDecoder(sink, options, signal)
  return {
    async append({ text }) {
      await legacyStageStep('unit-decode', () => decoder.append(text))
      await legacyStageStep('wire-digest', () => digest.update(text))
    },
    async seal(_bytes, expectedDigest) {
      await legacyStageStep('wire-digest', () => {
        if (digest.finish() !== expectedDigest) throw new Error('Legacy staged wire digest mismatch')
      })
      await legacyStageStep('unit-finish', () => decoder.finish())
    },
    discard: () => decoder.discard(),
  }
}

export async function decodeLegacyUnits(
  frames: AsyncIterable<string>, sink: LegacyUnitSink, options: LegacyUnitDecoderOptions, signal?: AbortSignal,
): Promise<void> {
  const decoder = createLegacyUnitDecoder(sink, options, signal)
  try {
    for await (const text of frames) await decoder.append(text)
    decoder.finish()
  } catch (error) {
    try { await decoder.discard() } catch (cleanup) { throw new AggregateError([error, cleanup], 'Legacy unit staging cleanup failed') }
    throw error
  }
}
