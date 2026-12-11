/**
 * 「导出备份文件」缓存残留的宽限期清扫（规格：docs/product/FILE-STORAGE-UX-SPEC.md）。
 *
 * 背景：`useProtectionArchive` 的 `deliver` 把加密后的归档写成应用缓存目录里的
 * `jingluo-archive-YYYYMMDD-HHmm.jlpk`，再 `Sharing.shareAsync(uri)`。Android 上 `shareAsync`
 * **拉起分享面板就 resolve**，不代表对方读完了文件 —— resolve 后立刻删会把分享弄坏。
 * 所以回收只能是「事后宽限期清扫」：删文件名匹配 {@link EXPORT_CACHE_NAME_PATTERN}、
 * 且 mtime 早于 {@link EXPORT_CACHE_GRACE_MS} 的文件。
 *
 * 红线（每一条都有测试钉住）：
 *   · 只删文件名**完全匹配**的文件；同目录其它缓存、DocumentPicker 的副本一概不动；
 *   · 拿不到 mtime（`null` / 非有限数 / ≤ 0）的文件一律不删；
 *   · 未过宽限期（含 mtime 在「未来」）的文件不删 —— 本次刚生成的文件天然在此列；
 *   · `freedBytes` = 删之前的现量，且**删后回读确认已不存在**才计入，不是预估；
 *   · 清扫失败从不挡住主流程（{@link sweepExportCacheQuietly} 吞掉并记日志）。
 *
 * 文件系统访问：本文件**不 import 任何平台模块**，清扫逻辑只依赖 {@link ExportCacheIo}（测试注入内存实现）。
 * 真实缓存目录上的实现在 `exportCacheNativeIo.ts`（经 `@jingluo/infrastructure/filesystem/native` 的端口函数，
 * 表现层不直接 import expo-file-system —— AGENTS.md 红线 1）。拆开是因为装配层（`storageSummaryDeps`）
 * 被一大批不带 expo 替身的测试加载，纯逻辑这一半必须在没有 expo 的 node 里也能 import。
 */
/**
 * 导出缓存文件名：旧的加密归档 `jingluo-archive-YYYYMMDD-HHmm.jlpk`（`portableArchive` 产出）
 * 与未加密 ZIP 的 `jingluo-chats-YYYYMMDD-HHmm.zip` 和 `jingluo-history-YYYYMMDD-HHmm.zip`。
 * 数据管理的新 ZIP 在日期后附加每次交付的标识，避免覆盖分享接收方仍在读取的文件。
 */
export const EXPORT_CACHE_NAME_PATTERN = /^jingluo-(?:archive-\d{8}-\d{4}\.jlpk|(?:chats|history)-\d{8}-\d{4}(?:-[0-9a-f]{32}-[0-9a-z]+)?\.zip|diag-[0-9A-Za-z_-]+(?:-[0-9a-f]{32}-[0-9a-z]+)?\.txt)(?![\s\S])/

// 每个 JS runtime 持有自己的随机标识，序号区分同一 runtime 内的所有交付。
const exportRuntimeId = Array.from({ length: 4 }, () =>
  Math.floor(Math.random() * 0x100000000).toString(16).padStart(8, '0'),
).join('')
let exportSequence = 0

export const uniqueExportZipCacheName = (fileName: string): string => {
  if (!/^jingluo-(?:chats|history)-\d{8}-\d{4}\.zip(?![\s\S])/.test(fileName)) {
    throw new TypeError('invalid data management export ZIP name')
  }
  exportSequence += 1
  return `${fileName.slice(0, -4)}-${exportRuntimeId}-${exportSequence.toString(36)}.zip`
}

export const uniqueDiagnosticTxtCacheName = (fileName: string): string => {
  if (!/^jingluo-diag-[0-9A-Za-z_-]+\.txt(?![\s\S])/.test(fileName)) {
    throw new TypeError('invalid diagnostic TXT name')
  }
  exportSequence += 1
  return `${fileName.slice(0, -4)}-${exportRuntimeId}-${exportSequence.toString(36)}.txt`
}

/** 宽限期：mtime 早于「现在 − 60 分钟」才可回收。给分享目标 App 留足读文件的时间。 */
export const EXPORT_CACHE_GRACE_MS = 60 * 60 * 1000

export const isExportCacheName = (name: string): boolean => EXPORT_CACHE_NAME_PATTERN.test(name)

export interface ExportCacheEntry {
  readonly name: string
  readonly byteLength: number
  /** 宿主给不出 = null（此时一律不删） */
  readonly mtimeMs: number | null
}

/** 清扫唯一依赖的文件口：列缓存目录的直接子文件 + 按文件名删一个。 */
export interface ExportCacheIo {
  list(): Promise<readonly ExportCacheEntry[]>
  remove(name: string): Promise<void>
}

/** 挑出「名字匹配 + mtime 可读 + 已过宽限期」的文件。其余（含拿不到 mtime）一律不选。 */
export const selectStaleExportFiles = (
  entries: readonly ExportCacheEntry[],
  nowMs: number,
  graceMs: number = EXPORT_CACHE_GRACE_MS,
): readonly ExportCacheEntry[] =>
  entries.filter((entry) => {
    if (!isExportCacheName(entry.name)) {
      return false
    }
    const mtime = entry.mtimeMs
    if (typeof mtime !== 'number' || !Number.isFinite(mtime) || mtime <= 0) {
      return false
    }
    return nowMs - mtime >= graceMs
  })

export interface ExportCacheSweepResult {
  /** 删后回读确认已不存在的文件名 */
  readonly removed: readonly string[]
  /** 这些文件删之前的字节和（只算回读确认已消失的） */
  readonly freedBytes: number
  /** 没删成的（删除抛错 / 删后仍存在），每条一句原因 */
  readonly failures: readonly string[]
}

/**
 * 删掉给定的这批文件并回读核对。入参每一项会再校验一次文件名（防御调用方传错）：
 * 名字不匹配的直接记入 failures、不删。
 */
export const removeExportCacheEntries = async (
  io: ExportCacheIo,
  entries: readonly ExportCacheEntry[],
): Promise<ExportCacheSweepResult> => {
  const failures: string[] = []
  const attempted: ExportCacheEntry[] = []
  for (const entry of entries) {
    if (!isExportCacheName(entry.name)) {
      failures.push(`${entry.name}: 不是导出缓存文件，已拒绝`)
      continue
    }
    try {
      await io.remove(entry.name)
      attempted.push(entry)
    } catch (error) {
      failures.push(`${entry.name}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  if (attempted.length === 0) {
    return { removed: [], freedBytes: 0, failures }
  }
  // 删后回读：只有「现在确实不在了」才算释放
  const after = new Set((await io.list()).map((entry) => entry.name))
  const removed: string[] = []
  let freedBytes = 0
  for (const entry of attempted) {
    if (after.has(entry.name)) {
      failures.push(`${entry.name}: 删除后仍存在`)
      continue
    }
    removed.push(entry.name)
    freedBytes += entry.byteLength
  }
  return { removed, freedBytes, failures }
}

export interface SweepExportCacheInput {
  readonly io: ExportCacheIo
  readonly now: () => number
  readonly graceMs?: number
}

/** 一次完整清扫：列 → 选过期的 → 删 → 回读。列目录失败会抛（调用方决定要不要吞）。 */
export const sweepExportCache = async (input: SweepExportCacheInput): Promise<ExportCacheSweepResult> => {
  const stale = selectStaleExportFiles(await input.io.list(), input.now(), input.graceMs ?? EXPORT_CACHE_GRACE_MS)
  return removeExportCacheEntries(input.io, stale)
}

/** 不挡主流程的清扫：任何失败只记日志，返回 null。导出前 / 打开页面时用它。 */
export const sweepExportCacheQuietly = async (
  input: Omit<SweepExportCacheInput, 'now'> & { readonly now?: () => number },
): Promise<ExportCacheSweepResult | null> => {
  try {
    const result = await sweepExportCache({
      io: input.io,
      now: input.now ?? Date.now,
      ...(input.graceMs === undefined ? {} : { graceMs: input.graceMs }),
    })
    if (result.failures.length > 0) {
      console.warn(`[protection] 导出缓存清扫有 ${String(result.failures.length)} 项没删成：${result.failures.join('；')}`)
    }
    return result
  } catch (error) {
    console.warn(`[protection] 导出缓存清扫失败：${error instanceof Error ? error.message : String(error)}`)
    return null
  }
}

export interface DeliverExportFileInput {
  readonly fileName: string
  readonly bytes: Uint8Array
  readonly io: ExportCacheIo
  readonly now?: () => number
  /** 把字节写成缓存文件，返回 uri */
  readonly writeCache: (fileName: string, bytes: Uint8Array) => Promise<string>
  readonly shareAvailable: () => Promise<boolean>
  readonly share: (uri: string) => Promise<void>
}

export type DeliverExportFileResult =
  | { readonly ok: true; readonly uri: string }
  | { readonly ok: false; readonly reason: string }

/**
 * 导出交付：**先清扫旧残留，再写本次文件，再分享**。
 * 清扫在写入之前，且有宽限期兜底，所以本次刚生成的文件不会被它删掉；分享 resolve 后也不删本次文件。
 */
export const deliverExportFile = async (input: DeliverExportFileInput): Promise<DeliverExportFileResult> => {
  await sweepExportCacheQuietly({ io: input.io, ...(input.now === undefined ? {} : { now: input.now }) })
  const uri = await input.writeCache(input.fileName, input.bytes)
  if (!(await input.shareAvailable())) {
    return { ok: false, reason: `本机没有系统分享面板；字节只落在应用缓存 ${input.fileName}（稍后会被自动清理）` }
  }
  await input.share(uri)
  return { ok: true, uri }
}

export interface ImportCopyIo {
  readonly read: (uri: string) => Promise<Uint8Array>
  readonly remove: (uri: string) => Promise<void>
}

/**
 * 读 DocumentPicker 的 `copyToCacheDirectory` 副本，**无论读成功还是失败**都删掉副本。
 * 字节已经读进内存（成功）或根本读不出来（失败），副本都没有继续留着的理由；删除失败只记日志，
 * 不覆盖读取本身的结果 / 错误。
 */
export const readImportCopyThenDiscard = async (uri: string, io: ImportCopyIo): Promise<Uint8Array> => {
  try {
    return await io.read(uri)
  } finally {
    try {
      await io.remove(uri)
    } catch (error) {
      console.warn(`[protection] 导入副本没删掉：${error instanceof Error ? error.message : String(error)}`)
    }
  }
}
