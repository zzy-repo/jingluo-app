/**
 * W8-12：快照写入 staging（08 §5.2 第 3 步 / §5.1「长操作分批并有事务边界」）。
 *
 * 三条硬口径：
 *  1. **先算空间再动笔**。磁盘余量不足时在写第一个字节之前就中止（`insufficient-space`）——
 *     「写到一半 ENOSPC」留下的正是最危险的半迁移。
 *  2. **每批一个事务**，批大小有界（STAGING_BATCH_ROWS）。中途失败只回滚当前批，
 *     已提交的批留在 staging 上；重放靠主键 upsert 覆盖，不产生重复记录（也**没有**清表路径）。
 *  3. **原件按哈希校验后才落盘**。写入前重新从旧库读一次字节并核对导出时的 SHA-256：
 *     旧数据在迁移过程中被改动（或原件消失）必须当场失败，不能写进一份对不上的原件。
 *
 * 提交（`committed_at`）不在这里做，见 `commitStaging`：它必须是整个流程的最后一步，
 * 且在全部对账通过之后才允许调用。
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

/**
 * `staged` 里「二进制字节搬运条数」的键。
 *
 * 为什么单独一个键而不是塞进 `STAGING_TABLES`：它统计的是**字节对象**（背景图这类），
 * 不是某张表的行数；混进表名集合会让「这张表写了几行」这句话失真。
 * 只在真的有二进制时才写这个键 —— 没有背景图的旧库，`staged` 的键集合与 v12 时代逐字相同。
 */
export const STAGED_BINARIES_KEY = 'binaries'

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

/** 快照落盘需要多少字节。**宁可高估**：低估的后果是「设备刚好满」时写死在一半。 */
export const estimateStagingBytes = (snapshot: SourceSnapshot): StagingSpaceEstimate => {
  let payloadBytes = 0
  let rows = 0
  /**
   * `memoizedBytes` 是导出阶段已经算过的规范化 UTF-8 字节数（`bytes.ts` 的旁存）。
   *
   * 为什么可以省：估算要的是**字节数**，而规范化文本与逐条 `canonicalJson` 逐字相同 ——
   * 大包里逐条再序列化一遍等于把导出阶段的 CPU 白烧一次。没有旁存（快照来自反序列化，
   * 或来自别处构造的 `SourceSnapshot`）就自己算，`utf8Bytes(canonicalJson(record)).byteLength`
   * 与旁存值定义上相同，估算结果完全一样。
   */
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
  // 二进制字节（背景图这类）也要算进余量：它们要落到 staging 的原件目录里，不是白写的。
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
 *
 * 为什么要写出「语义为 default 但没有显式条目」的行：只看显式条目的话，
 * 「旧库没这个键」和「旧库有这个键但值是脏值」在 staging 上是同一个样子，
 * 而这两件事在旧库里的原始事实不同（一个是没配过，一个是配过但无效）。保留这个区别，
 * 对账才能同时比原始值与会话语义，而不是二选一。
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

/**
 * 一张旧表 → 「主键 → 行」的索引，**每张表在一次 staging 里只读一遍**。
 *
 * 为什么必须这样（C 工作包定位到的真实浪费）：原来 `readBinaryFromSource` 是「每搬一条二进制
 * 就 `readAll(store)` 一次」，于是 N 条背景图/向量 = N 次整表读取（旧表越大越亏，且每次都
 * 重新走一遍 `getAll` 的数组拷贝）。现在按表缓存索引：整表读一次，之后逐条 O(1) 取。
 * 同一主键出现多次时保留**第一条**，与原来 `rows.find(...)` 的语义逐字一致。
 */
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

/**
 * 从旧库重读一处二进制字节（按 store + 主键 + 字段路径）。读不到返回 `undefined`
 * （由调用方判 `source-changed`：行没了 / 那一格不是二进制了，都算源在变）。
 */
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

/** 核验口径（`StageOptions.verifySource` 的收窄形态）。 */
type StageVerifySource = 'rehash' | 'cached'

/** 一份核验过的附件：`bytes` 只在字节通道里有（sealed 源的原件不进本进程内存）。 */
type VerifiedAttachment = { readonly attachment: AttachmentRecord; readonly bytes?: Uint8Array }

/** 一份核验过的行内二进制：字节**总是**要落盘的，所以必有。 */
type VerifiedBinary = { readonly binary: SnapshotBinary; readonly bytes: Uint8Array }

/**
 * 两份字节是否逐字相同。
 *
 * 用途只有一个：`verifySource: 'cached'` 复用缓存摘要之前，必须先证明「手上这份字节**就是**当初
 * 算过摘要的那份」。只比长度是不够的 —— 同长度不同内容正是这条校验要抓的形态（源被改成另一份
 * 等长内容）。逐字节比对一个 256 KiB 的缓冲是微秒级，重算 sha256 是毫秒级，差额就是这份缓存的收益。
 */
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

/**
 * 一份字节的摘要：**能证明就复用，证明不了就重算**。
 *
 * 复用条件（只有 `cached` 才有）：缓存里既有摘要、又旁存着字节，且旁存的字节与手上这份逐字相同。
 * 其余一切情况（默认 `rehash`、字节已被淘汰、长度不对）都走重新计算 —— 缓存永远不是判定的来源，
 * 它只回答「这份一模一样的字节我算过」。
 */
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

/**
 * 核验一份附件（只有 `origin === 'original'` 才需要核），并把它要落的字节带出来。
 *
 * 两条判定与改动前**逐字一致**：
 *  · sealed 源（有 `hashOriginal`）：摘要与字节数都要与导出登记相同，否则 `source-changed`；
 *  · 字节通道：原件读不到 → `source-changed`（旧壳可能正在写）；重算 sha256 与登记不同 → `source-changed`。
 *
 * `verifySource: 'cached'` 只做两件不改变判定的事：
 *  · sealed 通道里，若本次导入已经对**同一个 `fileId`** 算过摘要（导出阶段算的），且与导出登记相符，
 *    就不再为同一个文件做第二遍文件级哈希；
 *  · 字节通道里，复用条件由 `digestOfBytes` 把关（字节逐字相同才算复用）。
 */
const verifyAttachment = async (
  deps: StageDeps,
  attachment: AttachmentRecord,
  cache: SourceContentCache,
  verifySource: StageVerifySource,
): Promise<VerifiedAttachment> => {
  if (attachment.origin !== 'original') {
    return { attachment }
  }
  const key = sourceFileDigestKey(attachment.fileId)
  const hashOriginal = deps.source.hashOriginal
  if (hashOriginal !== undefined) {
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
    // 导出到这里之间原件消失了：源在变，不能继续写一份对不上的原件。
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
  // 判定通过之后才登记：被改过的内容不许留在缓存里冒充「已核验的事实」。
  cache.remember(key, digest, bytes)
  return { attachment, bytes }
}

/**
 * 核验一处行内二进制（`appAssets.blob` 这类），返回要落盘的字节。
 *
 * 判定与改动前逐字一致：读不到 / 摘要变了都是 `source-changed`。
 * `indexOf` 让整表只读一次（原来每条二进制读一遍整表）；`cached` 的复用条件同样由 `digestOfBytes` 把关。
 */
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

/** 磁盘余量检查（在写第一个字节之前调用）。 */export const ensureStagingSpace = async (
  deps: Pick<StageDeps, 'disk'>,
  requiredBytes: number,
): Promise<{ readonly freeBytes: number; readonly requiredBytes: number }> => {
  const freeBytes = await deps.disk.freeBytes()
  if (!Number.isFinite(freeBytes) || freeBytes < 0) {
    // 查不出余量就开始写等于赌不会满；这里的失败关闭比「先试着写」诚实。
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

/**
 * staging 旋钮（C 工作包）。三项都可选，一个都不给就是改动前的语义。
 */
export type StageOptions = {
  /** 每个事务最多写多少行（默认 `STAGING_BATCH_ROWS`）。 */
  readonly batchRows?: number
  /** 核验/落盘的重叠度（默认 `DEFAULT_IMPORT_CONCURRENCY`；`1` = 逐条串行，等价性对拍用）。 */
  readonly concurrency?: number
  /**
   * 附件/二进制的核验口径。
   *
   * · `'rehash'`（默认）：**重新从源读、重新算 sha256**。这是改动前的行为，也是
   *   「旧数据在迁移过程中被改过 / 原件消失」这一条断言的代价 —— 不重算就没有这条证据。
   * · `'cached'`：本次导入里导出阶段已经对**同一条源记录**算过摘要时，直接复用那条摘要，
   *   不再重读重算。灰度开关：只有在「源在导出之后不可能再变」时才准用（sealed 传输源：
   *   字节已被搬进我们自己的 staging 目录，旧壳不再写它）。默认**不开**。
   */
  readonly verifySource?: 'rehash' | 'cached'
  /** 本次导入的源侧摘要缓存。默认按 `deps.source` 实例分配（与导出阶段共用一份）。 */
  readonly cache?: SourceContentCache
  /** 可选显示观测回调：每提交一批 staging 事务通知一次（抛错不影响写入）。 */
  readonly onBatchStaged?: (completedBatches: number, estimatedTotalBatches: number) => void
}

type ResolvedStageOptions = {
  readonly batchRows: number
  readonly concurrency: number
  readonly verifySource: 'rehash' | 'cached'
  readonly cache: SourceContentCache
  readonly onBatchStaged?: (completedBatches: number, estimatedTotalBatches: number) => void
}

/**
 * 把快照写进 staging。
 *
 * 幂等：一切写入都是按主键 upsert，同一份快照写两遍行数与内容不变（重放路径依赖这一点）。
 *
 * 缓存生命周期（C 工作包）：本次导入的源侧摘要缓存在这里**收口** —— 无论成功还是失败，
 * 离开这个函数时自动分配的那份缓存一定被释放（`releaseSourceContentCache`）。调用方自带缓存时
 * 生命周期归调用方（这条路径不 clear、不释放它）。
 */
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
    // 导出器已经把这些列出来了；这里再拦一次是刻意的冗余：损坏数据绝不进 staging。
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
  const estimatedTotalBatches =
    snapshot.stores.reduce((sum, s) => sum + Math.ceil(s.records.length / batchRows), 0) +
    Math.ceil(snapshot.attachments.length / batchRows) +
    (binaries.length > 0 ? Math.ceil(binaries.length / batchRows) : 0) +
    Math.ceil(settingRows.length / batchRows) +
    1
  const notifyBatch = (): void => {
    try { options.onBatchStaged?.(batches, Math.max(batches, estimatedTotalBatches)) } catch { /* observer */ }
  }

  for (const store of snapshot.stores) {
    // 落 staging 的表名走映射（见 `legacyStagingTableOf`）：旧 store 的 `attachments` 不能和
    // 桥自己的附件账撞同一张表。未登记的 store（v12 那四张）映射是恒等，历史口径不变。
    const table = legacyStagingTableOf(store.name)
    for (const slice of chunked(store.records, batchRows)) {
      await deps.staging.transaction(async (tx) => {
        await tx.putRows(table, slice)
      })
      batches += 1
      notifyBatch()
    }
    staged[table] = store.records.length
  }

  const attachments = snapshot.attachments
  const sealedOriginals = deps.source.hashOriginal !== undefined

  for (const slice of chunked(attachments, batchRows)) {
    const verified = prefetchOrdered(slice, options.concurrency, (attachment) =>
      verifyAttachment(deps, attachment, options.cache, options.verifySource),
    )
    if (sealedOriginals) {
      /**
       * sealed 通道：原件字节不在旧库里（读端明确拒绝整份读取），staging 只登记 digest 账，
       * 字节由搬运阶段按 `fileId` 走封存清单。于是「核验」与「写行」可以**彻底分开**：
       * 核验是有界并发的（不再让文件哈希串行地占着一个打开的事务），事务里只剩一次 `putRows`。
       * 这在大包上省的是事务持有时间（WAL 不膨胀、被中断时回滚的代价也不变）。
       */
      const checked: AttachmentRecord[] = []
      for await (const item of verified) {
        checked.push(item.attachment)
      }
      await deps.staging.transaction(async (tx) => {
        await tx.putRows(STAGING_TABLES.attachments, checked.map(attachmentRow))
      })
    } else {
      /**
       * 字节通道：核验要读的字节**就是**要落盘的那份，所以必须在事务里写。这里仍然预读：
       * 写第 i 份时窗口里已经在下第 i+1 份的读取/摘要，峰值只多 `concurrency - 1` 份字节。
       * 行的 upsert 收成一次 `putRows`：同一批里逐条 upsert 与一次 upsert 最终表内容相同。
       */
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

  /**
   * `files.blob` 之外的二进制（`appAssets.blob` 的聊天背景图是典型）：**重读源、核 sha256 再落盘**。
   *
   * 与附件的口径逐条对齐（这是「摘要是校验用的、不是替换用的」的落点）：
   *   · 规范化行里只剩 `{__blob, size, type, sha256}` 描述，真实字节必须由这里搬；
   *   · 搬之前重新从旧库读一次并核对导出时的摘要，对不上就是 `source-changed`（旧壳还在写）；
   *   · 字节落在 staging 的原件区，键是 `asset:<store>:<key>:<field>`（与附件 `fileId` 不互相覆盖）。
   * 少搬一份等于「用户的背景图在迁移后不见了」，比迁移失败严重得多，所以读不到就中止。
   *
   * C 工作包的两处提速（都不改判定）：
   *   · 每张旧表在一次 staging 里**只读一遍**（`storeIndex`）。原来「一条二进制一次 `readAll`」，
   *     N 条背景图就是 N 次整表读取；
   *   · 读/摘要按 `concurrency` 与 `putOriginal` 重叠（窗口预读），峰值只多 `concurrency - 1` 份字节。
   */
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

/**
 * 提交：写 `committed_at` 这一行第二见证人。
 *
 * **只能在对账全部通过之后调用**，且必须是流程的最后一步（与 p3-b 的迁移实现同序：
 * 先写目标库见证，再写 journal）。反过来做的话，进程在两者之间被杀就会留下
 * 「journal 说成功、库里没有见证」的甜言蜜语状态。
 */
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
