/**
 * 「设置 → 数据管理 → 导入分享会话」（粘贴 DeepSeek 官方分享链接 → 本机会话）的解析与导入内核（#158 方案 A）。
 *
 * 基准：`92b87a24` 的 `src/services/chat/history/deepseekShare.ts`（`shareIdOf` / `sessionFromShare` /
 * `readDeepSeekShare`）+ `SettingsDialog.tsx:1734-1800` 的 `ImportShare`。
 *
 * ⚠ 本文件上一版的头注写着「仓库里没有分享接口样例 / 旧版没有这一块」，**与基准相反**：
 * 基准有完整实现，接口是 `GET https://chat.deepseek.com/api/v0/share/content?share_id=<id>`
 * （JSON：`{ code: 0, data: { biz_code: 0, biz_data: { title, inserted_at, messages[] } } }`），
 * 消息字段 `message_id / parent_id / role / inserted_at(unix 秒) / fragments[]`。
 * 本版据此补完映射，不再「如实说明阻塞」。
 *
 * 分层：
 *   · 本文件零 IO、零 React：链接校验 + 响应 → F09 归档文档 + 编排；抓取 / 写入由注入的端口完成
 *     （抓取实现在 `shareFetchAdapter.ts`，写入走 `features.history` 的 inspect → plan → commit，
 *     与 ZIP 导入同一条链路 —— 保护点在 commit 里，缺保护点失败关闭）；
 *   · 失败一律是**判别联合 + i18n key**（基准 `shareInvalid / shareUnofficial / shareUnavailable /
 *     shareUnreadable / shareFetchFailed / shareSaveFailed`），不在这里写中文。
 *
 * 与基准的两处**有意的不同**（F09 归档形状决定的，不是产品改动）：
 *   · 本机会话格式是 F09 `ArchiveSession`（`content` 为纯文本），不是 DeepSeek 导出包的片段树。所以
 *     REQUEST / RESPONSE / TEMPLATE_RESPONSE 片段的 `content` 按序拼成消息正文，THINK 的正文收进
 *     `extras.thinking`（非关键字段，往返保留），其余片段类型（搜索 / 工具 / 风控提示等）不进正文；
 *   · 分享里的附件（FILE 片段）指向**对方设备**的路径，本机没有原件，不导入（基准同样按「附件未迁移」降级）。
 */
import {
  ARCHIVE_FORMAT_VERSION,
  SUPPORTED_FEATURES,
  encodeArchive,
  type ArchiveDocument,
  type ArchiveEntry,
  type ArchiveMessage,
  type ArchiveSession,
} from '../../../../../src/features/history/index.js'

/** 失败原因 = 基准 i18n key（`zh.ts:26-32`） */
export type ShareFailKey =
  | 'shareInvalid'
  | 'shareUnofficial'
  | 'shareUnavailable'
  | 'shareUnreadable'
  | 'shareFetchFailed'
  | 'shareRateLimited'
  | 'shareSaveFailed'

export type ShareResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly key: ShareFailKey }

const fail = (key: ShareFailKey): { readonly ok: false; readonly key: ShareFailKey } => ({ ok: false, key })

export const SHARE_API_PATH = '/api/v0/share/content'

/** 本机会话 id：与基准一致（`'deepseek-share-' + id`），所以同一条分享重复导入会命中「跳过已存在」 */
export const shareSessionId = (shareId: string): string => `deepseek-share-${shareId}`

/**
 * 链接 → 分享 id（基准 `shareIdOf`，逐条同口径）：
 *   · 不是 URL → `shareInvalid`；
 *   · 域名不是 chat.deepseek.com 或带账号口令 → `shareUnofficial`；
 *   · 路径不是 `/share/<id>`、含空白 / 反斜杠 → `shareInvalid`。
 */
export const shareIdOf = (input: string): ShareResult<string> => {
  const raw = input.trim()
  const parsed = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]*)/i.exec(raw)
  if (parsed === null) {
    return fail('shareInvalid')
  }
  const authority = parsed[2] ?? ''
  // 带 `user:pass@`：一律不是官方分享链接
  if (authority.includes('@')) {
    return fail('shareUnofficial')
  }
  const host = authority.replace(/:\d+$/, '').toLowerCase()
  if (host !== 'chat.deepseek.com') {
    return fail('shareUnofficial')
  }
  if ((parsed[1] ?? '').toLowerCase() !== 'https' || /[\\\s]/.test(raw)) {
    return fail('shareInvalid')
  }
  const match = /^https:\/\/chat\.deepseek\.com(?::443)?\/share\/([A-Za-z0-9_-]{1,128})\/?(?:[?#].*)?$/i.exec(raw)
  return match?.[1] === undefined ? fail('shareInvalid') : { ok: true, value: match[1] }
}

const row = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null

/** id 类字段：分享偶尔给数字字符串，统一成非负整数（基准 `idOf`） */
const idOf = (value: unknown): number | null => {
  const numeric = typeof value === 'string' && value.trim() !== '' ? Number(value) : value
  return typeof numeric === 'number' && Number.isFinite(numeric) && numeric >= 0 ? Math.floor(numeric) : null
}

/**
 * 时间字段 → 毫秒（基准 `isoOf` 的口径）：数字 / 数字字符串按 unix 秒（≥1e11 视为毫秒）；
 * 带 Z 的 ISO 原样解析；其它 null（由调用方回落到会话级兜底时间，绝不因此判整段失败）。
 */
const msOf = (value: unknown): number | null => {
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(value)) {
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  const numeric = typeof value === 'string' ? Number(value) : value
  if (typeof numeric !== 'number' || !Number.isFinite(numeric)) {
    return null
  }
  const milliseconds = Math.abs(numeric) >= 1e11 ? numeric : numeric * 1000
  return Number.isFinite(new Date(milliseconds).getTime()) ? Math.floor(milliseconds) : null
}

const TEXT_FRAGMENTS: ReadonlySet<string> = new Set(['REQUEST', 'RESPONSE', 'TEMPLATE_RESPONSE'])

const fragmentTexts = (fragments: unknown): { readonly content: string; readonly thinking: string } => {
  const content: string[] = []
  const thinking: string[] = []
  for (const entry of Array.isArray(fragments) ? fragments : []) {
    const item = row(entry)
    if (item === null || typeof item.type !== 'string' || typeof item.content !== 'string') {
      continue
    }
    if (TEXT_FRAGMENTS.has(item.type)) {
      content.push(item.content)
    } else if (item.type === 'THINK') {
      thinking.push(item.content)
    }
  }
  return { content: content.join('\n\n'), thinking: thinking.join('\n\n') }
}

const hasParentCycle = (messages: readonly ArchiveMessage[]): boolean => {
  const unvisited = new Map(messages.map((message) => [message.id, message.parentId]))
  for (const start of unvisited.keys()) {
    const path = new Set<string>()
    let current: string | null = start
    while (current !== null) {
      if (path.has(current)) {
        return true
      }
      const parent = unvisited.get(current)
      if (parent === undefined) {
        break
      }
      path.add(current)
      unvisited.delete(current)
      current = parent
    }
  }
  return false
}

/**
 * 分享响应 → F09 会话（基准 `sessionFromShare` 的判定顺序）：
 *   `code !== 0` → fetchFailed；`biz_code !== 0` → 「share does not exist」= unavailable，其余 fetchFailed；
 *   `messages` 为空 / 消息缺 message_id 或 role（消息树无法重建）→ unreadable；
 *   一条消息里没有任何可用正文也不丢（保持树完整），但**整段会话一条正文都没有**按 unreadable。
 */
export const sessionFromShare = (shareId: string, body: unknown, now: number): ShareResult<ArchiveSession> => {
  const envelope = row(body)
  if (envelope === null || typeof envelope.code !== 'number') {
    return fail('shareUnreadable')
  }
  if (envelope.code !== 0) {
    return fail('shareFetchFailed')
  }
  const result = row(envelope.data)
  if (result === null || typeof result.biz_code !== 'number') {
    return fail('shareUnreadable')
  }
  if (result.biz_code !== 0) {
    return fail(result.biz_msg === 'share does not exist' ? 'shareUnavailable' : 'shareFetchFailed')
  }
  const data = row(result.biz_data)
  if (data === null || !Array.isArray(data.messages) || data.messages.length === 0) {
    return fail('shareUnreadable')
  }
  const rawMessages: readonly unknown[] = data.messages
  // 会话级兜底时间：会话时间 → 首条可解析的消息时间 → 现在（只用于时间戳坏掉的消息）
  const fallbackTime =
    msOf(data.inserted_at) ?? rawMessages.map((value) => msOf(row(value)?.inserted_at)).find((at) => at !== null) ?? now
  const ids = new Set<string>()
  const messages: ArchiveMessage[] = []
  for (const value of rawMessages) {
    const item = row(value)
    const id = idOf(item?.message_id)
    const role = typeof item?.role === 'string' ? item.role.toUpperCase() : ''
    if (item === null || id === null || (role !== 'USER' && role !== 'ASSISTANT')) {
      return fail('shareUnreadable')
    }
    const key = String(id)
    if (ids.has(key)) {
      return fail('shareUnreadable')
    }
    ids.add(key)
    const text = fragmentTexts(item.fragments)
    const parent = idOf(item.parent_id)
    messages.push({
      id: key,
      role: role === 'USER' ? 'user' : 'assistant',
      // 父消息不在分享里（对方只分享了一段）→ 当作根，而不是让整段会话因悬空指针被拒
      parentId: parent === null ? null : String(parent),
      content: text.content,
      createdAt: msOf(item.inserted_at) ?? fallbackTime,
      attachments: [],
      ...(text.thinking === '' ? {} : { extras: { thinking: text.thinking } }),
    })
  }
  const fixed = messages.map((message) =>
    message.parentId !== null && !ids.has(message.parentId) ? { ...message, parentId: null } : message,
  )
  if (hasParentCycle(fixed) || fixed.every((message) => message.content.trim() === '')) {
    return fail('shareUnreadable')
  }
  const byId = new Map(fixed.map((message) => [message.id, message]))
  // DeepSeek's active tail is not the local tree root. Start the visible branch
  // at its oldest in-share ancestor so chat can follow selected children forward.
  let root: ArchiveMessage | undefined = fixed[fixed.length - 1]
  while (root?.parentId != null) root = byId.get(root.parentId)
  return {
    ok: true,
    value: {
      id: shareSessionId(shareId),
      title: typeof data.title === 'string' && data.title.trim() !== '' ? data.title : null,
      rootMessageId: root?.id ?? null,
      createdAt: fixed[0]?.createdAt ?? fallbackTime,
      updatedAt: now,
      messages: fixed,
    },
  }
}

/** 单会话 → 与 ZIP 导入同形的归档条目（manifest.json + archive.json） */
export const shareArchiveEntries = (session: ArchiveSession): readonly ArchiveEntry[] => {
  const document: ArchiveDocument = {
    formatVersion: ARCHIVE_FORMAT_VERSION,
    requiredFeatures: SUPPORTED_FEATURES,
    sessions: [session],
  }
  return encodeArchive(document)
}

/** 抓取结果：只给 HTTP 状态与已解析的 JSON 体；网络层失败由端口 `throw`。 */
export interface ShareFetchResponse {
  readonly status: number
  readonly body: unknown
}

export interface ShareImportDeps {
  /** 取 `GET /api/v0/share/content?share_id=`；失败（断网 / 超时）`throw` */
  readonly fetchShare: (shareId: string) => Promise<ShareFetchResponse>
  /** 走 `features.history` 的 inspect → plan('skip') → commit；失败 `throw` */
  readonly writeEntries: (entries: readonly ArchiveEntry[]) => Promise<void>
  readonly now: () => number
}

export type ImportShareOutcome =
  | { readonly ok: true; readonly sessionId: string; readonly messageCount: number }
  | { readonly ok: false; readonly key: ShareFailKey }

/**
 * 校验链接 → 抓取 → 映射 → 写入。**先校验链接再发请求**（坏链接零网络）；
 * 410 / 404 → shareUnavailable；429 → shareRateLimited；其余非 200 → shareFetchFailed；
 * 写入抛错 → shareSaveFailed（原子性由 `history.commit` 保证，失败不会留半截数据）。
 */
export const importSharedConversation = async (deps: ShareImportDeps, link: string): Promise<ImportShareOutcome> => {
  const id = shareIdOf(link)
  if (!id.ok) {
    return id
  }
  let response: ShareFetchResponse
  try {
    response = await deps.fetchShare(id.value)
  } catch {
    return fail('shareFetchFailed')
  }
  if (response.status === 410 || response.status === 404) {
    return fail('shareUnavailable')
  }
  if (response.status === 429) {
    return fail('shareRateLimited')
  }
  if (response.status !== 200) {
    return fail('shareFetchFailed')
  }
  const session = sessionFromShare(id.value, response.body, deps.now())
  if (!session.ok) {
    return session
  }
  try {
    await deps.writeEntries(shareArchiveEntries(session.value))
  } catch {
    return fail('shareSaveFailed')
  }
  return { ok: true, sessionId: session.value.id, messageCount: session.value.messages.length }
}
