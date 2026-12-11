/**
 * IndexedDB 会话仓储真源（Monorepo 解耦 Phase 3 · P3-i 的 IDB 切片）。
 *
 * 为什么在这里：Web 端的会话 / 摘要 / 附件原件仓储原先整份住在 `src/services/chat/db.ts`
 * （813 行，业务口径 + IndexedDB 机制混在一份文件里）。Phase 3 把「平台库 + 持久化机制」
 * 沉到基础设施包，业务侧只留一个 `export *` 门面（`src/services/chat/db.ts`）。
 *
 * 为什么只有这一份文件、不再拆 schema.ts / connection.ts：本文件是全仓**唯一**允许
 * `import 'idb'` 的 IDB 仓储落点（`scripts/check-mono-boundaries.mjs` 的 PLATFORM_ISOLATION
 * 逐文件比对路径）。拆成两个文件就必须在两处 import 'idb'，门禁当场红。所以
 * 「schema + 连接 + 仓储事务」都在这里，用小节分隔。
 *
 * 为什么不认识 `Session`：`packages/infrastructure` 不得依赖业务域（MONO-INFRA-NO-DOMAIN 的
 * 同一条理由），而 `Session` / `SessionSummary` 的真源是 `src/services/contracts/chat.ts`。
 * 于是这里用**泛型 + 映射端口**（`IdbSessionMapper`）表达分工：
 *   · 本文件管**机制**：建库升级、连接单例、事务、`fileIds` 多值索引计数、孤儿原件清理；
 *   · 调用方管**口径**：什么算一条摘要、哪些原件被引用、落盘前怎么归一化、置顶键怎么长。
 * 两边都不必迁就对方的类型，也没有一处 `as any`。
 *
 * Blob 边界：IndexedDB 在浏览器里原生存 `Blob`，库格式本切片**不动**（改格式要迁移真机上的库）。
 * 因此：**已存在**的 `loadFile(): Promise<Blob | undefined>` 保持原签名（10 处调用方 +
 * 合同套件按它断言，不许破坏）；本次**新增**的 `loadFileBytes()` 返回 `Uint8Array`
 * （= `@jingluo/contracts/storage` 的 `BinarySource` 口径），在读取边缘一次性转换 ——
 * 新的公开契约不再把浏览器对象漏出包外。
 */
import { openDB, type IDBPDatabase, type IDBPTransaction, type StoreNames } from 'idb'
import type { CompactionStorePort } from '@jingluo/contracts/context'

import { CompactionStoreError } from '../compaction/shared.js'

/** 会话库名：线上 2.0.2 起就是这个字面量；migration journal 前缀与只读探查都复用它。 */
export const CHAT_DB_NAME = 'chat-demo'

/**
 * IndexedDB 存储结构版本；新增或调整存储、索引时递增。
 *
 * W13-01：12 → 15，与线上 2.0.2 的 `DB_VERSION = 15` 对齐。差的三步是
 * v13（`attachments` + `attachmentTexts`）、v14（`sessionMemory`）、v15（`sessionSummaries.branchOf` 索引）。
 * 升级回调见 `upgradeChatDB`：只建结构，不搬数据，任何一步都可重复执行。
 */
export const DB_VERSION = 15

/** 应用级素材（如聊天背景图）：按固定 key 存取，与会话/附件数据互不影响。 */
export type StoredAsset = { key: string; blob: Blob; updatedAt: number }

/**
 * v13 起：文档附件元数据（主键 `id`；`sha256` / `parsedTextPath` 两个索引供「同内容还有没有人引用」计数用）。
 *
 * 字段集合与线上 2.0.2 的 `DocumentAttachment` 一致（`filename` / `mimeType` / `size` / `sha256` /
 * `localPath` / `parsedTextPath` / `status` / `parserVersion` / `createdAt` …）。
 * 本包只用它做**结构声明**（建库 + 迁移桥读写），不在这里断言 UI 语义，所以用开放索引签名：
 * 2.0.2 后续加的字段不会被一份过期的类型定义挡住。
 */
export type StoredAttachmentRecord = { id: string; [field: string]: unknown }

/** v13 起：附件解析全文（主键 `key` = `${sha256}:${parserVersion}`，`sha256` 索引用于反查引用）。 */
export type StoredAttachmentText = { key: string; [field: string]: unknown }

/** v14 起：窗口记忆（主键 `id` = `${sessionId}:${key}`，`sessionId` 索引用于按会话取全量 / 整批删除）。 */
export type StoredSessionMemory = { id: string; [field: string]: unknown }

/** 原件行的最小形状：主键 `id` + 字节在 `blob` 里（旧契约的 `StoredFile` 正是这个形状）。 */
export type StoredBlobRow = { id: string; blob: Blob }

/** 持久摘要行 = 域摘要 + 被引用的原件 id（`fileIds` 多值索引让「还有没有人引用」能按索引计数）。 */
export type StoredSummaryOf<TSummary> = TSummary & { fileIds: string[] }

/**
 * 库结构声明（泛型版 `ChatDB`）：store / 索引集合与线上 2.0.2 逐字一致，只有值类型由调用方给。
 *
 * 为什么用 type alias 而不是 `interface ... extends DBSchema`：`idb` 的 `openDB<DBTypes extends
 * DBSchema | unknown>` 约束对任何类型都成立，不需要继承那张字符串索引签名；而泛型 interface
 * 去 extend `DBSchema` 反而要补齐索引签名，等于给每个 store 加一条无意义的开放键。
 */
export type ChatDBSchema<
  TSession,
  TSummary extends { id: string },
  TFile extends StoredBlobRow,
> = {
  /** 当前使用的会话，界面读写都在这里 */
  sessions: { key: string; value: TSession }
  sessionSummaries: {
    key: string
    value: StoredSummaryOf<TSummary>
    /** `branchOf` 是 v15 加的索引（#831 会话级分支）：老记录没有该字段，自然不进索引。 */
    indexes: { fileIds: string; branchOf: string }
  }
  /** 当前使用的文件原件 */
  files: { key: string; value: TFile }
  /**
   * 历史导入的暂存：导入过程中会话与原件只写入这两个存储，`sessions` / `files` 保持不变；
   * 全部校验通过后在一个事务中替换正式数据并清空暂存，失败时只清空暂存。
   */
  sessionsStaging: { key: string; value: TSession }
  filesStaging: { key: string; value: TFile }
  /** 应用素材：聊天背景等全局资源，主键是固定 key，不随会话删除 */
  appAssets: { key: string; value: StoredAsset }
  /** v13（#480）：文档附件元数据，与消息分表存，消息只存 id 引用 */
  attachments: { key: string; value: StoredAttachmentRecord; indexes: { sha256: string; parsedTextPath: string } }
  /** v13（#480）：附件解析全文，按 `sha256:parserVersion` 去重缓存 */
  attachmentTexts: { key: string; value: StoredAttachmentText; indexes: { sha256: string } }
  /** v14（#399）：会话级窗口记忆，主键里带会话 ID，天然按会话隔离 */
  sessionMemory: { key: string; value: StoredSessionMemory; indexes: { sessionId: string } }
}

/** 域类型收窄后的连接句柄。 */
export type ChatIdb<TSession, TSummary extends { id: string }, TFile extends StoredBlobRow> = IDBPDatabase<
  ChatDBSchema<TSession, TSummary, TFile>
>

/** 单例连接只关心 store 名字：值类型由 `getChatIdb<>` 收窄（见 `narrow` 注释）。 */
type AnyChatSchema = ChatDBSchema<unknown, { id: string }, StoredBlobRow>

/**
 * 库结构升级回调：**只新增、不迁移、不清空**（v12→v13、v13→v14、v14→v15 一律如此）。
 *
 * 为什么单独导出：升级路径必须能在**一个历史版本的真库**上被用例跑同一份回调
 * （`tests/unit/w13-01-bridge-v15.test.mjs` 造 v12 真库 → 升到 15 → 逐项断言 store / 索引 /
 * 旧数据都在）。用例里另写一份 schema 就等于把被验的东西换成替身，替身漂移时不会报错。
 * 版本号的唯一来源仍是 `openDB(..., DB_VERSION, ...)` 上的那个常量。
 *
 * 三条口径：
 *  1. **只加不删**：老壳升过级才有 v13–v15 的三张表，新装直接建齐；任何时候都不重建、不清空。
 *  2. **每一步都有 `contains` 守卫**：v12 库升到 15 会依次穿过 v13/v14/v15 三段，新装（oldVersion = 0）
 *     会一口气全建 —— 守卫保证两条路径都不会因「已存在」抛错（`createIndex` 重复建会抛 ConstraintError）。
 *  3. **数据一行不动**：这里只建结构。真机上的数据搬运归 W8-12/W11-02 的迁移桥，与本回调无关。
 */
export const upgradeChatDB = (
  db: IDBPDatabase<AnyChatSchema>,
  _oldVersion: number,
  _newVersion: number | null,
  tx: IDBPTransaction<AnyChatSchema, StoreNames<AnyChatSchema>[], 'versionchange'>,
): void => {
  // 初始化当前格式需要的存储与索引，不迁移旧消息。
  for (const name of ['sessions', 'files', 'sessionsStaging', 'filesStaging'] as const) {
    if (!db.objectStoreNames.contains(name)) {
      db.createObjectStore(name, { keyPath: 'id' })
    }
  }
  const summaries = db.objectStoreNames.contains('sessionSummaries')
    ? tx.objectStore('sessionSummaries')
    : db.createObjectStore('sessionSummaries', { keyPath: 'id' })
  if (!summaries.indexNames.contains('fileIds')) {
    summaries.createIndex('fileIds', 'fileIds', { multiEntry: true })
  }
  /**
   * v14 → v15（#831 会话级分支）：`branchOf.sessionId` 索引。
   *
   * 用 `indexNames.contains()` 守卫是**可重复执行**的前提；老记录没有 `branchOf` 字段 →
   * 不进索引，读起来与升级前完全一样，不需要回填。
   */
  if (!summaries.indexNames.contains('branchOf')) {
    summaries.createIndex('branchOf', 'branchOf.sessionId')
  }
  // 应用素材（聊天背景等）单独一个 store：只新增，不重建、不清空已有会话/原件
  if (!db.objectStoreNames.contains('appAssets')) {
    db.createObjectStore('appAssets', { keyPath: 'key' })
  }
  /**
   * v12 → v13（#480 文档附件）：同样只新增。
   *
   * `sha256` 索引用于「同内容的原件/全文还有没有人引用」的计数，`parsedTextPath` 索引用于
   * 「这段全文还有没有附件指向它」的计数 —— 都走索引计数，不扫全表。
   * 未解析的附件没有 `parsedTextPath`，IndexedDB 会自然跳过这类记录，正是想要的行为。
   */
  if (!db.objectStoreNames.contains('attachments')) {
    const attachments = db.createObjectStore('attachments', { keyPath: 'id' })
    attachments.createIndex('sha256', 'sha256')
    attachments.createIndex('parsedTextPath', 'parsedTextPath')
  }
  if (!db.objectStoreNames.contains('attachmentTexts')) {
    const texts = db.createObjectStore('attachmentTexts', { keyPath: 'key' })
    texts.createIndex('sha256', 'sha256')
  }
  /**
   * v13 → v14（#399 窗口记忆）：只新增，不动任何已有 store。
   *
   * 为什么主键里带会话 ID（`sessionId:key`）而不是裸 key：跨会话同名的记忆键是常态，
   * 裸 key 会互相覆盖；`sessionId` 索引只用于「按会话取全量 / 整批删除」。
   */
  if (!db.objectStoreNames.contains('sessionMemory')) {
    const memory = db.createObjectStore('sessionMemory', { keyPath: 'id' })
    memory.createIndex('sessionId', 'sessionId')
  }
}

let dbPromise: Promise<IDBPDatabase<AnyChatSchema>> | null = null

/** 每个操作拿到连接后立即创建事务；IndexedDB 按创建顺序执行范围重叠的事务，读取总能看到之前发起的写入。 */
const connect = (): Promise<IDBPDatabase<AnyChatSchema>> =>
  (dbPromise ??= openDB<AnyChatSchema>(CHAT_DB_NAME, DB_VERSION, {
    // 建库/升级的全部结构动作都在这一份回调里（v12 → v15，见 `upgradeChatDB` 的注释）。
    upgrade: upgradeChatDB,
  }).catch((error: unknown) => {
    // 打开失败后允许界面重试，避免一直复用已拒绝的 Promise。
    dbPromise = null
    throw error
  }))

/**
 * 类型收窄点：**全文件唯一一处断言**，别处不再出现。
 *
 * 一个进程只该有一条连接（升级/版本变更事件按连接广播），但连接本身无类型参数；
 * 域类型又住在本包看不见的业务侧。IndexedDB 存的是 structured clone 之后的普通对象，
 * 运行时与泛型无关，收窄只影响 tsc 看得见的那一层，因此把断言收敛在这一个函数里、并写明理由。
 */
const narrow = <TChatIdb>(connection: Promise<IDBPDatabase<AnyChatSchema>>): Promise<TChatIdb> =>
  connection as unknown as Promise<TChatIdb>

/** 建库 / 升级到当前 `DB_VERSION` 的连接（进程内单例，`src/services/chat/db.ts` 与仓储共用同一条）。 */
export const getChatIdb = <TSession, TSummary extends { id: string }, TFile extends StoredBlobRow>(): Promise<
  ChatIdb<TSession, TSummary, TFile>
> => narrow<ChatIdb<TSession, TSummary, TFile>>(connect())

/**
 * **不带版本号**打开：不触发 `upgrade`，因此不会就地建 schema、不改任何数据。
 * 只给「启动前的只读探查」用（`src/services/chat/db.ts` 的 `probeAppDatabase`）：
 * 那里要分清「库不存在」与「库在但读不了」，一旦顺手升级就毁了判定机器事实的前提。
 */
export const openChatIdbWithoutVersion = <
  TSession,
  TSummary extends { id: string },
  TFile extends StoredBlobRow,
>(): Promise<ChatIdb<TSession, TSummary, TFile>> =>
  narrow<ChatIdb<TSession, TSummary, TFile>>(openDB<AnyChatSchema>(CHAT_DB_NAME))

/** 事务显式中止：同步抛出的错误不会让事务自动回滚（不中止就会提交「清空 + 半截写入」）。 */
export const abortChatTransaction = (tx: { abort(): void }): void => {
  try {
    tx.abort()
  } catch {
    // 事务已因请求失败中止。
  }
}

/**
 * 域侧注入的映射端口：本包不认 `Session`（见文件头「为什么不认识 Session」）。
 *
 * 六个函数都是一句话的业务口径，全部由 `src/services/chat/db.ts` 提供；仓储事务留在本文件。
 */
export type IdbSessionMapper<TSession extends { id: string }, TSummary extends { id: string }> = {
  /** 落盘前归一化（校验时间戳、深剥显式 `undefined`）。失败必须自己抛，且必须在开事务之前抛。 */
  prepareSession(session: TSession): TSession
  /** 持久摘要行：域摘要 + `fileIds`。 */
  toStoredSummary(session: TSession): StoredSummaryOf<TSummary>
  /** 读出后的域摘要（老实现是 `.map(toSessionSummary)`）。 */
  readSummary(stored: StoredSummaryOf<TSummary>): TSummary
  /** 会话引用的原件 id（去重）：孤儿清理与增量导入共用同一口径。 */
  referencedFileIds(session: TSession): string[]
  /** 置顶 / 取消置顶后的新会话对象（`undefined` = 该键不出，见 `toSessionSummary` 的口径）。 */
  withPinnedAt(session: TSession, pinnedAt: number | undefined): TSession
  withTitle(session: TSession, title: string): TSession
}

/** 会话仓储端口（与 `src/services/chat/storage/sessionRepository.ts` 的合同同形，另加字节读取）。 */
export type IdbSessionRepository<
  TSession extends { id: string },
  TSummary extends { id: string },
  TFile extends StoredBlobRow,
> = {
  loadSessionSummaries(): Promise<TSummary[]>
  loadSession(id: string): Promise<TSession | undefined>
  saveSession(session: TSession, files?: readonly TFile[]): Promise<void>
  pinSession(id: string, pinnedAt: number | undefined): Promise<void>
  renameSession(id: string, title: string): Promise<void>
  deleteSession(sessionId: string): Promise<void>
  /** 既有契约：返回 `Blob`（10 处调用方与合同套件按这个签名断言，不许改）。 */
  loadFile(id: string): Promise<Blob | undefined>
  /**
   * 新增契约：返回 `Uint8Array`（= `@jingluo/contracts/storage` 的 `BinarySource`）。
   * 库里的字节仍是 Blob，只在读取边缘转换一次；调用方拿不到浏览器对象。
   */
  loadFileBytes(id: string): Promise<Uint8Array | undefined>
}

/**
 * 派生清理端口（B 类：压缩纪元 = `session_compactions`）。
 *
 * 只留 `dropBySession`：删会话只需要「把这个会话的派生数据整批清掉」，不需要读口，
 * 也不许在这里出现「按 scope 全表删」的形态（那正是 `cross-scope` 防护要防的事）。
 */
export type IdbCompactionDerivedPort = Pick<CompactionStorePort, 'dropBySession'>

/**
 * 删会话的派生清理选项（M8）。
 *
 * 为什么必须有：**IndexedDB 没有外键级联**（SQLite 侧 `session_compactions.session_id` 的外键
 * `ON DELETE CASCADE` 由数据库自动完成），所以「删会话 → 该会话的压缩纪元归零」这件事
 * 只能由删会话这条链路显式做。不做的话派生行会永远留在库里：重开同名会话 id 时会挂上
 * 上一辈子的摘要（串戏），低空间回收也把这些孤儿当成「非活跃会话」永远清不完。
 */
export type IdbSessionRepositoryOptions = {
  /**
   * 当前账号作用域（**每次删除时现读**，不能在建库时快照：切号之后用旧作用域去删，
   * 要么 `cross-scope` 抛错、要么更糟 —— 删掉上一个账号的同名会话派生）。
   * 缺省 = 不清派生（保留改动前的行为，仅给不带压缩能力的宿主）。
   */
  readonly readScopeId?: () => string | undefined | Promise<string | undefined>
  /** 派生清理端口；与 `readScopeId` 同时给才生效。缺省 = 不清派生，如实不声称已清。 */
  readonly compaction?: IdbCompactionDerivedPort
}

/**
 * 建一份 IDB 会话仓储：机制在此，业务口径由 `mapper` 注入。
 *
 * 事务口径与原实现逐个对齐（KD-FILE-ORPHAN-ON-REPLACE 的修复也在其中）：
 * 「保存会话」在同一事务里写 `files` / `sessions` / `sessionSummaries`，并只删「旧引用 − 新引用」
 * 且**没有其他会话还引用**的原件；判断「其他会话」走 `sessionSummaries.fileIds` 多值索引计数，
 * 不扫全表。误删比孤儿严重得多，所以这里是「确认无人引用才删」而不是「没在当前会话里就删」。
 */
export const createIdbSessionRepository = <
  TSession extends { id: string },
  TSummary extends { id: string },
  TFile extends StoredBlobRow,
>(
  mapper: IdbSessionMapper<TSession, TSummary>,
  options: IdbSessionRepositoryOptions = {},
): IdbSessionRepository<TSession, TSummary, TFile> => {
  const db = () => getChatIdb<TSession, TSummary, TFile>()

  const loadSessionSummaries = async (): Promise<TSummary[]> =>
    (await (await db()).getAll('sessionSummaries')).map((summary) => mapper.readSummary(summary))

  const loadSession = async (id: string): Promise<TSession | undefined> => (await db()).get('sessions', id)

  const saveSession = async (session: TSession, files: readonly TFile[] = []): Promise<void> => {
    const storable = mapper.prepareSession(session)
    const summary = mapper.toStoredSummary(storable)
    const tx = (await db()).transaction(['sessions', 'sessionSummaries', 'files'], 'readwrite')
    await Promise.all([
      (async () => {
        try {
          const summaries = tx.objectStore('sessionSummaries')
          // 覆盖前先读旧摘要：旧引用集合只存在于这里（sessions 里的会话也会被整份覆盖）
          const previous = await summaries.get(storable.id)
          for (const file of files) {
            await tx.objectStore('files').put(file)
          }
          await tx.objectStore('sessions').put(storable)
          await summaries.put(summary)
          const kept = new Set(summary.fileIds)
          for (const id of previous?.fileIds ?? []) {
            if (kept.has(id)) {
              continue
            }
            // 仍被其他会话/消息引用 → 保留（共用原件的最后一个引用消失时才清）
            if ((await summaries.index('fileIds').count(id)) === 0) {
              await tx.objectStore('files').delete(id)
            }
          }
        } catch (error) {
          abortChatTransaction(tx)
          throw error
        }
      })(),
      tx.done,
    ])
  }

  /** 未打开的会话也可重命名 / 置顶，只读取该会话，原子更新详情和列表。 */
  const pinSession = async (id: string, pinnedAt: number | undefined): Promise<void> => {
    const tx = (await db()).transaction(['sessions', 'sessionSummaries'], 'readwrite')
    await Promise.all([
      (async () => {
        try {
          const sessions = tx.objectStore('sessions')
          const session = await sessions.get(id)
          if (session) {
            const next = mapper.withPinnedAt(session, pinnedAt)
            await sessions.put(next)
            await tx.objectStore('sessionSummaries').put(mapper.toStoredSummary(next))
          }
        } catch (error) {
          abortChatTransaction(tx)
          throw error
        }
      })(),
      tx.done,
    ])
  }

  const renameSession = async (id: string, title: string): Promise<void> => {
    const tx = (await db()).transaction(['sessions', 'sessionSummaries'], 'readwrite')
    await Promise.all([
      (async () => {
        try {
          const sessions = tx.objectStore('sessions')
          const session = await sessions.get(id)
          if (session) {
            const next = mapper.withTitle(session, title)
            await sessions.put(next)
            await tx.objectStore('sessionSummaries').put(mapper.toStoredSummary(next))
          }
        } catch (error) {
          abortChatTransaction(tx)
          throw error
        }
      })(),
      tx.done,
    ])
  }

  /**
   * 删会话的派生清理（B 类：压缩纪元）。
   *
   * 三条纪律（缺一条就会变成数据事故）：
   *   1. **顺序**：只在 A 类原文（`sessions` / `sessionSummaries` / `files`）删除**成功之后**调用 ——
   *      反过来会出现「原文还在、派生已清」，而派生可以重建、原文不能；
   *   2. **作用域**：拿不到 `scopeId` 就抛 `scope-required`，绝不退化成「不带 scope 的全表删」；
   *   3. **不吞错**：清理失败向上冒泡（原文已删是既成事实，上层要知道派生还留着、下次启动要补清），
   *      不当成「删会话成功」静默掉。
   */
  const dropDerived = async (sessionId: string): Promise<void> => {
    const derived = options.compaction
    if (derived === undefined) {
      return
    }
    const scopeId = await options.readScopeId?.()
    if (scopeId === undefined || scopeId === '') {
      throw new CompactionStoreError(
        'scope-required',
        `deleteSession 需要当前账号作用域才能清该会话的压缩纪元（sessionId=${sessionId}）：无作用域全表删是 cross-scope 防护明令禁止的形态`,
      )
    }
    await derived.dropBySession(scopeId, sessionId)
  }

  /** 删除会话，仅清理已无会话引用的本地原件；远端文件不删。 */
  const deleteSession = async (sessionId: string): Promise<void> => {
    const tx = (await db()).transaction(['sessions', 'sessionSummaries', 'files'], 'readwrite')
    await Promise.all([
      (async () => {
        try {
          const summaries = tx.objectStore('sessionSummaries')
          const summary = await summaries.get(sessionId)
          await tx.objectStore('sessions').delete(sessionId)
          await summaries.delete(sessionId)
          for (const id of summary?.fileIds ?? []) {
            if ((await summaries.index('fileIds').count(id)) === 0) {
              await tx.objectStore('files').delete(id)
            }
          }
        } catch (error) {
          abortChatTransaction(tx)
          throw error
        }
      })(),
      tx.done,
    ])
    // A 类原文已落库（`tx.done` 已 resolve）：此刻才清 B 类派生，顺序不能反
    await dropDerived(sessionId)
  }

  const loadFile = async (id: string): Promise<Blob | undefined> => (await (await db()).get('files', id))?.blob

  const loadFileBytes = async (id: string): Promise<Uint8Array | undefined> => {
    const blob = (await (await db()).get('files', id))?.blob
    // 边缘转换：Blob → 字节只在这里发生一次，包外拿到的永远是 Uint8Array。
    return blob === undefined ? undefined : new Uint8Array(await blob.arrayBuffer())
  }

  return {
    loadSessionSummaries,
    loadSession,
    saveSession,
    pinSession,
    renameSession,
    deleteSession,
    loadFile,
    loadFileBytes,
  }
}

// ───────────────────────────── 启动归属回执（Web 启动闸门用；#171 / t44 分层修正）
/**
 * 为什么这段落在**本文件**而不是 `apps/mobile/src/shell/adapters/webPlatformPorts.ts`：
 * Web 宿主需要回答「本源下这个 `chat-demo` 是本壳建的、还是旧产品留下的」，靠的是往库里写一条
 * 归属回执（`appAssets` 的保留 key）。这条回执要动 IndexedDB 的结构与行，属于**平台库直连**；
 * 而 `idb` 的开箱落点只有本文件与 `filesystem/idb.ts`（`scripts/check-mono-boundaries.mjs` 的
 * `MONO-PLATFORM-ISOLATION` 按文件路径逐条比对，不允许加新落点、也不许放宽基线）。
 * 所以：**结构知识与 IDB 调用留在包内**，壳层只拿到「读回执 / 写回执」两个平台无关的函数，
 * 自己一行都不 import `idb`（t40 之前壳层里那句 `await import('idb')` 就是这样越界的）。
 *
 * 语义三条（与壳层 `probeWebLegacyAbsence` / `stampWebBootstrapReceipt` 的口径一致）：
 *   1. 读不出来（库不存在 / 没有该 store / 没有该行 / 行坏了 / 任何异常）**一律返回 `null`** ——
 *      调用方据此失败关闭，绝不把「读失败」当成「没有回执也没有旧数据」；
 *   2. 写之前先核对库身份：`CHAT_DB_OWN_STORES` 全在 + `sessionSummaries.branchOf` 索引在
 *      （只有经本文件 `upgradeChatDB` 建/升的库才可能长成这个形状），否则**不写**并返回 `false`；
 *   3. 回执正文只声明「这个库是本壳建的」，不声明「库里没有东西」——后者由壳层的探测结论负责。
 */

/** 回执落在本壳自己的 `appAssets` 存储里（`keyPath: 'key'`；保留 key 与用户素材不冲突）。 */
export const CHAT_DB_BOOTSTRAP_RECEIPT_STORE = 'appAssets'
export const CHAT_DB_BOOTSTRAP_RECEIPT_KEY = '__jingluo_web_bootstrap__'
export const CHAT_DB_BOOTSTRAP_RECEIPT_SCHEMA = 1
export const CHAT_DB_BOOTSTRAP_STAMP = 'jingluo-web-bootstrap'

/** 本壳 `upgradeChatDB` 会建的全部对象存储（回执的「库身份」判据之一）。 */
export const CHAT_DB_OWN_STORES = [
  'sessions',
  'sessionSummaries',
  'files',
  'sessionsStaging',
  'filesStaging',
  'appAssets',
  'attachments',
  'attachmentTexts',
  'sessionMemory',
] as const

/** 宿主 `sessionSummaries` 上本壳独有的索引（v15 才有；旧产品的库不会有这条）。 */
export const CHAT_DB_OWN_INDEX = 'branchOf'

export type ChatDbBootstrapReceipt = {
  readonly schema: number
  readonly stamp: string
  readonly writtenAt: number
}

const parseChatDbBootstrapReceipt = (raw: string): ChatDbBootstrapReceipt | null => {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (parsed === null || typeof parsed !== 'object') {
      return null
    }
    const receipt = parsed as Partial<ChatDbBootstrapReceipt>
    if (receipt.schema !== CHAT_DB_BOOTSTRAP_RECEIPT_SCHEMA || receipt.stamp !== CHAT_DB_BOOTSTRAP_STAMP) {
      return null
    }
    if (typeof receipt.writtenAt !== 'number' || !Number.isFinite(receipt.writtenAt)) {
      return null
    }
    return { schema: receipt.schema, stamp: receipt.stamp, writtenAt: receipt.writtenAt }
  } catch {
    return null
  }
}

/** 一次 IDB 请求 → Promise（成功取值 / 失败抛出）。 */
const requestAsPromise = <T>(request: IDBRequest<T>): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error ?? new Error('idb request failed'))
  })

/**
 * 按**注入的 factory** 打开本壳的会话库。
 * 不传版本 = 同版本打开（不升级、不改结构、不写行）；`version` 只在「写回执」时给，
 * 那时会带着本文件同一份 `upgradeChatDB`，新装一次性建齐、已建只是同版本打开。
 */
const openChatDbWithFactory = (
  factory: IDBFactory,
  version?: number,
): Promise<IDBDatabase> =>
  new Promise<IDBDatabase>((resolve, reject) => {
    const request = version === undefined ? factory.open(CHAT_DB_NAME) : factory.open(CHAT_DB_NAME, version)
    if (version !== undefined) {
      request.onupgradeneeded = (event) => {
        const transaction = request.transaction
        if (transaction === null) {
          reject(new Error('idb upgrade transaction missing'))
          return
        }
        // 这里**不用 `idb` 的 `wrap()`**：`wrap` 在运行期要摸全局 `IDBRequest`（浏览器才有），
        // 而本函数要能在 Node 的 IDB 规范实现（fake-indexeddb）里跑同一份升级回调。
        // `upgradeChatDB` 只用到 `objectStoreNames / createObjectStore / tx.objectStore / indexNames /
        // createIndex`，原生对象全都具备，所以这里只是类型的桥（断言收敛在本处，理由同 `narrow`）。
        upgradeChatDB(
          request.result as unknown as IDBPDatabase<AnyChatSchema>,
          event.oldVersion,
          event.newVersion,
          transaction as unknown as IDBPTransaction<AnyChatSchema, StoreNames<AnyChatSchema>[], 'versionchange'>,
        )
      }
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error ?? new Error('idb open failed'))
    request.onblocked = () => reject(new Error('idb open blocked'))
  })

/** 读归属回执：**任何失败都折成 `null`**（失败关闭，调用方不得据此放行）。 */
export const readChatDbBootstrapReceipt = async (
  factory: IDBFactory,
): Promise<ChatDbBootstrapReceipt | null> => {
  let db: IDBDatabase | null = null
  try {
    db = await openChatDbWithFactory(factory)
    if (!db.objectStoreNames.contains(CHAT_DB_BOOTSTRAP_RECEIPT_STORE)) {
      return null
    }
    const transaction = db.transaction(CHAT_DB_BOOTSTRAP_RECEIPT_STORE, 'readonly')
    const record = (await requestAsPromise(
      transaction.objectStore(CHAT_DB_BOOTSTRAP_RECEIPT_STORE).get(CHAT_DB_BOOTSTRAP_RECEIPT_KEY),
    )) as { blob?: unknown } | undefined
    const blob = record?.blob
    if (blob === undefined || blob === null) {
      return null
    }
    const text =
      typeof blob === 'string' ? blob : typeof (blob as Blob).text === 'function' ? await (blob as Blob).text() : null
    return text === null ? null : parseChatDbBootstrapReceipt(text)
  } catch {
    return null
  } finally {
    db?.close()
  }
}

/**
 * 写归属回执。**先核库身份再写**：库不是本壳这一套结构（半截库 / 别人的同名库）就返回 `false`
 * 且一行都不写。返回 `true` 只代表「回执照落盘」，不代表「库里没有旧数据」（那是探测结论的事）。
 */
export const writeChatDbBootstrapReceipt = async (
  factory: IDBFactory,
  writtenAt: number,
): Promise<boolean> => {
  let db: IDBDatabase | null = null
  try {
    db = await openChatDbWithFactory(factory, DB_VERSION)
    for (const store of CHAT_DB_OWN_STORES) {
      if (!db.objectStoreNames.contains(store)) {
        return false
      }
    }
    const check = db.transaction('sessionSummaries', 'readonly')
    const hasOwnIndex = check.objectStore('sessionSummaries').indexNames.contains(CHAT_DB_OWN_INDEX)
    check.abort()
    if (!hasOwnIndex) {
      return false
    }
    const receipt: ChatDbBootstrapReceipt = {
      schema: CHAT_DB_BOOTSTRAP_RECEIPT_SCHEMA,
      stamp: CHAT_DB_BOOTSTRAP_STAMP,
      writtenAt,
    }
    const write = db.transaction(CHAT_DB_BOOTSTRAP_RECEIPT_STORE, 'readwrite')
    await requestAsPromise(
      write.objectStore(CHAT_DB_BOOTSTRAP_RECEIPT_STORE).put({
        key: CHAT_DB_BOOTSTRAP_RECEIPT_KEY,
        blob: new Blob([JSON.stringify(receipt)], { type: 'application/json' }),
        updatedAt: receipt.writtenAt,
      }),
    )
    return true
  } catch {
    return false
  } finally {
    db?.close()
  }
}
