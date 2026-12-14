/** 上行载荷 Gzip 压缩工具（优先 CompressionStream，回退纯 JS fflate 分片流式压缩以兼容 Hermes 无 Worker 环境）。 */
import { Gzip, gzipSync } from 'fflate'

const FFLATE_SYNC_MAX_BYTES = 64 * 1024
const FFLATE_CHUNK_BYTES = 64 * 1024

const yieldMacrotask = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

const compressViaStream = async (raw: Uint8Array): Promise<Uint8Array | null> => {
  const StreamCtor = (globalThis as { CompressionStream?: typeof CompressionStream }).CompressionStream
  if (typeof StreamCtor !== 'function') return null
  try {
    const cs = new StreamCtor('gzip')
    const writer = cs.writable.getWriter()
    const writeDone = writer.write(new Uint8Array(raw)).then(() => writer.close())
    const reader = cs.readable.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (value !== undefined) {
        chunks.push(value)
        total += value.byteLength
      }
    }
    await writeDone
    const out = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
      out.set(chunk, offset)
      offset += chunk.byteLength
    }
    return out
  } catch {
    return null
  }
}

const compressViaFflate = async (raw: Uint8Array): Promise<Uint8Array | null> => {
  try {
    if (raw.byteLength <= FFLATE_SYNC_MAX_BYTES) {
      return gzipSync(raw, { level: 1 })
    }
    const chunks: Uint8Array[] = []
    let total = 0
    // Use pure-JS streaming Gzip instead of fflate.gzip() so Hermes (no Web Worker / Blob URL) compresses >64 KiB payloads safely.
    const stream = new Gzip({ level: 1 }, (chunk) => {
      if (chunk.byteLength > 0) {
        chunks.push(chunk)
        total += chunk.byteLength
      }
    })
    for (let offset = 0; offset < raw.byteLength; offset += FFLATE_CHUNK_BYTES) {
      const end = Math.min(offset + FFLATE_CHUNK_BYTES, raw.byteLength)
      const isLast = end >= raw.byteLength
      stream.push(raw.subarray(offset, end), isLast)
      if (!isLast) await yieldMacrotask()
    }
    const out = new Uint8Array(total)
    let pos = 0
    for (const chunk of chunks) {
      out.set(chunk, pos)
      pos += chunk.byteLength
    }
    return out
  } catch {
    return null
  }
}

export const gzipBytesOrNull = async (raw: Uint8Array): Promise<Uint8Array | null> => {
  const fromStream = await compressViaStream(raw)
  if (fromStream !== null) return fromStream
  return compressViaFflate(raw)
}
