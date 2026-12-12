/**
 * C 线：**合并后的** staging → 主库搬运（在 `targetApply` 外面套一层判定，不动它的写入契约）。
 *
 * ## 为什么不是去改 `targetApply`
 *
 * `targetApply` 解决的是「重放不产生重复行」（按主键 upsert），它的前提是「目标库里那些 id 都是
 * 上一轮迁移自己写的」。原生宿主没有这个前提，需要的是「先读目标库现状、再决定这一行到底写不写」。
 * 两件事的方向不同：一个只管写、一个先读后决定。把判定塞进 `targetApply` 会让它同时承担两种语义，
 * 而它的原子性/幂等用例（`tests/unit/w17-lane1-bridge-apply.test.mjs`）本该继续按原样成立。
 *
 * ## 做法：给 `targetApply` 一个**改写过的 staging 视图**
 *
 * 判定结果不落到磁盘，而是变成一层 `StagingPort` 视图：
 *   · `sessions`   → 只留「要插入 / 要复制」的行（原 id 或副本 id），复用与墓碑的会话整条不出现；
 *   · `attachments`→ 复用已有原件的账目行去掉（别重写 `created_at`），冲突项改成副本 id；
 *   · `legacy_attachments` / `legacy_session_memory` → 跟着 id 重映射，指向被剔除会话的记忆行一并去掉
 *     （否则搬运端会因为「记忆指向不存在的会话」显式失败）。
 * `targetApply` 拿到的仍然是一个普通 `StagingPort`，它一个字都不用知道「合并」这回事。
 *
 * ## 空视图仍然要跑一遍 apply
 *
 * 全部会话都复用（第二次启动）时视图是空的，但**照样调用一次 `applyStagedToTarget`**：
 * 它在一个事务里写完 0 行就提交，这既证明了「主库可写」，也让「上一轮只写了会话、附件没写完」
 * 这类半截状态有机会被补齐（账目行仍在视图里）。
 */
import type { SqliteDriverPort } from '../../storage/sqlite/driver.js'
import {
  MergeConflictError,
  MergeShapeError,
  planAttachmentMerge,
  planSessionMerge,
  probeMapOf,
  remapSessionRow,
  type AttachmentMergeDecision,
  type AttachmentMergePlan,
  type MergeChecksum,
  type SessionMergeDecision,
  type SessionMergePlan,
} from './merge.js'
import type { TargetMergeProbePort } from './nativePorts.js'
import type { StagingPort } from './ports.js'
import { applyStagedToTarget, type TargetApplyDeps } from './targetApply.js'
import { STAGING_TABLES, type LegacyRow, type TargetApplyResult } from './types.js'

/** staging 表名常量（与 `types.ts` / `staging.ts` 同源，避免各处写字面量）。 */
const SESSIONS_TABLE = 'sessions'
const LEDGER_TABLE = STAGING_TABLES.attachments
const LEGACY_ATTACHMENTS_TABLE = 'legacy_attachments'
const LEGACY_MEMORY_TABLE = 'legacy_session_memory'

export type MergedApplyDeps = {
  readonly driver: SqliteDriverPort
  readonly staging: StagingPort
  readonly checksum: MergeChecksum
  readonly now: () => number
  readonly probe: TargetMergeProbePort
  /** 账号作用域：墓碑按 scope 读，没有它就不读墓碑（并在报告里标注）。 */
  readonly scopeId?: string
  /** Explicit live-library imports require valid scope and refuse racing inserts. */
  readonly preserveExisting?: boolean
  readonly stagedWitnessFingerprint?: string
  readonly stagedObjects?: NonNullable<TargetApplyDeps['stagedObjects']>
  readonly onSessionApplied?: TargetApplyDeps['onSessionApplied']
}

export type MergeReport = {
  readonly sessions: {
    readonly inserted: number
    readonly reused: number
    readonly copied: number
    readonly skippedTombstoned: number
  }
  readonly attachments: {
    readonly written: number
    readonly reused: number
    readonly copied: number
  }
  /** 是否真的查过墓碑（false = 调用方没给 scope / 没有墓碑后端，删除事实未参与判定）。 */
  readonly tombstonesChecked: boolean
  readonly scopeErased: boolean
  readonly sessionDecisions: readonly SessionMergeDecision[]
  readonly attachmentDecisions: readonly AttachmentMergeDecision[]
}

export type MergedApplyResult = {
  readonly applied: TargetApplyResult
  readonly merge: MergeReport
  /** 实际写进主库的会话行（已重映射）——读回校验的唯一基准。 */
  readonly writtenSessions: readonly LegacyRow[]
  /**
   * 读回校验的期望（**全部**未墓碑的旧会话，含被复用的那些）。
   *
   * 为什么不是「只验这一轮写进去的」：一轮里全是复用（重放/二次启动）时写入集合为空，
   * 空期望 → 各项校验全绿 → 一个连 `loadSession` 都读不出来的端口也能「通过」。
   * 校验的对象必须是「旧库这份数据现在在主库里读得到的样子」，不是「这一轮动了哪些行」。
   */
  readonly expectedSessions: readonly LegacyRow[]
  /** 附件 id 映射（冲突项）：消息里的引用已按它改过。 */
  readonly attachmentIdMap: ReadonlyMap<string, string>
  /**
   * 本轮之后**应当**在主库里读得到的原件（复用/写入/副本都在内），读回校验按它核 sha256。
   * 只列 `origin === 'original'` 且有 sha256 的账目行：`absent` 的旧账目本来就没有字节，
   * 把它列进来会让读回永远失败，那是伪失败，不是数据问题。
   */
  readonly originals: readonly { readonly id: string; readonly sha256: string; readonly bytes: number | null }[]
}

export type AppliedTargetInspection = {
  /** 旧库的每一条会话都已经在目标库里（原 id 或副本 id 上内容一致）⇒ 主库已提交。 */
  readonly complete: boolean
  /** 还没落地的目标 id（排障用；空 = 没有缺的）。 */
  readonly pending: readonly string[]
  readonly merge: MergeReport
  /**
   * 补「迁移完成」标记前要**重新读回校验**的那份期望（主库现状 vs 旧数据）。
   *
   * 只探「记录在不在、摘要像不像」还不够：摘要口径不比跨对象引用（分支父会话、附件 id），
   * 也不比原件字节。恢复路径同样必须逐项读回一次，否则「主库被别的写入改坏了」会被
   * 当成「已经迁完」直接盖章。
   */
  readonly expected: {
    readonly sessions: readonly LegacyRow[]
    readonly originals: readonly { readonly id: string; readonly sha256: string; readonly bytes: number | null }[]
  }
}

const reportOf = (input: {
  readonly sessions: SessionMergePlan
  readonly attachments: AttachmentMergePlan
  readonly tombstonesChecked: boolean
  readonly scopeErased: boolean
}): MergeReport => {
  const count = (kind: SessionMergeDecision['kind']): number =>
    input.sessions.decisions.filter((decision) => decision.kind === kind).length
  const attachmentCount = (kind: AttachmentMergeDecision['kind']): number =>
    input.attachments.decisions.filter((decision) => decision.kind === kind).length
  return {
    sessions: {
      inserted: count('insert'),
      reused: count('reuse'),
      copied: count('copy'),
      skippedTombstoned: count('skip-tombstoned'),
    },
    attachments: {
      written: attachmentCount('write'),
      reused: attachmentCount('reuse'),
      copied: attachmentCount('copy'),
    },
    tombstonesChecked: input.tombstonesChecked,
    scopeErased: input.scopeErased,
    sessionDecisions: input.sessions.decisions,
    attachmentDecisions: input.attachments.decisions,
  }
}

/** 读 staging 的几张表；表不存在（老 staging）按空处理 —— staging 是中间态，不是真相源。 */
const readRows = async (staging: StagingPort, table: string): Promise<readonly LegacyRow[]> => {
  try {
    return await staging.readAll(table)
  } catch {
    return []
  }
}

type PlannedMerge = {
  readonly sessions: SessionMergePlan
  readonly attachments: AttachmentMergePlan
  readonly tombstonesChecked: boolean
  readonly scopeErased: boolean
  readonly rows: {
    readonly sessions: readonly LegacyRow[]
    readonly ledger: readonly LegacyRow[]
    readonly legacyAttachments: readonly LegacyRow[]
    readonly memory: readonly LegacyRow[]
  }
}

/**
 * 读 staging + 探测目标库 → 判定结果（不写任何东西）。
 *
 * `applyMergedStagedToTarget` 与 `inspectAppliedTarget` 共用它：**判定只有一份实现**，
 * 否则「补标记时判定的规则」和「真正写入时判定的规则」会各自漂移，
 * 而漂移的表征是「补了完成标记，但主库里少一条会话」—— 最难发现的那种。
 */
const planMerge = async (deps: MergedApplyDeps): Promise<PlannedMerge> => {
  const sessions = await readRows(deps.staging, SESSIONS_TABLE)
  const ledger = await readRows(deps.staging, LEDGER_TABLE)
  const legacyAttachments = await readRows(deps.staging, LEGACY_ATTACHMENTS_TABLE)
  const memory = await readRows(deps.staging, LEGACY_MEMORY_TABLE)

  const canReadTombstones = deps.scopeId !== undefined && deps.probe.tombstonedSessions !== undefined
  const scopeErased =
    deps.scopeId !== undefined && deps.probe.scopeErased !== undefined ? await deps.probe.scopeErased(deps.scopeId) : false
  const tombstoned = canReadTombstones
    ? await (deps.probe.tombstonedSessions as (scopeId: string) => Promise<readonly string[]>)(
        deps.scopeId as string,
      )
    : []

  const attachments = await planAttachmentMerge({
    ledger,
    existingFiles: probeMapOf(deps.probe.existingFileDigests),
  })
  const sessionPlan = await planSessionMerge({
    sessions,
    existingSessions: deps.probe.existingSessions,
    tombstoned,
    checksum: deps.checksum,
    attachmentIdMap: attachments.idMap,
  })

  return {
    sessions: sessionPlan,
    attachments,
    tombstonesChecked: canReadTombstones,
    scopeErased,
    rows: { sessions, ledger, legacyAttachments, memory },
  }
}

/** 把「记忆行」跟着会话重映射：指向被剔除会话的一律去掉。 */
const remapMemoryRows = (rows: readonly LegacyRow[], plan: SessionMergePlan, keptSessionIds: ReadonlySet<string>): LegacyRow[] => {
  const out: LegacyRow[] = []
  for (const [index, row] of rows.entries()) {
    const rawId = row.id
    const id = typeof rawId === 'string' ? rawId : ''
    if (id.length === 0) {
      throw new MergeShapeError(`legacy_session_memory#${index} 缺少主键 id：无法判断它属于哪条会话`)
    }
    const at = id.indexOf(':')
    const sessionIdFromId = at > 0 ? id.slice(0, at) : ''
    const sessionId = typeof row.sessionId === 'string' && row.sessionId.length > 0 ? row.sessionId : sessionIdFromId
    if (sessionId.length === 0) {
      throw new MergeShapeError(
        `legacy_session_memory#${index}（${id}）既没有 sessionId 字段也不是 \`\${sessionId}:\${key}\` 形状：拒绝猜测归属`,
      )
    }
    const targetSessionId = plan.idMap.get(sessionId) ?? sessionId
    if (!keptSessionIds.has(targetSessionId)) {
      // 会话被复用（目标库已有）或已被墓碑删除：它的记忆不该由本轮写入。
      continue
    }
    const remapped: LegacyRow = { ...row, sessionId: targetSessionId }
    if (targetSessionId !== sessionId && sessionIdFromId === sessionId) {
      remapped.id = `${targetSessionId}:${id.slice(at + 1)}`
    }
    out.push(remapped)
  }
  return out
}

/**
 * 只读判定：旧库的会话是不是都已经在目标库里了。
 *
 * 用于「主库已提交、外部完成标记还没写就退出」的补救：**先查主库记录**，
 * 只要每一条都在且内容一致，就不许再导一遍（再导一遍会走 upsert 覆盖，
 * 把用户在崩溃与重启之间新建的改动写回旧版本内容）。
 */
export const inspectAppliedTarget = async (deps: MergedApplyDeps): Promise<AppliedTargetInspection> => {
  const planned = await planMerge(deps)
  const pending: string[] = []
  for (const decision of planned.sessions.decisions) {
    if (decision.kind !== 'reuse' && decision.kind !== 'skip-tombstoned') {
      pending.push(decision.targetId)
    }
  }
  return {
    complete: planned.scopeErased ? false : pending.length === 0,
    pending,
    expected: {
      sessions: expectedSessionsOf(planned),
      originals: originalRefsOf(planned.rows.ledger, planned.attachments.idMap),
    },
    merge: reportOf({
      sessions: planned.sessions,
      attachments: planned.attachments,
      tombstonesChecked: planned.tombstonesChecked,
      scopeErased: planned.scopeErased,
    }),
  }
}

/** 读回校验要核的原件清单：账目里「有原件」的那些，id 按合并结果重映射。 */
const originalRefsOf = (
  ledger: readonly LegacyRow[],
  idMap: ReadonlyMap<string, string>,
): { readonly id: string; readonly sha256: string; readonly bytes: number | null }[] => {
  const out: { id: string; sha256: string; bytes: number | null }[] = []
  for (const row of ledger) {
    if (row.origin !== 'original' || typeof row.sha256 !== 'string' || row.sha256.length === 0) {
      continue
    }
    const id = typeof row.id === 'string' ? row.id : ''
    if (id.length === 0) {
      continue
    }
    out.push({
      id: idMap.get(id) ?? id,
      sha256: row.sha256,
      bytes: typeof row.bytes === 'number' ? row.bytes : null,
    })
  }
  return out
}

/** 读回校验的期望会话：每条未墓碑的旧会话都按本次判定落到它的目标 id 上。 */
const expectedSessionsOf = (planned: PlannedMerge): LegacyRow[] => {
  const bySourceId = new Map(
    planned.rows.sessions.map((row) => [typeof row.id === 'string' ? row.id : '', row] as const),
  )
  const out: LegacyRow[] = []
  for (const decision of planned.sessions.decisions) {
    if (decision.kind === 'skip-tombstoned') {
      continue
    }
    const source = bySourceId.get(decision.sourceId)
    if (source === undefined) {
      continue
    }
    out.push(remapSessionRow(source, decision.targetId, planned.sessions.idMap, planned.attachments.idMap))
  }
  return out
}

/**
 * 包一层 `StagingPort` 视图：改写读回来的行，其余（事务/原始件/meta）转发。
 *
 * `copyAliases`（副本 id → 源 id）是必须的：冲突附件的账目行 id 是副本 id，而字节仍躺在
 * staging 的源 id 上。不建别名，搬运端按副本 id 去读字节就会读到「字节缺失」并让整轮失败
 * —— 表现是「用户有一个同名附件，迁移就再也跑不过」。
 */
const viewOf = (
  staging: StagingPort,
  rows: ReadonlyMap<string, readonly LegacyRow[]>,
  copyAliases: ReadonlyMap<string, string> = new Map(),
): StagingPort => ({
  transaction: (work) => staging.transaction(work),
  count: async (table) => (rows.get(table) ?? (await staging.readAll(table))).length,
  readAll: async (table) => rows.get(table) ?? staging.readAll(table),
  iterateRows: async function* (table) {
    const projected = rows.get(table)
    if (projected !== undefined) {
      yield* projected
    } else {
      yield* staging.iterateRows?.(table) ?? await staging.readAll(table)
    }
  },
  readOriginal: (fileId) => staging.readOriginal(copyAliases.get(fileId) ?? fileId),
  readMeta: (key) => staging.readMeta(key),
  close: () => staging.close(),
})

/**
 * 合并后搬运：判定 → 视图 → `applyStagedToTarget`（一个事务）。
 *
 * 返回的 `writtenSessions` 是读回校验的基准：**读回的是不是这一份**才算数，
 * 拿 staging 原始行去比会把「重映射错了」当成通过。
 */
export const applyMergedStagedToTarget = async (deps: MergedApplyDeps): Promise<MergedApplyResult> => {
  const planned = await planMerge(deps)
  if ((deps.preserveExisting === true || deps.stagedObjects !== undefined) && (!planned.tombstonesChecked || planned.scopeErased)) {
    throw new Error('legacy-import-scope-unavailable')
  }
  const keptSessionIds = new Set<string>(
    planned.sessions.writable.map((row) => (typeof row.id === 'string' ? row.id : '')).filter((id) => id.length > 0),
  )

  const reusedAttachmentIds = new Set(planned.attachments.reused)
  const legacyAttachments = planned.rows.legacyAttachments
    .filter((row) => {
      const id = typeof row.id === 'string' ? row.id : ''
      return !reusedAttachmentIds.has(id)
    })
    .map((row) => {
      const id = typeof row.id === 'string' ? row.id : ''
      const mapped = planned.attachments.idMap.get(id)
      return mapped === undefined || mapped === id ? row : { ...row, id: mapped }
    })

  const rows = new Map<string, readonly LegacyRow[]>([
    [SESSIONS_TABLE, planned.sessions.writable],
    [LEDGER_TABLE, planned.attachments.writableLedger],
    [LEGACY_ATTACHMENTS_TABLE, legacyAttachments],
    [LEGACY_MEMORY_TABLE, remapMemoryRows(planned.rows.memory, planned.sessions, keptSessionIds)],
  ])

  // 副本附件的账目行 id 是副本 id、字节在源 id 上 ⇒ 建「副本 id → 源 id」的别名给 staging 视图。
  const copyAliases = new Map<string, string>()
  for (const [sourceId, targetId] of planned.attachments.idMap) {
    if (sourceId !== targetId) {
      copyAliases.set(targetId, sourceId)
    }
  }

  const stagedObjects = deps.stagedObjects
  const applied = await applyStagedToTarget({
    ...(deps.stagedWitnessFingerprint ? { stagedWitnessFingerprint: deps.stagedWitnessFingerprint } : {}),
    ...(stagedObjects ? { stagedObjects: {
      ...stagedObjects,
      logicalPathOf: (id: string) => stagedObjects.logicalPathOf(copyAliases.get(id) ?? id),
    } } : {}),
    driver: deps.driver,
    staging: viewOf(deps.staging, rows, copyAliases),
    checksum: deps.checksum,
    now: deps.now,
    ...(deps.preserveExisting === true ? { preserveExisting: true } : {}),
    ...(deps.onSessionApplied === undefined ? {} : { onSessionApplied: deps.onSessionApplied }),
  })

  return {
    applied,
    merge: reportOf({
      sessions: planned.sessions,
      attachments: planned.attachments,
      tombstonesChecked: planned.tombstonesChecked,
      scopeErased: planned.scopeErased,
    }),
    writtenSessions: planned.sessions.writable,
    expectedSessions: expectedSessionsOf(planned),
    attachmentIdMap: planned.attachments.idMap,
    originals: originalRefsOf(planned.rows.ledger, planned.attachments.idMap),
  }
}

export { MergeConflictError, MergeShapeError }
export type { MergeChecksum, SessionMergeDecision, AttachmentMergeDecision }
