/**
 * C 线：读**旧版**（2.0.x / Capacitor 壳）已经落在手机 App 私有目录里的**自动备份归档**，
 * 只读、不写、不删、不清理，把内容折成迁移引擎（W8-12 桥）能消费的「旧库源」形状。
 *
 * ## 一、这份归档到底是什么（逐条出处：`6ec8d8ed` 的发布源码，不是猜的）
 *
 * 目录：`getContext().getFilesDir()/backups`
 *   —— `android/app/src/main/java/com/example/deepseekchat/BackupFilePlugin.java:50`（`DIR_NAME = "backups"`）、`:82`。
 * 只允许平铺的 `[A-Za-z0-9][A-Za-z0-9._-]{0,127}` 名字（同文件 `:60`、`:91-96`），所以**没有子目录**。
 *
 * 目录里一共四种文件（`src/services/backup/backupCore.ts:8-19` 写得最清楚）：
 *
 * ```text
 * b-YYYYMMDDTHHMMSSmmmZ.zip                主归档 = 历史导出格式（可被本 App 导入）
 * b-YYYYMMDDTHHMMSSmmmZ.attachments.zip    附件原件 + attachments 元数据（可选，没有附件时不存在）
 * b-YYYYMMDDTHHMMSSmmmZ.manifest.json      清单：时间 / 大小 / 校验值 / 数据概况 / 来源
 * status.json                              状态（**不是备份**，不参与恢复）
 * ```
 *
 * 三条硬事实：
 *  1. **清单最后写**，它的存在就是「这份备份完整」的提交标记（`backupCore.ts:18-19`；
 *     写入顺序见 `backupApi.ts:474-479`）。没有清单的归档**不是备份**。
 *  2. 半截文件永远叫 `<名>.part`（`BackupFilePlugin.java:52`、`:125`），`list()` 不列出它（`:260`）。
 *     所以 `.part` 一律**忽略**，而且本文件**绝不删**它（旧壳自己按 1 小时 TTL 清，`:54`、`:406-421`）。
 *  3. `status.json` 是**唯一**允许同名覆盖的文件（`BackupFilePlugin.java:69`、`backupCore.ts:39-40`），
 *     它是可变状态，不是可恢复项 —— 本文件把它当空气。
 *
 * ### 主归档（`.zip`）的内部结构 = 历史会话导出格式
 *
 * 条目顺序固定（`src/services/chat/history/paths.ts:1-14`、`exportArchive.ts:56-101`）：
 *
 * ```text
 * manifest.json                                 {"export_format_version":3}   ← 必须是第一个条目
 * chat_sessions/<sessionId>.json                每条会话一个文件
 * chat_session_index.json                       SessionIndexEntry[]
 * chat_sessions/<sessionId>_files/<fileId>_<fileName>   图片原件（NFC 规范化）
 * ```
 *
 * · 打包**复用**历史导出：`backupApi.ts:345-351`「生成备份内容：复用历史导出的 ZIP」、
 *   `:352-364` 调 `exportHistory`；所以「自动备份」与「历史归档导出」是**同一套格式**，
 *   差别只在备份额外包了 `b-*.attachments.zip` 与 `b-*.manifest.json`。
 * · 文档附件的**原件不在主归档里**（`exportArchive.ts:40-41`「其他附件只有元数据」），
 *   它们在 `.attachments.zip` 里（见下）。
 * · 条目写的是 ZIP **STORE（不压缩）**：`zipWriter.ts:139` 用 `new ZipPassThrough(name)`，
 *   且 `mtime` 被钉成 1980-01-01（`:140`）。本文件的 ZIP 读取按这个事实实现（只认 method 0）。
 * · 主归档里**没有** `user.json`（`paths.ts:4` 定义了但 `exportArchive.ts:40` 明确「不写 user.json」）。
 *
 * ### 附件包（`.attachments.zip`）的内部结构
 *
 * `src/services/backup/backupApi.ts:366-421`：
 *
 * ```text
 * attachments.json            DocumentAttachment[]（attachments 表的元数据行）
 * <localPath>.bin             每份原件一份；localPath 是内容寻址键 `attachment-<sha256>`
 * texts.json                  可选：StoredAttachmentText[]（解析全文缓存）
 * ```
 *
 * 原件按 `localPath` 去重（`:390-399`），所以同一个文件被加两次只有一条 `.bin`。
 *
 * ### 备份时间从哪来
 *
 * **清单里的 `created_at_utc`** 是唯一可信来源（`backupCore.ts:357-366` 明确写了「为什么不拿
 * `readdir` 顺序或原生 `mtime`：目录顺序不是契约，`mtime` 会被复制 / 搬家改写」）。
 * 备份 id 本身也编码了 UTC 毫秒（`backupCore.ts:137-146`），只在清单读不出来时兜底；
 * `mtime` 是最后一档兜底（旧壳自己的列表也是这么退化的：`backupApi.ts:212`）。
 *
 * ## 二、语义边界（必须和界面文案对齐，见 `describeBackupRecoveryScope`）
 *
 * 从备份恢复**不等于**「全部旧聊天已经迁完」。用户的最后一次备份可能早于升级那一刻，
 * 备份之后产生的新聊天**不在这份归档里**。所以本文件：
 *   · 每个结果都携带「恢复到哪个时间」以及这个时间的**来源**（清单 / 文件名 / mtime）；
 *   · **不写任何「迁移完成」标记**（本文件没有任何写方法，端口本身也没有写方法）；
 *   · 明确保留「以后还能再读旧库补数据」的可能（`legacySourceStillReadable: true`）——
 *     备份恢复只是第二条恢复路径，不是终态。
 *
 * ## 三、只读纪律
 *
 * 本文件零 import、零平台依赖：列目录 / 读字节全部经注入的 {@link LegacyBackupDirPort}
 * （只有 `list` / `read`，**没有**写、删、改名）。真机侧端口实现在
 * `apps/mobile/src/shell/adapters/legacyBackupArchiveNative.ts`，原生能力在
 * `apps/mobile/modules/jingluo-native/android/src/main/java/expo/modules/jingluonative/LegacyBackupArchiveReader.kt`。
 */

// ───────────────────────── 常量（出处见文件头，逐条对得上） ─────────────────────────

/** 备份目录名（`BackupFilePlugin.java:50`）。 */
export const LEGACY_BACKUP_DIR_NAME = 'backups'

/** 备份 id 前缀（`backupCore.ts:35`）。 */
export const LEGACY_BACKUP_ID_PREFIX = 'b-'

/** 清单后缀（`backupCore.ts:36`）。 */
export const LEGACY_BACKUP_MANIFEST_SUFFIX = '.manifest.json'

/** 主归档后缀（`backupCore.ts:37`）。 */
export const LEGACY_BACKUP_ARCHIVE_SUFFIX = '.zip'

/** 附件包后缀（`backupCore.ts:38`）。 */
export const LEGACY_BACKUP_ATTACHMENTS_SUFFIX = '.attachments.zip'

/** 状态文件名（`backupCore.ts:40`）：**不是备份**，不参与三态判定。 */
export const LEGACY_BACKUP_STATUS_FILE_NAME = 'status.json'

/** 半截文件后缀（`BackupFilePlugin.java:52`）：只忽略，**不删除**。 */
export const LEGACY_BACKUP_PART_SUFFIX = '.part'

/** 清单格式版本；本文件只认这一个（`backupCore.ts:30`、`:214`）。 */
export const LEGACY_BACKUP_FORMAT_VERSION = 1

/**
 * 备份 id 的形态：`b-YYYYMMDDTHHMMSSmmmZ`（`backupCore.ts:143-146`）。
 * 只用来在清单读不出来时兜底取时间，**不用来判有效**（判有效的依据是清单）。
 */
const BACKUP_ID_TIME = /^b-(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(\d{3})Z$/

/** 主归档里清单条目的路径（`history/paths.ts:3`）。 */
export const LEGACY_BACKUP_ARCHIVE_MANIFEST_PATH = 'manifest.json'

/** 主归档里会话索引条目的路径（`history/paths.ts:5`）。 */
export const LEGACY_BACKUP_ARCHIVE_INDEX_PATH = 'chat_session_index.json'

/** 主归档里会话 JSON / 图片的目录前缀（`history/paths.ts:7`、`:10`）。 */
export const LEGACY_BACKUP_ARCHIVE_SESSION_DIR = 'chat_sessions/'

/** 附件包里元数据 / 全文缓存的条目名（`backupApi.ts:382`、`:416`）。 */
export const LEGACY_BACKUP_ATTACHMENTS_META_PATH = 'attachments.json'
export const LEGACY_BACKUP_ATTACHMENTS_TEXTS_PATH = 'texts.json'

/** 附件包里原件条目的后缀（`backupApi.ts:396`）。 */
export const LEGACY_BACKUP_ATTACHMENT_BLOB_SUFFIX = '.bin'

/**
 * 现役导出格式版本（`history/format.ts:12` `EXPORT_FORMAT_VERSION = 3`）。
 *
 * 归档里这个字段只说明「条目语义是哪一代」。本文件按**字段级**校验（自己认的字段自己验），
 * 所以不拿它当拒绝条件：不等于 3 时照读，但记一条 `export-format-version:<n>` 警告 ——
 * 老版本归档长什么样**未在本任务中确认**（未确认项，见报告）。
 */
export const LEGACY_BACKUP_CURRENT_EXPORT_FORMAT_VERSION = 3

/**
 * 旧库版本标签：本适配器输出的是**按 v15 旧库行语义归一**的行
 * （`sessions` / `sessionSummaries` / `files`，有附件时再加 `attachments` / `attachmentTexts`）。
 *
 * ⚠️ 这是**产出形状的标签**，不是对「设备上的旧库是第几版」的断言：归档里**没有**任何 DB 版本字段
 * （只有 `export_format_version`）。桥侧 `BRIDGE_SUPPORTED_SOURCE_VERSIONS` 只收 12–15，
 * 而备份归档的行语义与 v15 一致（v15 = v14 只加一个索引，行形状不变，见旧 `db.ts:41-51`），
 * 所以标 15。
 */
export const LEGACY_BACKUP_SOURCE_VERSION_LABEL = 15

// ───────────────────────── 端口与上限 ─────────────────────────

/** 目录里的一份正式文件。**不含 `.part`**（端口实现必须按旧壳同口径过滤）。 */
export type LegacyBackupFileEntry = {
  readonly name: string
  readonly sizeBytes: number
  readonly mtimeMs: number
  /**
   * 整档 sha256（小写 hex）。原生侧能算就给（旧壳的 `hash()` 就是这个语义：
   * `BackupFilePlugin.java:323-347`）；给不了就是 `undefined`，此时只按字节数 + 结构校验。
   */
  readonly sha256?: string
}

/**
 * 备份目录**只读**端口。
 *
 * 合同里**没有** `write` / `remove` / `rename` / `cleanup` —— 恢复路径不得改动备份目录，
 * 连 `.part` 都不许清（`BackupFilePlugin.java:406-421` 说明那是旧壳自己的职责）。
 */
export type LegacyBackupDirPort = {
  /** 目录里的正式文件（`status.json` 也会出现，由本文件过滤）。 */
  list(): Promise<readonly LegacyBackupFileEntry[]>
  /** 读整份文件；不存在返回 `undefined`（**不抛**，与旧壳 `NOT_FOUND` 同一语义）。 */
  read(name: string): Promise<Uint8Array | undefined>
  /** 可选：按字节偏移切片读取超大 STORE 备份包，免除将 500MB+ 归档整份装入 JS 堆。 */
  readRange?(name: string, offset: number, length: number): Promise<Uint8Array | undefined>
  /** 可选：释放目录端口关联的临时句柄。 */
  close?(): Promise<void>
}

/** 防「归档炸弹 / 恶意包」的硬上限。调用方可覆盖；本文件不把任何阈值写进判定语义。 */
export type LegacyBackupLimits = {
  /** 单个 ZIP 中央目录最多多少个条目。 */
  readonly maxEntries: number
  /** 单个 ZIP 条目解出的最大字节数。 */
  readonly maxEntryBytes: number
  /** 一个 ZIP 全部条目解出的累计最大字节数。 */
  readonly maxTotalBytes: number
  /** 清单文件最大字节数（它只有几百字节；超过说明不是我们写的清单）。 */
  readonly maxManifestBytes: number
}

export const LEGACY_BACKUP_DEFAULT_LIMITS: LegacyBackupLimits = Object.freeze({
  maxEntries: 100000,
  maxEntryBytes: 512 * 1024 * 1024,
  maxTotalBytes: 2 * 1024 * 1024 * 1024,
  maxManifestBytes: 4 * 1024 * 1024,
})

// ───────────────────────── 三态与时间 ─────────────────────────

/** 备份时间的来源。**按可信度从高到低**：清单 > 文件名 > mtime。 */
export type LegacyBackupTimeSource = 'manifest-created-at' | 'backup-id' | 'native-mtime'

/** 「恢复到哪个时间」：时间点 + 它是怎么来的。界面文案必须把来源说清楚。 */
export type LegacyBackupTime = {
  readonly iso: string
  readonly epochMs: number
  readonly source: LegacyBackupTimeSource
}

/** 损坏原因（只给机器分类用，人话由界面按 code 选）。 */
export type LegacyBackupCorruptReason =
  /** 清单在，但读不出来 / 不是 JSON / 结构不合格 / 格式版本不认识 / id 与文件名不一致 / 未经落盘校验。 */
  | 'manifest-unreadable'
  /** 清单声明的主归档（或附件包）在目录里不存在。 */
  | 'archive-missing'
  /** 归档字节数（或原生给的 sha256）与清单声明不一致。 */
  | 'archive-mismatch'
  /** 归档不是 ZIP / 被截断 / 中央目录坏 / 条目重名 / 路径越界 / CRC 不符。 */
  | 'archive-unreadable'
  /** 归档第一个条目不是 `manifest.json`，或它的 `export_format_version` 不可用。 */
  | 'archive-manifest-invalid'
  /** 归档用了本仓库导出器从不产出的压缩方式（deflate），本读取器不猜。 */
  | 'archive-unsupported-compression'
  /** 某条会话 JSON 读不懂（整份判损坏：静默丢会话比报错更糟）。 */
  | 'session-unreadable'
  /** 附件包的 `attachments.json` / `texts.json` 读不懂。 */
  | 'attachments-unreadable'

/** 一条备份集（= 一个 id 下的全部文件）在**便宜检查**下的结论。 */
export type LegacyBackupSetSummary = {
  readonly archiveSha256?: string
  readonly attachmentsSha256?: string | null
  readonly setId: string
  /** `valid` = 清单合格 + 声明的文件都在 + 字节数对得上；`corrupt` = 上面任一条不成立。 */
  readonly state: 'valid' | 'corrupt'
  /** 只在 `valid` 时有值：`corrupt` 时连时间都不可信。 */
  readonly backupTime: LegacyBackupTime | null
  readonly reason: LegacyBackupCorruptReason | null
  readonly detail: string | null
  /** 主归档文件名；清单声明了但文件不在时仍是它声明的名字。 */
  readonly archiveName: string | null
  /** 附件包文件名；归档里 `attachments: null` 时这里也是 null。 */
  readonly attachmentsName: string | null
  /** 清单声明的数据概况（会话数 / 附件数）；清单读不出来时是 null，**不填 0**。 */
  readonly declaredSessions: number | null
  readonly declaredAttachments: number | null
  /** 清单里的来源标记：`auto` / `manual` / `safety`；老清单没有这个字段就是 null。 */
  readonly origin: 'auto' | 'manual' | 'safety' | null
  /** 主归档字节数（取清单声明值；清单不可用时为 null）。 */
  readonly archiveBytes: number | null
  readonly manifestFileName: string
}

/**
 * 只读打开一份备份的结论 —— **三态**。
 *
 * `none` 是**正面结论**（目录里没有任何 `b-*.manifest.json`），与「读不到」严格分开：
 * 端口抛错一律向上抛，**不折成 `none`**。
 */
export type LegacyBackupReadOutcome =
  | { readonly state: 'none' }
  | {
      readonly state: 'corrupt'
      readonly setId: string | null
      readonly reason: LegacyBackupCorruptReason
      readonly detail: string
      readonly backupTime: LegacyBackupTime | null
      /** 目录里所有备份集的便宜结论，供界面「换一份再试」。 */
      readonly candidates: readonly LegacyBackupSetSummary[]
    }
  | {
      readonly state: 'valid'
      readonly setId: string
      readonly backupTime: LegacyBackupTime
      readonly summary: LegacyBackupSetSummary
      /** 迁移引擎能直接消费的旧库源。 */
      readonly source: LegacyBackupSource
      readonly scope: BackupRecoveryScope
      readonly counts: LegacyBackupCounts
      readonly skips: readonly LegacyBackupSkip[]
      readonly warnings: readonly string[]
    }

/** 一次恢复实际读出来的量（界面与对账都用它，不允许「看起来读了」）。 */
export type LegacyBackupCounts = {
  readonly sessions: number
  readonly messages: number
  /** 写进旧 `files` 表的原件条数（图片 + 文档附件原件）。 */
  readonly files: number
  /** 旧 `attachments` 表（文档附件元数据）行数。 */
  readonly attachments: number
  /** 旧 `attachmentTexts` 表（解析全文缓存）行数。 */
  readonly attachmentTexts: number
}

/** 单条降级（**不静默**：全部回传给界面与日志）。 */
export type LegacyBackupSkip = {
  readonly scope: 'session' | 'message' | 'branch'
  readonly sessionId: string
  readonly messageId: string | null
  readonly reason: 'invalid-branches' | 'invalid-files'
  readonly detail: string
}

/**
 * 语义边界：这次「恢复到哪个时间」，以及它**不是**什么。
 *
 * 硬约束（对应任务单第 4 条）：
 *  · `completeMigrationRecorded` 恒为 `false` —— 备份恢复**永远不写**「迁移完成」标记，
 *    那个标记只属于「旧库完整迁移」那条路；
 *  · `mayMissChatsAfter` 恒为 `true` —— 备份之后产生的新聊天不在这份归档里；
 *  · `legacySourceStillReadable` 恒为 `true` —— 以后还能再读旧库补数据，这不是终态。
 */
export type BackupRecoveryScope = {
  readonly kind: 'legacy-backup-archive'
  /** 内容覆盖到哪一刻（= 备份时间）。这一刻之后的聊天可能不在里面。 */
  readonly coversThrough: LegacyBackupTime
  readonly mayMissChatsAfter: true
  readonly completeMigrationRecorded: false
  readonly legacySourceStillReadable: true
  /** 备份来源：自动 / 手动 / 恢复前安全备份（老清单没有标记时为 null）。 */
  readonly origin: 'auto' | 'manual' | 'safety' | null
}

/**
 * 迁移引擎（W8-12 桥）的旧库读端 —— **结构上与** `packages/infrastructure/src/migration/bridge/ports.ts:44-50`
 * 的 `LegacySourcePort` **逐字同构**（五个方法、同样的签名、同样只读）。
 *
 * 为什么不直接 import 那个类型：包只开放 `./migration`（→ `migration/index.ts`），而
 * `LegacySourcePort` 没有从那里导出；本任务的可写范围不允许改那个 index。
 * 同构关系由 `tests/unit/c-line-legacy-backup-archive.test.mjs` 现场读源码逐方法比对。
 */
export type LegacySourcePort = {
  version(): Promise<number>
  storeNames(): Promise<readonly string[]>
  readAll(store: string): Promise<readonly Readonly<Record<string, unknown>>[]>
  readOriginal(fileId: string): Promise<Uint8Array | undefined>
  close(): Promise<void>
}

/**
 * 本文件交出的源：`LegacySourcePort` + 一点只读元数据（备份时间 / 会话索引）。
 *
 * 桥只需要那五个方法；多出来的字段给装配层与界面用（不许写回，也没有写的方法）。
 */
export type LegacyBackupSource = LegacySourcePort & {
  readonly setId: string
  readonly backupTime: LegacyBackupTime
  /** 主归档里的 `chat_session_index.json`（原样，未改写；读取器不依赖它，仅作旁证）。 */
  readonly sessionIndex: readonly Readonly<Record<string, unknown>>[]
}

/** 端口/归档层失败：带代码，不把英文 message 直接给用户。 */
export class LegacyBackupArchiveError extends Error {
  readonly reason: LegacyBackupCorruptReason
  readonly detail: string

  constructor(reason: LegacyBackupCorruptReason, detail: string) {
    super(`${reason}: ${detail}`)
    this.name = 'LegacyBackupArchiveError'
    this.reason = reason
    this.detail = detail
  }
}

// ───────────────────────── 小工具（零依赖） ─────────────────────────

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const textOf = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined)

const countOf = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined

/** ISO 文本 → 毫秒；不可解析返回 NaN（调用方按损坏处理，**不猜一个时间**）。 */
const msOf = (value: unknown): number => (typeof value === 'string' ? Date.parse(value) : NaN)

const decoder = new TextDecoder('utf-8', { fatal: true })

const decodeText = (bytes: Uint8Array): string => decoder.decode(bytes)

const sha256ShapeOk = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)

// ───────────────────────── ZIP 读取（只认本仓库导出器的产出：STORE） ─────────────────────────

const ZIP_LOCAL_SIGNATURE = 0x04034b50
const ZIP_CENTRAL_SIGNATURE = 0x02014b50
const ZIP_EOCD_SIGNATURE = 0x06054b50
const ZIP64_U16 = 0xffff
const ZIP64_U32 = 0xffffffff

/**
 * CRC-32（IEEE 802.3，多项式 0xEDB88320）的**分片表**：`TABLE[0]` 是经典逐字节表，
 * `TABLE[k][i] = (TABLE[k-1][i] >>> 8) ^ TABLE[0][TABLE[k-1][i] & 0xff]`。
 *
 * 为什么不止一张表：一个 200MB 的归档就是 2 亿次「移位 + 查表 + 异或」，逐字节实现把这两步
 * 焊在同一个依赖链上（每次迭代都在等上一次的 crc）。分片表让 8 个字节各自只查一次表、
 * 8 次查表的结果再用异或合并 —— **同一批字节、同一个值**，依赖链短了约 8 倍。
 * 实测（Node 22，32MiB，`/tmp` 里的临时脚本，未入库）：逐字节 490 MiB/s → 分片 1108 MiB/s。
 * 校验强度一点没降：算出来的仍然是那个 32 位无符号 CRC，比较的仍然是中央目录里那个值。
 */
const CRC_TABLES: readonly Uint32Array[] = (() => {
  const first = Uint32Array.from({ length: 256 }, (_, index) => {
    let crc = index
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0)
    }
    return crc >>> 0
  })
  const tables: Uint32Array[] = [first]
  for (let slice = 1; slice < 8; slice += 1) {
    const previous = tables[slice - 1] as Uint32Array
    const next = new Uint32Array(256)
    for (let index = 0; index < 256; index += 1) {
      const value = previous[index] as number
      next[index] = ((value >>> 8) ^ (first[value & 0xff] as number)) >>> 0
    }
    tables.push(next)
  }
  return tables
})()

const crc32 = (bytes: Uint8Array): number => {
  const total = bytes.length
  if (total === 0) {
    return 0
  }
  const t0 = CRC_TABLES[0] as Uint32Array
  const t1 = CRC_TABLES[1] as Uint32Array
  const t2 = CRC_TABLES[2] as Uint32Array
  const t3 = CRC_TABLES[3] as Uint32Array
  const t4 = CRC_TABLES[4] as Uint32Array
  const t5 = CRC_TABLES[5] as Uint32Array
  const t6 = CRC_TABLES[6] as Uint32Array
  const t7 = CRC_TABLES[7] as Uint32Array
  // 条目字节是**视图**（见 readStoreZip 的 subarray）：byteOffset 不保证 4 字节对齐，
  // 所以按 DataView 取小端 word，而不是套一个 Uint32Array 视图（那会在奇数偏移上抛）。
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let crc = 0xffffffff
  let at = 0
  while (at + 8 <= total) {
    const low = (view.getUint32(at, true) ^ crc) >>> 0
    const high = view.getUint32(at + 4, true)
    crc =
      ((t7[low & 0xff] as number) ^
        (t6[(low >>> 8) & 0xff] as number) ^
        (t5[(low >>> 16) & 0xff] as number) ^
        (t4[low >>> 24] as number) ^
        (t3[high & 0xff] as number) ^
        (t2[(high >>> 8) & 0xff] as number) ^
        (t1[(high >>> 16) & 0xff] as number) ^
        (t0[high >>> 24] as number)) >>>
      0
    at += 8
  }
  while (at < total) {
    crc = (crc >>> 8) ^ (t0[(crc ^ (bytes[at] as number)) & 0xff] as number)
    at += 1
  }
  return (crc ^ 0xffffffff) >>> 0
}

const crc32Update = (state: number, bytes: Uint8Array): number => {
  const total = bytes.length
  if (total === 0) return state >>> 0
  const t0 = CRC_TABLES[0] as Uint32Array
  const t1 = CRC_TABLES[1] as Uint32Array
  const t2 = CRC_TABLES[2] as Uint32Array
  const t3 = CRC_TABLES[3] as Uint32Array
  const t4 = CRC_TABLES[4] as Uint32Array
  const t5 = CRC_TABLES[5] as Uint32Array
  const t6 = CRC_TABLES[6] as Uint32Array
  const t7 = CRC_TABLES[7] as Uint32Array
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let crc = state >>> 0
  let at = 0
  while (at + 8 <= total) {
    const low = (view.getUint32(at, true) ^ crc) >>> 0
    const high = view.getUint32(at + 4, true)
    crc =
      ((t7[low & 0xff] as number) ^
        (t6[(low >>> 8) & 0xff] as number) ^
        (t5[(low >>> 16) & 0xff] as number) ^
        (t4[low >>> 24] as number) ^
        (t3[high & 0xff] as number) ^
        (t2[(high >>> 8) & 0xff] as number) ^
        (t1[(high >>> 16) & 0xff] as number) ^
        (t0[high >>> 24] as number)) >>>
      0
    at += 8
  }
  while (at < total) {
    crc = (crc >>> 8) ^ (t0[(crc ^ (bytes[at] as number)) & 0xff] as number)
    at += 1
  }
  return crc >>> 0
}

/** 路径校验：与 `archive/zipReader.ts` 的 Zip Slip 防线同一口径（反斜杠 / NUL / 盘符 / `..` 段全拒）。 */
const safeEntryPath = (raw: string): string => {
  const normalized = raw.normalize('NFC')
  const head = normalized.endsWith('/') ? normalized.slice(0, -1) : normalized
  if (
    normalized.length === 0 ||
    normalized.includes('\\') ||
    normalized.includes('\0') ||
    /^[A-Za-z]:/.test(normalized) ||
    head.split('/').some((part) => part.length === 0 || part === '.' || part === '..')
  ) {
    throw new LegacyBackupArchiveError('archive-unreadable', `条目路径不合法：${JSON.stringify(raw)}`)
  }
  return normalized
}

type ZipEntry = { readonly path: string; readonly bytes: Uint8Array }

/**
 * 读一个**本仓库导出器写出的** ZIP：STORE（method 0）、无加密、ZIP32。
 *
 * 为什么自己写而不是引 fflate / `@jingluo/infrastructure/archive`：
 *  · `apps/mobile` 不声明 fflate 依赖（`apps/mobile/package.json`），本轮也不许改 package.json；
 *  · 包只开放 `./migration`（`packages/infrastructure/package.json` 的 exports），
 *    `archive` 子路径在 `apps/mobile/tsconfig.json` 里没有映射。
 * 所以这里只实现「导出器真正产出的那一种字节」（`zipWriter.ts:139-140`：STORE + mtime 1980）：
 * 其余压缩方式（method 8）一律 `corrupt/archive-unsupported-compression`，**不猜、不解**。
 *
 * ## 内存账（这是「读大包」这条路径的关键约束）
 *
 * 入参是一份**已经在内存里**的归档字节（`LegacyBackupDirPort.read` 的合同就是这样：
 * 手动导入那条路把 picker 读到的字节整份交上来，见 `legacyBackupImport.ts` 的
 * `PickedLegacyBackupFile`）。所以本函数的下限就是「入参本身」，能做的只有**不再多要一份**：
 *   · 每个条目的数据是入参的**视图**（`subarray`），不复制 ⇒ 峰值 = 入参 + 条目视图（O(条目数)）；
 *   · 条目的校验（CRC）仍然逐条真算，一次也只过一遍（分片表）；
 *   · 返回的 `ZipEntry.bytes` 与入参同寿命 —— 入参被回收，视图一起没，不存在「少了半份」。
 * 换句话说：**同一时刻在内存里的总字节数 = 这一份归档 + 一个分块 + 条目视图表**，
 * 与条目数无关、与单个条目多大无关（单个条目最大仍受 `limits.maxEntryBytes` 约束）。
 */
const readStoreZip = (bytes: Uint8Array, limits: LegacyBackupLimits): readonly ZipEntry[] => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (bytes.length < 22) {
    throw new LegacyBackupArchiveError('archive-unreadable', `ZIP 太短（${bytes.length} 字节），必然被截断`)
  }
  let eocd = -1
  const lowest = Math.max(0, bytes.length - 22 - ZIP64_U16)
  for (let at = bytes.length - 22; at >= lowest; at -= 1) {
    if (view.getUint32(at, true) === ZIP_EOCD_SIGNATURE && at + 22 + view.getUint16(at + 20, true) === bytes.length) {
      eocd = at
      break
    }
  }
  if (eocd < 0) {
    throw new LegacyBackupArchiveError('archive-unreadable', '找不到 ZIP 中央目录结尾（EOCD）：文件被截断或不是 ZIP')
  }
  const diskEntries = view.getUint16(eocd + 8, true)
  const count = view.getUint16(eocd + 10, true)
  const directoryBytes = view.getUint32(eocd + 12, true)
  const directoryOffset = view.getUint32(eocd + 16, true)
  if (view.getUint16(eocd + 4, true) !== 0 || view.getUint16(eocd + 6, true) !== 0 || diskEntries !== count) {
    throw new LegacyBackupArchiveError('archive-unreadable', 'ZIP 分卷 / 条目数自相矛盾')
  }
  if (count === ZIP64_U16 || directoryBytes === ZIP64_U32 || directoryOffset === ZIP64_U32) {
    throw new LegacyBackupArchiveError('archive-unreadable', 'ZIP64 字段不在本格式支持范围（导出器也不产出）')
  }
  if (directoryOffset + directoryBytes !== eocd) {
    throw new LegacyBackupArchiveError('archive-unreadable', '中央目录与 EOCD 位置对不上：文件被改写或截断')
  }
  if (count > limits.maxEntries) {
    throw new LegacyBackupArchiveError('archive-unreadable', `条目数 ${count} 超过上限 ${limits.maxEntries}`)
  }

  const entries: ZipEntry[] = []
  const seen = new Set<string>()
  let total = 0
  let cursor = 0
  for (let index = 0; index < count; index += 1) {
    const at = directoryOffset + cursor
    if (at + 46 > eocd) {
      throw new LegacyBackupArchiveError('archive-unreadable', '中央目录条目越界')
    }
    if (view.getUint32(at, true) !== ZIP_CENTRAL_SIGNATURE) {
      throw new LegacyBackupArchiveError('archive-unreadable', `第 ${index + 1} 个中央目录条目签名错误`)
    }
    const flags = view.getUint16(at + 8, true)
    const method = view.getUint16(at + 10, true)
    const crc = view.getUint32(at + 16, true)
    const compressedSize = view.getUint32(at + 20, true)
    const size = view.getUint32(at + 24, true)
    const nameLength = view.getUint16(at + 28, true)
    const extraLength = view.getUint16(at + 30, true)
    const commentLength = view.getUint16(at + 32, true)
    const localOffset = view.getUint32(at + 42, true)
    const next = cursor + 46 + nameLength + extraLength + commentLength
    if (next > directoryBytes) {
      throw new LegacyBackupArchiveError('archive-unreadable', '中央目录条目长度越界')
    }
    if ((flags & 0x1) !== 0) {
      throw new LegacyBackupArchiveError('archive-unreadable', 'ZIP 条目被加密：旧壳从不加密备份')
    }
    if (method !== 0) {
      throw new LegacyBackupArchiveError(
        'archive-unsupported-compression',
        `条目使用压缩方式 ${method}：旧壳导出器只写 STORE(0)，本读取器不猜其它方式`,
      )
    }
    if (compressedSize !== size) {
      throw new LegacyBackupArchiveError('archive-unreadable', 'STORE 条目的压缩前 / 后长度不一致')
    }
    if (size > limits.maxEntryBytes) {
      throw new LegacyBackupArchiveError('archive-unreadable', `单条目 ${size} 字节超过上限 ${limits.maxEntryBytes}`)
    }
    total += size
    if (total > limits.maxTotalBytes) {
      throw new LegacyBackupArchiveError('archive-unreadable', `累计解出 ${total} 字节超过上限 ${limits.maxTotalBytes}`)
    }
    let path = ''
    try {
      path = safeEntryPath(decodeText(bytes.subarray(at + 46, at + 46 + nameLength)))
    } catch {
      throw new LegacyBackupArchiveError('archive-unreadable', '条目名不是合法 UTF-8 或路径越界')
    }
    if (seen.has(path)) {
      throw new LegacyBackupArchiveError('archive-unreadable', `归档里出现同名条目：${path}`)
    }
    seen.add(path)
    cursor = next

    if (path.endsWith('/')) {
      continue
    }
    if (localOffset + 30 > directoryOffset) {
      throw new LegacyBackupArchiveError('archive-unreadable', `条目 ${path} 的本地头越界`)
    }
    if (view.getUint32(localOffset, true) !== ZIP_LOCAL_SIGNATURE) {
      throw new LegacyBackupArchiveError('archive-unreadable', `条目 ${path} 的本地头签名错误`)
    }
    const localNameLength = view.getUint16(localOffset + 26, true)
    const localExtraLength = view.getUint16(localOffset + 28, true)
    const dataStart = localOffset + 30 + localNameLength + localExtraLength
    const dataEnd = dataStart + compressedSize
    if (dataEnd > directoryOffset) {
      throw new LegacyBackupArchiveError('archive-unreadable', `条目 ${path} 的数据区越界（截断）`)
    }
    const nameBytes = bytes.subarray(localOffset + 30, localOffset + 30 + localNameLength)
    let localName = ''
    try {
      localName = safeEntryPath(decodeText(nameBytes))
    } catch {
      throw new LegacyBackupArchiveError('archive-unreadable', `条目 ${path} 的本地头名字不合法`)
    }
    if (localName !== path) {
      throw new LegacyBackupArchiveError('archive-unreadable', `条目 ${path} 与本地头名字 ${localName} 不一致`)
    }
    // **视图，不是副本**：`slice()` 会为每个条目再分配一份同长字节，200MB 的归档因此
    // 峰值翻倍（原件 + 全部条目副本）。`subarray` 与原件共享同一块内存，CRC / 解码 /
    // 交给桥的原件都只读它，而这块内存在本函数返回后仍然属于调用方持有的那份归档字节 ——
    // 所以视图不会延长任何东西的寿命，只是不再额外占一份。CRC 仍然逐条目真算（下面一行）。
    const data = bytes.subarray(dataStart, dataEnd)
    if (crc32(data) !== crc) {
      throw new LegacyBackupArchiveError('archive-unreadable', `条目 ${path} 的 CRC 校验不通过（内容损坏）`)
    }
    entries.push({ path, bytes: data })
  }
  if (cursor !== directoryBytes) {
    throw new LegacyBackupArchiveError('archive-unreadable', '中央目录声明长度与实际读完的长度不一致')
  }
  return entries
}

// ───────────────────────── 清单（`b-*.manifest.json`） ─────────────────────────

type ParsedManifest = {
  readonly id: string
  readonly createdAtUtc: string
  readonly archive: { readonly name: string; readonly sizeBytes: number; readonly sha256: string }
  readonly attachments: { readonly name: string; readonly sizeBytes: number; readonly sha256: string } | null
  readonly sessions: number
  readonly attachmentsCount: number
  readonly verified: boolean
  readonly origin: 'auto' | 'manual' | 'safety' | null
}

const ORIGINS = ['auto', 'manual', 'safety'] as const

const parseFileRef = (
  value: unknown,
): { readonly name: string; readonly sizeBytes: number; readonly sha256: string } | undefined => {
  if (!isRecord(value)) {
    return undefined
  }
  const name = textOf(value.name)
  const sizeBytes = value.size_bytes
  const sha256 = value.sha256
  if (name === undefined || name.length === 0) {
    return undefined
  }
  if (typeof sizeBytes !== 'number' || !Number.isFinite(sizeBytes) || sizeBytes < 0) {
    return undefined
  }
  if (!sha256ShapeOk(sha256)) {
    return undefined
  }
  return { name, sizeBytes, sha256 }
}

/**
 * 清单解析，严格照 `backupCore.ts:238-277` 的 `parseManifest` 口径（任何一项不合格 = 读不懂）。
 *
 * 两处刻意与旧壳对齐：
 *  · `verified` 不参与解析成败（旧壳也只把它记成字段，`checksumOk` 才消费它）—— 由调用方判；
 *  · `origin` 缺省（老清单）不算错（`backupCore.ts:89-93`、`:270-276`）。
 */
const parseManifest = (value: unknown): ParsedManifest | undefined => {
  if (!isRecord(value)) {
    return undefined
  }
  if (value.backup_format_version !== LEGACY_BACKUP_FORMAT_VERSION) {
    return undefined
  }
  const id = textOf(value.id)
  if (id === undefined || !id.startsWith(LEGACY_BACKUP_ID_PREFIX)) {
    return undefined
  }
  const createdAtUtc = textOf(value.created_at_utc)
  if (createdAtUtc === undefined || Number.isNaN(msOf(createdAtUtc))) {
    return undefined
  }
  const archive = parseFileRef(value.archive)
  if (archive === undefined) {
    return undefined
  }
  const summary = value.data_summary
  if (!isRecord(summary)) {
    return undefined
  }
  const sessions = countOf(summary.sessions)
  const attachmentsCount = countOf(summary.attachments)
  if (sessions === undefined || attachmentsCount === undefined) {
    return undefined
  }
  let attachments: ParsedManifest['attachments'] = null
  if (value.attachments !== null && value.attachments !== undefined) {
    const ref = parseFileRef(value.attachments)
    if (ref === undefined) {
      return undefined
    }
    attachments = ref
  }
  const rawOrigin = textOf(value.origin)
  const origin =
    rawOrigin !== undefined && (ORIGINS as readonly string[]).includes(rawOrigin)
      ? (rawOrigin as 'auto' | 'manual' | 'safety')
      : null
  return {
    id,
    createdAtUtc,
    archive,
    attachments,
    sessions,
    attachmentsCount,
    verified: value.verified === true,
    origin,
  }
}

/** `<id>.manifest.json` → id（`backupCore.ts:152-159`）；`status.json` 与别的一律 null。 */
export const parseManifestFileName = (name: string): string | null => {
  if (!name.endsWith(LEGACY_BACKUP_MANIFEST_SUFFIX)) {
    return null
  }
  const id = name.slice(0, -LEGACY_BACKUP_MANIFEST_SUFFIX.length)
  return id.startsWith(LEGACY_BACKUP_ID_PREFIX) && id.length > LEGACY_BACKUP_ID_PREFIX.length ? id : null
}

/** 备份 id → 毫秒（`b-YYYYMMDDTHHMMSSmmmZ`，UTC）。形态不对返回 NaN。 */
export const parseBackupIdTime = (id: string): number => {
  const match = BACKUP_ID_TIME.exec(id)
  if (match === null) {
    return NaN
  }
  const [, year, month, day, hour, minute, second, millisecond] = match
  return Date.UTC(
    Number(year),
    Number(month) - 1,
    Number(day),
    Number(hour),
    Number(minute),
    Number(second),
    Number(millisecond),
  )
}

/**
 * 时间取值，**按可信度**：清单 `created_at_utc`（`backupCore.ts:357-366` 指定的唯一可信来源）
 * → 备份 id 编码的 UTC 毫秒（`backupCore.ts:137-146`）→ 原生 mtime（旧壳列表的兜底，`backupApi.ts:212`）。
 */
export const resolveBackupTime = (input: {
  readonly setId: string
  readonly manifestCreatedAtUtc: string | null
  readonly mtimeMs: number | null
}): LegacyBackupTime | null => {
  if (input.manifestCreatedAtUtc !== null) {
    const epochMs = msOf(input.manifestCreatedAtUtc)
    if (Number.isFinite(epochMs)) {
      return { iso: new Date(epochMs).toISOString(), epochMs, source: 'manifest-created-at' }
    }
  }
  const fromId = parseBackupIdTime(input.setId)
  if (Number.isFinite(fromId)) {
    return { iso: new Date(fromId).toISOString(), epochMs: fromId, source: 'backup-id' }
  }
  if (input.mtimeMs !== null && Number.isFinite(input.mtimeMs)) {
    return { iso: new Date(input.mtimeMs).toISOString(), epochMs: input.mtimeMs, source: 'native-mtime' }
  }
  return null
}

// ───────────────────────── 目录扫描（三态的「便宜检查」） ─────────────────────────

type SetFiles = {
  manifest?: LegacyBackupFileEntry
  archive?: LegacyBackupFileEntry
  attachments?: LegacyBackupFileEntry
}

/** 目录里属于备份集的文件（`.part`、`status.json` 已剔除）。 */
const backupSetsOf = (files: readonly LegacyBackupFileEntry[]): ReadonlyMap<string, SetFiles> => {
  const sets = new Map<string, SetFiles>()
  const claim = (id: string): SetFiles => {
    const existing = sets.get(id)
    if (existing !== undefined) {
      return existing
    }
    const created: SetFiles = {}
    sets.set(id, created)
    return created
  }
  for (const file of files) {
    if (file.name.endsWith(LEGACY_BACKUP_PART_SUFFIX) || file.name === LEGACY_BACKUP_STATUS_FILE_NAME) {
      continue
    }
    const manifestId = parseManifestFileName(file.name)
    if (manifestId !== null) {
      claim(manifestId).manifest = file
      continue
    }
    if (file.name.endsWith(LEGACY_BACKUP_ATTACHMENTS_SUFFIX)) {
      claim(file.name.slice(0, -LEGACY_BACKUP_ATTACHMENTS_SUFFIX.length)).attachments = file
      continue
    }
    if (file.name.endsWith(LEGACY_BACKUP_ARCHIVE_SUFFIX)) {
      claim(file.name.slice(0, -LEGACY_BACKUP_ARCHIVE_SUFFIX.length)).archive = file
    }
  }
  return sets
}

const readText = async (
  dir: LegacyBackupDirPort,
  name: string,
  limits: LegacyBackupLimits,
): Promise<string | null> => {
  const bytes = await dir.read(name)
  if (bytes === undefined) {
    return null
  }
  if (bytes.length > limits.maxManifestBytes) {
    throw new LegacyBackupArchiveError(
      'manifest-unreadable',
      `清单 ${name} 有 ${bytes.length} 字节，超过上限 ${limits.maxManifestBytes}`,
    )
  }
  return decodeText(bytes)
}

/**
 * 扫一遍目录，给每份备份集一个**便宜结论**（不解析 ZIP、不算整档摘要 —— 与旧壳的 `scanBackups`
 * 同一分工：`backupApi.ts:168-223` 的 `checksumOk` 只看清单 + 文件在不在 + 字节数）。
 *
 * 只有**有清单**的 id 才算备份集：`.zip` 在但清单不在 = 半成品（`backupCore.ts:18-19`），
 * 不进列表、不删除、也不当成「没有备份」以外的任何东西。
 */
export const listLegacyBackupSets = async (
  dir: LegacyBackupDirPort,
  limits: LegacyBackupLimits = LEGACY_BACKUP_DEFAULT_LIMITS,
): Promise<readonly LegacyBackupSetSummary[]> => {
  const files = await dir.list()
  const byName = new Map(files.map((file) => [file.name, file]))
  const summaries: LegacyBackupSetSummary[] = []
  for (const [setId, set] of backupSetsOf(files)) {
    if (set.manifest === undefined) {
      continue
    }
    const manifestFileName = set.manifest.name
    let text: string | null = null
    let readFailure: LegacyBackupArchiveError | null = null
    try {
      text = await readText(dir, manifestFileName, limits)
    } catch (error) {
      readFailure =
        error instanceof LegacyBackupArchiveError
          ? error
          : new LegacyBackupArchiveError('manifest-unreadable', String(error))
      text = null
    }
    let parsed: ParsedManifest | undefined
    if (text !== null) {
      try {
        parsed = parseManifest(JSON.parse(text))
      } catch {
        parsed = undefined
      }
    }
    const mtimeMs = Number.isFinite(set.manifest.mtimeMs) ? set.manifest.mtimeMs : null
    const time = resolveBackupTime({
      setId,
      manifestCreatedAtUtc: parsed === undefined ? null : parsed.createdAtUtc,
      mtimeMs,
    })
    const corrupt = (
      reason: LegacyBackupCorruptReason,
      detail: string,
      patch: Partial<LegacyBackupSetSummary> = {},
    ): void => {
      summaries.push({
        setId,
        state: 'corrupt',
        backupTime: time,
        reason,
        detail,
        archiveName: parsed?.archive.name ?? null,
        attachmentsName: parsed?.attachments?.name ?? null,
        declaredSessions: parsed?.sessions ?? null,
        declaredAttachments: parsed?.attachmentsCount ?? null,
        origin: parsed?.origin ?? null,
        archiveBytes: parsed?.archive.sizeBytes ?? null,
        manifestFileName,
        ...patch,
      })
    }

    if (parsed === undefined) {
      corrupt(
        'manifest-unreadable',
        readFailure?.detail ?? '清单读不出来或结构不合格（不是「大概能用」：恢复前就该判损坏）',
        { backupTime: null, archiveName: null, attachmentsName: null, declaredSessions: null, declaredAttachments: null, origin: null, archiveBytes: null },
      )
      continue
    }
    if (parsed.id !== setId) {
      corrupt('manifest-unreadable', `清单里的 id（${parsed.id}）与文件名（${setId}）不一致`)
      continue
    }
    if (!parsed.verified) {
      corrupt(
        'manifest-unreadable',
        '清单没有 verified 标记：这份备份的落盘校验没有完成过（半成品，不是备份）',
      )
      continue
    }
    const archive = byName.get(parsed.archive.name)
    if (archive === undefined) {
      corrupt('archive-missing', `清单声明的主归档 ${parsed.archive.name} 不在目录里`)
      continue
    }
    const attachmentRef = parsed.attachments
    const attachmentsFile = attachmentRef === null ? undefined : byName.get(attachmentRef.name)
    if (attachmentRef !== null && attachmentsFile === undefined) {
      corrupt('archive-missing', `清单声明的附件包 ${attachmentRef.name} 不在目录里`)
      continue
    }
    const sizeMismatch =
      archive.sizeBytes !== parsed.archive.sizeBytes ||
      (attachmentRef !== null && attachmentsFile !== undefined && attachmentsFile.sizeBytes !== attachmentRef.sizeBytes)
    const hashMismatch =
      (archive.sha256 !== undefined && archive.sha256 !== parsed.archive.sha256) ||
      (attachmentRef !== null &&
        attachmentsFile !== undefined &&
        attachmentsFile.sha256 !== undefined &&
        attachmentsFile.sha256 !== attachmentRef.sha256)
    if (sizeMismatch || hashMismatch) {
      corrupt('archive-mismatch', '归档的字节数或 sha256 与清单声明不一致（文件被截断 / 被换过）')
      continue
    }
    summaries.push({
      setId,
      state: 'valid',
      backupTime: time,
      reason: null,
      detail: null,
      archiveName: parsed.archive.name,
      attachmentsName: attachmentRef?.name ?? null,
      declaredSessions: parsed.sessions,
      declaredAttachments: parsed.attachmentsCount,
      origin: parsed.origin,
      archiveBytes: parsed.archive.sizeBytes,
      archiveSha256: parsed.archive.sha256,
      attachmentsSha256: attachmentRef?.sha256 ?? null,
      manifestFileName,
    })
  }
  summaries.sort((left, right) => (right.backupTime?.epochMs ?? -Infinity) - (left.backupTime?.epochMs ?? -Infinity))
  return summaries
}

// ───────────────────────── 归档 → 旧库行（会话 / 消息 / 文件） ─────────────────────────

/** 归档里的一条消息 —— 只列本文件真正消费的字段（其余原样忽略）。 */
type ArchiveMessage = {
  readonly id: number
  readonly parentId: number | null
  readonly role: 'USER' | 'ASSISTANT'
  readonly status: string
  readonly thinkingEnabled: boolean
  readonly searchEnabled: boolean
  readonly insertedAtMs: number
  readonly fragments: readonly Readonly<Record<string, unknown>>[]
}

type ArchiveSession = {
  readonly id: string
  readonly title: string | null
  readonly currentMessageId: number
  readonly insertedAtMs: number
  readonly updatedAtMs: number
  readonly messages: readonly ArchiveMessage[]
  readonly branchOf: Readonly<Record<string, unknown>> | null
}

const READ_STATUSES = new Set([
  'WIP',
  'FINISHED',
  'CONTENT_FILTER',
  'FAILED',
  'INCOMPLETE',
  'CONTEXT_LENGTH_EXCEEDED',
  'TIMEOUT',
])

const parseArchiveSession = (sessionId: string, value: unknown): ArchiveSession => {
  const fail = (detail: string): never => {
    throw new LegacyBackupArchiveError('session-unreadable', `${sessionId}: ${detail}`)
  }
  if (!isRecord(value)) {
    return fail('会话 JSON 不是对象')
  }
  if (textOf(value.id) !== sessionId) {
    return fail('会话 id 与文件名不一致')
  }
  const rawMessages = value.messages
  if (!Array.isArray(rawMessages)) {
    return fail('messages 不是数组')
  }
  const messages: ArchiveMessage[] = []
  for (const raw of rawMessages) {
    if (!isRecord(raw)) {
      return fail('消息不是对象')
    }
    const messageId = raw.id
    if (typeof messageId !== 'number' || !Number.isInteger(messageId) || messageId <= 0) {
      return fail('消息 id 不是正整数')
    }
    const role = raw.role
    if (role !== 'USER' && role !== 'ASSISTANT') {
      return fail(`消息 ${String(messageId)} 的 role 不认识：${String(role)}`)
    }
    const status = textOf(raw.status)
    if (status === undefined || !READ_STATUSES.has(status)) {
      return fail(`消息 ${String(messageId)} 的 status 不认识：${String(raw.status)}`)
    }
    const parentId = raw.parent_id
    if (parentId !== null && (typeof parentId !== 'number' || !Number.isInteger(parentId))) {
      return fail(`消息 ${String(messageId)} 的 parent_id 不合法`)
    }
    const insertedAtMs = msOf(raw.inserted_at)
    if (!Number.isFinite(insertedAtMs)) {
      return fail(`消息 ${String(messageId)} 的 inserted_at 不能解析`)
    }
    const fragments = raw.fragments
    if (!Array.isArray(fragments)) {
      return fail(`消息 ${String(messageId)} 的 fragments 不是数组`)
    }
    messages.push({
      id: messageId,
      parentId: parentId as number | null,
      role,
      status,
      thinkingEnabled: raw.thinking_enabled === true,
      searchEnabled: raw.search_enabled === true,
      insertedAtMs,
      fragments: fragments.filter(isRecord),
    })
  }
  const insertedAtMs = msOf(value.inserted_at)
  const updatedAtMs = msOf(value.updated_at)
  if (!Number.isFinite(insertedAtMs) || !Number.isFinite(updatedAtMs)) {
    return fail('会话的 inserted_at / updated_at 不能解析')
  }
  const currentMessageId = value.current_message_id
  const branch = value.branch_of
  if (branch !== undefined && branch !== null && !isRecord(branch)) {
    return fail('branch_of 不是对象')
  }
  return {
    id: sessionId,
    title: textOf(value.title) ?? null,
    currentMessageId: typeof currentMessageId === 'number' ? currentMessageId : 0,
    insertedAtMs,
    updatedAtMs,
    messages,
    branchOf: isRecord(branch) ? branch : null,
  }
}

/** 链接会渲染成 href，只接受 HTTP / HTTPS（与 `history/toLocal.ts:66-73` 同口径）。 */
const isWebUrl = (value: unknown): value is string =>
  typeof value === 'string' && /^https?:\/\//i.test(value)

type LocalFileAttachment = {
  readonly id: string
  readonly name: string
  readonly size: number
  readonly isImage: boolean
  readonly mimeType: string
}

const fileAttachmentOf = (entry: Readonly<Record<string, unknown>>): LocalFileAttachment | null => {
  const id = textOf(entry.id)
  const name = textOf(entry.file_name)
  if (id === undefined || id.length === 0 || name === undefined) {
    return null
  }
  const size = typeof entry.file_size === 'number' && Number.isFinite(entry.file_size) ? entry.file_size : 0
  // 图片身份来自归档（`history/format.ts:187` 的 `is_image`），不由 MIME 猜。
  return { id, name, size, isImage: entry.is_image === true, mimeType: '' }
}

const fetched = (
  url: string,
  title: string | null,
  publishedAt: string | null,
): Readonly<Record<string, unknown>> => ({
  type: 'web_fetch_result',
  url,
  content: {
    type: 'document',
    source: { type: 'text', media_type: 'text/plain', data: '' },
    title,
  },
  published_at: publishedAt,
})

const FETCH_UNAVAILABLE: Readonly<Record<string, unknown>> = {
  type: 'web_fetch_tool_result_error',
  error_code: 'unavailable',
}

const toolBlocks = (
  id: string,
  input: Readonly<Record<string, unknown>>,
  kind: 'read_link' | 'search' | 'deep_search',
  result?: Readonly<Record<string, unknown>>,
): readonly Readonly<Record<string, unknown>>[] => [
  {
    type: 'server_tool_use',
    id,
    name: kind === 'read_link' ? 'deepseek_read_url' : 'deepseek_web_search',
    input,
    kind,
    caller: { type: 'direct' },
  },
  ...(result === undefined ? [] : [result]),
]

const fetchResult = (
  toolUseId: string,
  content: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> => ({
  type: 'web_fetch_tool_result',
  tool_use_id: toolUseId,
  kind: 'deep_search',
  content,
})

/**
 * 归档片段 → 旧版内容块。**逐条照抄** `history/toLocal.ts:151-245` 的 `toBlocks`：
 *  · 搜索类片段以「同一回复里有没有 TOOL_OPEN / TOOL_FIND」区分 `search` / `deep_search`；
 *  · READ_LINK 把 URL + 标题 + 签名放进工具结果，只有签名也保留；
 *  · 没有链接的 TOOL_OPEN 不展示；没有对应展示的片段（TIP / CONTENT_RISK / PARTIAL_FILE_READ /
 *    TOOL_IMAGE_SEARCH / FILE）直接丢弃 —— 旧版自己做的是同一件事，不是本读取器新加的取舍。
 */
const blocksOfFragments = (
  fragments: readonly Readonly<Record<string, unknown>>[],
  messageId: string,
): readonly Readonly<Record<string, unknown>>[] => {
  const searchKind: 'search' | 'deep_search' = fragments.some(
    (item) => item.type === 'TOOL_OPEN' || item.type === 'TOOL_FIND',
  )
    ? 'deep_search'
    : 'search'
  const blocks: Readonly<Record<string, unknown>>[] = []
  fragments.forEach((item, index) => {
    const id = `history-${messageId}-${index}`
    switch (item.type) {
      case 'RESPONSE':
        blocks.push({ type: 'text', text: textOf(item.content) ?? '' })
        return
      case 'TEMPLATE_RESPONSE':
        blocks.push({ type: 'text', text: textOf(item.content) ?? '', isTemplate: true })
        return
      case 'THINK': {
        const elapsed = item.elapsed_secs
        blocks.push({
          type: 'thinking',
          thinking: textOf(item.content) ?? '',
          ...(typeof elapsed === 'number' && Number.isFinite(elapsed) ? { elapsedSeconds: elapsed } : {}),
        })
        return
      }
      case 'TOOL_SEARCH': {
        const queries = Array.isArray(item.queries)
          ? item.queries.filter((entry): entry is string => typeof entry === 'string')
          : []
        const status = textOf(item.status)
        const results = Array.isArray(item.results) ? item.results.filter(isRecord) : []
        blocks.push(
          ...toolBlocks(
            id,
            { action: 'search', query: queries[0] ?? '', queries },
            searchKind,
            status === 'WIP'
              ? undefined
              : {
                  type: 'web_search_tool_result',
                  tool_use_id: id,
                  kind: searchKind,
                  content:
                    status === 'FAILED'
                      ? [{ type: 'web_search_tool_result_error', error_code: 'unavailable' }]
                      : results
                          .filter((result) => isWebUrl(result.url))
                          .map((result) => ({
                            type: 'web_search_result',
                            url: result.url as string,
                            title: textOf(result.title) ?? '',
                            snippet: textOf(result.snippet) ?? '',
                            site_icon: isWebUrl(result.site_icon) ? result.site_icon : null,
                            site_name: textOf(result.site_name) ?? null,
                            page_age: textOf(result.published_at) ?? null,
                            encrypted_content: '',
                          })),
                },
          ),
        )
        return
      }
      case 'TOOL_OPEN': {
        if (!isWebUrl(item.url)) {
          return
        }
        const status = textOf(item.status)
        blocks.push(
          ...toolBlocks(
            id,
            { action: 'open_page', url: item.url },
            'deep_search',
            status === 'WIP'
              ? undefined
              : fetchResult(
                  id,
                  status === 'FINISHED'
                    ? fetched(item.url, textOf(item.title) ?? null, textOf(item.published_at) ?? null)
                    : FETCH_UNAVAILABLE,
                ),
          ),
        )
        return
      }
      case 'TOOL_FIND': {
        const status = textOf(item.status)
        blocks.push(
          ...toolBlocks(
            id,
            { action: 'find_in_page', url: '', pattern: textOf(item.pattern) ?? '' },
            'deep_search',
            status === 'WIP'
              ? undefined
              : fetchResult(id, status === 'FINISHED' ? fetched('', null, null) : FETCH_UNAVAILABLE),
          ),
        )
        return
      }
      case 'READ_LINK': {
        const results = Array.isArray(item.results) ? item.results.filter(isRecord) : []
        results.forEach((result, resultIndex) => {
          const url = isWebUrl(result.url) ? result.url : ''
          const signature = textOf(result.signature) ?? ''
          if (url.length === 0 && signature.trim().length === 0) {
            return
          }
          const toolId = `${id}-${resultIndex}`
          blocks.push(
            ...toolBlocks(toolId, { action: 'read_link', url }, 'read_link', {
              type: 'web_fetch_tool_result',
              tool_use_id: toolId,
              kind: 'read_link',
              content: fetched(url, textOf(result.title) ?? null, null),
              signature,
            }),
          )
        })
        return
      }
      default:
        return
    }
  })
  return blocks
}

/** 归档的回复状态 → 旧版 `ReplyStatus`（`history/toLocal.ts:247-256`）。 */
const REPLY_STATUS: Readonly<Record<string, string>> = {
  FINISHED: 'done',
  CONTENT_FILTER: 'done',
  FAILED: 'error',
  CONTEXT_LENGTH_EXCEEDED: 'error',
  INCOMPLETE: 'stopped',
  TIMEOUT: 'error',
  WIP: 'stopped',
}

type LegacyRow = Readonly<Record<string, unknown>>

type LocalConversion =
  | {
      readonly ok: true
      readonly session: LegacyRow
      /** 图片引用：归档条目路径 → 文件 id（与 `history/toLocal.ts:417-450` 同口径）。 */
      readonly images: ReadonlyMap<string, string>
      readonly skips: readonly LegacyBackupSkip[]
    }
  | {
      readonly ok: false
      readonly reason: 'invalid-branches' | 'invalid-files'
      readonly detail: string
      readonly skips: readonly LegacyBackupSkip[]
    }

/** 分支指针损坏时的兜底：取最深的一条消息，沿父链回溯出的链就是默认展示分支（O(N) 深度记忆化）。 */
const deepest = (messages: readonly LegacyRow[], byId: ReadonlyMap<number, LegacyRow>): LegacyRow => {
  let best = messages[messages.length - 1] as LegacyRow
  let bestDepth = -1
  const maxSteps = messages.length
  const memoDepth = new Map<LegacyRow, number>()
  const trail: LegacyRow[] = []
  for (const message of messages) {
    trail.length = 0
    let depth = 0
    let current: LegacyRow | undefined = message
    let capped = false
    while (typeof current?.parentId === 'string') {
      const cached = memoDepth.get(current)
      if (cached !== undefined) {
        depth += cached
        if (depth > maxSteps) {
          depth = maxSteps + 1
          capped = true
        }
        break
      }
      trail.push(current)
      depth += 1
      current = byId.get(Number(current.parentId))
      if (depth > maxSteps) {
        capped = true
        break
      }
    }
    if (current !== undefined && typeof current.parentId !== 'string' && !memoDepth.has(current)) {
      memoDepth.set(current, 0)
    }
    if (!capped) {
      let suffixDepth = depth - trail.length
      for (let i = trail.length - 1; i >= 0; i -= 1) {
        suffixDepth += 1
        memoDepth.set(trail[i] as LegacyRow, suffixDepth)
      }
    }
    if (depth >= bestDepth) {
      bestDepth = depth
      best = message
    }
  }
  return best
}

/**
 * 单条会话转换 —— 照 `history/toLocal.ts:281-474` 的口径：消息树还原、当前分支指针、
 * 以及「父消息缺失 / 角色冲突 / id 重复 → 只丢这一条消息」的降级。
 *
 * 唯一比旧版更严的一处：图片路径越界直接判**整条会话损坏**，不提供 `degradeFiles` 那种
 * 「静默少附件」的档 —— 恢复路径宁可报错让用户换一份备份，也不交一份看着完整的残缺数据。
 */
const toLocalSession = (session: ArchiveSession): LocalConversion => {
  const skips: LegacyBackupSkip[] = []
  const sorted = [...session.messages].sort((left, right) => left.id - right.id)
  const byId = new Map<number, LegacyRow>()
  const messages: LegacyRow[] = []
  for (const message of sorted) {
    const parent = message.parentId === null ? undefined : byId.get(message.parentId)
    const rootNotUser = message.parentId === null && message.role !== 'USER'
    const missingParent = message.parentId !== null && parent === undefined
    const roleClash = parent !== undefined && parent.role === (message.role === 'USER' ? 'user' : 'assistant')
    if (byId.has(message.id) || rootNotUser || missingParent || roleClash) {
      skips.push({
        scope: 'message',
        sessionId: session.id,
        messageId: String(message.id),
        reason: 'invalid-branches',
        detail: rootNotUser
          ? '根消息不是用户提问'
          : missingParent
            ? '父消息不存在'
            : roleClash
              ? '父子消息角色冲突'
              : '消息 id 重复',
      })
      continue
    }
    const base: Record<string, unknown> =
      message.role === 'USER'
        ? {
            id: String(message.id),
            role: 'user',
            createdAt: message.insertedAtMs,
            content: message.fragments
              .map((item) => (item.type === 'REQUEST' ? textOf(item.content) ?? '' : ''))
              .join(''),
            files: message.fragments.flatMap((item) =>
              item.type === 'FILE' && Array.isArray(item.files)
                ? item.files
                    .filter(isRecord)
                    .map(fileAttachmentOf)
                    .filter((file): file is LocalFileAttachment => file !== null)
                : [],
            ),
          }
        : (() => {
            const refused = message.status === 'CONTENT_FILTER'
            const blocks = blocksOfFragments(message.fragments, String(message.id))
            return {
              id: String(message.id),
              role: 'assistant',
              createdAt: message.insertedAtMs,
              model: null,
              thinking: message.thinkingEnabled,
              search: message.searchEnabled,
              prefix: false,
              status: REPLY_STATUS[message.status] ?? 'stopped',
              // 拒绝回复丢弃模型正文与思考，保留模板提示与工具步骤（`history/toLocal.ts:262-272`）。
              ...(refused ? { stopReason: 'refusal' } : {}),
              blocks: refused
                ? blocks.filter(
                    (block) => block.type !== 'thinking' && (block.type !== 'text' || block.isTemplate === true),
                  )
                : blocks,
            }
          })()
    base.parentId = parent === undefined ? null : parent.id
    if (parent !== undefined) {
      ;(parent as Record<string, unknown>).selectedChildId = base.id
    }
    byId.set(message.id, base)
    messages.push(base)
  }

  if (messages.length === 0) {
    skips.push({
      scope: 'session',
      sessionId: session.id,
      messageId: null,
      reason: 'invalid-branches',
      detail: '一条消息都没能构造出来',
    })
    return { ok: false, reason: 'invalid-branches', detail: '一条消息都没能构造出来', skips }
  }

  let current = byId.get(session.currentMessageId)
  if (current === undefined) {
    skips.push({
      scope: 'branch',
      sessionId: session.id,
      messageId: String(session.currentMessageId),
      reason: 'invalid-branches',
      detail: 'current_message_id 指向不存在的消息，已回退到最深的一条链',
    })
    current = deepest(messages, byId)
  }
  // 当前消息就是用户停留的位置，后面即使还有消息也不继续展开（`history/toLocal.ts:343-345`）。
  ;(current as Record<string, unknown>).selectedChildId = undefined
  while (typeof current.parentId === 'string') {
    const parent = byId.get(Number(current.parentId))
    if (parent === undefined) {
      break
    }
    ;(parent as Record<string, unknown>).selectedChildId = current.id
    current = parent
  }

  const images = new Map<string, string>()
  let filesBroken: string | null = null
  const expectedPrefix = `${LEGACY_BACKUP_ARCHIVE_SESSION_DIR}${session.id}_files/`
  for (const message of session.messages) {
    for (const fragment of message.fragments) {
      if (fragment.type !== 'FILE' || !Array.isArray(fragment.files)) {
        continue
      }
      for (const entry of fragment.files.filter(isRecord)) {
        if (entry.is_image !== true) {
          continue
        }
        const fileId = textOf(entry.id)
        const rawPath = textOf(entry.export_path)
        if (fileId === undefined || rawPath === undefined) {
          continue
        }
        // 读取端把条目名规范为 NFC，引用也按同样规则比较（`history/toLocal.ts:427-430`）。
        const path = rawPath.normalize('NFC')
        const existing = images.get(path)
        if (!path.startsWith(expectedPrefix) || (existing !== undefined && existing !== fileId)) {
          filesBroken = `图片条目 ${path} 不在本会话目录下，或同一路径对应了两个文件 id`
          break
        }
        images.set(path, fileId)
      }
      if (filesBroken !== null) {
        break
      }
    }
    if (filesBroken !== null) {
      break
    }
  }
  if (filesBroken !== null) {
    skips.push({
      scope: 'session',
      sessionId: session.id,
      messageId: null,
      reason: 'invalid-files',
      detail: filesBroken,
    })
    return { ok: false, reason: 'invalid-files', detail: filesBroken, skips }
  }

  return { ok: true, session: sessionRowOf(session, messages, current.id), images, skips }
}

/**
 * 旧 `sessions` 表的行（旧 `types.ts:168-196` 的 `Session`）：
 * `id / title / createdAt / updatedAt / messages / rootMessageId`，分支会话再带 `branchOf`。
 *
 * 刻意**不写** `pinnedAt`：归档里的 `pinned` 是 `toArchive.ts:282-289` 写死的 `false`，
 * 把它读成「未置顶」是唯一诚实的解释（置顶顺序旧壳自己也没导出）。
 */
const sessionRowOf = (
  session: ArchiveSession,
  messages: readonly LegacyRow[],
  rootMessageId: unknown,
): LegacyRow => ({
  id: session.id,
  // 空标题在旧版按「新对话」显示，导出时还原为 null（`history/toLocal.ts:397-398`）。
  title: session.title ?? '',
  createdAt: session.insertedAtMs,
  updatedAt: session.updatedAtMs,
  messages,
  rootMessageId,
  ...(session.branchOf === null
    ? {}
    : {
        branchOf: {
          sessionId: textOf(session.branchOf.session_id) ?? '',
          createdAt: msOf(session.branchOf.created_at),
          ...(textOf(session.branchOf.message_id) === undefined
            ? {}
            : { messageId: session.branchOf.message_id }),
        },
      }),
})

/** 旧 `sessionSummaries` 表的行（旧 `types.ts:198-217` 的 `toSessionSummary` + `fileIds`）。 */
const summaryRowOf = (session: ArchiveSession, sessionRow: LegacyRow): LegacyRow => {
  const fileIds: string[] = []
  for (const message of session.messages) {
    for (const fragment of message.fragments) {
      if (fragment.type !== 'FILE' || !Array.isArray(fragment.files)) {
        continue
      }
      for (const entry of fragment.files.filter(isRecord)) {
        const fileId = textOf(entry.id)
        if (fileId !== undefined && !fileIds.includes(fileId)) {
          fileIds.push(fileId)
        }
      }
    }
  }
  return {
    id: session.id,
    title: session.title ?? '',
    createdAt: session.insertedAtMs,
    updatedAt: session.updatedAtMs,
    ...(sessionRow.branchOf === undefined ? {} : { branchOf: sessionRow.branchOf }),
    fileIds,
  }
}

// ───────────────────────── 打开一份备份（完整校验 + 转成旧库源） ─────────────────────────

/** 归档解析出来的中间结果。 */
type LazyBinaryDescriptor = {
  readonly archiveName: string
  readonly dataStart: number
  readonly byteLength: number
  readonly sha256?: string
  readonly readBytes: () => Promise<Uint8Array | undefined>
}

type ArchiveContent = {
  readonly sessions: readonly LegacyRow[]
  readonly summaries: readonly LegacyRow[]
  readonly messages: number
  readonly files: ReadonlyMap<string, Uint8Array>
  readonly lazyFiles?: ReadonlyMap<string, LazyBinaryDescriptor>
  readonly closeDir?: () => Promise<void>
  readonly attachments: readonly LegacyRow[]
  readonly attachmentTexts: readonly LegacyRow[]
  readonly sessionIndex: readonly LegacyRow[]
  readonly skips: readonly LegacyBackupSkip[]
  readonly warnings: readonly string[]
}

const isSessionPath = (path: string): boolean =>
  path.startsWith(LEGACY_BACKUP_ARCHIVE_SESSION_DIR) &&
  path.endsWith('.json') &&
  !path.slice(LEGACY_BACKUP_ARCHIVE_SESSION_DIR.length).includes('/')

const readArchiveContent = (
  archiveEntries: readonly ZipEntry[],
  attachmentsEntries: readonly ZipEntry[],
  limits: LegacyBackupLimits,
  declared: { readonly sessions: number | null },
): ArchiveContent => {
  const first = archiveEntries[0]
  if (first === undefined || first.path !== LEGACY_BACKUP_ARCHIVE_MANIFEST_PATH) {
    throw new LegacyBackupArchiveError(
      'archive-manifest-invalid',
      `主归档第一个条目必须是 ${LEGACY_BACKUP_ARCHIVE_MANIFEST_PATH}，实际是 ${first?.path ?? '（空归档）'}`,
    )
  }
  let archiveManifest: unknown
  try {
    archiveManifest = JSON.parse(decodeText(first.bytes))
  } catch {
    throw new LegacyBackupArchiveError('archive-manifest-invalid', '归档清单不是合法 JSON')
  }
  if (!isRecord(archiveManifest)) {
    throw new LegacyBackupArchiveError('archive-manifest-invalid', '归档清单不是对象')
  }
  const exportFormatVersion = archiveManifest.export_format_version
  if (typeof exportFormatVersion !== 'number' || !Number.isInteger(exportFormatVersion) || exportFormatVersion <= 0) {
    throw new LegacyBackupArchiveError('archive-manifest-invalid', 'export_format_version 不是正整数')
  }
  const warnings: string[] = []
  if (exportFormatVersion !== LEGACY_BACKUP_CURRENT_EXPORT_FORMAT_VERSION) {
    // 只警告不拒绝：字段级校验才是硬约束，版本号只说明「哪一代」。老版本长什么样未确认。
    warnings.push(`export-format-version:${exportFormatVersion}`)
  }

  const byPath = new Map(archiveEntries.map((entry) => [entry.path, entry]))
  const sessions: LegacyRow[] = []
  const summaries: LegacyRow[] = []
  const skips: LegacyBackupSkip[] = []
  const wantedImages = new Map<string, string>()
  let messageCount = 0

  for (const entry of archiveEntries) {
    if (!isSessionPath(entry.path)) {
      continue
    }
    const sessionId = entry.path.slice(LEGACY_BACKUP_ARCHIVE_SESSION_DIR.length, -'.json'.length)
    let parsed: unknown
    try {
      parsed = JSON.parse(decodeText(entry.bytes))
    } catch {
      throw new LegacyBackupArchiveError('session-unreadable', `${sessionId}: 会话 JSON 不是合法 JSON`)
    }
    const session = parseArchiveSession(sessionId, parsed)
    const converted = toLocalSession(session)
    skips.push(...converted.skips)
    if (!converted.ok) {
      throw new LegacyBackupArchiveError(
        'session-unreadable',
        `${sessionId}: ${converted.detail}（整份判损坏：静默丢会话比报错更糟）`,
      )
    }
    sessions.push(converted.session)
    summaries.push(summaryRowOf(session, converted.session))
    // 只数**真的构造出来**的消息：被降级丢掉的单条不许算进 `counts.messages`。
    const built = converted.session.messages
    messageCount += Array.isArray(built) ? built.length : 0
    for (const [path, fileId] of converted.images) {
      wantedImages.set(path, fileId)
    }
  }

  const files = new Map<string, Uint8Array>()
  for (const [path, fileId] of wantedImages) {
    const entry = byPath.get(path)
    if (entry === undefined) {
      throw new LegacyBackupArchiveError('session-unreadable', `会话引用的图片条目 ${path} 不在归档里`)
    }
    if (entry.bytes.length > limits.maxEntryBytes) {
      throw new LegacyBackupArchiveError('session-unreadable', `图片条目 ${path} 超过单条目上限`)
    }
    files.set(fileId, entry.bytes)
  }

  let sessionIndex: LegacyRow[] = []
  const indexEntry = byPath.get(LEGACY_BACKUP_ARCHIVE_INDEX_PATH)
  if (indexEntry !== undefined) {
    try {
      const parsed: unknown = JSON.parse(decodeText(indexEntry.bytes))
      sessionIndex = Array.isArray(parsed) ? parsed.filter(isRecord) : []
    } catch {
      // 索引只是旁证（导入链路不用它决定内容），读不懂就记警告。
      warnings.push('session-index-unreadable')
    }
  } else {
    warnings.push('session-index-missing')
  }
  if (declared.sessions !== null && declared.sessions !== sessions.length) {
    // 清单说的会话数 ≠ 归档里能读出的会话数：不拒绝（清单只是概况），但必须留痕。
    warnings.push(`session-count-mismatch:declared=${declared.sessions}:found=${sessions.length}`)
  }

  const attachmentContent = readAttachmentsEntries(attachmentsEntries, limits)
  for (const [localPath, bytes] of attachmentContent.blobs) {
    const existing = files.get(localPath)
    if (existing !== undefined && existing.length !== bytes.length) {
      throw new LegacyBackupArchiveError('attachments-unreadable', `原件 ${localPath} 在两处出现且字节数不同`)
    }
    files.set(localPath, bytes)
  }

  return {
    sessions,
    summaries,
    messages: messageCount,
    files,
    attachments: attachmentContent.rows,
    attachmentTexts: attachmentContent.texts,
    sessionIndex,
    skips,
    warnings,
  }
}

const readAttachmentsEntries = (
  entries: readonly ZipEntry[],
  limits: LegacyBackupLimits,
): {
  readonly rows: readonly LegacyRow[]
  readonly texts: readonly LegacyRow[]
  readonly blobs: ReadonlyMap<string, Uint8Array>
} => {
  let rows: readonly LegacyRow[] = []
  let texts: readonly LegacyRow[] = []
  const blobs = new Map<string, Uint8Array>()
  for (const entry of entries) {
    if (entry.path === LEGACY_BACKUP_ATTACHMENTS_META_PATH) {
      let parsed: unknown
      try {
        parsed = JSON.parse(decodeText(entry.bytes))
      } catch {
        throw new LegacyBackupArchiveError('attachments-unreadable', 'attachments.json 不是合法 JSON')
      }
      if (!Array.isArray(parsed)) {
        throw new LegacyBackupArchiveError('attachments-unreadable', 'attachments.json 不是数组')
      }
      rows = parsed.filter(isRecord).map((row, index) => {
        const id = textOf(row.id)
        const localPath = textOf(row.localPath)
        if (id === undefined || localPath === undefined || localPath.length === 0) {
          throw new LegacyBackupArchiveError(
            'attachments-unreadable',
            `attachments.json 第 ${index + 1} 行缺 id / localPath`,
          )
        }
        return row
      })
      continue
    }
    if (entry.path === LEGACY_BACKUP_ATTACHMENTS_TEXTS_PATH) {
      let parsed: unknown
      try {
        parsed = JSON.parse(decodeText(entry.bytes))
      } catch {
        throw new LegacyBackupArchiveError('attachments-unreadable', 'texts.json 不是合法 JSON')
      }
      if (!Array.isArray(parsed)) {
        throw new LegacyBackupArchiveError('attachments-unreadable', 'texts.json 不是数组')
      }
      texts = parsed.filter(isRecord)
      continue
    }
    if (entry.path.endsWith(LEGACY_BACKUP_ATTACHMENT_BLOB_SUFFIX)) {
      const key = entry.path.slice(0, -LEGACY_BACKUP_ATTACHMENT_BLOB_SUFFIX.length)
      if (key.length === 0) {
        throw new LegacyBackupArchiveError('attachments-unreadable', '附件包里有空的 .bin 条目名')
      }
      if (entry.bytes.length > limits.maxEntryBytes) {
        throw new LegacyBackupArchiveError('attachments-unreadable', `原件 ${key} 超过单条目上限`)
      }
      blobs.set(key, entry.bytes)
    }
  }
  return { rows, texts, blobs }
}

/**
 * 打开一份备份：先按 id 找清单、校验目录里字节对得上，再把归档解析成「旧库源」。
 *
 * 不传 `setId` 时取**最新一份合格备份**（按可信时间倒序）；一份合格的都没有但目录里有清单 →
 * `corrupt`；一份清单都没有 → `none`。
 */

const STREAMING_BACKUP_THRESHOLD_BYTES = 32 * 1024 * 1024
const STREAMING_BACKUP_CHUNK_BYTES = 4 * 1024 * 1024

type ZipStreamEntry = {
  readonly path: string
  readonly archiveName: string
  readonly dataStart: number
  readonly size: number
  readonly sha256?: string
}

const readRangeExact = async (
  readRange: (name: string, offset: number, length: number) => Promise<Uint8Array | undefined>,
  name: string,
  offset: number,
  length: number,
): Promise<Uint8Array> => {
  if (length === 0) return new Uint8Array(0)
  const out = new Uint8Array(length)
  let pos = 0
  while (pos < length) {
    const want = Math.min(STREAMING_BACKUP_CHUNK_BYTES, length - pos)
    const slice = await readRange(name, offset + pos, want)
    if (slice === undefined || slice.byteLength === 0 || slice.byteLength > length - pos) {
      throw new LegacyBackupArchiveError('archive-unreadable', `归档 ${name} 分片读取提前结束或越界`)
    }
    out.set(slice, pos)
    pos += slice.byteLength
  }
  return out
}

const verifyFileSha256Streaming = async (
  readRange: (name: string, offset: number, length: number) => Promise<Uint8Array | undefined>,
  name: string,
  totalBytes: number,
  expectedSha256: string | null | undefined,
  digestStream: () => { update(bytes: Uint8Array): void; digest(): string },
): Promise<void> => {
  const stream = digestStream()
  let offset = 0
  while (offset < totalBytes) {
    const want = Math.min(STREAMING_BACKUP_CHUNK_BYTES, totalBytes - offset)
    const chunk = await readRange(name, offset, want)
    if (chunk === undefined || chunk.byteLength === 0 || offset + chunk.byteLength > totalBytes) {
      throw new LegacyBackupArchiveError('archive-missing', `归档 ${name} 读不出来`)
    }
    stream.update(chunk)
    offset += chunk.byteLength
  }
  if (stream.digest() !== expectedSha256) {
    throw new LegacyBackupArchiveError('archive-mismatch', '归档字节的 SHA-256 与清单不一致')
  }
}

const scanStoreZipByRange = async (
  readRange: (name: string, offset: number, length: number) => Promise<Uint8Array | undefined>,
  archiveName: string,
  fileSize: number,
  limits: LegacyBackupLimits,
  isBinaryEntry: (path: string) => boolean,
  digestStream?: () => { update(bytes: Uint8Array): void; digest(): string },
): Promise<readonly (ZipEntry | ZipStreamEntry)[]> => {
  if (fileSize < 22) {
    throw new LegacyBackupArchiveError('archive-unreadable', `ZIP 太短（${fileSize} 字节），必然被截断`)
  }
  const tailLen = Math.min(fileSize, 22 + ZIP64_U16)
  const tailStart = fileSize - tailLen
  const tail = await readRangeExact(readRange, archiveName, tailStart, tailLen)
  const tailView = new DataView(tail.buffer, tail.byteOffset, tail.byteLength)
  let eocdInTail = -1
  for (let at = tail.length - 22; at >= 0; at -= 1) {
    if (tailView.getUint32(at, true) === ZIP_EOCD_SIGNATURE && at + 22 + tailView.getUint16(at + 20, true) === tail.length) {
      eocdInTail = at
      break
    }
  }
  if (eocdInTail < 0) {
    throw new LegacyBackupArchiveError('archive-unreadable', '找不到 ZIP 中央目录结尾（EOCD）：文件被截断或不是 ZIP')
  }
  const eocd = tailStart + eocdInTail
  const diskEntries = tailView.getUint16(eocdInTail + 8, true)
  const count = tailView.getUint16(eocdInTail + 10, true)
  const directoryBytes = tailView.getUint32(eocdInTail + 12, true)
  const directoryOffset = tailView.getUint32(eocdInTail + 16, true)
  if (tailView.getUint16(eocdInTail + 4, true) !== 0 || tailView.getUint16(eocdInTail + 6, true) !== 0 || diskEntries !== count) {
    throw new LegacyBackupArchiveError('archive-unreadable', 'ZIP 分卷 / 条目数自相矛盾')
  }
  if (count === ZIP64_U16 || directoryBytes === ZIP64_U32 || directoryOffset === ZIP64_U32) {
    throw new LegacyBackupArchiveError('archive-unreadable', 'ZIP64 字段不在本格式支持范围（导出器也不产出）')
  }
  if (directoryOffset + directoryBytes !== eocd) {
    throw new LegacyBackupArchiveError('archive-unreadable', '中央目录与 EOCD 位置对不上：文件被改写或截断')
  }
  if (count > limits.maxEntries) {
    throw new LegacyBackupArchiveError('archive-unreadable', `条目数 ${count} 超过上限 ${limits.maxEntries}`)
  }

  const cdBytes = await readRangeExact(readRange, archiveName, directoryOffset, directoryBytes)
  const cdView = new DataView(cdBytes.buffer, cdBytes.byteOffset, cdBytes.byteLength)
  const entries: (ZipEntry | ZipStreamEntry)[] = []
  const seen = new Set<string>()
  let total = 0
  let cursor = 0

  for (let index = 0; index < count; index += 1) {
    const at = cursor
    if (at + 46 > directoryBytes) {
      throw new LegacyBackupArchiveError('archive-unreadable', '中央目录条目越界')
    }
    if (cdView.getUint32(at, true) !== ZIP_CENTRAL_SIGNATURE) {
      throw new LegacyBackupArchiveError('archive-unreadable', `第 ${index + 1} 个中央目录条目签名错误`)
    }
    const flags = cdView.getUint16(at + 8, true)
    const method = cdView.getUint16(at + 10, true)
    const expectedCrc = cdView.getUint32(at + 16, true)
    const compressedSize = cdView.getUint32(at + 20, true)
    const size = cdView.getUint32(at + 24, true)
    const nameLength = cdView.getUint16(at + 28, true)
    const extraLength = cdView.getUint16(at + 30, true)
    const commentLength = cdView.getUint16(at + 32, true)
    const localOffset = cdView.getUint32(at + 42, true)
    const next = cursor + 46 + nameLength + extraLength + commentLength
    if (next > directoryBytes) {
      throw new LegacyBackupArchiveError('archive-unreadable', '中央目录条目长度越界')
    }
    if ((flags & 0x1) !== 0) {
      throw new LegacyBackupArchiveError('archive-unreadable', 'ZIP 条目被加密：旧壳从不加密备份')
    }
    if (method !== 0) {
      throw new LegacyBackupArchiveError('archive-unsupported-compression', `条目使用压缩方式 ${method}：旧壳导出器只写 STORE(0)`)
    }
    if (compressedSize !== size) {
      throw new LegacyBackupArchiveError('archive-unreadable', 'STORE 条目的压缩前 / 后长度不一致')
    }
    if (size > limits.maxEntryBytes) {
      throw new LegacyBackupArchiveError('archive-unreadable', `单条目 ${size} 字节超过上限 ${limits.maxEntryBytes}`)
    }
    total += size
    if (total > limits.maxTotalBytes) {
      throw new LegacyBackupArchiveError('archive-unreadable', `累计解出 ${total} 字节超过上限 ${limits.maxTotalBytes}`)
    }
    let path = ''
    try {
      path = safeEntryPath(decodeText(cdBytes.subarray(at + 46, at + 46 + nameLength)))
    } catch {
      throw new LegacyBackupArchiveError('archive-unreadable', '条目名不是合法 UTF-8 或路径越界')
    }
    if (seen.has(path)) {
      throw new LegacyBackupArchiveError('archive-unreadable', `归档里出现同名条目：${path}`)
    }
    seen.add(path)
    cursor = next
    if (path.endsWith('/')) continue
    if (localOffset + 30 > directoryOffset) {
      throw new LegacyBackupArchiveError('archive-unreadable', `条目 ${path} 的本地头越界`)
    }
    const localHead = await readRangeExact(readRange, archiveName, localOffset, 30)
    const lhView = new DataView(localHead.buffer, localHead.byteOffset, localHead.byteLength)
    if (lhView.getUint32(0, true) !== ZIP_LOCAL_SIGNATURE) {
      throw new LegacyBackupArchiveError('archive-unreadable', `条目 ${path} 的本地头签名错误`)
    }
    const localNameLength = lhView.getUint16(26, true)
    const localExtraLength = lhView.getUint16(28, true)
    const dataStart = localOffset + 30 + localNameLength + localExtraLength
    const dataEnd = dataStart + compressedSize
    if (dataEnd > directoryOffset) {
      throw new LegacyBackupArchiveError('archive-unreadable', `条目 ${path} 的数据区越界（截断）`)
    }
    const localNameBytes = await readRangeExact(readRange, archiveName, localOffset + 30, localNameLength)
    let localName = ''
    try {
      localName = safeEntryPath(decodeText(localNameBytes))
    } catch {
      throw new LegacyBackupArchiveError('archive-unreadable', `条目 ${path} 的本地头名字不合法`)
    }
    if (localName !== path) {
      throw new LegacyBackupArchiveError('archive-unreadable', `条目 ${path} 与本地头名字 ${localName} 不一致`)
    }

    if (!isBinaryEntry(path)) {
      const data = await readRangeExact(readRange, archiveName, dataStart, size)
      if (crc32(data) !== expectedCrc) {
        throw new LegacyBackupArchiveError('archive-unreadable', `条目 ${path} 的 CRC 校验不通过（内容损坏）`)
      }
      entries.push({ path, bytes: data })
    } else {
      let crcState = 0xffffffff
      const entrySha = digestStream ? digestStream() : undefined
      let pos = 0
      while (pos < size) {
        const want = Math.min(STREAMING_BACKUP_CHUNK_BYTES, size - pos)
        const slice = await readRangeExact(readRange, archiveName, dataStart + pos, want)
        crcState = crc32Update(crcState, slice)
        entrySha?.update(slice)
        pos += slice.byteLength
      }
      const finalCrc = size === 0 ? 0 : ((crcState ^ 0xffffffff) >>> 0)
      if (finalCrc !== expectedCrc) {
        throw new LegacyBackupArchiveError('archive-unreadable', `条目 ${path} 的 CRC 校验不通过（内容损坏）`)
      }
      entries.push({
        path,
        archiveName,
        dataStart,
        size,
        ...(entrySha === undefined ? {} : { sha256: entrySha.digest() }),
      })
    }
  }
  if (cursor !== directoryBytes) {
    throw new LegacyBackupArchiveError('archive-unreadable', '中央目录声明长度与实际读完的长度不一致')
  }
  return entries
}

const readArchiveContentFromStreamed = (
  readRange: (name: string, offset: number, length: number) => Promise<Uint8Array | undefined>,
  closeDir: (() => Promise<void>) | undefined,
  archiveEntries: readonly (ZipEntry | ZipStreamEntry)[],
  attachmentsEntries: readonly (ZipEntry | ZipStreamEntry)[],
  limits: LegacyBackupLimits,
  declared: { readonly sessions: number | null },
): ArchiveContent => {
  const isEager = (e: ZipEntry | ZipStreamEntry): e is ZipEntry => 'bytes' in e
  const first = archiveEntries[0]
  if (first === undefined || first.path !== LEGACY_BACKUP_ARCHIVE_MANIFEST_PATH || !isEager(first)) {
    throw new LegacyBackupArchiveError(
      'archive-manifest-invalid',
      `主归档第一个条目必须是 ${LEGACY_BACKUP_ARCHIVE_MANIFEST_PATH}，实际是 ${first?.path ?? '（空归档）'}`,
    )
  }
  let archiveManifest: unknown
  try {
    archiveManifest = JSON.parse(decodeText(first.bytes))
  } catch {
    throw new LegacyBackupArchiveError('archive-manifest-invalid', '归档清单不是合法 JSON')
  }
  if (!isRecord(archiveManifest)) {
    throw new LegacyBackupArchiveError('archive-manifest-invalid', '归档清单不是对象')
  }
  const exportFormatVersion = archiveManifest.export_format_version
  if (typeof exportFormatVersion !== 'number' || !Number.isInteger(exportFormatVersion) || exportFormatVersion <= 0) {
    throw new LegacyBackupArchiveError('archive-manifest-invalid', 'export_format_version 不是正整数')
  }
  const warnings: string[] = []
  if (exportFormatVersion !== LEGACY_BACKUP_CURRENT_EXPORT_FORMAT_VERSION) {
    warnings.push(`export-format-version:${exportFormatVersion}`)
  }

  const byPath = new Map(archiveEntries.map((entry) => [entry.path, entry]))
  const sessions: LegacyRow[] = []
  const summaries: LegacyRow[] = []
  const skips: LegacyBackupSkip[] = []
  const wantedImages = new Map<string, string>()
  let messageCount = 0

  for (const entry of archiveEntries) {
    if (!isSessionPath(entry.path) || !isEager(entry)) continue
    const sessionId = entry.path.slice(LEGACY_BACKUP_ARCHIVE_SESSION_DIR.length, -'.json'.length)
    let parsed: unknown
    try {
      parsed = JSON.parse(decodeText(entry.bytes))
    } catch {
      throw new LegacyBackupArchiveError('session-unreadable', `${sessionId}: 会话 JSON 不是合法 JSON`)
    }
    const session = parseArchiveSession(sessionId, parsed)
    const converted = toLocalSession(session)
    skips.push(...converted.skips)
    if (!converted.ok) {
      throw new LegacyBackupArchiveError('session-unreadable', `${sessionId}: ${converted.detail}`)
    }
    sessions.push(converted.session)
    summaries.push(summaryRowOf(session, converted.session))
    const built = converted.session.messages
    messageCount += Array.isArray(built) ? built.length : 0
    for (const [path, fileId] of converted.images) {
      wantedImages.set(path, fileId)
    }
  }

  const lazyFiles = new Map<string, LazyBinaryDescriptor>()
  const makeDescriptor = (entry: ZipEntry | ZipStreamEntry): LazyBinaryDescriptor => {
    if (isEager(entry)) {
      const buf = entry.bytes
      return {
        archiveName: '',
        dataStart: 0,
        byteLength: buf.byteLength,
        readBytes: async () => buf,
      }
    }
    return {
      archiveName: entry.archiveName,
      dataStart: entry.dataStart,
      byteLength: entry.size,
      ...(entry.sha256 === undefined ? {} : { sha256: entry.sha256 }),
      readBytes: () => readRangeExact(readRange, entry.archiveName, entry.dataStart, entry.size),
    }
  }

  for (const [path, fileId] of wantedImages) {
    const entry = byPath.get(path)
    if (entry === undefined) {
      throw new LegacyBackupArchiveError('session-unreadable', `会话引用的图片条目 ${path} 不在归档里`)
    }
    const len = isEager(entry) ? entry.bytes.length : entry.size
    if (len > limits.maxEntryBytes) {
      throw new LegacyBackupArchiveError('session-unreadable', `图片条目 ${path} 超过单条目上限`)
    }
    lazyFiles.set(fileId, makeDescriptor(entry))
  }

  let sessionIndex: LegacyRow[] = []
  const indexEntry = byPath.get(LEGACY_BACKUP_ARCHIVE_INDEX_PATH)
  if (indexEntry !== undefined && isEager(indexEntry)) {
    try {
      const parsed: unknown = JSON.parse(decodeText(indexEntry.bytes))
      sessionIndex = Array.isArray(parsed) ? parsed.filter(isRecord) : []
    } catch {
      warnings.push('session-index-unreadable')
    }
  } else {
    warnings.push('session-index-missing')
  }
  if (declared.sessions !== null && declared.sessions !== sessions.length) {
    warnings.push(`session-count-mismatch:declared=${declared.sessions}:found=${sessions.length}`)
  }

  let attRows: readonly LegacyRow[] = []
  let attTexts: readonly LegacyRow[] = []
  for (const entry of attachmentsEntries) {
    if (entry.path === LEGACY_BACKUP_ATTACHMENTS_META_PATH && isEager(entry)) {
      let parsed: unknown
      try { parsed = JSON.parse(decodeText(entry.bytes)) } catch {
        throw new LegacyBackupArchiveError('attachments-unreadable', 'attachments.json 不是合法 JSON')
      }
      if (!Array.isArray(parsed)) throw new LegacyBackupArchiveError('attachments-unreadable', 'attachments.json 不是数组')
      attRows = parsed.filter(isRecord).map((row, index) => {
        const id = textOf(row.id)
        const localPath = textOf(row.localPath)
        if (id === undefined || localPath === undefined || localPath.length === 0) {
          throw new LegacyBackupArchiveError('attachments-unreadable', `attachments.json 第 ${index + 1} 行缺 id / localPath`)
        }
        return row
      })
      continue
    }
    if (entry.path === LEGACY_BACKUP_ATTACHMENTS_TEXTS_PATH && isEager(entry)) {
      let parsed: unknown
      try { parsed = JSON.parse(decodeText(entry.bytes)) } catch {
        throw new LegacyBackupArchiveError('attachments-unreadable', 'texts.json 不是合法 JSON')
      }
      if (!Array.isArray(parsed)) throw new LegacyBackupArchiveError('attachments-unreadable', 'texts.json 不是数组')
      attTexts = parsed.filter(isRecord)
      continue
    }
    if (entry.path.endsWith(LEGACY_BACKUP_ATTACHMENT_BLOB_SUFFIX)) {
      const key = entry.path.slice(0, -LEGACY_BACKUP_ATTACHMENT_BLOB_SUFFIX.length)
      if (key.length === 0) throw new LegacyBackupArchiveError('attachments-unreadable', '附件包里有空的 .bin 条目名')
      const len = isEager(entry) ? entry.bytes.length : entry.size
      if (len > limits.maxEntryBytes) throw new LegacyBackupArchiveError('attachments-unreadable', `原件 ${key} 超过单条目上限`)
      const prev = lazyFiles.get(key)
      if (prev !== undefined && prev.byteLength !== len) {
        throw new LegacyBackupArchiveError('attachments-unreadable', `原件 ${key} 在两处出现且字节数不同`)
      }
      lazyFiles.set(key, makeDescriptor(entry))
    }
  }

  return {
    sessions,
    summaries,
    messages: messageCount,
    files: new Map(),
    lazyFiles,
    ...(closeDir === undefined ? {} : { closeDir }),
    attachments: attRows,
    attachmentTexts: attTexts,
    sessionIndex,
    skips,
    warnings,
  }
}

export const readLegacyBackupSet = async (input: {
  readonly dir: LegacyBackupDirPort
  readonly setId?: string
  readonly limits?: Partial<LegacyBackupLimits>
  /** When provided, verify the exact byte buffers being parsed, not a second read of the files. */
  readonly digest?: (bytes: Uint8Array) => string
  /** 流式 SHA-256 构造器（处理 >32MiB 超大备份包时按 4MiB 切片流式校验，零百兆连续内存占用）。 */
  readonly digestStream?: () => { update(bytes: Uint8Array): void; digest(): string }
  readonly preferStreamingRangeRead?: boolean
}): Promise<LegacyBackupReadOutcome> => {
  const limits: LegacyBackupLimits = { ...LEGACY_BACKUP_DEFAULT_LIMITS, ...input.limits }
  const candidates = await listLegacyBackupSets(input.dir, limits)
  if (candidates.length === 0) {
    return { state: 'none' }
  }
  const target =
    input.setId === undefined
      ? (candidates.find((candidate) => candidate.state === 'valid') ?? candidates[0])
      : candidates.find((candidate) => candidate.setId === input.setId)
  if (target === undefined) {
    return {
      state: 'corrupt',
      setId: input.setId ?? null,
      reason: 'manifest-unreadable',
      detail: `目录里没有 id 为 ${String(input.setId)} 的备份清单`,
      backupTime: null,
      candidates,
    }
  }
  if (target.state === 'corrupt' || target.backupTime === null) {
    return {
      state: 'corrupt',
      setId: target.setId,
      reason: target.reason ?? 'manifest-unreadable',
      detail: target.detail ?? '备份不合格',
      backupTime: target.backupTime,
      candidates,
    }
  }

  const archiveName = target.archiveName
  if (archiveName === null) {
    return {
      state: 'corrupt',
      setId: target.setId,
      reason: 'manifest-unreadable',
      detail: '清单没有声明主归档',
      backupTime: target.backupTime,
      candidates,
    }
  }
  const dirEntries = await input.dir.list()
  const archiveSizeOnDisk = dirEntries.find((e) => e.name === archiveName)?.sizeBytes ?? target.archiveBytes ?? 0
  const attachmentsSizeOnDisk =
    target.attachmentsName === null
      ? 0
      : (dirEntries.find((e) => e.name === target.attachmentsName)?.sizeBytes ?? 0)
  const useStreamingRange =
    typeof input.dir.readRange === 'function' &&
    (input.preferStreamingRangeRead === true ||
      archiveSizeOnDisk > STREAMING_BACKUP_THRESHOLD_BYTES ||
      attachmentsSizeOnDisk > STREAMING_BACKUP_THRESHOLD_BYTES) &&
    (input.digest === undefined || typeof input.digestStream === 'function')

  let content: ArchiveContent
  if (useStreamingRange) {
    const readRange = input.dir.readRange!.bind(input.dir)
    const closeDir = input.dir.close?.bind(input.dir)
    try {
      if (input.digest !== undefined && input.digestStream !== undefined) {
        await verifyFileSha256Streaming(readRange, archiveName, archiveSizeOnDisk, target.archiveSha256, input.digestStream)
        if (target.attachmentsName !== null) {
          await verifyFileSha256Streaming(readRange, target.attachmentsName, attachmentsSizeOnDisk, target.attachmentsSha256, input.digestStream)
        }
      }
      const isMainBinary = (p: string) =>
        p !== LEGACY_BACKUP_ARCHIVE_MANIFEST_PATH &&
        p !== LEGACY_BACKUP_ARCHIVE_INDEX_PATH &&
        !isSessionPath(p)
      const isAttBinary = (p: string) =>
        p !== LEGACY_BACKUP_ATTACHMENTS_META_PATH &&
        p !== LEGACY_BACKUP_ATTACHMENTS_TEXTS_PATH
      const archiveEntries = await scanStoreZipByRange(
        readRange,
        archiveName,
        archiveSizeOnDisk,
        limits,
        isMainBinary,
        input.digestStream,
      )
      const attachmentsEntries =
        target.attachmentsName === null
          ? []
          : await scanStoreZipByRange(
              readRange,
              target.attachmentsName,
              attachmentsSizeOnDisk,
              limits,
              isAttBinary,
              input.digestStream,
            )
      content = readArchiveContentFromStreamed(readRange, closeDir, archiveEntries, attachmentsEntries, limits, {
        sessions: target.declaredSessions,
      })
    } catch (error) {
      await closeDir?.().catch(() => undefined)
      const failure =
        error instanceof LegacyBackupArchiveError
          ? error
          : new LegacyBackupArchiveError('archive-unreadable', error instanceof Error ? error.message : String(error))
      return {
        state: 'corrupt',
        setId: target.setId,
        reason: failure.reason,
        detail: failure.detail,
        backupTime: target.backupTime,
        candidates,
      }
    }
  } else {
    const archiveBytes = await input.dir.read(archiveName)
    if (archiveBytes === undefined) {
      return {
        state: 'corrupt',
        setId: target.setId,
        reason: 'archive-missing',
        detail: `主归档 ${archiveName} 读不出来`,
        backupTime: target.backupTime,
        candidates,
      }
    }
    const attachmentsBytes =
      target.attachmentsName === null ? undefined : await input.dir.read(target.attachmentsName)
    if (target.attachmentsName !== null && attachmentsBytes === undefined) {
      return {
        state: 'corrupt',
        setId: target.setId,
        reason: 'archive-missing',
        detail: `附件包 ${target.attachmentsName} 读不出来`,
        backupTime: target.backupTime,
        candidates,
      }
    }
    try {
      if (input.digest !== undefined && (
        input.digest(archiveBytes) !== target.archiveSha256 ||
        (attachmentsBytes !== undefined && input.digest(attachmentsBytes) !== target.attachmentsSha256)
      )) {
        throw new LegacyBackupArchiveError('archive-mismatch', '归档字节的 SHA-256 与清单不一致')
      }
      const archiveEntries = readStoreZip(archiveBytes, limits)
      const attachmentsEntries = attachmentsBytes === undefined ? [] : readStoreZip(attachmentsBytes, limits)
      content = readArchiveContent(archiveEntries, attachmentsEntries, limits, {
        sessions: target.declaredSessions,
      })
    } catch (error) {
      const failure =
        error instanceof LegacyBackupArchiveError
          ? error
          : new LegacyBackupArchiveError('archive-unreadable', error instanceof Error ? error.message : String(error))
      return {
        state: 'corrupt',
        setId: target.setId,
        reason: failure.reason,
        detail: failure.detail,
        backupTime: target.backupTime,
        candidates,
      }
    }
  }

  return {
    state: 'valid',
    setId: target.setId,
    backupTime: target.backupTime,
    summary: target,
    source: createLegacyBackupSource({ setId: target.setId, backupTime: target.backupTime, content }),
    scope: describeBackupRecoveryScope({ backupTime: target.backupTime, origin: target.origin }),
    counts: {
      sessions: content.sessions.length,
      messages: content.messages,
      files: content.lazyFiles !== undefined ? content.lazyFiles.size : content.files.size,
      attachments: content.attachments.length,
      attachmentTexts: content.attachmentTexts.length,
    },
    skips: content.skips,
    warnings: content.warnings,
  }
}

/**
 * 语义边界（给 E 线的界面文案用）。
 *
 * 一句话：**这是「回到最后一次备份那一刻」，不是「旧聊天全部迁完」**。
 */
export const describeBackupRecoveryScope = (input: {
  readonly backupTime: LegacyBackupTime
  readonly origin: 'auto' | 'manual' | 'safety' | null
}): BackupRecoveryScope => ({
  kind: 'legacy-backup-archive',
  coversThrough: input.backupTime,
  mayMissChatsAfter: true,
  completeMigrationRecorded: false,
  legacySourceStillReadable: true,
  origin: input.origin,
})

/**
 * 把归档内容折成旧库源（**只读**）。
 *
 * 与 `bridge/ports.ts:44-50` 的 `LegacySourcePort` 逐字同构；`storeNames()` 只报**本归档真的带**的表：
 *   · 必有：`sessions` / `sessionSummaries` / `files`；
 *   · 有才报：`attachments` / `attachmentTexts`；
 *   · **不报** `appAssets`（归档不带背景图素材）与 `sessionMemory`（归档不带窗口记忆）——
 *     报一个空表等于对桥说「这些表是 0 条」，而事实是「归档里没有这张表」，
 *     桥对两者的处理不同（`exporter.ts:255-283`）。
 */
export const createLegacyBackupSource = (input: {
  readonly setId: string
  readonly backupTime: LegacyBackupTime
  readonly content: ArchiveContent
}): LegacyBackupSource => {
  const { content } = input
  const lazyFiles = content.lazyFiles
  const filesRows: readonly LegacyRow[] =
    lazyFiles !== undefined
      ? [...lazyFiles.keys()].map((id) => ({ id }))
      : [...content.files].map(([id, bytes]) => ({
          id,
          blob: bytes,
        }))
  const tables = new Map<string, readonly LegacyRow[]>([
    ['sessions', content.sessions],
    ['sessionSummaries', content.summaries],
    ['files', filesRows],
  ])
  if (content.attachments.length > 0) {
    tables.set('attachments', content.attachments)
  }
  if (content.attachmentTexts.length > 0) {
    tables.set('attachmentTexts', content.attachmentTexts)
  }
  const storeNames = [...tables.keys()]
  const source: LegacyBackupSource = {
    setId: input.setId,
    backupTime: input.backupTime,
    sessionIndex: content.sessionIndex,
    version: async () => LEGACY_BACKUP_SOURCE_VERSION_LABEL,
    storeNames: async () => storeNames,
    readAll: async (store) => {
      const rows = tables.get(store)
      if (rows === undefined) {
        throw new LegacyBackupArchiveError('archive-unreadable', `备份归档没有这张表：${store}（不按 0 条处理）`)
      }
      return rows
    },
    readOriginal: async (fileId) => {
      if (lazyFiles !== undefined) {
        const desc = lazyFiles.get(fileId)
        return desc === undefined ? undefined : desc.readBytes()
      }
      return content.files.get(fileId)
    },
    close: async () => {
      await content.closeDir?.()
    },
  }
  if (lazyFiles !== undefined) {
    Object.defineProperty(source, 'hashOriginal', {
      enumerable: false,
      value: async (fileId: string): Promise<{ sha256: string; byteLength: number } | undefined> => {
        const desc = lazyFiles.get(fileId)
        if (desc === undefined || desc.sha256 === undefined) return undefined
        return { sha256: desc.sha256, byteLength: desc.byteLength }
      },
    })
  }
  return source
}
