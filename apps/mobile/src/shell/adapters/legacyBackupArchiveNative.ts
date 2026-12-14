/**
 * C 线：把 `legacyBackupArchive.ts` 的**只读端口**接到原生侧（`LegacyBackupArchiveReader.kt`）。
 *
 * 这一层只做三件事：路径拼装、类型转换、错误翻译。**没有任何写操作**：
 * 端口合同只有 `list` / `read`，原生合同只有 `list` / `read` / `sha256`。
 *
 * 为什么把原生模块做成**注入**而不是直接 `requireNativeModule('JingluoNative')`：
 *  · 本文件的唯一目的，是让「读备份」这条恢复路径在真机上跑得起来；
 *    但 `JingluoNativeModule.kt`（注册方法的地方）不在本泳道的修改范围内，方法名随时可能变；
 *  · 注入之后，单元测试可以直接喂假桥（见 `tests/unit/c-line-legacy-backup-archive.test.mjs`），
 *    真机侧则由装配层把真模块传进来。
 *
 * 装配示例（等 `JingluoNativeModule.kt` 注册了下面三个方法之后）：
 *
 * ```ts
 * // apps/mobile/src/shell/adapters/productionPorts.ts（不是本文件的职责）
 * import { requireNativeModule } from 'expo-modules-core'
 * import { createNativeLegacyBackupDirPort } from './legacyBackupArchiveNative.js'
 *
 * const native = requireNativeModule('JingluoNative')
 * const dir = createNativeLegacyBackupDirPort({
 *   filesDir: native.legacyFilesDirPath, // 见下「filesDir 从哪来」
 *   list: (filesDir) => native.legacyBackupList(filesDir),
 *   read: (filesDir, name) => native.legacyBackupRead(filesDir, name),
 *   sha256: (filesDir, name) => native.legacyBackupSha256(filesDir, name),
 * })
 * ```
 *
 * `filesDir` 从哪来：旧壳用的是 `context.filesDir`（`BackupFilePlugin.java:82`），
 * 原生侧 `LegacyBackupArchiveReader` 自己拼 `backups` 子目录。TS 侧**不许**猜层级，
 * 所以这个值必须由模块给（`app.json` / 一个常量方法都行），本文件只要求它非空。
 */

import type { LegacyBackupDirPort, LegacyBackupFileEntry } from './legacyBackupArchive.js'

/**
 * 原生桥的最小合同（与 `LegacyBackupArchiveReader` 的三个 `@JvmStatic` 一一对应）。
 *
 * 参数顺序与 Kotlin 一致：`filesDir` 在前。返回值允许 `undefined` / `null`（原生读不到时）。
 */
export const LEGACY_BACKUP_READ_CHUNK_BYTES = 4 * 1024 * 1024
export const LEGACY_BACKUP_MAX_CHUNKED_READ_BYTES = 1536 * 1024 * 1024

export type LegacyBackupNativeBridge = {
  /** App 的 `filesDir` 绝对路径（旧壳 `context.filesDir`）。**不是** `backups` 目录本身。 */
  readonly filesDir: string
  /** 对应 `LegacyBackupArchiveReader.list`：`[{name, sizeBytes, mtimeMs}]`，已排除 `.part`。 */
  list(filesDir: string): Promise<readonly unknown[] | null | undefined>
  /** 对应 `LegacyBackupArchiveReader.read`：整份字节；不存在 / 太大（>64 MiB）时为 null。 */
  read(filesDir: string, name: string): Promise<Uint8Array | ArrayBuffer | null | undefined>
  /** 对应 `LegacyBackupArchiveReader.readChunk`：按偏移分块读取超大无压缩 STORE 备份包（>64 MiB）。 */
  readChunk?(filesDir: string, name: string, offset: number, length: number): Promise<Uint8Array | ArrayBuffer | null | undefined>
  /** 对应 `LegacyBackupArchiveReader.sha256`：小写 hex；读不出来为 null。 */
  sha256(filesDir: string, name: string): Promise<string | null | undefined>
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const toEntry = (value: unknown): LegacyBackupFileEntry | null => {
  if (!isRecord(value)) {
    return null
  }
  const name = value.name
  const sizeBytes = value.sizeBytes
  const mtimeMs = value.mtimeMs
  if (typeof name !== 'string' || name.length === 0) {
    return null
  }
  if (typeof sizeBytes !== 'number' || !Number.isFinite(sizeBytes) || sizeBytes < 0) {
    return null
  }
  if (typeof mtimeMs !== 'number' || !Number.isFinite(mtimeMs)) {
    return null
  }
  return { name, sizeBytes, mtimeMs }
}

const toBytes = (value: Uint8Array | ArrayBuffer | null | undefined): Uint8Array | undefined => {
  if (value === null || value === undefined) {
    return undefined
  }
  if (value instanceof Uint8Array) {
    return value
  }
  if (value instanceof ArrayBuffer) {
    return new Uint8Array(value)
  }
  return undefined
}

/**
 * 建一个真机可用的只读端口。
 *
 * 失败语义（与旧壳 `BackupFilePlugin` 对齐，**不抛给界面**）：
 *  · 目录不存在 → `list()` 得到空数组 → 上层判定 `none`（「一次都没备份过」是正面结论）；
 *  · 文件读不到 → `read()` 得到 `undefined` → 上层判 `archive-missing`；
 *  · 原生抛错（权限 / IO）→ **原样向上抛**：那是「读不到」，不许折成 `none`。
 */
export const createNativeLegacyBackupDirPort = (
  bridge: LegacyBackupNativeBridge,
): LegacyBackupDirPort => {
  if (bridge.filesDir.trim().length === 0) {
    throw new Error('legacy backup dir port: filesDir 为空（必须先由原生侧给出 filesDir 绝对路径）')
  }
  let cachedEntries: readonly LegacyBackupFileEntry[] | null = null

  const readEntries = async (): Promise<readonly LegacyBackupFileEntry[]> => {
    const raw = await bridge.list(bridge.filesDir)
    if (raw === null || raw === undefined) {
      cachedEntries = []
      return []
    }
    const entries: LegacyBackupFileEntry[] = []
    for (const item of raw) {
      const entry = toEntry(item)
      // 原生给不出合法三元组的条目直接丢：宁可少一条候选，也不许拿半个条目去判 valid。
      if (entry !== null) {
        entries.push(entry)
      }
    }
    cachedEntries = entries
    return entries
  }

  const port: LegacyBackupDirPort = {
    list: readEntries,
    async read(name) {
      const direct = toBytes(await bridge.read(bridge.filesDir, name))
      if (direct !== undefined) {
        return direct
      }
      if (typeof bridge.readChunk !== 'function') {
        return undefined
      }
      const entries = cachedEntries ?? (await readEntries())
      const entry = entries.find((candidate) => candidate.name === name)
      if (entry === undefined) {
        return undefined
      }
      if (entry.sizeBytes === 0) {
        return new Uint8Array(0)
      }
      if (entry.sizeBytes < 0 || entry.sizeBytes > LEGACY_BACKUP_MAX_CHUNKED_READ_BYTES) {
        return undefined
      }
      const merged = new Uint8Array(entry.sizeBytes)
      let offset = 0
      while (offset < entry.sizeBytes) {
        const want = Math.min(LEGACY_BACKUP_READ_CHUNK_BYTES, entry.sizeBytes - offset)
        const slice = toBytes(await bridge.readChunk(bridge.filesDir, name, offset, want))
        if (slice === undefined || slice.byteLength <= 0 || offset + slice.byteLength > entry.sizeBytes) {
          return undefined
        }
        merged.set(slice, offset)
        offset += slice.byteLength
      }
      return merged
    },
  }
  if (typeof bridge.readChunk === 'function') {
    const readChunk = bridge.readChunk.bind(bridge)
    Object.defineProperty(port, 'readRange', {
      enumerable: false,
      value: async (name: string, offset: number, length: number): Promise<Uint8Array | undefined> => {
        if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0) {
          return undefined
        }
        if (length === 0) return new Uint8Array(0)
        return toBytes(await readChunk(bridge.filesDir, name, offset, length))
      },
    })
  }
  return port
}

/**
 * 带 sha256 的增强版：`list()` 会给每条补上 `sha256`（清单校验能多一道字节级比对）。
 *
 * 单独一个函数而不是默认行为，是因为真机上算整档 sha256 要读一遍全部字节
 * （旧壳自己也只在 restore 前算：`backupApi.ts:704-716`）。列目录时算一遍几十 MB 太贵，
 * 所以这个版本只该在「候选很少、准备恢复」时用。
 */
export const createNativeLegacyBackupDirPortWithDigests = (
  bridge: LegacyBackupNativeBridge,
): LegacyBackupDirPort => {
  const base = createNativeLegacyBackupDirPort(bridge)
  return {
    async list() {
      const entries = await base.list()
      const withDigests: LegacyBackupFileEntry[] = []
      for (const entry of entries) {
        const sha256 = await bridge.sha256(bridge.filesDir, entry.name)
        withDigests.push(
          typeof sha256 === 'string' && /^[0-9a-f]{64}$/.test(sha256)
            ? { ...entry, sha256 }
            : entry,
        )
      }
      return withDigests
    },
    read: (name) => base.read(name),
    ...(base.readRange === undefined ? {} : { readRange: base.readRange }),
  }
}
