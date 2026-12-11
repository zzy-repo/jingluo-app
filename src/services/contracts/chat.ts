import type {
  ChatModel,
  MessageUsage,
  ServerToolBlock,
  StopDetails,
  StopReason,
  TextCitation,
} from './api.js'

/**
 * 错误字面量（P2-3）：原先 chat 类型 type-import 了 api/client.ts 的 ApiErrorKind 与
 * api/keyFailure.ts 的 KeyFailure，造成契约反向依赖实现。这里按原样抄成常量 + 派生类型，
 * 契约自给自足。api/client.ts、api/keyFailure.ts 保持原定义不动（结构相同，互相可赋值）。
 */

/** ApiError.kind 的全部取值（抄自 api/client.ts） */
export const API_ERROR_KINDS = [
  'http',
  'stream',
  'network',
  'interrupted',
  'protocol',
  'timeout',
  'idle',
] as const
export type ApiErrorKind = (typeof API_ERROR_KINDS)[number]

/** Key 失败的四种原因（抄自 api/keyFailure.ts）；`rejected` = 上游拒绝了但没给出可细分的原因 */
export const KEY_FAILURE_KINDS = ['format', 'notFound', 'rotated', 'rejected'] as const
export type KeyFailureKind = (typeof KEY_FAILURE_KINDS)[number]

/** 结论来源（抄自 api/keyFailure.ts）：本地校验 / 上游机器可读 code / 上游原文 / 只有状态码 */
export const KEY_FAILURE_SOURCES = ['local', 'upstream-code', 'upstream-text', 'status'] as const
export type KeyFailureSource = (typeof KEY_FAILURE_SOURCES)[number]

/**
 * 本地化消息的结构形状（key + params）。原先 type-import 了 i18n 的 TranslationMessage，
 * 契约不能依赖 i18n（i18n 经 settings 依赖平台），所以这里只保留结构。
 */
export type TranslationMessage = { key: string; params?: Record<string, string | number> }

export type KeyFailure = {
  kind: KeyFailureKind
  source: KeyFailureSource
  /** Key 尾 4 位（脱敏展示用）；拿不到 / 太短时为空串 —— 界面据此决定要不要显示 */
  tail: string
}

/**
 * 归档里当前版本不认识的内容（06 卷 4.3.2 / E10「不静默丢失」）：一律用
 * `Record<string, unknown>` 原样搬运，而且**不新增具名导出** —— 本文件的导出清单被
 * `tests/unit/p2-contracts-no-platform.test.mjs` 逐字钉住（「搬迁前的每个导出名都在，且不多不少」），
 * 新增具名别名会打破那道门禁，而按名引用对搬运没有帮助。
 *
 * 这些旁路槽不参与渲染、不参与上下文构建，只是把未知内容隔离开搬运，避免为了兼容未来版本
 * 而把未知字段摊平进正式字段（那会把来源、密钥之类的数据冒充成已知含义）。
 */
type ArchiveExtras = Record<string, unknown>

type ArchiveCarrier = { archiveExtras?: ArchiveExtras }

/**
 * 消息附件。id 是本地标识（IndexedDB files 表的主键，原件按它存储，所有引用同一 id 的消息共用一份），
 * 导入的附件沿用导出产物里的文件 ID；本地没有原件的附件只展示文件名，不进入请求。
 * serverId 是 Files API 返回的 file_id，导入的数据或尚未上传成功的文件为 null，发送前补传。
 */
export type FileAttachment = {
  id: string
  serverId: string | null
  name: string
  size: number
  /** 附件类别；导入时沿用归档的 is_image，不由 MIME 识别结果决定。 */
  isImage: boolean
  /** 具体 MIME；导入时没有原件或无法识别的为空字符串，不影响图片身份。 */
  mimeType: string
  /**
   * 产出这份正文的解析器版本（`attachment_texts.parser_version` 里的 `parse-progress@<版本>`）。
   *
   * 存这里而不是加列：消息整份对象以 `payload` 保真落盘（`repository.ts` 头注释：存进去什么
   * 读出来就是什么），所以**不加列、不改 DDL**，老消息没有这个字段也照样合法。
   *
   * 用途：历史消息靠它找到**自己那一版**的正文行。没有它就只能按当前默认版本去读，
   * 换过解析器之后新存的正文（`parse-progress@txt@1` 这类键）会读不到 —— 附件退化成「只发文字」。
   * 缺省（老消息 / 归档往返丢了字段）= 走历史槽兼容路径，等同接入版本槽之前的行为。
   */
  parserVersion?: string
  /**
   * 归档附件条目上当前版本不认识的字段（`kind`、`sample_rate` 这类）。
   * 只在归档往返里出现：导入时原样收下，导出时原样写回，不参与展示与请求。
   */
  archiveExtras?: ArchiveExtras
}

/** 本地消息的分支关系；字段缺省时按线性消息列表处理。 */
type MessageBranch = {
  parentId?: string | null
  /** 当前选中的下一条消息；切换版本时保留每条分支原有的选择。 */
  selectedChildId?: string
}

export type UserMessage = MessageBranch & {
  id: string
  role: 'user'
  content: string
  files: FileAttachment[]
  createdAt: number
  /** 归档消息对象上当前版本不认识的字段：原样保留、原样写回，不参与展示。 */
  archiveExtras?: ArchiveExtras
  /**
   * 用户提问消息里**片段对象本身**携带的未知字段，按片段 type 归类。
   * 一条提问最多一个 REQUEST、一个 FILE 片段，所以按 type 就能原样写回；不按数组存，
   * 是因为同一消息的多个 REQUEST 片段本来就会被合并成一条正文，位置没有稳定落点。
   */
  archiveFragmentExtras?: Record<string, ArchiveExtras>
}

/** 思考块：thinking_delta 累积，签名随 signature_delta 到达；历史轮次的思考服务端会丢弃，不回传 */
export type ThinkingPart = {
  type: 'thinking'
  thinking: string
  signature?: string
  /** content_block_start 的时间；没有事件时间的历史块缺省 */
  startedAt?: number
  /** content_block_stop（或回复结束）的时间 */
  endedAt?: number
  /** 仅有耗时、没有事件时间时保存秒数。 */
  elapsedSeconds?: number
  /** 归档片段上当前版本不认识的字段：原样写回。 */
  archiveExtras?: ArchiveExtras
}

/** 文本块：text_delta 累积，citations_delta 追加引用 */
export type TextPart = {
  type: 'text'
  text: string
  citations?: TextCitation[]
  /** 服务端提示文案，仅用于展示，不作为模型回答参与上下文或续写。 */
  isTemplate?: boolean
  /** 归档片段上当前版本不认识的字段：原样写回。 */
  archiveExtras?: ArchiveExtras
}

/**
 * 服务端工具调用与结果块按协议原样保存；历史请求只回传 read_link 调用与结果。
 * 每个块都可以挂 `archiveExtras`（归档片段上的未知字段），导出时原样写回片段对象。
 */
export type ReplyBlock = (
  | ThinkingPart
  | TextPart
  | ServerToolBlock
  // 归档里当前版本不认识的片段：`payload` 就是归档里那个片段对象，位置留住，
  // 展示、复制与上下文构建都跳过它（见 06 卷 4.3.2「未知块不得因不支持呈现而丢失」）。
  | { type: 'opaque'; payload: Record<string, unknown> }
) & ArchiveCarrier

/**
 * pending：已发出请求，还没收到事件；streaming：正在接收；
 * done：收到 message_stop；stopped：用户停止或页面关闭；error：请求或流出错
 */
export type ReplyStatus = 'pending' | 'streaming' | 'done' | 'stopped' | 'error'

import type { ResponsesReasoningMode } from './api.js'

export type AssistantMessage = MessageBranch & {
  id: string
  role: 'assistant'
  createdAt: number
  /** 未记录模型时为 null，续写使用当前默认模型。 */
  model: ChatModel | null
  /** 请求时是否开启深度思考 */
  thinking?: boolean
  /** Responses reasoning control captured when this reply starts. */
  reasoning?: ResponsesReasoningMode
  /** 请求时是否声明 deepseek_web_search；关闭时仍声明 deepseek_read_url */
  search?: boolean
  /** 本轮请求的系统信息快照；各回答版本独立保存，续写沿用。历史消息中缺省的快照保持为空。 */
  latestReminder?: string
  /** 是否允许作为续写前缀；仍需满足回复状态与内容限制。 */
  prefix: boolean
  status: ReplyStatus
  /** 可识别的内容块按接收顺序排列；续写产生的块追加在已有块之后 */
  blocks: ReplyBlock[]
  stopReason?: StopReason
  stopDetails?: StopDetails
  /** 最近一次请求的用量，续写后更新 */
  usage?: MessageUsage
  error?: {
    /** upload：发送前补传附件失败，请求没有发出 */
    kind: ApiErrorKind | 'upload'
    message: string
    status?: number
    /**
     * 上游响应体里的机器可读错误码（如 `insufficient_quota`）。
     * 存下来是为了刷新 / 换设备后仍能把「额度不足」认出来：状态码常是 429 / 400，
     * 单看状态码会被说成「请求过于频繁」或「未知错误」（#299）。
     */
    upstreamCode?: string
    /**
     * 客户端自己的错误码（`ApiError.code`）：`stream_empty` / `upstream_returned_html` 这类。
     * 目前只用来让**刷新后**仍能认出「上游返回网页」（#434）—— 那个结论只有请求层知道，
     * 不落盘的话重新渲染就退回「空响应」文案。
     */
    code?: string
    localMessage?: TranslationMessage
    /**
     * 上游给的「可自证的原文」（#434）：目前只在「上游返回网页」这条路上有值 ——
     * 内容是 content-type + 正文前 200 字。存下来是为了刷新 / 换设备后**折叠区还在**
     * （改前只有内存里那一份 ApiError 知道，重新渲染就丢）。
     */
    detail?: string
    /**
     * Key 失效的细分（#374）：格式错 / 不存在或被删除 / 被轮换 / 上游没说清。
     * 在失败**当次**就算好并存下来 —— 尾号属于「当时那把 Key」，用户换过 Key 之后
     * 再回看这条消息，也不能显示成新 Key 的尾号。
     */
    keyFailure?: KeyFailure
    /** 仅 upload：重新上传是否可能成功（网络、限流、服务端繁忙）；过大、格式不支持为 false */
    retryable?: boolean
  }
  /** 归档消息对象上当前版本不认识的字段：原样保留、原样写回，不参与展示与请求。 */
  archiveExtras?: ArchiveExtras
}

export type Message = UserMessage | AssistantMessage

export type Session = {
  id: string
  title: string
  createdAt: number
  updatedAt: number
  /** 包含所有分支的消息，按创建顺序存储。 */
  messages: Message[]
  /** undefined 表示线性消息列表；null 表示空会话。 */
  rootMessageId?: string | null
  /** 时间戳表示置顶顺序；缺省表示未置顶。 */
  pinnedAt?: number
  /**
   * 归档会话对象上当前版本不认识的字段。导入时原样收下，导出时原样写回；
   * 只跟着备份走，不参与展示，也不进请求。
   */
  archiveExtras?: ArchiveExtras
}

/** 会话列表元数据；消息只在打开会话时加载。 */
export type SessionSummary = Pick<Session, 'id' | 'title' | 'createdAt' | 'updatedAt' | 'pinnedAt'>

/**
 * 显式提取字段，避免将完整会话的消息带进列表。
 *
 * `pinnedAt` 的口径（W10-06 D2，见 `src/services/chat/storage/README.md`）：**缺键即未置顶**。
 * 只有数字才出键 —— `null` 与 `undefined` 一律不出键。为什么 `null` 也剥掉：
 * 列表 UI 用 `'pinnedAt' in summary` / `session.pinnedAt !== undefined` 判定置顶，
 * 留一个 `pinnedAt: null` 会被读成「置顶于 null」，未置顶的会话被画上置顶图标、排序按 `?? 0` 挪到最上面。
 */
export const toSessionSummary = (session: SessionSummary): SessionSummary => {
  const summary: SessionSummary = {
    id: session.id,
    title: session.title,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
  }
  return typeof session.pinnedAt === 'number' ? { ...summary, pinnedAt: session.pinnedAt } : summary
}
