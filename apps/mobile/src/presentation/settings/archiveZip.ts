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
import { unzipSync, zipSync } from 'fflate'

import { readArchive } from '@jingluo/infrastructure/archive'
import { DEFAULT_ARCHIVE_LIMITS, MANIFEST_PATH } from '@jingluo/core/history'
import { deepSeekHistoryManifest } from './deepSeekHistoryZipAdapter.js'
import type { ArchiveEntry, ArchiveLimits } from '@jingluo/core/history'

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

export type UnzipArchiveOptions = {
  readonly limits?: Partial<ArchiveZipLimits>
  readonly inflate?: ArchiveInflate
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
        }
        files[entry.path] = content
      }
    }
  } catch (error) {
    throw new ArchiveZipError('corrupt', error instanceof Error ? error.message : undefined)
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

/** 把条目列表打包成 ZIP 字节（导出用）。 */
export const zipArchive = async (entries: readonly ArchiveEntry[]): Promise<Uint8Array> => {
  const files: Record<string, Uint8Array> = {}
  for (const entry of entries) {
    files[entry.path] = entry.bytes
  }
  // 同步 `zipSync`：异步 `zip` 对 ≥ 160000 字节的条目起 Web Worker，Hermes 里 `Worker is not defined`
  // （设备实测：导出带附件的备份，307200B 原件触发，原因被包成 `archive zip error: corrupt`）。
  try {
    return zipSync(files, { level: 6 })
  } catch (error) {
    throw new ArchiveZipError('corrupt', error instanceof Error ? error.message : undefined)
  }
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
