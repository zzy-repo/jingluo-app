/**
 * SQLite 版会话仓储：把 `SessionRepositoryWithFiles` 合同实现在 `sqlite/schema.ts` 的表上。
 *
 * 与 IDB 版（`chat/db.ts`）的两处结构性差异，都是为了「08 §5.1 的 schema 不许丢数据」：
 *
 *  1. **`payload` 是保真的唯一真相，具名列是可查询的投影**。SQLite 的列是强形状的，
 *     而会话/消息/块里都可能带当前版本不认识的字段（C06）。方案是把整份对象 JSON 存进 `payload`，
 *     需要查询/约束的字段另存具名列，写入时由同一个对象派生 —— 两者只能同源，不会漂移。
 *     读取时以 `payload` 还原对象，所以「存进去什么，读出来就是什么」，一个字节都不改。
 *  2. **附件规范化成三张表**（`attachment_meta` / `file_objects` / `message_attachments`）。
 *     IDB 里附件是消息对象里的数组 + 一张按 fileId 存字节的表；SQLite 里必须拆开，
 *     否则「共用附件的引用计数」与「原件删除」只能靠遍历所有会话做（08 明确要求按引用关系清理）。
 *
 * 失败面一律失败关闭：读到更高 `schemaVersion` 抛 `UnsupportedSchemaVersionError`（不降级、不覆盖写），
 * 载荷不自洽抛 `StorageIntegrityError`（不「跳过坏行继续用」，那会把损坏伪装成空数据）。
 */
import { sha256Hex as pureSha256Hex } from '../../crypto/sha256.js'
import type { RepositoryCapabilities } from '../capabilities.js'
import {
  requireIntegerTimestamp,
  StorageIntegrityError,
  withoutUndefined,
} from '../integrity.js'
import type {
  SessionLike,
  SessionRepositoryWithFiles,
  StoredFile,
} from '../sessionRepository.js'
import { queryRowsByInClause, runMultiRowInsert } from './batchStatements.js'
import { isSqliteError, runInTransaction } from './driver.js'
import { createIndexedHistorySearch } from './historySearch.js'
import type { SqlParams, SqlRow, SqlValue, SqliteDriverPort, SqliteTransactionScope } from './driver.js'
import { assertSupportedSchemaVersion, tableSchemaVersion } from './dbSchema.js'
import type { ContentAddressedStorePort } from '@jingluo/contracts/files'
import type { RecentHistoryReader } from '@jingluo/contracts/storage'

/**
 * 载荷不自洽（不是「查不到」）：payload 不是合法 JSON、块没有 type、时间戳不是整数……
 * 这些只可能来自写坏的库或被别的东西改过的库，必须立刻停，不能当成空数据继续渲染。
 *
 * 类**定义**在 `packages/infrastructure/src/storage/integrity.ts`（W10-06；根 `services/chat/storage/integrity.ts` 是它的 `export *` 门面）：Fake / IDB / SQLite 三方必须抛同一个类，
 * 用例的 `error instanceof StorageIntegrityError` 才有意义（三方各抛各的类 = 三方不一致）。
 * 这里再导出一次，是为了不改动既有 `sqlite/repository.ts` 的导入点。
 */
export { StorageIntegrityError }

/**
 * SQLite 后端的能力声明。与 IDB 版逐字一致并非巧合：两者共用同一份合同套件，
 * 行为差异必须先改能力声明（让用例按能力裁剪），而不是让某一边偷偷「不一样」。
 * `summaryOrder: 'id-asc'` 由 `loadSessionSummaries` 的 `ORDER BY id ASC` 兑现。
 */
export const SQLITE_SESSION_REPOSITORY_CAPABILITIES: RepositoryCapabilities = {
  transactions: true,
  revision: false,
  writeConflict: 'last-write-wins',
  summaryOrder: 'id-asc',
}

export type SqliteSessionRepositoryOptions = {
  /** 原件摘要算法（默认 WebCrypto SHA-256）。注入是为了让用例能断言「摘要参与了写入」。 */
  readonly hasher?: (bytes: Uint8Array) => Promise<string>
  /** 写入 `file_objects.created_at` 用的时钟（默认 `Date.now`）。 */
  readonly now?: () => number
  /**
   * 内容寻址原件仓（P0-02）。**注入 = 新路径**：原件落仓，`file_objects` 只存
   * `storage_path + sha256 + byte_length`；**不注入 = 兼容窗口内的老路径**：原件仍进 `bytes` 列。
   *
   * 为什么不给个默认值/自动探测：仓需要 `DurableFilePort` 与时钟，仓储层凭空造一个就是
   * 「在生产里悄悄用了内存实现」。装配层（`productionAssembly`）必须显式绑定；用例按需绑定。
   */
  readonly objects?: ContentStoreBinding
  /** Insert new sessions and references using attachment metadata already created in this transaction. */
  readonly appendOnly?: boolean
  /** Optional per-message save progress hook used during bulk archive import. */
  readonly onSaveProgress?: (processedMessages: number, totalMessages: number) => void | Promise<void>
}

export type SqliteSessionRepository<
  TSession extends SessionLike = SessionLike,
  TSummary extends SessionLike = SessionLike,
> = SessionRepositoryWithFiles<TSession, TSummary> & RecentHistoryReader & {
  loadStartupSessionSample(requestedId?: string): Promise<TSummary[]>
  loadSessionMeta(sessionId: string): Promise<{ readonly title: string; readonly pinnedAt?: number } | undefined>
  loadInterruptedReplySessionIds(): Promise<readonly string[]>
  loadSessionsBatch(ids: readonly string[]): Promise<Map<string, TSession>>
  saveRoundChanges(session: TSession, replyId: string, previous?: TSession, guard?: () => boolean): Promise<void>
  saveSession(session: TSession, files?: readonly StoredFile[] | (() => boolean), guard?: () => boolean): Promise<void>
  saveSessionsBatch(sessions: readonly TSession[]): Promise<void>
  updateSelectedChild(sessionId: string, parentId: string | null, childId: string, activeTipId: string | null): Promise<void>
  readonly searchHistory: ReturnType<typeof createIndexedHistorySearch>
}

/** 默认摘要：WebCrypto SHA-256 → 64 位小写 hex（与 `file_objects.sha256` 的 `length = 64` 约束对齐）。 */
const sha256Hex = async (bytes: Uint8Array): Promise<string> => {
  // 复制一份独立 buffer：不把调用方可能复用的视图内存借给 digest（同时让纯 TS 分支不看见后续的就地改写）。
  const own = new Uint8Array(bytes.byteLength)
  own.set(bytes)
  const subtle = (globalThis.crypto as { subtle?: SubtleCrypto } | undefined)?.subtle
  if (subtle !== undefined) {
    try {
      const digest = await subtle.digest('SHA-256', own)
      let hex = ''
      for (const byte of new Uint8Array(digest)) {
        hex += byte.toString(16).padStart(2, '0')
      }
      return hex
    } catch {
      // `subtle` 存在但 reject：换**实现**不换算法，纯 TS 值与上面逐字相等。
    }
  }
  // 非安全上下文（http 非 localhost）没有 `crypto.subtle`：标准 SHA-256 纯 TS 实现（FIPS 180-4），不是弱 hash。
  return pureSha256Hex(own)
}

const describeSqlValue = (value: SqlValue | undefined): string => {
  if (value === undefined) {
    return 'undefined（列不存在）'
  }
  if (value === null) {
    return 'NULL'
  }
  if (typeof value === 'number') {
    return `number(${value})`
  }
  if (typeof value === 'string') {
    return `text(${value.length} 字)`
  }
  return `blob(${value.byteLength}B)`
}

const asText = (value: SqlValue | undefined, what: string): string => {
  if (typeof value !== 'string') {
    throw new StorageIntegrityError(`${what} 期望 TEXT，实际 ${describeSqlValue(value)}`)
  }
  return value
}

const asInteger = (value: SqlValue | undefined, what: string): number => {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new StorageIntegrityError(`${what} 期望 INTEGER，实际 ${describeSqlValue(value)}`)
  }
  return value
}

const asObject = (value: unknown, what: string): Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new StorageIntegrityError(`${what} 不是对象`)
  }
  return value as Record<string, unknown>
}

const parseJsonObject = (text: string, what: string): Record<string, unknown> => {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new StorageIntegrityError(`${what} 不是合法 JSON`)
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new StorageIntegrityError(`${what} 不是 JSON 对象`)
  }
  return parsed as Record<string, unknown>
}

/**
 * payload 的写法只有这一处（W10-06 D1）：**先剥显式 `undefined` 键，再序列化**。
 *
 * 为什么不让「JSON.stringify 顺手丢掉 undefined」继续当唯一保障：三方统一口径的定义是
 * 「显式 undefined 一律不落盘」，三个后端都得是同一个**显式**动作（Fake / IDB 走 structured clone，
 * 本来会保留这个键）。把剥键放在序列化前面，口径就与后端用不用 JSON 文本无关了。
 */
const jsonText = (value: unknown): string => JSON.stringify(withoutUndefined(value))

/**
 * `pinned_at` 列的取值（W10-06 D3）：缺省 / null → NULL（未置顶）；数字 → 必须是非负整数。
 * 以前是 `typeof x === 'number' ? x : null`，会让 `1_700_000_000_123.5` 悄悄落进 INTEGER 列
 * （payload 里还是小数，具名列被截断，两处当场漂移），所以这里补上整型校验并失败关闭。
 */
const pinnedAtColumn = (value: unknown, what: string): number | null => {
  if (value === undefined || value === null) {
    return null
  }
  if (typeof value !== 'number') {
    return null
  }
  return requireIntegerTimestamp(value, what)
}


// ───────────────────── 原件：内容寻址仓 × 兼容窗口（P0-02） ─────────────────────

/**
 * 内容寻址原件仓的绑定。`scopeId` 是**账号（作用域）隔离边界**：仓把它的哈希拼进对象路径，
 * 所以跨账号既不复用对象，也无法从「对方有没有这个文件」上探测（§4.4）。
 */
export type ContentStoreBinding = {
  readonly store: ContentAddressedStorePort
  readonly scopeId: string
}

/** 原件字节的来源：读路径据此说明「走的是新存储还是兼容窗口内的老列」。 */
export type FileObjectSource = 'content-store' | 'legacy-bytes'

/** 一次落盘的结果。`storagePath === null` = 兼容窗口内的老路径（字节仍在主库）。 */
export type PublishedFileObject = {
  readonly sha256: string
  readonly byteLength: number
  readonly storagePath: string | null
  readonly deduplicated: boolean
}

/** 读原件的结果：字节 + 来源 + MIME（MIME 随同一行取回，省一次查询）。 */
export type StoredFileObject = {
  readonly bytes: Uint8Array
  readonly source: FileObjectSource
  readonly mimeType: string
}

/** 带来源标注的 Blob（`loadFile` 的返回值）：属性非枚举，不改变 Blob 的可见形状。 */
export type SourcedFileBlob = Blob & { readonly originalSource?: FileObjectSource }

/**
 * 兼容窗口内**新行**的 `bytes` 占位值（0 字节）。
 *
 * 为什么必须有：v1 的 `bytes BLOB NOT NULL` 是表定义的一部分，SQLite 不能就地放宽它，
 * 窗口期内也不允许重建表（见 `schema.ts` 文件头）。读路径只认非空 `storage_path`，
 * 永远不会把这个占位读成原件；Phase 7 删列时它随列一起消失。
 */
export const LEGACY_BYTES_PLACEHOLDER: Uint8Array = new Uint8Array(0)

/** 只读句柄的形状：驱动与事务 scope 都满足（新老两条写路径都要用它）。 */
type SqlPreparer = Pick<SqliteTransactionScope, 'prepare'>

/**
 * 把一份原件写进内容寻址仓并回读校验；返回「要登记到 `file_objects` 的三件事」。
 *
 * **先落盘后提交引用**：`putObject`（staging → 原子发布 → 回读重算哈希）与 `verifyObject`
 * 都成功之后，调用方才可能把 `storage_path` 写进主库。反过来（先写引用再落盘）会留下
 * 「引用指向不存在的对象」，那是 L1 明令禁止的形态；本顺序最坏只留一个**孤儿对象**
 * （没人引用它），由 `sweepUnreferenced` 回收。
 *
 * 两处摘要核对都不能省：`putObject` 返回的摘要必须等于这里算出的那份（仓与仓储的哈希口径
 * 不一致就当场停），`verifyObject` 必须回 `'ok'`（长度或内容不符都算失败）。
 * 不绑仓（兼容窗口）时不落盘，只给出摘要与长度 —— 那条路径的原件仍进 `bytes` 列。
 */
export const publishFileObject = async (
  bytes: Uint8Array,
  hasher: ((bytes: Uint8Array) => Promise<string>) | undefined,
  binding: ContentStoreBinding | undefined,
  label: string,
  options?: Parameters<ContentAddressedStorePort['putObject']>[2],
  knownSha256?: string,
): Promise<PublishedFileObject> => {
  if (binding === undefined) {
    const digest = hasher ?? sha256Hex
    const sha256 = await digest(bytes)
    if (sha256.length !== 64) {
      throw new StorageIntegrityError(`${label} 的 sha256 长度 ${sha256.length}，期望 64`)
    }
    return { sha256, byteLength: bytes.byteLength, storagePath: null, deduplicated: false }
  }
  // 内容寻址仓 putObject 内部已完成算摘要 + 去重命中/发布回读 verifyAtPath，这里只在注入了独立 hasher 时额外比对一次，
  // 避免对同一份 20MB 对象连续做 6 次 SHA-256 + 3 次全盘回读（P2）。
  const receipt = await binding.store.putObject(binding.scopeId, bytes, options)
  if (receipt.sha256.length !== 64) {
    throw new StorageIntegrityError(`${label} 的 sha256 长度 ${receipt.sha256.length}，期望 64`)
  }
  if (receipt.byteLength !== bytes.byteLength) {
    throw new StorageIntegrityError(
      `${label} 落盘长度 ${receipt.byteLength} 与源 ${bytes.byteLength} 不一致：拒绝登记一份已被改过的原件`,
    )
  }
  if (hasher !== undefined && (knownSha256 === undefined || knownSha256 !== receipt.sha256)) {
    const sha256 = await hasher(bytes)
    if (sha256.length !== 64) {
      throw new StorageIntegrityError(`${label} 的 sha256 长度 ${sha256.length}，期望 64`)
    }
    if (receipt.sha256 !== sha256) {
      throw new StorageIntegrityError(
        `${label} 落盘摘要 ${receipt.sha256} 与本地计算 ${sha256} 不一致：仓的哈希口径与仓储不同，拒绝登记`,
      )
    }
  }
  return {
    sha256: receipt.sha256,
    byteLength: bytes.byteLength,
    storagePath: receipt.storagePath,
    deduplicated: receipt.deduplicated,
  }
}

/**
 * `file_objects` 的行写入：新老两条路径的**合流点**。
 * `published.storagePath` 非空 → 原件在仓里，`bytes` 写占位；为空 → 兼容窗口老路径，`bytes` 写真字节。
 *
 * 先查再写（不用 `INSERT OR REPLACE`）：REPLACE 会先删行再插，把别处写的列（例如 `created_at`
 * 的既有值）一起抹掉。与 `attachment_meta` 的处理同口径。
 */
export const writeFileObjectRow = async (
  scope: SqlPreparer,
  input: {
    readonly attachmentId: string
    readonly mimeType: string
    readonly bytes: Uint8Array
    readonly published: PublishedFileObject
    readonly createdAt: number
  },
): Promise<void> => {
  const { attachmentId, mimeType, published, createdAt } = input
  const bytesValue = published.storagePath === null ? input.bytes : LEGACY_BYTES_PLACEHOLDER
  const existing = await (
    await scope.prepare('SELECT attachment_id FROM file_objects WHERE attachment_id = ?')
  ).get([attachmentId])
  if (existing === undefined) {
    await (
      await scope.prepare(
        `INSERT INTO file_objects (attachment_id, sha256, byte_length, mime_type, bytes, storage_path, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
    ).run([
      attachmentId,
      published.sha256,
      published.byteLength,
      mimeType,
      bytesValue,
      published.storagePath,
      createdAt,
    ])
    return
  }
  await (
    await scope.prepare(
      `UPDATE file_objects
          SET sha256 = ?, byte_length = ?, mime_type = ?, bytes = ?, storage_path = ?, created_at = ?
        WHERE attachment_id = ?`,
    )
  ).run([
    published.sha256,
    published.byteLength,
    mimeType,
    bytesValue,
    published.storagePath,
    createdAt,
    attachmentId,
  ])
}

/**
 * 读原件字节：`storage_path` 非空 → 内容寻址仓；为空 → 兼容窗口内的 `bytes` 列。
 *
 * 为什么把 `source` 一起返回：调用方（尤其用例与诊断页）必须能分辨「已迁到仓」还是
 * 「还在主库」，而不是靠猜 —— 兼容窗口能不能结束，看的就是这条分布。
 *
 * **不回退**：`storage_path` 非空但仓里对象不见了 → 抛错，绝不拿 `bytes` 顶替。新行的 `bytes`
 * 是 0 字节占位，静默顶替等于把「原件丢了」伪装成「原件是空的」（DS01 明令禁止的降级）。
 */
export const readFileObjectBytes = async (
  scope: SqlPreparer,
  binding: ContentStoreBinding | undefined,
  attachmentId: string,
): Promise<StoredFileObject | undefined> => {
  const row = await (
    await scope.prepare(
      'SELECT bytes, sha256, byte_length, mime_type, storage_path FROM file_objects WHERE attachment_id = ?',
    )
  ).get([attachmentId])
  if (row === undefined) {
    return undefined
  }
  const mimeType = asText(row.mime_type, 'file_objects.mime_type')
  const storagePath = typeof row.storage_path === 'string' && row.storage_path !== '' ? row.storage_path : null
  if (storagePath !== null) {
    const sha256 = asText(row.sha256, 'file_objects.sha256')
    if (binding === undefined) {
      throw new StorageIntegrityError(
        `附件 ${attachmentId} 的原件已迁到内容寻址仓（storage_path=${storagePath}），但仓储没有绑定 ContentAddressedStorePort：拒绝降级去读 bytes 占位`,
      )
    }
    // 端口以 sha256 定位对象（路径就是该摘要的投影），所以这里用摘要取、不用 storage_path 拼路径。
    const bytes = await binding.store.getObjectBytes(binding.scopeId, sha256)
    if (bytes === undefined) {
      throw new StorageIntegrityError(
        `附件 ${attachmentId} 的原件在仓里不存在（storage_path=${storagePath}，sha256=${sha256}）：引用还在、对象没了，必须失败关闭`,
      )
    }
    const byteLength = row.byte_length
    if (typeof byteLength === 'number' && bytes.byteLength !== byteLength) {
      throw new StorageIntegrityError(
        `附件 ${attachmentId} 的原件长度 ${bytes.byteLength} 与登记的 byte_length ${byteLength} 不符`,
      )
    }
    // 给调用方一份独立副本：动自己手里那份不能影响仓里的字节（合同 ISOLATION 同口径）。
    return { bytes: Uint8Array.from(bytes), source: 'content-store', mimeType }
  }
  const raw = row.bytes
  if (!(raw instanceof Uint8Array)) {
    throw new StorageIntegrityError(
      `附件 ${attachmentId} 既没有 storage_path，原件也不是 BLOB（${describeSqlValue(raw)}）`,
    )
  }
  return { bytes: Uint8Array.from(raw), source: 'legacy-bytes', mimeType }
}

/**
 * 消息的代理主键：`session_id + \u001f + id`。
 * 为什么不用裸 id：消息 id 只保证会话内唯一（三个会话共用 id 'u' 在真实数据与合同 fixture 里都出现）。
 * 为什么不用复合主键：`parent_key` 的 `ON DELETE SET NULL` 会把复合外键的**每一列**都置空，
 * 连 NOT NULL 的 session_id 一起抹掉 —— 单列代理键让父子外键只碰 parent_key 一列。
 */
const MESSAGE_KEY_SEPARATOR = '\u001f'
const messageKeyOf = (sessionId: string, messageId: string): string => `${sessionId}${MESSAGE_KEY_SEPARATOR}${messageId}`

/**
 * 消息里被拆表保存的字段：助手消息的 `blocks`、用户消息的 `files`。
 * 只按 role 拆自己那个字段 —— 若某天某种消息带了另一个字段，它会留在 payload 里原样往返，不会被这里吃掉。
 */
const splitFieldOfRole = (role: unknown): 'blocks' | 'files' | null => {
  if (role === 'assistant') {
    return 'blocks'
  }
  if (role === 'user') {
    return 'files'
  }
  return null
}

/**
 * 分支来源 → 两列（W14-08）。`branchOf = { sessionId, messageId }`（上游 #831 / W13-05 fork.ts）。
 *
 * 为什么在这里校验而不是「不是对象就当 NULL」：分支来源决定 UI 上「这条会话从哪来」，
 * 写坏了就会被渲染成「没有来源」——那与「真的没分支」在界面上无法区分，
 * 属于必须失败关闭的静默降级。所以形状不对一律抛 `StorageIntegrityError`。
 *
 * `messageId` 允许 null（W13-05：从未有任何消息的会话也能被分叉，`branchOf.messageId === null`）。
 */
const branchColumnsOf = (
  value: unknown,
): { readonly sessionId: string | null; readonly messageId: string | null } => {
  if (value === undefined || value === null) {
    return { sessionId: null, messageId: null }
  }
  const branch = asObject(value, 'sessions.branchOf')
  const branchSessionId = branch.sessionId
  if (typeof branchSessionId !== 'string' || branchSessionId.length === 0) {
    throw new StorageIntegrityError(
      `sessions.branchOf.sessionId 期望非空 TEXT，实际 ${typeof branchSessionId}（${String(branchSessionId)}）`,
    )
  }
  const branchMessageId = branch.messageId
  if (branchMessageId === undefined || branchMessageId === null) {
    return { sessionId: branchSessionId, messageId: null }
  }
  if (typeof branchMessageId !== 'string') {
    throw new StorageIntegrityError(
      `sessions.branchOf.messageId 期望 TEXT 或 null，实际 ${typeof branchMessageId}（${String(branchMessageId)}）`,
    )
  }
  return { sessionId: branchSessionId, messageId: branchMessageId }
}

/**
 * 「某个会话分叉出去的会话」—— W14-08 加列 + 加索引后**才**做得成的查询。
 * 返回的 `messageId` 是分叉点（`null` = 从空白会话分叉而来）。父会话可能已被删除：
 * 子会话的 `branch_of_session_id` 是故意保留的悬空引用（见 `schema.ts` 的列注释），
 * 本函数不假设父还在。
 *
 * `branch_of_session_id` 为 NULL 的行是**正常数据**（= 这条会话不是分支会话），不是「缺字段」：
 * 所以这里用等值比较就够了 —— NULL 不会命中 `= ?`，语义正好是「不属于任何父会话」，
 * 既不需要 `IS NULL` 分支，也不该把这类行当异常跳过、更不该回填（回填会写用户盘上的库）。
 */
export const readSessionBranches = async (
  driver: SqliteDriverPort,
  sessionId: string,
): Promise<readonly { readonly sessionId: string; readonly messageId: string | null }[]> => {
  const statement = await driver.prepare(
    'SELECT id, branch_of_message_id FROM sessions WHERE branch_of_session_id = ? ORDER BY id ASC',
  )
  const rows = await statement.all([sessionId])
  return rows.map((row) => ({
    sessionId: asText(row.id, 'sessions.id'),
    messageId: typeof row.branch_of_message_id === 'string' ? row.branch_of_message_id : null,
  }))
}

/**
 * 进程级在途附件租约表（INV-08）：
 * 在 sendWithAttachments.prepare() 落库到首轮 saveSession() 建立 message_attachments 引用的并发窗口内，
 * 阻止并发 deleteSession(other) 的 dropUnreferencedAttachments() 将共用附件（att:<sha256>）误当作孤儿回收。
 */
const inFlightAttachments = new Map<string, number>()

export const acquireInFlightAttachment = (attachmentId: string): (() => void) => {
  inFlightAttachments.set(attachmentId, (inFlightAttachments.get(attachmentId) ?? 0) + 1)
  let released = false
  return () => {
    if (released) return
    released = true
    const count = inFlightAttachments.get(attachmentId) ?? 0
    if (count <= 1) {
      inFlightAttachments.delete(attachmentId)
    } else {
      inFlightAttachments.set(attachmentId, count - 1)
    }
  }
}

/** 从 `attachment_meta.payload` 取已登记的 sha256；坏 JSON / 没登记 / 空串都当作「没有」（读路径自己会抛，这里不抢）。 */
const registeredSha256Of = (payload: SqlValue | undefined): string | undefined => {
  if (typeof payload !== 'string') {
    return undefined
  }
  try {
    const parsed: unknown = JSON.parse(payload)
    const sha256 = typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>).sha256 : undefined
    return typeof sha256 === 'string' && sha256 !== '' ? sha256 : undefined
  } catch {
    return undefined
  }
}

/**
 * 泛型只影响类型：本仓储对 payload 原样往返、不解释业务字段（`Session` / `SessionSummary` 的真源在业务域，
 * 包不得依赖业务域），调用方实例化 `createSqliteSessionRepository<Session, SessionSummary>(...)`。
 */
export const createSqliteSessionRepository = <
  TSession extends SessionLike = SessionLike,
  TSummary extends SessionLike = SessionLike,
>(
  driver: SqliteDriverPort,
  options: SqliteSessionRepositoryOptions = {},
): SqliteSessionRepository<TSession, TSummary> => {
  const hasher = options.hasher ?? sha256Hex
  const now = options.now ?? Date.now
  /** 未绑定 = 兼容窗口内的老路径（原件仍进 `bytes`），见 `SqliteSessionRepositoryOptions.objects`。 */
  const objects = options.objects
  const sessionsVersion = tableSchemaVersion('sessions')
  const messagesVersion = tableSchemaVersion('messages')
  const blocksVersion = tableSchemaVersion('message_blocks')
  const attachmentsVersion = tableSchemaVersion('attachment_meta')
  const attachmentVersionsVersion = tableSchemaVersion('message_attachment_versions')

  // 只读查询也走端口（真机上 SELECT 同样是连接上的语句）；写操作一律在事务里。
  const readScope: SqliteTransactionScope = driver

  const prepareInScope = (scope: SqliteTransactionScope, sql: string) => scope.prepare(sql)

  const all = async (scope: SqliteTransactionScope, sql: string, params: SqlParams = []): Promise<SqlRow[]> => {
    const statement = await prepareInScope(scope, sql)
    return await statement.all(params)
  }
  const get = async (scope: SqliteTransactionScope, sql: string, params: SqlParams = []): Promise<SqlRow | undefined> => {
    const statement = await prepareInScope(scope, sql)
    return await statement.get(params)
  }
  const run = async (scope: SqliteTransactionScope, sql: string, params: SqlParams = []): Promise<void> => {
    const statement = await prepareInScope(scope, sql)
    await statement.run(params)
  }

  const addMessagePart = (parts: Map<string, unknown[]>, key: string, part: unknown): void => {
    const current = parts.get(key)
    if (current === undefined) parts.set(key, [part])
    else current.push(part)
  }

  const isCursorWindowOverflow = (error: unknown): boolean => {
    const msg = error instanceof Error ? error.message : String(error)
    return /CursorWindow|SQLiteBlobTooBig|Row too big|too big to fit/i.test(msg)
  }

  // Stay below SQLite's portable bind-variable limit and Android's 2 MiB CursorWindow ceiling.
  const loadByKeys = async (scope: SqliteTransactionScope, sql: string, keys: readonly string[], order = ''): Promise<SqlRow[]> => {
    const rows: SqlRow[] = []
    const defaultPage = keys.length > 600 ? 64 : 256
    for (let offset = 0; offset < keys.length; offset += defaultPage) {
      const batch = keys.slice(offset, offset + defaultPage)
      try {
        const batchRows = await all(scope, `${sql} IN (${batch.map(() => '?').join(', ')})${order}`, batch)
        for (const row of batchRows) rows.push(row)
      } catch (error) {
        if (!isCursorWindowOverflow(error) || batch.length <= 1) throw error
        const subPage = 16
        for (let sub = 0; sub < batch.length; sub += subPage) {
          const subBatch = batch.slice(sub, sub + subPage)
          try {
            const subRows = await all(scope, `${sql} IN (${subBatch.map(() => '?').join(', ')})${order}`, subBatch)
            for (const row of subRows) rows.push(row)
          } catch (subErr) {
            if (!isCursorWindowOverflow(subErr) || subBatch.length <= 1) throw subErr
            for (const singleKey of subBatch) {
              const singleRows = await all(scope, `${sql} IN (?)${order}`, [singleKey])
              for (const row of singleRows) rows.push(row)
            }
          }
        }
      }
    }
    return rows
  }

  const loadBlocks = async (scope: SqliteTransactionScope, keys: readonly string[]): Promise<Map<string, unknown[]>> => {
    const rows = await loadByKeys(scope, 'SELECT message_key, payload, schema_version FROM message_blocks WHERE message_key', keys, ' ORDER BY ordinal ASC')
    const blocks = new Map<string, unknown[]>()
    for (const row of rows) {
      const key = asText(row.message_key, 'message_blocks.message_key')
      assertSupportedSchemaVersion('message_blocks', asInteger(row.schema_version, 'message_blocks.schema_version'))
      addMessagePart(blocks, key, parseJsonObject(asText(row.payload, 'message_blocks.payload'), `消息 ${key} 的块`))
    }
    return blocks
  }

  const loadFiles = async (scope: SqliteTransactionScope, keys: readonly string[], sessionId?: string): Promise<Map<string, unknown[]>> => {
    if (keys.length === 0) return new Map()
    let refs: SqlRow[]
    if (sessionId !== undefined) {
      const allSessionRefs = await all(
        scope,
        'SELECT message_key, attachment_id, ordinal FROM message_attachments WHERE session_id = ? ORDER BY message_key ASC, ordinal ASC',
        [sessionId],
      )
      if (allSessionRefs.length === 0) return new Map()
      const keySet = new Set(keys)
      refs = allSessionRefs.filter((ref) => typeof ref.message_key === 'string' && keySet.has(ref.message_key))
    } else {
      refs = await loadByKeys(scope, 'SELECT message_key, attachment_id, ordinal FROM message_attachments WHERE message_key', keys, ' ORDER BY ordinal ASC')
    }
    if (refs.length === 0) return new Map()
    const attachedKeys = [...new Set(refs.map((ref) => asText(ref.message_key, 'message_attachments.message_key')))]
    const slots = await loadByKeys(scope, 'SELECT message_key, ordinal, parser_version FROM message_attachment_versions WHERE message_key', attachedKeys)
    const versions = new Map<string, Map<number, string>>()
    for (const slot of slots) {
      const key = asText(slot.message_key, 'message_attachment_versions.message_key')
      const versionsByOrdinal = versions.get(key) ?? new Map<number, string>()
      versionsByOrdinal.set(asInteger(slot.ordinal, 'message_attachment_versions.ordinal'), asText(slot.parser_version, 'message_attachment_versions.parser_version'))
      versions.set(key, versionsByOrdinal)
    }
    const attachmentIds = [...new Set(refs.map((ref) => asText(ref.attachment_id, 'message_attachments.attachment_id')))]
    const metaRows = await loadByKeys(scope, 'SELECT id, payload, schema_version FROM attachment_meta WHERE id', attachmentIds)
    const metaById = new Map(metaRows.map((row) => [asText(row.id, 'attachment_meta.id'), row]))
    const files = new Map<string, unknown[]>()
    for (const ref of refs) {
      const key = asText(ref.message_key, 'message_attachments.message_key')
      const attachmentId = asText(ref.attachment_id, 'message_attachments.attachment_id')
      const row = metaById.get(attachmentId)
      if (row === undefined) {
        throw new StorageIntegrityError(`消息 ${key} 引用的附件 ${attachmentId} 没有元数据行`)
      }
      assertSupportedSchemaVersion('attachment_meta', asInteger(row.schema_version, 'attachment_meta.schema_version'))
      const file = parseJsonObject(asText(row.payload, 'attachment_meta.payload'), `附件 ${attachmentId}`)
      // Append-only imports may register only AttachmentMeta.
      if (file.isImage === undefined) {
        file.isImage = typeof file.mimeType === 'string' && file.mimeType.startsWith('image/')
      }
      const version = versions.get(key)?.get(asInteger(ref.ordinal, 'message_attachments.ordinal'))
      if (version !== undefined) file.parserVersion = version
      addMessagePart(files, key, file)
    }
    return files
  }

  const hydrateMessageRows = async (scope: SqliteTransactionScope, sessionId: string, rows: readonly SqlRow[]) => {
    const decoded = rows.map((row) => {
      assertSupportedSchemaVersion('messages', asInteger(row.schema_version, 'messages.schema_version'))
      const id = asText(row.id, 'messages.id')
      const message = parseJsonObject(asText(row.payload, 'messages.payload'), `消息 ${id}`)
      return { key: messageKeyOf(sessionId, id), message, splitField: splitFieldOfRole(message.role) }
    })
    const blocks = await loadBlocks(scope, decoded.filter(({ splitField }) => splitField === 'blocks').map(({ key }) => key))
    const files = await loadFiles(scope, decoded.filter(({ splitField }) => splitField === 'files').map(({ key }) => key), sessionId)
    const messages = decoded.map(({ key, message, splitField }) => {
      if (splitField === 'blocks') message.blocks = blocks.get(key) ?? []
      if (splitField === 'files') message.files = files.get(key) ?? []
      return message
    })
    return messages
  }

  const fetchSessionMessageRowsPaged = async (scope: SqliteTransactionScope, sessionId: string, pageSize = 64): Promise<SqlRow[]> => {
    const rows: SqlRow[] = []
    let minOrdinal = 0
    for (;;) {
      let page: SqlRow[]
      try {
        page = await all(
          scope,
          `SELECT id, ordinal, schema_version, payload FROM messages WHERE session_id = ? AND ordinal >= ? ORDER BY ordinal ASC LIMIT ${pageSize}`,
          [sessionId, minOrdinal],
        )
      } catch (error) {
        if (!isCursorWindowOverflow(error) || pageSize <= 1) throw error
        return await fetchSessionMessageRowsPaged(scope, sessionId, Math.max(1, Math.floor(pageSize / 4)))
      }
      if (page.length === 0) break
      for (const item of page) rows.push(item)
      if (page.length < pageSize) break
      const lastOrdinal = asInteger(page[page.length - 1]!.ordinal, 'messages.ordinal')
      minOrdinal = lastOrdinal + 1
    }
    return rows
  }

  const hydrateSession = async (
    scope: SqliteTransactionScope,
    envelope: Record<string, unknown>,
    sessionId: string,
    knownMessageCount?: number,
  ): Promise<TSession> => {
    let rows: SqlRow[]
    if (knownMessageCount !== undefined && knownMessageCount > 600) {
      rows = await fetchSessionMessageRowsPaged(scope, sessionId, 64)
    } else {
      try {
        rows = await all(scope, 'SELECT id, schema_version, payload FROM messages WHERE session_id = ? ORDER BY ordinal ASC', [sessionId])
      } catch (error) {
        if (!isCursorWindowOverflow(error)) throw error
        rows = await fetchSessionMessageRowsPaged(scope, sessionId, 32)
      }
    }
    const messages = await hydrateMessageRows(scope, sessionId, rows)
    return { ...envelope, messages } as unknown as TSession
  }

  const historyTipField = '__activeHistoryTipV1'
  const projectHistoryTip = (envelope: Record<string, unknown>, messages: readonly Record<string, unknown>[]): void => {
    // Only publish a tip when the selected path agrees with the persisted parent links.
    const byId = new Map(messages.map((message) => [message.id, message]))
    let id = envelope.rootMessageId
    let parent: unknown = null
    delete envelope[historyTipField]
    if (id === null && messages.length === 0) envelope[historyTipField] = null
    while (typeof id === 'string' && id.length > 0) {
      const message = byId.get(id)
      if (message === undefined || (message.parentId ?? null) !== parent) return
      byId.delete(id)
      parent = id
      id = message.selectedChildId
    }
    if (parent !== null && (id === undefined || id === null)) envelope[historyTipField] = parent
  }

  const withoutHistoryTip = (envelope: Record<string, unknown>): Record<string, unknown> => {
    delete envelope[historyTipField]
    return envelope
  }

  const loadRecentHistoryPage: RecentHistoryReader['loadRecentHistoryPage'] = async (sessionId, limit, beforeMessageId) => {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 256) throw new RangeError('Invalid history page size')
    return await runInTransaction(driver, async (scope) => {
      const row = await get(scope, 'SELECT schema_version, payload FROM sessions WHERE id = ?', [sessionId])
      if (row === undefined) return undefined
      assertSupportedSchemaVersion('sessions', asInteger(row.schema_version, 'sessions.schema_version'))
      const envelope = parseJsonObject(asText(row.payload, 'sessions.payload'), `会话 ${sessionId}`)
      if (typeof envelope.title !== 'string') return undefined
      const rawTip = envelope[historyTipField]
      // Legacy #281 share imports without a verified root->tip chain still require domain root recovery.
      if (sessionId.startsWith('deepseek-share-') && typeof rawTip !== 'string' && rawTip !== null) return undefined
      let tip: unknown = rawTip
      if (typeof tip === 'string') {
        const tipRow = await get(scope, 'SELECT selected_child_id FROM messages WHERE message_key = ?', [messageKeyOf(sessionId, tip)])
        if (tipRow === undefined || (typeof tipRow.selected_child_id === 'string' && tipRow.selected_child_id.length > 0)) {
          tip = undefined
        }
      } else if (tip === null) {
        const anyMessage = await get(scope, 'SELECT id FROM messages WHERE session_id = ? LIMIT 1', [sessionId])
        if (anyMessage !== undefined) tip = undefined
      }
      let fallbackBeforeMessageId = beforeMessageId
      if (typeof tip === 'string' || tip === null) {
        let key = tip === null ? null : messageKeyOf(sessionId, tip)
        let child: unknown = null
        if (beforeMessageId !== undefined) {
          let cursor: unknown
          try { cursor = JSON.parse(beforeMessageId) } catch { return undefined }
          if (!Array.isArray(cursor) || cursor.length !== 2 || cursor[0] !== tip || typeof cursor[1] !== 'string') return undefined
          child = cursor[1]
          fallbackBeforeMessageId = cursor[1]
          const boundary = await get(scope, 'SELECT parent_key FROM messages WHERE message_key = ?', [messageKeyOf(sessionId, cursor[1])])
          if (boundary === undefined) return undefined
          key = typeof boundary.parent_key === 'string' ? boundary.parent_key : null
        }
        const rows: SqlRow[] = []
        let fastPathValid = true
        if (key !== null) {
          // 真机 SQLite 走单条 WITH RECURSIVE CTE 一次取回整页（40 次往返 → 1 次）；
          // memoryDriver 不支持递归 CTE，捕获 sql-unsupported 后回落逐跳查询。
          let cteRows: SqlRow[] | null = null
          try {
            cteRows = await all(
              scope,
              `WITH RECURSIVE chain(depth, id, session_id, parent_key, selected_child_id, schema_version, payload) AS (
                SELECT 1, id, session_id, parent_key, selected_child_id, schema_version, payload
                FROM messages WHERE message_key = ?
                UNION ALL
                SELECT c.depth + 1, m.id, m.session_id, m.parent_key, m.selected_child_id, m.schema_version, m.payload
                FROM messages m
                JOIN chain c ON m.message_key = c.parent_key
                WHERE c.depth < ? AND c.parent_key IS NOT NULL
              )
              SELECT id, session_id, parent_key, selected_child_id, schema_version, payload
              FROM chain ORDER BY depth ASC`,
              [key, limit],
            )
          } catch (error) {
            if (!isSqliteError(error, 'sql-unsupported')) throw error
          }
          if (cteRows !== null) {
            if (cteRows.length === 0) {
              fastPathValid = false
            } else {
              for (const message of cteRows) {
                if (message.session_id !== sessionId || (message.selected_child_id ?? null) !== child) {
                  fastPathValid = false
                  break
                }
                rows.push(message)
                child = message.id
                key = typeof message.parent_key === 'string' ? message.parent_key : null
              }
              if (fastPathValid && rows.length < limit && key !== null) {
                fastPathValid = false
              }
            }
          } else {
            while (key !== null && rows.length < limit) {
              const message = await get(scope,
                'SELECT id, session_id, parent_key, selected_child_id, schema_version, payload FROM messages WHERE message_key = ?', [key])
              if (message === undefined || message.session_id !== sessionId || (message.selected_child_id ?? null) !== child) {
                fastPathValid = false
                break
              }
              rows.push(message)
              child = message.id
              key = typeof message.parent_key === 'string' ? message.parent_key : null
            }
          }
        }
        if (fastPathValid) {
          const boundary = key === null ? null : JSON.stringify([tip, rows.at(-1)?.id])
          const messages = await hydrateMessageRows(scope, sessionId, rows.reverse())
          return { sessionId, title: envelope.title, messages, beforeMessageId: boundary }
        }
        // 快路径链中出现历史指针漂移时回落全树投影自愈（带合法 cursor[1] 游标同样继续回落，不阻断上滑翻页）。
      }
      // Older stores or truncated tips fall back to full tree projection, healing missing selected_child_id links along the active path.
      const metadata = await all(scope, 'SELECT id, message_key, parent_key, selected_child_id FROM messages WHERE session_id = ? ORDER BY ordinal ASC', [sessionId])
      const byId = new Map(metadata.map((message) => [asText(message.id, 'messages.id'), message]))
      if (byId.size !== metadata.length) return undefined
      const allIds = new Set(byId.keys())
      let childrenByParentKey: Map<string, SqlRow[]> | null = null
      const resolveFallbackChildId = (parentMessageKey: string): string | null => {
        if (childrenByParentKey === null) {
          childrenByParentKey = new Map()
          for (const item of metadata) {
            if (typeof item.parent_key === 'string' && item.parent_key.length > 0) {
              const list = childrenByParentKey.get(item.parent_key)
              if (list !== undefined) list.push(item)
              else childrenByParentKey.set(item.parent_key, [item])
            }
          }
        }
        const candidates = childrenByParentKey.get(parentMessageKey)?.filter((item) => byId.has(asText(item.id, 'messages.id')))
        return candidates !== undefined && candidates.length > 0
          ? asText(candidates[candidates.length - 1]?.id, 'messages.id')
          : null
      }
      const healedSelections = new Map<string, string>()
      const path: SqlRow[] = []
      if (envelope.rootMessageId === undefined) {
        for (const message of metadata) path.push(message)
      } else if (
        typeof envelope.rootMessageId === 'string' ||
        (envelope.rootMessageId === null && metadata.length > 0 && !sessionId.startsWith('deepseek-share-'))
      ) {
        let id: SqlValue | undefined =
          typeof envelope.rootMessageId === 'string' && allIds.has(envelope.rootMessageId)
            ? envelope.rootMessageId
            : (metadata.find((item) => item.parent_key === null)?.id ?? metadata[0]?.id)
        while (typeof id === 'string' && id.length > 0) {
          const message = byId.get(id)
          if (message === undefined) return undefined
          byId.delete(id)
          path.push(message)
          let nextId = message.selected_child_id
          if (typeof nextId === 'string' && nextId.length > 0 && (!allIds.has(nextId) || !byId.has(nextId))) {
            const healed = resolveFallbackChildId(asText(message.message_key, 'messages.message_key'))
            if (healed !== null) {
              healedSelections.set(id, healed)
              nextId = healed
            } else {
              nextId = null
            }
          }
          id = nextId
        }
      } else if (envelope.rootMessageId !== null || metadata.length > 0) {
        return undefined
      }
      const end = fallbackBeforeMessageId === undefined ? path.length : path.findIndex((message) => message.id === fallbackBeforeMessageId)
      if (end < 0) return undefined
      const start = Math.max(0, end - limit)
      const page = path.slice(start, end)
      const rows = await loadByKeys(scope, 'SELECT id, schema_version, payload FROM messages WHERE message_key', page.map((message) => asText(message.message_key, 'messages.message_key')))
      const rowsById = new Map(rows.map((message) => [message.id, message]))
      const orderedRows = page.map((message) => rowsById.get(message.id))
      if (orderedRows.some((message) => message === undefined)) return undefined
      const messages = await hydrateMessageRows(scope, sessionId, orderedRows.filter((message) => message !== undefined))
      if (messages.some((message, index) => message.id !== page[index]?.id ||
        (message.selectedChildId ?? null) !== (page[index]?.selected_child_id ?? null))) return undefined
      for (const message of messages) {
        const healed = typeof message.id === 'string' ? healedSelections.get(message.id) : undefined
        if (healed !== undefined) {
          message.selectedChildId = healed
        }
      }
      const nextCursor =
        start > 0
          ? typeof tip === 'string'
            ? JSON.stringify([tip, asText(page[0]?.id, 'messages.id')])
            : asText(page[0]?.id, 'messages.id')
          : null
      return { sessionId, title: envelope.title, messages, beforeMessageId: nextCursor }
    })
  }

  const loadSession = async (id: string): Promise<TSession | undefined> => {
    const row = await get(readScope, 'SELECT message_count, schema_version, payload FROM sessions WHERE id = ?', [id])
    if (row === undefined) {
      return undefined
    }
    assertSupportedSchemaVersion('sessions', asInteger(row.schema_version, 'sessions.schema_version'))
    const msgCount = typeof row.message_count === 'number' ? row.message_count : undefined
    const envelope = parseJsonObject(asText(row.payload, 'sessions.payload'), `会话 ${id}`)
    return await hydrateSession(readScope, withoutHistoryTip(envelope), id, msgCount)
  }

  const loadSessionsBatch = async (ids: readonly string[]): Promise<Map<string, TSession>> => {
    const uniqueIds: string[] = []
    const seen = new Set<string>()
    for (const id of ids) {
      if (typeof id === 'string' && id.length > 0 && !seen.has(id)) {
        seen.add(id)
        uniqueIds.push(id)
      }
    }
    const out = new Map<string, TSession>()
    if (uniqueIds.length === 0) return out
    if (uniqueIds.length === 1) {
      const single = await loadSession(uniqueIds[0] as string)
      if (single !== undefined) out.set(uniqueIds[0] as string, single)
      return out
    }
    const sessionRows = await queryRowsByInClause(readScope, 'SELECT id, message_count, schema_version, payload FROM sessions WHERE id', uniqueIds)
    if (sessionRows.length === 0) return out
    const envelopesById = new Map<string, Record<string, unknown>>()
    const largeSessionIds = new Set<string>()
    for (const row of sessionRows) {
      const id = asText(row.id, 'sessions.id')
      assertSupportedSchemaVersion('sessions', asInteger(row.schema_version, 'sessions.schema_version'))
      const msgCount = typeof row.message_count === 'number' ? row.message_count : 0
      const env = withoutHistoryTip(parseJsonObject(asText(row.payload, 'sessions.payload'), `会话 ${id}`))
      if (msgCount > 128) {
        largeSessionIds.add(id)
        out.set(id, await hydrateSession(readScope, env, id, msgCount))
      } else {
        envelopesById.set(id, env)
      }
    }
    const presentIds = uniqueIds.filter((id) => envelopesById.has(id) && !largeSessionIds.has(id))
    if (presentIds.length === 0) return out
    const allMessageRows = await queryRowsByInClause(
      readScope,
      'SELECT session_id, id, ordinal, schema_version, payload FROM messages WHERE session_id',
      presentIds,
    )
    const msgRowsBySession = new Map<string, SqlRow[]>()
    for (const row of allMessageRows) {
      const sid = asText(row.session_id, 'messages.session_id')
      const list = msgRowsBySession.get(sid)
      if (list === undefined) msgRowsBySession.set(sid, [row])
      else list.push(row)
    }
    type DecodedMsg = { readonly key: string; readonly message: Record<string, unknown>; readonly splitField: 'blocks' | 'files' | null }
    const decodedBySession = new Map<string, DecodedMsg[]>()
    const allBlockKeys: string[] = []
    const allFileKeysSet = new Set<string>()
    const sessionIdsWithFileMessages: string[] = []
    for (const sid of presentIds) {
      const rowsForSession = msgRowsBySession.get(sid) ?? []
      rowsForSession.sort((a, b) => asInteger(a.ordinal, 'messages.ordinal') - asInteger(b.ordinal, 'messages.ordinal'))
      let hasFileMsg = false
      const decodedList: DecodedMsg[] = rowsForSession.map((row) => {
        assertSupportedSchemaVersion('messages', asInteger(row.schema_version, 'messages.schema_version'))
        const mid = asText(row.id, 'messages.id')
        const message = parseJsonObject(asText(row.payload, 'messages.payload'), `消息 ${mid}`)
        const splitField = splitFieldOfRole(message.role)
        const key = messageKeyOf(sid, mid)
        if (splitField === 'blocks') allBlockKeys.push(key)
        else if (splitField === 'files') {
          allFileKeysSet.add(key)
          hasFileMsg = true
        }
        return { key, message, splitField }
      })
      if (hasFileMsg) sessionIdsWithFileMessages.push(sid)
      decodedBySession.set(sid, decodedList)
    }
    const blocksByKey = new Map<string, unknown[]>()
    if (allBlockKeys.length > 0) {
      const blockRows = await queryRowsByInClause(
        readScope,
        'SELECT message_key, payload, schema_version FROM message_blocks WHERE message_key',
        allBlockKeys,
        ' ORDER BY ordinal ASC',
      )
      for (const row of blockRows) {
        const key = asText(row.message_key, 'message_blocks.message_key')
        assertSupportedSchemaVersion('message_blocks', asInteger(row.schema_version, 'message_blocks.schema_version'))
        addMessagePart(blocksByKey, key, parseJsonObject(asText(row.payload, 'message_blocks.payload'), `消息 ${key} 的块`))
      }
    }
    const filesByKey = new Map<string, unknown[]>()
    if (sessionIdsWithFileMessages.length > 0) {
      const rawRefs = await loadByKeys(
        readScope,
        'SELECT message_key, attachment_id, ordinal FROM message_attachments WHERE session_id',
        sessionIdsWithFileMessages,
      )
      const filteredRefs = rawRefs.filter((ref) => typeof ref.message_key === 'string' && allFileKeysSet.has(ref.message_key))
      if (filteredRefs.length > 0) {
        filteredRefs.sort((a, b) => {
          const ka = asText(a.message_key, 'message_attachments.message_key')
          const kb = asText(b.message_key, 'message_attachments.message_key')
          if (ka !== kb) return ka < kb ? -1 : 1
          return asInteger(a.ordinal, 'message_attachments.ordinal') - asInteger(b.ordinal, 'message_attachments.ordinal')
        })
        const attachedKeys = [...new Set(filteredRefs.map((ref) => asText(ref.message_key, 'message_attachments.message_key')))]
        const slots = await loadByKeys(readScope, 'SELECT message_key, ordinal, parser_version FROM message_attachment_versions WHERE message_key', attachedKeys)
        const versions = new Map<string, Map<number, string>>()
        for (const slot of slots) {
          const key = asText(slot.message_key, 'message_attachment_versions.message_key')
          const versionsByOrdinal = versions.get(key) ?? new Map<number, string>()
          versionsByOrdinal.set(asInteger(slot.ordinal, 'message_attachment_versions.ordinal'), asText(slot.parser_version, 'message_attachment_versions.parser_version'))
          versions.set(key, versionsByOrdinal)
        }
        const attachmentIds = [...new Set(filteredRefs.map((ref) => asText(ref.attachment_id, 'message_attachments.attachment_id')))]
        const metaRows = await loadByKeys(readScope, 'SELECT id, payload, schema_version FROM attachment_meta WHERE id', attachmentIds)
        const metaById = new Map(metaRows.map((row) => [asText(row.id, 'attachment_meta.id'), row]))
        for (const ref of filteredRefs) {
          const key = asText(ref.message_key, 'message_attachments.message_key')
          const attachmentId = asText(ref.attachment_id, 'message_attachments.attachment_id')
          const row = metaById.get(attachmentId)
          if (row === undefined) {
            throw new StorageIntegrityError(`消息 ${key} 引用的附件 ${attachmentId} 没有元数据行`)
          }
          assertSupportedSchemaVersion('attachment_meta', asInteger(row.schema_version, 'attachment_meta.schema_version'))
          const file = parseJsonObject(asText(row.payload, 'attachment_meta.payload'), `附件 ${attachmentId}`)
          if (file.isImage === undefined) {
            file.isImage = typeof file.mimeType === 'string' && file.mimeType.startsWith('image/')
          }
          const version = versions.get(key)?.get(asInteger(ref.ordinal, 'message_attachments.ordinal'))
          if (version !== undefined) file.parserVersion = version
          addMessagePart(filesByKey, key, file)
        }
      }
    }
    for (const sid of presentIds) {
      const envelope = envelopesById.get(sid)
      const decodedList = decodedBySession.get(sid) ?? []
      if (envelope === undefined) continue
      const messages = decodedList.map(({ key, message, splitField }) => {
        if (splitField === 'blocks') message.blocks = blocksByKey.get(key) ?? []
        if (splitField === 'files') message.files = filesByKey.get(key) ?? []
        return message
      })
      out.set(sid, { ...envelope, messages } as unknown as TSession)
    }
    return out
  }

  // 同进程写入始终保持 messages.role / status 列与 payload 严格一致；仅在仓储实例首次查询时做一次
  // 低开销旧库漂移兜底（按子串过滤跳过 99.9% 无关行的 JSON.parse），之后每次切前台直走索引查询（<1ms）。
  let legacyStatusAudited = false
  const loadInterruptedReplySessionIds = async (): Promise<readonly string[]> => {
    const ids = new Set<string>()
    const indexedRows = await all(
      readScope,
      "SELECT session_id FROM messages WHERE role = 'assistant' AND status IN ('pending', 'streaming')",
    )
    for (const row of indexedRows) {
      ids.add(asText(row.session_id, 'messages.session_id'))
    }
    if (legacyStatusAudited) {
      return [...ids].sort()
    }
    let cursor = ''
    for (;;) {
      const rows = await all(readScope, `SELECT message_key, session_id, payload FROM messages
        WHERE message_key > ? ORDER BY message_key ASC LIMIT 256`, [cursor])
      if (rows.length === 0) break
      for (const row of rows) {
        const id = asText(row.session_id, 'messages.session_id')
        if (ids.has(id)) continue
        const rawPayload = asText(row.payload, 'messages.payload')
        if (!rawPayload.includes('"pending"') && !rawPayload.includes('"streaming"')) continue
        try {
          const message = JSON.parse(rawPayload) as { role?: unknown; status?: unknown } | null
          if (message?.role === 'assistant' && (message.status === 'pending' || message.status === 'streaming')) ids.add(id)
        } catch {
          ids.add(id)
        }
      }
      if (rows.length < 256) break
      cursor = asText(rows[rows.length - 1].message_key, 'messages.message_key')
    }
    legacyStatusAudited = true
    return [...ids].sort()
  }

  const loadSessionSummaries = async (startupSample = false, requestedId?: string): Promise<TSummary[]> => {
    // Keep the first summary for the representative read if a deep link is stale.
    const select = 'SELECT id, title, created_at, updated_at, pinned_at, schema_version FROM sessions'
    const rows = startupSample && requestedId !== undefined
      ? await all(readScope, `${select} WHERE id IN (?, (SELECT id FROM sessions ORDER BY id ASC LIMIT 1)) ORDER BY id ASC`, [requestedId])
      : await all(readScope, `${select} ORDER BY id ASC${startupSample ? ' LIMIT 1' : ''}`)
    return rows.map((row) => {
      assertSupportedSchemaVersion('sessions', asInteger(row.schema_version, 'sessions.schema_version'))
      const summary = {
        id: asText(row.id, 'sessions.id'),
        title: asText(row.title, 'sessions.title'),
        createdAt: asInteger(row.created_at, 'sessions.created_at'),
        updatedAt: asInteger(row.updated_at, 'sessions.updated_at'),
      }
      // 未置顶时**不能**留 `pinnedAt: undefined` 键：列表 UI 用 `'pinnedAt' in summary` 判断。
      if (row.pinned_at !== null && row.pinned_at !== undefined) {
        return { ...summary, pinnedAt: asInteger(row.pinned_at, 'sessions.pinned_at') } as unknown as TSummary
      }
      return summary as unknown as TSummary
    })
  }

  const loadSessionMeta = async (
    sessionId: string,
  ): Promise<{ readonly title: string; readonly pinnedAt?: number } | undefined> => {
    const row = await get(
      readScope,
      'SELECT title, pinned_at, schema_version FROM sessions WHERE id = ?',
      [sessionId],
    )
    if (row === undefined) {
      return undefined
    }
    assertSupportedSchemaVersion('sessions', asInteger(row.schema_version, 'sessions.schema_version'))
    const title = asText(row.title, 'sessions.title')
    if (row.pinned_at !== null && row.pinned_at !== undefined) {
      return { title, pinnedAt: asInteger(row.pinned_at, 'sessions.pinned_at') }
    }
    return { title }
  }

  type FilePayload = { readonly bytes: Uint8Array; readonly mimeType: string }

  /**
   * 序列化原件字节。`blob.arrayBuffer()` 可能失败（不可序列化对象、失效 Blob），
   * 所以这一步在**任何写入之前**完成：失败时库里一个字节都没动（合同 SAVE-ATOMIC）。
   */
  const readProvidedFiles = async (files: readonly StoredFile[]): Promise<Map<string, FilePayload>> => {
    const prepared = new Map<string, FilePayload>()
    for (const file of files) {
      const { id, blob } = file
      if (typeof id !== 'string' || id.length === 0) {
        throw new StorageIntegrityError(`附件缺少 id（收到 ${String(id)}）`)
      }
      if (!(blob instanceof Blob)) {
        throw new StorageIntegrityError(`附件 ${id} 的 blob 不是 Blob（收到 ${typeof blob}）`)
      }
      if (prepared.has(id)) {
        continue
      }
      prepared.set(id, { bytes: new Uint8Array(await blob.arrayBuffer()), mimeType: blob.type })
    }
    return prepared
  }

  /**
   * 覆盖写第一步：把「这份会话里已经不再出现」的消息整条清掉（内容块 / 附件引用 / 主行）。
   *
   * 显式 DELETE，而不是指望 `ON DELETE CASCADE`：事务连接上外键可能没开（理由见 `writeSessionsRow`），
   * 那时级联只是注释 —— 旧行留下来就跟这次写入撞 `UNIQUE (session_id, ordinal)`。
   */
  const prepareMessageOrdinals = async (
    scope: SqliteTransactionScope,
    sessionId: string,
    rawMessages: readonly unknown[],
  ): Promise<void> => {
    const targetOrdinals = new Map<string, number>()
    for (let ordinal = 0; ordinal < rawMessages.length; ordinal += 1) {
      const message = asObject(rawMessages[ordinal], `会话 ${sessionId} 的第 ${ordinal} 条消息`)
      const id = asText(message.id as SqlValue | undefined, `第 ${ordinal} 条消息 id`)
      targetOrdinals.set(messageKeyOf(sessionId, id), ordinal)
    }
    const rows = await all(scope, 'SELECT message_key, ordinal FROM messages WHERE session_id = ? ORDER BY ordinal ASC', [sessionId])
    for (const row of rows) {
      const messageKey = asText(row.message_key, 'messages.message_key')
      if (targetOrdinals.has(messageKey)) continue
      await run(scope, 'DELETE FROM message_blocks WHERE message_key = ?', [messageKey])
      await run(scope, 'DELETE FROM message_attachments WHERE message_key = ?', [messageKey])
      await run(scope, 'DELETE FROM message_attachment_versions WHERE message_key = ?', [messageKey])
      await run(scope, 'DELETE FROM messages WHERE message_key = ?', [messageKey])
    }

    // Only moved rows need a temporary position to avoid UNIQUE collisions during swaps.
    // Pick unused positions outside the incoming sequence, even if legacy ordinals have gaps.
    let occupied: Set<number> | undefined
    let parkedOrdinal = rawMessages.length
    for (const row of rows) {
      const messageKey = asText(row.message_key, 'messages.message_key')
      const targetOrdinal = targetOrdinals.get(messageKey)
      if (targetOrdinal === undefined || targetOrdinal === row.ordinal) continue
      occupied ??= new Set(rows.map((existing) => asInteger(existing.ordinal, 'messages.ordinal')))
      while (occupied.has(parkedOrdinal)) parkedOrdinal += 1
      await run(scope, 'UPDATE messages SET ordinal = ? WHERE message_key = ?', [parkedOrdinal, messageKey])
      parkedOrdinal += 1
    }
  }

  const writeSessionsRow = async (
    scope: SqliteTransactionScope,
    sessionId: string,
    envelope: Record<string, unknown>,
    messageCount: number,
  ): Promise<void> => {
    const title = asText(envelope.title as SqlValue | undefined, 'sessions.title')
    const createdAt = asInteger(envelope.createdAt as SqlValue | undefined, 'sessions.createdAt')
    const updatedAt = asInteger(envelope.updatedAt as SqlValue | undefined, 'sessions.updatedAt')
    const pinnedAt = envelope.pinnedAt
    const rootMessageId = envelope.rootMessageId
    // W14-08：分支来源**既进 payload 也进具名列**（双写）。列是查询投影（会话列表按分支分组），
    // payload 里那份保证老读路径与「未知字段不丢」的口径不变。
    const branch = branchColumnsOf(envelope.branchOf)
    // **幂等写入**（能力声明 writeConflict='last-write-wins'，整会话覆盖写）。
    //
    // 为什么不再用 `INSERT OR REPLACE`：REPLACE 的「覆盖」= 先删旧行、再靠外键级联删子行、最后插新行，
    // 前提是**这条语句所在连接上 `PRAGMA foreign_keys = ON`**。而 expo-sqlite 的
    // `withExclusiveTransactionAsync` 是在**一条新连接**上开事务（`useNewConnection: true`），
    // 那条连接没跑过打开阶段的 PRAGMA，且 `foreign_keys` 在事务内设置是 no-op —— 于是 REPLACE 删掉了
    // `sessions` 行却**没有**级联删 `messages`，紧接着的 `INSERT INTO messages` 就撞
    // `UNIQUE (session_id, ordinal)`（现场报错：`UNIQUE constraint failed: messages.session_id, messages.ordinal`）。
    //
    // 现在的写法不删行、不依赖级联：主行原地 upsert，子行由 `pruneStaleMessages` /
    // `writeMessage` 显式覆盖。同一条路径在「外键开着」与「外键没开」的连接上结果一致。
    const projection: SqlParams = [
      title,
      createdAt,
      updatedAt,
      pinnedAtColumn(pinnedAt, 'sessions.pinnedAt'),
      typeof rootMessageId === 'string' ? rootMessageId : null,
      branch.sessionId,
      branch.messageId,
      messageCount,
      sessionsVersion,
      jsonText(envelope),
    ]
    const existingRow = await get(scope, 'SELECT id FROM sessions WHERE id = ?', [sessionId])
    if (existingRow === undefined) {
      await run(
        scope,
        `INSERT INTO sessions
          (id, title, created_at, updated_at, pinned_at, root_message_id, branch_of_session_id, branch_of_message_id, message_count, schema_version, payload)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [sessionId, ...projection],
      )
      return
    }
    await run(
      scope,
      `UPDATE sessions
          SET title = ?, created_at = ?, updated_at = ?, pinned_at = ?, root_message_id = ?, branch_of_session_id = ?, branch_of_message_id = ?, message_count = ?, schema_version = ?, payload = ?
        WHERE id = ?`,
      [...projection, sessionId],
    )
  }

  const writeAttachmentMeta = async (
    scope: SqliteTransactionScope,
    attachmentId: string,
    attachment: Record<string, unknown>,
  ): Promise<void> => {
    const name = typeof attachment.name === 'string' ? attachment.name : ''
    const size = typeof attachment.size === 'number' && attachment.size >= 0 ? attachment.size : 0
    const isImage = attachment.isImage === true ? 1 : 0
    const mimeType = typeof attachment.mimeType === 'string' ? attachment.mimeType : ''
    const serverId = typeof attachment.serverId === 'string' ? attachment.serverId : null
    // 不能 `INSERT OR REPLACE`：别的会话可能正引用这行，REPLACE 先删行会撞上
    // `message_attachments.attachment_id ON DELETE RESTRICT`。先查再 UPDATE 才是安全写法。
    const existing = await get(scope, 'SELECT id, payload FROM attachment_meta WHERE id = ?', [attachmentId])
    // 保真：消息里的附件形状（`FileAttachment`）没有 `sha256`，而附件仓储（`writeMeta`）登记的
    // `payload.sha256` 是 `writeOriginal` 核对「元数据 ↔ 字节」的依据。会话保存是**第二个写者**：
    // 整份覆盖 payload 就把这条登记抹掉，之后 `writeOriginal` 报「payload 里没有 sha256」
    // （导入带附件的归档时 元数据 → 会话 → 原件 的顺序正是这样失败的）。
    // 所以传入的附件没带摘要、而库里已登记了摘要时，把那份摘要带过来；传入的有摘要则以传入为准。
    const carriedSha256 = existing === undefined ? undefined : registeredSha256Of(existing.payload)
    const payload = jsonText(
      carriedSha256 !== undefined && typeof attachment.sha256 !== 'string'
        ? { ...attachment, sha256: carriedSha256 }
        : attachment,
    )
    if (existing === undefined) {
      await run(
        scope,
        `INSERT INTO attachment_meta (id, name, size, is_image, mime_type, server_id, schema_version, payload)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [attachmentId, name, size, isImage, mimeType, serverId, attachmentsVersion, payload],
      )
      return
    }
    await run(
      scope,
      `UPDATE attachment_meta
          SET name = ?, size = ?, is_image = ?, mime_type = ?, server_id = ?, schema_version = ?, payload = ?
        WHERE id = ?`,
      [name, size, isImage, mimeType, serverId, attachmentsVersion, payload, attachmentId],
    )
  }

  /**
   * 写一份原件：落盘已经在 `saveSession` 里先做完了（`publishFileObject`），这里只负责
   * 「把引用写进 `file_objects`」—— 顺序就是 P0-02 要求的**先落盘、后提交引用**。
   */
  const writeFileObject = async (
    scope: SqliteTransactionScope,
    attachmentId: string,
    payload: FilePayload,
    published: PublishedFileObject,
  ): Promise<void> => {
    await writeFileObjectRow(scope, {
      attachmentId,
      mimeType: payload.mimeType,
      bytes: payload.bytes,
      published,
      createdAt: now(),
    })
  }

  const writeMessage = async (
    scope: SqliteTransactionScope,
    sessionId: string,
    ordinal: number,
    message: Record<string, unknown>,
    referenced: Map<string, Record<string, unknown>>,
  ): Promise<void> => {
    const id = asText(message.id as SqlValue | undefined, `第 ${ordinal} 条消息 id`)
    const role = message.role
    if (role !== 'user' && role !== 'assistant') {
      throw new StorageIntegrityError(`消息 ${id} 的 role=${String(role)}，只支持 user / assistant`)
    }
    const messageKey = messageKeyOf(sessionId, id)
    if (options.appendOnly === true && (sessionId.includes(MESSAGE_KEY_SEPARATOR) || id.includes(MESSAGE_KEY_SEPARATOR) ||
      await get(scope, 'SELECT message_key FROM messages WHERE message_key = ?', [messageKey]) !== undefined ||
      await get(scope, 'SELECT message_key FROM message_blocks WHERE message_key = ?', [messageKey]) !== undefined ||
      await get(scope, 'SELECT message_key FROM message_attachments WHERE message_key = ?', [messageKey]) !== undefined ||
      await get(scope, 'SELECT message_key FROM message_attachment_versions WHERE message_key = ?', [messageKey]) !== undefined)) {
      throw new StorageIntegrityError('导入消息键与本地记录冲突')
    }
    const createdAt = asInteger(message.createdAt as SqlValue | undefined, `消息 ${id} 的 createdAt`)
    // 父消息一定在同一会话内：parent_key 用同一个 session_id 前缀拼出来。
    const parentKey = typeof message.parentId === 'string' ? messageKeyOf(sessionId, message.parentId) : null
    const selectedChildId = typeof message.selectedChildId === 'string' ? message.selectedChildId : null

    let content: string | null = null
    let status: string | null = null
    let blocks: unknown[] = []
    if (role === 'user') {
      content = asText(message.content as SqlValue | undefined, `消息 ${id} 的 content`)
    } else {
      status = asText(message.status as SqlValue | undefined, `消息 ${id} 的 status`)
      if (!Array.isArray(message.blocks)) {
        throw new StorageIntegrityError(`助手消息 ${id} 缺少 blocks 数组`)
      }
      blocks = message.blocks
    }

    // 拆出去的字段不进 payload（它单独成表）；其余字段一个不动地留在 payload 里。
    const splitField = splitFieldOfRole(role)
    const rest: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(message)) {
      if (key !== splitField) {
        rest[key] = value
      }
    }

    // 派生行（内容块 / 附件引用）先清空再重建：它们完全由这条消息派生，覆盖写必须能把
    // 「变少的块」「被去掉的附件」也一并抹掉 —— 同样不依赖外键级联。
    // Only replacement needs cleanup. Append has already rejected any existing row in all four tables.
    if (options.appendOnly !== true) {
      await run(scope, 'DELETE FROM message_blocks WHERE message_key = ?', [messageKey])
      await run(scope, 'DELETE FROM message_attachments WHERE message_key = ?', [messageKey])
      await run(scope, 'DELETE FROM message_attachment_versions WHERE message_key = ?', [messageKey])
    }

    const projection: SqlParams = [
      id,
      sessionId,
      ordinal,
      role,
      parentKey,
      selectedChildId,
      createdAt,
      content,
      status,
      blocks.length,
      messagesVersion,
      jsonText(rest),
    ]
    const present = options.appendOnly === true ? undefined
      : await get(scope, 'SELECT message_key FROM messages WHERE message_key = ?', [messageKey])
    if (present === undefined) {
      await run(
        scope,
        `INSERT INTO messages
          (message_key, id, session_id, ordinal, role, parent_key, selected_child_id, created_at, content, status, blocks_count, schema_version, payload)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [messageKey, ...projection],
      )
    } else {
      await run(
        scope,
        `UPDATE messages
            SET id = ?, session_id = ?, ordinal = ?, role = ?, parent_key = ?, selected_child_id = ?, created_at = ?, content = ?, status = ?, blocks_count = ?, schema_version = ?, payload = ?
          WHERE message_key = ?`,
        [...projection, messageKey],
      )
    }

    for (let blockOrdinal = 0; blockOrdinal < blocks.length; blockOrdinal += 1) {
      const block = asObject(blocks[blockOrdinal], `消息 ${id} 的第 ${blockOrdinal} 个内容块`)
      // 块类型**不设枚举**：未知块（opaque / 未来新增类型）照样入库，这是「不静默丢失」的落点。
      const kind = asText(block.type as SqlValue | undefined, `消息 ${id} 第 ${blockOrdinal} 个块的 type`)
      await run(
        scope,
        'INSERT INTO message_blocks (message_key, ordinal, kind, schema_version, payload) VALUES (?, ?, ?, ?, ?)',
        [messageKey, blockOrdinal, kind, blocksVersion, jsonText(block)],
      )
    }

    if (role !== 'user') {
      return
    }
    if (!Array.isArray(message.files)) {
      throw new StorageIntegrityError(`用户消息 ${id} 缺少 files 数组`)
    }
    const files = message.files
    for (let fileOrdinal = 0; fileOrdinal < files.length; fileOrdinal += 1) {
      const attachment = asObject(files[fileOrdinal], `消息 ${id} 的第 ${fileOrdinal} 个附件`)
      const attachmentId = asText(attachment.id as SqlValue | undefined, `消息 ${id} 第 ${fileOrdinal} 个附件 id`)
      // 解析版本不进共享元数据：同一份文件在两轮里用不同引擎解析是合法状态，写进
      // `attachment_meta.payload` 就会互相覆盖（旧消息指针丢失）。它跟引用一起存。
      const { parserVersion: rawParserVersion, ...metaAttachment } = attachment
      const fileParserVersion = typeof rawParserVersion === 'string' && rawParserVersion !== '' ? rawParserVersion : undefined
      const previous = referenced.get(attachmentId)
      if (previous === undefined) {
        referenced.set(attachmentId, metaAttachment)
        // 元数据必须先落库：`message_attachments.attachment_id` 有外键指向它（外键是立即校验的）。
        if (options.appendOnly === true) {
          if (await get(scope, 'SELECT id FROM attachment_meta WHERE id = ?', [attachmentId]) === undefined) {
            throw new StorageIntegrityError('导入消息引用了未经登记的附件')
          }
        } else {
          await writeAttachmentMeta(scope, attachmentId, metaAttachment)
        }
      } else if (jsonText(previous) !== jsonText(metaAttachment)) {
        // 同一 id 在一次保存里出现两份不同元数据：无法判断以哪份为准，拒绝（不猜）。
        throw new StorageIntegrityError(`附件 ${attachmentId} 在同一次保存里出现了不一致的元数据`)
      }
      await run(
        scope,
        'INSERT INTO message_attachments (session_id, message_key, ordinal, attachment_id) VALUES (?, ?, ?, ?)',
        [sessionId, messageKey, fileOrdinal, attachmentId],
      )
      // 版本槽跟着引用写：同一份文件被别的消息换了引擎解析，也不改这一条的读回结论。
      if (fileParserVersion !== undefined) {
        await run(
          scope,
          `INSERT INTO message_attachment_versions (message_key, ordinal, parser_version, schema_version)
            VALUES (?, ?, ?, ?)`,
          [messageKey, fileOrdinal, fileParserVersion, attachmentVersionsVersion],
        )
      }
    }
  }

  const collectReferencedIds = async (scope: SqliteTransactionScope, sessionId: string): Promise<Set<string>> => {
    // 不用 DISTINCT：替身的 SQL 子集没有它，去重在 JS 里做（语义一样，且不扩大 SQL 支持面）。
    const rows = await all(scope, 'SELECT attachment_id FROM message_attachments WHERE session_id = ?', [sessionId])
    const ids = new Set<string>()
    for (const row of rows) {
      ids.add(asText(row.attachment_id, 'message_attachments.attachment_id'))
    }
    return ids
  }

  /**
   * 清理「这次保存之后已经没人引用」的附件：元数据 + 原件行 + 正文行。
   * 判定必须跨会话：共用附件只要还有一个引用就不能删。
   * 合同的 `KD-FILE-ORPHAN-ON-REPLACE` / `DELETE-FILE-CLEANUP` 都在钉这条。
   *
   * 子表**显式删**（`file_objects` / `attachment_texts` 虽然写了 `ON DELETE CASCADE`）：
   * 写事务在真机上是开在新连接上的，那条连接外键 off，级联不会发生 —— 依赖它就会留下
   * 「指向不存在元数据的幽灵原件 / 正文行」，读路径会读到一份没有主人的字节。
   * 删序照 `schema.ts` 的外键方向：子表在前，`attachment_meta` 最后。
   */
  /**
   * 草稿引用的附件 id（T66-R1 / t67）。
   *
   * `drafts.attachments` 是 **TEXT(JSON)**，元素可能是 `"att_1"`，也可能是
   * `{ id }` / `{ attachmentId }` 形态 —— 两种都收，收不出来就算没有（不猜、不抛）。
   *
   * 为什么必须收：`dropUnreferencedAttachments` 的「没人引用」以前**只**查
   * `message_attachments`，于是「新对话草稿（`draft_key = ''`，不属于任何会话）引用的附件」
   * 会被当无引用清掉，草稿留下悬空引用；反过来，会话内草稿被删时它的附件又没进候选集，
   * 该清的没清。两处都用这一个函数取事实。
   */
  const draftAttachmentIds = async (
    scope: SqliteTransactionScope,
    sessionId?: string,
  ): Promise<Set<string>> => {
    const rows =
      sessionId === undefined
        ? await all(scope, 'SELECT attachments FROM drafts')
        : await all(scope, 'SELECT attachments FROM drafts WHERE session_id = ?', [sessionId])
    const ids = new Set<string>()
    for (const row of rows) {
      const raw = row.attachments
      if (typeof raw !== 'string' || raw.trim() === '') {
        continue
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(raw)
      } catch {
        // 坏 JSON 的草稿不该拖垮删除路径：当作没有引用，保持删除可用（数据本身在草稿里还在）
        continue
      }
      if (!Array.isArray(parsed)) {
        continue
      }
      for (const item of parsed) {
        const id =
          typeof item === 'string'
            ? item
            : typeof item === 'object' && item !== null
              ? ((item as Record<string, unknown>).id ?? (item as Record<string, unknown>).attachmentId)
              : undefined
        if (typeof id === 'string' && id.length > 0) {
          ids.add(id)
        }
      }
    }
    return ids
  }

  const dropUnreferencedAttachments = async (
    scope: SqliteTransactionScope,
    candidates: ReadonlySet<string>,
    stillReferenced: ReadonlySet<string>,
  ): Promise<void> => {
    /**
     * t67：草稿引用也算「还有人用」。只扫一次（不是每个候选扫一遍），
     * 覆盖「新对话草稿（`draft_key=''`）引用了同一附件」这一情形 —— 以前这类附件会被误清。
     */
    const draftRefs = await draftAttachmentIds(scope)
    for (const attachmentId of candidates) {
      if (stillReferenced.has(attachmentId) || inFlightAttachments.has(attachmentId)) {
        continue
      }
      if (draftRefs.has(attachmentId)) {
        continue
      }
      const other = await get(
        scope,
        'SELECT attachment_id FROM message_attachments WHERE attachment_id = ? LIMIT 1',
        [attachmentId],
      )
      if (other !== undefined) {
        continue
      }
      // 先删两只子表再删元数据行：不依赖级联（理由见本函数文档头）。
      await run(scope, 'DELETE FROM file_objects WHERE attachment_id = ?', [attachmentId])
      await run(scope, 'DELETE FROM attachment_texts WHERE attachment_id = ?', [attachmentId])
      await run(scope, 'DELETE FROM attachment_meta WHERE id = ?', [attachmentId])
    }
  }

  const staleWrite = Symbol('stale session write')
  const guardedTransaction = async (
    guard: (() => boolean) | undefined,
    write: (scope: SqliteTransactionScope) => Promise<void>,
  ): Promise<void> => {
    if (guard === undefined) return runInTransaction(driver, write)
    const check = () => { if (!guard()) throw staleWrite }
    try {
      await runInTransaction(driver, async (scope) => {
        check()
        await write({
          exec: async (sql) => { check(); await scope.exec(sql) },
          prepare: async (sql) => {
            const statement = await scope.prepare(sql)
            return { ...statement, run: async (params) => { check(); return statement.run(params) } }
          },
        })
        check()
      })
    } catch (error) {
      if (error !== staleWrite) throw error
    }
  }

  // A round can append messages, change its parent's selected child, or replace an
  // existing reply. Legacy normalization can change the whole tree and uses full save.
  const saveRoundChanges = async (session: TSession, replyId: string, previous?: TSession, guard?: () => boolean): Promise<void> => {
    const raw = session as unknown as Record<string, unknown>
    const sessionId = asText(raw.id as SqlValue | undefined, 'sessions.id')
    const messages = raw.messages as readonly Record<string, unknown>[]
    const baseline = previous as unknown as { id: string; rootMessageId?: string | null; messages: readonly Record<string, unknown>[] } | undefined
    const changed: { ordinal: number; message: Record<string, unknown> }[] = []
    if (baseline !== undefined) {
      if (baseline.id !== sessionId || baseline.rootMessageId === undefined || messages.length < baseline.messages.length) {
        return await saveSession(session, [], guard)
      }
      for (const [ordinal, message] of messages.entries()) {
        const old = baseline.messages[ordinal]
        if (old === message) continue
        if (old === undefined && guard !== undefined) {
          changed.push({ ordinal, message })
          continue
        }
        if (old !== undefined && (old.id !== message.id || (message.id !== replyId &&
          [...Object.keys(message), ...Object.keys(old)].some((key) => key !== 'selectedChildId' && message[key] !== old[key])))) {
          return await saveSession(session, [], guard)
        }
        changed.push({ ordinal, message })
      }
    } else {
      const ordinal = messages.findIndex((message) => message.id === replyId)
      const reply = messages[ordinal]
      if (reply?.role !== 'assistant') {
        throw new StorageIntegrityError('增量落盘必须更新已存在的助手回复')
      }
      changed.push({ ordinal, message: reply })
    }
    if (options.appendOnly === true) {
      throw new StorageIntegrityError('只增导入不支持聊天增量落盘')
    }
    if (guard !== undefined) {
      await guardedTransaction(guard, async (scope) => {
        const stored = await get(scope, 'SELECT schema_version, payload, message_count FROM sessions WHERE id = ?', [sessionId])
        if (stored === undefined) throw new StorageIntegrityError('增量落盘时会话已不存在')
        assertSupportedSchemaVersion('sessions', asInteger(stored.schema_version, 'sessions.schema_version'))
        const count = asInteger(stored.message_count, 'sessions.message_count')
        const envelope = parseJsonObject(asText(stored.payload, 'sessions.payload'), `会话 ${sessionId}`)
        const storedRoot = typeof envelope.rootMessageId === 'string' ? envelope.rootMessageId : null
        const baselineRoot = typeof baseline?.rootMessageId === 'string' ? baseline.rootMessageId : null
        if (baseline !== undefined && (count !== baseline.messages.length || storedRoot !== baselineRoot)) throw new StorageIntegrityError('增量落盘时会话结构已变化')
        if (baseline !== undefined) envelope.rootMessageId = raw.rootMessageId
        projectHistoryTip(envelope, messages)
        envelope.updatedAt = Math.max(asInteger(envelope.updatedAt as SqlValue | undefined, 'sessions.updatedAt'), asInteger(raw.updatedAt as SqlValue | undefined, 'sessions.updatedAt'))
        await writeSessionsRow(scope, sessionId, envelope, baseline === undefined ? count : messages.length)
        const referenced = new Map<string, Record<string, unknown>>()
        const deferredSelections: Array<{ messageKey: string; selectedChildId: string | null; payload: Record<string, unknown> }> = []
        for (const { ordinal, message } of changed) {
          if (!guard()) return
          if (ordinal < count) {
            const currentRow = await get(scope, 'SELECT ordinal, schema_version, payload FROM messages WHERE message_key = ?', [messageKeyOf(sessionId, asText(message.id as SqlValue | undefined, 'message.id'))])
            if (currentRow === undefined || asInteger(currentRow.ordinal, 'messages.ordinal') !== ordinal) throw new StorageIntegrityError('消息顺序已变化')
            assertSupportedSchemaVersion('messages', asInteger(currentRow.schema_version, 'messages.schema_version'))
            const current = parseJsonObject(asText(currentRow.payload, 'messages.payload'), `消息 ${String(message.id)}`)
            if (message.id === replyId) {
              await writeMessage(scope, sessionId, ordinal, { ...message, parentId: current.parentId, selectedChildId: current.selectedChildId }, referenced)
            } else {
              current.selectedChildId = message.selectedChildId
              deferredSelections.push({
                messageKey: messageKeyOf(sessionId, asText(message.id as SqlValue | undefined, 'message.id')),
                selectedChildId: typeof message.selectedChildId === 'string' ? message.selectedChildId : null,
                payload: current,
              })
            }
          } else {
            await writeMessage(scope, sessionId, ordinal, message, referenced)
          }
        }
        for (const selection of deferredSelections) {
          await run(scope, 'UPDATE messages SET selected_child_id = ?, payload = ? WHERE message_key = ?', [
            selection.selectedChildId, jsonText(selection.payload), selection.messageKey,
          ])
        }
      })
      return
    }
    await guardedTransaction(undefined, async (scope) => {
      const stored = await get(scope, 'SELECT schema_version, payload, message_count FROM sessions WHERE id = ?', [sessionId])
      if (stored === undefined) {
        throw new StorageIntegrityError('增量落盘时会话或助手回复已不存在')
      }
      assertSupportedSchemaVersion('sessions', asInteger(stored.schema_version, 'sessions.schema_version'))
      const count = asInteger(stored.message_count, 'sessions.message_count')
      const envelope = parseJsonObject(asText(stored.payload, 'sessions.payload'), `会话 ${sessionId}`)
      if (baseline !== undefined) {
        const storedRoot = typeof envelope.rootMessageId === 'string' ? envelope.rootMessageId : null
        const baselineRoot = typeof baseline.rootMessageId === 'string' ? baseline.rootMessageId : null
        if (count !== baseline.messages.length || storedRoot !== baselineRoot) {
          throw new StorageIntegrityError('增量落盘时会话结构已变化')
        }
        envelope.rootMessageId = raw.rootMessageId
        projectHistoryTip(envelope, messages)
      }
      envelope.updatedAt = Math.max(
        asInteger(envelope.updatedAt as SqlValue | undefined, 'sessions.updatedAt'),
        asInteger(raw.updatedAt as SqlValue | undefined, 'sessions.updatedAt'),
      )
      await writeSessionsRow(scope, sessionId, envelope, baseline === undefined ? count : messages.length)
      const referenced = new Map<string, Record<string, unknown>>()
      for (const { ordinal, message } of changed) {
        const id = asText(message.id as SqlValue | undefined, 'messages.id')
        const key = messageKeyOf(sessionId, id)
        const row = await get(scope, 'SELECT ordinal, role, schema_version, payload FROM messages WHERE message_key = ?', [key])
        if (row === undefined ? ordinal < count || baseline === undefined :
          row.role !== message.role || asInteger(row.ordinal, 'messages.ordinal') !== ordinal || ordinal >= count) {
          throw new StorageIntegrityError('增量落盘时会话或助手回复已不存在，或消息位置已变化')
        }
        if (row !== undefined) {
          assertSupportedSchemaVersion('messages', asInteger(row.schema_version, 'messages.schema_version'))
          const current = parseJsonObject(asText(row.payload, 'messages.payload'), `消息 ${id}`)
          if (id === replyId) {
            await writeMessage(scope, sessionId, ordinal, {
              ...message,
              parentId: current.parentId,
              selectedChildId: current.selectedChildId,
            }, referenced)
          } else {
            current.selectedChildId = message.selectedChildId
            await run(scope, 'UPDATE messages SET selected_child_id = ?, payload = ? WHERE message_key = ?', [
              typeof message.selectedChildId === 'string' ? message.selectedChildId : null,
              jsonText(current),
              key,
            ])
          }
        } else {
          await writeMessage(scope, sessionId, ordinal, message, referenced)
        }
      }
    })
  }

  const selectExistingColumnValues = async (
    scope: SqliteTransactionScope,
    table: string,
    column: string,
    keys: readonly string[],
  ): Promise<Set<string>> => {
    const found = new Set<string>()
    if (keys.length === 0) return found
    if (keys.length === 1) {
      const row = await get(scope, `SELECT ${column} FROM ${table} WHERE ${column} = ?`, [keys[0] as string])
      if (row !== undefined && typeof row[column] === 'string') {
        found.add(row[column] as string)
      }
      return found
    }
    if (keys.length > 512) {
      const anyRow = await get(scope, `SELECT ${column} FROM ${table} LIMIT 1`)
      if (anyRow === undefined) {
        return found
      }
    }
    const rows = await queryRowsByInClause(scope, `SELECT ${column} FROM ${table} WHERE ${column}`, keys)
    for (const row of rows) {
      if (typeof row[column] === 'string') {
        found.add(row[column] as string)
      }
    }
    return found
  }

  type PreparedFreshBatch = {
    readonly sessionIds: string[]
    readonly sessionRows: SqlValue[][]
    readonly allMessageKeys: string[]
    readonly messageRows: SqlValue[][]
    readonly blockRows: SqlValue[][]
    readonly attachmentRefRows: SqlValue[][]
    readonly attachmentVersionRows: SqlValue[][]
    readonly referencedMeta: Map<string, Record<string, unknown>>
    readonly messageCounts: number[]
  }

  const prepareFreshBatchRows = (sessions: readonly TSession[], checkKeySeparator: boolean): PreparedFreshBatch => {
    const sessionIds: string[] = []
    const seenSessionIds = new Set<string>()
    const sessionRows: SqlValue[][] = []
    const allMessageKeys: string[] = []
    const seenMessageKeys = new Set<string>()
    const messageRows: SqlValue[][] = []
    const blockRows: SqlValue[][] = []
    const attachmentRefRows: SqlValue[][] = []
    const attachmentVersionRows: SqlValue[][] = []
    const referencedMeta = new Map<string, Record<string, unknown>>()
    const referencedMetaJson = new Map<string, string>()
    const messageCounts: number[] = []

    for (const session of sessions) {
      const raw = session as unknown as Record<string, unknown>
      const sessionId = asText(raw.id as SqlValue | undefined, 'sessions.id')
      if (sessionId.length === 0) {
        throw new StorageIntegrityError('会话 id 不能为空')
      }
      if (seenSessionIds.has(sessionId)) {
        throw new StorageIntegrityError('只增导入拒绝写入现有会话或由会话写入原件')
      }
      seenSessionIds.add(sessionId)
      const rawMessages = raw.messages
      if (!Array.isArray(rawMessages)) {
        throw new StorageIntegrityError(`会话 ${sessionId} 的 messages 不是数组`)
      }
      const messageObjs = rawMessages.map((message, idx) => asObject(message, `会话 ${sessionId} 的第 ${idx} 条消息`))
      const envelope: Record<string, unknown> = { ...raw }
      delete envelope.messages
      projectHistoryTip(envelope, messageObjs)

      const title = asText(envelope.title as SqlValue | undefined, 'sessions.title')
      const createdAt = asInteger(envelope.createdAt as SqlValue | undefined, 'sessions.createdAt')
      const updatedAt = asInteger(envelope.updatedAt as SqlValue | undefined, 'sessions.updatedAt')
      const pinnedCol = pinnedAtColumn(envelope.pinnedAt, 'sessions.pinnedAt')
      const rootMessageId = typeof envelope.rootMessageId === 'string' ? envelope.rootMessageId : null
      const branch = branchColumnsOf(envelope.branchOf)

      sessionIds.push(sessionId)
      messageCounts.push(messageObjs.length)
      sessionRows.push([
        sessionId,
        title,
        createdAt,
        updatedAt,
        pinnedCol,
        rootMessageId,
        branch.sessionId,
        branch.messageId,
        messageObjs.length,
        sessionsVersion,
        jsonText(envelope),
      ])

      for (let ordinal = 0; ordinal < messageObjs.length; ordinal += 1) {
        const message = messageObjs[ordinal] as Record<string, unknown>
        const id = asText(message.id as SqlValue | undefined, `第 ${ordinal} 条消息 id`)
        const role = message.role
        if (role !== 'user' && role !== 'assistant') {
          throw new StorageIntegrityError(`消息 ${id} 的 role=${String(role)}，只支持 user / assistant`)
        }
        if (checkKeySeparator && (sessionId.includes(MESSAGE_KEY_SEPARATOR) || id.includes(MESSAGE_KEY_SEPARATOR))) {
          throw new StorageIntegrityError('导入消息键与本地记录冲突')
        }
        const messageKey = messageKeyOf(sessionId, id)
        if (seenMessageKeys.has(messageKey)) {
          throw new StorageIntegrityError('导入消息键与本地记录冲突')
        }
        seenMessageKeys.add(messageKey)
        allMessageKeys.push(messageKey)

        const msgCreatedAt = asInteger(message.createdAt as SqlValue | undefined, `消息 ${id} 的 createdAt`)
        const parentKey = typeof message.parentId === 'string' ? messageKeyOf(sessionId, message.parentId) : null
        const selectedChildId = typeof message.selectedChildId === 'string' ? message.selectedChildId : null

        let content: string | null = null
        let status: string | null = null
        let blocks: unknown[] = []
        if (role === 'user') {
          content = asText(message.content as SqlValue | undefined, `消息 ${id} 的 content`)
        } else {
          status = asText(message.status as SqlValue | undefined, `消息 ${id} 的 status`)
          if (!Array.isArray(message.blocks)) {
            throw new StorageIntegrityError(`助手消息 ${id} 缺少 blocks 数组`)
          }
          blocks = message.blocks
        }

        const splitField = splitFieldOfRole(role)
        const rest: Record<string, unknown> = {}
        for (const [key, value] of Object.entries(message)) {
          if (key !== splitField) rest[key] = value
        }

        messageRows.push([
          messageKey,
          id,
          sessionId,
          ordinal,
          role,
          parentKey,
          selectedChildId,
          msgCreatedAt,
          content,
          status,
          blocks.length,
          messagesVersion,
          jsonText(rest),
        ])

        for (let blockOrdinal = 0; blockOrdinal < blocks.length; blockOrdinal += 1) {
          const block = asObject(blocks[blockOrdinal], `消息 ${id} 的第 ${blockOrdinal} 个内容块`)
          const kind = asText(block.type as SqlValue | undefined, `消息 ${id} 第 ${blockOrdinal} 个块的 type`)
          blockRows.push([messageKey, blockOrdinal, kind, blocksVersion, jsonText(block)])
        }

        if (role === 'user') {
          if (!Array.isArray(message.files)) {
            throw new StorageIntegrityError(`用户消息 ${id} 缺少 files 数组`)
          }
          const filesList = message.files
          for (let fileOrdinal = 0; fileOrdinal < filesList.length; fileOrdinal += 1) {
            const attachment = asObject(filesList[fileOrdinal], `消息 ${id} 的第 ${fileOrdinal} 个附件`)
            const attachmentId = asText(attachment.id as SqlValue | undefined, `消息 ${id} 第 ${fileOrdinal} 个附件 id`)
            const { parserVersion: rawParserVersion, ...metaAttachment } = attachment
            const fileParserVersion = typeof rawParserVersion === 'string' && rawParserVersion !== '' ? rawParserVersion : undefined
            const serialized = jsonText(metaAttachment)
            const prevSerialized = referencedMetaJson.get(attachmentId)
            if (prevSerialized === undefined) {
              referencedMeta.set(attachmentId, metaAttachment)
              referencedMetaJson.set(attachmentId, serialized)
            } else if (prevSerialized !== serialized) {
              throw new StorageIntegrityError(`附件 ${attachmentId} 在同一次保存里出现了不一致的元数据`)
            }
            attachmentRefRows.push([sessionId, messageKey, fileOrdinal, attachmentId])
            if (fileParserVersion !== undefined) {
              attachmentVersionRows.push([messageKey, fileOrdinal, fileParserVersion, attachmentVersionsVersion])
            }
          }
        }
      }
    }
    return {
      sessionIds,
      sessionRows,
      allMessageKeys,
      messageRows,
      blockRows,
      attachmentRefRows,
      attachmentVersionRows,
      referencedMeta,
      messageCounts,
    }
  }

  const flushPreparedFreshBatch = async (scope: SqliteTransactionScope, batch: PreparedFreshBatch): Promise<void> => {
    await runMultiRowInsert(
      scope,
      'INSERT INTO sessions (id, title, created_at, updated_at, pinned_at, root_message_id, branch_of_session_id, branch_of_message_id, message_count, schema_version, payload) VALUES',
      11,
      batch.sessionRows,
    )
    await runMultiRowInsert(
      scope,
      'INSERT INTO messages (message_key, id, session_id, ordinal, role, parent_key, selected_child_id, created_at, content, status, blocks_count, schema_version, payload) VALUES',
      13,
      batch.messageRows,
    )
    await runMultiRowInsert(
      scope,
      'INSERT INTO message_blocks (message_key, ordinal, kind, schema_version, payload) VALUES',
      5,
      batch.blockRows,
    )
    await runMultiRowInsert(
      scope,
      'INSERT INTO message_attachments (session_id, message_key, ordinal, attachment_id) VALUES',
      4,
      batch.attachmentRefRows,
    )
    await runMultiRowInsert(
      scope,
      'INSERT INTO message_attachment_versions (message_key, ordinal, parser_version, schema_version) VALUES',
      4,
      batch.attachmentVersionRows,
    )
  }

  const writeAppendSessionsInScope = async (scope: SqliteTransactionScope, sessions: readonly TSession[]): Promise<void> => {
    if (sessions.length === 0) return
    const batch = prepareFreshBatchRows(sessions, true)
    const existingSessions = await selectExistingColumnValues(scope, 'sessions', 'id', batch.sessionIds)
    if (existingSessions.size > 0) {
      throw new StorageIntegrityError('只增导入拒绝写入现有会话或由会话写入原件')
    }
    if (batch.allMessageKeys.length > 0) {
      for (const table of ['messages', 'message_blocks', 'message_attachments', 'message_attachment_versions'] as const) {
        const hit = await selectExistingColumnValues(scope, table, 'message_key', batch.allMessageKeys)
        if (hit.size > 0) {
          throw new StorageIntegrityError('导入消息键与本地记录冲突')
        }
      }
    }
    if (batch.referencedMeta.size > 0) {
      const refIds = [...batch.referencedMeta.keys()]
      const existingMeta = await selectExistingColumnValues(scope, 'attachment_meta', 'id', refIds)
      if (existingMeta.size < refIds.length) {
        throw new StorageIntegrityError('导入消息引用了未经登记的附件')
      }
    }
    await flushPreparedFreshBatch(scope, batch)
    if (options.onSaveProgress !== undefined && sessions.length === 1) {
      const count = batch.messageCounts[0] ?? 0
      if (count > 0) {
        await options.onSaveProgress(count, count)
      }
    }
  }

  const writeOverwriteSessionInScope = async (
    scope: SqliteTransactionScope,
    sessionId: string,
    rawMessages: readonly unknown[],
    envelope: Record<string, unknown>,
    files: readonly StoredFile[],
  ): Promise<void> => {
    const provided = await readProvidedFiles(files)
    const publishedFiles = new Map<string, PublishedFileObject>()
    for (const [attachmentId, payload] of provided.entries()) {
      publishedFiles.set(
        attachmentId,
        await publishFileObject(payload.bytes, hasher, objects, `附件 ${attachmentId} 的原件`),
      )
    }

    const existing = await get(scope, 'SELECT schema_version FROM sessions WHERE id = ?', [sessionId])
    if (existing !== undefined) {
      assertSupportedSchemaVersion('sessions', asInteger(existing.schema_version, 'sessions.schema_version'))
    }
    const previousRefs = await collectReferencedIds(scope, sessionId)
    const referenced = new Map<string, Record<string, unknown>>()

    await prepareMessageOrdinals(scope, sessionId, rawMessages)
    await writeSessionsRow(scope, sessionId, envelope, rawMessages.length)
    for (let ordinal = 0; ordinal < rawMessages.length; ordinal += 1) {
      const message = asObject(rawMessages[ordinal], `会话 ${sessionId} 的第 ${ordinal} 条消息`)
      await writeMessage(scope, sessionId, ordinal, message, referenced)
      if (options.onSaveProgress !== undefined) {
        await options.onSaveProgress(ordinal + 1, rawMessages.length)
      }
    }

    for (const attachmentId of referenced.keys()) {
      const payload = provided.get(attachmentId)
      if (payload !== undefined) {
        const published = publishedFiles.get(attachmentId)
        if (published === undefined) {
          throw new StorageIntegrityError(`附件 ${attachmentId} 没有落盘结果（saveSession 内部状态不一致）`)
        }
        await writeFileObject(scope, attachmentId, payload, published)
      }
    }
    for (const attachmentId of provided.keys()) {
      if (referenced.has(attachmentId)) {
        continue
      }
      const meta = await get(scope, 'SELECT id FROM attachment_meta WHERE id = ?', [attachmentId])
      if (meta === undefined) {
        throw new StorageIntegrityError(
          `附件 ${attachmentId} 传了字节但会话里没有引用它，且库里没有元数据行（无法建立 file_objects 外键）`,
        )
      }
      const payload = provided.get(attachmentId)
      if (payload !== undefined) {
        const published = publishedFiles.get(attachmentId)
        if (published === undefined) {
          throw new StorageIntegrityError(`附件 ${attachmentId} 没有落盘结果（saveSession 内部状态不一致）`)
        }
        await writeFileObject(scope, attachmentId, payload, published)
      }
    }

    await dropUnreferencedAttachments(scope, previousRefs, new Set(referenced.keys()))
  }

  const saveSession = async (
    session: TSession,
    filesOrGuard: readonly StoredFile[] | (() => boolean) = [],
    guard?: () => boolean,
  ): Promise<void> => {
    const files = typeof filesOrGuard === 'function' ? [] : filesOrGuard
    const effectiveGuard = typeof filesOrGuard === 'function' ? (guard ?? filesOrGuard) : guard
    const raw = session as unknown as Record<string, unknown>
    const sessionId = asText(raw.id as SqlValue | undefined, 'sessions.id')
    if (sessionId.length === 0) {
      throw new StorageIntegrityError('会话 id 不能为空')
    }
    const rawMessages = raw.messages
    if (!Array.isArray(rawMessages)) {
      throw new StorageIntegrityError(`会话 ${sessionId} 的 messages 不是数组`)
    }
    const envelope: Record<string, unknown> = { ...raw }
    delete envelope.messages
    projectHistoryTip(envelope, rawMessages.map((message) => asObject(message, `会话 ${sessionId} 的消息`)))

    await guardedTransaction(effectiveGuard, async (scope) => {
      if (options.appendOnly === true) {
        if (files.length !== 0) {
          throw new StorageIntegrityError('只增导入拒绝写入现有会话或由会话写入原件')
        }
        await writeAppendSessionsInScope(scope, [session])
        return
      }
      await writeOverwriteSessionInScope(scope, sessionId, rawMessages, envelope, files)
    })
  }

  const upsertAttachmentMetaBatchInScope = async (
    scope: SqliteTransactionScope,
    referencedMeta: ReadonlyMap<string, Record<string, unknown>>,
  ): Promise<void> => {
    if (referencedMeta.size === 0) return
    const ids = [...referencedMeta.keys()]
    const existingRows = await loadByKeys(scope, 'SELECT id, payload FROM attachment_meta WHERE id', ids)
    const existingPayloadById = new Map<string, SqlValue | undefined>(
      existingRows.map((row) => [asText(row.id, 'attachment_meta.id'), row.payload]),
    )
    const insertRows: SqlValue[][] = []
    for (const [attachmentId, attachment] of referencedMeta.entries()) {
      const name = typeof attachment.name === 'string' ? attachment.name : ''
      const size = typeof attachment.size === 'number' && attachment.size >= 0 ? attachment.size : 0
      const isImage = attachment.isImage === true ? 1 : 0
      const mimeType = typeof attachment.mimeType === 'string' ? attachment.mimeType : ''
      const serverId = typeof attachment.serverId === 'string' ? attachment.serverId : null
      const hasExisting = existingPayloadById.has(attachmentId)
      const carriedSha256 = hasExisting ? registeredSha256Of(existingPayloadById.get(attachmentId)) : undefined
      const payload = jsonText(
        carriedSha256 !== undefined && typeof attachment.sha256 !== 'string'
          ? { ...attachment, sha256: carriedSha256 }
          : attachment,
      )
      if (!hasExisting) {
        insertRows.push([attachmentId, name, size, isImage, mimeType, serverId, attachmentsVersion, payload])
      } else {
        await run(
          scope,
          `UPDATE attachment_meta
              SET name = ?, size = ?, is_image = ?, mime_type = ?, server_id = ?, schema_version = ?, payload = ?
            WHERE id = ?`,
          [name, size, isImage, mimeType, serverId, attachmentsVersion, payload, attachmentId],
        )
      }
    }
    if (insertRows.length > 0) {
      await runMultiRowInsert(
        scope,
        'INSERT INTO attachment_meta (id, name, size, is_image, mime_type, server_id, schema_version, payload) VALUES',
        8,
        insertRows,
      )
    }
  }

  const saveSessionsBatch = async (sessions: readonly TSession[]): Promise<void> => {
    if (sessions.length === 0) return
    await runInTransaction(driver, async (scope) => {
      if (options.appendOnly === true) {
        await writeAppendSessionsInScope(scope, sessions)
        return
      }
      const candidateIds: string[] = []
      const seenInBatch = new Set<string>()
      const duplicateInBatch = new Set<string>()
      for (const session of sessions) {
        const raw = session as unknown as Record<string, unknown>
        const sid = asText(raw.id as SqlValue | undefined, 'sessions.id')
        if (sid.length === 0) throw new StorageIntegrityError('会话 id 不能为空')
        if (seenInBatch.has(sid)) duplicateInBatch.add(sid)
        else {
          seenInBatch.add(sid)
          candidateIds.push(sid)
        }
      }
      const existingInSessions = await selectExistingColumnValues(scope, 'sessions', 'id', candidateIds)
      const existingInMessages = await selectExistingColumnValues(scope, 'messages', 'session_id', candidateIds)
      const existingInRefs = await selectExistingColumnValues(scope, 'message_attachments', 'session_id', candidateIds)
      const freshCandidates: TSession[] = []
      const overwriteCandidates: TSession[] = []
      for (const session of sessions) {
        const raw = session as unknown as Record<string, unknown>
        const sid = raw.id as string
        const msgs = raw.messages
        const hasUniqueMsgIds =
          Array.isArray(msgs) &&
          new Set(
            msgs
              .map((m) => (typeof m === 'object' && m !== null ? (m as Record<string, unknown>).id : undefined))
              .filter((mid): mid is string => typeof mid === 'string' && mid.length > 0),
          ).size === msgs.length
        if (
          hasUniqueMsgIds &&
          !duplicateInBatch.has(sid) &&
          !existingInSessions.has(sid) &&
          !existingInMessages.has(sid) &&
          !existingInRefs.has(sid)
        ) {
          freshCandidates.push(session)
        } else {
          overwriteCandidates.push(session)
        }
      }
      if (freshCandidates.length > 0) {
        const batch = prepareFreshBatchRows(freshCandidates, false)
        await upsertAttachmentMetaBatchInScope(scope, batch.referencedMeta)
        await flushPreparedFreshBatch(scope, batch)
      }
      for (const session of overwriteCandidates) {
        const raw = session as unknown as Record<string, unknown>
        const sessionId = asText(raw.id as SqlValue | undefined, 'sessions.id')
        const rawMessages = raw.messages
        if (!Array.isArray(rawMessages)) {
          throw new StorageIntegrityError(`会话 ${sessionId} 的 messages 不是数组`)
        }
        const envelope: Record<string, unknown> = { ...raw }
        delete envelope.messages
        projectHistoryTip(envelope, rawMessages.map((message) => asObject(message, `会话 ${sessionId} 的消息`)))
        await writeOverwriteSessionInScope(scope, sessionId, rawMessages, envelope, [])
      }
    })
  }

  /**
   * pin / rename 只动 `sessions` 一行，但**必须同时改 `payload`**：
   * payload 才是读出来给调用方的那份真相，只改列会让 `loadSession` 把旧标题/旧置顶读回来。
   */
  const mutateEnvelope = async (
    scope: SqliteTransactionScope,
    sessionId: string,
    mutate: (envelope: Record<string, unknown>) => void,
  ): Promise<void> => {
    const row = await get(scope, 'SELECT schema_version, payload FROM sessions WHERE id = ?', [sessionId])
    if (row === undefined) {
      // pin/rename 不存在的会话：静默忽略（合同 PIN-MISSING / RENAME-MISSING；不凭空造行）。
      return
    }
    assertSupportedSchemaVersion('sessions', asInteger(row.schema_version, 'sessions.schema_version'))
    const envelope = parseJsonObject(asText(row.payload, 'sessions.payload'), `会话 ${sessionId}`)
    mutate(envelope)
    const title = asText(envelope.title as SqlValue | undefined, 'sessions.title')
    const pinnedAt = envelope.pinnedAt
    await run(scope, 'UPDATE sessions SET payload = ?, title = ?, pinned_at = ? WHERE id = ?', [
      jsonText(envelope),
      title,
      pinnedAtColumn(pinnedAt, `会话 ${sessionId} 的 pinnedAt`),
      sessionId,
    ])
  }

  const pinSession = async (id: string, pinnedAt: number | undefined): Promise<void> => {
    await runInTransaction(driver, async (scope) => {
      await mutateEnvelope(scope, id, (envelope) => {
        if (pinnedAt === undefined) {
          delete envelope.pinnedAt
          return
        }
        envelope.pinnedAt = pinnedAt
      })
    })
  }

  const renameSession = async (id: string, title: string): Promise<void> => {
    await runInTransaction(driver, async (scope) => {
      await mutateEnvelope(scope, id, (envelope) => {
        // 合同 RENAME 明确「updatedAt 不刷新」：只改标题，其余字段一个都不动。
        envelope.title = title
      })
    })
  }

  /**
   * 原子切分支窄写口：只更新父节点的 `selected_child_id`（或根节点 `root_message_id`）及会话
   * `__activeHistoryTipV1`，不触碰 `sessions.title` / `pinned_at` / `updated_at`，也不重写其余消息。
   */
  const updateSelectedChild = async (
    sessionId: string,
    parentId: string | null,
    childId: string,
    activeTipId: string | null,
  ): Promise<void> => {
    await runInTransaction(driver, async (scope) => {
      const sessionRow = await get(scope, 'SELECT schema_version, payload FROM sessions WHERE id = ?', [sessionId])
      if (sessionRow === undefined) {
        throw new StorageIntegrityError(`切换分支时会话 ${sessionId} 不存在`)
      }
      assertSupportedSchemaVersion('sessions', asInteger(sessionRow.schema_version, 'sessions.schema_version'))
      const envelope = parseJsonObject(asText(sessionRow.payload, 'sessions.payload'), `会话 ${sessionId}`)
      if (parentId !== null) {
        const parentKey = messageKeyOf(sessionId, parentId)
        const parentRow = await get(scope, 'SELECT schema_version, payload FROM messages WHERE message_key = ?', [parentKey])
        if (parentRow === undefined) {
          throw new StorageIntegrityError(`切换分支时父消息 ${parentId} 不存在`)
        }
        assertSupportedSchemaVersion('messages', asInteger(parentRow.schema_version, 'messages.schema_version'))
        const parentPayload = parseJsonObject(asText(parentRow.payload, 'messages.payload'), `消息 ${parentId}`)
        parentPayload.selectedChildId = childId
        await run(scope, 'UPDATE messages SET selected_child_id = ?, payload = ? WHERE message_key = ?', [
          childId,
          jsonText(parentPayload),
          parentKey,
        ])
      } else {
        envelope.rootMessageId = childId
      }
      if (activeTipId === null) {
        delete envelope[historyTipField]
      } else {
        envelope[historyTipField] = activeTipId
      }
      const rootMessageId = typeof envelope.rootMessageId === 'string' ? envelope.rootMessageId : null
      await run(scope, 'UPDATE sessions SET payload = ?, root_message_id = ? WHERE id = ?', [
        jsonText(envelope),
        rootMessageId,
        sessionId,
      ])
    })
  }

  /**
   * 保留草稿里有没有「attachments 列非空、但 JSON 读不懂」的行。
   *
   * 为什么这会话一删就要问一次：`dropUnreferencedAttachments` 只按 `message_attachments` 数引用，
   * **不看草稿**。正常 JSON 下这是现状（本次不改变），但一旦草稿的 `attachments` 是不可解析的字节
   * （损坏、旧版本写坏、手工改过），它的引用集合就**不可知** ——
   * 此时若照旧清附件，就可能删掉草稿仍在引用的 `attachment_meta` / `file_objects`
   * （悬空引用：草稿里还写着它，字节已经没了，读附件必失败）。
   *
   * 口径（窄、失败关闭）：
   *   · 只读：绝不改/删保留草稿；
   *   · 畸形（非空且 JSON 解析失败、或解析出来不是数组）⇒ 返回 `true`，本轮**跳过**候选附件清理
   *     （宁可留下孤儿字节等 GC，也不制造悬空引用）；
   *   · 空串 / `[]` / `null` / 合法数组 ⇒ 跟现状一致（本函数不参与“保引用”判定）；
   *   · 本会话自己的草稿不参与判定：它们在下面第 ④ 步会整行删掉。
   */
  const hasUnparseableRetainedDraftAttachments = async (
    scope: SqliteTransactionScope,
    deletedSessionId: string,
  ): Promise<boolean> => {
    const rows = await all(scope, 'SELECT session_id, attachments FROM drafts')
    for (const row of rows) {
      const rawSessionId = row.session_id
      if (
        rawSessionId !== null &&
        rawSessionId !== undefined &&
        asText(rawSessionId, 'drafts.session_id') === deletedSessionId
      ) {
        continue
      }
      const raw = row.attachments
      if (typeof raw !== 'string') {
        // 列声明 NOT NULL TEXT；读到别的类型说明这行已经坏了 —— 同样按“引用不可知”处理。
        return true
      }
      const trimmed = raw.trim()
      if (trimmed === '' || trimmed === 'null' || trimmed === '[]') {
        continue
      }
      try {
        const parsed: unknown = JSON.parse(trimmed)
        if (!Array.isArray(parsed)) {
          return true
        }
        if (parsed.length === 0) {
          continue
        }
      } catch {
        return true
      }
    }
    return false
  }

  /**
   * 删会话：**显式按序删子表**，一行都不指望 `ON DELETE CASCADE`。
   *
   * 为什么不能靠级联：`PRAGMA foreign_keys` 是**连接级**属性，而写事务开在一条**新连接**上
   * （expo-sqlite `withExclusiveTransactionAsync` → `useNewConnection: true`），那条连接没跑过
   * 打开阶段的 `PRAGMA foreign_keys = ON`，事务内设置又是 no-op ⇒ 事务里级联根本没触发。
   * 真机上「会话行删了、子行全留下」就是这么来的：消息 / 块 / 附件引用 / 草稿 / 派生记忆全成孤儿。
   *
   * 删序（叶子 → 主干 → 会话行）：`message_blocks` / `message_attachments` 指向 `messages`，
   * 必须先走；`attachment_meta` 由 `dropUnreferencedAttachments` 在最后按引用计数清。
   * 每一步都按 session_id / message_key 过滤，重复执行无副作用（幂等）。
   */
  const deleteSession = async (sessionId: string): Promise<void> => {
    await runInTransaction(driver, async (scope) => {
      const previousRefs = await collectReferencedIds(scope, sessionId)
      // ⓪ 先看保留草稿的引用是否可判定（必须在动任何行之前读：下面第 ④ 步会删本会话的草稿行）。
      //    畸形 ⇒ 本轮跳过第 ⑥ 步的附件清理（失败关闭：宁留孤儿、不造悬空）。
      const draftRefsUnreadable = await hasUnparseableRetainedDraftAttachments(scope, sessionId)
      const messages = await all(scope, 'SELECT message_key FROM messages WHERE session_id = ?', [sessionId])
      for (let offset = 0; offset < messages.length; offset += 256) {
        const keys = messages.slice(offset, offset + 256).map((row) => asText(row.message_key, 'messages.message_key'))
        const placeholders = keys.map(() => '?').join(', ')
        await run(scope, `DELETE FROM message_blocks WHERE message_key IN (${placeholders})`, keys)
        await run(scope, `DELETE FROM message_attachments WHERE message_key IN (${placeholders})`, keys)
        await run(scope, `DELETE FROM message_attachment_versions WHERE message_key IN (${placeholders})`, keys)
      }
      // Include historical attachment rows whose message no longer exists.
      await run(scope, 'DELETE FROM message_attachments WHERE session_id = ?', [sessionId])
      // ③ 主干消息。
      await run(scope, 'DELETE FROM messages WHERE session_id = ?', [sessionId])
      // ④ 其它以 sessions(id) 为父的派生子表：外键 off 时它们同样不会被级联清掉。
      //    t67：清草稿**之前**先记下这些草稿引用的附件 —— 草稿没了，它们就该进候选集，
      //    否则「只被草稿引用的附件」会永远留在库里（该清的没清）。
      const draftRefsOfSession = await draftAttachmentIds(scope, sessionId)
      await run(scope, 'DELETE FROM drafts WHERE session_id = ?', [sessionId])
      await run(scope, 'DELETE FROM session_memory WHERE session_id = ?', [sessionId])
      //    B 类派生（上下文压缩纪元）：`session_compactions.session_id` 同样 `ON DELETE CASCADE`。
      //    #174：以前只靠级联 + 装配层 `dropCompactionDerived` 补；外键 off 的事务连接上，凡是不经装配层的
      //    删会话入口（账号清理 / 恢复撤销 / 直接调仓储）都会留下孤儿纪元，同 id 会话回来时会挂上上一辈的摘要。
      await run(scope, 'DELETE FROM session_compactions WHERE session_id = ?', [sessionId])
      // ⑤ 会话行本身。
      await run(scope, 'DELETE FROM sessions WHERE id = ?', [sessionId])
      // ⑥ 最后清「已经没人引用」的附件（元数据 + 原件行 + 正文行，见 dropUnreferencedAttachments）。
      //    候选集 = 本会话消息引用过的 + 本会话草稿引用过的（草稿行已在 ④ 删除）。
      //    保留草稿的 attachments 读不懂时**整轮跳过**：那些草稿可能仍引用它们，删了就是悬空引用。
      if (!draftRefsUnreadable) {
        await dropUnreferencedAttachments(
          scope,
          new Set([...previousRefs, ...draftRefsOfSession]),
          new Set(),
        )
      }
    })
  }

  const loadFile = async (id: string): Promise<SourcedFileBlob | undefined> => {
    const stored = await readFileObjectBytes(readScope, objects, id)
    if (stored === undefined) {
      return undefined
    }
    // 每次返回新 Blob + 新视图（`readFileObjectBytes` 已复制）：调用方动自己手里那份不影响库/仓里的字节。
    const blob = new Blob([Uint8Array.from(stored.bytes)], { type: stored.mimeType }) as SourcedFileBlob
    // 来源标注（P0-02「返回值上标注来源」）：**非枚举**属性，Blob 的可见形状不变
    // （三方比对 / 深比较看到的仍是同一个 Blob），但用例与诊断能读到 bytes 到底来自哪里。
    Object.defineProperty(blob, 'originalSource', {
      value: stored.source,
      enumerable: false,
      configurable: true,
    })
    return blob
  }

  return {
    loadSessionSummaries: () => loadSessionSummaries(),
    loadStartupSessionSample: (requestedId) => loadSessionSummaries(true, requestedId),
    loadSessionMeta,
    loadInterruptedReplySessionIds,
    searchHistory: createIndexedHistorySearch(driver),
    loadRecentHistoryPage,
    loadSession,
    loadSessionsBatch,
    saveSession,
    saveSessionsBatch,
    saveRoundChanges,
    pinSession,
    updateSelectedChild,
    renameSession,
    deleteSession,
    loadFile,
  }
}

// ───────────────────── v2 第 ② 步：把老行的 bytes 迁进内容寻址仓（P0-02 / S05 生产编排） ─────────────────────

/**
 * **门面**：迁出编排的真源在
 * `./migrateFileObjects.ts`。
 *
 * 为什么真源在包里、门面在这里：编排本身只依赖「驱动端口 + 内容寻址仓端口 + 文件端口 + 保护点端口」，
 * 全是注入的，没有任何业务依赖，也没有平台库 —— 它本来就属于基础设施包。而本文件（根 `src/`）
 * 依赖 `src/services/chat/storage/integrity.ts` 的 `StorageIntegrityError` 类对象（用例用
 * `instanceof` 钉「三方同一个类」），所以**包内不许反向依赖本文件**，两边的错误类型各是各的，
 * 接线由门面这一层做（与本目录 `driver.ts` 的门面方式一致）。
 *
 * 生产入口是 {@link runFileObjectsMigration}（`files` / `protection` 类型必填）；
 * {@link migrateFileObjectsToContentStore} 是**兼容层**的批处理口径（允许不注入这两者），
 * 保留它是为了不改动已有调用方与用例 —— 它内部走的仍是同一份编排，不是第二套实现。
 *
 * 装配层调用位置建议（本切片不改装配文件，只给结论）：
 *   1. `applySqliteSchema(driver)` 之后 —— 建库/加列完成、`file_objects_migration_conflicts` 已在；
 *   2. `createContentAddressedStore({ files, now, hash })` 与 `scopeId` 就绪之后；
 *   3. 也就是与「迁移前的恢复点/快照」同一个启动阶段，早于任何 `createSqliteSessionRepository` 读路径；
 *   4. 拿到返回值后按 `remaining > 0` 决定是否再来一轮，按 `conflicts.length > 0` 出诊断，
 *      并把 `pendingBytesBefore` 作为「兼容窗口还剩多少字节」的监控指标；
 *   5. **不要**在同一次启动里调 {@link approveAndClearLegacyBlobs} —— 那是兼容窗口结束后、带独立审批的独立动作。
 */
import { runFileObjectsMigrationBatch } from './migrateFileObjects.js'

export {
  FILE_OBJECTS_CLEAR_LEGACY_BYTES_ATTEMPT,
  FILE_OBJECTS_MIGRATION_ATTEMPT,
  FILE_OBJECTS_MIGRATION_CHUNK_BYTES,
  FILE_OBJECTS_MIGRATION_STAGES,
  FileObjectsMigrationError,
  approveAndClearLegacyBlobs,
  fileObjectsMigrationStageIndex,
  runFileObjectsMigration,
  runFileObjectsMigrationBatch,
} from './migrateFileObjects.js'

export type {
  ClearLegacyBytesApproval,
  ClearLegacyBytesOptions,
  ClearLegacyBytesResult,
  FileObjectsMigrationConflict,
  FileObjectsMigrationConflictKind,
  FileObjectsMigrationDigestPolicy,
  FileObjectsMigrationErrorCode,
  FileObjectsMigrationOptions,
  FileObjectsMigrationResolution,
  FileObjectsMigrationRun,
  FileObjectsMigrationStage,
  MigrationProtectionPort,
  MigrationProtectionRequest,
  ProductionFileObjectsMigrationOptions,
} from './migrateFileObjects.js'

/**
 * 兼容层的选项形状（**与原实现逐字一致**，已有调用方/用例不用改）。
 *
 * 注意这里刻意**不**暴露 `files` / `protection`：兼容层是「批处理」口径，走一次性字节发布；
 * 需要「临时文件 + 分块回读 + 操作前保护点」的生产路径请调 {@link runFileObjectsMigration}。
 */
export type MigrateFileObjectsOptions = {
  readonly store: ContentAddressedStorePort
  readonly scopeId: string
  /** 摘要算法（一次性口径）。不传则由编排走分块增量实现。 */
  readonly hasher?: (bytes: Uint8Array) => Promise<string>
  readonly now?: () => number
  /** 本批最多迁多少行（默认不限）。被截断时 `remaining > 0`，下次接着跑。 */
  readonly batchLimit?: number
  readonly attemptId?: string
}

/** 兼容层的返回值形状（**与原实现逐字一致**）。 */
export type FileObjectsMigrationResult = {
  readonly attemptId: string
  /** 本批开始时还没迁的行数（`storage_path IS NULL`）。 */
  readonly pendingBefore: number
  readonly migrated: number
  readonly remaining: number
  readonly deduplicated: number
  /** 最后一个**真正迁完**的 attachment_id（journal 上记的就是它，续跑从它的下一行开始）。 */
  readonly lastCompletedStep: string | null
  readonly note: string
}

/**
 * **兼容层批处理**：把 `file_objects.bytes` 里的原件迁进内容寻址仓（一次一批）。
 *
 * 语义与迁移前逐条一致（幂等、可续跑、失败原样抛出、`bytes` 一个字节都不动），
 * 但实现已经不是第二套循环 —— 它调用的是包里那份编排的批处理入口
 * （{@link runFileObjectsMigrationBatch}），所以「摘要重算 / 冲突记录 / 逐字节对账」这些
 * 新增阶段在这里**也照样生效**，不会出现「生产路径修好了、兼容层还是老行为」的裂缝。
 *
 * 幂等（跑第二次不重复迁）：待迁集合就是 `WHERE storage_path IS NULL`，迁完的行天然不在里面，
 * 不需要额外状态；第二次调用 `pendingBefore = 0`、下发 0 次 UPDATE，仓那边也不会多出对象
 * （内容寻址：同内容重复 `putObject` 是去重命中）。
 *
 * 续跑（中途失败不半迁）：任何一行失败 → 该行的 `UPDATE`（以及它的事务）没有提交，
 * 行的 `storage_path` 仍是 NULL；journal 立即记 `failed` + 失败原因 + 最后完成行，然后
 * **把错误原样抛出**（不吞）。下次从 `storage_path IS NULL` 接着跑，从失败那行重新开始。
 *
 * 失败边界如实说明：落盘与回写之间进程被杀，会留下一个**没人引用**的对象（孤儿），
 * 由 GC 的 `sweepUnreferenced`（存活集合 = 主库里仍被引用的 sha256）回收；
 * 绝不会出现「引用还在、对象没有」的反向破损。
 */
export const migrateFileObjectsToContentStore = async (
  driver: SqliteDriverPort,
  options: MigrateFileObjectsOptions,
): Promise<FileObjectsMigrationResult> => {
  const run = await runFileObjectsMigrationBatch(driver, {
    store: options.store,
    scopeId: options.scopeId,
    ...(options.hasher === undefined ? {} : { hasher: options.hasher }),
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.batchLimit === undefined ? {} : { batchLimit: options.batchLimit }),
    ...(options.attemptId === undefined ? {} : { attemptId: options.attemptId }),
  })
  return {
    attemptId: run.attemptId,
    pendingBefore: run.pendingBefore,
    migrated: run.migrated,
    remaining: run.remaining,
    deduplicated: run.deduplicated,
    lastCompletedStep: run.lastCompletedStep,
    note: run.note,
  }
}
