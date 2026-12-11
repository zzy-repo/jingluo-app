/**
 * 本轮请求体的组装（issue #297 抽出来的一层）。
 *
 * 为什么单独一层：思考参数「发不发」必须只有一个判定处。以前这段逻辑写死在
 * `chat/store.ts` 的 createReply 里，单测只能靠 store + IndexedDB + UI 才能碰到；
 * 抽成纯函数后，`tests/unit/thinking-adapters.test.mjs` 能拿**真代码**拼出请求体，
 * 再交给真正的 `client.streamMessage` 打到 mock 上游上，断言 mock 收到的 JSON。
 *
 * 职责划分（与 #297 的边界一致）：
 * - 这里（service 层）只看 `REQUEST_GATES` 决定**字段发不发**；
 * - `api/openaiAdapter.ts` 只做协议翻译（`thinking` → `reasoning_effort` / `thinking:{type}`）；
 * - 两处都不自己判断渠道能力，能力只来自 `providers.ts` 的 `thinkingAvailable()`。
 */
import { requestGates, type ProviderSpec } from '../../api/providers.js'
import type {
  AssistantBlockParam,
  CreateMessageRequest,
  MessageParam,
  TextCitation,
  WebSearchToolResultBlockParam,
} from '../../api/types.js'

/** 所有生成请求统一携带的助手身份说明 */
export const SYSTEM_PROMPT = '该助手为DeepSeek，由深度求索公司创造。'

/** 安全审核固定开启，所有请求都走扩展模式 */
export const SAFETY_CHECK = { level: 'high' } as const

/** 阅读链接始终开启，智能搜索开关控制是否另行声明搜索工具（含边想边搜）。 */
export const serverTools = (search: boolean): CreateMessageRequest['tools'] => {
  const tools: CreateMessageRequest['tools'] = [
    { type: 'deepseek_read_url', name: 'deepseek_read_url' },
  ]
  if (search) {
    tools.push({ type: 'deepseek_web_search', name: 'deepseek_web_search' })
  }
  return tools
}

export type MessageBodyInput = {
  model: string
  /** 已按渠道折叠过 latest_reminder 的 system */
  system: string
  messages: CreateMessageRequest['messages']
  /** 用户本轮是否要思考（settings.thinking → AssistantMessage.thinking） */
  thinking: boolean
  /** 智能搜索开关（gates.tools 放行时才有意义） */
  search: boolean
  /** 本轮是否带自动起标题请求（gates.title 放行时才有意义） */
  title: boolean
}

/**
 * 组装请求体：字段发不发只看 REQUEST_GATES，不看协议。
 *
 * 思考相关的两条 gate：
 * - `reasoning_param`：该渠道允许下发显式思考参数（与 `caps.thinking` 同源）。
 *   不放行时 `thinking.type` 恒为 `disabled`，OpenAI 适配层于是什么都不加（#297）。
 * - `thinking_budget`：真 Anthropic 协议才需要 `budget_tokens`；其它协议带上就是多一个字段。
 */
/**
 * 剔除 `web_search_tool_result` 中的大体积非推理字段（`encrypted_content` / `site_icon` / `image_url`），
 * 不修改原对象，保证本地数据库原样保留。
 */
export const slimWebSearchToolResultBlock = (
  block: WebSearchToolResultBlockParam
): WebSearchToolResultBlockParam => ({
  ...block,
  content: block.content.map((item) => {
    if (item.type !== 'web_search_result') {
      return { ...item }
    }
    const essential: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(item)) {
      if (key !== 'encrypted_content' && key !== 'site_icon' && key !== 'image_url') {
        essential[key] = value
      }
    }
    return essential as unknown as (typeof block.content)[number]
  }),
})

/**
 * 多轮上行历史上下文瘦身（不修改入参，本地数据库原样保留）：
 * - 剥离所有历史已完成轮次的 `thinking` 推理文本（保留末尾仍在续写的 assistant prefill）；
 * - 剔除历史 `web_search_tool_result` 中的 `encrypted_content`、`site_icon`、`image_url` 等大体积非推理字段；
 * - 文本块仅保留正文与精简必要引用（去掉 `encrypted_index` / `cited_text` 冗余）。
 */
export const slimHistoryMessages = (messages: readonly MessageParam[]): MessageParam[] => {
  const lastIndex = messages.length - 1
  const endsWithAssistantPrefill = lastIndex >= 0 && messages[lastIndex]?.role === 'assistant'
  return messages.map((message, index) => {
    if (message.role !== 'assistant' || typeof message.content === 'string') {
      return message
    }
    const isHistoricalTurn = !endsWithAssistantPrefill || index < lastIndex
    if (!isHistoricalTurn) {
      return message
    }
    const content: AssistantBlockParam[] = []
    for (const block of message.content) {
      if (block.type === 'thinking') {
        continue
      }
      if (block.type === 'web_search_tool_result') {
        content.push(slimWebSearchToolResultBlock(block))
        continue
      }
      if (block.type === 'text') {
        const textBlock = block as { type: 'text'; text: string; citations?: TextCitation[] }
        if (Array.isArray(textBlock.citations)) {
          const citations = textBlock.citations.map((citation) => ({
            type: citation.type,
            url: citation.url,
            title: citation.title,
          }))
          content.push({
            type: 'text',
            text: textBlock.text,
            ...(citations.length > 0 ? { citations } : {}),
          } as AssistantBlockParam)
          continue
        }
      }
      content.push(block)
    }
    return { ...message, content }
  })
}

export const buildMessageBody = (
  spec: ProviderSpec,
  input: MessageBodyInput
): CreateMessageRequest => {
  const gates = requestGates(spec)
  // 渠道不支持思考时请求侧也不开，避免历史里带思考块回传（会 400）
  const thinking = input.thinking && gates.reasoning_param
  return {
    model: input.model,
    system: input.system,
    messages: slimHistoryMessages(input.messages),
    thinking: {
      type: thinking ? 'enabled' : 'disabled',
      // 真 Anthropic 协议开启 thinking 时必须给预算
      ...(thinking && gates.thinking_budget && spec.thinkingBudget
        ? { budget_tokens: spec.thinkingBudget }
        : {}),
    },
    ...(gates.safety_check ? { safety_check: SAFETY_CHECK } : {}),
    ...(gates.tools ? { tools: serverTools(input.search) } : {}),
    ...(input.title && gates.title ? { title: { enabled: true } } : {}),
  }
}

/**
 * 按渠道能力组装 system 与 messages：
 * 支持 latest_reminder 的协议（DeepSeek）原样发送快照行；
 * 不支持的协议把快照内容折进 system 前缀，并从 messages 里删掉这些行。
 *
 * `fold`（即 chat/reply.ts 的 foldReminders）由调用方注入：pure/ 不导入 reply.ts。
 * 折叠连接符是换行（0x0A），变了上游缓存前缀就变，由 tests/unit/p2-7a-request-assembly.test.mjs 固定。
 */
export const assembleRequest = <M>(input: {
  supportsLatestReminder: boolean
  systemPrompt: string
  messages: M[]
  fold: (messages: M[]) => { messages: M[]; reminders: string[] }
}): { system: string; messages: M[] } => {
  if (input.supportsLatestReminder) {
    return { system: input.systemPrompt, messages: input.messages }
  }
  const folded = input.fold(input.messages)
  return {
    system: [input.systemPrompt, ...folded.reminders].join('\n'),
    messages: folded.messages,
  }
}
