/**
 * F07 history 的真实端口接线（W15-02 子项 A；P0-05 收口：导入也走 staging → 校验 → 原子激活）。
 *
 * 三块依赖（`FeaturePorts['history']`）：
 *   · `export: ExportPorts` —— 基于 `SessionStorePort` 导出会话（含消息树与附件元数据）并从 `AttachmentPorts` 读原件字节；
 *   · `commit: ImportCommitPorts` —— 导入事务：**暂存区 → 全量哈希校验 → 撤销记录 → 激活 → 回读核对**，
 *     任何一步失败都按撤销记录**真的撤回已落盘的写入**；
 *   · `protection: ProtectionPort` —— 合并和覆盖需要已验证快照。普通 skip 可用 #272 隔离事务强制纯追加。
 *
 * ── P0-05：为什么不能再「边 put 边写主库」 ───────────────────────────────────────────
 *   旧实现里 `beginTransaction()` 只是三个内存 Map：`commit()` 逐条 `saveSession` 直接改主库，
 *   `rollback()` 只 `clear()` 内存 —— 已经写进库的那几条**撤不掉**，中途被杀更是留下半导入
 *   （用户看到「有会话、图片全丢」，而且没有回退点）。现在的口径：
 *     ① put* 只进暂存（内存 + 暂存区文件），主库一个字节都不动；
 *     ② `commit()` 先把全部对象写进暂存区并**逐个回读算摘要**比对（不通过就不激活）；
 *     ③ 激活前把受影响对象的前像写成**撤销记录**并落盘 journal（`staged` → `applying`）；
 *     ④ 激活顺序：原件 → 元数据 → 会话（避免「会话有了、附件没写」被读到）；
 *     ⑤ 激活后逐条回读核对（会话消息数、原件 sha256），通过才把 journal 标 `committed`；
 *     ⑥ 任一步失败 ⇒ 按撤销记录回滚（会话：前像回写 / 本次新建的删掉；附件元数据：前像回写），
 *        journal 标 `rolled-back`，原始错误照常抛出（`commitImport` 会再调一次 `rollback()`，幂等）。
 *
 *   #272：生产普通 ZIP / 分享导入采用 SQLite 提交见证。最终目标核验、结构化写入、回读与
 *   `import_jobs` 见证共用一次隔离事务。CAS 原件先发布，引用随 SQL 提交。本文前述前像协议
 *   适用于没有注入隔离事务的调用方和已落盘的旧 journal。
 *
 * ── 断点续作（P0-05 复审：结清必须早于「开放正常写入」）───────────────────────────
 *   旧版本只在 `beginTransaction()` 里结清（= 下一次导入时才收拾上一次的半截事务），
 *   于是从崩溃到「用户再次导入」之间，主库一直带着半导入状态对着用户敞开：这期间任何一次
 *   正常写入（改标题、发消息、上传附件）都在半截数据上继续叠；补偿本身又是逐项写主库，
 *   补偿半路再被杀就又多出一层「部分补偿」。**事后补偿补不了这段时间**。
 *
 *   所以结清动作被提到两个时点，且是同一份实现（`createImportJournalKit().settle()`）：
 *     · **启动闸门**：`settlePendingImport()` 由装配层在交出任何写端口之前调用
 *       （`assembleFullMobileEnvironment` → `built.settlePendingImport()`）；
 *       结清失败就抛错 ⇒ 装配失败 ⇒ 不进正常模式（不静默继续，也不给半截数据装没事）。
 *     · **导入入口**：在开始提交和发布新 journal 前结清上次操作，与本次提交共用串行范围。
 *
 *   结清语义（回滚而不是前推：前推需要原始导入计划还在，撤销记录是**确定**可用的那一半）：
 *     · `none` / `committed` / `rolled-back` ⇒ 无事可做（幂等：重复结清是 no-op）；
 *     · `staged` 及其它未激活状态 ⇒ 主库未动，标 `rolled-back`；
 *     · 带 SQLite 见证协议的 `applying` ⇒ 查 `import_jobs` 得出终态，读失败保留 journal；
 *     · 旧协议的 `applying` ⇒ 按撤销记录真的撤回（会话前像回写 / 新建的删掉、附件元数据前像回写），
 *       全部成功才标 `rolled-back` 并删撤销记录；**有任何一项失败就保留 `applying` 并抛错** ——
 *       标了 `rolled-back` 等于对下一次启动说「已经干净了」，那才是真正的静默放行。
 *
 *   重复导入同一批数据不产生重复：会话按 id upsert，撤销记录也是 upsert，
 *   暂存区/journal 路径都带 `scopeKey`（scope 参与路径，账号之间不共用暂存区）。
 */
import type { AttachmentMeta, AttachmentPorts } from '@jingluo/core/assets'
import {
  IMPORT_PROTECTION_OPERATION,
  commitImport,
  historyFail,
  isHistoryError,
  type AppendImportResult,
  type ArchiveAttachment,
  type ArchiveMessage,
  type ArchiveSession,
  type ExportPorts,
  type ImportCommitPorts,
  type ImportTransaction,
  type LazyArchiveOriginal,
  type ProtectionPort,
  type ProtectionReceipt,
} from '@jingluo/core/history'
import { FilePortError, type DurableFilePort, type FilePort } from '@jingluo/contracts/files'
import { runInTransaction, type RevisionStore, type SqliteDriverPort, type SqliteTransactionScope } from '@jingluo/infrastructure/storage/sqlite'
import { createMobileSessionStore } from './sessionStore.js'
import { createMobileAttachmentDeps, type MobileAttachmentDepsInput } from './attachmentDeps.js'
import {
  createFilePortRename,
  type AtomicRenamePort,
} from '@jingluo/infrastructure/backup/private-dir'
import type { SessionStorePort } from '../../../../../src/features/sessions/index.js'
import { getReplyText } from '../../../../../src/services/chat/pure/reply.js'
import type { HashFn } from '@jingluo/contracts/attachments'
import type { AssistantMessage, FileAttachment, Message, Session, UserMessage } from '../../../../../src/services/contracts/chat.js'
import type { FeaturePorts } from '../featurePorts.js'
import {
  applyUndoRecord,
  collectBeforeImages,
  createHighRiskTxn,
  createStagingJournal,
  DEFAULT_PROTECT_WINDOW_MS,
  settleAllPending,
  settlePendingJournal,
  summarizeSettlements,
  type BeforeImageQuery,
  type BeforeImageRead,
  type HighRiskJournalRecord,
  type HighRiskTxn,
  type StagingJournalPort,
  type TxnHook,
  type TxnSettlement,
  type UndoRecord,
} from '@jingluo/core/data-protection'

/** 默认暂存区根目录（导入与恢复各占一份 journal，互不覆盖）。 */
export const DEFAULT_IMPORT_STAGING_DIR = 'import-staging'

const toArchiveAttachment = (file: FileAttachment): ArchiveAttachment => ({
  id: file.id,
  name: file.name,
  mimeType: file.mimeType,
  size: file.size,
  sha256: null,
  // 解析版本槽走归档的「未知非关键字段」通道（`extras` 原样搬运），不新增必填字段，
  // 所以旧归档照样能读，新归档读回时这条引用仍指向它当初的引擎。
  ...(file.parserVersion === undefined ? {} : { extras: { parserVersion: file.parserVersion } }),
})

const toArchiveMessage = (message: Message): ArchiveMessage => {
  // Optional F09 extension: null means the branch stops here; missing means legacy first-child fallback.
  const extras = { selectedChildId: message.selectedChildId ?? null }
  if (message.role === 'user') {
    return {
      id: message.id,
      role: 'user',
      parentId: message.parentId ?? null,
      content: message.content,
      createdAt: message.createdAt,
      attachments: message.files.map(toArchiveAttachment),
      extras,
    }
  }
  return {
    id: message.id,
    role: 'assistant',
    parentId: message.parentId ?? null,
    content: getReplyText(message),
    createdAt: message.createdAt,
    attachments: [],
    extras,
  }
}

export const sessionToArchiveSession = (session: Session): ArchiveSession => ({
  id: session.id,
  title: session.title,
  rootMessageId: session.rootMessageId ?? null,
  createdAt: session.createdAt,
  updatedAt: session.updatedAt,
  messages: session.messages.map(toArchiveMessage),
})

export const archiveSessionToSession = (archive: ArchiveSession): Session => {
  const childMap = new Map<string, string>()
  const parentById = new Map<string, string | null>()
  for (const msg of archive.messages) {
    parentById.set(msg.id, msg.parentId)
    if (msg.parentId !== null && !childMap.has(msg.parentId)) {
      childMap.set(msg.parentId, msg.id)
    }
  }
  const messages: Message[] = archive.messages.map((msg): Message => {
    const selection = msg.extras?.selectedChildId
    const selectedChildId = selection === null ? undefined :
      typeof selection === 'string' && selection !== msg.id && parentById.get(selection) === msg.id
        ? selection : childMap.get(msg.id)
    if (msg.role === 'user') {
      const userMsg: UserMessage = {
        id: msg.id,
        role: 'user',
        content: msg.content,
        createdAt: msg.createdAt,
        parentId: msg.parentId,
        ...(selectedChildId === undefined ? {} : { selectedChildId }),
        files: msg.attachments.map((att) => {
          const parserVersion = att.extras?.parserVersion
          /**
           * `server_id` 必须原样带回：图片唯一能被再次发送的凭据就是上传后的 `file_id`
           * （请求组装要拿它拼 `{type:'image', source:{type:'file', file_id}}`）。这里写死
           * `null` 会让「重开会话 → 再问一次这张图」永远发不出图，而且看不出为什么。
           * 没有上传过的附件（文档）本来就是 null，行为不变。
           */
          const serverId = (att as { readonly serverId?: string | null }).serverId
          return {
            id: att.id,
            serverId: typeof serverId === 'string' && serverId !== '' ? serverId : null,
            name: att.name,
            mimeType: att.mimeType,
            size: att.size,
            isImage: att.mimeType.startsWith('image/'),
            ...(typeof parserVersion === 'string' ? { parserVersion } : {}),
          }
        }),
      }
      return userMsg
    }
    const assistantMsg: AssistantMessage = {
      id: msg.id,
      role: 'assistant',
      createdAt: msg.createdAt,
      parentId: msg.parentId,
      ...(selectedChildId === undefined ? {} : { selectedChildId }),
      model: null,
      prefix: false,
      status: 'done',
      blocks: msg.content.length > 0 ? [{ type: 'text', text: msg.content }] : [],
    }
    return assistantMsg
  })

  return {
    id: archive.id,
    title: archive.title ?? '',
    createdAt: archive.createdAt,
    updatedAt: archive.updatedAt,
    rootMessageId: archive.rootMessageId ?? (messages[0]?.id ?? null),
    messages,
  }
}

export type AppendStore = {
  readonly existingSessions?: (ids: readonly string[]) => Promise<ReadonlySet<string>>
  readonly existingAttachments?: (ids: readonly string[]) => Promise<ReadonlySet<string>>
  readonly hasSession: (id: string) => Promise<boolean>
  readonly hasAttachment: (id: string) => Promise<boolean>
  readonly saveSession: SessionStorePort['saveSession']
  readonly setSaveProgress?: (listener: ((processed: number, total: number) => void | Promise<void>) | undefined) => void
  readonly attachments: Pick<AttachmentPorts, 'writeMeta' | 'writeOriginal' | 'readOriginal'>
}

type ImportWriterInput = MobileAttachmentDepsInput & {
  readonly readScopeId: () => string
  readonly transaction?: NonNullable<RevisionStore['isolatedTransaction']>
  readonly wrapSessionStore?: (store: SessionStorePort, driver: SqliteDriverPort, scopeId: string, revision: number) => SessionStorePort
}

type HistoryWriter = {
  readonly sessionStore: Pick<SessionStorePort, 'loadSession' | 'saveSession'>
  readonly attachmentPorts?: Pick<AttachmentPorts, 'readMeta' | 'writeMeta' | 'readOriginal' | 'writeOriginal'>
}

const readImportRow = async (driver: Pick<SqliteDriverPort, 'prepare'>, sql: string, id: string) =>
  (await driver.prepare(sql)).get([id])

const readAttachmentRows = async (driver: Pick<SqliteDriverPort, 'prepare'>, id: string) => ({
  meta: await readImportRow(driver, 'SELECT * FROM attachment_meta WHERE id = ?', id),
  original: await readImportRow(driver, 'SELECT sha256, storage_path, byte_length, mime_type, created_at FROM file_objects WHERE attachment_id = ?', id),
})

const importJobId = (txId: string) => `history-witness:${txId}`
const readImportJob = async (driver: Pick<SqliteDriverPort, 'prepare'>, txId: string) =>
  (await driver.prepare('SELECT source_fingerprint, phase, checksum, last_completed_step FROM import_jobs WHERE id = ?'))
    .get([importJobId(txId)])

export const createAtomicHistoryImport = (input: ImportWriterInput) => {
  const run = input.transaction
  const readTarget = run === undefined ? undefined : async <T>(work: (driver: SqliteDriverPort, writer: HistoryWriter) => Promise<T>): Promise<T> =>
    run(async (tx, revision) => {
      const scope = input.readScopeId()
      const driver = transactionDriver(tx)
      const store = createMobileSessionStore(driver, input.options)
      return work(driver, {
        sessionStore: input.wrapSessionStore?.(store, driver, scope, revision) ?? store,
        attachmentPorts: createMobileAttachmentDeps({ ...input, driver }).port,
      })
    })
  const hasCommitWitness = async (record: HighRiskJournalRecord): Promise<boolean> => {
    if (run === undefined) throw new Error('导入提交见证查询缺少隔离事务')
    return run(async (tx) => {
      const job = await readImportJob(tx, record.txId)
      if (job === undefined) return false
      if (job.phase !== 'committed' || job.source_fingerprint !== record.scopeId ||
          job.checksum !== record.planDigest || job.last_completed_step !== 'sqlite-witness-v1') {
        throw new Error(`导入提交见证与 journal 不匹配（${record.txId}）`)
      }
      return true
    })
  }
  const activate = async (job: {
    readonly txId: string
    readonly scopeId: string
    readonly planDigest: string
    readonly sessionCount: number
    readonly fileCount: number
    readonly updatedAt: number
    readonly appendOnly: boolean
  }, work: (writer: HistoryWriter, driver: SqliteDriverPort) => Promise<void>): Promise<void> => {
    if (run === undefined) throw new Error('普通导入缺少 SQLite 隔离事务')
    const assertScope = () => {
      if (input.readScopeId() !== job.scopeId) historyFail('historyImportPlanInvalid', { reason: 'target-changed' })
    }
    await run(async (tx, revision) => {
      assertScope()
      if (await readImportJob(tx, job.txId) !== undefined) throw new Error(`导入事务 ID 已存在（${job.txId}）`)
      const driver = transactionDriver(tx)
      const options = job.appendOnly ? { ...input.options, appendOnly: true, preserveExistingObjects: true } : input.options
      const store = createMobileSessionStore(driver, options)
      await work({
        sessionStore: input.wrapSessionStore?.(store, driver, job.scopeId, revision) ?? store,
        attachmentPorts: createMobileAttachmentDeps({ ...input, driver, options }).port,
      }, driver)
      assertScope()
      const statement = await tx.prepare(`INSERT INTO import_jobs
        (id, source_fingerprint, phase, session_count, file_count, checksum, last_completed_step, updated_at, schema_version)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      await statement.run([importJobId(job.txId), job.scopeId, 'committed', job.sessionCount, job.fileCount,
        job.planDigest, 'sqlite-witness-v1', job.updatedAt, 1])
    })
  }
  return { activate, hasCommitWitness, readTarget }
}

const transactionDriver = (tx: SqliteTransactionScope): SqliteDriverPort => ({
  prepare: (sql) => tx.prepare(sql),
  exec: (sql) => tx.exec(sql),
  transaction: (run) => run(tx),
  close: async () => { throw new Error('不能关闭导入事务连接') },
})

const readExistingImportIds = async (
  driver: Pick<SqliteDriverPort, 'prepare'>,
  table: 'sessions' | 'attachment_meta' | 'file_objects',
  ids: readonly string[],
): Promise<Set<string>> => {
  const column = table === 'file_objects' ? 'attachment_id' : 'id'
  const found = new Set<string>()
  for (let offset = 0; offset < ids.length; offset += 256) {
    const batch = ids.slice(offset, offset + 256)
    const statement = await driver.prepare(`SELECT ${column} FROM ${table} WHERE ${column} IN (${batch.map(() => '?').join(', ')})`)
    for (const row of await statement.all(batch)) {
      if (typeof row[column] === 'string') found.add(row[column])
    }
  }
  return found
}

export const createAppendImportTransaction = (input: ImportWriterInput): NonNullable<MobileHistoryDepsInput['transactAppend']> => async (work) => {
  const scopeId = input.readScopeId()
  const assertScope = () => {
    if (scopeId !== input.readScopeId()) throw new Error('导入期间账户作用域已改变')
  }
  const transaction: NonNullable<RevisionStore['isolatedTransaction']> = input.transaction ??
    ((run) => runInTransaction(input.driver, (tx) => run(tx, 0)))
  return transaction(async (tx, revision) => {
    assertScope()
    const driver = transactionDriver(tx)
    const has = async (sql: string, id: string) => (await (await tx.prepare(sql)).get([id])) !== undefined
    let saveProgressListener: ((processed: number, total: number) => void | Promise<void>) | undefined
    const sessionStore = createMobileSessionStore(driver, {
      ...input.options,
      appendOnly: true,
      onSaveProgress: async (processed, total) => {
        await saveProgressListener?.(processed, total)
      },
    })
    const writer = input.wrapSessionStore?.(sessionStore, driver, scopeId, revision) ?? sessionStore
    const result = await work({
      existingSessions: (ids) => readExistingImportIds(driver, 'sessions', ids),
      existingAttachments: async (ids) => {
        const found = await readExistingImportIds(driver, 'attachment_meta', ids)
        const mapped = await readExistingImportIds(driver, 'file_objects', ids.filter((id) => !found.has(id)))
        for (const id of mapped) found.add(id)
        return found
      },
      hasSession: (id) => has('SELECT id FROM sessions WHERE id = ?', id),
      hasAttachment: async (id) => await has('SELECT id FROM attachment_meta WHERE id = ?', id) ||
        await has('SELECT attachment_id FROM file_objects WHERE attachment_id = ?', id),
      saveSession: (session) => writer.saveSession(session),
      setSaveProgress: (listener) => {
        saveProgressListener = listener
      },
      attachments: createMobileAttachmentDeps({ ...input, driver }).port,
    })
    assertScope()
    return result
  })
}

export type MobileHistoryDepsInput = {
  readonly sessionStore: SessionStorePort
  readonly attachmentPorts?: Pick<AttachmentPorts, 'readMeta' | 'writeMeta' | 'readOriginal' | 'writeOriginal'>
  readonly hash: HashFn
  /** 导入前快照守卫；缺省走本地验证守卫 */
  readonly snapshotBeforeImport?: () => Promise<{ readonly verified: boolean }>
  /** All reads and inserts in the callback share an isolated database transaction. */
  readonly transactAppend?: (work: (store: AppendStore) => Promise<AppendImportResult>) => Promise<AppendImportResult>
  readonly atomicImport?: ReturnType<typeof createAtomicHistoryImport>
  readonly coordinateImport?: (work: () => Promise<void>) => Promise<void>
  /**
   * 暂存区载体（P0-05）：导入的 staging / journal / 撤销记录都在它下面。
   * **必填**：没有 durable 暂存区就没法留 journal，「断点续作」与「真回滚」都无从谈起。
   */
  readonly files: FilePort
  /** 当前账号 scope（scope 参与暂存区与 journal 路径，账号之间不共用暂存区）。 */
  readonly scopeId: string | (() => string)
  readonly stagingDir?: string
  readonly now?: () => number
  readonly rename?: AtomicRenamePort
  /** 关键步骤注入点（生产不注入）：单测用它模拟「进程死在第 N 步之后」。 */
  readonly txnHook?: TxnHook
}

const encode = (text: string): Uint8Array => new TextEncoder().encode(text)

const describe = (error: unknown): string =>
  (error instanceof Error ? error.message : String(error)).slice(0, 200)

/** 失败原因的完整文本（不截断到 200 字；上限只防失控的超长输出）。导入失败的 reason 用它。 */
const describeFull = (error: unknown): string =>
  (error instanceof Error ? error.message : String(error)).slice(0, 4000)

// 撤销记录的类型只有一份：`@jingluo/core/data-protection` 的 `UndoRecord`（entries 口径，
// 覆盖会话/附件元数据/原件字节/草稿/设置/素材/记忆，并带保护窗口 protectUntil）。
// 本文件早期那份 `{sessions, attachments}` 的局部形状已删除 —— 两套形状正是「导入漏撤原件」的根。

/** 结清结果（启动闸门与导入入口共用同一份口径；装配层据此写启动日志）。 */
export type ImportSettlement = {
  readonly state: 'none' | 'committed' | 'rolled-back'
  readonly note: string
}

/**
 * 结清导入事务所需的依赖：比导入本身少（不要 hash、不要快照守卫、不要 export 端口）。
 * 单列一份是为了让「启动闸门」不必为了结清去造一整套导入依赖。
 */
export type ImportRecoveryInput = {
  readonly sessionStore: Pick<SessionStorePort, 'saveSession' | 'deleteSession'>
  /**
   * `deleteMeta` / `deleteOriginal` 只在**撤销「本次新增的记录」**时才用到：
   * 缺了它们，该撤销项就撤不掉 —— 那时协议保留 `applying`（如实报残留），不假装回滚成功。
   */
  readonly attachmentPorts?: Pick<AttachmentPorts, 'readMeta' | 'writeMeta' | 'readOriginal' | 'writeOriginal'> & {
    readonly deleteMeta?: (attachmentId: string) => Promise<void>
    readonly deleteOriginal?: (attachmentId: string) => Promise<void>
  }
  readonly files: FilePort
  readonly scopeId: string | (() => string)
  readonly stagingDir?: string
  readonly now?: () => number
  readonly rename?: AtomicRenamePort
  /** 摘要端口：只在写入前像 blob（旧原件字节）时需要；纯结清路径不要求接线。 */
  readonly hash?: HashFn
  readonly atomicImport?: Pick<ReturnType<typeof createAtomicHistoryImport>, 'hasCommitWitness'>
  readonly readOnlyJournal?: boolean
}

/**
 * 导入 journal / 撤销记录的**唯一一份**读写与结清实现（P0-05 复审）。
 *
 * 为什么收敛成一份：结清要从两个时点触发（启动闸门、导入入口）。两处各写一遍的话，
 * 「什么状态算结清干净」「补偿失败要不要标 rolled-back」迟早会漂成两套口径 ——
 * 而这两个口径的分歧正是「半截数据被当成已回滚」的来源。
 */
const notWiredHash = async (): Promise<string> => {
  throw new Error('结清不需要重算摘要：这条 hash 端口未接线（只有写入前像 blob 时才需要）')
}

/**
 * 导入撤销的执行顺序：**写入的严格逆序**。写入是 元数据 → 会话 → 原件，所以撤销是
 * 原件 → 会话（连同消息与 `message_attachments` 引用）→ 元数据。
 *
 * 为什么不能只靠记录里的入账顺序：`applyUndoRecord` 对 `record.entries` 取逆序执行，而旧版本
 * 把前像按 会话 → 元数据 → 原件 入账，逆序执行就成了 原件 → 元数据 → 会话：元数据先于会话被处理，
 * 引用方（本次导入写进去的消息）还在，`deleteMeta` 的引用保护（用户主动删除时是对的）把撤销拒了，
 * 回滚永远不干净。已经落盘在用户手机上的旧 journal 也是那个入账顺序，所以这里按**类型**重排，
 * 对新旧记录一视同仁；`deleteMeta` 的引用保护一个字不放宽。
 *
 * 同类型内保持记录原有相对顺序（`applyUndoRecord` 再整体逆序，所以这里先给它「执行顺序的逆序」）。
 */
const UNDO_RANK: Readonly<Record<string, number>> = {
  // 数字越小越先执行
  'attachment-original': 0,
  session: 1,
  'attachment-meta': 2,
}

const inUndoOrder = (record: UndoRecord): UndoRecord => {
  const rankOf = (kind: string): number => UNDO_RANK[kind] ?? 3
  const execution = record.entries
    .map((entry, index) => ({ entry, index }))
    // 同类型内：后入账的先执行（与 applyUndoRecord 的整体逆序一致）
    .sort((a, b) => rankOf(a.entry.kind) - rankOf(b.entry.kind) || b.index - a.index)
    .map((item) => item.entry)
  return { ...record, entries: execution.reverse() }
}

const createImportJournalKit = (input: ImportRecoveryInput) => {
  const now = input.now ?? Date.now
  const scopeOf = typeof input.scopeId === 'function' ? input.scopeId : () => input.scopeId as string
  const files = input.files as Partial<DurableFilePort>
  const rename = input.rename ?? (typeof files.renameAtomic === 'function'
    ? { rename: files.renameAtomic.bind(input.files) }
    : createFilePortRename(input.files))
  const witness = input.atomicImport?.hasCommitWitness
  const stagingRoot = input.stagingDir ?? DEFAULT_IMPORT_STAGING_DIR
  const hash = input.hash ?? notWiredHash

  /**
   * journal 路径**每次调用都按当前 scope 重新解析**（不缓存死一个账号的目录）：
   * 账号在装配之后才登录/切换时，缓存住旧 scope 会让「写 journal」与「结清 journal」
   * 落在两个不同目录上 —— 那等于没有 journal。同一个 scope 内复用同一个端口。
   */
  let cached: { readonly key: string; readonly journal: StagingJournalPort } | null = null
  const journalOf = (scope = scopeOf()): StagingJournalPort => {
    if (cached !== null && cached.key === scope) {
      return cached.journal
    }
    const created = createStagingJournal({
      files: input.files,
      rename,
      root: stagingRoot,
      scopeId: scope,
      name: 'import',
      ...(witness === undefined ? {} : { isMissing: (error) => error instanceof FilePortError && error.kind === 'not_found' }),
    })
    cached = { key: scope, journal: created }
    return created
  }

  /**
   * 导入的撤销执行器：会话（前像回写 / 新增删除）、附件元数据（前像回写 / 新增删除）、
   * 附件原件（旧字节回写 / 新增删除）。每一项失败都**如实返回**（协议据此保留 applying），
   * 不吞、不跳过。
   */
  const applyUndoEntries = async (record: UndoRecord): Promise<readonly string[]> =>
    applyUndoRecord(inUndoOrder(record), async (entry) => {
      switch (entry.kind) {
        case 'session': {
          if (entry.existed && entry.before !== null) {
            await input.sessionStore.saveSession(entry.before as Session)
            return
          }
          await input.sessionStore.deleteSession(entry.id)
          return
        }
        case 'attachment-meta': {
          if (entry.existed && entry.before !== null) {
            if (input.attachmentPorts === undefined) {
              throw new Error('附件端口未接线，前像写不回去')
            }
            await input.attachmentPorts.writeMeta(entry.before as AttachmentMeta)
            return
          }
          const deleteMeta = input.attachmentPorts?.deleteMeta
          if (deleteMeta === undefined) {
            throw new Error('本次新增的附件元数据无法删除（附件端口缺 deleteMeta）')
          }
          await deleteMeta(entry.id)
          return
        }
        case 'attachment-original': {
          if (input.attachmentPorts === undefined) {
            throw new Error('附件端口未接线，原件撤不回去')
          }
          if (entry.existed) {
            if (entry.blobPath === undefined) {
              throw new Error('前像里没有旧原件字节（blobPath 缺失）')
            }
            const bytes = await input.files.readBytes(entry.blobPath)
            await input.attachmentPorts.writeOriginal(entry.id, bytes)
            return
          }
          const deleteOriginal = input.attachmentPorts.deleteOriginal
          if (deleteOriginal === undefined) {
            throw new Error('本次新增的原件无法删除（附件端口缺 deleteOriginal）')
          }
          await deleteOriginal(entry.id)
          return
        }
        case 'draft':
        case 'settings':
        case 'app-asset':
        case 'session-memory':
        case 'record': {
          throw new Error(`导入事务不该出现 ${entry.kind} 类撤销项（导入只写会话与附件）`)
        }
      }
    })

  /**
   * 结清（幂等）：实现只有一处 —— core 的 `settlePendingJournal`（恢复/导入/迁移/批删共用）。
   * 语义见文件头「断点续作」：`applying` 撤不干净就保留 applying 并抛错，绝不标 `rolled-back`。
   */
  const settle = async (scope = scopeOf()): Promise<TxnSettlement> =>
    settlePendingJournal({
      journal: journalOf(scope),
      files: input.files,
      hash,
      now,
      applyUndo: (record) => {
        if (scopeOf() !== scope || record.scopeId !== scope) throw new Error('无法结清其他账户的导入前像')
        return applyUndoEntries(record)
      },
      ...(witness === undefined ? {} : { hasCommitWitness: (record) => {
        if (record.scopeId !== scope || record.operation !== 'import') throw new Error('导入 journal 的作用域或操作不匹配')
        return witness(record)
      } }),
    })

  return { journalOf, applyUndoEntries, settle }
}

/**
 * 启动闸门（**统一**版）：结清**所有**高风险事务 —— 导入 + 恢复 + 迁移 + 批删。
 *
 * 缺陷（复审第 4 条）：旧版只 `settlePendingImport()`，恢复事务停在 `applying` 时启动照样放行。
 * 现在恢复侧在装配 `createMobileDataProtectionDeps` 时把自己的结清器登记进
 * core 的 settlement 表（见 `registerSettlementParticipant`），这里用同一个
 * `settleAllPending()` 一起跑 —— 两套语义不可能再分叉。
 *
 * 语义仍是失败关闭：任何一个结清器不清就抛错，装配层据此拒绝进入正常模式。
 */
export const settlePending = async (input: ImportRecoveryInput): Promise<TxnSettlement> => {
  const kit = createImportJournalKit(input)
  if (input.readOnlyJournal === true) {
    const record = await kit.journalOf().read()
    if (record?.state === 'staged' || record?.state === 'applying') {
      throw new Error('当前浏览器不能跨标签页安全地结清导入，请使用支持 Web Locks 的安全上下文')
    }
    const others = await settleAllPending()
    return summarizeSettlements(others)
  }
  const importSettlement = await kit.settle()
  const others = await settleAllPending()
  return summarizeSettlements([importSettlement, ...others])
}

/** 历史名字（装配层按它调用）：语义已升级为「结清所有高风险事务」。 */
export const settlePendingImport = settlePending

export const createMobileHistoryDeps = (input: MobileHistoryDepsInput): FeaturePorts['history'] => {
  const now = input.now ?? Date.now
  const scopeOf = typeof input.scopeId === 'function' ? input.scopeId : () => input.scopeId as string
  let txCounter = 0

  const exportPorts: ExportPorts = {
    readSessions: async (sessionIds) => {
      const ids =
        sessionIds !== undefined
          ? [...sessionIds]
          : (await input.sessionStore.loadSessionSummaries()).map((summary) => summary.id)
      const loaded: ArchiveSession[] = []
      for (const id of ids) {
        const session = await input.sessionStore.loadSession(id)
        if (session !== undefined) {
          loaded.push(sessionToArchiveSession(session))
        }
      }
      return loaded
    },
    iterateSessions: async function* (sessionIds) {
      const ids =
        sessionIds !== undefined
          ? [...sessionIds]
          : (await input.sessionStore.loadSessionSummaries()).map((summary) => summary.id)
      for (const id of ids) {
        const session = await input.sessionStore.loadSession(id)
        if (session !== undefined) {
          yield sessionToArchiveSession(session)
        }
      }
    },
    readOriginal: async (attachmentId) => {
      if (input.attachmentPorts === undefined) {
        return undefined
      }
      return input.attachmentPorts.readOriginal(attachmentId)
    },
    hash: input.hash,
  }

  /**
   * 导入 journal / 撤销记录的读写与结清**只有一份实现**（`createImportJournalKit`）：
   * 启动闸门（`settlePendingImport`）与导入入口（`beginTransaction`）用的是同一份语义，
   * 不允许「启动时按一套判、导入时按另一套判」。
   */
  const kit = createImportJournalKit(input)
  const { applyUndoEntries } = kit

  let commitQueue: Promise<unknown> = Promise.resolve()
  const beginTransaction = async (
    beforeApply?: (writer: HistoryWriter, driver?: SqliteDriverPort) => Promise<void>,
    plannedSessions?: ReadonlyMap<string, Session | null>,
    appendOnly = false,
  ): Promise<ImportTransaction> => {
    const scopeId = scopeOf()
    const journal = kit.journalOf(scopeId)
    const txId = `i-${now()}-${(txCounter += 1)}`
    const stagedSessions = new Map<string, ArchiveSession>()
    const stagedAttachments = new Map<string, AttachmentMeta>()
    const stagedOriginals = new Map<string, Uint8Array>()
    const stagedLazyOriginals = new Map<string, LazyArchiveOriginal>()

    let state: 'open' | 'committed' | 'rolled-back' = 'open'
    /** 事务本体（协议句柄）：只有 commit() 真正开始写主库时才建。 */
    let txn: HighRiskTxn | null = null
    /**
     * 第一次 rollback 的残留。`commit()` 的失败路径会先回滚一次，`commitImport` 随后再调一次
     * `rollback()`（幂等）：若第二次直接 return，它就看不到残留，把 `rollback: 'failed'`
     * 报成 `'ok'`（设备上 journal 停在 applying，错误却说回滚正常）。所以残留要**记住并重抛**。
     */
    let rollbackResidue: Error | null = null
    const atomicImport = input.atomicImport
    let witnessActivationStarted = false
    const assertScope = () => {
      if (scopeId !== scopeOf()) historyFail('historyImportPlanInvalid', { reason: 'target-changed' })
    }

    const rollback = async (): Promise<void> => {
      if (state === 'rolled-back') {
        if (rollbackResidue !== null) {
          throw rollbackResidue
        }
        return
      }
      if (state === 'committed') {
        // 已提交的事务不在这里撤销：上游不会这么调；真撤销要另开一次导入。
        throw new Error('导入事务已提交，不能用 rollback() 撤销（请重新导入覆盖）')
      }
      if (txn === null) {
        // 还没激活（暂存都没开始）：主库一个字节都没动。
        state = 'rolled-back'
        return
      }
      const outcome = await txn.rollback('导入失败')
      state = 'rolled-back'
      if (!outcome.ok) {
        // 回滚有残留 ⇒ 保留 applying + 撤销记录（协议已写好 journal），如实抛错。
        rollbackResidue = new Error(
          `导入回滚有残留 ${outcome.problems.length} 项（journal 保留 applying，下次启动继续结清）：${outcome.problems.join('; ')}`,
        )
        throw rollbackResidue
      }
    }

    const commit = async (): Promise<void> => {
      assertScope()
      await kit.settle(scopeId)
      assertScope()
      if (state !== 'open') {
        throw new Error(`导入事务状态是 ${state}，不能重复提交`)
      }
      const created = createHighRiskTxn({
        operation: 'import',
        scopeId: scopeOf(),
        txId,
        targetId: txId,
        journal,
        files: input.files,
        hash: input.hash,
        now,
        applyUndo: applyUndoEntries,
        ...(input.txnHook === undefined ? {} : { hook: input.txnHook }),
      })
      txn = created

      try {
        // ① 暂存：全部对象写进暂存区（主库未动；懒原件逐条读取并写入暂存文件，不在 JS 堆同时驻留多份原件）
        const staged = await created.stageObjects([
          ...[...stagedSessions.entries()].map(([id, session]) => ({
            id: `session:${id}`,
            bytes: encode(JSON.stringify(session)),
          })),
          ...[...stagedAttachments.entries()].map(([id, meta]) => ({
            id: `attachment-meta:${id}`,
            bytes: encode(JSON.stringify(meta)),
          })),
          ...[...stagedOriginals.entries()].map(([id, bytes]) => ({ id: `attachment-original:${id}`, bytes })),
          ...[...stagedLazyOriginals.entries()].map(([id, lazy]) => ({
            id: `attachment-original:${id}`,
            byteLength: lazy.byteLength,
            ...(lazy.sha256 === undefined ? {} : { sha256: lazy.sha256 }),
            readBytes: lazy.readBytes,
          })),
        ])
        const stagedOriginalInfo = new Map<string, { readonly path: string; readonly sha256: string; readonly byteLength: number }>()
        for (const item of staged) {
          if (item.id.startsWith('attachment-original:')) {
            stagedOriginalInfo.set(item.id.slice('attachment-original:'.length), {
              path: item.path,
              sha256: item.sha256,
              byteLength: item.byteLength ?? item.bytes.byteLength,
            })
          }
        }

        // ② journal `staged`
        const planDigest = (
          await input.hash(encode(JSON.stringify(staged.map((item) => `${item.id}:${item.sha256}`))))
        ).toLowerCase()
        await created.markStaged({ objectCount: staged.length, planDigest })

        // ③ 校验：逐对象回读、比 sha256 与字节数（不通过就不激活）
        await created.verifyStaged(staged)

        const allOriginalIds = [...new Set([...stagedOriginals.keys(), ...stagedLazyOriginals.keys()])]
        if (atomicImport === undefined) {
          const queries: BeforeImageQuery[] = [
            ...[...stagedAttachments.keys()].map((id): BeforeImageQuery => ({ kind: 'attachment-meta', id })),
            ...[...stagedSessions.keys()].map((id): BeforeImageQuery => ({ kind: 'session', id })),
            ...allOriginalIds.map((id): BeforeImageQuery => ({ kind: 'attachment-original', id })),
          ]
          const entries = await collectBeforeImages({
            queries,
            undo: created.undo,
            read: async (query): Promise<BeforeImageRead> => {
              if (query.kind === 'session') {
                const session = await input.sessionStore.loadSession(query.id)
                return session === undefined ? { existed: false } : { existed: true, before: session }
              }
              if (query.kind === 'attachment-meta') {
                const meta = await input.attachmentPorts?.readMeta(query.id)
                return meta === undefined ? { existed: false } : { existed: true, before: meta }
              }
              if (query.kind === 'attachment-original') {
                const bytes = await input.attachmentPorts?.readOriginal(query.id)
                return bytes === undefined ? { existed: false } : { existed: true, before: null, blob: bytes }
              }
              throw new Error(`导入事务不采这类前像：${query.kind}`)
            },
          })
          await created.point('before-images')
          // A rejected check leaves the legacy journal staged, so rollback skips before-images.
          await beforeApply?.(input)
          assertScope()
          await created.markApplying({
            schema: 1,
            operation: 'import',
            txId,
            scopeId,
            createdAt: now(),
            protectUntil: now() + DEFAULT_PROTECT_WINDOW_MS,
            entries,
          })
        }

        const apply = async ({ sessionStore, attachmentPorts }: HistoryWriter) => {
          // Sessions reference attachment metadata. Original publication also reads the metadata digest.
          for (const meta of stagedAttachments.values()) {
            if (attachmentPorts === undefined) throw new Error(`附件元数据 ${meta.id} 无法写入：attachmentPorts 未接线`)
            await attachmentPorts.writeMeta(meta)
          }
          for (const archiveSession of stagedSessions.values()) {
            await sessionStore.saveSession(archiveSessionToSession(archiveSession))
          }
          await created.point('apply-structured')

          const verifyOriginalDigest = async (id: string, expectedShaLower: string, expectedLength: number) => {
            const back = await attachmentPorts?.readOriginal(id)
            if (!(back instanceof Uint8Array)) throw new Error(`原件 ${id} 写完读不回来`)
            if (back.byteLength !== expectedLength) {
              throw new Error(`原件 ${id} 回读长度 ${back.byteLength} ≠ ${expectedLength}`)
            }
            if ((await input.hash(back)).toLowerCase() !== expectedShaLower) {
              throw new Error(`原件 ${id} 回读 sha256 不符`)
            }
          }
          for (const id of allOriginalIds) {
            if (attachmentPorts === undefined) throw new Error(`附件原件 ${id} 无法写入：attachmentPorts 未接线`)
            const info = stagedOriginalInfo.get(id)
            const inMem = stagedOriginals.get(id)
            const lazy = stagedLazyOriginals.get(id)
            const bytes =
              inMem ??
              (info !== undefined
                ? await input.files.readBytes(info.path)
                : lazy !== undefined
                  ? await lazy.readBytes()
                  : undefined)
            if (bytes === undefined) {
              throw new Error(`附件原件 ${id} 暂存字节缺失`)
            }
            const expectedSha = info !== undefined ? info.sha256 : (await input.hash(bytes)).toLowerCase()
            try {
              await attachmentPorts.writeOriginal(id, bytes)
            } catch (error) {
              if (appendOnly && error instanceof FilePortError && (error.kind === 'not_found' || error.kind === 'corrupt')) {
                historyFail('historyImportPlanInvalid', { reason: 'original-store-unverified', attachmentId: id })
              }
              throw error
            }
            await verifyOriginalDigest(id, expectedSha, bytes.byteLength)
          }
          await created.point('publish-originals')

          const verifyProblems: string[] = []
          for (const [id, archiveSession] of stagedSessions) {
            try {
              const back = await sessionStore.loadSession(id)
              if (back === undefined) {
                verifyProblems.push(`session:${id}: 写完读不回来`)
              } else if (back.messages.length !== archiveSession.messages.length) {
                verifyProblems.push(`session:${id}: 消息数 ${back.messages.length} ≠ ${archiveSession.messages.length}`)
              }
            } catch (error) {
              verifyProblems.push(`session:${id}: 回读失败（${describe(error)}）`)
            }
          }
          for (const id of allOriginalIds) {
            try {
              const info = stagedOriginalInfo.get(id)
              if (info !== undefined) {
                await verifyOriginalDigest(id, info.sha256, info.byteLength)
              } else {
                const bytes = stagedOriginals.get(id)
                if (bytes === undefined) throw new Error(`原件 ${id} 暂存缺失`)
                await verifyOriginalDigest(id, (await input.hash(bytes)).toLowerCase(), bytes.byteLength)
              }
            } catch (error) {
              verifyProblems.push(`attachment:${id}: 回读失败（${describe(error)}）`)
            }
          }
          if (verifyProblems.length > 0) throw new Error(`导入后回读核对失败：${verifyProblems.join('; ')}`)
          await created.point('verify-readback')
        }

        if (atomicImport === undefined) {
          await apply(input)
        } else {
          await atomicImport.activate({ txId, scopeId, planDigest, sessionCount: stagedSessions.size,
            fileCount: allOriginalIds.length, updatedAt: now(), appendOnly }, async (writer, driver) => {
            await beforeApply?.(writer, driver)
            if (appendOnly) {
              for (const id of stagedSessions.keys()) {
                if (await readImportRow(driver, 'SELECT id FROM sessions WHERE id = ?', id) !== undefined ||
                    await readImportRow(driver, 'SELECT session_id FROM messages WHERE session_id = ?', id) !== undefined ||
                    await readImportRow(driver, 'SELECT session_id FROM message_attachments WHERE session_id = ?', id) !== undefined) {
                  historyFail('historyImportPlanInvalid', { reason: 'target-changed', sessionId: id })
                }
              }
              for (const id of stagedAttachments.keys()) {
                const { meta, original } = await readAttachmentRows(driver, id)
                if (meta !== undefined || original !== undefined ||
                    await readImportRow(driver, 'SELECT attachment_id FROM message_attachments WHERE attachment_id = ?', id) !== undefined ||
                    await readImportRow(driver, 'SELECT attachment_id FROM attachment_texts WHERE attachment_id = ?', id) !== undefined) {
                  historyFail('historyImportPlanInvalid', { reason: 'target-changed', attachmentId: id })
                }
              }
            }
            witnessActivationStarted = true
            await created.markApplyingWithWitness()
            await apply(writer)
          })
          // A successful SQL commit is authoritative even if file journal cleanup fails.
          state = 'committed'
          try {
            await created.markCommitted(`已提交：会话 ${stagedSessions.size}、附件 ${stagedAttachments.size}`)
          } catch {
            // The next startup or import will settle the applying journal using the durable witness.
          }
          return
        }
        await created.markCommitted(`已提交：会话 ${stagedSessions.size}、附件 ${stagedAttachments.size}`)
        state = 'committed'
      } catch (error) {
        if (witnessActivationStarted) {
          try {
            const settled = await kit.settle(scopeId)
            if (settled.txId !== txId || settled.state === 'none') throw new Error('无法读取本次激活 journal')
            if (settled.state === 'committed') {
              state = 'committed'
              return
            }
          } catch (settleError) {
            rollbackResidue = new Error(describeFull(settleError))
          }
          state = 'rolled-back'
        }
        // commitImport 会再调一次 rollback。见证路径只读证据，前像路径重放旧记录。
        let rollbackError: unknown
        try {
          await rollback()
        } catch (thrown) {
          rollbackError = thrown
        }
        if (rollbackError === undefined && isHistoryError(error)) throw error
        const suffix = rollbackError === undefined ? '' : `（回滚有残留：${describeFull(rollbackError)}）`
        throw new Error(`${describeFull(error)}${suffix}`)
      }
    }

    return {
      putSession: async (session) => {
        if (state !== 'open') {
          throw new Error(`导入事务状态是 ${state}，不能再 putSession`)
        }
        stagedSessions.set(session.id, session)
      },
      readSession: async (sessionId) => {
        const staged = stagedSessions.get(sessionId)
        if (staged !== undefined) {
          return staged
        }
        const loaded = plannedSessions === undefined ? await input.sessionStore.loadSession(sessionId) : plannedSessions.get(sessionId) ?? undefined
        return loaded === undefined ? undefined : sessionToArchiveSession(loaded)
      },
      putAttachment: async (meta) => {
        if (state !== 'open') {
          throw new Error(`导入事务状态是 ${state}，不能再 putAttachment`)
        }
        stagedAttachments.set(meta.id, meta)
      },
      putOriginal: async (attachmentId, bytes) => {
        if (state !== 'open') {
          throw new Error(`导入事务状态是 ${state}，不能再 putOriginal`)
        }
        stagedLazyOriginals.delete(attachmentId)
        stagedOriginals.set(attachmentId, bytes)
      },
      putLazyOriginal: async (attachmentId, lazy) => {
        if (state !== 'open') {
          throw new Error(`导入事务状态是 ${state}，不能再 putLazyOriginal`)
        }
        stagedOriginals.delete(attachmentId)
        stagedLazyOriginals.set(attachmentId, lazy)
      },
      commit: () => {
        const pending = commitQueue.then(() => input.coordinateImport?.(commit) ?? commit())
        commitQueue = pending.catch(() => undefined)
        return pending
      },
      rollback,
    }
  }

  const commitPorts: ImportCommitPorts = {
    hash: input.hash,
    beginTransaction,
  }

  const protection: ProtectionPort = {
    run: async <T>(work: (receipt: ProtectionReceipt) => Promise<T>): Promise<T> => {
      if (input.snapshotBeforeImport !== undefined) {
        const snap = await input.snapshotBeforeImport()
        if (!snap.verified) {
          throw new Error('导入前快照未通过校验，拒绝执行覆盖导入')
        }
      }
      const receipt: ProtectionReceipt = Object.freeze({
        operation: IMPORT_PROTECTION_OPERATION,
        verified: true,
      })
      return work(receipt)
    },
  }

  const appendProtection: ProtectionPort = {
    run: (work) => work({ operation: 'import-append-only', verified: true }),
  }

  const prepareImport: NonNullable<FeaturePorts['history']['prepareImport']> = async (document, strategy) => {
    const readAtomicTarget = strategy === 'skip' ? input.atomicImport?.readTarget : undefined
    const sessionIds = [...new Set(document.sessions.map(({ id }) => id))].sort()
    const attachmentIds = [...new Set(document.sessions.flatMap(({ messages }) =>
      messages.flatMap(({ attachments }) => attachments.map(({ id }) => id))))].sort()
    const scope = scopeOf()
    const assertScope = () => {
      if (scopeOf() !== scope) {
        historyFail('historyImportPlanInvalid', { reason: 'target-changed' })
      }
    }
    const readTarget = async ({ sessionStore, attachmentPorts }: HistoryWriter) => {
      assertScope()
      const sessions = []
      const attachments = []
      for (const id of sessionIds) {
        const session = await sessionStore.loadSession(id)
        sessions.push({ id, session: session ?? null })
      }
      for (const id of attachmentIds) {
        const meta = await attachmentPorts?.readMeta(id)
        const bytes = await attachmentPorts?.readOriginal(id)
        const original = bytes === undefined ? null : await input.hash(bytes)
        attachments.push({ id, meta: meta ?? null, original })
      }
      assertScope()
      return { sessions, attachments }
    }
    // Missing CAS bytes are distinct from an absent mapping. Skip plans only need SQL state.
    const readAppendTarget = async (driver: SqliteDriverPort, { sessionStore, attachmentPorts }: HistoryWriter) => {
      assertScope()
      const sessions = []
      const attachments = []
      const existingSessions = new Set<string>()
      const writtenReferences = new Set<string>()
      const present = await readExistingImportIds(driver, 'sessions', sessionIds)
      for (const id of sessionIds) {
        // Existing rows still need full validation and comparison for the commit recheck.
        const session = present.has(id) ? await sessionStore.loadSession(id) : undefined
        if (present.has(id) && session === undefined) {
          historyFail('historyImportPlanInvalid', { reason: 'target-changed', sessionId: id })
        }
        sessions.push({ id, session: session ?? null })
        if (session !== undefined) existingSessions.add(id)
      }
      for (const session of document.sessions) {
        if (existingSessions.has(session.id)) continue
        for (const message of session.messages) {
          for (const attachment of message.attachments) writtenReferences.add(attachment.id)
        }
      }
      for (const id of writtenReferences) {
        const rows = await readAttachmentRows(driver, id)
        if (rows.meta === undefined && rows.original !== undefined) {
          historyFail('historyImportPlanInvalid', { reason: 'original-mapping-without-metadata', attachmentId: id })
        }
        const meta = await attachmentPorts?.readMeta(id)
        attachments.push({ id, meta: meta ?? null, original: null, rows })
      }
      assertScope()
      return { sessions, attachments }
    }
    const target = readAtomicTarget === undefined ? await readTarget(input) : await readAtomicTarget(readAppendTarget)
    const plannedSessions = new Map(target.sessions.map(({ id, session }) => [id, session]))
    const expected = JSON.stringify(target)
    const beforeApply = async (writer: HistoryWriter, driver?: SqliteDriverPort) => {
      const actual = readAtomicTarget === undefined ? await readTarget(writer) :
        driver === undefined ? undefined : await readAppendTarget(driver, writer)
      if (JSON.stringify(actual) !== expected) {
        historyFail('historyImportPlanInvalid', { reason: 'target-changed' })
      }
    }
    return {
      existing: {
        sessionIds: target.sessions.filter(({ session }) => session !== null).map(({ id }) => id),
        attachments: target.attachments.filter(({ meta, original }) => meta !== null || original !== null)
          .map(({ id, meta, original }) => ({ id, sha256: meta?.sha256 ?? original })),
      },
      commit: async (data) => {
        if (strategy !== undefined && data.plan.strategy !== strategy) {
          historyFail('historyImportPlanInvalid', { reason: 'strategy-changed' })
        }
        return commitImport({ ...data, document }, {
          hash: input.hash,
          beginTransaction: () => {
            assertScope()
            return beginTransaction(beforeApply, plannedSessions, readAtomicTarget !== undefined)
          },
        }, readAtomicTarget === undefined ? protection : appendProtection)
      },
    }
  }

  const transactAppend = input.transactAppend
  const append: FeaturePorts['history']['append'] = transactAppend === undefined ? undefined :
    ({ document, originals, lazyOriginals, onSessionProcessed, onWorkProgress }) => transactAppend(async (store) => {
      const reserved = new Set(document.sessions.flatMap((session) =>
        session.messages.flatMap((message) => message.attachments.map(({ id }) => id))))
      const existingSessions = await store.existingSessions?.([...new Set(document.sessions.map(({ id }) => id))])
      const existingAttachments = await store.existingAttachments?.([...reserved])
      const plannedSeenAttachments = new Set<string>()
      const sessionPlanWeight = document.sessions.map((archive) => {
        if (existingSessions?.has(archive.id) === true) {
          return { attachmentUnits: 0, sessionUnits: 1 }
        }
        let attachmentUnits = 0
        for (const message of archive.messages) {
          for (const attachment of message.attachments) {
            if (!plannedSeenAttachments.has(attachment.id)) {
              plannedSeenAttachments.add(attachment.id)
              attachmentUnits += 1
            }
          }
        }
        return {
          attachmentUnits,
          sessionUnits: Math.max(1, archive.messages.length),
        }
      })
      const totalWork = sessionPlanWeight.reduce((sum, item) => sum + item.attachmentUnits + item.sessionUnits, 0)
      const savedSessions = new Set<string>()
      const imported = new Map<string, string>()
      let added = 0
      let skipped = 0
      let attachments = 0
      let completedWork = 0
      const reportProcessed = () => onSessionProcessed?.(added + skipped, document.sessions.length)
      const reportWork = async (processed = completedWork): Promise<void> => {
        if (onWorkProgress !== undefined) {
          await onWorkProgress(Math.min(totalWork, processed), totalWork)
        }
      }
      reportProcessed()
      await reportWork(0)
      for (let sessionIndex = 0; sessionIndex < document.sessions.length; sessionIndex += 1) {
        const archive = document.sessions[sessionIndex]
        if (archive === undefined) continue
        const planWeight = sessionPlanWeight[sessionIndex] ?? { attachmentUnits: 0, sessionUnits: 1 }
        const sessionStartWork = completedWork
        const sessionEndWork = sessionStartWork + planWeight.attachmentUnits + planWeight.sessionUnits
        if (savedSessions.has(archive.id) || (existingSessions?.has(archive.id) ?? await store.hasSession(archive.id))) {
          skipped += 1
          completedWork = sessionEndWork
          reportProcessed()
          await reportWork()
          continue
        }
        const session = archiveSessionToSession(archive)
        let doneAttachmentUnits = 0
        for (const message of archive.messages) {
          for (const attachment of message.attachments) {
            if (imported.has(attachment.id)) continue
            let id = attachment.id
            if (existingAttachments?.has(id) ?? await store.hasAttachment(id)) {
              // The archive's ID may refer to different content or to an original that is missing locally.
              // Allocate an independent reference so neither the original nor its metadata can be overwritten.
              const prefix = `history-${await input.hash(encode(id))}`
              let suffix = 0
              do {
                id = `${prefix}-${suffix++}`
              } while (reserved.has(id) || await store.hasAttachment(id))
            }
            reserved.add(id)
            const lazy = lazyOriginals?.get(attachment.id)
            const bytes = lazy !== undefined ? await lazy.readBytes() : originals.get(attachment.id)
            const sha256 = bytes === undefined ? '' : await input.hash(bytes)
            if (bytes !== undefined && (bytes.byteLength !== attachment.size || sha256 !== attachment.sha256)) {
              historyFail('historyOriginalHashMismatch', { attachmentId: attachment.id })
            }
            await store.attachments.writeMeta({
              id, name: attachment.name, mimeType: attachment.mimeType, size: attachment.size, sha256,
            })
            if (bytes !== undefined) {
              await store.attachments.writeOriginal(id, bytes)
              const original = await store.attachments.readOriginal(id)
              if (original === undefined || await input.hash(original) !== sha256) {
                historyFail('historyOriginalHashMismatch', { attachmentId: attachment.id })
              }
              attachments += 1
            }
            imported.set(attachment.id, id)
            if (doneAttachmentUnits < planWeight.attachmentUnits) {
              doneAttachmentUnits += 1
              completedWork = sessionStartWork + doneAttachmentUnits
              await reportWork()
            }
          }
        }
        const sessionBaseWork = sessionStartWork + planWeight.attachmentUnits
        completedWork = sessionBaseWork
        const msgWeight = planWeight.sessionUnits
        store.setSaveProgress?.(async (doneMessages, totalMessages) => {
          if (totalMessages <= 0) return
          const delta = Math.min(msgWeight - 1, Math.floor((doneMessages * msgWeight) / totalMessages))
          if (delta > 0) {
            await reportWork(sessionBaseWork + delta)
          }
        })
        try {
          await store.saveSession({
            ...session,
            messages: session.messages.map((message) => message.role === 'assistant' ? message : {
              ...message,
              files: message.files.map((file) => ({ ...file, id: imported.get(file.id) ?? file.id })),
            }),
          })
        } finally {
          store.setSaveProgress?.(undefined)
        }
        savedSessions.add(archive.id)
        added += 1
        completedWork = sessionEndWork
        reportProcessed()
        await reportWork()
      }
      return { added, skipped, attachments }
    })

  return {
    export: exportPorts,
    commit: commitPorts,
    protection,
    prepareImport,
    ...(append === undefined ? {} : { append }),
  }
}
