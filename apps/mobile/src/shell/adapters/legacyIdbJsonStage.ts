/** Bounded transfer for the row/settings JSON stream. The sink must be isolated staging. */
export type LegacyJsonFrame = Readonly<{ seq: number; text: string }>

/** Split serialized JSON tokens at Unicode boundaries, without joining the source. */
export async function* frameLegacyJson(
  tokens: AsyncIterable<string> | Iterable<string>,
  frameBytes: number,
): AsyncGenerator<LegacyJsonFrame> {
  if (!Number.isSafeInteger(frameBytes) || frameBytes < 4) throw new Error('Invalid legacy frame budget')
  let seq = 0
  let text = ''
  let size = 0
  for await (const token of tokens) {
    let start = 0
    let end = 0
    while (end < token.length) {
      const cp = token.codePointAt(end) ?? 0
      if (cp >= 0xd800 && cp <= 0xdfff) throw new Error('Invalid Unicode in serialized legacy JSON')
      const bytes = cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4
      if (size + bytes > frameBytes) {
        yield { seq, text: text + token.slice(start, end) }
        seq += 1
        text = ''
        size = 0
        start = end
      }
      size += bytes
      end += cp > 0xffff ? 2 : 1
    }
    text += token.slice(start)
  }
  if (size > 0) yield { seq, text }
}
export interface LegacyJsonStage {
  append(frame: LegacyJsonFrame): Promise<void>
  /** Validate staged content before making any data available to a consumer. */
  seal(expectedBytes: number, expectedDigest: string): Promise<void>
  discard(): Promise<void>
}

/** Apply backpressure between frames and fail closed on any incomplete stream. */
export async function stageLegacyJson(
  frames: AsyncIterable<LegacyJsonFrame>,
  expected: Readonly<{ frames: number; bytes: number; digest: string }>,
  limits: Readonly<{ frameBytes: number; totalBytes: number; frameCount: number }>,
  stage: LegacyJsonStage,
): Promise<void> {
  const encoder = new TextEncoder()
  let seq = 0
  let bytes = 0
  try {
    const positiveInteger = (n: number) => Number.isSafeInteger(n) && n > 0
    if (![expected.frames, expected.bytes, limits.frameBytes, limits.totalBytes, limits.frameCount].every(positiveInteger) ||
        !/^[a-f0-9]{64}$/u.test(expected.digest) || expected.frames > limits.frameCount || expected.bytes > limits.totalBytes) {
      throw new Error('Invalid legacy transfer manifest')
    }
    for await (const frame of frames) {
      if (frame.seq !== seq || seq >= expected.frames || typeof frame.text !== 'string' ||
          frame.text.length === 0 || frame.text.length > limits.frameBytes ||
          /^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/u.test(frame.text)) {
        throw new Error('Invalid legacy transfer frame')
      }
      const size = encoder.encode(frame.text).byteLength
      if (size > limits.frameBytes || size > expected.bytes - bytes) throw new Error('Legacy transfer exceeds byte budget')
      await stage.append(frame)
      seq += 1
      bytes += size
    }
    if (seq !== expected.frames || bytes !== expected.bytes) throw new Error('Incomplete legacy transfer')
    await stage.seal(bytes, expected.digest)
  } catch (error) {
    try {
      await stage.discard()
    } catch (discardError) {
      throw new AggregateError([error, discardError], 'Legacy staging failed and could not be discarded')
    }
    throw error
  }
}
