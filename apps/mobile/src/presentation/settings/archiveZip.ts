/**
 * 归档 ZIP 的编解码（移动端）。
 *
 * 为什么需要这一层：Web 版的导入导出链路（`src/services/chat/history/zipReader.ts` /
 * `zipWriter.ts`）**吃的是 Web 的 `File` / `Blob`**，而 Hermes 里没有能用的
 * `Blob.arrayBuffer()` / `Blob.text()`。所以在移动端不搬那两个文件，直接用同一套底层库
 * `fflate`（`zipReader` 内部用的就是它）在这里做「字节 ↔ 条目」的转换：
 *   · 导入：ZIP 字节 → `ArchiveEntry[]`（`inspectArchive` 要的形状）
 *   · 导出：`ArchiveEntry[]` → ZIP 字节 → base64 → 落盘
 *
 * 安全闸沿用 Web 版的取值（见 `zipReader.ts` 顶部注释的实测依据），只是换成整包解压后
 * 逐条校验；条目数、单条解压尺寸、总解压量、路径安全都由 `inspectArchive` 再做一遍，
 * 这里只拦「解压前就能看出来」的异常，避免先把炸弹解进内存。
 */
import { Inflate, Zip, ZipDeflate, ZipPassThrough, unzipSync, zipSync } from 'fflate'

import { readArchive } from '@jingluo/infrastructure/archive'
import { DEFAULT_ARCHIVE_LIMITS, MANIFEST_PATH } from '@jingluo/core/history'
import { deepSeekHistoryManifest } from './deepSeekHistoryZipAdapter.js'
import type { ArchiveEntry, ArchiveLimits, ExportStreamEntry, LazyArchiveOriginal } from '@jingluo/core/history'

/**
 * 三档限额**只此一份来源**：`@jingluo/core/history` 的 `DEFAULT_ARCHIVE_LIMITS`。
 *
 * 这里曾经各写一份（单条 64MB / 条目 20000 / 总量 800MB），与 core 的
 * 128MB / 4096 / 512MB 不一致：比 core 松的（条目数）白解压一遍才被 core 拒，
 * 比 core 紧的（单条 64MB）会把「自己导出的、单条 > 64MB 的合法包」拒在门外。
 */
export type ArchiveZipLimits = Pick<ArchiveLimits, 'maxEntries' | 'maxEntryBytes' | 'maxTotalBytes'>

export const ARCHIVE_ZIP_LIMITS: ArchiveZipLimits = Object.freeze({
  maxEntries: DEFAULT_ARCHIVE_LIMITS.maxEntries,
  maxEntryBytes: DEFAULT_ARCHIVE_LIMITS.maxEntryBytes,
  maxTotalBytes: DEFAULT_ARCHIVE_LIMITS.maxTotalBytes,
})

/** 真正解压的函数（默认 fflate `unzipSync`）；用例注入探针断言「限额拒绝时它一次都没被调用」。 */
export type ArchiveInflate = (bytes: Uint8Array) => Record<string, Uint8Array>

export type ArchiveWorkProgress = {
  readonly processed: number
  readonly total: number
}

export type UnzipArchiveOptions = {
  readonly limits?: Partial<ArchiveZipLimits>
  readonly inflate?: ArchiveInflate
  readonly onProgress?: (progress: ArchiveWorkProgress) => void | Promise<void>
}

export class ArchiveZipError extends Error {
  // 不用构造器参数属性：本文件要能在 node strip-only 模式下被用例直接加载（真代码进测试，不用替身）
  readonly reason: 'not-zip' | 'too-many-entries' | 'too-large' | 'corrupt'
  readonly detail: string | undefined

  constructor(reason: 'not-zip' | 'too-many-entries' | 'too-large' | 'corrupt', detail?: string) {
    super(`archive zip error: ${reason}`)
    this.name = 'ArchiveZipError'
    this.reason = reason
    this.detail = detail
  }
}

/** ZIP 本地文件头签名 `PK\x03\x04`：先认字节，避免把任意文件丢进解压器 */
export const looksLikeZip = (bytes: Uint8Array): boolean =>
  bytes.length >= 4 &&
  bytes[0] === 0x50 &&
  bytes[1] === 0x4b &&
  bytes[2] === 0x03 &&
  bytes[3] === 0x04

/** 中央目录里的一条：只有解压器**声明**的尺寸，不解压任何字节。 */
type DeclaredEntry = { readonly path: string; readonly originalSize: number }

/**
 * 读中央目录（零解压）：`filter` 在 fflate 里先于解压流创建，返回 `false` 即跳过该条，
 * 所以这一遍只拿到「每个条目声明多大」，不解出任何内容。
 */
const scanDirectory = (bytes: Uint8Array): DeclaredEntry[] => {
  const declared: DeclaredEntry[] = []
  unzipSync(bytes, {
    filter: (file) => {
      declared.push({ path: file.name, originalSize: file.originalSize })
      return false
    },
  })
  return declared
}

const hasDeepSeekManifest = (bytes: Uint8Array): boolean => {
  const manifest = unzipSync(bytes, { filter: (file) => file.name === MANIFEST_PATH })[MANIFEST_PATH]
  return manifest !== undefined && deepSeekHistoryManifest(manifest) !== null
}

/** 按**声明**尺寸判限额：宁可在这里拒绝，也不要先把炸弹解进内存。 */
const assertDeclaredLimits = (declared: readonly DeclaredEntry[], limits: ArchiveZipLimits): void => {
  if (declared.length > limits.maxEntries) {
    throw new ArchiveZipError('too-many-entries', String(declared.length))
  }
  let total = 0
  const paths = new Set<string>()
  for (const entry of declared) {
    const path = entry.path.replace(/\/$/, '').normalize('NFC')
    if (paths.has(path)) {
      throw new ArchiveZipError('corrupt', 'duplicate path')
    }
    paths.add(path)
    if (entry.originalSize > limits.maxEntryBytes) {
      throw new ArchiveZipError('too-large', entry.path)
    }
    total += entry.originalSize
    if (total > limits.maxTotalBytes) {
      throw new ArchiveZipError('too-large', 'total')
    }
  }
}

/**
 * 解压 ZIP 字节成条目列表。目录条目与空条目丢掉（`inspectArchive` 只要文件）。
 *
 * 顺序是硬约束（IE-1）：**先读中央目录、按声明尺寸判限额，再解压**。
 * 旧实现反过来（先 `unzipSync` 整包、再比 64MB/800MB/20000），几百 KB 的炸弹在限额生效前
 * 就已经把 Hermes 堆吃满 —— Web 版的同源闸门是「读第一个字节之前就拒绝」。
 */
export const unzipArchive = async (
  bytes: Uint8Array,
  options: UnzipArchiveOptions = {},
): Promise<ArchiveEntry[]> => {
  const limits: ArchiveZipLimits = { ...ARCHIVE_ZIP_LIMITS, ...options.limits }
  const inflate = options.inflate
  if (!looksLikeZip(bytes)) {
    throw new ArchiveZipError('not-zip')
  }

  let declared: readonly DeclaredEntry[]
  try {
    declared = scanDirectory(bytes)
  } catch (error) {
    throw new ArchiveZipError('corrupt', error instanceof Error ? error.message : undefined)
  }
  assertDeclaredLimits(declared, limits)

  let files: Record<string, Uint8Array>
  const workTotal = declared.reduce((sum, item) => (item.path.endsWith('/') ? sum : sum + Math.max(1, item.originalSize)), 0)
  let workDone = 0
  if (options.onProgress !== undefined && workTotal > 0) {
    await options.onProgress({ processed: 0, total: workTotal })
  }
  try {
    if (inflate !== undefined) {
      files = inflate(bytes)
    } else if (!hasDeepSeekManifest(bytes)) {
      // Keep native F09 ZIP compatibility (e.g. very highly compressed own exports).
      files = unzipSync(bytes)
    } else {
      // The shared ZIP reader also validates local headers, physical entry order, and CRC.
      // Supply bounded byte slices instead of constructing a Blob on React Native.
      files = Object.create(null) as Record<string, Uint8Array>
      const source = {
        size: bytes.byteLength,
        slice: (start: number, end: number) => ({ arrayBuffer: async () => Uint8Array.from(bytes.subarray(start, end)).buffer }),
      }
      for await (const entry of readArchive(source)) {
        const content = new Uint8Array(entry.size)
        let offset = 0
        for await (const chunk of entry.stream) {
          content.set(chunk, offset)
          offset += chunk.byteLength
          if (options.onProgress !== undefined && workTotal > 0) {
            await options.onProgress({ processed: workDone + Math.min(entry.size, offset), total: workTotal })
          }
        }
        files[entry.path] = content
        if (!entry.path.endsWith('/')) {
          workDone += Math.max(1, entry.size)
          if (options.onProgress !== undefined && workTotal > 0) {
            await options.onProgress({ processed: Math.min(workDone, workTotal), total: workTotal })
          }
        }
      }
    }
  } catch (error) {
    throw new ArchiveZipError('corrupt', error instanceof Error ? error.message : undefined)
  }
  if (options.onProgress !== undefined && workTotal > 0 && workDone < workTotal) {
    await options.onProgress({ processed: workTotal, total: workTotal })
  }

  const paths = Object.keys(files)
  if (paths.length > limits.maxEntries) {
    throw new ArchiveZipError('too-many-entries', String(paths.length))
  }

  const entries: ArchiveEntry[] = []
  let total = 0
  for (const path of paths) {
    const chunk = files[path]
    if (chunk === undefined || path.endsWith('/')) {
      continue
    }
    // 声明尺寸可以撒谎（比实际小）：解压后按**实际**字节再判一次，两道闸都要有。
    if (chunk.byteLength > limits.maxEntryBytes) {
      throw new ArchiveZipError('too-large', path)
    }
    total += chunk.byteLength
    if (total > limits.maxTotalBytes) {
      throw new ArchiveZipError('too-large', 'total')
    }
    entries.push({ path, bytes: chunk })
  }
  return entries
}

/** 把条目列表打包成 ZIP 字节（内存导出用；大包生产导出走下方 `createStreamingZipSink` 流式落盘）。 */
export const zipArchive = async (entries: readonly ArchiveEntry[]): Promise<Uint8Array> => {
  const files: Record<string, Uint8Array> = {}
  for (const entry of entries) {
    files[entry.path] = entry.lazy !== undefined ? await entry.lazy.readBytes() : entry.bytes
  }
  // 同步 `zipSync`：异步 `zip` 对 ≥ 160000 字节的条目起 Web Worker，Hermes 里 `Worker is not defined`
  // （设备实测：导出带附件的备份，307200B 原件触发，原因被包成 `archive zip error: corrupt`）。
  try {
    return zipSync(files, { level: 6 })
  } catch (error) {
    throw new ArchiveZipError('corrupt', error instanceof Error ? error.message : undefined)
  }
}

/* ── 流式 ZIP 打包与随机切片流式解压（大包防 OOM：零 Web Worker、有界分块内存）────── */

const STREAM_ZIP_SLICE_BYTES = 64 * 1024
const STREAM_UNZIP_READ_BYTES = 256 * 1024
const STREAM_UNZIP_INFLATE_BYTES = 256 * 1024

export type StreamingZipSink = {
  writeEntry(entry: ExportStreamEntry): Promise<void>
  finish(): Promise<number>
  terminate(): void
}

/**
 * 同步流式 `fflate.Zip` 写入器（不起 Web Worker，Hermes 安全）：
 *   · JSON 元数据走 `ZipDeflate(level 6)`，二进制附件原件走 `ZipPassThrough`（STORE 零重复压缩开销）；
 *   · 每推进 64KiB 即把产出的压缩块异步刷入 `onChunk`（落盘或分片收集），JS 堆不驻留整包 ZIP。
 */
export const createStreamingZipSink = (
  onChunk: (chunk: Uint8Array) => void | Promise<void>,
  options: { readonly maxZipBytes?: number } = {},
): StreamingZipSink => {
  const pendingChunks: Uint8Array[] = []
  const seenPaths = new Set<string>()
  let zipError: unknown = null
  let emittedBytes = 0
  let finished = false

  const zip = new Zip((err, data, final) => {
    if (err) {
      zipError = err
      return
    }
    if (data.byteLength > 0) {
      emittedBytes += data.byteLength
      pendingChunks.push(data)
    }
    if (final) {
      finished = true
    }
  })

  const drainPending = async (): Promise<void> => {
    if (zipError !== null) {
      throw new ArchiveZipError('corrupt', zipError instanceof Error ? zipError.message : String(zipError))
    }
    if (options.maxZipBytes !== undefined && emittedBytes > options.maxZipBytes) {
      throw new ArchiveZipError('too-large', 'zip-output')
    }
    while (pendingChunks.length > 0) {
      const next = pendingChunks.shift()
      if (next !== undefined && next.byteLength > 0) {
        await onChunk(next)
      }
    }
  }

  return {
    async writeEntry(entry: ExportStreamEntry): Promise<void> {
      const normalized = entry.path.normalize('NFC')
      if (
        normalized === '' ||
        normalized.includes('\\') ||
        normalized.includes('\0') ||
        normalized.startsWith('/') ||
        /^[A-Za-z]:/.test(normalized) ||
        normalized.split('/').some((part) => part === '' || part === '.' || part === '..')
      ) {
        throw new ArchiveZipError('corrupt', 'unsafe entry path')
      }
      if (seenPaths.has(normalized)) {
        throw new ArchiveZipError('corrupt', 'duplicate path')
      }
      seenPaths.add(normalized)

      const item = entry.compress ? new ZipDeflate(normalized, { level: 6 }) : new ZipPassThrough(normalized)
      item.mtime = new Date(1980, 0, 1)
      zip.add(item)

      const pushSlices = async (buffer: Uint8Array): Promise<void> => {
        for (let offset = 0; offset < buffer.byteLength; offset += STREAM_ZIP_SLICE_BYTES) {
          const end = Math.min(offset + STREAM_ZIP_SLICE_BYTES, buffer.byteLength)
          item.push(buffer.subarray(offset, end), false)
          await drainPending()
        }
      }

      if (entry.stream !== undefined) {
        for await (const piece of entry.stream) {
          await pushSlices(piece)
        }
      } else if (entry.bytes !== undefined && entry.bytes.byteLength > 0) {
        await pushSlices(entry.bytes)
      }
      item.push(new Uint8Array(0), true)
      await drainPending()
    },
    async finish(): Promise<number> {
      zip.end()
      await drainPending()
      if (!finished) {
        throw new ArchiveZipError('corrupt', 'zip stream did not finalize')
      }
      return emittedBytes
    },
    terminate(): void {
      try {
        zip.terminate()
      } catch {
        // Ignore cleanup errors.
      }
    },
  }
}

export type ZipRandomAccessSource = {
  readonly size: number
  readSlice(start: number, length: number): Promise<Uint8Array>
}

export type ArchiveEntrySpillWriter = {
  write(chunk: Uint8Array): Promise<void>
  finish(): Promise<LazyArchiveOriginal>
  abort(): Promise<void>
}

export type ArchiveEntrySpillStore = {
  openEntryWriter(): ArchiveEntrySpillWriter
}

export type UnzipArchiveSourceOptions = {
  readonly limits?: Partial<ArchiveZipLimits>
  readonly spill?: ArchiveEntrySpillStore
  readonly onProgress?: (progress: ArchiveWorkProgress) => void | Promise<void>
}

const CRC32_TABLES: readonly Uint32Array[] = (() => {
  const t0 = Uint32Array.from({ length: 256 }, (_, value) => {
    let crc = value
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ ((crc & 1) !== 0 ? 0xedb88320 : 0)
    }
    return crc >>> 0
  })
  const tables: Uint32Array[] = [t0]
  for (let k = 1; k < 8; k += 1) {
    const prev = tables[k - 1] as Uint32Array
    const next = new Uint32Array(256)
    for (let i = 0; i < 256; i += 1) {
      const p = prev[i] ?? 0
      next[i] = ((p >>> 8) ^ (t0[p & 0xff] ?? 0)) >>> 0
    }
    tables.push(next)
  }
  return tables
})()

const updateCrc32 = (crc: number, chunk: Uint8Array): number => {
  const t0 = CRC32_TABLES[0] as Uint32Array
  const t1 = CRC32_TABLES[1] as Uint32Array
  const t2 = CRC32_TABLES[2] as Uint32Array
  const t3 = CRC32_TABLES[3] as Uint32Array
  const t4 = CRC32_TABLES[4] as Uint32Array
  const t5 = CRC32_TABLES[5] as Uint32Array
  const t6 = CRC32_TABLES[6] as Uint32Array
  const t7 = CRC32_TABLES[7] as Uint32Array
  let c = crc >>> 0
  let i = 0
  const len = chunk.byteLength
  const end8 = len - 7
  while (i < end8) {
    const lo = (c ^ ((chunk[i] ?? 0) | ((chunk[i + 1] ?? 0) << 8) | ((chunk[i + 2] ?? 0) << 16) | ((chunk[i + 3] ?? 0) << 24))) >>> 0
    const b4 = chunk[i + 4] ?? 0
    const b5 = chunk[i + 5] ?? 0
    const b6 = chunk[i + 6] ?? 0
    const b7 = chunk[i + 7] ?? 0
    c = (
      (t7[lo & 0xff] ?? 0) ^
      (t6[(lo >>> 8) & 0xff] ?? 0) ^
      (t5[(lo >>> 16) & 0xff] ?? 0) ^
      (t4[lo >>> 24] ?? 0) ^
      (t3[b4] ?? 0) ^
      (t2[b5] ?? 0) ^
      (t1[b6] ?? 0) ^
      (t0[b7] ?? 0)
    ) >>> 0
    i += 8
  }
  while (i < len) {
    c = ((c >>> 8) ^ (t0[(c ^ (chunk[i] ?? 0)) & 0xff] ?? 0)) >>> 0
    i += 1
  }
  return c
}

const STREAM_READ_AHEAD_WINDOW_BYTES = 4 * 1024 * 1024

const createReadAheadZipSource = (
  raw: ZipRandomAccessSource,
  maxOffset: number,
  windowBytes: number = STREAM_READ_AHEAD_WINDOW_BYTES,
): ZipRandomAccessSource => {
  let buf: Uint8Array | null = null
  let bufStart = 0
  let bufEnd = 0
  return {
    size: raw.size,
    readSlice: async (start: number, length: number): Promise<Uint8Array> => {
      if (length <= 0) return new Uint8Array(0)
      const end = start + length
      if (buf !== null && start >= bufStart && end <= bufEnd) {
        return buf.subarray(start - bufStart, end - bufStart)
      }
      if (length >= windowBytes || end > maxOffset) {
        return raw.readSlice(start, length)
      }
      const fetchLen = Math.min(windowBytes, Math.max(length, maxOffset - start))
      const chunk = await raw.readSlice(start, fetchLen)
      buf = chunk
      bufStart = start
      bufEnd = start + chunk.byteLength
      return chunk.subarray(0, Math.min(length, chunk.byteLength))
    },
  }
}

const isBinaryAttachmentEntryPath = (path: string): boolean =>
  path.startsWith('originals/') || /^chat_sessions\/[^/]+_files\//.test(path)

const decodeValidatedZipPath = (nameBytes: Uint8Array, flags: number, maxPathBytes: number): string => {
  if (nameBytes.byteLength === 0 || nameBytes.byteLength > maxPathBytes) {
    throw new ArchiveZipError('corrupt', 'invalid path length')
  }
  if ((flags & 0x800) === 0 && nameBytes.some((byte) => byte > 0x7f)) {
    throw new ArchiveZipError('corrupt', 'non-utf8 path')
  }
  let decoded: string
  try {
    decoded = new TextDecoder('utf-8', { fatal: true }).decode(nameBytes).normalize('NFC')
  } catch {
    throw new ArchiveZipError('corrupt', 'invalid utf8 path')
  }
  if (
    decoded === '' ||
    decoded.includes('\\') ||
    decoded.includes('\0') ||
    decoded.startsWith('/') ||
    /^[A-Za-z]:/.test(decoded)
  ) {
    throw new ArchiveZipError('corrupt', 'unsafe path')
  }
  for (const ch of decoded) {
    const code = ch.codePointAt(0) ?? 0
    if (code < 0x20 || code === 0x7f) {
      throw new ArchiveZipError('corrupt', 'control char in path')
    }
  }
  const trimmed = decoded.endsWith('/') ? decoded.slice(0, -1) : decoded
  if (trimmed === '' || trimmed.split('/').some((part) => part === '' || part === '.' || part === '..')) {
    throw new ArchiveZipError('corrupt', 'unsafe path segment')
  }
  return decoded
}

type ParsedCdEntry = {
  readonly cdIndex: number
  readonly path: string
  readonly rawName: Uint8Array
  readonly flags: number
  readonly method: number
  readonly crc: number
  readonly compressedSize: number
  readonly size: number
  readonly offset: number
}

const parseCentralDirectoryFromSource = async (
  source: ZipRandomAccessSource,
  limits: ArchiveZipLimits,
): Promise<{ readonly entries: readonly ParsedCdEntry[]; readonly cdOffset: number }> => {
  if (source.size < 22) {
    throw new ArchiveZipError('corrupt', 'archive too short')
  }
  const tailStart = Math.max(0, source.size - 22 - 0xffff)
  const tail = await source.readSlice(tailStart, source.size - tailStart)
  const tailView = new DataView(tail.buffer, tail.byteOffset, tail.byteLength)
  let eocd = tail.byteLength - 22
  while (
    eocd >= 0 &&
    (tailView.getUint32(eocd, true) !== 0x06054b50 ||
      eocd + 22 + tailView.getUint16(eocd + 20, true) !== tail.byteLength)
  ) {
    eocd -= 1
  }
  if (eocd < 0) {
    throw new ArchiveZipError('corrupt', 'missing EOCD')
  }
  const count = tailView.getUint16(eocd + 10, true)
  const cdSize = tailView.getUint32(eocd + 12, true)
  const cdOffset = tailView.getUint32(eocd + 16, true)
  if (
    tailView.getUint16(eocd + 4, true) !== 0 ||
    tailView.getUint16(eocd + 6, true) !== 0 ||
    tailView.getUint16(eocd + 8, true) !== count ||
    count === 0xffff ||
    cdSize === 0xffffffff ||
    cdOffset === 0xffffffff ||
    cdOffset + cdSize !== tailStart + eocd
  ) {
    throw new ArchiveZipError('corrupt', 'unsupported or truncated EOCD')
  }
  if (count > limits.maxEntries) {
    throw new ArchiveZipError('too-many-entries', String(count))
  }

  const cdBytes = await source.readSlice(cdOffset, cdSize)
  const cdView = new DataView(cdBytes.buffer, cdBytes.byteOffset, cdBytes.byteLength)
  const entries: ParsedCdEntry[] = []
  const seenIdentities = new Set<string>()
  let totalDeclared = 0
  let cursor = 0

  for (let i = 0; i < count; i += 1) {
    if (cursor + 46 > cdSize || cdView.getUint32(cursor, true) !== 0x02014b50) {
      throw new ArchiveZipError('corrupt', 'invalid central directory header')
    }
    const flags = cdView.getUint16(cursor + 8, true)
    const method = cdView.getUint16(cursor + 10, true)
    const crc = cdView.getUint32(cursor + 16, true)
    const compressedSize = cdView.getUint32(cursor + 20, true)
    const entrySize = cdView.getUint32(cursor + 24, true)
    const nameLen = cdView.getUint16(cursor + 28, true)
    const extraLen = cdView.getUint16(cursor + 30, true)
    const commentLen = cdView.getUint16(cursor + 32, true)
    const diskStart = cdView.getUint16(cursor + 34, true)
    const extAttrs = cdView.getUint32(cursor + 38, true)
    const entryOffset = cdView.getUint32(cursor + 42, true)
    const next = cursor + 46 + nameLen + extraLen + commentLen
    if (
      (flags & ~0x80e) !== 0 ||
      (method !== 0 && method !== 8) ||
      compressedSize === 0xffffffff ||
      entrySize === 0xffffffff ||
      (method === 0 && compressedSize !== entrySize) ||
      entryOffset >= cdOffset ||
      diskStart !== 0 ||
      ((extAttrs >>> 16) & 0xf000) === 0xa000 ||
      next > cdSize
    ) {
      throw new ArchiveZipError('corrupt', 'unsupported entry flags or method')
    }
    const rawName = cdBytes.slice(cursor + 46, cursor + 46 + nameLen)
    const path = decodeValidatedZipPath(rawName, flags, DEFAULT_ARCHIVE_LIMITS.maxPathBytes)
    const identity = path.endsWith('/') ? path.slice(0, -1) : path
    if (seenIdentities.has(identity)) {
      throw new ArchiveZipError('corrupt', 'duplicate path')
    }
    seenIdentities.add(identity)
    if (path.endsWith('/') && entrySize !== 0) {
      throw new ArchiveZipError('corrupt', 'non-empty directory entry')
    }
    const extra = cdBytes.subarray(cursor + 46 + nameLen, cursor + 46 + nameLen + extraLen)
    const extraView = new DataView(extra.buffer, extra.byteOffset, extra.byteLength)
    for (let eo = 0; eo < extra.byteLength; ) {
      if (eo + 4 > extra.byteLength || extraView.getUint16(eo, true) === 1) {
        throw new ArchiveZipError('corrupt', 'ZIP64 extra not supported')
      }
      eo += 4 + extraView.getUint16(eo + 2, true)
      if (eo > extra.byteLength) {
        throw new ArchiveZipError('corrupt', 'truncated extra field')
      }
    }
    if (entrySize > limits.maxEntryBytes) {
      throw new ArchiveZipError('too-large', path)
    }
    totalDeclared += entrySize
    if (totalDeclared > limits.maxTotalBytes) {
      throw new ArchiveZipError('too-large', 'total')
    }
    entries.push({
      cdIndex: i,
      path,
      rawName,
      flags,
      method,
      crc,
      compressedSize,
      size: entrySize,
      offset: entryOffset,
    })
    cursor = next
  }
  if (cursor !== cdSize) {
    throw new ArchiveZipError('corrupt', 'central directory size mismatch')
  }
  return { entries, cdOffset }
}

/**
 * 基于随机切片源的流式有界解压：
 *   · 先只读末尾中央目录核验条目上限、路径安全与声明体积（零数据解压前拒炸弹）；
 *   · 逐条目按 256KiB 切片流式解压并做 CRC-32 与实测体积双闸校验；
 *   · 传入 `spill` 时，所有二进制附件原件直接流式溢出到磁盘并同步计算 SHA-256，JS 堆零原件驻留。
 */
export const unzipArchiveSource = async (
  source: ZipRandomAccessSource,
  options: UnzipArchiveSourceOptions = {},
): Promise<ArchiveEntry[]> => {
  const limits: ArchiveZipLimits = { ...ARCHIVE_ZIP_LIMITS, ...options.limits }
  if (source.size < 4) {
    throw new ArchiveZipError('not-zip')
  }
  const sig = await source.readSlice(0, 4)
  if (!looksLikeZip(sig)) {
    throw new ArchiveZipError('not-zip')
  }

  const { entries: cdEntries, cdOffset } = await parseCentralDirectoryFromSource(source, limits)
  const rawSource = source
  const bufferedSource = createReadAheadZipSource(rawSource, cdOffset)
  const ordered = [...cdEntries].sort((a, b) => a.offset - b.offset)
  const workTotal = ordered.reduce((sum, entry) => (entry.path.endsWith('/') ? sum : sum + Math.max(1, entry.size)), 0)
  let workDone = 0
  if (options.onProgress !== undefined && workTotal > 0) {
    await options.onProgress({ processed: 0, total: workTotal })
  }
  const extractedByCdIndex = new Map<number, ArchiveEntry>()
  let totalActual = 0
  let macrotaskBytes = 0

  for (let idx = 0; idx < ordered.length; idx += 1) {
    const entry = ordered[idx]
    if (entry === undefined) continue
    const boundary = ordered[idx + 1]?.offset ?? cdOffset
    if (entry.offset + 30 > boundary) {
      throw new ArchiveZipError('corrupt', 'truncated local header')
    }
    const localHead = await bufferedSource.readSlice(entry.offset, 30)
    const lhView = new DataView(localHead.buffer, localHead.byteOffset, localHead.byteLength)
    const lhNameLen = lhView.getUint16(26, true)
    const lhExtraLen = lhView.getUint16(28, true)
    const dataStart = entry.offset + 30 + lhNameLen + lhExtraLen
    const dataEnd = dataStart + entry.compressedSize
    if (
      lhView.getUint32(0, true) !== 0x04034b50 ||
      lhView.getUint16(6, true) !== entry.flags ||
      lhView.getUint16(8, true) !== entry.method ||
      lhNameLen !== entry.rawName.byteLength ||
      dataEnd > boundary
    ) {
      throw new ArchiveZipError('corrupt', 'local header mismatch')
    }
    const checks: readonly (readonly [number, number])[] = [
      [14, entry.crc],
      [18, entry.compressedSize],
      [22, entry.size],
    ]
    for (const [pos, expected] of checks) {
      const actual = lhView.getUint32(pos, true)
      if (actual !== expected && ((entry.flags & 8) === 0 || actual !== 0)) {
        throw new ArchiveZipError('corrupt', 'local header size/crc mismatch')
      }
    }
    const lhMeta = await bufferedSource.readSlice(entry.offset + 30, lhNameLen + lhExtraLen)
    if (entry.rawName.some((byte, i) => byte !== lhMeta[i])) {
      throw new ArchiveZipError('corrupt', 'local header name mismatch')
    }
    if ((entry.flags & 8) !== 0) {
      if (dataEnd + 12 > boundary) {
        throw new ArchiveZipError('corrupt', 'missing data descriptor')
      }
      const desc = await bufferedSource.readSlice(dataEnd, Math.min(16, boundary - dataEnd))
      const descView = new DataView(desc.buffer, desc.byteOffset, desc.byteLength)
      const shift = descView.getUint32(0, true) === 0x08074b50 ? 4 : 0
      if (
        shift + 12 > descView.byteLength ||
        descView.getUint32(shift, true) !== entry.crc ||
        descView.getUint32(shift + 4, true) !== entry.compressedSize ||
        descView.getUint32(shift + 8, true) !== entry.size
      ) {
        throw new ArchiveZipError('corrupt', 'data descriptor mismatch')
      }
    }

    if (entry.path.endsWith('/')) {
      continue
    }

    const useSpill = options.spill !== undefined && isBinaryAttachmentEntryPath(entry.path)
    const spillWriter = useSpill ? options.spill?.openEntryWriter() : undefined
    const memTarget = useSpill ? undefined : new Uint8Array(entry.size)
    const pendingPieces: Uint8Array[] = []
    let entryActual = 0
    let crc = 0xffffffff
    let sizeFault: 'entry' | 'total' | 'overflow' | null = null

    const onPiece = (piece: Uint8Array): void => {
      if (sizeFault !== null || piece.byteLength === 0) return
      const nextEntry = entryActual + piece.byteLength
      if (nextEntry > limits.maxEntryBytes) {
        sizeFault = 'entry'
        return
      }
      if (totalActual + nextEntry > limits.maxTotalBytes) {
        sizeFault = 'total'
        return
      }
      if (nextEntry > entry.size) {
        sizeFault = 'overflow'
        return
      }
      crc = updateCrc32(crc, piece)
      if (memTarget !== undefined) {
        memTarget.set(piece, entryActual)
      } else {
        pendingPieces.push(piece)
      }
      entryActual = nextEntry
    }

    const flushSpillPieces = async (): Promise<void> => {
      if (sizeFault === 'entry') throw new ArchiveZipError('too-large', entry.path)
      if (sizeFault === 'total') throw new ArchiveZipError('too-large', 'total')
      if (sizeFault === 'overflow') throw new ArchiveZipError('corrupt', 'inflated size exceeded header')
      if (spillWriter !== undefined) {
        while (pendingPieces.length > 0) {
          const next = pendingPieces.shift()
          if (next !== undefined) {
            await spillWriter.write(next)
          }
        }
      }
    }

    try {
      const inflater = entry.method === 8 ? new Inflate(onPiece) : null
      for (let offset = 0; offset < entry.compressedSize; offset += STREAM_UNZIP_READ_BYTES) {
        const readLen = Math.min(STREAM_UNZIP_READ_BYTES, entry.compressedSize - offset)
        const compressedChunk = await bufferedSource.readSlice(dataStart + offset, readLen)
        if (inflater === null) {
          onPiece(compressedChunk)
          await flushSpillPieces()
        } else {
          for (let sub = 0; sub < compressedChunk.byteLength; sub += STREAM_UNZIP_INFLATE_BYTES) {
            const subEnd = Math.min(sub + STREAM_UNZIP_INFLATE_BYTES, compressedChunk.byteLength)
            try {
              inflater.push(compressedChunk.subarray(sub, subEnd), offset + subEnd === entry.compressedSize)
            } catch (err) {
              throw new ArchiveZipError('corrupt', err instanceof Error ? err.message : undefined)
            }
            await flushSpillPieces()
          }
        }
        macrotaskBytes += readLen
        if (macrotaskBytes >= 2 * 1024 * 1024) {
          macrotaskBytes = 0
          await new Promise<void>((resolve) => setTimeout(resolve, 0))
        }
        if (options.onProgress !== undefined && workTotal > 0) {
          await options.onProgress({ processed: workDone + Math.min(entry.size, entryActual), total: workTotal })
        }
      }
      if (inflater !== null && entry.compressedSize === 0) {
        try {
          inflater.push(new Uint8Array(0), true)
        } catch (err) {
          throw new ArchiveZipError('corrupt', err instanceof Error ? err.message : undefined)
        }
        await flushSpillPieces()
      }
      const finalCrc = (crc ^ 0xffffffff) >>> 0
      if (entryActual !== entry.size || finalCrc !== entry.crc) {
        throw new ArchiveZipError('corrupt', 'crc or size mismatch')
      }
      totalActual += entryActual
      workDone += Math.max(1, entry.size)
      if (options.onProgress !== undefined && workTotal > 0) {
        await options.onProgress({ processed: workDone, total: workTotal })
      }
      if (spillWriter !== undefined) {
        const lazy = await spillWriter.finish()
        extractedByCdIndex.set(entry.cdIndex, { path: entry.path, bytes: new Uint8Array(0), lazy })
      } else if (memTarget !== undefined) {
        extractedByCdIndex.set(entry.cdIndex, { path: entry.path, bytes: memTarget })
      }
    } catch (error) {
      if (spillWriter !== undefined) {
        await spillWriter.abort().catch(() => undefined)
      }
      if (error instanceof ArchiveZipError) throw error
      throw new ArchiveZipError('corrupt', error instanceof Error ? error.message : undefined)
    }
  }

  const result: ArchiveEntry[] = []
  for (const cd of cdEntries) {
    const item = extractedByCdIndex.get(cd.cdIndex)
    if (item !== undefined) {
      result.push(item)
    }
  }
  return result
}

/* ── base64 ↔ 字节（expo-file-system 只能读写字符串，压缩包必须走 base64）──────────── */

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

export const bytesToBase64 = (bytes: Uint8Array): string => {
  let out = ''
  const chunk = 3 * 1000
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    const slice = bytes.subarray(offset, Math.min(offset + chunk, bytes.length))
    let i = 0
    // 用 `?? 0` 取字节而不是非空断言：`.oxlintrc.json` 禁用 `!`，而这里的越界在循环条件下不会发生
    for (; i + 2 < slice.length; i += 3) {
      const n = ((slice[i] ?? 0) << 16) | ((slice[i + 1] ?? 0) << 8) | (slice[i + 2] ?? 0)
      out += B64.charAt((n >> 18) & 63) + B64.charAt((n >> 12) & 63) + B64.charAt((n >> 6) & 63) + B64.charAt(n & 63)
    }
    if (i < slice.length) {
      const remain = slice.length - i
      const n = ((slice[i] ?? 0) << 16) | (remain === 2 ? (slice[i + 1] ?? 0) << 8 : 0)
      out +=
        B64.charAt((n >> 18) & 63) +
        B64.charAt((n >> 12) & 63) +
        (remain === 2 ? B64.charAt((n >> 6) & 63) : '=') +
        '='
    }
  }
  return out
}

export const base64ToBytes = (base64: string): Uint8Array => {
  const clean = base64.replace(/[^A-Za-z0-9+/]/g, '')
  const length = Math.floor((clean.length * 3) / 4)
  const out = new Uint8Array(length)
  let outIndex = 0
  for (let i = 0; i < clean.length; i += 4) {
    const c0 = B64.indexOf(clean.charAt(i) || 'A')
    const c1 = B64.indexOf(clean.charAt(i + 1) || 'A')
    const c2 = B64.indexOf(clean.charAt(i + 2) || 'A')
    const c3 = B64.indexOf(clean.charAt(i + 3) || 'A')
    if (outIndex < length) {
      out[outIndex++] = ((c0 << 2) | (c1 >> 4)) & 0xff
    }
    if (outIndex < length) {
      out[outIndex++] = ((c1 << 4) | (c2 >> 2)) & 0xff
    }
    if (outIndex < length) {
      out[outIndex++] = ((c2 << 6) | c3) & 0xff
    }
  }
  return out
}
