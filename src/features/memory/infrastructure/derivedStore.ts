/**
 * 派生记忆存储的**真实现**：注入一个键值存储（`StorageLike`，与 localStorage 同形），
 * 自己决定键空间、编码与"读不出来怎么办"。
 *
 * 为什么不写进 `src/services/memory/`：那个目录是 **vendored 的第三方实现**（SillyTavern 扩展
 * Summaryception，AGPL-3.0，见该目录 README「来源、许可证与门禁」），且被 `.oxlintrc.json`
 * 用 `ignorePatterns` 整体排除在 lint 之外。把自研 MIT 代码混进那个目录有两个问题：
 * 许可传染，以及新代码拿不到 lint / 格式化保护。所以 TS 端口 + 实现落在本模块，
 * 旧目录保持"只同步上游、不就地重写"的原状（详见 W8-07-REPORT.md）。
 *
 * 三条实现口径：
 * 1. 键里带会话 id：**没有跨会话的共享键**，从数据结构上就没有串槽的地方。
 * 2. 解析失败抛 `derived-store-corrupt`，绝不返回空数组——返回空等于「假装这个会话没记忆」，
 *    下一轮会重算并把坏数据覆盖掉，用户原来看得见的记忆就无声消失了。
 * 3. 只有 `drop(sessionId)`，没有「清空全部」：清库这种动作不该由记忆层提供。
 */
import { MemoryError } from '../domain/errors.js'
import type { DerivedEntry, DerivedKind, SessionId } from '../domain/memoryRecord.js'
import {
  assertEntriesInScope,
  requireSessionId,
  type ScopedMemoryEntry,
} from '../domain/scope.js'
import type { DerivedMemoryStorePort } from '../ports/index.js'
import type { ScopedMemoryStorePort } from '../ports/scopedStore.js'

export type StorageLike = {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

/** 版本号进键名：换 schema 时老数据不会被按新格式误读（要么读不到，要么报损坏） */
export const DERIVED_KEY_PREFIX = 'jl:memory:derived:v1:'

export const derivedKey = (sessionId: SessionId): string => {
  if (sessionId.trim() === '') {
    throw new MemoryError('session-id-required', '派生记忆存储必须指名会话')
  }
  return `${DERIVED_KEY_PREFIX}${sessionId}`
}

const KINDS: readonly DerivedKind[] = ['summary', 'vector']

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null

const asString = (source: Record<string, unknown>, key: string): string | null => {
  const value = source[key]
  return typeof value === 'string' ? value : null
}

const asNumber = (source: Record<string, unknown>, key: string): number | null => {
  const value = source[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

const asStringArray = (source: Record<string, unknown>, key: string): readonly string[] | null => {
  const value = source[key]
  if (!Array.isArray(value)) {
    return null
  }
  const items: unknown[] = value
  const out: string[] = []
  for (const item of items) {
    if (typeof item !== 'string') {
      return null
    }
    out.push(item)
  }
  return out
}

const toEntry = (value: unknown): DerivedEntry | null => {
  if (!isRecord(value)) {
    return null
  }
  const entryId = asString(value, 'entryId')
  const sessionId = asString(value, 'sessionId')
  const kind = asString(value, 'kind')
  const text = asString(value, 'text')
  const revision = asNumber(value, 'revision')
  const builtAtMs = asNumber(value, 'builtAtMs')
  const sourceTurnIds = asStringArray(value, 'sourceTurnIds')
  if (
    entryId === null ||
    sessionId === null ||
    kind === null ||
    text === null ||
    revision === null ||
    builtAtMs === null ||
    sourceTurnIds === null ||
    !(KINDS as readonly string[]).includes(kind)
  ) {
    return null
  }
  return {
    entryId,
    sessionId,
    kind: kind as DerivedKind,
    sourceTurnIds,
    text,
    revision,
    builtAtMs,
  }
}

/** 解析一个会话的派生记录；任何一条不合规都整体报损坏（半个真相比没有更危险） */
const parseEntries = (raw: string, sessionId: SessionId): readonly DerivedEntry[] => {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new MemoryError('derived-store-corrupt', `会话 ${sessionId} 的派生记忆不是合法 JSON`)
  }
  if (!Array.isArray(parsed)) {
    throw new MemoryError('derived-store-corrupt', `会话 ${sessionId} 的派生记忆不是数组`)
  }
  const items: unknown[] = parsed
  const entries: DerivedEntry[] = []
  for (const item of items) {
    const entry = toEntry(item)
    if (entry === null) {
      throw new MemoryError('derived-store-corrupt', `会话 ${sessionId} 的派生记录字段不完整`)
    }
    if (entry.sessionId !== sessionId) {
      throw new MemoryError(
        'cross-session-entry',
        `会话 ${sessionId} 的键下出现了 ${entry.sessionId} 的记录`
      )
    }
    entries.push(entry)
  }
  return entries
}

const assertSameSession = (sessionId: SessionId, entries: readonly DerivedEntry[]): void => {
  for (const entry of entries) {
    if (entry.sessionId !== sessionId) {
      throw new MemoryError(
        'cross-session-entry',
        `拒绝把 ${entry.sessionId} 的记录写进 ${sessionId} 的槽`
      )
    }
  }
}

export const createDerivedMemoryStore = (storage: StorageLike): DerivedMemoryStorePort => ({
  read: async (sessionId) => {
    const raw = storage.getItem(derivedKey(sessionId))
    return raw === null ? [] : parseEntries(raw, sessionId)
  },
  replace: async (sessionId, entries) => {
    assertSameSession(sessionId, entries)
    storage.setItem(derivedKey(sessionId), JSON.stringify(entries))
  },
  drop: async (sessionId) => {
    const key = derivedKey(sessionId)
    const raw = storage.getItem(key)
    if (raw === null) {
      return 0
    }
    const existing = parseEntries(raw, sessionId)
    storage.removeItem(key)
    return existing.length
  },
})

// ─────────────────────────────────────────────────────────────────────────────
// 「会话记忆」（`session_memory` 表 / 旧 IDB `sessionMemory` store）的端口实现
//
// 两种存储形态（SQLite 表 / IDB object store）在**上行/下行只差一个搬运方式**：
// 表的行是 `session_id / memory_key / content / derived_summary / updated_at`，
// 旧 IDB 的行是同一批事实的驼峰写法。所以统一做法是：
//   入口 → 一种端口（`ScopedMemoryStorePort`）
//   中间 → 一套行编解码（`toSessionMemoryRow` / `fromSessionMemoryRow`，两种键名都认）
//   出口 → 两个薄适配器（注入 SQL 执行器 / 注入 object store）
// 这样「按会话隔离 + 容量淘汰 + 单条上限」的逻辑只有一份，换存储不会换出第二套行为。
//
// 不 import 具体存储实现（`src/infrastructure/storage/**`）：
// SQLite 侧只吃 `exec` / `query`（可带 `transaction`），IDB 侧只吃 object store 的四个动作，
// 两侧都由装配层注入 —— 于是本文件能直接被裸 Node 加载并用假执行器断言 SQL 与参数。
// ─────────────────────────────────────────────────────────────────────────────

/** 表名进一处常量：改表名只改这里（本工作包不改 schema，只读用已登记的表）。 */
export const SESSION_MEMORY_TABLE = 'session_memory'

/** 与 `packages/infrastructure/src/storage/sqlite/dbSchema.ts` 的 `TABLE_SCHEMAS` 登记值一致 */
export const SESSION_MEMORY_SCHEMA_VERSION = 1

/** SQL 执行端口：注入式，不碰具体驱动。`transaction` 可选（无事务驱动就退化成顺序执行）。 */
export type SqlExecutorPort = {
  exec(sql: string, params?: readonly unknown[]): Promise<void>
  query<T>(sql: string, params?: readonly unknown[]): Promise<readonly T[]>
  transaction?<T>(work: () => Promise<T>): Promise<T>
}

/**
 * 旧 IDB `sessionMemory` store 的形态（键 = 复合主键 `[sessionId, key]`）。
 * `deleteSession` 按 sessionId 索引整批删，返回删掉的条数 —— 与 SQL 侧的 DELETE 语义对齐。
 */
export type IdbSessionMemoryStoreLike = {
  getAll(sessionId: string): Promise<readonly unknown[]>
  get(sessionId: string, key: string): Promise<unknown>
  put(row: unknown): Promise<void>
  delete(sessionId: string, key: string): Promise<void>
  deleteSession(sessionId: string): Promise<number>
}

export type ScopedMemoryDriver =
  | { readonly kind: 'sqlite'; readonly executor: SqlExecutorPort }
  | { readonly kind: 'idb'; readonly store: IdbSessionMemoryStoreLike }

/** `session_memory` 的一行（列名照 schema，不多不少）。 */
export type SessionMemoryRow = {
  readonly session_id: string
  readonly memory_key: string
  readonly content: string
  readonly derived_summary: string | null
  readonly updated_at: number
  readonly schema_version: number
}

export const toSessionMemoryRow = (entry: ScopedMemoryEntry): SessionMemoryRow => ({
  session_id: entry.sessionId,
  memory_key: entry.key,
  content: entry.content,
  derived_summary: entry.derivedSummary,
  updated_at: entry.updatedAtMs,
  schema_version: SESSION_MEMORY_SCHEMA_VERSION,
})

const fieldOf = (row: Record<string, unknown>, ...names: readonly string[]): unknown => {
  for (const name of names) {
    const value = row[name]
    if (value !== undefined) {
      return value
    }
  }
  return undefined
}

/** 可空文本列的严格读取：只认 string / null / undefined，别的类型一律报损坏。 */
const nullableText = (value: unknown, sessionId: SessionId): string | null => {
  if (value === undefined || value === null) {
    return null
  }
  if (typeof value !== 'string') {
    throw new MemoryError('derived-store-corrupt', `会话 ${sessionId} 的记忆行 derived_summary 类型不对`)
  }
  return value
}

/**
 * 行 → 记忆条目。**两种键名都认**（`session_id` 与 `sessionId`），这就是「两形态统一」的落点。
 * 任何一条读不出预期字段都抛 `derived-store-corrupt`（不猜、不返回空条目）：
 * 猜出来的记忆和不存在一样危险，而且事后无法区分「本来没有」与「读坏了」。
 * `sessionId` 对不上（串号）抛 `cross-session-entry` —— 这条是隐私边界，不是数据质量问题。
 */
export const fromSessionMemoryRow = (row: unknown, sessionId: SessionId): ScopedMemoryEntry => {
  const scope = requireSessionId(sessionId)
  if (typeof row !== 'object' || row === null) {
    throw new MemoryError('derived-store-corrupt', `会话 ${scope} 的记忆行不是对象`)
  }
  const source = row as Record<string, unknown>
  const rowSessionId = fieldOf(source, 'session_id', 'sessionId')
  const key = fieldOf(source, 'memory_key', 'memoryKey', 'key')
  const content = fieldOf(source, 'content', 'value')
  const derivedSummary = fieldOf(source, 'derived_summary', 'derivedSummary')
  const updatedAt = fieldOf(source, 'updated_at', 'updatedAtMs', 'updatedAt')
  if (typeof rowSessionId !== 'string' || typeof key !== 'string' || typeof content !== 'string') {
    throw new MemoryError('derived-store-corrupt', `会话 ${scope} 的记忆行缺少 session/memory_key/content`)
  }
  if (typeof updatedAt !== 'number' || !Number.isFinite(updatedAt)) {
    throw new MemoryError('derived-store-corrupt', `会话 ${scope} 的记忆行 updated_at 不是数字`)
  }
  if (rowSessionId !== scope) {
    throw new MemoryError(
      'cross-session-entry',
      `会话 ${scope} 的范围内读到了 ${rowSessionId} 的记忆（key=${key}）`
    )
  }
  return {
    sessionId: rowSessionId,
    key,
    content,
    derivedSummary: nullableText(derivedSummary, scope),
    updatedAtMs: updatedAt,
  }
}

const byOldestFirst = (left: ScopedMemoryEntry, right: ScopedMemoryEntry): number =>
  left.updatedAtMs - right.updatedAtMs || (left.key < right.key ? -1 : left.key > right.key ? 1 : 0)

const inScope = (sessionId: SessionId, entries: readonly ScopedMemoryEntry[]): readonly ScopedMemoryEntry[] => {
  assertEntriesInScope(sessionId, entries)
  return [...entries].sort(byOldestFirst)
}

const SELECT_COLUMNS =
  'session_id, memory_key, content, derived_summary, updated_at, schema_version'

/** SQLite 形态：一次事务里「删该会话全部 + 逐条写回」，不留半份记忆。 */
const createSqliteSessionMemoryStore = (executor: SqlExecutorPort): ScopedMemoryStorePort => ({
  readAll: async (sessionId) => {
    const scope = requireSessionId(sessionId)
    const rows = await executor.query<SessionMemoryRow>(
      `SELECT ${SELECT_COLUMNS} FROM ${SESSION_MEMORY_TABLE} WHERE session_id = ? ORDER BY updated_at ASC, memory_key ASC`,
      [scope]
    )
    return inScope(
      scope,
      rows.map((row) => fromSessionMemoryRow(row, scope))
    )
  },
  read: async (sessionId, key) => {
    const scope = requireSessionId(sessionId)
    const rows = await executor.query<SessionMemoryRow>(
      `SELECT ${SELECT_COLUMNS} FROM ${SESSION_MEMORY_TABLE} WHERE session_id = ? AND memory_key = ? LIMIT 1`,
      [scope, key]
    )
    const row = rows[0]
    return row === undefined ? undefined : fromSessionMemoryRow(row, scope)
  },
  writeAll: async (sessionId, entries) => {
    const scope = requireSessionId(sessionId)
    assertEntriesInScope(scope, entries)
    const write = async (): Promise<void> => {
      await executor.exec(`DELETE FROM ${SESSION_MEMORY_TABLE} WHERE session_id = ?`, [scope])
      for (const entry of entries) {
        const row = toSessionMemoryRow(entry)
        await executor.exec(
          `INSERT INTO ${SESSION_MEMORY_TABLE} (session_id, memory_key, content, derived_summary, updated_at, schema_version) VALUES (?, ?, ?, ?, ?, ?)`,
          [row.session_id, row.memory_key, row.content, row.derived_summary, row.updated_at, row.schema_version]
        )
      }
    }
    await (executor.transaction === undefined ? write() : executor.transaction(write))
  },
  dropSession: async (sessionId) => {
    const scope = requireSessionId(sessionId)
    const counted = await executor.query<{ n: number }>(
      `SELECT COUNT(*) AS n FROM ${SESSION_MEMORY_TABLE} WHERE session_id = ?`,
      [scope]
    )
    const dropped = Number(counted[0]?.n ?? 0)
    if (dropped === 0) {
      return 0
    }
    await executor.exec(`DELETE FROM ${SESSION_MEMORY_TABLE} WHERE session_id = ?`, [scope])
    return dropped
  },
})

/** IDB 形态：键是复合主键，所以「整份替换」= 删掉不再需要的 + 逐条 put，同样走同一套行编解码。 */
const createIdbSessionMemoryStore = (store: IdbSessionMemoryStoreLike): ScopedMemoryStorePort => ({
  readAll: async (sessionId) => {
    const scope = requireSessionId(sessionId)
    const rows = await store.getAll(scope)
    return inScope(
      scope,
      rows.map((row) => fromSessionMemoryRow(row, scope))
    )
  },
  read: async (sessionId, key) => {
    const scope = requireSessionId(sessionId)
    const row = await store.get(scope, key)
    return row === null || row === undefined ? undefined : fromSessionMemoryRow(row, scope)
  },
  writeAll: async (sessionId, entries) => {
    const scope = requireSessionId(sessionId)
    assertEntriesInScope(scope, entries)
    const wanted = new Set(entries.map((entry) => entry.key))
    for (const row of await store.getAll(scope)) {
      const existing = fromSessionMemoryRow(row, scope)
      if (!wanted.has(existing.key)) {
        await store.delete(scope, existing.key)
      }
    }
    for (const entry of entries) {
      await store.put(toSessionMemoryRow(entry))
    }
  },
  dropSession: async (sessionId) => store.deleteSession(requireSessionId(sessionId)),
})

/**
 * 统一入口：按驱动选薄适配器。返回的是**同一个端口**，
 * 所以「按会话隔离 / 容量淘汰 / 单条上限」的行为与存储形态无关。
 */
export const createScopedMemoryStore = (driver: ScopedMemoryDriver): ScopedMemoryStorePort =>
  driver.kind === 'sqlite'
    ? createSqliteSessionMemoryStore(driver.executor)
    : createIdbSessionMemoryStore(driver.store)
