/**
 * `session_memory` 的行契约（表名 / schema 版本 / 行类型 / 行校验）在 `apps/mobile` 侧的**本地副本**。
 *
 * ## 为什么需要这一份
 *
 * 这张表的真源在仓库根的 `features/memory` 模块里（`infrastructure/derivedStore.ts` 定义常量与行编解码，
 * `domain/scope.ts` 定义 `requireSessionId`）。但 `apps/mobile` 是一个**包**：包内文件不允许用相对路径
 * 逃出包根去够仓库根的 `src/`（门禁 `MONO-CROSS-PKG-REL`，棘轮口径「新增越界请改代码，不要加豁免」）；
 * 把整个 `features/memory` 搬进 `packages/` 又会牵动大量调用点，超出本切片范围。
 * 于是只把桥接**真正用到的那一小块**本地化：表名、schema 版本、行类型、行校验函数、SQL 执行端口。
 *
 * ## 本地化 ≠ 复制粘贴埋漂移点
 *
 * 规则：任何本地副本都必须带一条「与真源一致」的守卫断言，否则它就是第二份无守护的真源。
 * 这里的守卫是 `tests/unit/c4-compaction-memory-bridge.test.mjs` 里的两组断言（改这份文件必须一起看）：
 *   1. **源码扫描**：本文件的 `SESSION_MEMORY_TABLE` 字面量与 `SESSION_MEMORY_SCHEMA_VERSION` 数值
 *      和真源逐字相等（正则分别从两边源码各抽一次再比，不是拿常量跟自己比）；
 *   2. **行为对齐**：同一批行样本分别喂给本文件与真源的 `fromSessionMemoryRow`，成功时逐字段相等，
 *      失败时 `name` / `code` / `message` 逐字相等 —— 证明本地实现没有放宽。
 *
 * ## 四条严格度口径（与真源一致，不许放宽）
 *
 * 1. **缺列即抛**：缺 `session_id` / `memory_key` / `content` / `updated_at` 一律 `derived-store-corrupt`，
 *    不猜、不补默认值 —— 猜出来的记忆和不存在一样危险，而且事后分不清「本来没有」与「读坏了」。
 * 2. **串号即抛**：行里的 `session_id` 与调用方点名的会话不一致 → `cross-session-entry`。
 *    这是隐私边界（A 会话的记忆被 B 会话读到），不是数据质量问题，必须显性失败而不是过滤掉。
 * 3. **空会话即抛**：`session-id-required`。没有会话就没有「按会话隔离」可言。
 * 4. **两种键名都认**：SQLite 的行是蛇形（`session_id`），旧 IDB 的行是驼峰（`sessionId`）。
 *    放宽成只认蛇形会让一条本来能读的行被报成损坏，所以这里与真源一样两种都认。
 */

// ─────────────────────────── 常量 ───────────────────────────

/**
 * 表名。
 * 为什么写死在这里：跨包相对 import 被门禁禁止（见文件头），本地化就必须落地成常量。
 * 守卫：`tests/unit/c4-compaction-memory-bridge.test.mjs` 断言本字面量与真源逐字相等。
 */
export const SESSION_MEMORY_TABLE = 'session_memory'

/**
 * `session_memory` 的登记 schema 版本。
 * 守卫同上：本数值与真源的 `SESSION_MEMORY_SCHEMA_VERSION` 必须逐字相等。
 */
export const SESSION_MEMORY_SCHEMA_VERSION = 1

// ─────────────────────────── 端口与行类型 ───────────────────────────

/**
 * SQL 执行端口：注入式，不碰具体驱动。`transaction` 可选（无事务驱动就退化成顺序执行）。
 * 与真源同名同形状 —— 是**结构等价副本**，所以装配层把 `createSqlExecutor(driver)` 的返回值
 * （真源那份 `SqlExecutorPort`）传进来照样类型可赋值，不需要调用方换类型。
 */
export type SqlExecutorPort = {
  exec(sql: string, params?: readonly unknown[]): Promise<void>
  query<T>(sql: string, params?: readonly unknown[]): Promise<readonly T[]>
  transaction?<T>(work: () => Promise<T>): Promise<T>
}

/** `session_memory` 的一行（列名照 schema，不多不少）。 */
export type SessionMemoryRow = {
  readonly session_id: string
  readonly memory_key: string
  readonly content: string
  readonly derived_summary: string | null
  readonly updated_at: number
  readonly schema_version: number
}

/** 行校验之后的**语义条目**（真源叫 `ScopedMemoryEntry`，字段一一对应，只是换了本包内的名字）。 */
export type SessionMemoryEntry = {
  readonly sessionId: string
  readonly key: string
  readonly content: string
  readonly derivedSummary: string | null
  readonly updatedAtMs: number
}

// ─────────────────────────── 错误 ───────────────────────────

export type SessionMemoryRowErrorCode =
  /** 没给会话 id（空串 / 全空白）：没有会话就没有「按会话隔离」可言 */
  | 'session-id-required'
  /** 行里出现了别的会话 = 串号（隐私边界，必须显性失败） */
  | 'cross-session-entry'
  /** 行的内容无法解析：不静默当成空（那会让下一轮把坏数据覆盖掉） */
  | 'derived-store-corrupt'

/**
 * 为什么自建错误类：真源抛的是仓库根 `features/memory` 的 `MemoryError`，而本包不能 import 它
 * （跨包相对 import）。于是照它的形状本地复刻一份 —— 与同文件 `CompactionMemoryBridgeError`
 * 复刻 `CompactionStoreError` 是同一套做法。
 *
 * `name` 逐字保留 `'MemoryError'`：本地化只换**实现**，不换对外可观测的错误身份。
 * 调用方或用例按 `error.name === 'MemoryError'` 判别时不至于静默失效；
 * 断言一律用 `code`，不靠 message 匹配（字符串匹配的断言过一版就会漂）。
 */
export class SessionMemoryRowError extends Error {
  readonly code: SessionMemoryRowErrorCode

  constructor(code: SessionMemoryRowErrorCode, message: string) {
    super(message)
    this.name = 'MemoryError'
    this.code = code
  }
}

// ─────────────────────────── 行校验 ───────────────────────────

/**
 * 会话 id 必须点名：空串 / 全空白 / 非字符串一律拒绝（fail-closed，不猜一个默认会话）。
 * 与真源 `requireSessionId` 同口径、同错误码。
 */
export const requireSessionId = (sessionId: string): string => {
  if (typeof sessionId !== 'string' || sessionId.trim() === '') {
    throw new SessionMemoryRowError('session-id-required', '记忆操作必须指名会话')
  }
  return sessionId
}

/** 依次试多个键名，取第一个非 undefined 的（同一条事实有两种拼写时不必先归一化整行） */
const fieldOf = (row: Record<string, unknown>, ...names: readonly string[]): unknown => {
  for (const name of names) {
    const value = row[name]
    if (value !== undefined) {
      return value
    }
  }
  return undefined
}

/** 可空文本列的严格读取：只认 string / null / undefined，别的类型一律报损坏（不放宽成 String(...)） */
const nullableText = (value: unknown, sessionId: string): string | null => {
  if (value === undefined || value === null) {
    return null
  }
  if (typeof value !== 'string') {
    throw new SessionMemoryRowError('derived-store-corrupt', `会话 ${sessionId} 的记忆行 derived_summary 类型不对`)
  }
  return value
}

/**
 * 行 → 语义条目。**两种键名都认**（`session_id` / `sessionId`），与真源一致。
 * 任何一条读不出预期字段都抛 `derived-store-corrupt`；`sessionId` 对不上抛 `cross-session-entry`。
 * 这两个错误的 message 与真源逐字相同 —— 守卫用例会拿同一批坏行分别喂两个实现做逐字比对。
 */
export const fromSessionMemoryRow = (row: unknown, sessionId: string): SessionMemoryEntry => {
  const scope = requireSessionId(sessionId)
  if (typeof row !== 'object' || row === null) {
    throw new SessionMemoryRowError('derived-store-corrupt', `会话 ${scope} 的记忆行不是对象`)
  }
  const source = row as Record<string, unknown>
  const rowSessionId = fieldOf(source, 'session_id', 'sessionId')
  const key = fieldOf(source, 'memory_key', 'memoryKey', 'key')
  const content = fieldOf(source, 'content', 'value')
  const derivedSummary = fieldOf(source, 'derived_summary', 'derivedSummary')
  const updatedAt = fieldOf(source, 'updated_at', 'updatedAtMs', 'updatedAt')
  if (typeof rowSessionId !== 'string' || typeof key !== 'string' || typeof content !== 'string') {
    throw new SessionMemoryRowError('derived-store-corrupt', `会话 ${scope} 的记忆行缺少 session/memory_key/content`)
  }
  if (typeof updatedAt !== 'number' || !Number.isFinite(updatedAt)) {
    throw new SessionMemoryRowError('derived-store-corrupt', `会话 ${scope} 的记忆行 updated_at 不是数字`)
  }
  if (rowSessionId !== scope) {
    throw new SessionMemoryRowError(
      'cross-session-entry',
      `会话 ${scope} 的范围内读到了 ${rowSessionId} 的记忆（key=${key}）`,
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
