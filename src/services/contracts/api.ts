/**
 * Messages API（Anthropic 兼容格式）协议类型，只取本应用用到的部分。
 * 文档：https://api-docs.deepseek.com/zh-cn/api/create-message
 * 声明 deepseek_web_search / deepseek_read_url 或设置 safety_check.level 为 high 时进入扩展模式。
 */

/**
 * 请求里的 model 字段。DeepSeek 官方提供 deepseek-flash / deepseek-v4-pro，
 * 自定义中转可填任意模型名（如 claude-sonnet-5.5），因此按字符串处理，默认值见 providers.ts。
 */
export type ChatModel = string

import type {
  ServerToolUseBlock,
  ThinkingBlock,
  WebFetchToolResultBlock,
  WebSearchToolResultBlock,
} from '../../../packages/contracts/src/apiWire.js'

/**
 * Phase 2 门面：**流式事件线**的真源已下沉到 `packages/contracts/src/apiWire.ts`
 * （`@jingluo/contracts/apiWire`）。保留本行只为零改动：根 `src/` 与 `apps/mobile` 的既有
 * `import type { MessageStreamEvent } from '.../contracts/api.js'` 继续按老名字解析。
 * 改协议形状请改 packages/contracts，别在这里加定义。
 *
 * 仍留在本文件的只有**请求侧**形状与文件接口 DTO：它们目前只有根 `src/` 用，尚未到下沉的时机。
 */
export * from '../../../packages/contracts/src/apiWire.js'

// ---------- 请求 ----------

export type TextBlockParam = { type: 'text'; text: string }

/**
 * 文件块：引用经 Files API 上传的文件，图片用 image、其余用 document；
 * 图片请求需带 anthropic-beta: files-api-2025-04-14；扩展模式不支持 document，返回 400。
 */
export type FileBlockParam = {
  type: 'image' | 'document'
  source: { type: 'file'; file_id: string }
}

/** 接口接受的调用块；历史只回传 kind 为 read_link 的调用 */
export type ServerToolUseBlockParam = Pick<
  ServerToolUseBlock,
  'type' | 'id' | 'name' | 'input' | 'kind'
>

/** 接口接受的搜索结果块；历史搜索结果不回传 */
export type WebSearchToolResultBlockParam = WebSearchToolResultBlock

/** 只回传 read_link 结果；成功时原样保留 signature，供服务端解密恢复网页上下文 */
export type WebFetchToolResultBlockParam = WebFetchToolResultBlock

export type AssistantBlockParam =
  | TextBlockParam
  | ThinkingBlock
  | ServerToolUseBlockParam
  | WebSearchToolResultBlockParam
  | WebFetchToolResultBlockParam

/** 末尾 assistant 自动触发继续生成，无需 prefix 字段 */
export type MessageParam =
  /** Chat Engine 扩展角色，位于对应 user 前；需服务端支持 latest_reminder。 */
  | { role: 'latest_reminder'; content: string }
  | { role: 'user'; content: string | (FileBlockParam | TextBlockParam)[] }
  | { role: 'assistant'; content: AssistantBlockParam[] }

/** 开启联网搜索与边想边搜 */
export type DeepseekWebSearchTool = {
  type: 'deepseek_web_search'
  name: 'deepseek_web_search'
}

/** 阅读本轮用户消息中的链接，与搜索工具独立声明 */
export type DeepseekReadUrlTool = {
  type: 'deepseek_read_url'
  name: 'deepseek_read_url'
}

/**
 * 请求体。DeepSeek 扩展字段（tools / safety_check / title / role:'latest_reminder'）
 * 是否出现由当前服务类型的 ProviderSpec 决定：裸 Anthropic 协议不认这些字段，
 * 多带一个就是 400，所以它们在这里都是可选的。
 */
export type CreateMessageRequest = {
  model: ChatModel
  system: string
  messages: MessageParam[]
  /** budget_tokens 只在真 Anthropic 协议下需要（spec.thinkingBudget） */
  thinking: { type: 'enabled' | 'disabled'; budget_tokens?: number }
  tools?: (DeepseekWebSearchTool | DeepseekReadUrlTool)[]
  safety_check?: { level: 'high' }
  title?: { enabled: boolean }
}

/**
 * POST /anthropic/v1/files 的 purpose：PDF 与 Word、PPT 需要服务端做版面解析；
 * 纯文本、代码、表格与电子书不需要解析，用 user_data。
 */
export type FilePurpose = 'rich_layout_recognition' | 'user_data'

/** POST /anthropic/v1/files 的响应 */
export type FileObject = {
  id: string
  type: 'file'
  size_bytes: number
  created_at: string
  filename: string
  mime_type: string
}

/** 非 2xx 响应体；流中出现只含 error 的无名 data 帧时同样按此解析 */
export type ApiErrorBody = {
  error: {
    message: string
    type?: string
    param?: string | null
    code?: string | null
  }
}
