/**
 * `session_compactions`（B 类派生：压缩纪元）的**行契约 + 编解码 + 作用域断言** —— 全仓唯一一份。
 *
 * 为什么单开一份而不是各实现各写一遍：SQLite 与 IDB 两个实现的行形状必须逐列一致，
 * 否则「同一枚 Epoch 写进两侧读回来的键/类型不一样」，上层装配就会在某一端做出不同判断
 * （C10 三方一致性用例踩过的正是这件事）。所以：
 *   · 列名、列序（`COMPACTION_ROW_COLUMNS`）、JSON 列的编码口径、坏行判定（`epochOfRow`）、
 *     排序口径（`compareCompactionEpochs`）都在这里，SQLite / IDB 两个实现只负责「怎么落盘」；
 *   · `packages/testing` 的 Fake **不** import 本文件（包依赖禁止替身反向依赖基础设施），
 *     它自带一份等价实现，三端一致性由合同用例（`tests/unit/c2-compaction-store-contract.test.mjs`）钉住。
 *
 * 三条硬口径（都是「宁可抛错也不许假装成功」的形态）：
 *  1. **每行强制 scope_id**：`scopeId` 为空直接 `scope-required`；写入行的 `scopeId` 与实例绑定的
 *     作用域不一致直接 `cross-scope` —— B 类派生数据没有「无作用域」这一档。
 *  2. **跨作用域读抛错而不是过滤**：`(scope_id, session_id)` 里 `session_id` 不是全局唯一的
 *     （它只保证账号内唯一），所以「这个 sessionId 在别的 scope 下有行」不是空结果，而是
 *     **作用域串了**。返回空数组等于把串号洗成「这个会话没压缩过」，下次会重算并覆盖 ——
 *     与 F11 `cross-session-entry` 同一条失败关闭口径。
 *  3. **坏行抛错而不是跳过**：解析失败 / 缺列 / level 越界 / status 不在值域，一律 `corrupt-row`。
 *     跳过坏行 = 少挂一枚纪元，用户看到的是「摘要凭空消失」。
 *
 * 时间不在这里取：`createdAt` 由调用方给（epoch 自带），本文件零时钟、零随机。
 */
import type {
  CompactionEpoch,
  CompactionStatus,
  CompactionStorePort,
  StructuredCompactionSummary,
} from '@jingluo/contracts/context'

/**
 * 表名。同时是`storage/sqlite/dbSchema.ts` 的 `TABLE_SCHEMAS` 登记名
 * （DDL 真源在根 schema —— 本包不认识「建库」这件事，只认识「表里的行长什么样」）。
 */
export const SESSION_COMPACTIONS_TABLE = 'session_compactions'

/** 本表独立的结构版本（方案 §七 C2：按 TABLE_SCHEMAS 独立 `schema_version = 1` 登记）。 */
export const SESSION_COMPACTIONS_SCHEMA_VERSION = 1

/** 行上允许出现的状态值（与 `CompactionEpoch.status` 逐字一致）。 */
export const COMPACTION_STATUSES: readonly CompactionStatus[] = ['ready', 'superseded', 'invalidated']

/**
 * 列名与列序 —— **SQLite 的 DDL、IDB 的对象、Fake 的键空间都以它为准**。
 * 列序进 `INSERT` 的位置参数，改动它等于改动绑定顺序，所以这里冻结成 `as const`。
 * JSON 列（`covered_turn_ids` / `summary`）只存「整份可往返的载荷」，不拆列：
 * 压缩摘要的形状会随 `algorithmVersion` 演进，拆成列等于每次算法升级都要迁移表结构。
 */
export const COMPACTION_ROW_COLUMNS = [
  'scope_id',
  'session_id',
  'epoch_id',
  'branch_path_hash',
  'covered_turn_ids',
  'start_message_id',
  'end_message_id',
  'level',
  'algorithm_version',
  'summary',
  'rendered_block',
  'source_tokens_est',
  'compressed_tokens_est',
  'status',
  'created_at',
  'schema_version',
] as const

export type CompactionColumn = (typeof COMPACTION_ROW_COLUMNS)[number]

/** 落盘值域：SQLite 端口没有 boolean/Date（见 `storage/sqlite/driver.ts`），IDB 侧保持同一口径。 */
export type CompactionRowValue = string | number

/** 一行（列齐全）。写路径用它绑定参数，IDB 直接把它当对象存。 */
export type CompactionRow = Readonly<Record<CompactionColumn, CompactionRowValue>>

/**
 * 存储失败分类。分成 code 而不是靠 message 匹配：用例要断言「哪一种失败」
 * （跨作用域 vs 坏行 vs 没作用域），字符串匹配的断言过一版就会漂。
 */
export type CompactionStoreErrorCode =
  | 'scope-required'
  | 'cross-scope'
  | 'corrupt-row'
  | 'indexeddb-unavailable'

export class CompactionStoreError extends Error {
  readonly code: CompactionStoreErrorCode

  constructor(code: CompactionStoreErrorCode, detail: string) {
    super(`${code}: ${detail}`)
    this.name = 'CompactionStoreError'
    this.code = code
  }
}

/**
 * 端口 + C2 的两个回收口：
 *   · `listEvictable`（S08 低空间回收的读口）；
 *   · `deleteEpochs` 由契约的 `CompactionStorePort` 继承而来（本接口不再抄一遍签名，避免两处漂移）。
 * 其余四个方法逐字来自方案 §4.2 的 `CompactionStorePort`。
 * `close()` 只出现在有连接生命周期的实现上（IDB），不在端口里 —— 端口是能力，不是资源管理。
 *
 * `deleteEpochs` 的三条口径（三端逐字一致，由合同用例钉住）：
 *   ① `scopeId` 必填且与实例绑定的作用域逐字一致，跨作用域一律 `cross-scope`（**不做静默过滤**）；
 *   ② `epochIds` 为空数组时**直接返回 0**：不下发 SQL / 不开事务 / 不写后端；
 *   ③ 只删本作用域本会话的行，返回**实际删除条数**（不存在的 id 不计入）。
 */
export interface CompactionStore extends CompactionStorePort {
  /**
   * 低空间回收（S08）：**只返回非活跃会话**的 epoch id，供上层按优先级清理派生数据。
   * 活跃会话（用户正在看的那个）一枚都不给：清掉它等于把正在读的上下文摘要抽走。
   * 返回顺序由 `createdAt`/`epochId` 决定（与 `listBySession` 同一口径），便于用例逐字断言。
   */
  listEvictable(scopeId: string, activeSessionIds: readonly string[]): Promise<readonly string[]>
}

const crossScopeMessage = (bound: string, other: string, detail: string): string =>
  `作用域越界：本实例绑定 scope=${bound}，${detail} 属于 scope=${other}（B 类派生数据跨作用域一律拒绝，不做过滤）`

/** `scopeId` 必填（空串 / 非字符串都算「没指名作用域」）。 */
export const requireScopeId = (scopeId: unknown, who: string): string => {
  if (typeof scopeId !== 'string' || scopeId.trim() === '') {
    throw new CompactionStoreError('scope-required', `${who} 必须指名 scopeId（不允许无作用域读写）`)
  }
  return scopeId
}

/** 调用方传进来的 `scopeId` 必须与实例绑定的作用域逐字一致。 */
export const assertBoundScope = (bound: string, requested: unknown, who: string): void => {
  if (requested !== bound) {
    throw new CompactionStoreError(
      'cross-scope',
      crossScopeMessage(bound, String(requested), `${who} 的入参 scopeId`),
    )
  }
}

/**
 * 行级作用域断言：同一个 `sessionId` 下出现了别的 scope 的行 → 抛错。
 * 这是「抛错而不是过滤」的落点：调用方拿到的是异常，不可能把它当成「这个会话没压缩过」。
 */
export const assertEpochsInScope = (
  bound: string,
  epochs: readonly CompactionEpoch[],
  sessionId: string,
): void => {
  for (const epoch of epochs) {
    if (epoch.scopeId !== bound) {
      throw new CompactionStoreError(
        'cross-scope',
        crossScopeMessage(bound, epoch.scopeId, `会话 ${sessionId} 已存在的压缩纪元`),
      )
    }
  }
}

const asRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null

/**
 * 坏行/坏字段的唯一出口。`where` 在读路径是列名、在写路径是字段名 —— 两种都按「表名.字段」同一形状报出，
 * 排错时不必再猜这条消息来自哪一端。
 */
const corrupt = (where: string, detail: string): never => {
  throw new CompactionStoreError('corrupt-row', `session_compactions.${where} ${detail}`)
}

const readText = (source: Record<string, unknown>, column: CompactionColumn): string => {
  const value = source[column]
  if (typeof value !== 'string' || value === '') {
    return corrupt(column, `必须是非空字符串，读到 ${typeof value === 'string' ? '空串' : typeof value}`)
  }
  return value
}

const readInt = (source: Record<string, unknown>, column: CompactionColumn): number => {
  const value = source[column]
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    return corrupt(column, `必须是非负整数，读到 ${String(value)}`)
  }
  return value
}

const parseJson = (source: Record<string, unknown>, column: CompactionColumn): unknown => {
  const raw = readText(source, column)
  try {
    return JSON.parse(raw)
  } catch {
    return corrupt(column, '不是合法 JSON')
  }
}

/**
 * 字符串数组的形状判定 —— 读路径（JSON 列）与写路径（Epoch 字段）**共用同一份**。
 * 为什么写路径也要校验：只在读的时候校验，等于允许非法数据先落盘、等下一次装配才炸；
 * 那时用户看到的是「摘要凭空消失」，而不是「这次写入被拒」。
 */
const asStringArray = (value: unknown, where: string): readonly string[] => {
  if (!Array.isArray(value)) {
    return corrupt(where, '必须是字符串数组')
  }
  const items: unknown[] = value
  for (const item of items) {
    if (typeof item !== 'string') {
      return corrupt(where, '必须是字符串数组（含非字符串元素）')
    }
  }
  return items as readonly string[]
}

const readStringArray = (source: Record<string, unknown>, column: CompactionColumn): readonly string[] =>
  asStringArray(parseJson(source, column), column)

/** 摘要里的四个「字符串数组」子项（`referencedEntities` 形状不同，单独校验）。 */
const asSummaryList = (source: Record<string, unknown>, key: string, where: string): readonly string[] => {
  const value = source[key]
  if (!Array.isArray(value)) {
    return corrupt(where, `缺 ${key} 数组`)
  }
  for (const item of value as unknown[]) {
    if (typeof item !== 'string') {
      return corrupt(where, `${key} 必须是字符串数组`)
    }
  }
  return value as readonly string[]
}

/**
 * 结构化摘要的形状判定 —— 读路径（`JSON.parse` 之后）与写路径（Epoch 对象）共用。
 * 返回**只含契约五个键**的全新对象：JSON 列里多出来的键不会被当成契约字段往外吐；
 * 写路径则借此确认「五个键一个不缺」（缺一个，上层装配时那段摘要就是空的）。
 */
const asStructuredSummary = (value: unknown, where: string): StructuredCompactionSummary => {
  const parsed = asRecord(value)
  if (parsed === null) {
    return corrupt(where, '必须是对象')
  }
  const entities = parsed['referencedEntities']
  if (!Array.isArray(entities)) {
    return corrupt(where, '缺 referencedEntities 数组')
  }
  const referenced: { id: string; label: string; note: string }[] = []
  for (const item of entities as unknown[]) {
    const entity = asRecord(item)
    if (entity === null) {
      return corrupt(where, 'referencedEntities 里有非对象元素')
    }
    const { id, label, note } = entity
    if (typeof id !== 'string' || typeof label !== 'string' || typeof note !== 'string') {
      return corrupt(where, 'referencedEntities 元素的 id/label/note 必须是字符串')
    }
    referenced.push({ id, label, note })
  }
  return {
    establishedFacts: asSummaryList(parsed, 'establishedFacts', where),
    timelineEvents: asSummaryList(parsed, 'timelineEvents', where),
    openThreads: asSummaryList(parsed, 'openThreads', where),
    referencedEntities: referenced,
    styleConstraints: asSummaryList(parsed, 'styleConstraints', where),
  }
}

const readSummary = (source: Record<string, unknown>): StructuredCompactionSummary =>
  asStructuredSummary(parseJson(source, 'summary'), 'summary')

/**
 * 写路径的形状闸门（`compactionRowOf` 的第一步就是它）：**写进去的必须合法**。
 *
 * 为什么校验放在写路径而不是只放在读路径：SQLite 有 CHECK、IDB 没有 CHECK —— 只在读的时候校验，
 * 两个后端的失败时机就不一样（一端写不进去、另一端写进去等下次装配才炸），三端就不再是同一套口径。
 *
 * `schemaVersion` 的下界是 **1**（契约的 `COMPACTION_SCHEMA_VERSION` 从 1 起）：0 不是「最老的合法版本」，
 * 而是「没有版本号的野数据」。根 DDL 写的就是 `CHECK (schema_version >= 1)`，这里必须同口径 ——
 * 否则写路径放行、落盘被 SQLite 拒，用户看到的是「有时能存有时不能」。
 */
export const assertEpochShape = (epoch: CompactionEpoch): void => {
  requireScopeId(epoch.scopeId, 'saveEpoch')
  const texts: readonly [string, string][] = [
    ['epochId', epoch.epochId],
    ['sessionId', epoch.sessionId],
    ['branchPathHash', epoch.branchPathHash],
    ['startMessageId', epoch.startMessageId],
    ['endMessageId', epoch.endMessageId],
    ['algorithmVersion', epoch.algorithmVersion],
    ['renderedBlock', epoch.renderedBlock],
  ]
  for (const [field, value] of texts) {
    if (typeof value !== 'string' || value === '') {
      throw new CompactionStoreError('corrupt-row', `saveEpoch: ${field} 必须是非空字符串`)
    }
  }
  if (epoch.level !== 1 && epoch.level !== 2) {
    throw new CompactionStoreError('corrupt-row', `saveEpoch: level 只能是 1 或 2，读到 ${String(epoch.level)}`)
  }
  if (!COMPACTION_STATUSES.includes(epoch.status)) {
    throw new CompactionStoreError('corrupt-row', `saveEpoch: status 不在值域，读到 ${String(epoch.status)}`)
  }
  const numbers: readonly [string, number][] = [
    ['sourceTokensEst', epoch.sourceTokensEst],
    ['compressedTokensEst', epoch.compressedTokensEst],
    ['createdAt', epoch.createdAt],
  ]
  for (const [field, value] of numbers) {
    if (!Number.isInteger(value) || value < 0) {
      throw new CompactionStoreError('corrupt-row', `saveEpoch: ${field} 必须是非负整数`)
    }
  }
  if (!Number.isInteger(epoch.schemaVersion) || epoch.schemaVersion < 1) {
    throw new CompactionStoreError(
      'corrupt-row',
      `saveEpoch: schemaVersion 必须是 >= 1 的整数（COMPACTION_SCHEMA_VERSION 从 1 起，0 是非法值），读到 ${String(epoch.schemaVersion)}`,
    )
  }
  // 内部元素类型同样在写路径校验：`coveredTurnIds` 的顺序进分支路径哈希、`summary` 的形状进渲染块，
  // 写进去一个「数组里混着数字」的载荷，读到它的那一天就是 corrupt-row。
  asStringArray(epoch.coveredTurnIds, 'coveredTurnIds')
  asStructuredSummary(epoch.summary, 'summary')
}

/**
 * Epoch → 行。JSON 列用 `JSON.stringify` 原样保留数组顺序（`coveredTurnIds` 的顺序就是
 * 分支路径哈希的输入，重排 = 换一枚纪元，所以绝不排序、绝不规范化空白）。
 */
export const compactionRowOf = (epoch: CompactionEpoch): CompactionRow => {
  assertEpochShape(epoch)
  return {
    scope_id: epoch.scopeId,
    session_id: epoch.sessionId,
    epoch_id: epoch.epochId,
    branch_path_hash: epoch.branchPathHash,
    covered_turn_ids: JSON.stringify(epoch.coveredTurnIds),
    start_message_id: epoch.startMessageId,
    end_message_id: epoch.endMessageId,
    level: epoch.level,
    algorithm_version: epoch.algorithmVersion,
    summary: JSON.stringify(epoch.summary),
    rendered_block: epoch.renderedBlock,
    source_tokens_est: epoch.sourceTokensEst,
    compressed_tokens_est: epoch.compressedTokensEst,
    status: epoch.status,
    created_at: epoch.createdAt,
    schema_version: epoch.schemaVersion,
  }
}

/** 行的位置参数（顺序 = `COMPACTION_ROW_COLUMNS`，与 SQLite `INSERT` 的 `?` 一一对应）。 */
export const compactionParamsOf = (row: CompactionRow): readonly CompactionRowValue[] =>
  COMPACTION_ROW_COLUMNS.map((column) => row[column])

/**
 * 行 → Epoch。**严格校验**：任何一列不合规都抛 `corrupt-row`（不返回「尽力而为的半条」）。
 * 返回的是全新对象（从 JSON 解析出来的），调用方改它不会影响库里的行。
 */
export const epochOfRow = (row: unknown): CompactionEpoch => {
  const source = asRecord(row)
  if (source === null) {
    return corrupt('*', '整行不是对象')
  }
  const level = readInt(source, 'level')
  if (level !== 1 && level !== 2) {
    return corrupt('level', `只能是 1 或 2，读到 ${String(level)}`)
  }
  const status = readText(source, 'status')
  if (!COMPACTION_STATUSES.includes(status as CompactionStatus)) {
    return corrupt('status', `不在值域（${COMPACTION_STATUSES.join(' / ')}），读到 ${status}`)
  }
  return {
    epochId: readText(source, 'epoch_id'),
    scopeId: readText(source, 'scope_id'),
    sessionId: readText(source, 'session_id'),
    branchPathHash: readText(source, 'branch_path_hash'),
    coveredTurnIds: readStringArray(source, 'covered_turn_ids'),
    startMessageId: readText(source, 'start_message_id'),
    endMessageId: readText(source, 'end_message_id'),
    level: level as 1 | 2,
    algorithmVersion: readText(source, 'algorithm_version'),
    summary: readSummary(source),
    renderedBlock: readText(source, 'rendered_block'),
    sourceTokensEst: readInt(source, 'source_tokens_est'),
    compressedTokensEst: readInt(source, 'compressed_tokens_est'),
    status: status as CompactionStatus,
    createdAt: readInt(source, 'created_at'),
    schemaVersion: readInt(source, 'schema_version'),
  }
}

/**
 * 稳定排序：`createdAt` 升序，同毫秒按 `epochId` 的**码点**升序（不用 localeCompare：
 * 它随运行环境的 ICU 变，同一份数据在两端会排出不同顺序 —— 用例要能逐字断言）。
 */
export const compareCompactionEpochs = (left: CompactionEpoch, right: CompactionEpoch): number => {
  if (left.createdAt !== right.createdAt) {
    return left.createdAt - right.createdAt
  }
  if (left.epochId === right.epochId) {
    return 0
  }
  return left.epochId < right.epochId ? -1 : 1
}

/**
 * 装载口径：只有 `status='ready'` 的纪元参与装配（方案 §6.1 第 1 步）。
 * 被 `markSuperseded` 顶掉的纪元**仍留在表里**（切回原分支可零成本复用），但不再出现在读口：
 * 上层拿不到它，就不可能把新一代的摘要和旧一代拼在一起。
 */
export const readyEpochs = (epochs: readonly CompactionEpoch[]): readonly CompactionEpoch[] =>
  epochs.filter((epoch) => epoch.status === 'ready').sort(compareCompactionEpochs)

/** S08 回收口径：`activeSessionIds` 之外的会话才可清（活跃会话一枚都不给）。 */
export const selectEvictableEpochIds = (
  epochs: readonly CompactionEpoch[],
  activeSessionIds: readonly string[],
): readonly string[] => {
  const active = new Set(activeSessionIds)
  return epochs
    .slice()
    .sort(compareCompactionEpochs)
    .filter((epoch) => !active.has(epoch.sessionId))
    .map((epoch) => epoch.epochId)
}
