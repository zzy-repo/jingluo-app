/**
 * 「存储空间」卡片的数据口实现（`StorageSummaryPort`）。
 * 产品规格：docs/product/FILE-STORAGE-UX-SPEC.md §2 卡片三。
 *
 * ── readSummary：真实读取，读不到就抛，绝不拿 0 冒充 ───────────────────────────────
 *   usedBytes        = 聊天记录（会话正文按 UTF-8 计，复用 S08 的 `probeDataVolume` 口径的 `mainStoreBytes`）
 *                    + 附件**实际落盘**字节（内容寻址仓里去重后的对象，逐个 `stat` 回读真实长度）
 *                    + 尚未迁出的旧 BLOB 行（`file_objects.storage_path IS NULL`，按行登记的字节，
 *                      每个附件 id 只算一次）。
 *                    只统计「当前账号的会话」引用到的附件；没有任何会话引用的孤儿对象不算「聊天记录与图片附件」。
 *   dedupeSavedBytes = Σ(每条 `message_attachments` 引用的原件字节) − Σ(去重后实际对象字节)，下限 0。
 *                    只有 `storage_path` 非空的行参与；旧 BLOB 行不参与去重（它们没进内容寻址仓，谈不上节省）。
 *
 * ── clearTempCache：只走 `planSafeReclamation` 的安全清单 ────────────────────────────
 *   候选只来自三个来源，别的路径根本不会被列出来，更不会被删：
 *     · `rebuildable-cache` —— `cache/**`（可重建缓存目录）；
 *     · `temp-file`        —— `staging|objects|backups` 下的 `*.tmp` / `*.tmp-*`，且「超过宽限期没动过」
 *                              「不被任何 `file_objects.storage_path` 引用」才算无依赖（否则带 refs ⇒ 计划里保留）；
 *     · `temp-file`（孤儿归档）—— `backups/**` 下 `b-<ms>.zip` / `b-<ms>.attachments.zip`，**同目录没有** `b-<ms>.manifest.json`
 *                              （清单是最后一个提交的文件：没有清单 = 进程在提交前被杀 / 清单被撤回，这份归档永远不会成为恢复点），
 *                              且同样要「超过宽限期没动过」才算孤儿（正在写的那一份清单还没落地，不能碰）；
 *     · `old-backup`       —— 已校验完整的备份集，经 `planRetention` 判超额，最新一份完整备份（最后有效恢复点）永远受保护。
 *     · `temp-file`（导出残留）—— 应用**缓存目录**（不在私有目录里）下的 `jingluo-archive-YYYYMMDD-HHmm.jlpk`，
 *                              且 mtime 早于宽限期（60 分钟，拿不到 mtime 不算）。候选 id 为 `export-cache:<文件名>`，
 *                              删除走 `ExportCacheIo`（不走私有目录的 `files`），`freedBytes` 同样是删后回读确认的字节。
 *   装配层加载期不得拖入平台库：本文件只依赖 `ExportCacheIo` 接口（纯逻辑在 `exportCacheSweep.ts`），不 import
 *   `filesystem/native` / `expo-*`。真实缓存目录实现（`exportCacheNativeIo.ts`）由 productionAssembly 注入
 *   （运行时入口 `app/_layout.tsx` 创建并经 `exportCache` 传入）；没注入 = 不清理导出残留。
 *   不列出、因此永不触碰：会话/消息（SQLite）、`objects/**` 里的原件、`restore-staging/**`（迁移/恢复 journal）、
 *   `backups.index/**`、不完整或被拒的备份集。
 *   执行前再做一次路径白名单校验（防御计划被改写）；`freedBytes` 是**删之前现量、删之后回读确认已不存在**的字节和，
 *   不是计划里的预估。
 */
import type { DurableFilePort, FilePort } from '@jingluo/contracts/files'
import { FilePortError } from '@jingluo/contracts/files'
import { planSafeReclamation, type ReclaimCandidate } from '@jingluo/core/data-protection'
import type { PrivateDirBackupAdapter } from '@jingluo/infrastructure/backup/private-dir'
import type { SqliteDriverPort } from '@jingluo/infrastructure/storage/sqlite'
import {
  isExportCacheName,
  removeExportCacheEntries,
  selectStaleExportFiles,
  type ExportCacheEntry,
  type ExportCacheIo,
} from '../../presentation/data-protection/exportCacheSweep.js'
import { probeDataVolume } from './dataVolumeProbe.js'
import type { StorageSummaryPort } from '../../presentation/data-protection/storageSummaryPort.js'

/** 可重建缓存目录（逻辑路径）。目录里的文件都按定义可重建，清掉只会让下次重新生成。 */
export const REBUILDABLE_CACHE_DIR = 'cache'
/** 扫描临时文件的根目录。注意 `objects/` 只扫 `.tmp` 后缀，原件本身（以 sha256 命名）永远不进候选。 */
export const TEMP_SCAN_ROOTS = ['staging', 'objects', 'backups'] as const
/** 临时文件至少多久没动过才算孤儿（正在写入的 staging/tmp 不能被清掉）。 */
export const DEFAULT_TEMP_GRACE_MS = 10 * 60 * 1000

/** 导出残留候选的 id 前缀（与私有目录逻辑路径不会冲突：逻辑路径里没有冒号）。 */
const EXPORT_CACHE_ID_PREFIX = 'export-cache:'
const TEMP_NAME = /\.tmp(-[^/]*)?$/
/** 备份集的归档文件名：主归档 `b-<ms>.zip` / 附件归档 `b-<ms>.attachments.zip`（清单 `b-<ms>.manifest.json` 最后提交）。 */
const BACKUP_ARCHIVE_NAME = /^(b-\d+)(\.attachments)?\.zip$/

export type StorageSummaryErrorKind = 'capability-blocked' | 'unreadable' | 'clear-failed'

/** 带具体原因的错误：页面把 `message`/`kind` 翻译成人话，原始原因只进诊断。 */
export class StorageSummaryError extends Error {
  readonly kind: StorageSummaryErrorKind
  /** `clear-failed` 时：失败前已经确认释放的字节。 */
  readonly freedBytes: number
  readonly failures: readonly string[]

  constructor(kind: StorageSummaryErrorKind, detail: string, extra?: { freedBytes?: number; failures?: readonly string[] }) {
    super(`storage-summary (${kind}): ${detail}`)
    this.name = 'StorageSummaryError'
    this.kind = kind
    this.freedBytes = extra?.freedBytes ?? 0
    this.failures = extra?.failures ?? []
  }
}

export interface StorageSummaryDepsInput {
  readonly driver?: SqliteDriverPort
  readonly sessionStore?: {
    loadSessionSummaries(): Promise<readonly { readonly id: string }[]>
    loadSession(id: string): Promise<unknown>
  }
  /** 宿主文件端口（逻辑根 = 应用私有目录）。 */
  readonly files?: FilePort
  /** 有 `stat` 的原子端口：给对象实长与临时文件的 mtime；缺省时临时文件一律按「可能在用」保留。 */
  readonly durableFiles?: DurableFilePort
  /** 备份适配器（已按当前账号分区）+ 备份根目录 + 当前账号的分区目录。 */
  readonly backup?: {
    readonly adapter: Pick<PrivateDirBackupAdapter, 'listBackupSets' | 'pruneByRetention'>
    readonly dir: string
    readonly scopedDir: () => string
  }
  readonly now: () => number
  readonly tempGraceMs?: number
  /**
   * 应用缓存目录里「导出备份文件」的残留（`jingluo-archive-*.jlpk`）。**缺省 = 不清理导出残留**。
   * 它不在私有目录里，所以不经 `files`；真实实现由运行时入口经 `productionAssembly` 注入，测试注入内存实现。
   */
  readonly exportCache?: ExportCacheIo
}

const describe = (error: unknown): string => (error instanceof Error ? error.message : String(error))

const toSize = (value: unknown, label: string): number => {
  const n = typeof value === 'bigint' ? Number(value) : value
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) {
    throw new StorageSummaryError('unreadable', `${label} 不是有效的字节数（${String(value)}）`)
  }
  return n
}

const isNotFound = (error: unknown): boolean => error instanceof FilePortError && error.kind === 'not_found'

const underRoot = (path: string, root: string): boolean => path === root || path.startsWith(`${root}/`)

const baseName = (path: string): string => path.slice(path.lastIndexOf('/') + 1)

export const createMobileStorageSummaryDeps = (input: StorageSummaryDepsInput): StorageSummaryPort => {
  const missing: string[] = []
  if (input.driver === undefined) missing.push('driver')
  if (input.sessionStore === undefined) missing.push('sessionStore')
  if (input.files === undefined) missing.push('files')
  if (missing.length > 0) {
    // 依赖缺失 ⇒ 这个槽位如实报 capability-blocked，不阻塞启动，也不返回 0。
    const blocked = async (): Promise<never> => {
      throw new StorageSummaryError('capability-blocked', `缺少 ${missing.join(' / ')}，无法读取或清理存储空间`)
    }
    return { readSummary: blocked, clearTempCache: blocked }
  }
  const driver = input.driver as SqliteDriverPort
  const sessionStore = input.sessionStore as NonNullable<StorageSummaryDepsInput['sessionStore']>
  const files = input.files as FilePort
  const durable = input.durableFiles
  const graceMs = input.tempGraceMs ?? DEFAULT_TEMP_GRACE_MS
  // 导出残留清理只在注入了 `exportCache` 时进行；缺省 = 不清理（不会自己去取 native 实现）。
  const exportCache: ExportCacheIo | null = input.exportCache ?? null

  const queryRows = async (sql: string): Promise<readonly Record<string, unknown>[]> => {
    const statement = await driver.prepare(sql)
    return (await statement.all([])) as unknown as readonly Record<string, unknown>[]
  }

  const statFile = async (path: string): Promise<{ byteLength: number; mtimeMs: number | null } | null> => {
    const statFn = durable?.stat
    if (typeof statFn === 'function' && durable !== undefined) {
      const found = await durable.stat(path)
      return found === null ? null : { byteLength: found.byteLength, mtimeMs: found.mtimeMs }
    }
    try {
      return { byteLength: (await files.readBytes(path)).byteLength, mtimeMs: null }
    } catch (error) {
      if (isNotFound(error)) return null
      throw error
    }
  }

  const listUnder = async (prefix: string): Promise<string[]> => {
    try {
      return (await files.list(prefix)).filter((path) => underRoot(path, prefix))
    } catch (error) {
      if (isNotFound(error)) return []
      throw new StorageSummaryError('unreadable', `读不了目录 ${prefix}：${describe(error)}`)
    }
  }

  // ───────────────────────────── readSummary

  const readSummaryOnce = async () => {
    // ① 聊天记录：S08 同一口径
    const sessionIds = new Set<string>()
    const reading = await probeDataVolume({
      listSessionIds: async () => {
        const ids = (await sessionStore.loadSessionSummaries()).map((summary) => summary.id)
        for (const id of ids) sessionIds.add(id)
        return ids
      },
      openSession: (id) => sessionStore.loadSession(id),
    })
    if (!reading.ok) {
      throw new StorageSummaryError('unreadable', `读不到聊天记录占用（${reading.reason}）：${reading.detail}`)
    }

    // ② 附件：引用 + 登记（两条简单查询，在内存里连接；不依赖替身 SQL 引擎的 JOIN）
    let refRows: readonly Record<string, unknown>[]
    let objectRows: readonly Record<string, unknown>[]
    try {
      refRows = await queryRows('SELECT session_id, attachment_id FROM message_attachments')
      objectRows = await queryRows('SELECT attachment_id, sha256, byte_length, storage_path FROM file_objects')
    } catch (error) {
      throw new StorageSummaryError('unreadable', `读不到附件登记：${describe(error)}`)
    }
    const registry = new Map<string, { byteLength: number; storagePath: string | null }>()
    for (const row of objectRows) {
      const id = String(row.attachment_id)
      const path = row.storage_path
      registry.set(id, {
        byteLength: toSize(row.byte_length, `file_objects.byte_length(${id})`),
        storagePath: typeof path === 'string' && path !== '' ? path : null,
      })
    }

    let referencedOriginalBytes = 0 // Σ 每个引用的原件字节（仅已进内容寻址仓的行）
    const physicalObjects = new Map<string, number>() // storage_path → 登记长度
    const legacyIds = new Map<string, number>() // 旧 BLOB：attachment_id → 登记长度
    for (const row of refRows) {
      if (!sessionIds.has(String(row.session_id))) continue
      const attachmentId = String(row.attachment_id)
      const entry = registry.get(attachmentId)
      if (entry === undefined) {
        throw new StorageSummaryError('unreadable', `附件 ${attachmentId} 被引用但没有原件登记，占用无法确认`)
      }
      if (entry.storagePath === null) {
        legacyIds.set(attachmentId, entry.byteLength)
        continue
      }
      referencedOriginalBytes += entry.byteLength
      if (!physicalObjects.has(entry.storagePath)) physicalObjects.set(entry.storagePath, entry.byteLength)
    }

    let actualObjectBytes = 0
    for (const [path, declared] of physicalObjects) {
      if (typeof durable?.stat !== 'function') {
        actualObjectBytes += declared // 没有 stat 能力：只能用登记值（如实，不是 0）
        continue
      }
      let found: { byteLength: number } | null
      try {
        found = await durable.stat(path)
      } catch (error) {
        throw new StorageSummaryError('unreadable', `读不到附件原件 ${path}：${describe(error)}`)
      }
      if (found === null) {
        throw new StorageSummaryError('unreadable', `附件原件 ${path} 不在存储里，占用无法确认`)
      }
      actualObjectBytes += found.byteLength
    }
    let legacyBytes = 0
    for (const size of legacyIds.values()) legacyBytes += size

    return {
      usedBytes: reading.mainStoreBytes + actualObjectBytes + legacyBytes,
      dedupeSavedBytes: Math.max(0, referencedOriginalBytes - actualObjectBytes),
    }
  }

  // ───────────────────────────── clearTempCache

  const referencedStoragePaths = async (): Promise<ReadonlySet<string>> => {
    try {
      const rows = await queryRows('SELECT storage_path FROM file_objects')
      return new Set(rows.map((row) => row.storage_path).filter((p): p is string => typeof p === 'string' && p !== ''))
    } catch (error) {
      throw new StorageSummaryError('unreadable', `读不到原件登记，无法确认临时文件有没有被引用：${describe(error)}`)
    }
  }

  /** 备份集的三个落盘文件（平铺路径）；清单最后。 */
  const backupFilePaths = (manifestPath: string): readonly string[] => {
    const base = manifestPath.replace(/\.manifest\.json$/, '')
    return [`${base}.zip`, `${base}.attachments.zip`, manifestPath]
  }
  /** 一个平铺路径可能落在当前账号分区，也可能是旧平铺位置：两处都量。 */
  const measureBackupPath = async (flat: string): Promise<number> => {
    const backup = input.backup
    if (backup === undefined) return 0
    const candidates = new Set<string>([flat])
    if (underRoot(flat, backup.dir)) candidates.add(`${backup.scopedDir()}/${flat.slice(backup.dir.length + 1)}`)
    let total = 0
    for (const path of candidates) {
      const found = await statFile(path)
      if (found !== null) total += found.byteLength
    }
    return total
  }

  /**
   * 孤儿归档：`backups/**` 下有 `b-<ms>[.attachments].zip`、同目录却没有对应 `b-<ms>.manifest.json`。
   * 判定只看「清单文件在不在」（不看 listBackupSets：清单损坏被拒的备份集，清单文件仍在 ⇒ 不是孤儿，原样保留）。
   * 返回的是**路径集合**，执行删除前再按同一集合复核一遍。
   */
  const findOrphanArchives = async (): Promise<ReadonlySet<string>> => {
    const all = await listUnder('backups')
    const present = new Set(all)
    const orphans = new Set<string>()
    for (const path of all) {
      const match = BACKUP_ARCHIVE_NAME.exec(baseName(path))
      if (match === null) continue
      const dir = path.slice(0, path.length - baseName(path).length)
      if (!present.has(`${dir}${match[1]}.manifest.json`)) orphans.add(path)
    }
    return orphans
  }

  const isRemovableTemp = (path: string, orphans: ReadonlySet<string> = new Set()): boolean =>
    (TEMP_NAME.test(baseName(path)) && TEMP_SCAN_ROOTS.some((root) => underRoot(path, root))) || orphans.has(path)
  const isRemovableCache = (path: string): boolean => path.startsWith(`${REBUILDABLE_CACHE_DIR}/`)

  const clearOnce = async (): Promise<{ freedBytes: number }> => {
    const candidates: ReclaimCandidate[] = []
    const protectedStoragePaths = await referencedStoragePaths()
    const nowMs = input.now()
    const orphanArchives = await findOrphanArchives()

    // a) 可重建缓存
    for (const path of await listUnder(REBUILDABLE_CACHE_DIR)) {
      if (!isRemovableCache(path)) continue
      const found = await statFile(path)
      if (found === null) continue
      candidates.push({ id: path, category: 'rebuildable-cache', bytes: found.byteLength })
    }
    // b) 临时文件：无依赖才进「可清」，否则带 refs 让计划保留
    for (const root of TEMP_SCAN_ROOTS) {
      for (const path of await listUnder(root)) {
        if (!isRemovableTemp(path, orphanArchives)) continue
        const found = await statFile(path)
        if (found === null) continue
        const stale = found.mtimeMs !== null && nowMs - found.mtimeMs >= graceMs
        const referenced = protectedStoragePaths.has(path)
        candidates.push({
          id: path,
          category: 'temp-file',
          bytes: found.byteLength,
          ...(stale && !referenced ? {} : { refs: { assets: [referenced ? 'file-object' : 'in-flight'] } }),
        })
      }
    }
    // b2) 导出残留（应用缓存目录里的 jingluo-archive-*.jlpk）：只收「名字匹配 + 过宽限期 + 有 mtime」的
    const exportEntries = new Map<string, ExportCacheEntry>()
    const exportListFailures: string[] = []
    let exportListed: readonly ExportCacheEntry[] = []
    try {
      exportListed = exportCache === null ? [] : await exportCache.list()
    } catch (error) {
      // 缓存目录读不了不该拖垮其它清理：记一条失败，其余照常
      exportListFailures.push(`导出缓存目录: ${describe(error)}`)
    }
    for (const entry of selectStaleExportFiles(exportListed, nowMs)) {
      const id = `${EXPORT_CACHE_ID_PREFIX}${entry.name}`
      exportEntries.set(id, entry)
      candidates.push({ id, category: 'temp-file', bytes: entry.byteLength })
    }
    // c) 超保留旧备份：只收「完整」的备份集；最新一份完整备份 = 最后有效恢复点
    let lastValidRestorePointId: string | null = null
    const backupFilesById = new Map<string, readonly string[]>()
    if (input.backup !== undefined) {
      const listed = await input.backup.adapter.listBackupSets()
      if (!listed.ok) {
        throw new StorageSummaryError('unreadable', `读不到备份列表：${listed.detail ?? '未知原因'}`)
      }
      const complete = listed.sets.filter((set) => set.complete)
      const newest = [...complete].sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id))[0]
      lastValidRestorePointId = newest === undefined ? null : newest.id
      for (const set of complete) {
        const paths = backupFilePaths(set.manifestPath)
        let bytes = 0
        for (const path of paths) bytes += await measureBackupPath(path)
        backupFilesById.set(set.id, paths)
        candidates.push({ id: set.id, category: 'old-backup', bytes, backupKind: 'manual', createdAt: set.createdAt })
      }
    }

    // 先 plan：用户主动点「清理」＝要求回收，所以 lowSpace 置 true；类别红线仍由计划函数守。
    const plan = planSafeReclamation({ lowSpace: true, candidates, lastValidRestorePointId })
    const categoryOf = new Map(plan.decisions.map((decision) => [decision.id, decision.category]))

    let freedBytes = 0
    const failures: string[] = [...exportListFailures]
    const backupIds: string[] = []
    const exportToRemove: ExportCacheEntry[] = []
    for (const id of plan.remove) {
      const category = categoryOf.get(id)
      const exportEntry = exportEntries.get(id)
      if (exportEntry !== undefined) {
        // 只认本次自己列出来的导出残留；名字再校验一遍（防御计划被改写）
        if (category === 'temp-file' && isExportCacheName(exportEntry.name)) exportToRemove.push(exportEntry)
        else failures.push(`${id}: 不在可清理范围内，已拒绝`)
        continue
      }
      if (category === 'old-backup') {
        backupIds.push(id)
        continue
      }
      const allowed =
        (category === 'rebuildable-cache' && isRemovableCache(id)) || (category === 'temp-file' && isRemovableTemp(id, orphanArchives))
      if (!allowed) {
        failures.push(`${id}: 不在可清理范围内，已拒绝`)
        continue
      }
      try {
        const before = await statFile(id)
        if (before === null) continue // 已经不在了（别处清掉的）：不算我们释放的
        await files.remove(id)
        const after = await statFile(id)
        if (after === null) freedBytes += before.byteLength
        else failures.push(`${id}: 删除后仍存在`)
      } catch (error) {
        failures.push(`${id}: ${describe(error)}`)
      }
    }

    if (exportToRemove.length > 0 && exportCache !== null) {
      try {
        const swept = await removeExportCacheEntries(exportCache, exportToRemove)
        freedBytes += swept.freedBytes // 删后回读确认已不存在的字节
        failures.push(...swept.failures)
      } catch (error) {
        failures.push(`导出缓存清理: ${describe(error)}`)
      }
    }

    if (backupIds.length > 0 && input.backup !== undefined) {
      const before = new Map<string, number>()
      for (const id of backupIds) {
        for (const path of backupFilesById.get(id) ?? []) before.set(path, await measureBackupPath(path))
      }
      try {
        const result = await input.backup.adapter.pruneByRetention({
          remove: backupIds,
          protectIds: lastValidRestorePointId === null ? [] : [lastValidRestorePointId],
        })
        for (const failed of result.failed) failures.push(`备份 ${failed.id}: ${failed.detail}`)
      } catch (error) {
        failures.push(`备份清理: ${describe(error)}`)
      }
      for (const [path, size] of before) {
        const after = await measureBackupPath(path)
        freedBytes += Math.max(0, size - after) // 删之后回读：只算真正少掉的字节
      }
    }

    if (failures.length > 0) {
      throw new StorageSummaryError('clear-failed', `清理没有全部完成：${failures.join('；')}`, { freedBytes, failures })
    }
    return { freedBytes }
  }

  let clearing: Promise<{ freedBytes: number }> | null = null
  return {
    readSummary: async () => {
      try {
        return await readSummaryOnce()
      } catch (error) {
        if (error instanceof StorageSummaryError) throw error
        throw new StorageSummaryError('unreadable', describe(error))
      }
    },
    clearTempCache: () => {
      // 并发点击共享同一次清理，避免两趟计划互相踩。
      clearing ??= clearOnce()
        .catch((error: unknown) => {
          if (error instanceof StorageSummaryError) throw error
          throw new StorageSummaryError('clear-failed', describe(error))
        })
        .finally(() => {
          clearing = null
        })
      return clearing
    },
  }
}
