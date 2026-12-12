// 归档切片（Phase 4）：真源已并入 `packages/core/src/history`；`AttachmentMeta` 取 core/assets 的公开出口
// （包内走相对路径，跨包才用 `@jingluo/*` 裸包名）。
/**
 * F09 history：归档格式、导入计划、原子提交与导出（DTO + 端口）。
 *
 * 这一层的边界（09-backup-design / C05 / C06 / E10）：
 *   - **归档文档**是本层自己的往返单位：会话树（`parentId` 表达分支）、附件元数据、原件条目；
 *   - 未知**关键**格式（格式版本更高 / 声明了本版不认识的能力）→ 拒绝恢复，原件一个字节不动；
 *   - 未知**非关键**字段（对象上多出来的键）→ 收进 `extras`，导出时原样写回（无损）；
 *   - 缺原件是合法状态，必须可见（`ArchiveWarning` + 导入后 `resolve` 降级），不得伪造字节。
 *
 * IO 全部走端口：会话/原件/事务由装配方提供，本层只做「决定与校验」。
 */

import type { HashFn } from '@jingluo/contracts/attachments'
import type { AttachmentMeta } from '../assets/index.js'
import type { ChatMessage, Fragment, SessionFile } from './format.js'

/** JSON 对象：未知字段的搬运容器（不含函数、不含二进制）。 */
export type JsonObject = Record<string, unknown>

/** 归档里的一条附件记录。 */
export type ArchiveAttachment = {
  /** 与原件内容摘要绑定：`att:<sha256>` */
  id: string
  name: string
  mimeType: string
  size: number
  /** 归档记录的摘要；旧归档可能没有（缺省 = 未记录，导入后按实际字节补） */
  sha256: string | null
  /** 原件条目路径；缺省 = 归档本来就没带原件（缺原件是合法状态） */
  originalPath?: string
  /** 未知非关键字段（C06）：整份搬运，导出时写回同一层级 */
  extras?: JsonObject
}

export type ArchiveMessage = {
  id: string
  role: 'user' | 'assistant'
  /** 分支靠父指针表达；null = 该会话的根 */
  parentId: string | null
  content: string
  createdAt: number
  attachments: readonly ArchiveAttachment[]
  extras?: JsonObject
}

export type ArchiveSession = {
  id: string
  title: string | null
  /** 当前停留的消息（决定哪条分支是「当前分支」） */
  rootMessageId: string | null
  createdAt: number
  updatedAt: number
  messages: readonly ArchiveMessage[]
  extras?: JsonObject
}

export type ArchiveManifest = {
  formatVersion: number
  /** 归档作者声明「不理解这些能力就不要导入」 */
  requiredFeatures: readonly string[]
}

export type ArchiveDocument = ArchiveManifest & {
  sessions: readonly ArchiveSession[]
  extras?: JsonObject
}

/** 落盘暂存的懒读取原件（大包导入时避免把上百 MB 附件同时驻留进 JS 堆）。 */
export type LazyArchiveOriginal = {
  readonly byteLength: number
  readonly sha256?: string
  readonly readBytes: () => Promise<Uint8Array>
}

/** 归档里的一个条目（路径 + 原始字节）；当 `lazy` 存在时 `bytes` 仅作占位，实际字节经 `lazy.readBytes()` 按需逐条读取。 */
export type ArchiveEntry = {
  path: string
  bytes: Uint8Array
  lazy?: LazyArchiveOriginal
}

export type ArchiveStats = {
  entryCount: number
  totalBytes: number
  sessions: number
  messages: number
  attachments: number
  originals: number
  /** 引用了原件但归档里没有条目（缺原件，合法但必须可见） */
  missingOriginals: number
}

/** 显式降级提示：界面必须能看到，不允许被折叠成「导入成功」。 */
export type ArchiveWarning =
  | { code: 'original-missing'; attachmentId: string; name: string }
  | { code: 'original-unverified'; attachmentId: string; name: string }

export type ArchiveLimits = {
  maxEntries: number
  maxEntryBytes: number
  maxTotalBytes: number
  maxSessions: number
  maxMessagesPerSession: number
  /** 条目路径字节上限：解压后要落成文件路径，过长路径在 Android/ext4 上无法落盘 */
  maxPathBytes: number
}

/** 与现有导入上限同口径（200MB 包 / 单条目更小），只防「压缩炸弹 / 异常构造」。 */
export const DEFAULT_ARCHIVE_LIMITS: ArchiveLimits = {
  maxEntries: 4096,
  maxEntryBytes: 128 * 1024 * 1024,
  maxTotalBytes: 512 * 1024 * 1024,
  maxSessions: 2000,
  maxMessagesPerSession: 20_000,
  maxPathBytes: 512,
}

/** 目标库里已有的东西（判断冲突用；只读，计划阶段不允许写）。 */
export type ExistingTarget = {
  sessionIds: readonly string[]
  attachments: readonly { id: string; sha256: string | null }[]
}

export type ImportStrategy = 'replace' | 'merge' | 'skip'

export type ImportSessionAction = 'insert' | 'replace' | 'merge' | 'skip'
export type ImportAttachmentAction = 'write' | 'keep' | 'missing'

export type ImportPlan = {
  strategy: ImportStrategy
  sessions: readonly { id: string; action: ImportSessionAction }[]
  attachments: readonly {
    id: string
    action: ImportAttachmentAction
    /** 期望写入的摘要（write 时用于提交前核对；归档未记录时为 null） */
    sha256: string | null
  }[]
  /** 计划层面的可见提示（缺原件等） */
  warnings: readonly ArchiveWarning[]
  stats: ArchiveStats
}

/**
 * 导入事务端口：**一个事务**内落会话、附件元数据与原件，失败整体回滚。
 * 为什么强制事务：半导入（会话写进去了、原件没写）比导入失败更糟 —— 用户看到的是
 * 「有会话、图片全丢」，而且没有回滚点可退。
 */
export type ImportTransaction = {
  putSession: (session: ArchiveSession, action: ImportSessionAction) => Promise<void>
  /** merge 需要先读本地那一条（只读同一事务内的一致视图） */
  readSession: (sessionId: string) => Promise<ArchiveSession | undefined>
  putAttachment: (meta: AttachmentMeta) => Promise<void>
  putOriginal: (attachmentId: string, bytes: Uint8Array) => Promise<void>
  putLazyOriginal?: (attachmentId: string, original: LazyArchiveOriginal) => Promise<void>
  commit: () => Promise<void>
  rollback: () => Promise<void>
}

export type ImportCommitPorts = {
  beginTransaction: () => Promise<ImportTransaction>
  hash: HashFn
}

export type AppendImportInput = {
  readonly document: ArchiveDocument
  readonly originals: ReadonlyMap<string, Uint8Array>
  readonly lazyOriginals?: ReadonlyMap<string, LazyArchiveOriginal>
  /** Work completed inside the transaction, not a durable commit receipt. */
  readonly onSessionProcessed?: (processed: number, total: number) => void
  /** Fine-grained work progress (sessions, messages, and attachments) inside the transaction. */
  readonly onWorkProgress?: (processed: number, total: number) => void | Promise<void>
}

/** A storage adapter commits these counts only after an atomic insert-only import. */
export type AppendImportResult = {
  readonly added: number
  readonly skipped: number
  readonly attachments: number
}

export type ImportCommitResult = {
  written: readonly string[]
  replaced: readonly string[]
  merged: readonly string[]
  skipped: readonly string[]
  writtenAttachments: readonly string[]
  missingOriginals: readonly string[]
  warnings: readonly ArchiveWarning[]
}

/**
 * 保护端口：覆盖或合并前必须取得已验证快照。跳过策略也可由隔离事务强制执行纯追加。
 * 提交端校验授权与计划，存储适配器负责在最终事务里验证目标并限制实际写入。
 */
export type ProtectionReceipt = {
  operation: 'import-overwrite' | 'import-append-only'
  /** 由快照守卫或在隔离事务中强制执行纯追加的适配器签发。 */
  verified: true
}

export type ProtectionPort = {
  run: <T>(run: (receipt: ProtectionReceipt) => Promise<T>) => Promise<T>
}

export type ExportPorts = {
  /** 读会话（含消息树与附件元数据）；不传 ids = 全量 */
  readSessions: (sessionIds?: readonly string[]) => Promise<readonly ArchiveSession[]>
  /** 可选逐条流式读会话（避免一次性驻留全部原始 Session 对象） */
  iterateSessions?: (sessionIds?: readonly string[]) => AsyncIterable<ArchiveSession>
  /** 读原件字节；缺失返回 undefined（缺原件是合法状态） */
  readOriginal: (attachmentId: string) => Promise<Uint8Array | undefined>
  /** 可选只读分块摘要核对（不把整份原件读进 JS 堆）；缺失返回 undefined */
  hashOriginal?: (attachmentId: string) => Promise<{ readonly sha256: string; readonly byteLength: number } | undefined>
  /** 可选分块流式读原件字节；缺失返回 undefined */
  streamOriginal?: (attachmentId: string) => AsyncIterable<Uint8Array> | undefined
  hash: HashFn
}

export type ExportStreamEntry = {
  readonly path: string
  readonly bytes?: Uint8Array
  readonly stream?: AsyncIterable<Uint8Array>
  readonly byteLength: number
  readonly compress: boolean
}

export type ExportStreamSink = (entry: ExportStreamEntry) => Promise<void>

export type ExportStreamResult = {
  readonly warnings: readonly ArchiveWarning[]
  readonly stats: ArchiveStats
}

export type ExportResult = {
  entries: readonly ArchiveEntry[]
  warnings: readonly ArchiveWarning[]
  stats: ArchiveStats
}


// ───────────────────────────── 归档格式扫描类型（实现细节 · 原 services/chat/history/types.ts）─────
//
// 下面这组类型是 `schema.ts` / `toArchive.ts` 的内部语言：按 `format.ts` 扫一遍归档之后，
// 已知字段结构化、未知字段进旁路槽。它们**不是** F09 的对外形状（对外是上面的 Archive*），
// 放在同一文件只是为了让两个来源合并后不再分叉；改名会打断 format 适配层的 import。


/**
 * 归档对象上当前版本不认识的键，原样搬运（06 卷 4.3.2 / E10）。
 * 与 `contracts/chat.ts` 里那些旁路槽是同一个结构（`Record<string, unknown>`），
 * 定义放在这里是为了不给 contracts 增加具名导出（导出清单被 p2 门禁逐字钉住）。
 */
export type ArchiveExtras = Record<string, unknown>

/**
 * 「按格式定义扫描一遍」之后的归档类型（W4-A）。
 *
 * `format.ts` 描述的是**当前版本认识的**归档：未知键、未知片段类型在那里没有位置。
 * 导入链路要做的不是「把它们筛掉」，而是「认识的照常结构化、不认识的整份留给下一次导出」
 * —— 所以这里在格式类型之上加了一层旁路槽：
 *
 * - `extras`：对象上除已知字段外的键，原样保存（`schema.ts` 收，`toArchive.ts` 写回）；
 * - `UnknownFragment`：整个片段类型不认识，整段原样保存，导入后成为 `OpaqueBlock` 占位；
 * - `model`：v3 之后追加的可选字段，用来把本地记录过的模型名带过往返（缺省 = 未知）。
 *
 * 这些槽位**只在真的有未知内容时出现**：干净的 v3 归档扫出来与 `format.ts` 的类型完全一致，
 * 导出字节因此不变。
 */

/** 归档里当前版本不认识的片段：`type` 用判别值 `unknown`，原始对象整份放在 `raw`。 */
export type UnknownFragment = {
  type: 'unknown'
  raw: Record<string, unknown>
}

/** 认识的片段 + 该片段对象上未被识别的键。 */
export type ScannedFragment = Fragment & { extras?: ArchiveExtras }

/** 一次扫描之后的消息片段：认识的带 `extras`，不认识的整段留着。 */
export type ArchiveFragment = ScannedFragment | UnknownFragment

export type ArchiveChatMessage = Omit<ChatMessage, 'fragments'> & {
  fragments: ArchiveFragment[]
  /** 消息对象上除已知字段外的键。 */
  extras?: ArchiveExtras
  /** 归档里记录了模型名时原样带出；缺省 = 归档没写，本地按 null 处理。 */
  model?: string
}

export type ArchiveSessionFile = Omit<SessionFile, 'messages'> & {
  messages: ArchiveChatMessage[]
  /** 会话对象上除已知字段外的键。 */
  extras?: ArchiveExtras
}
