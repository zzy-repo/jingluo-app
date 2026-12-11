/**
 * 内存版 `CompactionStore` 测试替身 —— 供 `CompactionStorePort` 合同用例使用。
 *
 * 为什么在这个包（`@jingluo/testing`）：替身与生产代码同目录时，生产入口 `import` 一下就把
 * 内存实现拖进产物里（`MONO-NO-FAKE-IN-PROD` 把这条路封死）。所以 SQLite / IDB 的真实现留在
 * `@jingluo/infrastructure`，内存替身只住这里。
 *
 * 为什么**不**复用 `@jingluo/infrastructure/storage/compaction/shared.ts` 的行编解码：
 * 本包不得依赖基础设施包（替身不能把实现拖进测试进程，否则「测的是替身还是实现」说不清）。
 * 于是这里自带一份等价策略（作用域断言 / 只回 ready / 排序 / 回收口径），并用**同一个错误名**
 * （`CompactionStoreError`）与同一套 `code` 暴露失败 —— 合同用例断言的是 `name` + `code`，
 * 三端（SQLite / IDB / Fake）因此可以用逐字相同的一组断言。
 *
 * 口径与真实现逐字对齐（改动其中一端必须同时改三端，合同用例会红）：
 *   · 实例绑定一个 `scopeId`，入参 scope 不一致 → `cross-scope`；
 *   · 同名 `sessionId` 名下出现别的 scope 的记录 → `cross-scope`（抛错而不是过滤）；
 *   · `listBySession` 只回 `status='ready'`，按 `createdAt` 升序、同毫秒按 `epochId` 码点升序；
 *   · `markSuperseded` 只改状态不删记录（读口不再返回它）；
 *   · `dropBySession` 只删本作用域这一会话的记录，返回实际删除条数；
 *   · `deleteEpochs` 只删给定 epoch（空清单 → 0，不存在的 id 不计入），返回实际删除条数；
 *   · `listEvictable` 只给**非活跃会话**的 epoch id；
 *   · 写入口的形状校验与 `shared.ts` 的 `assertEpochShape` **同一套**
 *     （非空文本 / level / status / 非负整数 / `schemaVersion >= 1` / `coveredTurnIds` 与
 *     `summary` 的元素类型）—— 替身只校验 level 时，「真实现拒绝的载荷在替身里能存」，用例就骗人。
 */
import type { CompactionEpoch, CompactionStatus, CompactionStorePort } from '@jingluo/contracts/context'

export type FakeCompactionStoreErrorCode =
  | 'scope-required'
  | 'cross-scope'
  | 'corrupt-row'
  | 'indexeddb-unavailable'

/** 与真实现同名同 code 的错误（用例断言 `error.name === 'CompactionStoreError'`）。 */
export class FakeCompactionStoreError extends Error {
  readonly code: FakeCompactionStoreErrorCode

  constructor(code: FakeCompactionStoreErrorCode, detail: string) {
    super(`${code}: ${detail}`)
    this.name = 'CompactionStoreError'
    this.code = code
  }
}

export interface FakeCompactionStore extends CompactionStorePort {
  readonly scopeId: string
  /** `deleteEpochs` 由契约端口继承（与真实现同签名，三端同一套断言）。 */
  deleteEpochs(scopeId: string, sessionId: string, epochIds: readonly string[]): Promise<number>
  listEvictable(scopeId: string, activeSessionIds: readonly string[]): Promise<readonly string[]>
  /** 只读快照（含被 supersede 的记录）：断言「标状态 ≠ 删行」时用。 */
  snapshot(): readonly CompactionEpoch[]
}

/**
 * 共享后端：多个 scope 的实例挂在同一个后端上，才能复现「账号切换后旧作用域的派生行还在库里」。
 * 每个用例新建一个后端即可（不共享任何全局状态）。
 */
export type FakeCompactionBackend = {
  readonly records: Map<string, CompactionEpoch>
}

export const createFakeCompactionBackend = (): FakeCompactionBackend => ({ records: new Map() })

const keyOf = (epoch: CompactionEpoch): string =>
  `${epoch.scopeId}\u0000${epoch.sessionId}\u0000${epoch.epochId}`

/** 深拷贝：调用方改手里的对象不影响「库」里那份（与真实现读回全新对象同口径）。 */
const clone = (epoch: CompactionEpoch): CompactionEpoch =>
  JSON.parse(JSON.stringify(epoch)) as CompactionEpoch

const byOldest = (left: CompactionEpoch, right: CompactionEpoch): number => {
  if (left.createdAt !== right.createdAt) {
    return left.createdAt - right.createdAt
  }
  if (left.epochId === right.epochId) {
    return 0
  }
  return left.epochId < right.epochId ? -1 : 1
}

const STATUSES: readonly CompactionStatus[] = ['ready', 'superseded', 'invalidated']

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const corrupt = (detail: string): never => {
  throw new FakeCompactionStoreError('corrupt-row', `saveEpoch: ${detail}`)
}

const assertStringArray = (value: unknown, field: string): void => {
  if (!Array.isArray(value)) {
    return corrupt(`${field} 必须是字符串数组`)
  }
  for (const item of value as unknown[]) {
    if (typeof item !== 'string') {
      return corrupt(`${field} 必须是字符串数组（含非字符串元素）`)
    }
  }
}

const assertSummaryList = (summary: Record<string, unknown>, key: string): void => {
  const value = summary[key]
  if (!Array.isArray(value)) {
    return corrupt(`summary 缺 ${key} 数组`)
  }
  for (const item of value as unknown[]) {
    if (typeof item !== 'string') {
      return corrupt(`summary.${key} 必须是字符串数组`)
    }
  }
}

/** 结构化摘要的五个键：一个不缺、元素类型对（与 `shared.ts` 的 `asStructuredSummary` 同口径）。 */
const assertSummary = (value: unknown): void => {
  if (!isRecord(value)) {
    return corrupt('summary 必须是对象')
  }
  const entities = value['referencedEntities']
  if (!Array.isArray(entities)) {
    return corrupt('summary 缺 referencedEntities 数组')
  }
  for (const item of entities as unknown[]) {
    if (!isRecord(item)) {
      return corrupt('summary.referencedEntities 里有非对象元素')
    }
    const { id, label, note } = item
    if (typeof id !== 'string' || typeof label !== 'string' || typeof note !== 'string') {
      return corrupt('summary.referencedEntities 元素的 id/label/note 必须是字符串')
    }
  }
  for (const key of ['establishedFacts', 'timelineEvents', 'openThreads', 'styleConstraints']) {
    assertSummaryList(value, key)
  }
}

/**
 * 写入口的形状闸门 —— 与 `shared.ts` 的 `assertEpochShape` **同一套**。
 * 替身不能比真实现宽松：「真实现会拒绝的载荷在替身里能存」，会让上层单测全绿、真机才炸；
 * 三端一致性由合同用例（`c2-compaction-store-contract.test.mjs`）钉住。
 */
const assertEpochShape = (epoch: CompactionEpoch): void => {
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
      corrupt(`${field} 必须是非空字符串`)
    }
  }
  if (epoch.level !== 1 && epoch.level !== 2) {
    corrupt('level 只能是 1 或 2')
  }
  if (!STATUSES.includes(epoch.status)) {
    corrupt('status 不在值域（ready / superseded / invalidated）')
  }
  const numbers: readonly [string, number][] = [
    ['sourceTokensEst', epoch.sourceTokensEst],
    ['compressedTokensEst', epoch.compressedTokensEst],
    ['createdAt', epoch.createdAt],
  ]
  for (const [field, value] of numbers) {
    if (!Number.isInteger(value) || value < 0) {
      corrupt(`${field} 必须是非负整数`)
    }
  }
  // 与 DDL 的 `CHECK (schema_version >= 1)` 同口径：0 是「没有版本号的野数据」，不是合法的老版本。
  if (!Number.isInteger(epoch.schemaVersion) || epoch.schemaVersion < 1) {
    corrupt('schemaVersion 必须是 >= 1 的整数')
  }
  assertStringArray(epoch.coveredTurnIds, 'coveredTurnIds')
  assertSummary(epoch.summary)
}

const requireScope = (scopeId: unknown, who: string): string => {
  if (typeof scopeId !== 'string' || scopeId.trim() === '') {
    throw new FakeCompactionStoreError('scope-required', `${who} 必须指名 scopeId`)
  }
  return scopeId
}

export type FakeCompactionStoreOptions = {
  readonly scopeId: string
  /** 省略时自建一个后端（单实例用例）；需要跨 scope 复现时显式传同一个后端。 */
  readonly backend?: FakeCompactionBackend
}

/** 建一个绑定到某个账号作用域的内存版存储。 */
export const createFakeCompactionStore = (
  options: FakeCompactionStoreOptions,
): FakeCompactionStore => {
  const scopeId = requireScope(options.scopeId, 'createFakeCompactionStore')
  const backend = options.backend ?? createFakeCompactionBackend()

  const recordsForSession = (sessionId: string): readonly CompactionEpoch[] =>
    [...backend.records.values()].filter((epoch) => epoch.sessionId === sessionId)

  const ownedForSession = (sessionId: string): readonly CompactionEpoch[] => {
    const all = recordsForSession(sessionId)
    for (const epoch of all) {
      if (epoch.scopeId !== scopeId) {
        throw new FakeCompactionStoreError(
          'cross-scope',
          `会话 ${sessionId} 在 scope=${epoch.scopeId} 下已有压缩纪元，拒绝用 scope=${scopeId} 读写`,
        )
      }
    }
    return all
  }

  const assertScope = (requested: unknown, who: string): void => {
    if (requested !== scopeId) {
      throw new FakeCompactionStoreError(
        'cross-scope',
        `${who}: 入参 scope=${String(requested)} 与绑定 scope=${scopeId} 不一致`,
      )
    }
  }

  return {
    scopeId,

    async listBySession(requestedScopeId: string, sessionId: string) {
      assertScope(requestedScopeId, 'listBySession')
      return ownedForSession(sessionId)
        .filter((epoch) => epoch.status === 'ready')
        .sort(byOldest)
        .map(clone)
    },

    async saveEpoch(epoch: CompactionEpoch) {
      assertScope(epoch.scopeId, 'saveEpoch')
      ownedForSession(epoch.sessionId)
      assertEpochShape(epoch)
      backend.records.set(keyOf(epoch), clone(epoch))
    },

    async markSuperseded(
      requestedScopeId: string,
      sessionId: string,
      epochIds: readonly string[],
    ) {
      assertScope(requestedScopeId, 'markSuperseded')
      ownedForSession(sessionId)
      const wanted = new Set(epochIds)
      for (const epoch of recordsForSession(sessionId)) {
        if (epoch.scopeId === scopeId && wanted.has(epoch.epochId) && epoch.status !== 'superseded') {
          backend.records.set(keyOf(epoch), {
            ...clone(epoch),
            status: 'superseded' as CompactionStatus,
          })
        }
      }
    },

    async dropBySession(requestedScopeId: string, sessionId: string) {
      assertScope(requestedScopeId, 'dropBySession')
      const owned = ownedForSession(sessionId).filter((epoch) => epoch.scopeId === scopeId)
      for (const epoch of owned) {
        backend.records.delete(keyOf(epoch))
      }
      return owned.length
    },

    async deleteEpochs(
      requestedScopeId: string,
      sessionId: string,
      epochIds: readonly string[],
    ) {
      assertScope(requestedScopeId, 'deleteEpochs')
      // 空清单直接 0：与两端一致 —— 不读、不写、不产生任何副作用。
      if (epochIds.length === 0) {
        return 0
      }
      // 行级跨作用域断言：本会话在别的 scope 下有记录时抛错，而不是「删我一半边」。
      const owned = ownedForSession(sessionId).filter((epoch) => epoch.scopeId === scopeId)
      const wanted = new Set(epochIds)
      const targets = owned.filter((epoch) => wanted.has(epoch.epochId))
      for (const epoch of targets) {
        backend.records.delete(keyOf(epoch))
      }
      // 不存在的 id 不计入：S08 拿这份数字记回收账，空转算成「删掉了」就是假账。
      return targets.length
    },

    async listEvictable(requestedScopeId: string, activeSessionIds: readonly string[]) {
      assertScope(requestedScopeId, 'listEvictable')
      const active = new Set(activeSessionIds)
      return [...backend.records.values()]
        .filter((epoch) => epoch.scopeId === scopeId && !active.has(epoch.sessionId))
        .sort(byOldest)
        .map((epoch) => epoch.epochId)
    },

    snapshot() {
      return [...backend.records.values()].sort(byOldest).map(clone)
    },
  }
}
