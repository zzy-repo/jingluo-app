import type { ServerToolUseBlock } from '../../api/types.js'
import { getVisibleMessages, normalizeSession } from '../pureMessages.js'
import { describeReply } from '../describe.js'
import type { AssistantMessage, Message, ReplyBlock, Session, UserMessage } from '../types.js'
import { fail } from './errors.js'
import type { ArchiveExtras } from './types.js'
import type {
  ChatMessage,
  ChatMessageStatus,
  FileEntry,
  Fragment,
  SessionFile,
  SessionIndexEntry,
} from './format.js'

/** 返回图片原件在 ZIP 里的条目名；无原件或非图片附件返回 null，仅导出元数据。 */
export type ExportImage = (file: { id: string; name: string; isImage: boolean }) => string | null

const iso = (ms: number) => new Date(ms).toISOString()

/** 来源日期可能是任意格式的原始字符串，无法解析时不导出。 */
const isoOrNull = (value: string | null) => {
  const ms = value === null ? NaN : Date.parse(value)
  return Number.isFinite(ms) ? iso(ms) : null
}

/**
 * 把导入时收下的未知键**原样摊回**归档对象（W4-A / E10「不静默丢失」）。
 *
 * 归档里的未知键是直接摊在对象上的，导入侧把它们收进 `.extras`，导出侧再摊回来 —— 只有两边
 * 合起来才是完整往返。`format.ts` 的类型不知道这些键，所以这里局部宽化一次：未知键与已知键
 * 的键集互斥（`schema.ts` 就是按「已知键之外」收的），展开不会覆盖任何已知字段。
 */
const spreadExtras = <T extends object>(value: T, extras: ArchiveExtras | undefined): T =>
  extras === undefined ? value : ({ ...value, ...extras } as T)

const userFragments = (message: UserMessage, exportImage: ExportImage): Fragment[] => {
  const fragmentExtras = message.archiveFragmentExtras
  const files = message.files.map((file): FileEntry => {
    const isImage = file.isImage
    return spreadExtras(
      {
        id: file.id,
        file_name: file.name,
        file_size: file.size,
        token_usage: null,
        inserted_at: iso(message.createdAt),
        export_path: exportImage({ id: file.id, name: file.name, isImage }),
        is_image: isImage,
        width: null,
        height: null,
      },
      file.archiveExtras
    )
  })
  return [
    ...(files.length > 0
      ? [spreadExtras({ type: 'FILE' as const, files }, fragmentExtras?.FILE)]
      : []),
    spreadExtras({ type: 'REQUEST' as const, content: message.content }, fragmentExtras?.REQUEST),
  ]
}

const toolFragment = (
  tool: ServerToolUseBlock,
  result: ReplyBlock | undefined,
  extras: ArchiveExtras | undefined
): Fragment[] => {
  const { input } = tool
  if (input.action === 'search') {
    const items = result?.type === 'web_search_tool_result' ? result.content : []
    return [
      spreadExtras(
        {
          type: 'TOOL_SEARCH' as const,
          queries: input.queries,
          status:
            result?.type !== 'web_search_tool_result'
              ? ('WIP' as const)
              : items.some((item) => item.type === 'web_search_tool_result_error')
                ? ('FAILED' as const)
                : ('FINISHED' as const),
          results: items.flatMap((item) =>
            item.type === 'web_search_result'
              ? [
                  {
                    url: item.url,
                    title: item.title,
                    snippet: item.snippet,
                    published_at: isoOrNull(item.page_age),
                    site_name: item.site_name,
                    site_icon: item.site_icon ?? null,
                  },
                ]
              : []
          ),
        },
        extras
      ),
    ]
  }
  // 成功结果的 URL / 标题用于展示，加密页面签名原样保存供后续请求恢复上下文。
  if (input.action === 'read_link') {
    return result?.type === 'web_fetch_tool_result' &&
      result.kind === 'read_link' &&
      result.content.type === 'web_fetch_result' &&
      result.signature?.trim()
      ? [
          spreadExtras(
            {
              type: 'READ_LINK' as const,
              results: [
                {
                  ...(result.content.url || input.url
                    ? { url: result.content.url || input.url }
                    : {}),
                  title: result.content.content.title,
                  signature: result.signature,
                },
              ],
            },
            extras
          ),
        ]
      : []
  }
  const content = result?.type === 'web_fetch_tool_result' ? result.content : undefined
  const page = content?.type === 'web_fetch_result' ? content : undefined
  const status = !content ? ('WIP' as const) : page ? ('FINISHED' as const) : ('FAILED' as const)
  if (input.action === 'find_in_page') {
    return [spreadExtras({ type: 'TOOL_FIND' as const, status, pattern: input.pattern }, extras)]
  }
  return [
    spreadExtras(
      {
        type: 'TOOL_OPEN' as const,
        status,
        url: input.url || page?.url || null,
        title: page?.content.title ?? null,
        snippet: page ? '' : null,
        site_name: null,
        published_at: page ? isoOrNull(page.published_at) : null,
      },
      extras
    ),
  ]
}

/**
 * 相邻同类正文合并时的累加器：未知键直接摊在这段片段上（归档 JSON 的形态），
 * 后出现的同名键覆盖先出现的，保证反复导入导出收敛到同一段。
 */
type TextRun = Record<string, unknown> & {
  type: 'RESPONSE' | 'TEMPLATE_RESPONSE'
  content: string
}

/**
 * 内容块按顺序转换为片段：相邻同类正文合并，服务端模板保留 TEMPLATE_RESPONSE；
 * 引用改由正文外的来源表示，不写入标记；
 * 本轮调用过联网能力时，剥除模型原样输出的 [citation:N]；
 * 不透明块（归档里当前版本不认识的片段）按原位原样写回，一个键都不改。
 */
const assistantFragments = (message: AssistantMessage): Fragment[] => {
  const { blocks } = message
  const results = new Map<string, ReplyBlock>()
  for (const block of blocks) {
    if (block.type === 'web_search_tool_result' || block.type === 'web_fetch_tool_result') {
      results.set(block.tool_use_id, block)
    }
  }
  const usedWeb = blocks.some((block) => block.type === 'server_tool_use')
  const fragments: Fragment[] = []
  let response: TextRun | undefined
  for (const block of blocks) {
    if (block.type === 'opaque') {
      // 原样写回：`payload` 就是归档里的那个片段对象，连键序都不动。
      fragments.push({ ...block.payload } as Fragment)
      response = undefined
      continue
    }
    if (block.type === 'text') {
      const type = block.isTemplate ? 'TEMPLATE_RESPONSE' : 'RESPONSE'
      if (!response || response.type !== type) {
        response = { type, content: '', ...block.archiveExtras } satisfies TextRun
        fragments.push(response as unknown as Fragment)
      } else if (block.archiveExtras !== undefined) {
        // 相邻同类正文合并成一段：未知键并到同一段上（同键以后出现的为准）。
        Object.assign(response, block.archiveExtras)
      }
      response.content += usedWeb ? block.text.replace(/\[citation:\d+\]/g, '') : block.text
      continue
    }
    const converted: Fragment[] =
      block.type === 'thinking'
        ? block.thinking
          ? [
              spreadExtras(
                {
                  type: 'THINK' as const,
                  content: block.thinking,
                  elapsed_secs:
                    block.elapsedSeconds ??
                    (block.startedAt === undefined || block.endedAt === undefined
                      ? null
                      : (block.endedAt - block.startedAt) / 1000),
                },
                block.archiveExtras
              ),
            ]
          : []
        : block.type === 'server_tool_use'
          ? toolFragment(block, results.get(block.id), block.archiveExtras)
          : []
    if (converted.length > 0) {
      fragments.push(...converted)
      response = undefined
    }
  }
  // 错误、拒绝提示作为模板保存，导入后仍不进上下文。
  // 正常空回复不补造提示。
  // 已有的模板直接沿用，避免反复导入导出时重复追加提示。
  const hasTemplate = blocks.some((block) => block.type === 'text' && block.isTemplate)
  if (
    (message.status === 'error' && message.error) ||
    (!hasTemplate && message.stopReason === 'refusal')
  ) {
    const notice = describeReply(message)
    if (notice) {
      fragments.push({ type: 'TEMPLATE_RESPONSE', content: notice.text })
    }
  }
  return fragments
}

const replyStatus = ({ status, stopReason }: AssistantMessage): ChatMessageStatus => {
  if (stopReason === 'refusal') {
    return 'CONTENT_FILTER'
  }
  switch (status) {
    case 'done':
      return stopReason === 'max_tokens' ? 'INCOMPLETE' : 'FINISHED'
    case 'stopped':
      return 'INCOMPLETE'
    case 'error':
      return 'FAILED'
    default:
      return 'WIP'
  }
}

/** 最近一次请求的输入（含缓存）与输出之和，即这一条结束时的上下文 token。 */
const contextTokens = ({ usage }: AssistantMessage) =>
  usage
    ? usage.input_tokens +
      usage.cache_creation_input_tokens +
      usage.cache_read_input_tokens +
      usage.output_tokens
    : 0

/**
 * 本地 id 里能直接当归档编号用的那一份：导入时本地 id 就是归档里的数字 id（`String(n)`），
 * 沿用它消息编号才不会被重排（T4 实测的「往返不保真」）。
 */
const originalNumber = (id: string): number | null => {
  if (!/^\d+$/.test(id)) {
    return null
  }
  const value = Number(id)
  return Number.isSafeInteger(value) && value >= 1 ? value : null
}

/**
 * 消息按父节点优先编号，保证 parent_id 小于 id。
 * 能用原来的编号就用（往返后 id / parent_id / rootMessageId 都不变），
 * 冲突、被占用或父 id 不小于子 id 时才退回顺序编号。
 */
const numberMessages = (messages: Message[]) => {
  const byId = new Map(messages.map((message) => [message.id, message]))
  const ids = new Map<string, number>()
  const ordered: Message[] = []
  const used = new Set<number>()
  let next = 1
  const take = (preferred: number | null, floor: number): number => {
    if (preferred !== null && preferred > floor && !used.has(preferred)) {
      return preferred
    }
    while (used.has(next) || next <= floor) {
      next += 1
    }
    return next
  }
  const visit = (message: Message, depth: number) => {
    if (ids.has(message.id)) {
      return
    }
    if (message.parentId) {
      const parent = byId.get(message.parentId)
      // 父节点缺失或成环时数据已损坏。
      visit(parent && depth < messages.length ? parent : fail('backupInvalidBranches'), depth + 1)
    }
    const floor = message.parentId ? (ids.get(message.parentId) ?? 0) : 0
    const number = take(originalNumber(message.id), floor)
    used.add(number)
    ids.set(message.id, number)
    if (number >= next) {
      next = number + 1
    }
    ordered.push(message)
  }
  messages.forEach((message) => visit(message, 0))
  return { ordered, ids }
}

export const toSessionFile = (original: Session, exportImage: ExportImage): SessionFile => {
  const session = normalizeSession(original)
  const { ordered, ids } = numberMessages(session.messages)
  const id = (message: Message) => ids.get(message.id) ?? fail('backupInvalidBranches')
  // 提问的开关取首个回答的请求设置。
  const firstReply = new Map<string, AssistantMessage>()
  for (const message of ordered) {
    if (message.role === 'assistant' && message.parentId && !firstReply.has(message.parentId)) {
      firstReply.set(message.parentId, message)
    }
  }
  const messages = ordered.map((message): ChatMessage => {
    const tree = {
      id: id(message),
      parent_id: message.parentId ? (ids.get(message.parentId) ?? null) : null,
    }
    const reply = message.role === 'assistant' ? message : firstReply.get(message.id)
    return spreadExtras(
      {
        ...tree,
        role: message.role === 'user' ? ('USER' as const) : ('ASSISTANT' as const),
        status: message.role === 'user' ? ('FINISHED' as const) : replyStatus(message),
        thinking_enabled: reply?.thinking ?? false,
        search_enabled: reply?.search ?? false,
        accumulated_token_usage: message.role === 'user' ? 0 : contextTokens(message),
        // 归档 v3 没有模型字段；本地明确记过模型时补一个可选字段，导入侧再带回来。
        ...(message.role === 'assistant' && message.model !== null ? { model: message.model } : {}),
        inserted_at: iso(message.createdAt),
        fragments:
          message.role === 'user' ? userFragments(message, exportImage) : assistantFragments(message),
      },
      message.archiveExtras
    ) as ChatMessage
  })
  const current = getVisibleMessages(session).at(-1)
  return spreadExtras(
    {
      id: session.id,
      title: session.title || null,
      pinned: false,
      // 格式要求非空；空会话没有消息可指向，写 0。
      current_message_id: current ? id(current) : 0,
      inserted_at: iso(session.createdAt),
      updated_at: iso(session.updatedAt),
      messages,
    },
    session.archiveExtras
  )
}

export const toIndexEntry = (file: SessionFile): SessionIndexEntry => ({
  id: file.id,
  title: file.title,
  pinned: false,
  message_count: file.messages.length,
  inserted_at: file.inserted_at,
  updated_at: file.updated_at,
})
