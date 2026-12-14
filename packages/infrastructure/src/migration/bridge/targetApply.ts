/**
 * W17-Lane1：staging → **主库**的搬运（`sessions` / `messages` / `file_objects` / …）。
 *
 * 为什么需要这一层：`stageSnapshot` 只把旧行写进 staging，`commitStaging` 只写 `committed_at`
 * 见证人。全仓原先**没有任何代码**把 staging 行写进主库 —— 于是「接上 runBridgeMigration」
 * 会得到一个最坏的结果：应用报「迁移成功」进主界面，主库里一条会话都没有。
 *
 * 三条硬口径（对应任务书四条硬性要求）：
 *  1. **原子**：全部写入在**一个** `driver.transaction` 里。任何一行搬不过去 → 整体回滚，
 *     主库回到「一条都没写」的状态（不是「写了一半」）；旧 IDB 一个字节都没动，仍然原样可读。
 *  2. **幂等**：全部按主键 upsert（会话 `id`、消息 `message_key`、附件 `attachment_id`、
 *     `(attachment_id, parser_version)`、`(session_id, memory_key)`、`app_assets.key`），
 *     派生行（`message_blocks` / `message_attachments`）按消息先删后写。重放不产生重复行。
 *  3. **不完整即失败**：字段形状对不上、附件字节缺失、记忆行指向不存在的会话……
 *     一律抛 {@link BridgeApplyError} 并**指名道姓**（表 + 字段 + 记录），绝不跳过坏行报成功。
 *     `settings` 不进主库，是**唯一**的显式例外（理由见 {@link SETTINGS_NOT_APPLIED_REASON}）。
 *
 * 两个必须处理的形状差异（前一位调查者点名的第 1、3 条）：
 *  · **拆表**：旧 IDB 的 `sessions` 一个 store 里塞着整份会话对象（消息在 `messages` 数组里），
 *    主库拆成 `sessions` + `messages` + `message_blocks` + `message_attachments`。
 *    这里按 `repository.saveSession` 的**同一套投影**落库（`sessions.payload` = 会话减 messages，
 *    `messages.payload` = 消息减 `blocks`（助手）/ `files`（用户）），于是 `loadSession` 读出
 *    来的对象与旧壳里那份逐字段相同。
 *  · **`message_key` 的分隔符**：旧库里没有这个键（消息挂在会话下面）；主库的主键是
 *    `session_id + U+001F + message_id`。分隔符写错一个字节，父子外键与块/附件就全部挂空，
 *    而条数看起来是对的 —— 所以这里把分隔符钉成常量，并用「读回主库」的用例反过来验它
 *    （读路径自己按 `\u001f` 拼键，拼错了就读不出块）。
 */
import {
  LEGACY_BYTES_PLACEHOLDER,
  publishFileObject,
  writeFileObjectRow,
  type ContentStoreBinding,
} from '../../storage/sqlite/repository.js'
import { tableSchemaVersion } from '../../storage/sqlite/dbSchema.js'
import type { SqlParams, SqlValue, SqliteDriverPort } from '../../storage/sqlite/driver.js'
import { binaryRefOf } from './bytes.js'
import {
  chunksOf,
  createScopeStatements,
  runMultiRowInsert,
  selectExistingIds,
  SQL_BIND_BATCH_LIMIT,
  type ScopeStatements,
} from './preparedStatements.js'
import type { StagingPort } from './ports.js'
import { STAGING_META_KEYS, type LegacyRow, type TargetApplyResult } from './types.js'

/**
 * 主库侧消息代理主键的分隔符：`\u001f`（U+001F，Unit Separator）。
 *
 * **必须**与 `storage/sqlite/repository.ts` 的 `MESSAGE_KEY_SEPARATOR` 逐字相同 ——
 * 两份实现各写一次是刻意的（那份是私有常量、且那边不许改动），代价是这里必须有一条
 * 「写进去 → 用仓储读出来」的用例来钉住两者的等价性，而不是靠人眼比对两个常量。
 */
export const MESSAGE_KEY_SEPARATOR = '\u001f'

/** 旧库 → 主库的消息主键。 */
export const messageKeyOf = (sessionId: string, messageId: string): string =>
  `${sessionId}${MESSAGE_KEY_SEPARATOR}${messageId}`

/**
 * `settings` 不进主库的**显式**理由（不是遗漏，是有意为之）。
 *
 * 旧壳的设置键（`chat-demo:locale` …）在新壳里**仍按同一批键从 localStorage 读**
 * （`src/services/settings.ts` 的 `KEYS` 就是这些字面量，同 origin 天然可读），所以设置
 * 不需要搬运就已经生效；而主库 `settings` 表由设置适配器按它自己的键/值注册表写入，
 * 把旧键硬塞进去等于给适配器喂一批它不认识的键 —— 那会污染设置表。
 * 旧设置的**原始条目与语义**仍在 staging（`settings` 表）里逐条留证，并由对账项
 * `settings-semantics` 比对，所以也谈不上「静默丢弃」。
 */
export const SETTINGS_NOT_APPLIED_REASON =
  'settings 由新壳按同一批 chat-demo:* 键从 localStorage 直接读，不进主库 settings 表（见 SETTINGS_NOT_APPLIED_REASON）'

/**
 * 搬不动的行 → 显式失败。
 *
 * `table` / `field` / `rowId` 三个字段是给救援流程与人工定位用的：光说「迁移失败」等于让用户
 * 自己猜哪条数据坏了，而这正是「跳过坏行报成功」的另一面。
 */
export class BridgeApplyError extends Error {
  readonly table: string
  readonly field: string
  readonly rowId: string
  readonly reason: string

  constructor(input: { table: string; field: string; rowId: string; reason: string }) {
    super(`旧数据无法无损映射：${input.table}.${input.field}（记录 ${input.rowId}）— ${input.reason}`)
    this.name = 'BridgeApplyError'
    this.table = input.table
    this.field = input.field
    this.rowId = input.rowId
    this.reason = input.reason
  }
}

import { STAGING_META_TABLE } from './sqliteStaging.js'
export const STAGED_TARGET_WITNESS = 'staged_target_witness_v1'
export type StagedTargetBinaryWitness = readonly [kind: 'asset' | 'vector', key: string, detail: string, sha256: string]

export type TargetApplyDeps = {
  readonly stagedWitnessFingerprint?: string
  readonly driver: SqliteDriverPort
  readonly staging: StagingPort
  /** 校验摘要用（staging 里的原件字节必须与导出时登记的 sha256 一致）。 */
  readonly checksum: { sha256(bytes: Uint8Array): Promise<string> }
  /** 写入 `created_at` / `updated_at` 的时钟。 */
  readonly now: () => number
  /** Live-library imports may reference an existing attachment, but must not rewrite it. */
  readonly preserveExisting?: boolean
  readonly onSessionApplied?: (processedSessions: number, totalSessions: number) => void
  /** 内容寻址原件仓绑定：非封存通道（如自动备份恢复、直读迁移）直接把原件发布进 CAS 并落 storage_path。 */
  readonly objects?: ContentStoreBinding
  /** Opt-in sealed source paths in the content store's FilePort namespace. */
  readonly stagedObjects?: {
    readonly store: Pick<import('@jingluo/contracts/files').ContentAddressedStorePort, 'putObject' | 'verifyObject'>
    readonly scopeId: string
    logicalPathOf(fileId: string): Promise<string | undefined>
  }
}

// 类型下沉到契约层（`types.ts`）：端口层的 `TargetApplier` 要拿它当返回类型，
// 留在这里会形成 `ports ↔ targetApply` 的双向边。这里只转出，外部 import 路径不变。
export type { TargetApplyResult } from './types.js'

// ───────────────────────────── 字段读取与失败 ─────────────────────────────

/**
 * 搬不动 ⇒ 抛。写成**函数声明**而不是箭头函数常量是刻意的：TypeScript 只对返回 `never` 的
 * 函数声明做控制流收窄，`if (!guard(x)) fail(...)` 之后 `x` 才是收窄后的类型 —— 用箭头常量时
 * `descriptor.sha256` 之类的后续访问会被判成 `unknown`。
 */
function fail(table: string, field: string, rowId: string, reason: string): never {
  throw new BridgeApplyError({ table, field, rowId, reason })
}

const asRow = (value: unknown, table: string, rowId: string): LegacyRow => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return fail(table, '<row>', rowId, `行不是对象（实际 ${Array.isArray(value) ? 'array' : typeof value}）`)
  }
  return value as LegacyRow
}

const rowIdOf = (row: LegacyRow, field: string): string => {
  const raw = row[field]
  return typeof raw === 'string' && raw.length > 0 ? raw : `<缺少 ${field}>`
}

const requireText = (row: LegacyRow, field: string, table: string): string => {
  const value = row[field]
  if (typeof value !== 'string') {
    return fail(table, field, rowIdOf(row, 'id') === '<缺少 id>' ? '<未知>' : rowIdOf(row, 'id'), `期望 TEXT，实际 ${typeof value}`)
  }
  return value
}

const requireTimestamp = (row: LegacyRow, field: string, table: string, rowId: string): number => {
  const value = row[field]
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    return fail(table, field, rowId, `期望非负整数毫秒，实际 ${typeof value}（${String(value)}）`)
  }
  return value
}

const optionalText = (row: LegacyRow, field: string): string | null => {
  const value = row[field]
  return typeof value === 'string' ? value : null
}

const optionalNonNegativeInteger = (row: LegacyRow, field: string): number | null => {
  const value = row[field]
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null
}

const textOf = (value: unknown): string | null => (typeof value === 'string' ? value : null)

const integerOf = (value: unknown): number | null =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null

/** 二进制描述（`{__blob, size, type, sha256}`，见 `migration/canonical.ts` 的 `binaryDescriptorOf`）。 */
const isBinaryDescriptor = (value: unknown): value is { __blob: true; size: number; type: string; sha256: string } =>
  typeof value === 'object' &&
  value !== null &&
  (value as { __blob?: unknown }).__blob === true &&
  typeof (value as { sha256?: unknown }).sha256 === 'string'

/** 一行里是否还挂着没有落点的二进制描述（除 `files.blob` 与 `appAssets.blob` 这两条已接线通道）。 */
const unmappedBinaryFieldOf = (row: LegacyRow): string | null => {
  for (const [field, value] of Object.entries(row)) {
    if (isBinaryDescriptor(value)) {
      return field
    }
  }
  return null
}

// ───────────────────────────── 行投影（与仓储同形） ─────────────────────────────

/** 会话 payload = 会话对象减 `messages`（`repository.saveSession` 的同一投影）。 */
const sessionEnvelopeOf = (session: LegacyRow): LegacyRow => {
  const envelope: LegacyRow = {}
  for (const [key, value] of Object.entries(session)) {
    if (key === 'messages') {
      continue
    }
    envelope[key] = value
  }
  return envelope
}

/** 消息 payload = 消息对象减掉被拆表的那个字段。 */
const messageEnvelopeOf = (message: LegacyRow, splitField: string | null): LegacyRow => {
  const envelope: LegacyRow = {}
  for (const [key, value] of Object.entries(message)) {
    if (splitField !== null && key === splitField) {
      continue
    }
    envelope[key] = value
  }
  return envelope
}

const splitFieldOfRole = (role: string): 'blocks' | 'files' => (role === 'assistant' ? 'blocks' : 'files')

const jsonOf = (value: unknown): string => JSON.stringify(value)

/** 分支来源 → 两列（`branchOf = { sessionId, messageId }`，`messageId` 可为 null）。 */
const branchColumnsOf = (value: unknown, sessionId: string): { sessionId: string | null; messageId: string | null } => {
  if (value === undefined || value === null) {
    return { sessionId: null, messageId: null }
  }
  if (typeof value !== 'object' || Array.isArray(value)) {
    return fail('sessions', 'branchOf', sessionId, `期望对象或 null，实际 ${typeof value}`)
  }
  const branch = value as LegacyRow
  const branchSessionId = branch.sessionId
  if (typeof branchSessionId !== 'string' || branchSessionId.length === 0) {
    return fail('sessions', 'branchOf.sessionId', sessionId, `期望非空 TEXT，实际 ${typeof branchSessionId}`)
  }
  const branchMessageId = branch.messageId
  if (branchMessageId === undefined || branchMessageId === null) {
    return { sessionId: branchSessionId, messageId: null }
  }
  if (typeof branchMessageId !== 'string') {
    return fail('sessions', 'branchOf.messageId', sessionId, `期望 TEXT 或 null，实际 ${typeof branchMessageId}`)
  }
  return { sessionId: branchSessionId, messageId: branchMessageId }
}

// ───────────────────────────── 搬运本体 ─────────────────────────────

/**
 * 事务内的执行面（见 `preparedStatements.ts`）。
 *
 * 保留「三个薄封装 + 每个写入点原样写自己的 SQL」这个形状是刻意的：同一句 SQL 只 prepare 一次，
 * SQL 文本、参数顺序、语句先后一律不动 —— 行为差异只剩往返次数变少。
 */
const all = async (db: ScopeStatements, sql: string, params: SqlParams = []) => db.all(sql, params)

const get = async (db: ScopeStatements, sql: string, params: SqlParams = []) => db.get(sql, params)

const run = async (db: ScopeStatements, sql: string, params: SqlParams = []) => {
  await db.run(sql, params)
}

const HISTORY_TIP_FIELD = '__activeHistoryTipV1'

const stampHistoryTip = (envelope: LegacyRow, messages: readonly LegacyRow[]): LegacyRow => {
  const byId = new Map<string, LegacyRow>()
  for (const message of messages) {
    if (typeof message.id === 'string' && message.id.length > 0) {
      byId.set(message.id, message)
    }
  }
  if (byId.size !== messages.length) {
    delete envelope[HISTORY_TIP_FIELD]
    return envelope
  }
  let id = envelope.rootMessageId
  let parent: unknown = null
  delete envelope[HISTORY_TIP_FIELD]
  if (id === null && messages.length === 0) {
    envelope[HISTORY_TIP_FIELD] = null
    return envelope
  }
  while (typeof id === 'string' && id.length > 0) {
    const message = byId.get(id)
    if (message === undefined || (message.parentId ?? null) !== parent) return envelope
    byId.delete(id)
    parent = id
    id = message.selectedChildId
  }
  if (parent !== null && (id === undefined || id === null)) {
    envelope[HISTORY_TIP_FIELD] = parent
  }
  return envelope
}

/** 会话、消息、块、附件引用的主键集合（供记忆/正文行的前置校验用）。 */
type Written = {
  readonly sessionIds: Set<string>
  readonly attachmentIds: Set<string>
}

const stagedEntries = async function* (staging: StagingPort, table: string): AsyncIterable<[number, LegacyRow]> {
  const rows = staging.iterateRows?.(table) ?? await staging.readAll(table)
  let index = 0
  for await (const row of rows) {
    yield [index, row]
    index += 1
  }
}

export const applyStagedToTarget = async (deps: TargetApplyDeps): Promise<TargetApplyResult> => {
  const staging = deps.staging
  const attachmentsStore = await staging.readAll('legacy_attachments')
  // 桥自己的附件账（`{id, origin, sha256, bytes}`）：字节搬运的唯一清单。
  const ledger = await staging.readAll('attachments')
  const settingsRows = await staging.readAll('settings')

  /**
   * `sha256 → 该摘要下的附件账行`：事务外一次分组。
   *
   * ⑤ 每行解析全文都要在 `attachmentsStore` 里筛一次同摘要的行，那是
   * `O(文本行 × 附件数)` 的纯 CPU 扫描；而 `attachmentsStore` 是事务**开始之前**就已经
   * 整表读齐的常量数组。改成一次分组后判定逐字相同（同一摘要下保持原数组顺序，
   * sha256 不是字符串的行原本也不可能等于一个字符串，仍然不进任何桶）。
   */
  const attachmentsBySha = new Map<string, LegacyRow[]>()
  for (const meta of attachmentsStore) {
    const sha = textOf(meta.sha256)
    if (sha === null || sha.length === 0) {
      continue
    }
    const bucket = attachmentsBySha.get(sha)
    if (bucket === undefined) {
      attachmentsBySha.set(sha, [meta])
    } else {
      bucket.push(meta)
    }
  }

  /**
   * ③ 的行校验 + 收集：只依赖 staging 内容（`attachmentsStore` 已在上面读齐），
   * 所以挪到事务外做。事务里只剩「哪些 id 在主库已有」这个真正的目标库问题。
   */
  const attachmentMetaRows: { readonly row: LegacyRow; readonly id: string }[] = []
  for (const [index, attachment] of attachmentsStore.entries()) {
    const row = asRow(attachment, 'attachments', `attachments#${index}`)
    const id = textOf(row.id)
    if (id === null || id.length === 0) {
      fail('attachments', 'id', `attachments#${index}`, `期望非空 TEXT，实际 ${typeof row.id}`)
    }
    attachmentMetaRows.push({ row, id: id ?? '' })
  }

  const ledgerById = new Map<string, LegacyRow>()
  for (const row of ledger) {
    const id = textOf(row.id)
    if (id !== null) {
      ledgerById.set(id, row)
    }
  }

  const sessionVersions = {
    sessions: tableSchemaVersion('sessions'),
    messages: tableSchemaVersion('messages'),
    blocks: tableSchemaVersion('message_blocks'),
    attachments: tableSchemaVersion('attachment_meta'),
    texts: tableSchemaVersion('attachment_texts'),
    memory: tableSchemaVersion('session_memory'),
    assets: tableSchemaVersion('app_assets'),
  }

  const result: {
    sessions: number
    messages: number
    blocks: number
    messageAttachments: number
    attachmentMeta: number
    fileObjects: number
    attachmentTexts: number
    memoryRows: number
    appAssets: number
  } = {
    sessions: 0,
    messages: 0,
    blocks: 0,
    messageAttachments: 0,
    attachmentMeta: 0,
    fileObjects: 0,
    attachmentTexts: 0,
    memoryRows: 0,
    appAssets: 0,
  }

  const written: Written = { sessionIds: new Set(), attachmentIds: new Set() }
  /** 消息里引用到的附件元数据（先写它，`message_attachments` 的外键才立得住）。 */
  const referencedMeta = new Map<string, LegacyRow>()

  const totalStagedSessions = deps.onSessionApplied !== undefined
    ? await staging.count('sessions').catch(() => 0)
    : 0
  const EMPTY_KEY_SET: ReadonlySet<string> = new Set<string>()
  const binaryWitness: StagedTargetBinaryWitness[] = []
  await deps.driver.transaction(async (scope) => {
    // 句柄按 SQL 文本复用，生命周期 = 本次事务（理由见 `preparedStatements.ts` 文件头）。
    const db = createScopeStatements(scope)
    // 空目标库快速通道：首启升级时四张核心表均为空，免除每会话/每消息的重复存在性探测与派生行空删。
    const targetInitiallyEmpty =
      (await get(db, 'SELECT id FROM sessions LIMIT 1')) === undefined &&
      (await get(db, 'SELECT message_key FROM messages LIMIT 1')) === undefined &&
      (await get(db, 'SELECT id FROM attachment_meta LIMIT 1')) === undefined &&
      (await get(db, 'SELECT attachment_id FROM file_objects LIMIT 1')) === undefined
    /**
     * 本事务里的两本「已问过」小账：`attachment_meta` 的存在性和 `sha256 → 附件 id` 的回落查询。
     *
     * 两者都在 ⑤ 被**跨行重复**问到（同一份文档被添加两次是正常数据，同一摘要也常挂多行文本），
     * 而这两张表在 ④ 之后到事务结束**不再变化**（`attachment_meta` 只在 ③④ 通过
     * `writeAttachmentMeta` 增改，`file_objects` 只在 ④ 写），所以「问一次、记住」与「每次都问」
     * 在同一条事务里的答案必然相同 —— 省掉的是纯重复往返，不是改变判定。
     * 写入处（`writeAttachmentMeta`）会把结论记进来，不靠猜。
     */
    const metaPresence = new Map<string, boolean>()
    const attachmentIdBySha = new Map<string, string | null>()
    /**
     * 附件元数据：先查再写（不用 `INSERT OR REPLACE`：别的会话可能正引用这行，
     * REPLACE 先删行会撞 `message_attachments.attachment_id ON DELETE RESTRICT`）。
     */
    const pendingAttachmentMetaRows: (readonly SqlValue[])[] = []
    const pendingSessionRows: (readonly SqlValue[])[] = []
    const pendingMessageRows: (readonly SqlValue[])[] = []
    const pendingBlockRows: (readonly SqlValue[])[] = []
    const pendingAttachmentRefRows: (readonly SqlValue[])[] = []
    let pendingBufferedChars = 0

    const writeAttachmentMeta = async (
      attachmentId: string,
      attachment: LegacyRow,
      /** 调用方已经批读好的结论（`true` = 目标库有这一行）。不给 = 就地查一次。 */
      knownExisting?: boolean,
      bufferInsert = false,
    ): Promise<void> => {
      const name = textOf(attachment.name) ?? textOf(attachment.filename) ?? ''
      const size = integerOf(attachment.size) ?? 0
      const isImage = attachment.isImage === true || (textOf(attachment.mimeType) ?? '').toLowerCase().startsWith('image/')
      const mimeType = textOf(attachment.mimeType) ?? ''
      const serverId = textOf(attachment.serverId)
      const payload = jsonOf(attachment)
      const present =
        knownExisting ??
        (metaPresence.get(attachmentId) === true
          ? true
          : (await get(db, 'SELECT id FROM attachment_meta WHERE id = ?', [attachmentId])) !== undefined)
      if (!present) {
        if (bufferInsert) {
          pendingAttachmentMetaRows.push([
            attachmentId,
            name,
            size,
            isImage ? 1 : 0,
            mimeType,
            serverId,
            sessionVersions.attachments,
            payload,
          ])
        } else {
          await run(
            db,
            `INSERT INTO attachment_meta (id, name, size, is_image, mime_type, server_id, schema_version, payload)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            [attachmentId, name, size, isImage ? 1 : 0, mimeType, serverId, sessionVersions.attachments, payload],
          )
        }
        result.attachmentMeta += 1
      } else if (deps.preserveExisting !== true) {
        await run(
          db,
          `UPDATE attachment_meta SET name = ?, size = ?, is_image = ?, mime_type = ?, server_id = ?, schema_version = ?, payload = ? WHERE id = ?`,
          [name, size, isImage ? 1 : 0, mimeType, serverId, sessionVersions.attachments, payload, attachmentId],
        )
      }
      metaPresence.set(attachmentId, true)
      written.attachmentIds.add(attachmentId)
    }

    // 跨会话拓扑批量缓冲（确认在主库不存在的新鲜会话均启用）：
    // 严格按 `attachment_meta → sessions → messages → message_blocks → message_attachments` 外键拓扑序刷盘。
    const flushFreshSessionBatches = async (): Promise<void> => {
      pendingBufferedChars = 0
      if (pendingAttachmentMetaRows.length > 0) {
        const batch = pendingAttachmentMetaRows.splice(0, pendingAttachmentMetaRows.length)
        await runMultiRowInsert(
          scope,
          'INSERT INTO attachment_meta (id, name, size, is_image, mime_type, server_id, schema_version, payload) VALUES',
          8,
          batch,
        )
      }
      if (pendingSessionRows.length > 0) {
        const batch = pendingSessionRows.splice(0, pendingSessionRows.length)
        await runMultiRowInsert(
          scope,
          'INSERT INTO sessions (id, title, created_at, updated_at, pinned_at, root_message_id, branch_of_session_id, branch_of_message_id, message_count, schema_version, payload) VALUES',
          11,
          batch,
        )
      }
      if (pendingMessageRows.length > 0) {
        const batch = pendingMessageRows.splice(0, pendingMessageRows.length)
        await runMultiRowInsert(
          scope,
          'INSERT INTO messages (message_key, id, session_id, ordinal, role, parent_key, selected_child_id, created_at, content, status, blocks_count, schema_version, payload) VALUES',
          13,
          batch,
        )
      }
      if (pendingBlockRows.length > 0) {
        const batch = pendingBlockRows.splice(0, pendingBlockRows.length)
        await runMultiRowInsert(
          scope,
          'INSERT INTO message_blocks (message_key, ordinal, kind, schema_version, payload) VALUES',
          5,
          batch,
        )
      }
      if (pendingAttachmentRefRows.length > 0) {
        const batch = pendingAttachmentRefRows.splice(0, pendingAttachmentRefRows.length)
        await runMultiRowInsert(
          scope,
          'INSERT INTO message_attachments (session_id, message_key, ordinal, attachment_id) VALUES',
          4,
          batch,
        )
      }
    }

    /**
     * 消息的落库（`repository.writeMessage` 的同形实现）。
     *
     * 每一条都先删派生行再写：`message_blocks` / `message_attachments` 完全由这条消息派生，
     * 覆盖写必须能把「变少的块」「被去掉的附件」一并抹掉（不依赖外键级联：事务连接上外键可能关）。
     */
    const writeMessage = async (
      sessionId: string,
      ordinal: number,
      message: LegacyRow,
      /**
       * 调用方已经替他做掉的两件事（不给 = 逐条自己来，等价于旧实现）：
       *  · `existingKeys`：同一会话里**已经存在**的消息主键（一次 `IN` 批读）；
       *  · 派生行（块 / 附件引用）已经**批删**过了（批删由调用方在写第一条之前做完）。
       * 两件事必须一起给：给了它就意味着「这个会话里没有重复主键」，逐条探测与批读在此同解。
       */
      batched?: { readonly existingKeys: ReadonlySet<string>; readonly bufferFresh?: boolean },
    ): Promise<void> => {
      const rawId = message.id
      const messageId = textOf(rawId)
      if (messageId === null || messageId.length === 0) {
        fail('messages', 'id', `${sessionId}#${ordinal}`, `期望非空 TEXT，实际 ${typeof rawId}`)
        return
      }
      const role = message.role
      if (role !== 'user' && role !== 'assistant') {
        fail('messages', 'role', `${sessionId}#${messageId}`, `只支持 user / assistant，实际 ${String(role)}`)
        return
      }
      const messageKey = messageKeyOf(sessionId, messageId)
      const createdAt = requireTimestamp(message, 'createdAt', 'messages', messageKey)
      const parentId = textOf(message.parentId)
      const parentKey = parentId === null ? null : messageKeyOf(sessionId, parentId)
      const selectedChildId = textOf(message.selectedChildId)

      let content: string | null = null
      let status: string | null = null
      let blockRows: { kind: string; row: LegacyRow }[] = []
      if (role === 'user') {
        const rawContent = message.content
        if (typeof rawContent !== 'string') {
          fail('messages', 'content', messageKey, `用户消息的 content 期望 TEXT，实际 ${typeof rawContent}`)
        }
        content = typeof rawContent === 'string' ? rawContent : null
      } else {
        const rawStatus = message.status
        if (typeof rawStatus !== 'string') {
          fail('messages', 'status', messageKey, `助手消息的 status 期望 TEXT，实际 ${typeof rawStatus}`)
        }
        status = typeof rawStatus === 'string' ? rawStatus : null
        const blocks = message.blocks
        if (!Array.isArray(blocks)) {
          // 助手消息的正文**只**存在于 blocks 里：缺了就是丢内容，不能写个 0 块当成功。
          fail(
            'messages',
            'blocks',
            messageKey,
            `助手消息缺 blocks 数组（实际 ${typeof blocks}）：正文只存在于 blocks，写空等于丢内容`,
          )
        }
        blockRows = (Array.isArray(blocks) ? blocks : []).map((block, index) => {
          const row = asRow(block, 'message_blocks', `${messageKey}#${index}`)
          const kind = textOf(row.type)
          if (kind === null || kind.length === 0) {
            fail('message_blocks', 'type', `${messageKey}#${index}`, `块的 type 期望非空 TEXT，实际 ${typeof row.type}`)
          }
          return { kind: kind ?? '', row }
        })
      }

      if (batched === undefined) {
        await run(db, 'DELETE FROM message_blocks WHERE message_key = ?', [messageKey])
        await run(db, 'DELETE FROM message_attachments WHERE message_key = ?', [messageKey])
      }

      const projection = [
        messageId,
        sessionId,
        ordinal,
        role,
        parentKey,
        selectedChildId,
        createdAt,
        content,
        status,
        blockRows.length,
        sessionVersions.messages,
        jsonOf(messageEnvelopeOf(message, splitFieldOfRole(role))),
      ] as const
      const present =
        batched === undefined
          ? (await get(db, 'SELECT message_key FROM messages WHERE message_key = ?', [messageKey])) !== undefined
          : batched.existingKeys.has(messageKey)
      const bufferFresh = batched?.bufferFresh === true && !present
      if (!present) {
        if (bufferFresh) {
          const msgPayloadStr = projection[11]
          pendingBufferedChars += (content?.length ?? 0) + (typeof msgPayloadStr === 'string' ? msgPayloadStr.length : 0)
          pendingMessageRows.push([messageKey, ...projection])
        } else {
          await run(
            db,
            `INSERT INTO messages
              (message_key, id, session_id, ordinal, role, parent_key, selected_child_id, created_at, content, status, blocks_count, schema_version, payload)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [messageKey, ...projection],
          )
        }
        result.messages += 1
      } else {
        await run(
          db,
          `UPDATE messages
              SET id = ?, session_id = ?, ordinal = ?, role = ?, parent_key = ?, selected_child_id = ?, created_at = ?, content = ?, status = ?, blocks_count = ?, schema_version = ?, payload = ?
            WHERE message_key = ?`,
          [...projection, messageKey],
        )
      }

      if (bufferFresh) {
        for (const [blockOrdinal, block] of blockRows.entries()) {
          const blkPayload = jsonOf(block.row)
          pendingBufferedChars += blkPayload.length
          pendingBlockRows.push([messageKey, blockOrdinal, block.kind, sessionVersions.blocks, blkPayload])
          result.blocks += 1
        }
      } else if (blockRows.length > 1) {
        await runMultiRowInsert(
          scope,
          'INSERT INTO message_blocks (message_key, ordinal, kind, schema_version, payload) VALUES',
          5,
          blockRows.map((block, blockOrdinal) => [
            messageKey,
            blockOrdinal,
            block.kind,
            sessionVersions.blocks,
            jsonOf(block.row),
          ]),
        )
        result.blocks += blockRows.length
      } else {
        for (const [blockOrdinal, block] of blockRows.entries()) {
          await run(
            db,
            'INSERT INTO message_blocks (message_key, ordinal, kind, schema_version, payload) VALUES (?, ?, ?, ?, ?)',
            [messageKey, blockOrdinal, block.kind, sessionVersions.blocks, jsonOf(block.row)],
          )
          result.blocks += 1
        }
      }

      if (role !== 'user') {
        return
      }
      const files = message.files
      if (files !== undefined && !Array.isArray(files)) {
        fail('messages', 'files', messageKey, `用户消息的 files 期望数组，实际 ${typeof files}`)
      }
      const fileList = Array.isArray(files) ? files : []
      for (const [fileOrdinal, file] of fileList.entries()) {
        const attachment = asRow(file, 'message_attachments', `${messageKey}#${fileOrdinal}`)
        const attachmentId = textOf(attachment.id)
        if (attachmentId === null || attachmentId.length === 0) {
          fail(
            'message_attachments',
            'id',
            `${messageKey}#${fileOrdinal}`,
            `附件的 id 期望非空 TEXT，实际 ${typeof attachment.id}`,
          )
        }
        const id = attachmentId ?? ''
        const previous = referencedMeta.get(id)
        if (previous === undefined) {
          referencedMeta.set(id, attachment)
          const knownMetaPresent = targetInitiallyEmpty ? written.attachmentIds.has(id) : metaPresence.get(id)
          await writeAttachmentMeta(id, attachment, knownMetaPresent, bufferFresh)
        } else if (jsonOf(previous) !== jsonOf(attachment)) {
          // 同一 id 两份不同元数据：以哪份为准都是猜，拒绝（不猜）。
          fail(
            'message_attachments',
            'metadata',
            id,
            '同一个附件 id 在同一次迁移里出现了不一致的元数据，无法判断以哪份为准',
          )
        }
        if (bufferFresh) {
          pendingAttachmentRefRows.push([sessionId, messageKey, fileOrdinal, id])
        } else {
          await run(
            db,
            'INSERT INTO message_attachments (session_id, message_key, ordinal, attachment_id) VALUES (?, ?, ?, ?)',
            [sessionId, messageKey, fileOrdinal, id],
          )
        }
        result.messageAttachments += 1
      }
    }

    /** 会话 + 它的全部消息（含派生行）。 */
    const writeSession = async (session: LegacyRow, ordinalIndex: number, confirmedAbsentInDb = false): Promise<void> => {
      const sessionId = textOf(session.id)
      if (sessionId === null || sessionId.length === 0) {
        fail('sessions', 'id', `sessions#${ordinalIndex}`, `期望非空 TEXT，实际 ${typeof session.id}`)
      }
      const id = sessionId ?? ''
      const title = requireText(session, 'title', 'sessions')
      const createdAt = requireTimestamp(session, 'createdAt', 'sessions', id)
      const updatedAt = requireTimestamp(session, 'updatedAt', 'sessions', id)
      const pinnedAt = optionalNonNegativeInteger(session, 'pinnedAt')
      const rootMessageId = optionalText(session, 'rootMessageId')
      const branch = branchColumnsOf(session.branchOf, id)
      const rawMessages = session.messages
      if (!Array.isArray(rawMessages)) {
        fail('sessions', 'messages', id, `期望数组，实际 ${typeof rawMessages}（会话对象里必须带消息）`)
      }
      const messages = (Array.isArray(rawMessages) ? rawMessages : []).map((message, index) =>
        asRow(message, 'messages', `${id}#${index}`),
      )

      const projection = [
        title,
        createdAt,
        updatedAt,
        pinnedAt,
        rootMessageId,
        branch.sessionId,
        branch.messageId,
        messages.length,
        sessionVersions.sessions,
        jsonOf(stampHistoryTip(sessionEnvelopeOf(session), messages)),
      ] as const
      const fastFreshSession = (targetInitiallyEmpty || confirmedAbsentInDb) && !written.sessionIds.has(id)
      const existing = fastFreshSession ? undefined : await get(db, 'SELECT id FROM sessions WHERE id = ?', [id])
      if (existing !== undefined && deps.preserveExisting === true) {
        fail('sessions', 'id', id, '目标会话已存在：取消导入以保留本机记录')
      }
      const uniqueMessageKeysForSession =
        new Set(
          messages
            .map((message) => textOf(message.id))
            .filter((messageId): messageId is string => messageId !== null && messageId.length > 0),
        ).size === messages.length
      const useFreshBatchBuffer = fastFreshSession && uniqueMessageKeysForSession
      if (existing === undefined) {
        if (useFreshBatchBuffer) {
          pendingSessionRows.push([id, ...projection])
        } else {
          await flushFreshSessionBatches()
          await run(
            db,
            `INSERT INTO sessions
              (id, title, created_at, updated_at, pinned_at, root_message_id, branch_of_session_id, branch_of_message_id, message_count, schema_version, payload)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [id, ...projection],
          )
        }
        result.sessions += 1
      } else {
        await flushFreshSessionBatches()
        await run(
          db,
          `UPDATE sessions
              SET title = ?, created_at = ?, updated_at = ?, pinned_at = ?, root_message_id = ?, branch_of_session_id = ?, branch_of_message_id = ?, message_count = ?, schema_version = ?, payload = ?
            WHERE id = ?`,
          [...projection, id],
        )
      }
      written.sessionIds.add(id)

      // 覆盖写三步（与仓储同序）：空目标库且本事务首次写该 session 时天然无旧消息，跳过冗余查询与空删。
      if (!fastFreshSession) {
        const keep = new Set(messages.map((message, index) => textOf(message.id) ?? `#${index}`))
        const existingMessages = await all(db, 'SELECT message_key, ordinal FROM messages WHERE session_id = ?', [id])
        const retainedKeys: string[] = []
        let parkingBase = messages.length
        for (const row of existingMessages) {
          const messageKey = textOf(row.message_key)
          if (messageKey === null) {
            fail('messages', 'message_key', id, '目标消息主键不是 TEXT')
          }
          const messageId = messageKey.slice(id.length + MESSAGE_KEY_SEPARATOR.length)
          if (messageKey.startsWith(`${id}${MESSAGE_KEY_SEPARATOR}`) && keep.has(messageId)) {
            const ordinal = integerOf(row.ordinal)
            if (ordinal === null || !Number.isSafeInteger(ordinal)) {
              fail('messages', 'ordinal', messageKey, '目标消息序号不是安全整数')
            }
            retainedKeys.push(messageKey)
            parkingBase = Math.max(parkingBase, ordinal + 1)
            continue
          }
          await run(db, 'DELETE FROM message_blocks WHERE message_key = ?', [messageKey])
          await run(db, 'DELETE FROM message_attachments WHERE message_key = ?', [messageKey])
          await run(db, 'DELETE FROM messages WHERE message_key = ?', [messageKey])
        }
        // Park above both existing and final ordinals. Bound updates work on the Web driver's SQL subset.
        if (retainedKeys.length > 0) {
          const lastParkedOrdinal = parkingBase + (retainedKeys.length - 1)
          if (!Number.isSafeInteger(lastParkedOrdinal)) {
            fail('messages', 'ordinal', id, '目标消息没有安全的临时序号区间')
          }
          const park = await db.prepare('UPDATE messages SET ordinal = ? WHERE message_key = ?')
          for (const [index, key] of retainedKeys.entries()) {
            await park.run([parkingBase + index, key])
          }
        }
      }

      const writableKeys = messages
        .map((message) => textOf(message.id))
        .filter((messageId): messageId is string => messageId !== null && messageId.length > 0)
        .map((messageId) => messageKeyOf(id, messageId))
      const uniqueMessageKeys = new Set(writableKeys).size === writableKeys.length
      const batched = uniqueMessageKeys
        ? {
            existingKeys: fastFreshSession
              ? EMPTY_KEY_SET
              : await selectExistingIds(
                  db,
                  'SELECT message_key FROM messages WHERE message_key IN ',
                  'message_key',
                  writableKeys,
                ),
            bufferFresh: useFreshBatchBuffer,
          }
        : undefined

      if (batched !== undefined && !fastFreshSession) {
        for (const chunk of chunksOf(writableKeys, SQL_BIND_BATCH_LIMIT)) {
          const placeholders = chunk.map(() => '?').join(', ')
          await run(db, `DELETE FROM message_blocks WHERE message_key IN (${placeholders})`, chunk)
          await run(db, `DELETE FROM message_attachments WHERE message_key IN (${placeholders})`, chunk)
        }
      }

      for (const [index, message] of messages.entries()) {
        await writeMessage(id, index, message, batched)
        if (
          pendingMessageRows.length >= 300 ||
          pendingBlockRows.length >= 600 ||
          pendingBufferedChars >= 768 * 1024
        ) {
          await flushFreshSessionBatches()
        }
      }
      if (
        pendingAttachmentMetaRows.length >= 400 ||
        pendingSessionRows.length >= 256 ||
        pendingMessageRows.length >= 300 ||
        pendingBlockRows.length >= 600 ||
        pendingAttachmentRefRows.length >= 800 ||
        pendingBufferedChars >= 768 * 1024
      ) {
        await flushFreshSessionBatches()
      }
    }

    // ① 会话与消息（拆表的核心）：流式 64 会话微批预探存在性，使非空目标库的新导入会话同样走多行批量插入通道，
    // 同时保持 O(1) 流式内存占用。
    const SESSION_PROBE_WINDOW = 64
    const SESSION_WINDOW_MSG_BUDGET = 512
    let sessionWindow: Array<{ readonly index: number; readonly row: LegacyRow }> = []
    let sessionWindowMessages = 0
    const processSessionWindow = async (batch: readonly { readonly index: number; readonly row: LegacyRow }[]): Promise<void> => {
      if (batch.length === 0) return
      let existingSessionIdsInWindow: ReadonlySet<string> = EMPTY_KEY_SET
      if (!targetInitiallyEmpty) {
        const candidateSessionIds: string[] = []
        const unknownMetaIds: string[] = []
        const seenMetaInWindow = new Set<string>()
        for (const { row } of batch) {
          const sid = textOf(row.id)
          if (sid !== null && sid.length > 0 && !written.sessionIds.has(sid)) {
            candidateSessionIds.push(sid)
          }
          if (Array.isArray(row.messages)) {
            for (const msg of row.messages) {
              if (typeof msg === 'object' && msg !== null && (msg as LegacyRow).role === 'user' && Array.isArray((msg as LegacyRow).files)) {
                for (const f of (msg as LegacyRow).files as unknown[]) {
                  if (typeof f === 'object' && f !== null) {
                    const aid = textOf((f as LegacyRow).id)
                    if (aid !== null && aid.length > 0 && !metaPresence.has(aid) && !seenMetaInWindow.has(aid)) {
                      seenMetaInWindow.add(aid)
                      unknownMetaIds.push(aid)
                    }
                  }
                }
              }
            }
          }
        }
        if (candidateSessionIds.length > 0) {
          const inSessions = await selectExistingIds(db, 'SELECT id FROM sessions WHERE id IN ', 'id', candidateSessionIds)
          const inMessages = await selectExistingIds(db, 'SELECT session_id FROM messages WHERE session_id IN ', 'session_id', candidateSessionIds)
          const inRefs = await selectExistingIds(db, 'SELECT session_id FROM message_attachments WHERE session_id IN ', 'session_id', candidateSessionIds)
          const merged = new Set<string>(inSessions)
          for (const id of inMessages) merged.add(id)
          for (const id of inRefs) merged.add(id)
          existingSessionIdsInWindow = merged
        }
        if (unknownMetaIds.length > 0) {
          const hitMeta = await selectExistingIds(db, 'SELECT id FROM attachment_meta WHERE id IN ', 'id', unknownMetaIds)
          for (const aid of unknownMetaIds) {
            metaPresence.set(aid, hitMeta.has(aid))
          }
        }
      }
      for (const { index, row } of batch) {
        const sid = textOf(row.id)
        const confirmedAbsent =
          targetInitiallyEmpty || (sid !== null && sid.length > 0 && !existingSessionIdsInWindow.has(sid))
        await writeSession(row, index, confirmedAbsent)
        if (deps.onSessionApplied !== undefined && totalStagedSessions > 0) {
          const processed = index + 1
          if (processed === 1 || processed === totalStagedSessions || processed % 4 === 0) {
            try {
              deps.onSessionApplied(processed, totalStagedSessions)
            } catch {
              /* display observer */
            }
          }
        }
      }
    }

    for await (const [index, session] of stagedEntries(staging, 'sessions')) {
      const row = asRow(session, 'sessions', `sessions#${index}`)
      const strayBinary = unmappedBinaryFieldOf(row)
      if (strayBinary !== null) {
        fail('sessions', strayBinary, rowIdOf(row, 'id'), '会话行里有二进制字段，主库该字段没有落点（无法无损搬运）')
      }
      const rowMsgCount = Array.isArray(row.messages) ? row.messages.length : 0
      if (sessionWindow.length > 0 && sessionWindowMessages + rowMsgCount > SESSION_WINDOW_MSG_BUDGET) {
        const current = sessionWindow
        sessionWindow = []
        sessionWindowMessages = 0
        await processSessionWindow(current)
      }
      sessionWindow.push({ index, row })
      sessionWindowMessages += rowMsgCount
      if (sessionWindow.length >= SESSION_PROBE_WINDOW || sessionWindowMessages >= SESSION_WINDOW_MSG_BUDGET) {
        const current = sessionWindow
        sessionWindow = []
        sessionWindowMessages = 0
        await processSessionWindow(current)
      }
    }
    if (sessionWindow.length > 0) {
      await processSessionWindow(sessionWindow)
      sessionWindow = []
    }
    await flushFreshSessionBatches()

    // ② 旧 `files` store 的行：只用来发现「有行但在快照里没有对应账目」的异常。
    for await (const [index, file] of stagedEntries(staging, 'files')) {
      const row = asRow(file, 'files', `files#${index}`)
      const id = textOf(row.id)
      if (id === null || id.length === 0) {
        fail('files', 'id', `files#${index}`, `期望非空 TEXT，实际 ${typeof row.id}`)
      }
    }

    // ③ v13 文档附件元数据（`attachments` store）：主库落到 `attachment_meta`
    //
    // 行校验与收集已经在事务外做完（见 `attachmentMetaRows`），这里只剩两件真正依赖目标库的事：
    // 一次 `IN` 批读问「哪些 id 已有」，和随后的写。逐条查等于每行一次往返；判定与逐条相同
    // （任何一行写失败仍然整体回滚），差别只是少了 N-1 次往返。
    //
    // 同一张表里出现重复 id 时**退回逐条探测**：那种数据下「先 INSERT 再 UPDATE」与
    // 「两条都当成不存在」结果不同（后者撞主键），不能为了省往返改变失败面。
    const attachmentMetaIds = attachmentMetaRows.map((entry) => entry.id)
    const existingAttachmentMeta =
      new Set(attachmentMetaIds).size === attachmentMetaIds.length
        ? (targetInitiallyEmpty
            ? EMPTY_KEY_SET
            : await selectExistingIds(db, 'SELECT id FROM attachment_meta WHERE id IN ', 'id', attachmentMetaIds))
        : undefined
    for (const { row, id } of attachmentMetaRows) {
      if (written.attachmentIds.has(id)) {
        // 消息里的那份元数据更权威（它带着 `name`/`serverId` 等展示字段），不覆盖。
        continue
      }
      await writeAttachmentMeta(id, row, existingAttachmentMeta?.has(id), existingAttachmentMeta !== undefined)
    }
    await flushFreshSessionBatches()
    // 这一圈走完，`attachmentMetaIds` 里的每一个 id 在主库都**一定有**元数据行
    // （原来就有 → 不改或更新；原来没有 → 刚插入）。把结论记进小账，⑤ 就不必再问一遍。
    for (const id of attachmentMetaIds) {
      metaPresence.set(id, true)
    }

    // ④ 附件原件字节（`files` → `file_objects`）：先核摘要再登记
    //
    // `preserveExisting` 的「目标已有原件就取消」原本是每条账目一次 `SELECT`。账目表是事务外的
    // 常量（`ledgerById`），所以这句话在**写第一行之前**就能整体问清：一次 `IN` 批读拿到
    // 「哪些原件 id 已有」，循环里按原顺序判 —— 报错挑中的仍是账目顺序里的第一个冲突项，
    // 报错内容（表 / 字段 / rowId）逐字不变。
    const ledgerFileIds = [...ledgerById.keys()]
    const existingFileObjectIds =
      targetInitiallyEmpty || ledgerFileIds.length === 0
        ? EMPTY_KEY_SET
        : await selectExistingIds(
            db,
            'SELECT attachment_id FROM file_objects WHERE attachment_id IN ',
            'attachment_id',
            ledgerFileIds,
          )
    const existingOriginalIds = deps.preserveExisting === true ? existingFileObjectIds : undefined
    const pendingFileObjectRows: (readonly SqlValue[])[] = []
    for (const [fileId, record] of ledgerById) {
      const origin = textOf(record.origin)
      if (origin === 'absent') {
        // 旧产品既有降级：本地没有原件的附件只展示文件名、不进请求。没有字节就没有 `file_objects` 行。
        continue
      }
      if (origin !== 'original') {
        fail('attachments', 'origin', fileId, `未知的 origin（${String(record.origin)}）：无法判断要不要搬字节`)
      }
      const expectedSha = textOf(record.sha256)
      if (expectedSha === null || expectedSha.length !== 64) {
        fail('attachments', 'sha256', fileId, `原件登记缺少 64 位 sha256（实际 ${String(record.sha256)}）`)
      }
      if (!written.attachmentIds.has(fileId)) {
        // 没有任何消息引用它、也不在 v13 元数据表里：孤儿原件。字节仍然是用户数据，不能丢；
        // 但 `file_objects` 有外键指向 `attachment_meta`，所以补一行最小元数据（name 为空 = 无常驻展示）。
        await writeAttachmentMeta(fileId, { id: fileId })
      }
      const mimeType = textOf(referencedMeta.get(fileId)?.mimeType) ?? textOf(record.mimeType) ?? ''
      if (existingOriginalIds?.has(fileId) === true) {
        fail('file_objects', 'attachment_id', fileId, '目标原件已存在：取消导入以保留本机原件')
      }
      const stagedObjects = deps.stagedObjects
      if (stagedObjects !== undefined) {
        const logicalPath = await stagedObjects.logicalPathOf(fileId)
        const byteLength = record.bytes
        if (logicalPath === undefined) {
          fail('file_objects', 'storage_path', fileId, '缺少已封存的原件路径')
        }
        if (typeof byteLength !== 'number' || !Number.isSafeInteger(byteLength) || byteLength < 0) {
          fail('file_objects', 'byte_length', fileId, '原件登记缺少有效长度')
        }
        const receipt = await stagedObjects.store.putObject(stagedObjects.scopeId, { logicalPath }, { preserveExisting: true })
        if (!receipt.storagePath || receipt.sha256 !== expectedSha || receipt.byteLength !== byteLength ||
            await stagedObjects.store.verifyObject(stagedObjects.scopeId, expectedSha, byteLength) !== 'ok') {
          fail('file_objects', 'sha256', fileId, '原件发布结果与迁移登记不一致')
        }
        if (!existingFileObjectIds.has(fileId)) {
          pendingFileObjectRows.push([
            fileId,
            receipt.sha256,
            receipt.byteLength,
            mimeType,
            LEGACY_BYTES_PLACEHOLDER,
            receipt.storagePath,
            deps.now(),
          ])
        } else {
          await writeFileObjectRow(db.preparer, {
            attachmentId: fileId, mimeType, bytes: LEGACY_BYTES_PLACEHOLDER, published: receipt, createdAt: deps.now(),
          })
        }
        result.fileObjects += 1
        continue
      }
      const bytes = await staging.readOriginal(fileId)
      if (bytes === undefined) {
        fail('file_objects', 'bytes', fileId, 'staging 里读不到原件字节（附件字节缺失）')
        continue
      }
      const digest = await deps.checksum.sha256(bytes)
      if (digest !== expectedSha) {
        fail('file_objects', 'sha256', fileId, `staging 字节的 sha256 与导出登记不一致（${expectedSha} ≠ ${digest}）`)
      }
      const published = await publishFileObject(
        bytes,
        deps.objects === undefined ? undefined : deps.checksum.sha256,
        deps.objects,
        `附件 ${fileId} 的原件`,
        deps.objects === undefined ? undefined : { preserveExisting: true },
        digest,
      )
      if (published.storagePath !== null && !existingFileObjectIds.has(fileId)) {
        pendingFileObjectRows.push([
          fileId,
          published.sha256,
          published.byteLength,
          mimeType,
          LEGACY_BYTES_PLACEHOLDER,
          published.storagePath,
          deps.now(),
        ])
      } else {
        await writeFileObjectRow(db.preparer, {
          attachmentId: fileId,
          mimeType,
          bytes,
          published,
          createdAt: deps.now(),
        })
      }
      result.fileObjects += 1
      void LEGACY_BYTES_PLACEHOLDER
    }
    if (pendingFileObjectRows.length > 0) {
      await runMultiRowInsert(
        scope,
        'INSERT INTO file_objects (attachment_id, sha256, byte_length, mime_type, bytes, storage_path, created_at) VALUES',
        7,
        pendingFileObjectRows,
      )
    }

    /** 主库现有附件元数据行（有就返回 id，没有返回 null）—— 复用路径下「元数据行一直在主库里」。 */
    const attachmentMetaIdOf = async (attachmentId: string): Promise<string | null> => {
      const known = metaPresence.get(attachmentId)
      if (known !== undefined) {
        return known ? attachmentId : null
      }
      const row = await get(db, 'SELECT id FROM attachment_meta WHERE id = ?', [attachmentId])
      const present = row !== undefined
      metaPresence.set(attachmentId, present)
      return present ? attachmentId : null
    }

    /**
     * 按 sha256 找主库现有的附件 id。
     *
     * `ORDER BY attachment_id LIMIT 1`：同一个 sha256 上如果挂了多个附件 id（同一份原件的多份引用），
     * 取字典序最小那条 —— **确定性**优先（每次跑结果一致），不追求「哪条更对」（那需要旧库的对应关系，
     * 而这一步的前提恰恰是旧库没有这条关系）。
     */
    const existingAttachmentIdBySha = async (sha256: string): Promise<string | null> => {
      const known = attachmentIdBySha.get(sha256)
      if (known !== undefined) {
        return known
      }
      const row = await get(
        db,
        'SELECT attachment_id FROM file_objects WHERE sha256 = ? ORDER BY attachment_id LIMIT 1',
        [sha256],
      )
      const rawId = row === undefined ? null : textOf(row.attachment_id)
      const id = rawId !== null && rawId.length > 0 ? rawId : null
      attachmentIdBySha.set(sha256, id)
      return id
    }

    // ⑤ v13 解析全文（`attachmentTexts`）→ `attachment_texts`
    for await (const [index, text] of stagedEntries(staging, 'legacy_attachment_texts')) {
      const row = asRow(text, 'attachmentTexts', `attachmentTexts#${index}`)
      const key = textOf(row.key)
      if (key === null || key.length === 0) {
        fail('attachmentTexts', 'key', `attachmentTexts#${index}`, `期望非空 TEXT，实际 ${typeof row.key}`)
      }
      const rawKey = key ?? ''
      const { sha256, parserVersion } = splitTextKey(rawKey, row)
      // 先按**本轮要写的**附件账解析；解析出的 id 在主库里没有元数据行时，回落到「主库里同 sha256 的那条」。
      // 为什么必须有回落：合并路径下「字节一致的附件」不重写元数据行（不覆盖用户现有记录），
      // 于是它不在本轮 staging 的 `legacy_attachments` 里，但它的 `attachment_meta` 行一直在主库里。
      // 只看 staging 的后果是：第二次跑（或任何一次复用）都会因为「找不到元数据行」整轮失败。
      const matches = (attachmentsBySha.get(sha256) ?? []).map((meta) => requireText(meta, 'id', 'attachments'))
      const canonicalId = `att:${sha256}`
      const attachmentIds = matches.length > 0 ? matches : [
        (await attachmentMetaIdOf(canonicalId)) ?? (await existingAttachmentIdBySha(sha256)) ?? canonicalId,
      ]
      // vc50 StoredAttachmentText 存的是 text / characterCount / createdAt。
      const content = textOf(row.content) ?? textOf(row.text)
      const sourceStatus = textOf(row.status)
      // partial 的可读片段保留，但不作为新解析器的完整缓存命中（源状态仍在 staging）。
      const rawStatus = sourceStatus === 'success' ? 'ok' : sourceStatus === 'partial' ? 'skipped' : sourceStatus
      if (rawStatus !== null && rawStatus !== 'ok' && rawStatus !== 'failed' && rawStatus !== 'skipped') {
        fail('attachmentTexts', 'status', rawKey, `未知的 status（${rawStatus}），主库只接受 ok / failed / skipped`)
      }
      const status = rawStatus ?? (content === null ? 'skipped' : 'ok')
      if ((status === 'ok' || sourceStatus === 'partial') && content === null) {
        fail('attachmentTexts', 'content', rawKey, 'status=ok 但缺正文字段，无法无损落库')
      }
      const charCount = integerOf(row.charCount) ?? integerOf(row.characterCount) ?? content?.length ?? 0
      const updatedAt = integerOf(row.updatedAt) ?? integerOf(row.createdAt) ?? deps.now()
      // vc50 的缓存键是内容摘要 + 解析器版本，不是附件 id。同一文档添加两次属于正常数据。
      for (const attachmentId of attachmentIds) {
        if ((await attachmentMetaIdOf(attachmentId)) === null) {
          fail('attachment_texts', 'attachment_id', rawKey, `解析全文指向的附件 ${attachmentId} 在主库里没有元数据行，无法建立外键`)
        }
        await run(
          db,
          `INSERT OR REPLACE INTO attachment_texts
            (attachment_id, parser_version, status, char_count, content, updated_at, schema_version)
            VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [attachmentId, parserVersion, status, charCount, content, updatedAt, sessionVersions.texts],
        )
        result.attachmentTexts += 1
      }
    }

    // ⑥ v14 窗口记忆（`sessionMemory`）→ `session_memory`
    const pendingMemoryRows = new Map<string, readonly SqlValue[]>()
    const flushPendingMemoryRows = async (): Promise<void> => {
      if (pendingMemoryRows.size === 0) return
      const tuples = [...pendingMemoryRows.values()]
      pendingMemoryRows.clear()
      await runMultiRowInsert(
        scope,
        'INSERT OR REPLACE INTO session_memory (session_id, memory_key, content, derived_summary, vector, updated_at, schema_version) VALUES',
        7,
        tuples,
      )
    }
    for await (const [index, memory] of stagedEntries(staging, 'legacy_session_memory')) {
      const row = asRow(memory, 'sessionMemory', `sessionMemory#${index}`)
      const id = textOf(row.id) ?? `sessionMemory#${index}`
      const sessionId = textOf(row.sessionId) ?? splitSessionMemoryId(id).sessionId
      const memoryKey = textOf(row.key) ?? textOf(row.memoryKey) ?? splitSessionMemoryId(id).memoryKey
      if (sessionId.length === 0 || memoryKey.length === 0) {
        fail('sessionMemory', 'id', id, `无法从复合主键拆出 sessionId / key（id=${id}）`)
      }
      if (!written.sessionIds.has(sessionId)) {
        fail(
          'session_memory',
          'session_id',
          id,
          `记忆行指向的会话 ${sessionId} 不在旧库 sessions 里（主库外键会拒绝，且无从补出这个会话）`,
        )
      }
      const content = textOf(row.content) ?? textOf(row.value) ?? textOf(row.text)
      if (content === null) {
        fail('sessionMemory', 'content', id, `期望 TEXT，实际 ${typeof row.content}（记忆正文缺失）`)
      }
      const derivedSummary =
        typeof row.derivedSummary === 'string'
          ? row.derivedSummary
          : typeof row.derived_summary === 'string'
            ? row.derived_summary
            : null
      const updatedAt = integerOf(row.updatedAtMs) ?? integerOf(row.updatedAt) ?? integerOf(row.updated_at)
      if (updatedAt === null) {
        fail('sessionMemory', 'updatedAtMs', id, `期望非负整数毫秒，实际 ${typeof row.updatedAtMs}`)
      }
      let vector: Uint8Array | null
      if (isBinaryDescriptor(row.vector)) {
        const stagedVector = await staging.readOriginal(binaryRefOf('sessionMemory', id, 'vector'))
        if (!stagedVector || await deps.checksum.sha256(stagedVector) !== row.vector.sha256) {
          fail('sessionMemory', 'vector', id, '暂存向量缺失或哈希不符')
        }
        vector = stagedVector
      } else {
        vector = memoryVectorOf(row, id)
      }
      const compositeMemoryKey = `${sessionId}${memoryKey}`
      if (pendingMemoryRows.has(compositeMemoryKey)) {
        pendingMemoryRows.delete(compositeMemoryKey)
      }
      pendingMemoryRows.set(compositeMemoryKey, [
        sessionId,
        memoryKey,
        content ?? '',
        derivedSummary,
        vector,
        updatedAt ?? deps.now(),
        sessionVersions.memory,
      ])
      if (pendingMemoryRows.size >= 144) {
        await flushPendingMemoryRows()
      }
      if (deps.stagedWitnessFingerprint && vector) {
        binaryWitness.push(['vector', sessionId, memoryKey, await deps.checksum.sha256(vector)])
      }
      result.memoryRows += 1
    }
    await flushPendingMemoryRows()

    // ⑦ 应用素材（`appAssets`，聊天背景图）→ `app_assets`
    for await (const [index, asset] of stagedEntries(staging, 'appAssets')) {
      const row = asRow(asset, 'appAssets', `appAssets#${index}`)
      const key = textOf(row.key)
      if (key === null || key.length === 0) {
        fail('appAssets', 'key', `appAssets#${index}`, `期望非空 TEXT，实际 ${typeof row.key}`)
      }
      const assetKey = key ?? ''
      const descriptor = row.blob
      if (!isBinaryDescriptor(descriptor)) {
        fail('appAssets', 'blob', assetKey, `缺二进制描述（实际 ${typeof descriptor}）：背景图字节无法搬运`)
      }
      const ref = binaryRefOf('appAssets', assetKey, 'blob')
      const bytes = await staging.readOriginal(ref)
      if (bytes === undefined) {
        fail('app_assets', 'bytes', assetKey, `staging 里读不到素材字节（${ref}）`)
        continue
      }
      const digest = await deps.checksum.sha256(bytes)
      if (digest !== descriptor.sha256) {
        fail('app_assets', 'bytes', assetKey, `素材字节的 sha256 与导出登记不一致（${descriptor.sha256} ≠ ${digest}）`)
      }
      const updatedAt = integerOf(row.updatedAt) ?? deps.now()
      await run(
        db,
        'INSERT OR REPLACE INTO app_assets (key, bytes, mime_type, updated_at, schema_version) VALUES (?, ?, ?, ?, ?)',
        [assetKey, bytes, descriptor.type, updatedAt, sessionVersions.assets],
      )
      if (deps.stagedWitnessFingerprint) {
        binaryWitness.push(['asset', assetKey, descriptor.type, digest])
      }
      result.appAssets += 1
    }
    if (deps.stagedWitnessFingerprint) {
      await run(db, `INSERT OR REPLACE INTO ${STAGING_META_TABLE} (key, value) VALUES (?, ?)`, [
        STAGED_TARGET_WITNESS, JSON.stringify({ fingerprint: deps.stagedWitnessFingerprint, binaries: binaryWitness }),
      ])
    }
  })

  return {
    ...result,
    settingsDeferred: settingsRows.length,
  }
}

/**
 * 旧 `attachmentTexts` 的复合键 `${sha256}:${parserVersion}` → 两段。
 *
 * 分隔符是 `:`（v13 旧壳的写法）；**新的**解析缓存键用的是 `@`（`<sha256>@<parserVersion>`），
 * 两者不是同一种形状 —— 这就是「分隔符形状」在本表上的落点。sha256 固定 64 位十六进制，
 * 所以在**第一个** `:` 处切是确定的；切不出来/长度不对一律失败（不猜）。
 */
const splitTextKey = (key: string, row: LegacyRow): { sha256: string; parserVersion: string } => {
  const explicitSha = textOf(row.sha256)
  const at = key.indexOf(':')
  const head = at > 0 ? key.slice(0, at) : ''
  const tail = at > 0 ? key.slice(at + 1) : ''
  const sha256 = explicitSha ?? head
  const parserVersion = textOf(row.parserVersion) ?? tail
  if (sha256.length !== 64 || !/^[0-9a-f]{64}$/.test(sha256)) {
    fail('attachmentTexts', 'key', key, `键里拆不出 64 位十六进制 sha256（拆到「${sha256}」）`)
  }
  if (parserVersion.length === 0) {
    fail('attachmentTexts', 'parserVersion', key, '键里拆不出 parserVersion')
  }
  return { sha256, parserVersion }
}

// vc50 对 embedding 的计量是每分量 4 字节，BLOB 按明确的小端 float32 存放；
// 全精度源数组及其 model/dim 仍保存在 staging，主表不另造没有读端的列。
const memoryVectorOf = (row: LegacyRow, id: string): Uint8Array | null => {
  if (row.vector instanceof Uint8Array) { return row.vector }
  if (row.vec === undefined) { return null }
  if (!Array.isArray(row.vec) || (row.dim !== undefined && row.dim !== row.vec.length)) {
    return fail('sessionMemory', 'vec', id, '旧向量不是数组或维度不符')
  }
  const bytes = new Uint8Array(row.vec.length * 4)
  const view = new DataView(bytes.buffer)
  for (const [index, component] of row.vec.entries()) {
    if (typeof component !== 'number' || !Number.isFinite(Math.fround(component))) {
      return fail('sessionMemory', 'vec', id, '旧向量含非法分量')
    }
    view.setFloat32(index * 4, component, true)
  }
  return bytes
}

/** 旧 `sessionMemory` 的复合主键 `${sessionId}:${key}` → 两段（在第一个 `:` 处切）。 */
const splitSessionMemoryId = (id: string): { sessionId: string; memoryKey: string } => {
  const at = id.indexOf(':')
  if (at <= 0 || at === id.length - 1) {
    fail('sessionMemory', 'id', id, '复合主键不是 `${sessionId}:${key}` 形状，且行里没有 sessionId / key 字段')
  }
  return { sessionId: id.slice(0, at), memoryKey: id.slice(at + 1) }
}

/** staging meta 里「搬运已应用到主库」的时刻。语义与 `committed_at` 同族：写它是**最后一步**。 */
export const TARGET_APPLIED_AT_META_KEY = STAGING_META_KEYS.committedAt
