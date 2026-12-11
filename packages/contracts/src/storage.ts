/**
 * 结构化存储的跨端契约（Phase 1）：二进制载体、原件引用、事务与 L2 outbox 边界。
 *
 * 为什么单独一份而不复用 `src/services/chat/storage/sessionRepository.ts`：
 *   那份契约把 `Blob` 写进了类型（`StoredFile = { id, blob: Blob }` / `loadFile(): Promise<Blob>`）。
 *   `Blob` 是浏览器对象，RN/Node 侧要么 polyfill 要么伪造，而且天然要求「整份原件在内存里」，
 *   与 §4.2「staging + 流式写入 + 哈希后提交引用」直接冲突。本文件用 `Uint8Array` + 逻辑路径
 *   表达同一件事，Web 适配器在自己的边缘做 `Blob <-> Uint8Array` 转换 —— 转换只能发生在
 *   adapter 里，不能污染契约。
 *
 * 本文件不定义业务实体（Session/Message）：那些类型属于各业务包，契约只描述
 * 「存储侧必须提供什么能力、以什么顺序提交」。
 */

/** 跨端二进制载体。禁止在这里出现 DOM `Blob` / `File` / `Buffer`。 */
export type BinarySource = Uint8Array

/** A display projection of one active-history window, independent of the writable session tree. */
export type RecentHistoryPage = {
  readonly sessionId: string
  readonly title: string
  readonly messages: readonly Readonly<Record<string, unknown>>[]
  readonly beforeMessageId: string | null
}

export interface RecentHistoryReader {
  /** Undefined requests the full-read fallback, including an invalidated cursor. */
  loadRecentHistoryPage(sessionId: string, limit: number, beforeMessageId?: string): Promise<RecentHistoryPage | undefined>
}

/** A display-only handle for the one default chat background in an active workspace. */
export type ChatBackgroundPreview = { readonly uri: string; release(): void }

export type ChatBackgroundFault = 'invalid-image' | 'too-large' | 'unavailable'

/** Native default background; the picker URI is its app-owned temporary copy, not a network URL. */
export interface ChatBackgroundUriPort {
  read(): Promise<ChatBackgroundPreview | null>
  /** Validate and prepare the preview before replacing the saved background. Consumes the picker copy. */
  writePicked(uri: string, size?: number, isCurrent?: () => boolean): Promise<ChatBackgroundPreview>
  /** Release an unused picker copy, e.g. if its workspace changed while the picker was open. */
  discardPicked(uri: string): Promise<void>
  clear(): Promise<void>
}

/** 小写十六进制 SHA-256（64 位）。整仓只有一种摘要表示，避免 hex/base64 混用。 */
export type ContentHash = string

/**
 * 原件引用：主库只存「原件在内容寻址仓里的位置 + 摘要 + 长度」，
 * **不存字节本身**（100MB 附件塞进 SQLite BLOB 会在真机上直接 OOM，见方案 §1.2 病灶 3）。
 */
export type StoredFileObjectRef = {
  /** 附件本地 id（跨消息、跨分支共享同一份原件时共用此 id）。 */
  readonly attachmentId: string
  readonly sha256: ContentHash
  readonly byteLength: number
  readonly mimeType: string
  /** 内容寻址仓内的逻辑路径，由 ContentAddressedStorePort 负责解释。 */
  readonly storagePath: string
}

/** 落盘收据：拿到它才能认为「原件已 durable」，之后才允许提交引用（§4.1 L1）。 */
export type DurableRefReceipt = {
  readonly refs: readonly StoredFileObjectRef[]
  /** 本次新写入（未去重）的对象数；0 表示全部命中已有对象。 */
  readonly writtenObjects: number
}

/** L2 outbox / journal 记录：与主记录**同一事务**写入，用于崩溃后的有序重放。 */
export type OutboxRecord = {
  readonly messageId: string
  /** 单调序号，重放按它排序；同一 (messageId, seq) 重复写入必须幂等。 */
  readonly seq: number
  /** 流式正文检查点原文（A 类数据，不得含 S 类凭证）。 */
  readonly payload: unknown
  /** payload 的稳定序列化摘要，重放时校验。 */
  readonly checksum: ContentHash
}

/** 事务内的 outbox 写入端口。 */
export interface OutboxAppendPort {
  append(record: OutboxRecord): Promise<void>
}

/**
 * 事务上下文：只暴露本次事务内允许做的事。
 * 不提供裸 SQL、不提供「拿到连接自己跑」的入口 —— 那会让业务用例绕过事务边界。
 */
export interface TransactionContext {
  readonly outbox: OutboxAppendPort
  /** 本次事务读到的数据版本；用于写冲突检查（旧 revision 必须被拒，不能后写覆盖）。 */
  readonly revision: number
}

/**
 * 工作单元（UnitOfWork）：跨表写入 + 文件引用提交的唯一原子边界。
 *
 * 强制调用顺序（§4.2，写在契约里而不是文档里）：
 *   1. 事务外：`ContentAddressedStorePort.putObject()` 先把原件 durable 落盘并校验哈希；
 *   2. 事务内：本接口写 sessions / attachment_meta / message_attachments / file_objects(仅 path+sha256) / outbox；
 *   3. 事务失败：第 1 步产生的未引用对象由下次 `sweepUnreferenced` 回收，主库不产生悬空引用；
 *      事务成功：原件必已落盘（不可能出现「引用了不存在的文件」）。
 */
export interface UnitOfWork {
  runInTransaction<T>(work: (tx: TransactionContext) => Promise<T>): Promise<T>
}

/** 后端能力声明（合同套件据此决定哪些用例适用；字段集合由测试侧 CAP_KEYS 锁定）。 */
export type StorageCapabilities = {
  /** 单次保存（记录 + 引用）是否原子：失败时不留半记录。 */
  readonly transactions: boolean
  /** 是否支持 revision 乐观并发。 */
  readonly revision: boolean
  readonly writeConflict: 'last-write-wins' | 'revision-check'
  /** 摘要列表顺序保证。 */
  readonly summaryOrder: 'id-asc' | 'unspecified'
}

// ───────────────────────────────────────────────────────── 删除墓碑的跨端存储契约（S06）

/**
 * 删除墓碑的**存储行**契约：Web（IDB）与原生（SQLite）共用这一份形状；语义（什么算已删、
 * 恢复时怎么判）仍然只在 `packages/core` 的 `deletionContract` 里，两边不各写一套。
 *
 * 为什么墓碑行必须自带 `scopeId`：墓碑是「这条数据已经永久没了」的判定材料，而判定只能发生在
 * **某个账号的视图之内**。行上没有 scope 时，判定方只能把所有墓碑当成「全设备的」——
 * 于是 A 删掉的会话会把 B 的同名会话一起判死（删别人的数据），或者反过来把 A 的删除事实
 * 算到 B 头上（复活 A 的正文）。所以「缺 scopeId 的行」不是「默认全局」，而是**不可用**：
 * {@link normalizeStoredTombstone} 直接抛，调用方据此拒绝恢复（失败关闭）。
 *
 * 字段集合（顺序即落盘列序，两端逐列对齐）：
 *   scopeId / objectId / objectType / kind(object|scope) / deletedAt / revision / schemaVersion
 */
export const TOMBSTONE_ROW_SCHEMA_VERSION = 1

export type TombstoneKind = 'object' | 'scope'
export type TombstoneObjectType = 'session' | 'file' | 'asset'

export type StoredTombstoneRow = {
  /** 墓碑归属的账号 scope（必须非空；未知 = 不可用，不回落成任何默认账号）。 */
  readonly scopeId: string
  /** `kind === 'object'` 时的对象引用（`session:<id>` / `file:<id>` / `asset:<key>`）；scope 墓碑为 `null`。 */
  readonly objectId: string | null
  /** `objectId` 的类型段；scope 墓碑为 `null`。 */
  readonly objectType: TombstoneObjectType | null
  readonly kind: TombstoneKind
  readonly deletedAt: number
  /** 单调修订号：同一 (scope, kind, object) 的墓碑以 deletedAt 最新、其次 revision 最大者为准。 */
  readonly revision: number
  readonly schemaVersion: number
}

export type TombstoneRowCode = 'row-shape' | 'row-scope-missing' | 'row-version'

export class TombstoneRowError extends Error {
  readonly code: TombstoneRowCode

  constructor(code: TombstoneRowCode, detail: string) {
    super(`tombstone row (${code}): ${detail}`)
    this.name = 'TombstoneRowError'
    this.code = code
  }
}

const TOMBSTONE_KINDS: readonly TombstoneKind[] = ['object', 'scope']
const TOMBSTONE_OBJECT_TYPES: readonly TombstoneObjectType[] = ['session', 'file', 'asset']

const requireText = (raw: unknown, what: string): string => {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new TombstoneRowError('row-shape', `${what} must be a non-empty string`)
  }
  return raw.trim()
}

const requireFinite = (raw: unknown, what: string): number => {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    throw new TombstoneRowError('row-shape', `${what} must be a finite number`)
  }
  return raw
}

/** 一条墓碑行在存储里的唯一键：`kind|scopeId|objectId`（scope 墓碑的 objectId 段为空）。 */
export const tombstoneRowKeyOf = (row: StoredTombstoneRow): string =>
  `${row.kind}|${row.scopeId}|${row.objectId ?? ''}`

/**
 * 校验并规范化一条墓碑行。落盘字节可能来自旧版本 / 被截断 / 被手改，一律重新校验：
 * 版本不认识、形状不对、**scope 缺失**都抛（不「按现有字段尽量读」—— 猜字段等于给复活留后门）。
 */
export const normalizeStoredTombstone = (raw: unknown): StoredTombstoneRow => {
  if (raw === null || typeof raw !== 'object') {
    throw new TombstoneRowError('row-shape', 'tombstone row must be an object')
  }
  const source = raw as {
    scopeId?: unknown
    objectId?: unknown
    objectType?: unknown
    kind?: unknown
    deletedAt?: unknown
    revision?: unknown
    schemaVersion?: unknown
  }
  const schemaVersion =
    source.schemaVersion === undefined ? TOMBSTONE_ROW_SCHEMA_VERSION : requireFinite(source.schemaVersion, 'schemaVersion')
  if (schemaVersion !== TOMBSTONE_ROW_SCHEMA_VERSION) {
    throw new TombstoneRowError('row-version', `unsupported tombstone row version ${String(schemaVersion)}`)
  }
  // scope 缺失是**不可用**，不是「全局」：见文件头注释。
  if (typeof source.scopeId !== 'string' || source.scopeId.trim() === '') {
    throw new TombstoneRowError('row-scope-missing', 'tombstone row does not identify an account scope')
  }
  const scopeId = source.scopeId.trim()
  if (typeof source.kind !== 'string' || !TOMBSTONE_KINDS.includes(source.kind as TombstoneKind)) {
    throw new TombstoneRowError('row-shape', 'tombstone kind must be object or scope')
  }
  const kind = source.kind as TombstoneKind
  const deletedAt = requireFinite(source.deletedAt, 'deletedAt')
  const revision = requireFinite(source.revision === undefined ? 1 : source.revision, 'revision')
  if (revision < 1) {
    throw new TombstoneRowError('row-shape', 'revision must be >= 1')
  }
  if (kind === 'scope') {
    if (source.objectId !== null && source.objectId !== undefined) {
      throw new TombstoneRowError('row-shape', 'scope tombstone row must not carry an object id')
    }
    return { scopeId, objectId: null, objectType: null, kind, deletedAt, revision, schemaVersion }
  }
  const objectId = requireText(source.objectId, 'objectId')
  const at = objectId.indexOf(':')
  if (at <= 0 || at === objectId.length - 1) {
    throw new TombstoneRowError('row-shape', `objectId ${objectId} is not a session:/file:/asset: ref`)
  }
  const objectType = objectId.slice(0, at)
  if (!TOMBSTONE_OBJECT_TYPES.includes(objectType as TombstoneObjectType)) {
    throw new TombstoneRowError('row-shape', `objectId ${objectId} has an unknown object type`)
  }
  const declared = source.objectType
  if (declared !== null && declared !== undefined && declared !== objectType) {
    throw new TombstoneRowError('row-shape', `objectType ${String(declared)} does not match objectId ${objectId}`)
  }
  return { scopeId, objectId, objectType: objectType as TombstoneObjectType, kind, deletedAt, revision, schemaVersion }
}

/**
 * 同一键只留一条：`deletedAt` 更大者为准（删除事实以最后一次为准），时间相同取 revision 更大者。
 * 去重放在契约里而不是各自的存储里，两端的「读出来几条」才不会悄悄不一致。
 */
export const mergeTombstoneRows = (rows: readonly StoredTombstoneRow[]): StoredTombstoneRow[] => {
  const byKey = new Map<string, StoredTombstoneRow>()
  for (const row of rows) {
    const key = tombstoneRowKeyOf(row)
    const current = byKey.get(key)
    if (
      current === undefined ||
      row.deletedAt > current.deletedAt ||
      (row.deletedAt === current.deletedAt && row.revision > current.revision)
    ) {
      byKey.set(key, row)
    }
  }
  return [...byKey.values()].sort((a, b) => tombstoneRowKeyOf(a).localeCompare(tombstoneRowKeyOf(b)))
}

/**
 * 某个 scope 眼里的墓碑视图：**同时**给出「整个 scope 是否已被擦除」与「该 scope 下已删的对象」。
 *
 * 为什么不能只返回 objectId 列表：scope 墓碑（注销擦除）不带 objectId，只取 objectId 就等于把
 * 「这个账号整个没了」读成「这个账号什么都没删」，恢复随即把整份旧归档装回来（B12 的失效形态）。
 * 另一侧，把别的 scope 的行悄悄并进来同样致命：所以 `foreignScopeRows` 如实计数，调用方可以据此
 * 拒绝（宁可挡住，也不许拿别人的删除事实判自己的数据）。
 */
export type ScopeTombstoneView = {
  readonly scopeId: string
  /** 该 scope 有 scope 级墓碑：整 scope 视为已擦除。 */
  readonly scopeErased: boolean
  /** 该 scope 下已删除的对象引用（`session:<id>` 形式，已去重排序）。 */
  readonly objectIds: readonly string[]
  /** 同上，去掉 `session:` 前缀的会话 id（恢复判定直接比这个）。 */
  readonly sessionIds: readonly string[]
  /** 读到的、属于别的 scope 的行数（>0 说明这次读取的输入本身有问题）。 */
  readonly foreignScopeRows: number
}

export const scopeTombstoneView = (rows: readonly unknown[], scopeId: string): ScopeTombstoneView => {
  const wanted = requireText(scopeId, 'scopeId')
  const own: StoredTombstoneRow[] = []
  let foreignScopeRows = 0
  for (const raw of rows) {
    const row = normalizeStoredTombstone(raw)
    if (row.scopeId === wanted) {
      own.push(row)
    } else {
      foreignScopeRows += 1
    }
  }
  const merged = mergeTombstoneRows(own)
  const scopeErased = merged.some((row) => row.kind === 'scope')
  const objectIds = [...new Set(merged.map((row) => row.objectId).filter((id): id is string => id !== null))].sort()
  const sessionIds = objectIds.filter((id) => id.startsWith('session:')).map((id) => id.slice('session:'.length))
  return { scopeId: wanted, scopeErased, objectIds, sessionIds: [...new Set(sessionIds)].sort(), foreignScopeRows }
}
