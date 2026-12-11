/**
 * F08 attachments：附件元数据、原件引用、解析结果、上传状态（端口与 DTO）。
 *
 * 为什么这一层只谈端口：原件在浏览器里是 IndexedDB、在将来的 SQLite 仓库里是另一套事务、
 * 在测试里是内存 Map。把 IO 全部收进 `AttachmentPorts` 之后，引用计数、解析分批、缺原件降级
 * 这些**会出错的地方**才有无需浏览器的确定行为。
 *
 * 关键不变量（后面每个模块都依赖它）：
 *   1. 附件 id 由**原件内容摘要**决定（`att:<sha256>`），因此「同一份原件」全库只有一份；
 *   2. 引用单位是 (会话 id, 消息 id)，**不是分支路径** —— 一条消息可能同时属于多个分支
 *      （同父的兄弟子树共享祖先），按分支路径计数会在切换分支时把原件删掉（跨分支不安全）；
 *   3. 缺原件是合法状态，但必须**可见**：解析返回 `missing-original`，解析结果不产出空文本。
 */

import type { HashFn } from '@jingluo/contracts/attachments'
import { ATTACHMENT_LIMITS } from '@jingluo/contracts/limits'

/** 附件元数据；`id` 与 `sha256` 一一对应。 */
export type AttachmentMeta = {
  /** `att:<sha256>`；同一份原件只存一次 */
  id: string
  /** 原始文件名（缺原件时界面靠它降级展示，不得为空） */
  name: string
  mimeType: string
  /** 原文字节数 */
  size: number
  /** 小写十六进制 SHA-256（64 位） */
  sha256: string
}

/** 解析进度：`cursor` 是已消费的字节数，`done` 为真才代表文本完整。 */
export type ParseProgress = {
  attachmentId: string
  cursor: number
  text: string
  /**
   * 上一批末尾不完整的 UTF-8 字节（十六进制）。
   * 为什么必须存它：批次按字节切，多字节字符会被切开；不带尾巴续解析会得到 U+FFFD，
   * 使「取消后恢复」的结果与一次跑完不一致 —— 那等于恢复是假的。
   */
  carryHex: string
  done: boolean
  /**
   * 这一行**属于哪个解析器版本**。只在「显式认领历史槽」时出现：请求的是 v2，读到的却是
   * 拆分前的 `parse-progress@1` 行 —— 字段让调用方看得见来源，不会把旧正文当成新版本的结果。
   * 精确命中当前版本时不带这个字段（那一行显然就是当前版本的）。
   */
  parserVersion?: string
}

/**
 * 读进度的选项。
 *
 * `claimLegacySlot`：显式认领历史槽 `parse-progress@1`（版本拆分前所有进度都写在那里）。
 * 默认 **false** —— 缺精确版本就是缺，不许回落。因为两版解码算法不同，正文与游标不能互换：
 * 把 v1 的正文当成 v2 的缓存命中，界面上像是「解析成功」，内容却是别的算法产出的。
 */
export type ParseProgressReadOptions = {
  /** true = 精确槽缺失时，允许额外读一次历史槽 `parse-progress@1`（返回值带 `parserVersion`） */
  claimLegacySlot?: boolean
}

/**
 * 默认解析器版本（`parse-progress@<版本>` 里的 `<版本>`）。
 *
 * 与 `src/infrastructure/attachments/attachmentRepository.ts` 的 `DEFAULT_PARSE_PROGRESS_VERSION`
 * 必须是同一个值：那里是实现层的兜底默认，这里是端口契约的默认。
 * 取值 `'1'` 是历史键 `parse-progress@1`，所以默认路径与拆分前落在同一行上，不需要迁移数据。
 *
 * **解码/抽取算法一变就把它（或调用方传的版本）加一**：版本进主键，新旧各自一行，
 * 切回旧实现才有旧正文可读（这就是回滚的前置条件）。
 */
export const DEFAULT_PARSE_PROGRESS_VERSION = '1'

/** 附件引用：一条消息引用一份原件。 */
export type AttachmentRef = {
  attachmentId: string
  sessionId: string
  messageId: string
}

export type MissingOriginalReason = 'original-missing' | 'hash-mismatch'

/**
 * 解析/展示侧的附件状态。`missing` 分支没有 `bytes` 字段 —— 类型上就拿不到「空字节」，
 * 调用方无法把缺原件当成空文件用（E10）。
 */
export type ResolvedAttachment =
  | { state: 'present'; meta: AttachmentMeta; bytes: Uint8Array }
  | { state: 'missing'; meta: AttachmentMeta; reason: MissingOriginalReason; label: string }

export type AttachmentLimits = {
  /** 单份原件上限（字节）；超限整份拒绝 */
  maxOriginalBytes: number
  /** 解析批次大小（字节）：分批是为了可取消 / 可恢复，不是为了省内存 */
  parseBatchBytes: number
  /** 解析文本上限（字符）；超限拒绝而不是静默截断 */
  maxParsedChars: number
}

/** 默认值与生产口径一致（上传上限沿用 `ATTACHMENT_LIMITS.maxSizeMb`，真源见 `@jingluo/contracts/limits`）。 */
export const DEFAULT_ATTACHMENT_LIMITS: AttachmentLimits = {
  maxOriginalBytes: ATTACHMENT_LIMITS.maxSizeMb * 1024 * 1024,
  parseBatchBytes: 64 * 1024,
  /** 约 400 万字符：远超一份可读文档的正文，只拦「把二进制当文本」这类误用 */
  maxParsedChars: 4_000_000,
}

/**
 * 存储端口（元数据 / 原件 / 解析进度 / 服务端 file_id）。
 * 所有写操作必须**幂等**：同一 id 重复写视作覆盖同一份内容（id 由摘要决定）。
 */
export type AttachmentPorts = {
  readMeta: (attachmentId: string) => Promise<AttachmentMeta | undefined>
  writeMeta: (meta: AttachmentMeta) => Promise<void>
  /** 读原件字节；被释放 / 从未写入时返回 undefined */
  readOriginal: (attachmentId: string) => Promise<Uint8Array | undefined>
  writeOriginal: (attachmentId: string, bytes: Uint8Array) => Promise<void>
  /** 只在引用计数归零且没有进行中的解析时调用 */
  deleteOriginal: (attachmentId: string) => Promise<void>
  /**
   * 删除**本次事务新建的**附件元数据行（撤销用：导入 / 恢复失败时要能把它撤干净）。
   *
   * 为什么必须是一个独立端口，而不是「用 `writeMeta` 写个空壳」：
   *   · 撤销记录里 `existed:false` 的那一条，正确语义是**这一行本来就不该存在**；
   *     写回一个空元数据只留下一条读不出原件的坏行 —— journal 永远停在 `applying`；
   *   · 少了它，导入/恢复的回滚必然残留，下次启动的闸门读到 `applying` 就锁死
   *     （宁可崩，也不在半截数据上继续写）。
   *
   * 实现的三条硬约束（缺一条就是用户数据丢失）：
   *   1. **先看引用**：`message_attachments` 里还有引用（引用计数 > 0）时**拒绝**删除 ——
   *      一条消息还在用这份原件，删元数据等于让消息里的附件凭空消失；
   *   2. **删彻底**：元数据行 + 原件登记行（`file_objects`）+ 解析行（`attachment_texts`）
   *      一起消失，不留指向不存在元数据的孤儿行（不依赖外键级联：内存驱动不执行级联）；
   *   3. **仓里的原件字节不在这里删**：同一 sha256 可能还被别的行登记，也可能落在保护窗口内；
   *      只由 GC（引用计数归零后统一扫）回收。单个删除路径自己删对象 = 原件丢失。
   */
  deleteMeta: (attachmentId: string) => Promise<void>
  /**
   * 读解析进度。`parserVersion` 决定读**哪一行**：`attachment_texts` 的主键是
   * `(attachment_id, parser_version)`，同一个附件可以有多个解析器版本各写一行。
   * 实现必须先按精确版本查，查不到再回落到任意 `parse-progress@%` 的 done 行（兼容历史数据）。
   */
  readParseProgress: (
    attachmentId: string,
    parserVersion: string,
    options?: ParseProgressReadOptions
  ) => Promise<ParseProgress | undefined>
  /**
   * 写解析进度。`parserVersion` **必须**传：它进主键，决定这次写的是哪一行。
   * 传一个全局常量（拆分前的写法）会让新解析器原地覆盖旧正文 —— 切回旧实现就没有旧产物可读。
   */
  saveParseProgress: (progress: ParseProgress, parserVersion: string) => Promise<void>
  readServerId: (attachmentId: string) => Promise<string | undefined>
  saveServerId: (attachmentId: string, serverId: string) => Promise<void>
}

/** 引用表端口：计数状态由 `refCounts.ts` 的纯函数计算，这里只负责持久化。 */
export type AttachmentRefPort = {
  readAll: () => Promise<readonly AttachmentRef[]>
  add: (ref: AttachmentRef) => Promise<void>
  /** 逐条删除；不存在的引用视为已删除（幂等） */
  remove: (refs: readonly AttachmentRef[]) => Promise<void>
}

/** 收录原件的入参：引用坐标与原件内容一起给，避免「先收原件再想起来是谁在用」。 */
export type AddAttachmentInput = {
  sessionId: string
  messageId: string
  name: string
  mimeType: string
  bytes: Uint8Array
}

export type AddAttachmentResult = {
  meta: AttachmentMeta
  reference: AttachmentRef
  /** added = 首次落盘；deduplicated = 同一份原件已存在，本次只补登引用 */
  status: 'added' | 'deduplicated'
}

export type AttachmentDeps = {
  port: AttachmentPorts
  refs: AttachmentRefPort
  /** 摘要函数必须由调用方注入：本层不直接摸 WebCrypto / node:crypto */
  hash: HashFn
  limits?: AttachmentLimits
  /** 批次之间让出宏任务（生产默认 setTimeout 0）；测试注入空实现以保持确定性 */
  yieldTo?: () => Promise<void>
}
