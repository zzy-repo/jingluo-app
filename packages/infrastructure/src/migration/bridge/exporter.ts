/**
 * W8-12：旧 IDB → 规范化快照的导出器（08 §5.2 第 2 步）。
 *
 * 职责边界：**只读旧库，写出一份可对账的快照**。它不打开 SQLite、不写 staging、不改旧数据。
 * 这样「在受控源上下文里读旧库」这一段可以整体被替换（受控 WebView / 演练替身 / 单测 fake），
 * 而快照的形状与口径保持唯一。
 *
 * 快照必须自证四件事（08 §5.1「计数 / 校验 / schemaVersion / sourceFingerprint」）：
 *   1. 来源版本 → `sourceVersion`（未知版本在这里就拒绝，不往下走）；
 *   2. 记录数 → 每个 store 的 `count`；
 *   3. 每对象 SHA-256 → 每个 store 的整批规范化序列化哈希（staging 与对账两端同源）；
 *   4. 源指纹 → `sourceFingerprint`（版本 + 各 store 计数与哈希 + 附件 + 设置，规范化后取哈希）。
 *
 * 两条「不许猜」的判定：
 *   · 旧库里有我们不认识的 object store → 拒绝（搬不走的 store 就是静默数据丢失）；
 *   · `files` 行在但原件字节读不出来 → 记为损坏并**拒绝迁移**；而「消息引用了一个根本没有
 *     原件的附件」是旧产品既有降级状态（contracts/chat.ts 里写明「只展示文件名、不进请求」），
 *     如实登记为 `origin: 'absent'`，不算迁移制造的丢失。
 */
import { canonicalJson, withBinaryDescriptors } from '../canonical.js'
import {
  DEFAULT_IMPORT_CONCURRENCY,
  mapOrdered,
  resolveConcurrency,
} from './boundedPipeline.js'
import {
  binaryRefOf,
  originalBytes,
  rememberCanonicalByteLength,
  rememberPreparedCanonicalText,
  utf8Bytes,
} from './bytes.js'
import {
  releaseSourceContentCache,
  sourceBinaryDigestKey,
  sourceContentCacheFor,
  sourceFileDigestKey,
  type SourceContentCache,
  type SourceDigest,
} from './contentCache.js'
import { BridgeRefusedError } from './errors.js'
import type { ExportDeps } from './ports.js'
import { settingsEntriesWithPrefix, settingsSemantics } from './settings.js'
import {
  BRIDGE_SUPPORTED_SOURCE_VERSIONS,
  BRIDGE_TARGET_SCHEMA_VERSION,
  LEGACY_ALL_MIGRATED_STORES,
  LEGACY_MIGRATED_OPTIONAL_STORES,
  LEGACY_MIGRATED_STORES,
  LEGACY_REQUIRED_STORES,
  LEGACY_SETTINGS_PREFIX,
  LEGACY_SKIPPED_STORES,
  legacyPrimaryKeyOf,
  type AttachmentRecord,
  type CorruptAttachment,
  type HealedMigrationAnomaly,
  type LegacyRow,
  type SnapshotBinary,
  type SnapshotStore,
  type SourceSnapshot,
} from './types.js'

/** 主键字段名。逐 store 查表（`appAssets` / `attachmentTexts` 的键是 `key`，其余是 `id`）。 */
const primaryKeyOf = (store: string): string => legacyPrimaryKeyOf(store)

const isRecord = (value: unknown): value is LegacyRow =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** 未知值 → 干净的行数组（非对象元素直接丢掉：它们连主键都没有，后面的校验会拦）。 */
const asRows = (value: unknown): LegacyRow[] => (Array.isArray(value) ? value.filter(isRecord) : [])

/** 规范化序列化失败一律当损坏：宁可拒绝，也不写一份「看起来一致」的错误字节。 */
const canonicalOf = (value: unknown, where: string): string => {
  try {
    return canonicalJson(value)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new BridgeRefusedError(
      'record-corrupt',
      `${where} 含无法规范化序列化的值（${detail}）：拒绝迁移，避免把错误字节写成「已迁移」`,
    )
  }
}

const idOf = (store: string, row: LegacyRow): string => {
  const raw = row[primaryKeyOf(store)]
  return typeof raw === 'string' ? raw : ''
}

/** 主键必须是唯一的非空字符串；否则条数对得上也没有意义（对账会被同一 id 掩盖）。 */
const collectIds = (store: string, rows: readonly LegacyRow[]): string[] => {
  const ids: string[] = []
  const seen = new Set<string>()
  for (const row of rows) {
    const id = idOf(store, row)
    if (id.length === 0) {
      throw new BridgeRefusedError('record-corrupt', `${store} 有一条记录缺主键 ${primaryKeyOf(store)}`)
    }
    if (seen.has(id)) {
      throw new BridgeRefusedError('record-corrupt', `${store} 主键 ${id} 重复：无法判断哪一条才是真的`)
    }
    seen.add(id)
    ids.push(id)
  }
  return ids
}

/** 附件原件的 digest（只在此层算一次，staging 写入后由对账重新算并比对）。 */
type OriginalDigest = SourceDigest

/** 一行的规范化结果：要么带摘要（原件读到了），要么带损坏事实（原件读不出来）。 */
type NormalizedFileRow = {
  readonly rest: LegacyRow
  readonly digest?: OriginalDigest
  readonly corrupt?: CorruptAttachment
}

/**
 * 单条 `files` 行的规范化（可并发，产出顺序由调用方按行下标拼回）。
 *
 * 两条通道与原来逐字一致：`hashOriginal` 有就走摘要端口（sealed 源不会物化字节），
 * 否则从行里的 `blob` 解出字节再摘要。区别只在于**算过就记账**：
 *  · sealed 通道把摘要按 `files:<fileId>` 记进本次导入的缓存 —— staging 那次核验直接命中，
 *    不再对同一个文件做第二遍哈希；
 *  · blob 通道的字节顺手旁存（小件，有上界），供灰度模式下的复用与排障，不旁存也不影响结果。
 */
const normalizeFileRow = async (
  row: LegacyRow,
  fileId: string,
  deps: ExportDeps,
  cache: SourceContentCache,
): Promise<NormalizedFileRow> => {
  const rest: LegacyRow = {}
  for (const [key, value] of Object.entries(row)) {
    if (key === 'blob') {
      continue
    }
    rest[key] = value
  }
  const key = sourceFileDigestKey(fileId)
  const hashOriginal = deps.source.hashOriginal
  if (hashOriginal !== undefined) {
    const digest = await cache.digest(key, () => hashOriginal(fileId))
    if (digest === undefined) {
      return { rest, corrupt: { fileId, reason: 'blob-missing' } }
    }
    return { rest, digest }
  }
  const bytes = await originalBytes(row.blob)
  if (bytes === undefined) {
    // 行在、字节不在：这不是降级，是损坏。缺原件的事实必须上报，不能让迁移「成功」。
    return {
      rest,
      corrupt: {
        fileId,
        reason: row.blob === undefined ? 'blob-missing' : `blob-unreadable:${typeof row.blob}`,
      },
    }
  }
  // 这一条**不查缓存**：字节就在手上，直接算才是唯一不会拿到「上一次内容」的算法。
  // 算完再登记，让同一次导入里后来的读者（staging 或排障）能看见这份事实。
  const digest: OriginalDigest = { sha256: await deps.checksum.sha256(bytes), byteLength: bytes.byteLength }
  cache.remember(key, digest, bytes)
  return { rest, digest }
}

/**
 * `files` 的规范化：把原件字节从行里摘出来单独记账。
 *
 * 为什么必须摘出来：SQLite 侧原件走附件 staging 目录（按 sha256 校验），行里只留元数据；
 * 而 Blob 也无法进规范化 JSON（会产生不可复现的序列化）。摘除是唯一必要的字段变换。
 *
 * 并发口径（C 工作包）：行与行之间互不依赖，按 `concurrency` 个在飞重叠「解码/哈希端口等待」与
 * 「sha256 计算」，但**产出顺序按行下标拼回** —— `originals` 的键序与 `corrupt` 的首元素
 * （错误消息里点名的那一条）必须和串行时逐字一致。
 */
const normalizeFiles = async (
  rows: readonly LegacyRow[],
  deps: ExportDeps,
  originals: Map<string, OriginalDigest>,
  corrupt: CorruptAttachment[],
  options: { readonly concurrency: number; readonly cache: SourceContentCache },
): Promise<LegacyRow[]> => {
  const ids = collectIds('files', rows)
  const results = await mapOrdered(rows, options.concurrency, (row, index) =>
    normalizeFileRow(row, ids[index] ?? '', deps, options.cache),
  )
  const normalized: LegacyRow[] = []
  for (const [index, result] of results.entries()) {
    if (result.corrupt !== undefined) {
      corrupt.push(result.corrupt)
    } else if (result.digest !== undefined) {
      originals.set(ids[index] ?? '', result.digest)
    }
    normalized.push(result.rest)
  }
  return normalized
}

/**
 * `files` **之外**的 store 的规范化：把行里的二进制（`Blob` / `ArrayBuffer` / TypedArray）换成
 * 确定性摘要描述，并把真实字节登记进 `binaries` 清单。
 *
 * 为什么 `files` 不走这里：`files.blob` 是**附件原件**，它有专门的两条通道
 * （`attachment_meta` 的 digest 账 + 原件目录），且「行在、字节不在」属于损坏（`corruptAttachments`）。
 * 这里处理的是别的 store 里的二进制 —— 典型是 `appAssets` 的聊天背景图：
 *   · 摘要进规范化序列化（`{__blob, size, type, sha256}`）⇒ 参与 store 哈希与源指纹，保确定性；
 *   · 字节进 `binaries` ⇒ staging 按 sha256 校验后落盘，**背景图不会因为「规范化不认识 Blob」而丢**。
 *
 * 之前这里直接 `canonicalJson(row)`，遇到 `Blob` 抛错 ⇒ 只要用户设过自定义背景图，迁移必然
 * `record-corrupt`（W13-01 B 的现场证据）。现在的口径是：二进制有确定的表示，且字节照搬。
 */
const normalizeBinaryRow = async (
  store: string,
  row: LegacyRow,
  deps: ExportDeps,
  cache: SourceContentCache,
): Promise<{ readonly normalized: LegacyRow; readonly binaries: readonly SnapshotBinary[] }> => {
  const keyField = primaryKeyOf(store)
  const rawKey = row[keyField]
  const keyText = typeof rawKey === 'string' ? rawKey : ''
  const found: SnapshotBinary[] = []
  let value: unknown
  try {
    value = await withBinaryDescriptors(row, deps.checksum.sha256, {
      onBinary: (visit) => {
        const field = visit.path.join('.')
        found.push({
          ref: binaryRefOf(store, keyText, field),
          store,
          key: keyText,
          field,
          sha256: visit.sha256,
          bytes: visit.bytes.byteLength,
          type: visit.type,
        })
        // 摘要与字节顺手入账：staging 核验这条字节时（同一次导入）不需要再算一遍摘要。
        // 字节旁存有上界（见 contentCache.ts），超界只留摘要 —— 「省一次读」是可选收益，
        // 「摘要已经算过」才是这条缓存的主要用途。
        cache.remember(
          sourceBinaryDigestKey(store, keyText, field, visit.bytes.byteLength),
          { sha256: visit.sha256, byteLength: visit.bytes.byteLength },
          visit.bytes,
        )
      },
    })
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new BridgeRefusedError(
      'record-corrupt',
      `${store} 主键 ${keyText} 的行含无法规范化序列化的值（${detail}）：拒绝迁移`,
    )
  }
  return { normalized: isRecord(value) ? value : row, binaries: found }
}

const normalizeBinaryRows = async (
  store: string,
  rows: readonly LegacyRow[],
  deps: ExportDeps,
  binaries: SnapshotBinary[],
  options: { readonly concurrency: number; readonly cache: SourceContentCache },
): Promise<LegacyRow[]> => {
  const results = await mapOrdered(rows, options.concurrency, (row) => normalizeBinaryRow(store, row, deps, options.cache))
  const normalized: LegacyRow[] = []
  for (const result of results) {
    // 逐条拼接而不是 `push(...)`：一张表可能有上万行带二进制的记录，展开参数会撑爆调用栈。
    for (const binary of result.binaries) {
      binaries.push(binary)
    }
    normalized.push(result.normalized)
  }
  return normalized
}

/** 会话里引用到的附件 id → 引用它的消息 id 列表（去重保序；只为定位方便，不参与判定）。 */const collectAttachmentRefs = (sessions: readonly LegacyRow[]): Map<string, string[]> => {
  const refs = new Map<string, string[]>()
  const push = (fileId: string, messageId: string): void => {
    const list = refs.get(fileId) ?? []
    if (!list.includes(messageId)) {
      list.push(messageId)
    }
    refs.set(fileId, list)
  }
  for (const session of sessions) {
    for (const message of asRows(session.messages)) {
      if (message.role !== 'user') {
        continue
      }
      const messageId = typeof message.id === 'string' ? message.id : ''
      for (const file of asRows(message.files)) {
        const fileId = typeof file.id === 'string' ? file.id : ''
        if (fileId.length > 0) {
          push(fileId, messageId)
        }
      }
    }
  }
  return refs
}

/**
 * 导出旋钮（C 工作包）。全部可选 —— 一个都不给的调用方拿到的是改动前的语义。
 */

const normalizeHistoricalBranchValue = (
  rawBranch: unknown,
  sessionId: string,
  storeName: string,
  anomalies: HealedMigrationAnomaly[],
): { readonly changed: boolean; readonly value: unknown } => {
  if (rawBranch === undefined || rawBranch === null) {
    return { changed: false, value: rawBranch }
  }
  if (typeof rawBranch === 'string') {
    const trimmed = rawBranch.trim()
    if (trimmed.length === 0) {
      anomalies.push({ kind: 'branch-normalized', id: sessionId, detail: `${storeName}.branchOf 空字符串已归一为 null` })
      return { changed: true, value: null }
    }
    anomalies.push({
      kind: 'branch-normalized',
      id: sessionId,
      detail: `${storeName}.branchOf 旧版字符串 "${trimmed}" 已升级为对象形态`,
    })
    return { changed: true, value: { sessionId: trimmed, messageId: null } }
  }
  if (!isRecord(rawBranch)) {
    anomalies.push({
      kind: 'branch-normalized',
      id: sessionId,
      detail: `${storeName}.branchOf 非对象脏值（${typeof rawBranch}）已归一为 null`,
    })
    return { changed: true, value: null }
  }
  const rawSid = rawBranch.sessionId
  if (typeof rawSid !== 'string' || rawSid.trim().length === 0) {
    anomalies.push({
      kind: 'branch-normalized',
      id: sessionId,
      detail: `${storeName}.branchOf.sessionId 为空或非字符串，已归一为 null`,
    })
    return { changed: true, value: null }
  }
  const sid = rawSid.trim()
  const rawMid = rawBranch.messageId
  if (rawMid === undefined || rawMid === null) {
    if (sid === rawSid && Object.keys(rawBranch).every((k) => k === 'sessionId' || k === 'messageId')) {
      if (rawMid === undefined) {
        anomalies.push({
          kind: 'branch-normalized',
          id: sessionId,
          detail: `${storeName}.branchOf.messageId 缺省已显式补齐为 null`,
        })
        return { changed: true, value: { sessionId: sid, messageId: null } }
      }
      return { changed: false, value: rawBranch }
    }
    return { changed: sid !== rawSid, value: sid !== rawSid ? { ...rawBranch, sessionId: sid, messageId: null } : rawBranch }
  }
  if (typeof rawMid === 'string') {
    const mid = rawMid.trim()
    if (mid.length === 0) {
      anomalies.push({
        kind: 'branch-normalized',
        id: sessionId,
        detail: `${storeName}.branchOf.messageId 空串已归一为 null`,
      })
      return { changed: true, value: { ...rawBranch, sessionId: sid, messageId: null } }
    }
    if (sid !== rawSid || mid !== rawMid) {
      anomalies.push({
        kind: 'branch-normalized',
        id: sessionId,
        detail: `${storeName}.branchOf 首尾空白已修剪`,
      })
      return { changed: true, value: { ...rawBranch, sessionId: sid, messageId: mid } }
    }
    return { changed: false, value: rawBranch }
  }
  const coercedMid = typeof rawMid === 'number' && Number.isFinite(rawMid) ? String(rawMid) : null
  anomalies.push({
    kind: 'branch-normalized',
    id: sessionId,
    detail: `${storeName}.branchOf.messageId 非字符串（${typeof rawMid}）已归一为 ${String(coercedMid)}`,
  })
  return { changed: true, value: { ...rawBranch, sessionId: sid, messageId: coercedMid } }
}

const healHistoricalSessionRow = (
  session: LegacyRow,
  anomalies: HealedMigrationAnomaly[],
): LegacyRow => {
  const sessionId = typeof session.id === 'string' ? session.id : ''
  if (sessionId.length === 0) {
    return session
  }
  let patched: LegacyRow = session
  const branchNorm = normalizeHistoricalBranchValue(session.branchOf, sessionId, 'sessions', anomalies)
  if (branchNorm.changed) {
    patched = { ...patched, branchOf: branchNorm.value }
  }

  const rawMessages = patched.messages
  if (!Array.isArray(rawMessages)) {
    return patched
  }
  const messageRows: LegacyRow[] = []
  const byId = new Map<string, LegacyRow>()
  for (const item of rawMessages) {
    if (!isRecord(item) || typeof item.id !== 'string' || item.id.length === 0 || byId.has(item.id)) {
      // 主键缺失或重复属于结构硬错误，留给既有校验显式报错，不在此掩盖。
      return patched
    }
    messageRows.push(item)
    byId.set(item.id, item)
  }

  const effectiveParent = new Map<string, string | null>()
  const parentOverrides = new Map<string, string | null>()
  for (let index = 0; index < messageRows.length; index += 1) {
    const msg = messageRows[index]!
    const mid = msg.id as string
    const rawParent = msg.parentId
    if (rawParent === undefined || rawParent === null) {
      effectiveParent.set(mid, null)
      continue
    }
    if (typeof rawParent !== 'string' || rawParent.length === 0 || !byId.has(rawParent) || rawParent === mid) {
      const prevId = index > 0 ? (messageRows[index - 1]?.id as string | undefined) : undefined
      const canAttachToPrev = typeof prevId === 'string' && prevId.length > 0 && prevId !== mid
      const fallbackParent = canAttachToPrev ? prevId : null
      effectiveParent.set(mid, fallbackParent)
      parentOverrides.set(mid, fallbackParent)
      anomalies.push({
        kind: 'dangling-parent',
        id: `${sessionId}#${mid}`,
        detail:
          fallbackParent === null
            ? `消息 ${mid} 的 parentId=${String(rawParent)} 悬空或自指，已提升为根节点保留正文`
            : `消息 ${mid} 的 parentId=${String(rawParent)} 悬空或自指，已重挂至前驱消息 ${fallbackParent} 保留对话连续性`,
      })
      continue
    }
    effectiveParent.set(mid, rawParent)
  }

  // 检测并断开历史环路（如 A.parentId=B 且 B.parentId=A）。
  for (const msg of messageRows) {
    const startId = msg.id as string
    const chain = new Set<string>([startId])
    let curr = effectiveParent.get(startId) ?? null
    while (curr !== null) {
      if (chain.has(curr)) {
        effectiveParent.set(curr, null)
        parentOverrides.set(curr, null)
        anomalies.push({
          kind: 'parent-cycle',
          id: `${sessionId}#${curr}`,
          detail: `消息 ${curr} 存在历史父链环路，已在回边处断开为根节点`,
        })
        break
      }
      chain.add(curr)
      curr = effectiveParent.get(curr) ?? null
    }
  }

  const childrenByParent = new Map<string, string[]>()
  for (const msg of messageRows) {
    const mid = msg.id as string
    const pid = effectiveParent.get(mid) ?? null
    if (pid !== null) {
      const list = childrenByParent.get(pid)
      if (list === undefined) {
        childrenByParent.set(pid, [mid])
      } else {
        list.push(mid)
      }
    }
  }

  const childOverrides = new Map<string, string | null>()
  for (const msg of messageRows) {
    const mid = msg.id as string
    const rawSelected = msg.selectedChildId
    if (rawSelected === undefined || rawSelected === null) {
      const actualChildren = childrenByParent.get(mid)
      if (actualChildren !== undefined && actualChildren.length > 0) {
        const fallbackChild = actualChildren[actualChildren.length - 1] ?? null
        if (fallbackChild !== null) {
          childOverrides.set(mid, fallbackChild)
          anomalies.push({
            kind: 'dangling-selected-child',
            id: `${sessionId}#${mid}`,
            detail: `消息 ${mid} 的 selectedChildId 缺失但存在子节点，已自愈为 ${fallbackChild}`,
          })
        }
      }
      continue
    }
    if (
      typeof rawSelected !== 'string' ||
      rawSelected.length === 0 ||
      !byId.has(rawSelected) ||
      effectiveParent.get(rawSelected) !== mid
    ) {
      const actualChildren = childrenByParent.get(mid)
      const fallbackChild = actualChildren !== undefined && actualChildren.length > 0
        ? (actualChildren[actualChildren.length - 1] ?? null)
        : null
      childOverrides.set(mid, fallbackChild)
      anomalies.push({
        kind: 'dangling-selected-child',
        id: `${sessionId}#${mid}`,
        detail: `消息 ${mid} 的 selectedChildId=${String(rawSelected)} 无效，已自愈为 ${String(fallbackChild)}`,
      })
    }
  }

  if (parentOverrides.size > 0 || childOverrides.size > 0) {
    patched = {
      ...patched,
      messages: messageRows.map((msg) => {
        const mid = msg.id as string
        const hasParentFix = parentOverrides.has(mid)
        const hasChildFix = childOverrides.has(mid)
        if (!hasParentFix && !hasChildFix) {
          return msg
        }
        return {
          ...msg,
          ...(hasParentFix ? { parentId: parentOverrides.get(mid) ?? null } : {}),
          ...(hasChildFix ? { selectedChildId: childOverrides.get(mid) ?? null } : {}),
        }
      }),
    }
  }

  const rawRoot = patched.rootMessageId
  if (rawRoot !== undefined && rawRoot !== null) {
    if (typeof rawRoot !== 'string' || rawRoot.length === 0 || !byId.has(rawRoot)) {
      const firstRoot = messageRows.find((msg) => (effectiveParent.get(msg.id as string) ?? null) === null)
      const repairedRoot = typeof firstRoot?.id === 'string' ? firstRoot.id : null
      patched = { ...patched, rootMessageId: repairedRoot }
      anomalies.push({
        kind: 'dangling-root',
        id: sessionId,
        detail: `会话 ${sessionId} 的 rootMessageId=${String(rawRoot)} 指向不存在的消息，已自愈为 ${String(repairedRoot)}`,
      })
    }
  } else if (rawRoot === null && messageRows.length > 0) {
    const firstRoot = messageRows.find((msg) => (effectiveParent.get(msg.id as string) ?? null) === null)
    const repairedRoot = typeof firstRoot?.id === 'string' ? firstRoot.id : null
    if (repairedRoot !== null) {
      patched = { ...patched, rootMessageId: repairedRoot }
      anomalies.push({
        kind: 'dangling-root',
        id: sessionId,
        detail: `会话 ${sessionId} 的 rootMessageId 为 null 但包含 ${messageRows.length} 条消息，已自愈为 ${repairedRoot}`,
      })
    }
  }

  return patched
}

export type ExportOptions = {
  /** 重叠度。默认 `DEFAULT_IMPORT_CONCURRENCY`；`1` = 纯串行（等价性对拍用）。 */
  readonly concurrency?: number
  /**
   * 本次导入的源侧摘要缓存（默认按 `deps.source` 实例自动分配，导出与 staging 共用一份）。
   *
   * 调用方自己给这一份时，**释放**的责任归调用方（导出失败不会释放它）；但**清空**不归调用方 ——
   * 进入导出一律清空，见 `exportLegacySnapshot` 里的说明。
   */
  readonly cache?: SourceContentCache
  /** 是否将损坏的附件原件隔离降级为 absent（保留全部聊天正文、完好附件与文件名元数据）。 */
  readonly quarantineCorruptAttachments?: boolean
  /** 是否对历史悬空消息节点、旧版异构 branchOf 及孤儿窗口记忆执行确定性自愈。 */
  readonly sanitizeHistoricalRecords?: boolean
  /**
   * 受控内部管道开关（默认 false）：将每条规范化记录的 canonicalJson 文本暂存供紧随其后的
   * `stageSnapshot` 一次性取走，省去 staging 落表阶段的重复递归键排序序列化。
   */
  readonly retainCanonicalTexts?: boolean
  /** 可选显示观测回调：每完成一张旧库 store 的导出与摘要后通知（抛错不影响导出）。 */
  readonly onStoreExported?: (completedStores: number, totalStores: number) => void
}

/**
 * 一批记录（已规范化）的规范化文本，等价于 `canonicalJson(records)`。
 *
 * 为什么拆到逐条：`canonicalJson` 对数组的输出就是 `'[' + 逐项 join(',') + ']'`，逐条文本与本条
 * 在整批文本里的那一段逐字相同。于是同一次导入里「算 store 哈希」与「估 staging 空间」可以共用
 * 一次序列化结果（后者通过 `bytes.ts` 的 `canonicalByteLengthOf` 取字节数）。
 * 顺序与 `canonicalJson` 完全一致（数组下标顺序、无重排），失败仍是同一条 `record-corrupt`。
 *
 * 旁存的是**字节数**而不是文本：文本只在这一行里活（拼进 `hashText` 后就可以丢），
 * 若把整批文本按记录留在 WeakMap 里，峰值会多出「一整份快照的全部 JSON」，与提速的本意相反。
 */
const canonicalRecordsText = (
  records: readonly LegacyRow[],
  where: string,
  retainCanonicalTexts = false,
): string => {
  if (records.length === 0) {
    return '[]'
  }
  const texts: string[] = []
  for (const record of records) {
    const text = canonicalOf(record, where)
    // 逐条算 UTF-8 字节数并登记，供 `estimateStagingBytes` 直接用（同一条记录只序列化一次）。
    rememberCanonicalByteLength(record, utf8Bytes(text).byteLength)
    if (retainCanonicalTexts) {
      rememberPreparedCanonicalText(record, text)
    }
    texts.push(text)
  }
  return `[${texts.join(',')}]`
}

/**
 * 导出旧库快照。
 *
 * 抛错即**拒绝迁移**（`BridgeRefusedError`），此时一个字节都没写 —— 调用方应原样保留旧数据。
 *
 * C 工作包（导入提速）只加了两个**可选**旋钮，默认行为与改动前等价：
 *  · `concurrency`：读取/解析/摘要的重叠度。默认 2（见 `boundedPipeline.ts`）；传 1 就是原来那条
 *    纯串行路径，用来做等价性对拍。
 *  · `cache`：本次导入的源侧摘要缓存。默认挂在 `deps.source` 实例上 —— 导出与 staging 共用同一份，
 *    于是 sealed 源的原件在一次导入里只哈希一次；**进入导出即清空**，所以不可能跨导入复用。
 */
export const exportLegacySnapshot = async (deps: ExportDeps, options: ExportOptions = {}): Promise<SourceSnapshot> => {
  const concurrency = resolveConcurrency(options.concurrency, DEFAULT_IMPORT_CONCURRENCY)
  const ownsCache = options.cache === undefined
  const cache = options.cache ?? sourceContentCacheFor(deps.source)
  // **无论缓存是不是调用方给的，进入导出即清空。**
  // 为什么不留给调用方决定：缓存里的每一条都是「某一次导入对某条源记录算出的摘要」，它的有效
  // 前提是「源在那一刻之后没变」。跨两次导出复用同一个缓存对象（真机上就是「失败后重试」，
  // 而重试的常见起因正是旧壳还在写）会把上一批的摘要当成本批的事实 —— 于是 `source-changed`
  // 这条断言被缓存悄悄瓦解。清空是这条不变式唯一的执行点，且对「导出 → staging 共用一份」的
  // 正常用法没有任何影响（staging 在导出之后）。
  cache.clear('export-start')
  const quarantineCorruptAttachments = options.quarantineCorruptAttachments ?? deps.quarantineCorruptAttachments ?? false
  const sanitizeHistoricalRecords = options.sanitizeHistoricalRecords ?? deps.sanitizeHistoricalRecords ?? false
  const retainCanonicalTexts = options.retainCanonicalTexts === true
  try {
    return await exportSnapshot(deps, {
      concurrency,
      cache,
      quarantineCorruptAttachments,
      sanitizeHistoricalRecords,
      retainCanonicalTexts,
      ...(options.onStoreExported === undefined ? {} : { onStoreExported: options.onStoreExported }),
    })
  } catch (error) {
    // 导出失败 = 这次导入结束：缓存立刻走掉（「源变了」这类失败之后，旧摘要一个字都不能留）。
    if (ownsCache) {
      releaseSourceContentCache(deps.source, 'export-failed')
    }
    throw error
  }
}

const exportSnapshot = async (
  deps: ExportDeps,
  options: {
    readonly concurrency: number
    readonly cache: SourceContentCache
    readonly quarantineCorruptAttachments: boolean
    readonly sanitizeHistoricalRecords: boolean
    readonly retainCanonicalTexts: boolean
    readonly onStoreExported?: (completedStores: number, totalStores: number) => void
  },
): Promise<SourceSnapshot> => {
  const { concurrency, cache, quarantineCorruptAttachments, sanitizeHistoricalRecords, retainCanonicalTexts, onStoreExported } = options
  const sourceVersion = await deps.source.version()
  if (!BRIDGE_SUPPORTED_SOURCE_VERSIONS.includes(sourceVersion)) {
    throw new BridgeRefusedError(
      'unsupported-version',
      `旧库 schema v${sourceVersion} 不在支持列表 [${BRIDGE_SUPPORTED_SOURCE_VERSIONS.join(', ')}]：` +
        '未知 schema 一律拒绝（08 §5.2 禁止假定能读），不猜也不硬迁',
    )
  }

  const storeNames = [...(await deps.source.storeNames())]
  const known = new Set([...LEGACY_ALL_MIGRATED_STORES, ...LEGACY_SKIPPED_STORES])
  const unknownStores = storeNames.filter((name) => !known.has(name))
  if (unknownStores.length > 0) {
    // 两种「没有」必须分开说（W13-01 A）：
    //   · 不认识 → 继续拒绝迁移（搬不走的 store 就是静默丢失）；
    //   · 认识但本机没有 → 不是错误（v12 库里根本没有 v13–v15 的三张表），下面按 0 条/不登记处理。
    const knownButMissing = [...known].filter((name) => !storeNames.includes(name)).sort()
    throw new BridgeRefusedError(
      'unknown-object-store',
      `旧库有未登记的 object store：${unknownStores.join(', ')}（搬不走 = 静默丢失，拒绝迁移）。` +
        `认识的 store 共 ${known.size} 个；本机没有的已知 store：` +
        `${knownButMissing.length === 0 ? '（无）' : knownButMissing.join(', ')}` +
        '。「本机没有」与「不认识」不是一回事：前者按 0 条或不进快照处理，只有后者才拒绝',
    )
  }
  const missingRequired = LEGACY_REQUIRED_STORES.filter((name) => !storeNames.includes(name))
  if (missingRequired.length > 0) {
    throw new BridgeRefusedError(
      'missing-required-store',
      `旧库缺少必需的 store：${missingRequired.join(', ')}（不像 chat-demo 库，拒绝猜测）`,
    )
  }

  const originals = new Map<string, OriginalDigest>()
  const detectedCorrupt: CorruptAttachment[] = []
  const healedAnomalies: HealedMigrationAnomaly[] = []
  const binaries: SnapshotBinary[] = []
  const stores: SnapshotStore[] = []
  let sessionRows: readonly LegacyRow[] = []
  const normalizedSessionsById = new Map<string, LegacyRow>()

  const sanitizeRawStoreRows = (name: string, raw: readonly LegacyRow[]): readonly LegacyRow[] => {
    if (!sanitizeHistoricalRecords) {
      return raw
    }
    if (name === 'sessions') {
      const healed = raw.map((row) => healHistoricalSessionRow(row, healedAnomalies))
      for (const row of healed) {
        if (typeof row.id === 'string' && row.id.length > 0) {
          normalizedSessionsById.set(row.id, row)
        }
      }
      return healed
    }
    if (name === 'sessionSummaries') {
      return raw.map((summary) => {
        const sid = typeof summary.id === 'string' ? summary.id : ''
        if (sid.length === 0) return summary
        let nextSummary = summary
        const norm = normalizeHistoricalBranchValue(summary.branchOf, sid, 'sessionSummaries', healedAnomalies)
        if (norm.changed) {
          nextSummary = { ...nextSummary, branchOf: norm.value }
        }
        const authSession = normalizedSessionsById.get(sid)
        if (authSession !== undefined) {
          const authBranch = authSession.branchOf ?? null
          const sumBranch = nextSummary.branchOf ?? null
          if (canonicalOf(authBranch, 'branchOf') !== canonicalOf(sumBranch, 'branchOf')) {
            healedAnomalies.push({
              kind: 'branch-summary-aligned',
              id: sid,
              detail: `sessionSummaries.branchOf 与 sessions.branchOf 不一致，已以 sessions 权威记录为准对齐`,
            })
            if (authSession.branchOf === undefined) {
              const { branchOf: _dropped, ...withoutBranch } = nextSummary
              nextSummary = withoutBranch
            } else {
              nextSummary = { ...nextSummary, branchOf: authSession.branchOf }
            }
          }
        }
        return nextSummary
      })
    }
    if (name === 'sessionMemory' && normalizedSessionsById.size >= 0 && stores.some((s) => s.name === 'sessions')) {
      return raw.filter((row) => {
        const rawId = typeof row.id === 'string' ? row.id : ''
        const colon = rawId.indexOf(':')
        const sid = typeof row.sessionId === 'string' && row.sessionId.length > 0
          ? row.sessionId
          : (colon > 0 ? rawId.slice(0, colon) : '')
        if (sid.length > 0 && !normalizedSessionsById.has(sid)) {
          healedAnomalies.push({
            kind: 'orphan-session-memory',
            id: rawId || sid,
            detail: `窗口记忆 ${rawId || sid} 指向已删除的历史会话 ${sid}，已自动清理孤儿记忆`,
          })
          return false
        }
        return true
      })
    }
    return raw
  }

  /** 读一张表 → 规范化 → 记账。`files` 之外的表还要把二进制摘成「描述 + 字节清单」。 */
  const pushStore = async (name: string, rawInput: readonly LegacyRow[]): Promise<void> => {
    const raw = sanitizeRawStoreRows(name, rawInput)
    const records = name === 'files'
      ? await normalizeFiles(raw, deps, originals, detectedCorrupt, { concurrency, cache })
      : await normalizeBinaryRows(name, raw, deps, binaries, { concurrency, cache })
    if (name === 'sessions') {
      sessionRows = raw
    }
    const ids = collectIds(name, raw)
    const sha256 = await deps.checksum.sha256(utf8Bytes(canonicalRecordsText(records, name, retainCanonicalTexts)))
    stores.push({ name, count: records.length, ids, sha256, records })
  }

  /**
   * 要读的表清单 —— **顺序即快照里 `stores` 的顺序**。
   *
   * 缺表的必选 store（低版本旧库还没有这张表）登记为 0 条、不读；缺表的可选 store 不进快照。
   * 这两条口径原样保留，只是把「读」提前排进窗口（见下面的 `startReads`）。
   */
  const plan = [
    ...LEGACY_MIGRATED_STORES.map((name) => ({ name, present: storeNames.includes(name), optional: false })),
    ...LEGACY_MIGRATED_OPTIONAL_STORES.map((name) => ({ name, present: storeNames.includes(name), optional: true })),
  ].filter((entry) => entry.present || !entry.optional)

  /**
   * 读取与解析/摘要重叠：规范化第 i 张表的同时，第 i+1 … i+concurrency-1 张表的 `readAll` 已在飞。
   *
   * 顺序**不因并发而变**：结果仍按 `plan` 的下标顺序 `pushStore`，`sessionRows` / `originals` /
   * `binaries` 的记账顺序与串行时逐字一致（它们都参与后续哈希与错误消息）。
   * `concurrency: 1` 时窗口里只有当前这张表 —— 与改动前的「读一张、处理一张」完全等价。
   */
  const readsInFlight = new Map<number, Promise<readonly LegacyRow[]>>()
  let nextToRead = 0
  const startReads = (): void => {
    while (readsInFlight.size < concurrency && nextToRead < plan.length) {
      const entry = plan[nextToRead] as (typeof plan)[number]
      if (entry.present) {
        const pending = deps.source.readAll(entry.name)
        // 空拒绝处理器：窗口里排在后面的读取若失败，它的拒绝不能变成 unhandledRejection。
        // 真失败仍会在轮到它本位的 `await` 处抛出（顺序语义不变）。
        pending.then(undefined, () => undefined)
        readsInFlight.set(nextToRead, pending)
      }
      nextToRead += 1
    }
  }
  startReads()
  for (const [index, entry] of plan.entries()) {
    if (!entry.present) {
      // 低版本旧库可能还没有这个 store：登记为 0 条，而不是假装读过。
      stores.push({
        name: entry.name,
        count: 0,
        ids: [],
        sha256: await deps.checksum.sha256(utf8Bytes(canonicalRecordsText([], entry.name))),
        records: [],
      })
      try { onStoreExported?.(index + 1, plan.length) } catch { /* observer */ }
      continue
    }
    const pendingRead = readsInFlight.get(index)
    readsInFlight.delete(index)
    if (pendingRead === undefined) {
      // 走不到：`startReads` 的窗口恰好盖住当前下标。真走到这里说明窗口算错了，宁可当场炸。
      throw new Error(`exportLegacySnapshot: ${entry.name} 的读取没有排进窗口（内部错误）`)
    }
    const raw = await pendingRead
    await pushStore(entry.name, raw)
    try { onStoreExported?.(index + 1, plan.length) } catch { /* observer */ }
    // **处理完这张表之后**才补位：`concurrency: 1` 于是成了字面上的「读一张、处理一张」
    // （处理期间没有第二张表在飞），与改动前的时序逐字一致 —— 这是回归兜底路径的硬要求。
    startReads()
  }

  const quarantinedAttachments: readonly CorruptAttachment[] = quarantineCorruptAttachments ? detectedCorrupt : []
  const corruptAttachments: readonly CorruptAttachment[] = quarantineCorruptAttachments ? [] : detectedCorrupt

  const refs = collectAttachmentRefs(sessionRows)
  const quarantinedIds = quarantinedAttachments.map((item) => item.fileId)
  const fileIds = [...new Set([...originals.keys(), ...refs.keys(), ...quarantinedIds])].sort()
  const attachments: AttachmentRecord[] = fileIds.map((fileId) => {
    const digest = originals.get(fileId)
    const referencedBy = refs.get(fileId) ?? []
    if (digest === undefined) {
      return { fileId, origin: 'absent', referencedBy }
    }
    return { fileId, origin: 'original', sha256: digest.sha256, bytes: digest.byteLength, referencedBy }
  })

  const entries = settingsEntriesWithPrefix(await deps.settings.readAll(), LEGACY_SETTINGS_PREFIX)
  const semantics = settingsSemantics(entries)

  const sourceFingerprint = await deps.checksum.sha256(
    utf8Bytes(
      canonicalOf(
        {
          sourceVersion,
          targetVersion: BRIDGE_TARGET_SCHEMA_VERSION,
          stores: stores.map((store) => ({ name: store.name, count: store.count, sha256: store.sha256 })),
          attachments: attachments.map((attachment) => ({
            fileId: attachment.fileId,
            origin: attachment.origin,
            sha256: attachment.sha256 ?? null,
            bytes: attachment.bytes ?? null,
          })),
          settings: { entries, semantics },
        },
        'sourceFingerprint',
      ),
    ),
  )

  return {
    sourceVersion,
    targetVersion: BRIDGE_TARGET_SCHEMA_VERSION,
    exportedAt: deps.clock.now(),
    stores,
    attachments,
    corruptAttachments,
    ...(quarantinedAttachments.length > 0 ? { quarantinedAttachments } : {}),
    ...(healedAnomalies.length > 0 ? { healedAnomalies } : {}),
    // 二进制字节的搬运清单（`files.blob` 之外）：staging 会重读源、核 sha256 后落盘。
    binaries,
    settings: { entries, semantics },
    sourceFingerprint,
  }
}
