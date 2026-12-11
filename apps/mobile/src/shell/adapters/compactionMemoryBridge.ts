/**
 * C4 / M5：用户纠偏指令 → **A 类显式记忆**（F11 `session_memory`）的真实落盘桥接。
 *
 * ## 为什么需要这一层
 *
 * `compactionCorrection.ts` 只定义了抽象端口 `ExplicitMemoryWritePort`（唯一一个 `writeUserSetting()`）
 * —— 这是对的：纠偏的语义是「把用户改写的条目升级成 A 类用户设定」，而「A 类怎么存」属于存储细节，
 * presentation 层不该知道表名。但端口总得有人实现，否则用户在折叠条里改的每一个字都只活在内存里。
 * 本文件就是那个实现：写进**现有** `session_memory` 表（`(session_id, memory_key)` 复合主键），
 * 不新建表、不加列、不动 schema。
 *
 * ## 六条口径（每条都对应一个真实的失效模式）
 *
 * 1. **只写 A 类，绝不写派生**：本文件里没有、也不许出现「写回派生纪元」的代码路径 ——
 *    没有整枚新建、没有标记失效、没有删除纪元，也没有引用派生那张表的名字（用例会剥掉注释后核对源码全文）。
 *    理由见 `compactionCorrection.ts` 的不变量 1：把用户原文写进派生数据，下次重建时会被模型输出无声抹掉，
 *    用户以为「我改的设定还在」，实际已经不在了。
 * 2. **作用域隔离**：写入与反查都必须先取**当前**活动 scope，并断言与指令上的 `scopeId` 逐字一致；
 *    不一致抛 `cross-scope`，**不做过滤**。过滤会把「串号」洗成「这个会话没有固化内容」，
 *    于是 M3 的 Pin 保护拿空集重建，把用户接管的段落原样覆盖掉。
 *    作用域在每次调用时现取（`readScopeId()`），不是构造时快照 —— 账号切换后立刻生效。
 * 3. **幂等**：同一 `idempotencyKey` 重复提交只写一行，且第二次连时钟都不读（见下节「记忆键」）。
 * 4. **pinned 必须能反查回来**：`pinnedKeys` / `pinnedSections` 整份进 `content` 的 JSON，
 *    由 `readPinnedFor()` 汇总吐给 M3；写入时还会用 `entries` **重算**这两个列表并与指令逐字比对，
 *    对不上就拒绝 —— 否则反查口交出去的 Pin 集合与用户真正写下的条目不是一回事，保护等于没做。
 * 5. **失败关闭**：写不进去就抛。`writeUserSetting()` 全程没有 try/catch ——
 *    任何一层 catch 都会把「没写进去」洗成「写成功了」，而用户接下来会拿这份不存在的记忆去聊天。
 *    用户以为自己改的设定保住了、实际没有，比直接报错恶劣得多。
 * 6. **可注入**：表怎么落（`SessionMemoryPinStorePort`）、时间取哪（`now`）、scope 从哪读
 *    （`readScopeId`）全部由构造参数给。本文件不 import expo / react-native / DOM，
 *    于是它能在裸 Node 里被单测直接加载（`tests/unit/c4-compaction-memory-bridge.test.mjs`）。
 *    时间不自己取：本文件零默认时钟、零随机。
 *
 * ## 记忆键与幂等（为什么不用新增列）
 *
 * `session_memory` 的主键是 `(session_id, memory_key)`，`memory_key` 是我们唯一能自由命名的一列，
 * 于是幂等键直接编进键名：`compaction-pin:v1:<idempotencyKey>`。同一枚指令重复提交 → 同一个键 →
 * 第二次读到已存在的那行 → **不写第二行、不刷新 `updated_at`、不读时钟**，直接返回。
 * 这正是 `CompactionCorrectionInstruction.idempotencyKey` 那句注释（「重复点击不会写两条记忆」）的落点，
 * 也避免了为幂等键新增一列（加列要动 schema 版本与迁移，而且那是别人的写域）。
 *
 * 若同一个幂等键带着**不同内容**再来（调用方 bug 或跨会话拼接），抛 `idempotency-conflict`：
 * 同一个键承载两种改写，只可能让用户「改了 A 却读回 B」。
 *
 * 与派生行 `derived:v1`（`memoryDeps.ts` 的 `DERIVED_MEMORY_KEY`）同表不同键前缀：
 * 派生侧只删自己那一个键（`DELETE ... WHERE memory_key = 'derived:v1'`），本文件也只写自己的前缀，
 * 两者互不覆盖 —— 这也正是**不能**用 `createSqlDerivedMemoryStore()` 来存固化的原因（见装配一节）。
 *
 * ## pinnedKeys / pinnedSections 存在哪
 *
 * 表里没有装得下它们的列，于是**整份进 `content` 的 JSON**，一行 = 一条固化记忆：
 * `{ kind, schemaVersion, scopeId, sessionId, branchPathHash, sourceEpochId, idempotencyKey,
 *    entries, pinnedKeys, pinnedSections, writtenAtMs }`。
 * `derived_summary` 写 `null`（这一行不是派生摘要），`schema_version` 用 `session_memory` 的登记值。
 * 反查口 `readPinnedFor(scopeId, sessionId)` 把该会话所有固化行汇总成一份快照交给 M3 的 Pin 保护。
 *
 * ## 装配（属 Wave 2 M6，本文件不接线）
 *
 * 接在 `apps/mobile/src/shell/adapters/productionAssembly.ts` 里
 * `const memory = createMobileMemoryDeps({ executor: { ... driver.prepare ... } })`（约 1025–1042 行）
 * **之后**。那段内联 `executor` 就是 `session_memory` 的 SQL 执行口（等价于 `createSqlExecutor(driver)`，
 * 见 `./sql.ts`），本文件要注入的正是同一个东西：
 *
 * ```ts
 * const memorySql: SqlExecutorPort = createSqlExecutor(driver) // 与 createMobileMemoryDeps 共用
 * const memory = createMobileMemoryDeps({ executor: memorySql, sessionStore, clock: { nowMs }, ids, now: nowMs })
 *
 * const compactionMemory = createCompactionMemoryBridge({
 *   store: createSqlSessionMemoryPinStore(memorySql), // 同一条真连接、同一张 session_memory
 *   readScopeId,                                      // 该文件已有：const readScopeId = () => accounts.readAccountId()（约 976 行）
 *   now: nowMs,                                       // 该文件已有：const nowMs = () => clock.now()（约 946 行）
 * })
 * ```
 *
 * 然后把 `compactionMemory` 当 `ExplicitMemoryWritePort` 交给 `submitCorrection(instruction, port)`；
 * M3 的 Pin 保护调 `compactionMemory.readPinnedFor(scopeId, sessionId)`。
 *
 * **不要**注入 `createSqlDerivedMemoryStore()`：它把 `memory_key` 写死成 `derived:v1`，`replace` / `drop`
 * 以「整份覆盖那一个键」为语义 —— 那是 B 类派生的槽，把用户原文写进去正是本切片要防的事。
 * **也不要**注入 `createScopedMemoryStore()`：它的 `writeAll()` 是 `DELETE FROM session_memory WHERE session_id = ?`
 * 之后整体重写，写一条固化就会顺手删掉该会话的派生行。
 */
// 为什么从同目录的本地副本取，而不是从仓库根的 features/memory 模块取：本文件属于 `apps/mobile` 包，
// 包内相对路径不许逃出包根（门禁 MONO-CROSS-PKG-REL，棘轮口径：既有债务冻结、新增一条就红）。
// 副本本身不是第二份无守护的真源 —— `tests/unit/c4-compaction-memory-bridge.test.mjs` 用
// 「源码字面量逐字相等 + 同批行样本行为逐字相等」两组断言钉住它与真源一致。只留副本不留守卫 = 埋漂移点。
import {
  SESSION_MEMORY_SCHEMA_VERSION,
  SESSION_MEMORY_TABLE,
  fromSessionMemoryRow,
  requireSessionId,
  type SessionMemoryRow,
  type SqlExecutorPort,
} from './compactionMemoryRow.js'
import { SUMMARY_SECTION_IDS, type SummarySectionId } from '@jingluo/contracts/context'
import {
  USER_MEMORY_TARGET,
  compactionEntryKey,
  type CompactionCorrectionEntry,
  type CompactionCorrectionInstruction,
  type ExplicitMemoryWritePort,
} from '../../presentation/chat/compactionCorrection.js'

// ─────────────────────────── 键空间与载荷 ───────────────────────────

/**
 * 固化记忆在 `session_memory.memory_key` 上的前缀（含结尾冒号，方便做前缀区间查询）。
 * 与派生行的 `derived:v1` 分属两个键空间：谁都不覆盖谁。
 */
export const COMPACTION_PIN_KEY_PREFIX = 'compaction-pin:v1:'

/** 载荷标识与版本：换了形状就换版本号，老数据要么读回原样、要么明确报损坏 */
export const PIN_PAYLOAD_KIND = 'compaction-user-pin'
export const PIN_PAYLOAD_SCHEMA_VERSION = 1

/** 一条纠偏指令在表里的记忆键 */
export const compactionPinMemoryKey = (idempotencyKey: string): string => {
  if (typeof idempotencyKey !== 'string' || idempotencyKey.trim() === '') {
    throw new CompactionMemoryBridgeError(
      'instruction-invalid',
      '纠偏指令必须带非空 idempotencyKey，否则「重复点击不写第二条」无从判定',
    )
  }
  return `${COMPACTION_PIN_KEY_PREFIX}${idempotencyKey}`
}

/** 落盘的一行 `content` 长什么样（`session_memory` 装不下 pinned 列，所以整份进 JSON） */
export interface CompactionPinPayload {
  readonly kind: typeof PIN_PAYLOAD_KIND
  readonly schemaVersion: number
  readonly scopeId: string
  readonly sessionId: string
  readonly branchPathHash: string
  readonly sourceEpochId: string
  readonly idempotencyKey: string
  readonly entries: readonly CompactionCorrectionEntry[]
  readonly pinnedKeys: readonly string[]
  readonly pinnedSections: readonly SummarySectionId[]
  /** 写入时刻（注入的 `now()`）：只做溯源，不参与幂等判定 */
  readonly writtenAtMs: number
}

/** 反查结果：这一刻这个会话被用户接管了什么（M3 的 Pin 保护就吃这个） */
export interface CompactionPinnedSnapshot {
  readonly scopeId: string
  readonly sessionId: string
  /** 逐条固化身份：`<section>:<text 的 32 位哈希>`，与 `isEntryPinned()` 同一口径 */
  readonly pinnedKeys: readonly string[]
  /** 整段接管：这些段落的派生内容一律不得覆盖用户设定 */
  readonly pinnedSections: readonly SummarySectionId[]
  /** 用户写下的原文条目（按 `memory_key` 升序，顺序确定：不排序就会让同一次读取飘） */
  readonly entries: readonly CompactionCorrectionEntry[]
}

// ─────────────────────────── 错误码 ───────────────────────────

/**
 * 为什么自建一个错误类而不是复用 `CompactionStoreError`：
 * 那个类在 `packages/infrastructure/src/storage/compaction/shared.ts`，**没有**出现在
 * `@jingluo/infrastructure` 的 exports 表里；跨包相对路径 import 又被包边界门禁
 * （`MONO-CROSS-PKG-REL`）禁止。所以照它的形状（`code` + `name`）本地复刻一份，
 * 用例断言的是 `code`，不靠 message 匹配 —— 字符串匹配的断言过一版就会漂。
 */
export type CompactionMemoryBridgeErrorCode =
  | 'scope-required'
  | 'cross-scope'
  | 'instruction-invalid'
  | 'idempotency-conflict'
  | 'clock-invalid'
  | 'corrupt-pin-row'

export class CompactionMemoryBridgeError extends Error {
  readonly code: CompactionMemoryBridgeErrorCode

  constructor(code: CompactionMemoryBridgeErrorCode, detail: string) {
    super(`${code}: ${detail}`)
    this.name = 'CompactionMemoryBridgeError'
    this.code = code
  }
}

// ─────────────────────────── 行仓储端口 ───────────────────────────

/**
 * `session_memory` 的**行级**端口（只认这一张表的三件事）。
 *
 * 为什么不直接吃 `ScopedMemoryStorePort`：那个端口的 `writeAll()` 语义是「整份替换该会话的记忆」，
 * 实现里先 `DELETE FROM session_memory WHERE session_id = ?` —— 写一条固化会顺手删掉同会话的
 * `derived:v1` 派生行。本端口只暴露「按键读一行 / 前缀取一段 / 按键 upsert 一行」，
 * 结构上就写不出「顺手删别人」这件事。
 */
export interface SessionMemoryPinStorePort {
  read(sessionId: string, memoryKey: string): Promise<SessionMemoryRow | undefined>
  listByPrefix(sessionId: string, keyPrefix: string): Promise<readonly SessionMemoryRow[]>
  /** 按 `(session_id, memory_key)` 主键 upsert（`INSERT OR REPLACE` 语义） */
  put(row: SessionMemoryRow): Promise<void>
  /** 可选：有事务就「查重 + 插入」一起提交，双击时不会各写一行 */
  transaction?<T>(work: () => Promise<T>): Promise<T>
}

/** 行集合：列名与顺序照 `session_memory` 的 DDL（行契约在 `./compactionMemoryRow.ts`，与真源对齐由守卫用例钉住） */
const PIN_ROW_COLUMNS = 'session_id, memory_key, content, derived_summary, updated_at, schema_version'

/**
 * 前缀区间的上界：把末位字符 +1（`'compaction-pin:v1:'` → `'compaction-pin:v1;'`）。
 * 用区间比较而不是 `LIKE`，是因为幂等键里可能出现 `%` / `_` —— LIKE 的转义规则在这里没有好处。
 */
const keyPrefixUpperBound = (keyPrefix: string): string => {
  const last = keyPrefix.slice(-1)
  return `${keyPrefix.slice(0, -1)}${String.fromCharCode(last.charCodeAt(0) + 1)}`
}

/**
 * 生产实现：把行端口落在**现有** `session_memory` 表上。
 * 注入的就是与 `features/memory` 同形状的那个 `SqlExecutorPort`（装配层由 `createSqlExecutor(driver)` 给出；
 * 本包内的副本是结构等价类型，所以装配层传真源那份返回值照样类型可赋值），
 * 所以固化行与派生行在**同一条连接、同一张表**里 —— 没有第二套存储。
 */
export const createSqlSessionMemoryPinStore = (executor: SqlExecutorPort): SessionMemoryPinStorePort => {
  const transactional = executor.transaction
  return {
    read: async (sessionId, memoryKey) => {
      const rows = await executor.query<SessionMemoryRow>(
        `SELECT ${PIN_ROW_COLUMNS} FROM ${SESSION_MEMORY_TABLE} WHERE session_id = ? AND memory_key = ? LIMIT 1`,
        [sessionId, memoryKey],
      )
      return rows[0]
    },
    listByPrefix: async (sessionId, keyPrefix) => {
      const rows = await executor.query<SessionMemoryRow>(
        `SELECT ${PIN_ROW_COLUMNS} FROM ${SESSION_MEMORY_TABLE} WHERE session_id = ? AND memory_key >= ? AND memory_key < ? ORDER BY memory_key ASC`,
        [sessionId, keyPrefix, keyPrefixUpperBound(keyPrefix)],
      )
      return rows
    },
    put: async (row) => {
      await executor.exec(
        `INSERT OR REPLACE INTO ${SESSION_MEMORY_TABLE} (${PIN_ROW_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?)`,
        [row.session_id, row.memory_key, row.content, row.derived_summary, row.updated_at, row.schema_version],
      )
    },
    ...(transactional === undefined
      ? {}
      : {
          transaction: <T,>(work: () => Promise<T>): Promise<T> => transactional(work),
        }),
  }
}

// ─────────────────────────── 指令归一化（校验 + 重算 pinned） ───────────────────────────

interface CanonicalInstruction {
  readonly scopeId: string
  readonly sessionId: string
  readonly branchPathHash: string
  readonly sourceEpochId: string
  readonly idempotencyKey: string
  readonly entries: readonly CompactionCorrectionEntry[]
  readonly pinnedKeys: readonly string[]
  readonly pinnedSections: readonly SummarySectionId[]
}

const invalid = (detail: string): never => {
  throw new CompactionMemoryBridgeError('instruction-invalid', detail)
}

const asRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null

const isSectionId = (value: unknown): value is SummarySectionId =>
  typeof value === 'string' && (SUMMARY_SECTION_IDS as readonly string[]).includes(value)

const requiredText = (source: Record<string, unknown>, field: string): string => {
  const value = source[field]
  if (typeof value !== 'string' || value.trim() === '') {
    return invalid(`${field} 必须是非空字符串（读到 ${typeof value === 'string' ? '空串' : typeof value}）`)
  }
  return value
}

const readCorrectionEntries = (value: unknown): readonly CompactionCorrectionEntry[] => {
  if (!Array.isArray(value) || value.length === 0) {
    return invalid('entries 必须是非空数组（空提交不该写进 A 类记忆）')
  }
  const entries: CompactionCorrectionEntry[] = []
  for (const item of value as readonly unknown[]) {
    const entry = asRecord(item)
    if (entry === null) {
      return invalid('entries 里有非对象元素')
    }
    if (!isSectionId(entry['section'])) {
      return invalid(`entries 里有未知段落 ${String(entry['section'])}`)
    }
    const text = entry['text']
    if (typeof text !== 'string' || text.trim() === '') {
      return invalid('entries 里有空文本（用户原文不能是空白）')
    }
    entries.push({ section: entry['section'], text })
  }
  return entries
}

const readDecodedStringArray = (
  value: unknown,
  field: string,
  parse: (detail: string) => never,
): readonly string[] => {
  if (!Array.isArray(value)) {
    return parse(`${field} 必须是字符串数组`)
  }
  const out: string[] = []
  for (const item of value as readonly unknown[]) {
    if (typeof item !== 'string') {
      return parse(`${field} 必须是字符串数组（含非字符串元素）`)
    }
    out.push(item)
  }
  return out
}

const sameStrings = (left: readonly string[], right: readonly string[]): boolean =>
  left.length === right.length && left.every((item, index) => item === right[index])

/**
 * 把指令归一化成「表里那一行的语义内容」。
 *
 * 关键动作：`pinnedKeys` / `pinnedSections` 一律**从 `entries` 重算**，再与指令上的两份逐字比对。
 * 因为它们不能是一份独立输入的元数据 —— 反查口（M3 的 Pin 保护）要靠它们决定「这段不许覆盖」，
 * 一旦指令上的 pinned 与 entries 对不上，保护落点就错了（少保护 = 用户设定被重建抹掉）。
 */
const canonicalize = (instruction: CompactionCorrectionInstruction): CanonicalInstruction => {
  const source = asRecord(instruction)
  if (source === null) {
    return invalid('指令不是对象')
  }
  if (source['kind'] !== 'upgrade-to-user-memory') {
    return invalid(`kind 只能是 upgrade-to-user-memory，读到 ${String(source['kind'])}`)
  }
  if (source['dataClass'] !== 'A') {
    return invalid(`dataClass 只能是 A，读到 ${String(source['dataClass'])}`)
  }
  if (source['target'] !== USER_MEMORY_TARGET) {
    return invalid(`target 只能是 ${USER_MEMORY_TARGET}，读到 ${String(source['target'])}`)
  }
  const entries = readCorrectionEntries(source['entries'])
  const pinnedKeys: string[] = []
  for (const entry of entries) {
    const key = compactionEntryKey(entry.section, entry.text)
    if (!pinnedKeys.includes(key)) {
      pinnedKeys.push(key)
    }
  }
  const pinnedSections: SummarySectionId[] = []
  for (const entry of entries) {
    if (!pinnedSections.includes(entry.section)) {
      pinnedSections.push(entry.section)
    }
  }
  const declaredKeys = readDecodedStringArray(source['pinnedKeys'], 'pinnedKeys', invalid)
  if (!sameStrings(declaredKeys, pinnedKeys)) {
    return invalid('pinnedKeys 与 entries 对不上：固化身份必须由 entries 重新算出来，否则 Pin 保护会落在错的条目上')
  }
  const declaredSections = readDecodedStringArray(source['pinnedSections'], 'pinnedSections', invalid)
  if (!sameStrings(declaredSections, pinnedSections)) {
    return invalid('pinnedSections 与 entries 对不上：接管段落必须由 entries 重新算出来，否则整段接管会漏')
  }
  return {
    scopeId: requiredText(source, 'scopeId'),
    sessionId: requiredText(source, 'sessionId'),
    branchPathHash: requiredText(source, 'branchPathHash'),
    sourceEpochId: requiredText(source, 'sourceEpochId'),
    idempotencyKey: requiredText(source, 'idempotencyKey'),
    entries,
    pinnedKeys,
    pinnedSections,
  }
}

/**
 * 幂等一致性指纹：只覆盖「用户真正写下了什么」（不含 `writtenAtMs`、不含派生出来的 pinned 列表）。
 * 同一个幂等键来两次，指纹相同才算「同一枚指令的重放」。
 */
const fingerprintOf = (shape: {
  readonly scopeId: string
  readonly sessionId: string
  readonly branchPathHash: string
  readonly sourceEpochId: string
  readonly entries: readonly CompactionCorrectionEntry[]
}): string =>
  JSON.stringify([
    shape.scopeId,
    shape.sessionId,
    shape.branchPathHash,
    shape.sourceEpochId,
    shape.entries.map((entry) => [entry.section, entry.text]),
  ])

// ─────────────────────────── 载荷读回 ───────────────────────────

const corrupt = (detail: string): never => {
  throw new CompactionMemoryBridgeError('corrupt-pin-row', detail)
}

const payloadText = (source: Record<string, unknown>, field: string): string => {
  const value = source[field]
  if (typeof value !== 'string' || value.trim() === '') {
    return corrupt(`${field} 必须是非空字符串`)
  }
  return value
}

const payloadSections = (source: Record<string, unknown>): readonly SummarySectionId[] => {
  const raw = readDecodedStringArray(source['pinnedSections'], 'pinnedSections', corrupt)
  for (const section of raw) {
    if (!isSectionId(section)) {
      return corrupt(`pinnedSections 里有未知段落 ${section}`)
    }
  }
  return raw as readonly SummarySectionId[]
}

/** 解析一行的 `content`。**任何一列不合规都抛错**：半个 Pin 集合比没有更危险（保护落点会错） */
const parsePinPayload = (raw: string, sessionId: string): CompactionPinPayload => {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return corrupt(`会话 ${sessionId} 的固化记忆不是合法 JSON`)
  }
  const source = asRecord(parsed)
  if (source === null) {
    return corrupt(`会话 ${sessionId} 的固化记忆不是对象`)
  }
  if (source['kind'] !== PIN_PAYLOAD_KIND) {
    return corrupt(`固化记忆 kind 只能是 ${PIN_PAYLOAD_KIND}，读到 ${String(source['kind'])}`)
  }
  if (source['schemaVersion'] !== PIN_PAYLOAD_SCHEMA_VERSION) {
    return corrupt(`固化记忆 schemaVersion 只能是 ${PIN_PAYLOAD_SCHEMA_VERSION}，读到 ${String(source['schemaVersion'])}`)
  }
  const writtenAtMs = source['writtenAtMs']
  if (typeof writtenAtMs !== 'number' || !Number.isInteger(writtenAtMs) || writtenAtMs < 0) {
    return corrupt('writtenAtMs 必须是非负整数')
  }
  return {
    kind: PIN_PAYLOAD_KIND,
    schemaVersion: PIN_PAYLOAD_SCHEMA_VERSION,
    scopeId: payloadText(source, 'scopeId'),
    sessionId: payloadText(source, 'sessionId'),
    branchPathHash: payloadText(source, 'branchPathHash'),
    sourceEpochId: payloadText(source, 'sourceEpochId'),
    idempotencyKey: payloadText(source, 'idempotencyKey'),
    entries: readCorrectionEntries(source['entries']),
    pinnedKeys: readDecodedStringArray(source['pinnedKeys'], 'pinnedKeys', corrupt),
    pinnedSections: payloadSections(source),
    writtenAtMs,
  }
}

// ─────────────────────────── 桥接本体 ───────────────────────────

/** 只读反查口：M3 的 Pin 保护在自动重建摘要前问一句「这一刻用户接管了什么」 */
export interface CompactionMemoryReader {
  readPinnedFor(scopeId: string, sessionId: string): Promise<CompactionPinnedSnapshot>
}

/** 写口 + 读口。`ExplicitMemoryWritePort` 那半边就是 presentation 层唯一认识的东西 */
export interface CompactionMemoryBridge extends ExplicitMemoryWritePort, CompactionMemoryReader {}

export interface CompactionMemoryBridgeInput {
  /** `session_memory` 的行仓储（生产：`createSqlSessionMemoryPinStore(createSqlExecutor(driver))`） */
  readonly store: SessionMemoryPinStorePort
  /** 当前活动 scope（生产：`productionAssembly` 已有的 `readScopeId`）。每次调用现取，切号后立刻生效 */
  readonly readScopeId: () => string
  /** 落盘时间戳（生产：`nowMs`）。必须注入 —— 本文件零默认时钟 */
  readonly now: () => number
}

export const createCompactionMemoryBridge = (input: CompactionMemoryBridgeInput): CompactionMemoryBridge => {
  const { store, now } = input

  /** 取当前活动 scope：拿不到就拒绝（A 类记忆没有「无作用域」这一档） */
  const boundScope = (who: string): string => {
    const scopeId = input.readScopeId()
    if (typeof scopeId !== 'string' || scopeId.trim() === '') {
      throw new CompactionMemoryBridgeError(
        'scope-required',
        `${who} 必须指名活动 scope（不允许无作用域读写 A 类记忆）`,
      )
    }
    return scopeId
  }

  /** 逐字比对：跨作用域一律拒绝，不降级成过滤（过滤 = 把串号洗成「这里没有固化内容」） */
  const assertBoundScope = (bound: string, requested: unknown, who: string): void => {
    if (requested !== bound) {
      throw new CompactionMemoryBridgeError(
        'cross-scope',
        `作用域越界：本桥接绑定 scope=${bound}，${who} 属于 scope=${String(requested)}（A 类记忆跨作用域一律拒绝，不做过滤）`,
      )
    }
  }

  const writeUserSetting = async (instruction: CompactionCorrectionInstruction): Promise<void> => {
    const bound = boundScope('writeUserSetting')
    const canonical = canonicalize(instruction)
    assertBoundScope(bound, canonical.scopeId, 'writeUserSetting 的入参 scopeId')
    const sessionId = requireSessionId(canonical.sessionId)
    const memoryKey = compactionPinMemoryKey(canonical.idempotencyKey)

    const write = async (): Promise<void> => {
      const existing = await store.read(sessionId, memoryKey)
      if (existing !== undefined) {
        // 幂等命中：同一个键已经写过。核对内容后**什么都不做** —— 不写第二行、不改 updated_at、不读时钟。
        const previous = parsePinPayload(fromSessionMemoryRow(existing, sessionId).content, sessionId)
        assertBoundScope(bound, previous.scopeId, `会话 ${sessionId} 已存在的固化记忆`)
        if (fingerprintOf(previous) !== fingerprintOf(canonical)) {
          throw new CompactionMemoryBridgeError(
            'idempotency-conflict',
            `幂等键 ${canonical.idempotencyKey} 已承载另一份内容：同一个键不许对应两种改写（会让用户改了 A 却读回 B）`,
          )
        }
        return
      }
      const writtenAtMs = now()
      if (!Number.isInteger(writtenAtMs) || writtenAtMs < 0) {
        throw new CompactionMemoryBridgeError(
          'clock-invalid',
          `注入的时间源返回 ${String(writtenAtMs)}，session_memory.updated_at 要求非负整数`,
        )
      }
      const payload: CompactionPinPayload = {
        kind: PIN_PAYLOAD_KIND,
        schemaVersion: PIN_PAYLOAD_SCHEMA_VERSION,
        scopeId: canonical.scopeId,
        sessionId,
        branchPathHash: canonical.branchPathHash,
        sourceEpochId: canonical.sourceEpochId,
        idempotencyKey: canonical.idempotencyKey,
        entries: canonical.entries,
        pinnedKeys: canonical.pinnedKeys,
        pinnedSections: canonical.pinnedSections,
        writtenAtMs,
      }
      await store.put({
        session_id: sessionId,
        memory_key: memoryKey,
        content: JSON.stringify(payload),
        derived_summary: null,
        updated_at: writtenAtMs,
        schema_version: SESSION_MEMORY_SCHEMA_VERSION,
      })
    }

    // 有事务就把「查重 + 插入」放进一次提交：双击时不会各写一行（无事务驱动退化成顺序执行，与 memoryDeps 同口径）
    await (store.transaction === undefined ? write() : store.transaction(write))
  }

  const readPinnedFor = async (scopeId: string, sessionId: string): Promise<CompactionPinnedSnapshot> => {
    const bound = boundScope('readPinnedFor')
    assertBoundScope(bound, scopeId, 'readPinnedFor 的入参 scopeId')
    const scope = requireSessionId(sessionId)
    const rows = await store.listByPrefix(scope, COMPACTION_PIN_KEY_PREFIX)
    const pinnedKeys: string[] = []
    const pinnedSections: SummarySectionId[] = []
    const entries: CompactionCorrectionEntry[] = []
    for (const row of rows) {
      // 行契约（缺列 / session 串号）走同目录的本地副本（./compactionMemoryRow.ts），严格度与真源逐字对齐
      const stored = fromSessionMemoryRow(row, scope)
      const payload = parsePinPayload(stored.content, scope)
      if (payload.sessionId !== scope || payload.scopeId !== bound) {
        throw new CompactionMemoryBridgeError(
          'cross-scope',
          `会话 ${scope} 的固化记忆里出现了 scope=${payload.scopeId} / session=${payload.sessionId} 的内容（key=${stored.key}）：串号必须显性失败`,
        )
      }
      for (const key of payload.pinnedKeys) {
        if (!pinnedKeys.includes(key)) {
          pinnedKeys.push(key)
        }
      }
      for (const section of payload.pinnedSections) {
        if (!pinnedSections.includes(section)) {
          pinnedSections.push(section)
        }
      }
      for (const entry of payload.entries) {
        entries.push(entry)
      }
    }
    return { scopeId: bound, sessionId: scope, pinnedKeys, pinnedSections, entries }
  }

  return { writeUserSetting, readPinnedFor }
}
