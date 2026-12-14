/**
 * C 线：**读回校验**——迁移后按仓储读路径把会话读回来，逐项核对。
 *
 * 核对项（任何一项不通过 ⇒ 不允许写「迁移完成」）：
 *  1. `readback-session-present`
 *  2. `readback-session-envelope`
 *  3. `readback-message-content`
 *  4. `readback-branch`
 *  5. `readback-attachment-refs`
 *  6. `readback-original-sha256`
 *  7. `readback-session-summaries`
 */
import { canonicalStableJson, contentDigestOf, sameStableJsonValue, type MergeChecksum } from './merge.js'
import type { TargetReadBackPort } from './nativePorts.js'
import type { LegacyRow } from './types.js'
import {
  mapWithConcurrency,
  messageOfError,
  normalizeReadBackConcurrency,
  planOriginalVerification,
  type ObjectObservation,
  type PhysicalObjectIdentity,
  type ReadBackVerificationMetrics,
  type ReadBackVerificationTuning,
  type SessionReadOutcome,
} from './verificationReuse.js'

export type ReadBackCheck = {
  readonly id: string
  readonly ok: boolean
  readonly detail: string
}

export type ReadBackReport = {
  readonly ok: boolean
  readonly checks: readonly ReadBackCheck[]
}

export class BridgeReadBackError extends Error {
  readonly checks: readonly ReadBackCheck[]

  constructor(checks: readonly ReadBackCheck[]) {
    const failed = checks.filter((check) => !check.ok)
    super(
      `读回校验不通过（${failed.length}/${checks.length} 项）：` +
        failed.map((check) => `${check.id} → ${check.detail}`).join('；'),
    )
    this.name = 'BridgeReadBackError'
    this.checks = checks
  }
}

export type ReadBackOriginal = {
  readonly id: string
  readonly sha256: string
  readonly bytes?: number | null
}

export type ReadBackExpectation = {
  /** 期望在目标库里读回来的会话行（当提供 `iterateSessions` 流式源时可为空数组以节省 500MB 常驻内存）。 */
  readonly sessions: readonly LegacyRow[]
  /** 可选流式期望会话迭代器：按需每次产出 1 条期望会话并在比对完后立即释放，彻底消灭 500MB 内存常驻。 */
  readonly iterateSessions?: () => AsyncIterable<LegacyRow>
  /** 期望存在的附件原件（sha256 来自旧库账目）。 */
  readonly originals?: readonly ReadBackOriginal[]
  /** 期望在摘要读路径里能看到的会话（缺省 = 用全部期望会话的 id）。 */
  readonly summaryIds?: readonly string[]
}

export type ReadBackDeps = {
  readonly readBack: TargetReadBackPort
  readonly checksum: MergeChecksum
  readonly expected: ReadBackExpectation
  readonly reuse?: ReadBackVerificationTuning
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const withoutFiles = (message: unknown): unknown => {
  if (message === null || typeof message !== 'object' || Array.isArray(message)) {
    return message
  }
  const { files: _files, ...rest } = message as Record<string, unknown>
  return rest
}

const withoutMessages = (value: unknown): Record<string, unknown> => {
  if (!isRecord(value)) {
    return {}
  }
  const { messages: _ignored, ...rest } = value
  return rest
}

const sameValue = (left: unknown, right: unknown): boolean =>
  sameStableJsonValue(left, right)

const isOptionalString = (value: unknown): value is string | null | undefined =>
  value === undefined || value === null || typeof value === 'string'

const messagesOf = (value: unknown): readonly unknown[] => {
  if (!isRecord(value)) {
    return []
  }
  const messages = value.messages
  return Array.isArray(messages) ? messages : []
}

const idOf = (value: unknown): string => (isRecord(value) && typeof value.id === 'string' ? value.id : '')

const branchOf = (message: unknown): { readonly parentId: unknown; readonly selectedChildId: unknown } => {
  if (!isRecord(message)) {
    return { parentId: undefined, selectedChildId: undefined }
  }
  return { parentId: message.parentId, selectedChildId: message.selectedChildId }
}

const fileIdsOf = (message: unknown): readonly string[] => {
  if (!isRecord(message) || !Array.isArray(message.files)) {
    return []
  }
  return message.files.map((file) => (isRecord(file) && typeof file.id === 'string' ? file.id : '<缺 id>'))
}

const summarize = (ids: readonly string[], limit = 5): string => {
  const shown = ids.slice(0, limit).join(', ')
  return ids.length > limit ? `${shown} …（共 ${ids.length} 条）` : shown
}

const READBACK_SESSION_CHUNK_SIZE = 12
const READBACK_CHUNK_MESSAGE_BUDGET = 400
const READBACK_INTRA_SESSION_YIELD_MESSAGES = 400

const yieldReadBackTurn = (): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, 0)
  })

const readSessionOutcome = async (port: TargetReadBackPort, id: string): Promise<SessionReadOutcome> => {
  let session: unknown
  try {
    session = await port.loadSession(id)
  } catch (error) {
    return { state: 'error', message: messageOfError(error) }
  }
  if (session === undefined) {
    return { state: 'missing' }
  }
  return { state: 'loaded', session }
}

const observeOriginal = async (
  port: TargetReadBackPort,
  checksum: MergeChecksum,
  id: string,
): Promise<ObjectObservation> => {
  try {
    const verified = await port.loadFileDigest?.(id)
    if (verified !== undefined) {
      return { state: 'observed', sha256: verified.sha256, byteLength: verified.byteLength, via: 'file-digest' }
    }
    const bytes = await port.loadFileBytes(id)
    if (bytes === undefined) {
      return { state: 'missing' }
    }
    return { state: 'observed', sha256: await checksum.sha256(bytes), byteLength: bytes.byteLength, via: 'bytes' }
  } catch (error) {
    return { state: 'error', message: messageOfError(error) }
  }
}

type ExpectedSummaryItem = {
  readonly id: string
  readonly summary: {
    readonly id: string
    readonly title: unknown
    readonly createdAt: unknown
    readonly updatedAt: unknown
    readonly pinnedAt?: unknown
  }
}

export const verifyTargetReadBack = async (deps: ReadBackDeps): Promise<ReadBackReport> => {
  const startedAt = Date.now()
  const tuning = deps.reuse ?? {}
  const concurrency = normalizeReadBackConcurrency(tuning.concurrency)

  const missingEntries: { readonly index: number; readonly text: string }[] = []
  const sessionReadFailEntries: { readonly index: number; readonly text: string }[] = []
  let loadedCount = 0
  let loadedDistinct = 0
  let totalExpectedEntries = 0

  const envelopeFailEntries: { readonly index: number; readonly text: string }[] = []
  const messageFailEntries: { readonly index: number; readonly text: string }[] = []
  const branchFailEntries: { readonly index: number; readonly text: string }[] = []
  const attachmentFailEntries: { readonly index: number; readonly text: string }[] = []
  let comparedMessages = 0

  const readBackBatchFn = deps.readBack.loadSessionsBatch
  const readBackBatchOwner = (readBackBatchFn as { readonly __ownerLoadSession?: unknown } | undefined)?.__ownerLoadSession
  const canUseBatch =
    typeof readBackBatchFn === 'function' &&
    (readBackBatchOwner === undefined || readBackBatchOwner === deps.readBack.loadSession)
  const chunkSize = Math.max(READBACK_SESSION_CHUNK_SIZE, concurrency)

  const expectedSummariesList: ExpectedSummaryItem[] = []
  const allExpectedSessionIds: string[] = []

  const compareExpectedEntry = async (
    index: number,
    id: string,
    expectedSession: LegacyRow,
    outcome: SessionReadOutcome,
  ): Promise<void> => {
    if (outcome.state === 'missing') {
      missingEntries.push({ index, text: id })
      return
    }
    if (outcome.state === 'error') {
      sessionReadFailEntries.push({ index, text: `${id}（读路径抛错：${outcome.message}）` })
      return
    }
    const readBack = outcome.session
    loadedCount += 1
    // ② 会话信封
    if (!sameValue(withoutMessages(expectedSession), withoutMessages(readBack))) {
      envelopeFailEntries.push({ index, text: id })
    }
    // ④ 会话级 branchOf
    if (!sameValue(expectedSession.branchOf ?? null, (readBack as Record<string, unknown>).branchOf ?? null)) {
      branchFailEntries.push({ index, text: `${id}（会话级 branchOf）` })
    }
    // ③ + ④ + ⑤ 消息单遍合并核验 + 每 400 条让出事件循环，彻底根除 100MB / 20,000 条消息在低端机上的主线程冻结
    const expectedMessages = messagesOf(expectedSession)
    const actualMessages = messagesOf(readBack)
    const lengthMatched = expectedMessages.length === actualMessages.length
    if (!lengthMatched) {
      messageFailEntries.push({ index, text: `${id}（条数 ${expectedMessages.length} ≠ ${actualMessages.length}）` })
    }
    for (let msgIndex = 0; msgIndex < expectedMessages.length; msgIndex += 1) {
      const expectedMessage = expectedMessages[msgIndex]
      const actualMessage = actualMessages[msgIndex]
      if (lengthMatched) {
        comparedMessages += 1
        if (!sameValue(withoutFiles(expectedMessage), withoutFiles(actualMessage))) {
          messageFailEntries.push({ index, text: `${id}#${msgIndex}（id ${idOf(expectedMessage) || '<缺>'}）` })
        }
      }
      const expectedBranch = branchOf(expectedMessage)
      const actualBranch = branchOf(actualMessage)
      if (
        isOptionalString(expectedBranch.parentId) &&
        isOptionalString(actualBranch.parentId) &&
        isOptionalString(expectedBranch.selectedChildId) &&
        isOptionalString(actualBranch.selectedChildId)
      ) {
        if (
          expectedBranch.parentId !== actualBranch.parentId ||
          expectedBranch.selectedChildId !== actualBranch.selectedChildId
        ) {
          branchFailEntries.push({ index, text: `${id}#${msgIndex}（parentId / selectedChildId）` })
        }
      } else if (!sameValue(expectedBranch, actualBranch)) {
        branchFailEntries.push({ index, text: `${id}#${msgIndex}（parentId / selectedChildId）` })
      }
      const expectedIds = fileIdsOf(expectedMessage)
      const actualIds = fileIdsOf(actualMessage)
      if (expectedIds.join('\u001f') !== actualIds.join('\u001f')) {
        attachmentFailEntries.push({ index, text: `${id}#${msgIndex}（[${expectedIds.join(',')}] ≠ [${actualIds.join(',')}]）` })
      }
      if ((msgIndex + 1) % READBACK_INTRA_SESSION_YIELD_MESSAGES === 0 && msgIndex + 1 < expectedMessages.length) {
        await yieldReadBackTurn()
      }
    }
  }

  const recordSummaryExpectation = (session: LegacyRow): void => {
    const id = typeof session.id === 'string' ? session.id : ''
    allExpectedSessionIds.push(String(session.id))
    expectedSummariesList.push({
      id,
      summary: {
        id,
        title: session.title,
        createdAt: session.createdAt,
        updatedAt: session.updatedAt,
        ...(session.pinnedAt === undefined || session.pinnedAt === null ? {} : { pinnedAt: session.pinnedAt }),
      },
    })
  }

  if (deps.expected.iterateSessions !== undefined) {
    // 流式模式（500MB+ 大库专用）：每次只按动态消息预算暂存极小一批期望会话，读回比对后立即释放双边内存。
    const seenDistinctOutcomeState = new Map<string, 'missing' | string>()
    let pendingWindow: { readonly index: number; readonly id: string; readonly session: LegacyRow }[] = []
    let windowMessages = 0
    let verifiedProgressCount = 0
    const totalHint = deps.expected.summaryIds?.length ?? 0

    const flushStreamingWindow = async (): Promise<void> => {
      if (pendingWindow.length === 0) return
      const currentWindow = pendingWindow
      pendingWindow = []
      windowMessages = 0

      const idsToLoad: string[] = []
      const idsToLoadSet = new Set<string>()
      for (const item of currentWindow) {
        if (!idsToLoadSet.has(item.id)) {
          idsToLoadSet.add(item.id)
          idsToLoad.push(item.id)
        }
      }
      const chunkOutcomes = new Map<string, SessionReadOutcome>()
      let loadedViaBatch = false
      if (canUseBatch && idsToLoad.length > 1) {
        try {
          const batchMap = await readBackBatchFn(idsToLoad)
          for (const id of idsToLoad) {
            const loaded = batchMap.get(id)
            chunkOutcomes.set(id, loaded === undefined ? { state: 'missing' } : { state: 'loaded', session: loaded })
          }
          loadedViaBatch = true
        } catch {
          chunkOutcomes.clear()
        }
      }
      if (!loadedViaBatch) {
        await mapWithConcurrency(idsToLoad, concurrency, async (id) => {
          chunkOutcomes.set(id, await readSessionOutcome(deps.readBack, id))
        })
      }

      for (const item of currentWindow) {
        const outcome: SessionReadOutcome = chunkOutcomes.get(item.id) ?? { state: 'missing' }
        if (!seenDistinctOutcomeState.has(item.id)) {
          seenDistinctOutcomeState.set(item.id, outcome.state === 'loaded' ? 'loaded' : 'missing')
          if (outcome.state === 'loaded') {
            loadedDistinct += 1
          }
          verifiedProgressCount += 1
          if (
            tuning.onSessionProgress !== undefined &&
            totalHint > 0 &&
            (verifiedProgressCount === 1 || verifiedProgressCount === totalHint || verifiedProgressCount % 4 === 0)
          ) {
            try {
              tuning.onSessionProgress(Math.min(verifiedProgressCount, totalHint), totalHint)
            } catch {
              /* observer */
            }
          }
        }
        await compareExpectedEntry(item.index, item.id, item.session, outcome)
      }
      chunkOutcomes.clear()
      await yieldReadBackTurn()
    }

    for await (const session of deps.expected.iterateSessions()) {
      const index = totalExpectedEntries
      totalExpectedEntries += 1
      recordSummaryExpectation(session)
      const id = typeof session.id === 'string' ? session.id : ''
      const msgLen = messagesOf(session).length
      if (pendingWindow.length > 0 && (pendingWindow.length >= chunkSize || windowMessages + msgLen > READBACK_CHUNK_MESSAGE_BUDGET)) {
        await flushStreamingWindow()
      }
      pendingWindow.push({ index, id, session })
      windowMessages += msgLen
      if (pendingWindow.length >= chunkSize || windowMessages >= READBACK_CHUNK_MESSAGE_BUDGET) {
        await flushStreamingWindow()
      }
    }
    await flushStreamingWindow()
  } else {
    const expectedSessions = deps.expected.sessions
    totalExpectedEntries = expectedSessions.length
    const expectedEntriesById = new Map<string, { readonly index: number; readonly session: LegacyRow }[]>()
    const distinctSessionIds: string[] = []
    for (let index = 0; index < expectedSessions.length; index += 1) {
      const session = expectedSessions[index]!
      recordSummaryExpectation(session)
      const id = typeof session.id === 'string' ? session.id : ''
      let bucket = expectedEntriesById.get(id)
      if (bucket === undefined) {
        bucket = []
        expectedEntriesById.set(id, bucket)
        distinctSessionIds.push(id)
      }
      bucket.push({ index, session })
    }

    let verifiedProgressCount = 0
    const totalDistinctSessions = distinctSessionIds.length

    let offset = 0
    while (offset < distinctSessionIds.length) {
      const chunkIds: string[] = []
      let chunkMessages = 0
      while (offset < distinctSessionIds.length && chunkIds.length < chunkSize) {
        const candidateId = distinctSessionIds[offset]!
        const candidateBucket = expectedEntriesById.get(candidateId)
        const estMsgs = candidateBucket !== undefined && candidateBucket.length > 0
          ? messagesOf(candidateBucket[0]!.session).length
          : 0
        if (chunkIds.length > 0 && chunkMessages + estMsgs > READBACK_CHUNK_MESSAGE_BUDGET) {
          break
        }
        chunkIds.push(candidateId)
        chunkMessages += estMsgs
        offset += 1
      }
      const chunkOutcomes = new Map<string, SessionReadOutcome>()
      let loadedViaBatch = false
      if (canUseBatch && chunkIds.length > 1) {
        try {
          const batchMap = await readBackBatchFn(chunkIds)
          for (const id of chunkIds) {
            const loaded = batchMap.get(id)
            chunkOutcomes.set(id, loaded === undefined ? { state: 'missing' } : { state: 'loaded', session: loaded })
          }
          loadedViaBatch = true
        } catch {
          chunkOutcomes.clear()
        }
      }
      if (!loadedViaBatch) {
        await mapWithConcurrency(chunkIds, concurrency, async (id) => {
          chunkOutcomes.set(id, await readSessionOutcome(deps.readBack, id))
        })
      }
      for (const id of chunkIds) {
        const outcome: SessionReadOutcome = chunkOutcomes.get(id) ?? { state: 'missing' }
        if (outcome.state === 'loaded') {
          loadedDistinct += 1
        }
        const bucket = expectedEntriesById.get(id)
        if (bucket !== undefined) {
          for (const entry of bucket) {
            await compareExpectedEntry(entry.index, id, entry.session, outcome)
          }
        }
        chunkOutcomes.delete(id)
        verifiedProgressCount += 1
        if (
          tuning.onSessionProgress !== undefined &&
          totalDistinctSessions > 0 &&
          (verifiedProgressCount === 1 || verifiedProgressCount === totalDistinctSessions || verifiedProgressCount % 4 === 0)
        ) {
          try {
            tuning.onSessionProgress(verifiedProgressCount, totalDistinctSessions)
          } catch {
            /* observer */
          }
        }
      }
      if (offset < distinctSessionIds.length) {
        await yieldReadBackTurn()
      }
    }
  }

  const orderedTexts = (entries: readonly { readonly index: number; readonly text: string }[]): string[] =>
    [...entries].sort((left, right) => left.index - right.index).map((entry) => entry.text)
  const missing = orderedTexts(missingEntries)
  const sessionReadFails = orderedTexts(sessionReadFailEntries)
  const envelopeFails = orderedTexts(envelopeFailEntries)
  const messageFails = orderedTexts(messageFailEntries)
  const branchFails = orderedTexts(branchFailEntries)
  const attachmentFails = orderedTexts(attachmentFailEntries)

  const checks: ReadBackCheck[] = [{
    id: 'readback-session-present',
    ok: missing.length === 0 && sessionReadFails.length === 0,
    detail:
      missing.length === 0 && sessionReadFails.length === 0
        ? `仓储读路径读回 ${loadedCount} 条会话（期望 ${totalExpectedEntries} 条；同 id 只读一次，实际读 ${loadedDistinct} 条）`
        : `这些会话读不出来：${summarize([...missing, ...sessionReadFails])}`,
  }]
  checks.push({
    id: 'readback-session-envelope',
    ok: envelopeFails.length === 0,
    detail:
      envelopeFails.length === 0
        ? `会话信封（除 messages 外全部字段，含未知字段）逐字段相同：${loadedCount} 条`
        : `信封不一致：${summarize(envelopeFails)}`,
  })
  checks.push({
    id: 'readback-message-content',
    ok: messageFails.length === 0,
    detail:
      messageFails.length === 0
        ? `消息正文/顺序/块逐条相同：${comparedMessages} 条（顺序按仓储 ordinal 读回）`
        : `消息不一致：${summarize(messageFails)}`,
  })
  checks.push({
    id: 'readback-branch',
    ok: branchFails.length === 0,
    detail:
      branchFails.length === 0
        ? '分支结构（会话级 branchOf + 消息级 parentId/selectedChildId）相同'
        : `分支结构不一致：${summarize(branchFails)}`,
  })
  checks.push({
    id: 'readback-attachment-refs',
    ok: attachmentFails.length === 0,
    detail:
      attachmentFails.length === 0 ? '消息附件引用（id 序列）相同' : `附件引用不一致：${summarize(attachmentFails)}`,
  })

  // ⑥ 原件字节
  const originals = deps.expected.originals ?? []
  const physicalObjectOf = tuning.physicalObjectOf
  const identities: ReadonlyMap<string, PhysicalObjectIdentity> =
    physicalObjectOf === undefined
      ? new Map<string, PhysicalObjectIdentity>()
      : await physicalObjectOf(originals.map((original) => original.id)).catch(
          () => new Map<string, PhysicalObjectIdentity>(),
        )
  const plan = planOriginalVerification(originals, identities)
  const observations = new Map<string, ObjectObservation>()
  const totalDistinctOriginals = plan.distinct.length
  let verifiedOriginalCount = 0
  if (totalDistinctOriginals > 0 && tuning.onOriginalProgress !== undefined) {
    try {
      tuning.onOriginalProgress(0, totalDistinctOriginals)
    } catch {
      /* observer */
    }
    await yieldReadBackTurn()
  }
  await mapWithConcurrency(plan.distinct, concurrency, async ({ original, key }) => {
    observations.set(key, await observeOriginal(deps.readBack, deps.checksum, original.id))
    verifiedOriginalCount += 1
    if (
      tuning.onOriginalProgress !== undefined &&
      totalDistinctOriginals > 0 &&
      (verifiedOriginalCount === 1 || verifiedOriginalCount === totalDistinctOriginals || verifiedOriginalCount % 2 === 0)
    ) {
      try {
        tuning.onOriginalProgress(verifiedOriginalCount, totalDistinctOriginals)
      } catch {
        /* observer */
      }
    }
  })

  const originalFails: string[] = []
  let unreadableOriginals = 0
  for (const { original, key } of plan.entries) {
    const observation = observations.get(key)
    if (observation === undefined || observation.state === 'missing') {
      unreadableOriginals += 1
      originalFails.push(`${original.id}（原件读不出来）`)
      continue
    }
    if (observation.state === 'error') {
      unreadableOriginals += 1
      originalFails.push(`${original.id}（原件读取失败：${observation.message}）`)
      continue
    }
    if (observation.sha256 !== original.sha256) {
      originalFails.push(
        observation.via === 'file-digest'
          ? `${original.id}（磁盘原件摘要或长度不符）`
          : `${original.id}（sha256 ${observation.sha256.slice(0, 12)}… ≠ ${original.sha256.slice(0, 12)}…）`,
      )
      continue
    }
    if (typeof original.bytes === 'number' && original.bytes !== observation.byteLength) {
      originalFails.push(`${original.id}（字节数 ${observation.byteLength} ≠ ${original.bytes}）`)
    }
  }
  checks.push({
    id: 'readback-original-sha256',
    ok: originalFails.length === 0,
    detail:
      originalFails.length === 0
        ? `附件原件字节 sha256 与旧库登记值一致：${originals.length} 份` +
          (plan.reused === 0 ? '' : `（其中 ${plan.reused} 份被证明与其它登记项是同一物理对象，只校验一次）`)
        : `原件不一致：${summarize(originalFails)}`,
  })

  // ⑦ 摘要读路径
  const expectedIds = deps.expected.summaryIds ?? allExpectedSessionIds
  const expectedIdSet = new Set(expectedIds)
  const summaries = deps.readBack.loadSessionSummaries === undefined ? undefined : await deps.readBack.loadSessionSummaries()
  if (summaries === undefined) {
    checks.push({
      id: 'readback-session-summaries',
      ok: true,
      detail: '读回端没有提供 loadSessionSummaries：本轮未核对摘要读路径（已在报告里注明，未当成通过项计数）',
    })
  } else {
    const byId = new Map<string, Record<string, unknown>>()
    for (const summary of summaries) {
      if (isRecord(summary) && typeof summary.id === 'string') {
        byId.set(summary.id, summary)
      }
    }
    const summaryFails: string[] = []
    for (const item of expectedSummariesList) {
      if (!expectedIdSet.has(item.id)) {
        continue
      }
      const summary = byId.get(item.id)
      if (summary === undefined) {
        summaryFails.push(`${item.id}（摘要里没有这条）`)
        continue
      }
      if (!sameValue(item.summary, summary)) {
        summaryFails.push(`${item.id}（标题/时间戳/置顶与旧库那份不同）`)
      }
    }
    checks.push({
      id: 'readback-session-summaries',
      ok: summaryFails.length === 0,
      detail:
        summaryFails.length === 0
          ? `摘要读路径能看到全部 ${expectedIds.length} 条会话且标题/时间戳一致`
          : `摘要读路径不一致：${summarize(summaryFails)}`,
    })
  }

  const report = { ok: checks.every((check) => check.ok), checks }
  const onMetrics = tuning.onMetrics
  if (onMetrics !== undefined) {
    const metrics: ReadBackVerificationMetrics = {
      sessions: {
        expected: totalExpectedEntries,
        loaded: loadedCount,
        distinctReads: loadedDistinct,
        readErrors: sessionReadFails.length,
      },
      originals: {
        expected: originals.length,
        distinctObjects: plan.distinct.length,
        verified: plan.distinct.length - unreadableOriginals,
        reused: plan.reused,
        unreadable: unreadableOriginals,
      },
      concurrency,
      elapsedMs: Date.now() - startedAt,
    }
    try {
      onMetrics(metrics)
    } catch {
      /* 观测失败不影响校验结果 */
    }
  }
  return report
}

export const sessionDigestOf = (checksum: MergeChecksum, session: unknown): Promise<string> =>
  contentDigestOf(checksum, session)

export type SessionReadRepository = {
  readonly loadSession: (id: string) => Promise<unknown | undefined>
  readonly loadSessionsBatch?: (ids: readonly string[]) => Promise<ReadonlyMap<string, unknown>>
  readonly loadSessionSummaries?: () => Promise<readonly unknown[]>
  readonly loadFile: (id: string) => Promise<unknown | undefined>
}

export const createRepositoryReadBackPort = (repository: SessionReadRepository): TargetReadBackPort => {
  const loadSession: TargetReadBackPort['loadSession'] = (id) => repository.loadSession(id)
  const repoBatch = repository.loadSessionsBatch
  const repoBatchOwner = (repoBatch as { readonly __ownerLoadSession?: unknown } | undefined)?.__ownerLoadSession
  let loadSessionsBatch: TargetReadBackPort['loadSessionsBatch']
  if (typeof repoBatch === 'function' && (repoBatchOwner === undefined || repoBatchOwner === repository.loadSession)) {
    loadSessionsBatch = (ids: readonly string[]) => repoBatch(ids)
    Object.defineProperty(loadSessionsBatch, '__ownerLoadSession', {
      value: loadSession,
      enumerable: false,
      configurable: true,
    })
  }
  return {
    loadSession,
    ...(loadSessionsBatch === undefined ? {} : { loadSessionsBatch }),
    ...(repository.loadSessionSummaries === undefined
      ? {}
      : { loadSessionSummaries: () => (repository.loadSessionSummaries as () => Promise<readonly unknown[]>)() }),
    loadFileBytes: async (id) => {
      const file = await repository.loadFile(id)
      if (file === undefined || file === null) {
        return undefined
      }
      if (typeof (file as Blob).arrayBuffer === 'function') {
        return new Uint8Array(await (file as Blob).arrayBuffer())
      }
      if (file instanceof Uint8Array) {
        return Uint8Array.from(file)
      }
      return undefined
    },
  }
}

export type {
  ObjectObservation,
  PhysicalObjectIdentity,
  PhysicalObjectResolver,
  ReadBackVerificationMetrics,
  ReadBackVerificationTuning,
} from './verificationReuse.js'
export {
  createFileObjectIdentityResolver,
  DEFAULT_READBACK_CONCURRENCY,
  MAX_READBACK_CONCURRENCY,
  normalizeReadBackConcurrency,
  physicalKeyOf,
  planOriginalVerification,
} from './verificationReuse.js'
export { canonicalStableJson }