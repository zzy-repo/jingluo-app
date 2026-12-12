/**
 * W8-12：Capacitor IDB → SQLite 原地升级桥的口径常量与数据结构（08 数据迁移 §5.2 / A12 / B09 / B10 / C01）。
 *
 * 为什么把口径单独放一个文件：桥接迁移真正会被反复质疑的不是代码长短，而是四条口径
 * ——「支持哪些旧版本」「哪些 store 迁、哪些只登记」「什么算损坏」「对账有哪几项」。
 * 它们散在 5 个实现文件里时，评审只能靠读实现反推口径，改一处也不会有人发现口径变了。
 *
 * 本文件**不含实现**，只有取值清单与数据结构；时间 / id / 校验 / 存储全部经端口注入（见 ports.ts），
 * 因此这里既不读 `Date` 也不碰 `indexedDB`。
 */

/** 桥接引擎自身版本，写进 journal；引擎语义（阶段含义、失败码含义）变了就 +1。 */
export const BRIDGE_ENGINE_VERSION = 1

/** journal 磁盘格式版本。解析器只认这一个值，别的值按「读不懂」失败关闭。 */
export const BRIDGE_JOURNAL_SCHEMA_VERSION = 1

/**
 * 支持导入的旧库版本。
 *
 * 08 §5.2 第 2 步要求「至少覆盖 v12–v15 的支持路径」；`src/services/chat/db.ts` 的
 * `DB_VERSION` 自 W13-01 起为 15（历史发布过的壳依次到过 v12–v15）。**白名单而不是「>= 12」**：
 * v16 及以后的旧库结构我们没见过，`>=` 会把「未知 schema」当成「已知 schema 的升级」静默放过，
 * 那正好是 08 明令禁止的「假定能读」。未知版本一律拒绝，由上层的发布决策补支持路径。
 */
export const BRIDGE_SUPPORTED_SOURCE_VERSIONS: readonly number[] = [12, 13, 14, 15]

/** staging（SQLite）侧的目标 schema 版本。 */
export const BRIDGE_TARGET_SCHEMA_VERSION = 15

/**
 * **v12 就有的**、必须搬运的旧 object store（都是用户数据）。
 * 名字与 `db.ts` 的 v12 建库语句逐字对应——写错一个字母就等于「迁移成功但数据没搬」。
 *
 * 缺表语义（v12 旧库本该有）：登记为 0 条，而不是假装读过。
 */
export const LEGACY_MIGRATED_STORES: readonly string[] = ['sessions', 'sessionSummaries', 'files', 'appAssets']

/**
 * **v13–v15 新增的**、需要搬运的旧 object store（同样是用户数据，不是残渣）。
 *
 * 为什么单列一层而不是直接并进 `LEGACY_MIGRATED_STORES`：这三张表在 v12 库里**根本不存在**。
 * 真机覆盖升级时旧库可能是 v12（没有它们）也可能是 v13/v14/v15（有它们），所以口径是
 * **「源库有就必搬，没有就不出现在快照里」**：
 *   · 有 ⇒ 逐条搬运并对账（少搬一条就是静默丢失，见 tests/unit/w13-01-bridge-v15.test.mjs 的 v15 用例）；
 *   · 没有 ⇒ 不登记成 0 条，避免把「这个旧库没有这张表」写成「这张表里 0 条数据」——
 *     后者会让「快照形状」与「v12 的真正形状」不再一一对应（v12 的对账基准就是 4 张表）。
 *
 * 三个名字逐字抄自线上 2.0.2（IndexedDB `DB_VERSION = 15`，见 `db.ts` 的 `upgradeChatDB`）：
 *   · `attachments`（v13）：文档附件元数据，索引 `sha256` / `parsedTextPath`，主键 `id`；
 *   · `attachmentTexts`（v13）：解析全文，主键 `key`（= `${sha256}:${parserVersion}`），索引 `sha256`；
 *   · `sessionMemory`（v14）：窗口记忆，主键 `id`（= `${sessionId}:${key}`），索引 `sessionId`。
 */
export const LEGACY_MIGRATED_OPTIONAL_STORES: readonly string[] = [
  'attachments',
  'attachmentTexts',
  'sessionMemory',
]

/** 全部可能被搬运的 store（v12 层 + v13–v15 层）。只用于「认不认识这个名字」的判定。 */
export const LEGACY_ALL_MIGRATED_STORES: readonly string[] = [
  ...LEGACY_MIGRATED_STORES,
  ...LEGACY_MIGRATED_OPTIONAL_STORES,
]

/**
 * 每个 store 的主键字段名。
 *
 * 为什么必须逐 store 写死而不是统一 `id`：`attachmentTexts` 的主键是 `key`
 * （`${sha256}:${parserVersion}`），`appAssets` 是固定 `key`。写错一个就等于
 * 「条数对得上、主键全空」，而主键是 upsert 与对账的唯一依据。
 */
export const LEGACY_STORE_PRIMARY_KEYS: Readonly<Record<string, string>> = {
  sessions: 'id',
  sessionSummaries: 'id',
  files: 'id',
  appAssets: 'key',
  attachments: 'id',
  attachmentTexts: 'key',
  sessionMemory: 'id',
}

/** 主键字段名（未登记的 store 按 `id`——它是 v12 四张表里三张的主键，也是新加 store 的主流形状）。 */
export const legacyPrimaryKeyOf = (store: string): string => LEGACY_STORE_PRIMARY_KEYS[store] ?? 'id'

/**
 * 每个旧 store 在 **staging 库**里的表名。
 *
 * 为什么不能一律同名：`attachments` 这个名字在 staging 里已经被**桥自己的附件账**
 * （`STAGING_TABLES.attachments`，行是 `{id, origin, sha256, bytes}`）占用。旧 store 的
 * `attachments` 行（文档附件元数据）与它不是同一种东西，撞进同一张表就是「两份不同的数据
 * 互相 upsert 覆盖」，对账会显示一致而实际两边都坏了。所以旧 store 落 staging 时一律加
 * `legacy_` 前缀区分；未登记的 store（v12 四张）保持同名（历史对账基准不变）。
 */
export const LEGACY_STORE_STAGING_TABLES: Readonly<Record<string, string>> = {
  attachments: 'legacy_attachments',
  attachmentTexts: 'legacy_attachment_texts',
  sessionMemory: 'legacy_session_memory',
}

/** 旧 store → staging 表名（未登记 = 同名）。staging 写入与对账读取必须都走这里，否则两端对不上。 */
export const legacyStagingTableOf = (store: string): string => LEGACY_STORE_STAGING_TABLES[store] ?? store

/**
 * 每个旧 store 在**目标 SQLite 库**里落到哪张表（`sqlite/schema.ts` 的 `TABLE_SCHEMAS`）。
 *
 * 这张表是「不新增表」的落点：值必须全部是 schema 里已登记的表名
 * （`tests/unit/w13-01-bridge-v15.test.mjs` 用 `TABLE_SCHEMAS` 反向断言，写个不存在的表就红）。
 * 注意 SQLite 侧是**规范化**的（附件拆成 `attachment_meta` / `file_objects` / `attachment_texts`，
 * 会话拆成 `sessions` / `messages` / …），所以这不是一一对应表，而是「这个旧 store 的数据归哪张表管」。
 */
export const LEGACY_STORE_TARGET_TABLES: Readonly<Record<string, string>> = {
  sessions: 'sessions',
  /** 摘要在 SQLite 侧没有独立表：它是 `sessions` 行的投影（标题 / 时间戳 / 引用原件由消息与大表派生）。 */
  sessionSummaries: 'sessions',
  files: 'file_objects',
  appAssets: 'app_assets',
  attachments: 'attachment_meta',
  attachmentTexts: 'attachment_texts',
  sessionMemory: 'session_memory',
}

/**
 * 只登记、不搬运的旧 store，理由逐条写死：
 *  · `sessionsStaging` / `filesStaging`：历史导入的中间态（db.ts：「导入过程中只写这两个存储，
 *    失败时只清空暂存」）。搬它等于把「上次没做完的导入残渣」写成正式数据。
 *  · `meta`：上一次迁移的见证人。搬它会让新库直接继承一个旧的 `committed_at`。
 */
export const LEGACY_SKIPPED_STORES: readonly string[] = ['sessionsStaging', 'filesStaging', 'meta']

/** 旧库里必须存在的 store。少的如果是这两个，说明根本不是 chat-demo 库，不能猜着迁移。 */
export const LEGACY_REQUIRED_STORES: readonly string[] = ['sessions', 'sessionSummaries']

/** 设置键前缀（与 `src/services/settings.ts` 的 KEYS 同前缀）。 */
export const LEGACY_SETTINGS_PREFIX = 'chat-demo:'

/**
 * 已知设置键的合法取值。只用来判「显式值是不是脏值」，不改写任何取值。
 *
 * 为什么要这张表：`settings.ts` 的读法是「脏值回落缺省」。于是旧库里躺着 `theme=purple` 时，
 * 生效语义是「缺省」而不是「purple」。对账要区分「缺省」与「显式等于缺省」，就必须知道
 * 哪些显式值真的能生效——否则「purple → 缺省」会被误报成丢失，而「缺省 → purple」会被漏报。
 * 表里没登记的键（更新的版本加的）按「原样保留、原样比较」处理，不在这里猜语义。
 */
export const LEGACY_SETTING_VALUES: Readonly<Record<string, readonly string[]>> = {
  'chat-demo:locale': ['zh-CN', 'en-US'],
  'chat-demo:theme-preference': ['light', 'dark'],
  'chat-demo:tts-voice': ['stella', 'tide'],
  'chat-demo:chat-mode': ['fast', 'expert'],
  'chat-demo:thinking': ['true', 'false'],
  'chat-demo:thinking-display': ['collapsed', 'expanded', 'hidden'],
  'chat-demo:reading-font-size': ['xsmall', 'small', 'standard', 'large', 'xlarge', 'xxlarge'],
  'chat-demo:reading-font-weight': ['regular', 'medium', 'bold'],
  'chat-demo:reading-line-height': ['compact', 'standard', 'relaxed'],
  'chat-demo:enter-key-mode': ['enter-send', 'modifier-send', 'button-only'],
  'chat-demo:search': ['true', 'false'],
  'chat-demo:sider-collapsed': ['true', 'false'],
}

/** 迁移阶段。`committed` 是唯一算「迁移完成」的阶段；`failed` 是终态，重试会开新尝试。 */
export const BRIDGE_PHASES = [
  'idle',
  'preflight',
  'exporting',
  'staging',
  'verifying',
  'committing',
  'committed',
  'failed',
] as const
export type BridgePhase = (typeof BRIDGE_PHASES)[number]

/**
 * 失败码。`interrupted` 只给「没写完结局就没了」用（进程被杀 / 掉电），
 * 普通异常不得拿它替自己开脱——否则真正的失败会被记成「进程问题」，下次重试照样错。
 *
 * `apply-failed`（W17-Lane1）：staging 已经写好、见证人也写了，但**把行搬进主库**这一步没成
 * （字段形状对不上 / 附件字节缺失 / 主库事务回滚）。它必须与 `staging-failed` 分开：
 * 前者意味着「旧数据可读、主库干净、可以修完重试」，后者意味着「连中间态都没写稳」。
 */
export const BRIDGE_FAILURE_CODES = [
  'unsupported-version',
  'unknown-object-store',
  'missing-required-store',
  'record-corrupt',
  'attachment-corrupt',
  'legacy-unavailable',
  'insufficient-space',
  'staging-failed',
  'reconcile-failed',
  'apply-failed',
  'source-changed',
  'journal-corrupt',
  'interrupted',
  'unknown',
] as const
export type BridgeFailureCode = (typeof BRIDGE_FAILURE_CODES)[number]

export type BridgeFailure = {
  readonly code: BridgeFailureCode
  readonly message: string
  /** 失败时刻（注入时钟的毫秒数）。 */
  readonly at: number
}

/** 一条尝试的结局。`running` = 已经开始但没写成功结局（下次启动要把它认领成 interrupted）。 */
export type BridgeOutcome = 'running' | 'succeeded' | 'failed'

/** journal 里的一次尝试。字段刻意可读：出问题时人眼能直接看出「走到哪一步、卡在哪个 store」。 */
export type BridgeJournalEntry = {
  readonly attemptId: string
  /** 同一份 journal 内单调递增，用来识别被覆盖回来的旧副本。 */
  readonly seq: number
  readonly sourceVersion: number
  readonly targetVersion: number
  readonly startedAt: number
  readonly endedAt?: number
  readonly outcome: BridgeOutcome
  readonly phase: BridgePhase
  /** 迁移前的源指纹（08 §5.1 sourceFingerprint）：重放时用它判断「还是不是同一批源数据」。 */
  readonly sourceFingerprint?: string
  /** 每个 store 实际写进 staging 的记录数。 */
  readonly staged?: Readonly<Record<string, number>>
  readonly failure?: BridgeFailure
}

export type BridgeJournal = {
  readonly schemaVersion: number
  readonly engineVersion: number
  readonly entries: readonly BridgeJournalEntry[]
}

/** 旧库读出来的一行（值未知，逐字段校验后才敢用）。 */
export type LegacyRow = Record<string, unknown>

/** 一个旧 object store 的导出结果。`sha256` 是**整批规范化序列化**的哈希（每对象一个）。 */
export type SnapshotStore = {
  readonly name: string
  readonly count: number
  readonly ids: readonly string[]
  readonly sha256: string
  /** 已规范化（原件字节被剥离、其余字段原样）的行，staging 与对账两端都用这一份。 */
  readonly records: readonly LegacyRow[]
}

/**
 * 附件条目。
 *
 * `origin: 'absent'` 不是错误：旧产品语义里「本地没有原件的附件只展示文件名、不进入请求」
 * （见 contracts/chat.ts FileAttachment 注释），所以引用一个不存在的原件是**既有降级状态**，
 * 必须如实列清单并原样保留这个事实，不能当成迁移制造的丢失，也不能悄悄补一个空文件。
 * 只有「files 里有这行、但原件字节读不出来」才是真损坏（见 corruptAttachments）。
 */
export type AttachmentRecord = {
  readonly fileId: string
  readonly origin: 'original' | 'absent'
  /** origin = 'original' 时必有。 */
  readonly sha256?: string
  readonly bytes?: number
  /** 引用它的消息 id（去重、保序），便于人不看库也能定位。 */
  readonly referencedBy: readonly string[]
}

/** 旧库里的原件读不出来（行在、字节不在）。这是一律拒绝迁移的损坏，不是降级。 */
export type CorruptAttachment = {
  readonly fileId: string
  readonly reason: string
}

export type HealedMigrationAnomalyKind =
  | 'branch-normalized'
  | 'branch-summary-aligned'
  | 'dangling-parent'
  | 'parent-cycle'
  | 'dangling-selected-child'
  | 'dangling-root'
  | 'orphan-session-memory'

export type HealedMigrationAnomaly = {
  readonly kind: HealedMigrationAnomalyKind
  readonly id: string
  readonly detail: string
}

/** 旧设置快照：`entries` 是原样字符串，`semantics` 是「显式 / 脏值回落缺省」之后的生效语义。 */
export type LegacySettingsSnapshot = {
  readonly entries: Readonly<Record<string, string>>
  readonly semantics: Readonly<Record<string, string>>
}

/**
 * 旧库规范化快照里的「二进制对象」清单（W13-01 B）。
 *
 * 为什么单独列：`files` 之外的行也可能带 `Blob`（`appAssets` 的聊天背景图就是），而 `Blob` 既进不了
 * `postMessage` 的 JSON、也进不了 `canonicalJson`。做法是**两路并行**：
 *   · 行里那一格换成确定性摘要 `{__blob, size, type, sha256}`（进规范化序列化、参与对账）；
 *   · 真实字节在这里登记，由 staging 按 sha256 校验后落盘 —— 摘要是校验用的，**不是替换用的**，
 *     用户的背景图必须原样搬过去。
 *
 * `ref` 是字节在 staging 里的存放键（`asset:<store>:<key>:<field>`），与附件的 `fileId` 命名空间
 * 刻意分开：两类字节都经 `StagingTx.putOriginal(ref, bytes)` 落盘，键不能互相覆盖。
 */
export type SnapshotBinary = {
  readonly ref: string
  readonly store: string
  readonly key: string
  readonly field: string
  readonly sha256: string
  readonly bytes: number
  readonly type: string
}

/** 旧库的规范化快照（迁移的唯一输入，也是对账的唯一基准）。 */
export type SourceSnapshot = {
  readonly sourceVersion: number
  readonly targetVersion: number
  /** 导出时刻（注入时钟）。 */
  readonly exportedAt: number
  readonly stores: readonly SnapshotStore[]
  /** 按 fileId 排序，保证指纹可复现。 */
  readonly attachments: readonly AttachmentRecord[]
  /** 非空 = 旧数据已损坏（未启用隔离策略时不允许开始迁移）。 */
  readonly corruptAttachments: readonly CorruptAttachment[]
  /** 启用隔离策略后被降级保留元数据、跳过损坏字节的附件清单。 */
  readonly quarantinedAttachments?: readonly CorruptAttachment[]
  /** 启用历史脏数据自愈策略后修复的悬空树指针、异构分支或孤儿记忆清单。 */
  readonly healedAnomalies?: readonly HealedMigrationAnomaly[]
  /**
   * `files.blob` 之外的二进制字段（例如 `appAssets.blob` 的背景图）。可缺省以保持旧快照可构造；
   * 导出器每次都填（可能是空数组）。空数组 = 这个旧库没有这类字段。
   */
  readonly binaries?: readonly SnapshotBinary[]
  readonly settings: LegacySettingsSnapshot
  readonly sourceFingerprint: string
}

/**
 * 旧库里承载**会话级分支来源**（`branchOf = { sessionId, messageId }`）的 store 与字段。
 *
 * W13-01 时这张表叫 `LEGACY_UNPROJECTED_FIELDS`：那时 `sessions` 没有分支来源列，`branchOf`
 * 只能落在 `sessions.payload` 里原样往返，对账项 `branch-projection` 记「显式未投影」。
 * **W14-08 加列之后这个结论收口了**：`sqlite/schema.ts` 的 `sessions` 有了
 * `branch_of_session_id` / `branch_of_message_id`（+ `idx_sessions_branch_of_session_id` 索引），
 * 于是同一份数据从「未投影」变成「已投影」，对账也从「数出来记账」变成「三分账 + 可定位异常」。
 *
 * 表的形状没变（store → 承载该字段的列名），语义变成了「这些字段现在是投影源」：
 *   · `branchOf` 在旧库 ⇒ 进快照 ⇒ 落 staging（原样往返）⇒ `projectSessionBranches` 写进两列；
 *   · `sessions.payload` 仍然双写整份对象（老读路径不依赖新列，不会因为加列而炸）；
 *   · 无分支的会话两列 NULL —— 正常语义，不是「丢了一条」。
 */
export const LEGACY_SESSION_BRANCH_FIELDS: Readonly<Record<string, readonly string[]>> = {
  sessionSummaries: ['branchOf'],
  sessions: ['branchOf'],
}

/** 对账项 id。**七类都要过**，任何一项不一致即整体失败（08 §5.2 第 4 步）。 */
export const RECONCILE_CHECKS = [
  'record-counts',
  'record-ids',
  'session-tree',
  'session-branch',
  'attachment-sha256',
  'branch-projection',
  'settings-semantics',
  'source-fingerprint',
] as const
export type ReconcileCheckId = (typeof RECONCILE_CHECKS)[number]

export type ReconcileCheck = {
  readonly id: ReconcileCheckId
  readonly ok: boolean
  /** 通过也写一句「比了什么」，失败写第一处不一致——`大致一致` 这种说法在这里不被接受。 */
  readonly detail: string
}

export type ReconcileReport = {
  readonly ok: boolean
  readonly checks: readonly ReconcileCheck[]
}

/**
 * 单个 staging 事务最多写多少行。
 *
 * 为什么要有界：SQLite 的事务越大，中途失败回滚的代价越大（08 §5.1「长操作分批并有事务边界」）；
 * 但每批都要一次提交（fsync），批太小会把迁移时间耗在 IO 上。这是一个保守起点，不是实测最优值。
 */
export const STAGING_BATCH_ROWS = 200

/**
 * 磁盘余量的最低保留量（8 MiB）。
 *
 * 为什么不是「够 payload 就行」：SQLite 落盘时还要 journal/WAL，系统也可能同时写临时文件。
 * 按 payload 精确计算刚好通过，实际会在写一半时 ENOSPC —— 那种失败留下的正是要避免的半迁移。
 */
export const STAGING_RESERVE_BYTES = 8 * 2 ** 20

/** SQLite 每行的估算开销（行头 + 页对齐）。宁可高估：低估的后果是磁盘满在半路。 */
export const STAGING_ROW_OVERHEAD_BYTES = 64

/** staging 里的元数据键（`meta` 表）。`committed_at` 只能由提交步骤写。 */
export const STAGING_META_KEYS = {
  committedAt: 'committed_at',
  migratedFrom: 'migrated_from',
  targetSchema: 'target_schema',
  sourceFingerprint: 'source_fingerprint',
  sourceVersion: 'source_version',
  exportedAt: 'exported_at',
  stagingStartedAt: 'staging_started_at',
  quarantinedAttachments: 'quarantined_attachments',
  healedAnomalies: 'healed_anomalies',
} as const

/** staging 里的表名。前 4 张与旧 store 同名（逐表对账才对得上），后两张是桥自己的账。 */
export const STAGING_TABLES = {
  attachments: 'attachments',
  settings: 'settings',
} as const

/**
 * 每张表的搬运条数（对账与日志都用这一份口径）。
 *
 * 定义在 `types.ts`（叶子模块，零 import）而不是 `targetApply.ts`：端口层
 * `ports.ts` 的 `TargetApplier` 要拿它当返回类型，而 `targetApply.ts` 又要从
 * `ports.ts` 取 `StagingPort` —— 端口引用实现文件的类型就成了一条反向边
 * （`check:cycles` 报的 `ports ↔ targetApply`）。类型下沉到契约层后，
 * 两侧都只指向本文件，边全部单向。
 */
export type TargetApplyResult = {
  readonly sessions: number
  readonly messages: number
  readonly blocks: number
  readonly messageAttachments: number
  readonly attachmentMeta: number
  readonly fileObjects: number
  readonly attachmentTexts: number
  readonly memoryRows: number
  readonly appAssets: number
  /** staging 里有、按 `SETTINGS_NOT_APPLIED_REASON` 有意不搬的设置条目数。 */
  readonly settingsDeferred: number
}
