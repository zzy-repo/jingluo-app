/**
 * C 线：**合并后的** staging → 主库搬运（在 `targetApply` 外面套一层判定，不动它的写入契约）。
 */
import type { SqliteDriverPort } from '../../storage/sqlite/driver.js'
import {
  MergeConflictError,
  MergeShapeError,
  planAttachmentMerge,
  planSessionMerge,
  planSessionMergeFromStream,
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
  readonly scopeId?: string
  readonly preserveExisting?: boolean
  readonly stagedWitnessFingerprint?: string
  readonly objects?: TargetApplyDeps['objects']
  readonly stagedObjects?: NonNullable<TargetApplyDeps['stagedObjects']>
  readonly onSessionApplied?: TargetApplyDeps['onSessionApplied']
  /**
   * 500MB+ 大库流式搬运开关（默认 `false` 以保持直接调用本函数的单测同步拿到 `writtenSessions` / `expectedSessions` 数组）：
   * 开启且 `staging.iterateRows` 可用时，全程按单条会话流式判定、重映射、落主库与读回比对，
   * 彻底消除 `rows.sessions` / `writable` / `expectedSessions` 三份 500MB 全量会话对象树同时驻留内存。
   */
  readonly streamSessions?: boolean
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
  readonly tombstonesChecked: boolean
  readonly scopeErased: boolean
  readonly sessionDecisions: readonly SessionMergeDecision[]
  readonly attachmentDecisions: readonly AttachmentMergeDecision[]
}

export type MergedApplyResult = {
  readonly applied: TargetApplyResult
  readonly merge: MergeReport
  readonly writtenSessions: readonly LegacyRow[]
  readonly expectedSessions: readonly LegacyRow[]
  /** 流式模式下按需逐条重映射产出期望会话（单会话生命周期用完即弃）。 */
  readonly iterateExpectedSessions?: () => AsyncIterable<LegacyRow>
  /** 全部未墓碑期望会话的目标 id 列表（供读回摘要列表校验与进度总步数使用）。 */
  readonly expectedSummaryIds: readonly string[]
  readonly attachmentIdMap: ReadonlyMap<string, string>
  readonly originals: readonly { readonly id: string; readonly sha256: string; readonly bytes: number | null }[]
}

export type AppliedTargetInspection = {
  readonly complete: boolean
  readonly pending: readonly string[]
  readonly merge: MergeReport
  readonly expected: {
    readonly sessions: readonly LegacyRow[]
    readonly iterateSessions?: () => AsyncIterable<LegacyRow>
    readonly summaryIds?: readonly string[]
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
  readonly streamedSessions: boolean
  readonly rows: {
    readonly sessions: readonly LegacyRow[]
    readonly ledger: readonly LegacyRow[]
    readonly legacyAttachments: readonly LegacyRow[]
    readonly memory: readonly LegacyRow[]
  }
}

const canStreamSessions = (deps: MergedApplyDeps): boolean =>
  deps.streamSessions === true &&
  typeof deps.staging.iterateRows === 'function' &&
  typeof deps.staging.findRow === 'function'

const planMerge = async (deps: MergedApplyDeps): Promise<PlannedMerge> => {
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

  if (canStreamSessions(deps)) {
    const sessionPlan = await planSessionMergeFromStream({
      iterateSessions: () => deps.staging.iterateRows!(SESSIONS_TABLE),
      findSession: (id) => deps.staging.findRow!(SESSIONS_TABLE, id),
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
      streamedSessions: true,
      rows: { sessions: [], ledger, legacyAttachments, memory },
    }
  }

  const sessions = await readRows(deps.staging, SESSIONS_TABLE)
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
    streamedSessions: false,
    rows: { sessions, ledger, legacyAttachments, memory },
  }
}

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

const expectedSummaryIdsOf = (decisions: readonly SessionMergeDecision[]): string[] =>
  decisions.filter((d) => d.kind !== 'skip-tombstoned').map((d) => d.targetId)

const createStreamingSessionIterator = (
  staging: StagingPort,
  planned: PlannedMerge,
  includeKinds: ReadonlySet<SessionMergeDecision['kind']>,
): (() => AsyncIterable<LegacyRow>) => {
  const decisionBySourceId = new Map<string, SessionMergeDecision>()
  const orderedDecisions: SessionMergeDecision[] = []
  for (const d of planned.sessions.decisions) {
    if (includeKinds.has(d.kind)) {
      decisionBySourceId.set(d.sourceId, d)
      orderedDecisions.push(d)
    }
  }
  return async function* () {
    if (orderedDecisions.length === 0) return
    // `planSessionMergeFromStream` 的决策序列本就按 `staging.iterateRows` 顺序生成，
    // 直接走有界字节预算游标 `staging.iterateRows` 顺序扫描重映射，0 次逐行 `findRow` 点查且每次最多驻留 <= 2 MiB 会话。
    for await (const sourceRow of staging.iterateRows!(SESSIONS_TABLE)) {
      const sid = typeof sourceRow.id === 'string' ? sourceRow.id : ''
      const decision = decisionBySourceId.get(sid)
      if (decision === undefined) continue
      yield remapSessionRow(sourceRow, decision.targetId, planned.sessions.idMap, planned.attachments.idMap)
    }
  }
}

export const inspectAppliedTarget = async (deps: MergedApplyDeps): Promise<AppliedTargetInspection> => {
  const planned = await planMerge(deps)
  const pending: string[] = []
  for (const decision of planned.sessions.decisions) {
    if (decision.kind !== 'reuse' && decision.kind !== 'skip-tombstoned') {
      pending.push(decision.targetId)
    }
  }
  const summaryIds = expectedSummaryIdsOf(planned.sessions.decisions)
  const iterateExpected = planned.streamedSessions
    ? createStreamingSessionIterator(deps.staging, planned, new Set(['insert', 'reuse', 'copy']))
    : undefined
  return {
    complete: planned.scopeErased ? false : pending.length === 0,
    pending,
    expected: {
      sessions: planned.streamedSessions ? [] : expectedSessionsOf(planned),
      ...(iterateExpected === undefined ? {} : { iterateSessions: iterateExpected, summaryIds }),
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

const viewOf = (
  staging: StagingPort,
  rows: ReadonlyMap<string, readonly LegacyRow[]>,
  copyAliases: ReadonlyMap<string, string> = new Map(),
  streamingTables?: ReadonlyMap<string, { readonly count: number; readonly iterate: () => AsyncIterable<LegacyRow> }>,
): StagingPort => ({
  transaction: (work) => staging.transaction(work),
  count: async (table) => {
    const streamed = streamingTables?.get(table)
    if (streamed !== undefined) return streamed.count
    return (rows.get(table) ?? (await staging.readAll(table))).length
  },
  readAll: async (table) => {
    const streamed = streamingTables?.get(table)
    if (streamed !== undefined) {
      const collected: LegacyRow[] = []
      for await (const row of streamed.iterate()) {
        collected.push(row)
      }
      return collected
    }
    return rows.get(table) ?? staging.readAll(table)
  },
  iterateRows: async function* (table) {
    const streamed = streamingTables?.get(table)
    if (streamed !== undefined) {
      yield* streamed.iterate()
      return
    }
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

export const applyMergedStagedToTarget = async (deps: MergedApplyDeps): Promise<MergedApplyResult> => {
  const planned = await planMerge(deps)
  if ((deps.preserveExisting === true || deps.stagedObjects !== undefined) && (!planned.tombstonesChecked || planned.scopeErased)) {
    throw new Error('legacy-import-scope-unavailable')
  }
  const writableDecisions = planned.sessions.decisions.filter((d) => d.kind === 'insert' || d.kind === 'copy')
  const keptSessionIds = new Set<string>(writableDecisions.map((d) => d.targetId).filter((id) => id.length > 0))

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
    ...(planned.streamedSessions ? [] : [[SESSIONS_TABLE, planned.sessions.writable] as const]),
    [LEDGER_TABLE, planned.attachments.writableLedger],
    [LEGACY_ATTACHMENTS_TABLE, legacyAttachments],
    [LEGACY_MEMORY_TABLE, remapMemoryRows(planned.rows.memory, planned.sessions, keptSessionIds)],
  ])

  const streamingTables = planned.streamedSessions
    ? new Map([
        [
          SESSIONS_TABLE,
          {
            count: writableDecisions.length,
            iterate: createStreamingSessionIterator(deps.staging, planned, new Set(['insert', 'copy'])),
          },
        ],
      ])
    : undefined

  const copyAliases = new Map<string, string>()
  for (const [sourceId, targetId] of planned.attachments.idMap) {
    if (sourceId !== targetId) {
      copyAliases.set(targetId, sourceId)
    }
  }

  const stagedObjects = deps.stagedObjects
  const applied = await applyStagedToTarget({
    ...(deps.stagedWitnessFingerprint ? { stagedWitnessFingerprint: deps.stagedWitnessFingerprint } : {}),
    ...(deps.objects === undefined ? {} : { objects: deps.objects }),
    ...(stagedObjects ? { stagedObjects: {
      ...stagedObjects,
      logicalPathOf: (id: string) => stagedObjects.logicalPathOf(copyAliases.get(id) ?? id),
    } } : {}),
    driver: deps.driver,
    staging: viewOf(deps.staging, rows, copyAliases, streamingTables),
    checksum: deps.checksum,
    now: deps.now,
    ...(deps.preserveExisting === true ? { preserveExisting: true } : {}),
    ...(deps.onSessionApplied === undefined ? {} : { onSessionApplied: deps.onSessionApplied }),
  })

  const iterateExpectedSessions = planned.streamedSessions
    ? createStreamingSessionIterator(deps.staging, planned, new Set(['insert', 'reuse', 'copy']))
    : undefined

  return {
    applied,
    merge: reportOf({
      sessions: planned.sessions,
      attachments: planned.attachments,
      tombstonesChecked: planned.tombstonesChecked,
      scopeErased: planned.scopeErased,
    }),
    writtenSessions: planned.streamedSessions ? [] : planned.sessions.writable,
    expectedSessions: planned.streamedSessions ? [] : expectedSessionsOf(planned),
    ...(iterateExpectedSessions === undefined ? {} : { iterateExpectedSessions }),
    expectedSummaryIds: expectedSummaryIdsOf(planned.sessions.decisions),
    attachmentIdMap: planned.attachments.idMap,
    originals: originalRefsOf(planned.rows.ledger, planned.attachments.idMap),
  }
}

export { MergeConflictError, MergeShapeError }
export type { MergeChecksum, SessionMergeDecision, AttachmentMergeDecision }
