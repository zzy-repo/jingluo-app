/**
 * F11 memory 的**派生存储**接线（W14-01 子项 B）。
 *
 * `DerivedMemoryStorePort` 的三个动作（read / replace / drop）落在 W13 schema 的
 * `session_memory` 表上，键 `(session_id, memory_key)` —— 一个会话一条 JSON 数组。
 * 为什么整份存 JSON 而不是把每条派生记录拆成行：本层只是**持久化实现**，
 * 「一条派生记录长什么样」由 `features/memory` 的领域类型定义；拆行就等于在这里
 * 再造一份列级真源，领域加字段时必然漂移。
 *
 * 三条口径：
 *   · 读出来不是合法 JSON / 不是数组 ⇒ **抛错**（`derived-store-corrupt` 那一族），
 *     绝不返回 `[]` 冒充「这个会话没有记忆」；
 *   · `replace` 是整份覆盖（与端口合同一致），先删后插在**同一事务**里；
 *   · `drop` 返回**实际删掉的条数**（领域层用它对账「清了多少」）。
 *
 * `transcript`（原文只读端口）**不在本文件实现**：原文归会话存储，需要在
 * `services/chat/storage` 的会话文本投影上做一次映射，属未接线部分（见 W14-01 报告）。
 */
import type {
  ClockPort,
  DerivedEntry,
  DerivedMemoryStorePort,
  IdPort,
  MemoryDeps,
  OriginalTurn,
  SqlExecutorPort,
  TranscriptPort,
} from '../../../../../src/features/memory/index.js'
import type { SessionStorePort } from '../../../../../src/features/sessions/index.js'
import { getVisibleMessages } from '../../../../../src/services/chat/pureMessages.js'
import { getReplyText } from '../../../../../src/services/chat/pure/reply.js'

/** 派生记忆在 `session_memory` 里的固定 memoryKey（一个会话一条）。 */
export const DERIVED_MEMORY_KEY = 'derived:v1'

const SESSION_MEMORY_SCHEMA_VERSION = 1

const ENTRIES_TABLE_ROWS = [
  'session_id',
  'memory_key',
  'content',
  'derived_summary',
  'updated_at',
  'schema_version',
] as const

export const createSqlDerivedMemoryStore = (executor: SqlExecutorPort, now: () => number = Date.now): DerivedMemoryStorePort => {
  const deleteSession = async (sessionId: string): Promise<number> => {
    const isCountQuery = 'SELECT COUNT(*) AS total FROM session_memory WHERE session_id = ? AND memory_key = ?'
    let total = 0
    try {
      const rows = await executor.query<{ total: number | null }>(isCountQuery, [sessionId, DERIVED_MEMORY_KEY])
      total = typeof rows[0]?.total === 'number' ? rows[0].total : 0
    } catch {
      const rows = await executor.query<{ content: string }>(
        'SELECT content FROM session_memory WHERE session_id = ? AND memory_key = ?',
        [sessionId, DERIVED_MEMORY_KEY],
      )
      total = rows.length
    }
    await executor.exec('DELETE FROM session_memory WHERE session_id = ? AND memory_key = ?', [
      sessionId,
      DERIVED_MEMORY_KEY,
    ])
    return total
  }

  return {
    read: async (sessionId) => {
      const rows = await executor.query<{ content: string }>(
        'SELECT content FROM session_memory WHERE session_id = ? AND memory_key = ?',
        [sessionId, DERIVED_MEMORY_KEY],
      )
      const raw = rows[0]?.content
      if (raw === undefined) {
        return []
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(raw)
      } catch {
        throw new Error(`派生记忆不是合法 JSON（session=${sessionId}）：不返回空列表冒充「没有记忆」`)
      }
      if (!Array.isArray(parsed)) {
        throw new Error(`派生记忆不是数组（session=${sessionId}）：不返回空列表冒充「没有记忆」`)
      }
      return parsed as readonly DerivedEntry[]
    },
    replace: async (sessionId, entries) => {
      const content = JSON.stringify(entries)
      const write = async (): Promise<void> => {
        await deleteSession(sessionId)
        await executor.exec(
          `INSERT OR REPLACE INTO session_memory (${ENTRIES_TABLE_ROWS.join(', ')}) VALUES (?, ?, ?, ?, ?, ?)`,
          [sessionId, DERIVED_MEMORY_KEY, content, null, now(), SESSION_MEMORY_SCHEMA_VERSION],
        )
      }
      if (executor.transaction === undefined) {
        await write()
        return
      }
      await executor.transaction(write)
    },
    drop: (sessionId) => deleteSession(sessionId),
  }
}

/**
 * 基于 `SessionStorePort`（或任意具有 `loadSession` 的会话读口）构造只读原文端口 `TranscriptPort`（W15-02）。
 *
 * 规则：
 *   · 会话不存在 ⇒ 返回 `[]`（不是抛错，空会话 / 未建会话本就没有原文轮次）；
 *   · 只取当前可见分支路径上的消息（`getVisibleMessages`）；
 *   · 用户消息取 `content`，助手消息取 `getReplyText(message)`，空白轮次自动跳过。
 */
export const createSessionTranscriptPort = (
  sessionStore: Pick<SessionStorePort, 'loadSession'>,
): TranscriptPort => ({
  listTurns: async (sessionId) => {
    const session = await sessionStore.loadSession(sessionId)
    if (session === undefined) {
      return []
    }
    const visible = getVisibleMessages(session)
    const turns: OriginalTurn[] = []
    for (const message of visible) {
      const text = message.role === 'user' ? message.content : getReplyText(message)
      if (typeof text === 'string' && text.trim() !== '') {
        turns.push({
          turnId: message.id,
          sessionId: session.id,
          text,
        })
      }
    }
    return turns
  },
})

export type MobileMemoryDepsInput = {
  readonly executor: SqlExecutorPort
  /** 原文只读端口（也可传 `sessionStore` 自动构造） */
  readonly transcript?: TranscriptPort
  readonly sessionStore?: Pick<SessionStorePort, 'loadSession'>
  readonly clock: ClockPort
  readonly ids: IdPort
  readonly now?: () => number
}

export const createMobileMemoryDeps = (input: MobileMemoryDepsInput): MemoryDeps => {
  const transcript =
    input.transcript ??
    (input.sessionStore !== undefined ? createSessionTranscriptPort(input.sessionStore) : undefined)
  if (transcript === undefined) {
    throw new TypeError('createMobileMemoryDeps：必须提供 transcript 或 sessionStore')
  }
  return {
    transcript,
    store: createSqlDerivedMemoryStore(input.executor, input.now ?? Date.now),
    clock: input.clock,
    ids: input.ids,
  }
}
