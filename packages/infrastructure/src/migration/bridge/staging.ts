/**
 * W8-12：快照写入 staging（08 §5.2 第 3 步 / §5.1「长操作分批并有事务边界」）。
 *
 * 三条硬口径：
 *  1. **先算空间再动笔**。磁盘余量不足时在写第一个字节之前就中止（`insufficient-space`）——
 *     「写到一半 ENOSPC」留下的正是最危险的半迁移。
 *  2. **每批一个事务**，批大小同时受行数（STAGING_BATCH_ROWS）与字节预算（MAX_STAGING_BATCH_BYTES = 4 MiB）双上界约束。
 *     防止 5 个 100MB 大会话因行数 <= 200 而被塞进同一个 500MB 超大事务导致内存峰值暴涨与进度停滞；
 *     同时对 <= 4 MiB 的常规中小表保持与纯行数切片完全一致的批次数。
 *  3. **原件按哈希校验后才落盘**。写入前重新从旧库读一次字节并核对导出时的 SHA-256：
 *     旧数据在迁移过程中被改动（或原件消失）必须当场失败，不能写进一份对不上的原件。
 */
import { canonicalJson, binaryBytesOf, isBinaryValue } from '../canonical.js'
import {
  DEFAULT_IMPORT_CONCURRENCY,
  prefetchOrdered,
  resolveConcurrency,
} from './boundedPipeline.js'
import { canonicalByteLengthOf, clearPreparedCanonicalTexts, utf8Bytes } from './bytes.js'
import {
  releaseSourceContentCache,
  sourceBinaryDigestKey,
  sourceContentCacheFor,
  sourceFileDigestKey,
  type SourceContentCache,
} from './contentCache.js'
import { BridgeRefusedError } from './errors.js'
import type { LegacySourcePort, StageDeps } from './ports.js'
import {
  STAGING_BATCH_ROWS,
  STAGING_META_KEYS,
  STAGING_RESERVE_BYTES,
  STAGING_ROW_OVERHEAD_BYTES,
  STAGING_TABLES,
  legacyPrimaryKeyOf,
  legacyStagingTableOf,
  type AttachmentRecord,
  type LegacyRow,
  type SnapshotBinary,
  type SourceSnapshot,
} from './types.js'

export const STAGED_BINARIES_KEY = 'binaries'
/** 单个 staging 事务的净负载字节软上界（4 MiB），确保多个 100MB 大会话逐条独立提交事务并推进进度。 */
const MAX_STAGING_BATCH_BYTES = 4 * 1024 * 1024

const yieldBetweenLargeBatches = (): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, 0)
  })

export type StagingSpaceEstimate = {
  /** 规范化行 + 原件字节的净负载。 */
  readonly payloadBytes: number
  /** 行数 × 每行估算开销。 */
  readonly rowOverheadBytes: number
  /** 必须留出的余量（journal/WAL/系统临时文件）。 */
  readonly reserveBytes: number
  /** 允许开始写入的最低可用余量。 */
  readonly requiredBytes: number
  readonly rows: number
}

const chunked = <T>(items: readonly T[], size: number): T[][] => {
  const out: T[][] = []
  for (let index = 0; index < items.length; index += size) {
    out.push(items.slice(index, index + size))
  }
  return out
}

const chunkedRecordsByRowsAndBytes = (
  records: readonly LegacyRow[],
  maxRows: number,
  maxBytes: number,
): { readonly rows: LegacyRow[]; readonly approxBytes: number }[] => {
  const out: { readonly rows: LegacyRow[]; readonly approxBytes: number }[] = []
  let current: LegacyRow[] = []
  let currentBytes = 0
  for (const record of records) {
    const recBytes = canonicalByteLengthOf(record) ?? 0
    if (current.length > 0 && (current.length >= maxRows || currentBytes + recBytes > maxBytes)) {
      out.push({ rows: current, approxBytes: currentBytes })
      current = []
      currentBytes = 0
    }
    current.push(record)
    currentBytes += recBytes
  }
  if (current.length > 0) {
    out.push({ rows: current, approxBytes: currentBytes })
  }
  return out
}

/** 快照落盘需要多少字节。**宁可高估**：低估的后果是「设备刚好满」时写死在一半。 */
export const estimateStagingBytes = (snapshot: SourceSnapshot): StagingSpaceEstimate => {
  let payloadBytes = 0
  let rows = 0
  const add = (value: unknown, memoizedBytes?: number): void => {
    payloadBytes += memoizedBytes ?? utf8Bytes(canonicalJson(value)).byteLength
    rows += 1
  }
  for (const store of snapshot.stores) {
    for (const record of store.records) {
      add(record, canonicalByteLengthOf(record))
    }
  }
  for (const attachment of snapshot.attachments) {
    add(attachmentRow(attachment))
    payloadBytes += attachment.bytes ?? 0
  }
  for (const binary of snapshot.binaries ?? []) {
    payloadBytes += binary.bytes
  }
  for (const row of settingsRows(snapshot)) {
    add(row)
  }
  const rowOverheadBytes = rows * STAGING_ROW_OVERHEAD_BYTES
  return {
    payloadBytes,
    rowOverheadBytes,
    reserveBytes: STAGING_RESERVE_BYTES,
    requiredBytes: payloadBytes + rowOverheadBytes + STAGING_RESERVE_BYTES,
    rows,
  }
}

/** 附件表的一行。原件字节不在这张表里（走附件 staging 目录），这里只留可对账的 digest。 */
export const attachmentRow = (attachment: AttachmentRecord): LegacyRow => ({
  id: attachment.fileId,
  origin: attachment.origin,
  sha256: attachment.sha256 ?? null,
  bytes: attachment.bytes ?? null,
})

/**
 * 设置表的全部行。
 */
export const settingsRows = (snapshot: SourceSnapshot): LegacyRow[] => {
  const keys = [...new Set([...Object.keys(snapshot.settings.entries), ...Object.keys(snapshot.settings.semantics)])].sort()
  return keys.map((key) => {
    const explicit = Object.hasOwn(snapshot.settings.entries, key)
    return {
      key,
      explicit,
      value: explicit ? (snapshot.settings.entries[key] ?? null) : null,
      semantics: snapshot.settings.semantics[key] ?? 'default',
    }
  })
}

const storeIndex = async (
  source: LegacySourcePort,
  store: string,
): Promise<ReadonlyMap<string, LegacyRow>> => {
  const keyField = legacyPrimaryKeyOf(store)
  const index = new Map<string, LegacyRow>()
  for (const row of await source.readAll(store)) {
    const key = row[keyField]
    if (typeof key === 'string' && !index.has(key)) {
      index.set(key, row)
    }
  }
  return index
}

const binaryBytesFrom = async (
  index: ReadonlyMap<string, LegacyRow>,
  binary: SnapshotBinary,
): Promise<Uint8Array | undefined> => {
  const row = index.get(binary.key)
  if (row === undefined) {
    return undefined
  }
  let node: unknown = row
  for (const segment of binary.field.split('.')) {
    if (node === null || typeof node !== 'object') {
      return undefined
    }
    node = Array.isArray(node) ? node[Number(segment)] : (node as LegacyRow)[segment]
  }
  return isBinaryValue(node) ? await binaryBytesOf(node) : undefined
}

type StageVerifySource = 'rehash' | 'cached'
type VerifiedAttachment = { readonly attachment: AttachmentRecord; readonly bytes?: Uint8Array }
type VerifiedBinary = { readonly binary: SnapshotBinary; readonly bytes: Uint8Array }

const sameBytes = (left: Uint8Array, right: Uint8Array): boolean => {
  if (left.byteLength !== right.byteLength) {
    return false
  }
  for (let index = 0; index < left.byteLength; index += 1) {
    if (left[index] !== right[index]) {
      return false
    }
  }
  return true
}

const digestOfBytes = async (
  deps: StageDeps,
  cache: SourceContentCache,
  key: string,
  bytes: Uint8Array,
  verifySource: StageVerifySource,
): Promise<{ readonly sha256: string; readonly byteLength: number }> => {
  if (verifySource === 'cached') {
    const retained = cache.bytesOf(key)
    const known = retained === undefined ? undefined : cache.peek(key)
    if (retained !== undefined && known !== undefined && sameBytes(retained, bytes)) {
      return known
    }
  }
  return { sha256: await deps.checksum.sha256(bytes), byteLength: bytes.byteLength }
}

const verifyAttachment = async (
  deps: StageDeps,
  attachment: AttachmentRecord,
  cache: SourceContentCache,
  verifySource: StageVerifySource,
  sealedOriginals: boolean,
): Promise<VerifiedAttachment> => {
  if (attachment.origin !== 'original') {
    return { attachment }
  }
  const key = sourceFileDigestKey(attachment.fileId)
  const hashOriginal = deps.source.hashOriginal
  if (sealedOriginals && hashOriginal !== undefined) {
    if (verifySource === 'cached') {
      const known = cache.peek(key)
      if (known !== undefined && known.sha256 === attachment.sha256 && known.byteLength === attachment.bytes) {
        return { attachment }
      }
    }
    const actual = await hashOriginal(attachment.fileId)
    if (!actual || actual.sha256 !== attachment.sha256 || actual.byteLength !== attachment.bytes) {
      throw new BridgeRefusedError('source-changed', '封存附件与导出登记不符')
    }
    cache.remember(key, { sha256: actual.sha256, byteLength: actual.byteLength })
    return { attachment }
  }
  const bytes = await deps.source.readOriginal(attachment.fileId)
  if (bytes === undefined) {
    throw new BridgeRefusedError(
      'source-changed',
      `附件 ${attachment.fileId} 的原件在迁移过程中读不到了：中止（旧数据可能正被旧壳写入）`,
    )
  }
  const digest = await digestOfBytes(deps, cache, key, bytes, verifySource)
  if (digest.sha256 !== attachment.sha256) {
    throw new BridgeRefusedError(
      'source-changed',
      `附件 ${attachment.fileId} 的原件哈希变了（${attachment.sha256} → ${digest.sha256}）：中止`,
    )
  }
  cache.remember(key, digest, bytes)
  return { attachment, bytes }
}

const verifyBinary = async (
  deps: StageDeps,
  binary: SnapshotBinary,
  indexOf: (store: string) => Promise<ReadonlyMap<string, LegacyRow>>,
  cache: SourceContentCache,
  verifySource: StageVerifySource,
): Promise<VerifiedBinary> => {
  const index = await indexOf(binary.store)
  const bytes = await binaryBytesFrom(index, binary)
  if (bytes === undefined) {
    throw new BridgeRefusedError(
      'source-changed',
      `${binary.store}.${binary.field}（主键 ${binary.key}）的字节在迁移过程中读不到了：中止（旧数据可能正被旧壳写入）`,
    )
  }
  const key = sourceBinaryDigestKey(binary.store, binary.key, binary.field, bytes.byteLength)
  const digest = await digestOfBytes(deps, cache, key, bytes, verifySource)
  if (digest.sha256 !== binary.sha256) {
    throw new BridgeRefusedError(
      'source-changed',
      `${binary.store}.${binary.field}（主键 ${binary.key}）的字节摘要变了（${binary.sha256} → ${digest.sha256}）：中止`,
    )
  }
  cache.remember(key, digest, bytes)
  return { binary, bytes }
}

/** 磁盘余量检查（在写第一个字节之前调用）。 */
export const ensureStagingSpace = async (
  deps: Pick<StageDeps, 'disk'>,
  requiredBytes: number,
): Promise<{ readonly freeBytes: number; readonly requiredBytes: number }> => {
  const freeBytes = await deps.disk.freeBytes()
  if (!Number.isFinite(freeBytes) || freeBytes < 0) {
    throw new BridgeRefusedError('insufficient-space', `磁盘余量不可用（${String(freeBytes)}）：拒绝开始写入`)
  }
  if (freeBytes < requiredBytes) {
    throw new BridgeRefusedError(
      'insufficient-space',
      `磁盘余量 ${freeBytes} 字节 < 需要 ${requiredBytes} 字节（含保留量 ${STAGING_RESERVE_BYTES}）：` +
        '拒绝开始写入，避免写到一半 ENOSPC 留下半迁移',
    )
  }
  return { freeBytes, requiredBytes }
}

export type StageResult = {
  /** 每个表实际写入的记录数（sqlite 行数，不是批次数）。 */
  readonly staged: Readonly<Record<string, number>>
  readonly batches: number
  readonly estimate: StagingSpaceEstimate
}

export type StageOptions = {
  /** 每个事务最多写多少行（默认 `STAGING_BATCH_ROWS`）。 */
  readonly batchRows?: number
  /** 核验/落盘的重叠度（默认 `DEFAULT_IMPORT_CONCURRENCY`；`1` = 逐条串行，等价性对拍用）。 */
  readonly concurrency?: number
  /** 附件/二进制的核验口径。 */
  readonly verifySource?: 'rehash' | 'cached'
  /** 本次导入的源侧摘要缓存。默认按 `deps.source` 实例分配（与导出阶段共用一份）。 */
  readonly cache?: SourceContentCache
  /** Whether attachment originals are already sealed externally (e.g. `stagedObjects`) instead of stored in staging. */
  readonly sealedOriginalsExternal?: boolean
  /** 可选显示观测回调：每提交一批 staging 事务通知一次（抛错不影响写入）。 */
  readonly onBatchStaged?: (completedBatches: number, estimatedTotalBatches: number) => void
}

type ResolvedStageOptions = {
  readonly batchRows: number
  readonly concurrency: number
  readonly verifySource: 'rehash' | 'cached'
  readonly cache: SourceContentCache
  readonly sealedOriginalsExternal?: boolean
  readonly onBatchStaged?: (completedBatches: number, estimatedTotalBatches: number) => void
}

export const stageSnapshot = async (
  deps: StageDeps,
  snapshot: SourceSnapshot,
  options: StageOptions = {},
): Promise<StageResult> => {
  const ownsCache = options.cache === undefined
  const cache = options.cache ?? sourceContentCacheFor(deps.source)
  const resolved: ResolvedStageOptions = {
    batchRows: options.batchRows ?? STAGING_BATCH_ROWS,
    concurrency: resolveConcurrency(options.concurrency, DEFAULT_IMPORT_CONCURRENCY),
    verifySource: options.verifySource ?? 'rehash',
    cache,
    ...(options.sealedOriginalsExternal === undefined ? {} : { sealedOriginalsExternal: options.sealedOriginalsExternal }),
    ...(options.onBatchStaged === undefined ? {} : { onBatchStaged: options.onBatchStaged }),
  }
  try {
    return await stageSnapshotInto(deps, snapshot, resolved)
  } finally {
    for (const store of snapshot.stores) {
      clearPreparedCanonicalTexts(store.records)
    }
    if (ownsCache) {
      releaseSourceContentCache(deps.source, 'staging-end')
    }
  }
}

const stageSnapshotInto = async (
  deps: StageDeps,
  snapshot: SourceSnapshot,
  options: ResolvedStageOptions,
): Promise<StageResult> => {
  if (snapshot.corruptAttachments.length > 0) {
    const first = snapshot.corruptAttachments[0]
    throw new BridgeRefusedError(
      'attachment-corrupt',
      `旧库有 ${snapshot.corruptAttachments.length} 个附件原件读不出来（首个 ${first?.fileId}: ${first?.reason}）：拒绝写入 staging`,
    )
  }
  const batchRows = options.batchRows
  if (!Number.isInteger(batchRows) || batchRows < 1) {
    throw new Error(`stageSnapshot: batchRows 必须是正整数，收到 ${String(batchRows)}`)
  }

  const estimate = estimateStagingBytes(snapshot)
  await ensureStagingSpace(deps, estimate.requiredBytes)

  let batches = 0
  const staged: Record<string, number> = {}
  const settingRows = settingsRows(snapshot)
  const binaries = snapshot.binaries ?? []
  const storeSlicesByTable = snapshot.stores.map((store) => ({
    store,
    slices: chunkedRecordsByRowsAndBytes(store.records, batchRows, MAX_STAGING_BATCH_BYTES),
  }))
  const estimatedTotalBatches =
    storeSlicesByTable.reduce((sum, entry) => sum + entry.slices.length, 0) +
    Math.ceil(snapshot.attachments.length / batchRows) +
    (binaries.length > 0 ? Math.ceil(binaries.length / batchRows) : 0) +
    Math.ceil(settingRows.length / batchRows) +
    1
  const notifyBatch = (): void => {
    try { options.onBatchStaged?.(batches, Math.max(batches, estimatedTotalBatches)) } catch { /* observer */ }
  }

  for (const { store, slices } of storeSlicesByTable) {
    const table = legacyStagingTableOf(store.name)
    for (const [sliceIndex, slice] of slices.entries()) {
      await deps.staging.transaction(async (tx) => {
        await tx.putRows(table, slice.rows)
      })
      batches += 1
      notifyBatch()
      if (slice.approxBytes >= MAX_STAGING_BATCH_BYTES && sliceIndex + 1 < slices.length) {
        await yieldBetweenLargeBatches()
      }
    }
    staged[table] = store.records.length
  }

  const attachments = snapshot.attachments
  const sealedOriginals = options.sealedOriginalsExternal ?? deps.sealedOriginalsExternal ?? (deps.source.hashOriginal !== undefined)

  for (const slice of chunked(attachments, batchRows)) {
    const verified = prefetchOrdered(slice, options.concurrency, (attachment) =>
      verifyAttachment(deps, attachment, options.cache, options.verifySource, sealedOriginals),
    )
    if (sealedOriginals) {
      const checked: AttachmentRecord[] = []
      for await (const item of verified) {
        checked.push(item.attachment)
      }
      await deps.staging.transaction(async (tx) => {
        await tx.putRows(STAGING_TABLES.attachments, checked.map(attachmentRow))
      })
    } else {
      await deps.staging.transaction(async (tx) => {
        const rows: LegacyRow[] = []
        for await (const item of verified) {
          if (item.bytes !== undefined) {
            await tx.putOriginal(item.attachment.fileId, item.bytes)
          }
          rows.push(attachmentRow(item.attachment))
        }
        await tx.putRows(STAGING_TABLES.attachments, rows)
      })
    }
    batches += 1
    notifyBatch()
  }
  staged[STAGING_TABLES.attachments] = attachments.length

  if (binaries.length > 0) {
    const indexes = new Map<string, Promise<ReadonlyMap<string, LegacyRow>>>()
    const indexOf = (store: string): Promise<ReadonlyMap<string, LegacyRow>> => {
      const existing = indexes.get(store)
      if (existing !== undefined) {
        return existing
      }
      const pending = storeIndex(deps.source, store)
      indexes.set(store, pending)
      return pending
    }
    for (const slice of chunked(binaries, batchRows)) {
      const verified = prefetchOrdered(slice, options.concurrency, (binary) =>
        verifyBinary(deps, binary, indexOf, options.cache, options.verifySource),
      )
      await deps.staging.transaction(async (tx) => {
        for await (const item of verified) {
          await tx.putOriginal(item.binary.ref, item.bytes)
        }
      })
      batches += 1
      notifyBatch()
    }
  }
  if (binaries.length > 0) {
    staged[STAGED_BINARIES_KEY] = binaries.length
  }

  for (const slice of chunked(settingRows, batchRows)) {
    await deps.staging.transaction(async (tx) => {
      await tx.putRows(STAGING_TABLES.settings, slice)
    })
    batches += 1
    notifyBatch()
  }
  staged[STAGING_TABLES.settings] = settingRows.length

  await deps.staging.transaction(async (tx) => {
    await tx.putMeta(STAGING_META_KEYS.sourceVersion, String(snapshot.sourceVersion))
    await tx.putMeta(STAGING_META_KEYS.targetSchema, String(snapshot.targetVersion))
    await tx.putMeta(STAGING_META_KEYS.sourceFingerprint, snapshot.sourceFingerprint)
    await tx.putMeta(STAGING_META_KEYS.exportedAt, String(snapshot.exportedAt))
    await tx.putMeta(STAGING_META_KEYS.stagingStartedAt, String(deps.clock.now()))
    if (snapshot.quarantinedAttachments !== undefined && snapshot.quarantinedAttachments.length > 0) {
      await tx.putMeta(STAGING_META_KEYS.quarantinedAttachments, canonicalJson(snapshot.quarantinedAttachments))
    }
    if (snapshot.healedAnomalies !== undefined && snapshot.healedAnomalies.length > 0) {
      await tx.putMeta(STAGING_META_KEYS.healedAnomalies, canonicalJson(snapshot.healedAnomalies))
    }
  })
  batches += 1
  notifyBatch()

  return { staged, batches, estimate }
}

export const commitStaging = async (
  deps: Pick<StageDeps, 'staging' | 'clock'>,
  input: { readonly fromVersion: number; readonly toVersion: number; readonly sourceFingerprint: string },
): Promise<number> => {
  const at = deps.clock.now()
  await deps.staging.transaction(async (tx) => {
    await tx.putMeta(STAGING_META_KEYS.committedAt, String(at))
    await tx.putMeta(STAGING_META_KEYS.migratedFrom, String(input.fromVersion))
    await tx.putMeta(STAGING_META_KEYS.targetSchema, String(input.toVersion))
    await tx.putMeta(STAGING_META_KEYS.sourceFingerprint, input.sourceFingerprint)
  })
  return at
}
