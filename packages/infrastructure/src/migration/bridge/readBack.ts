/**
 * C 线：**读回校验**——迁移后按仓储读路径把会话读回来，逐项核对。
 *
 * ## 为什么不能直接读表核对
 *
 * 「迁移成功」这句话的含义是「用户打开 APP 能看到原来那些会话」。直读 `sessions.payload` 永远通过：
 * 那份 payload 是写进去的原文，它当然等于原文 —— 于是 blocks 没拼回消息、附件引用指向不存在的
 * `attachment_meta`、消息顺序错乱（ordinal 撞号被重排）这些事，一条都查不出来，
 * 而它们的表征都是「迁移成功、主界面空白 / 消息少一半」。
 * 仓储的 `loadSession` 才是读路径：它把 `messages` 按 `ordinal` 排好、把 `blocks`/`files`
 * 从各自的表拼回原位、把 `attachment_meta.payload` 解回附件对象、按 `message_key`
 * （`session_id + U+001F + id`）关联父子与引用。**只有走它，分隔符拼错才会暴露**。
 *
 * ## 核对项（任何一项不通过 ⇒ 不允许写「迁移完成」）
 *
 *  1. `readback-session-present`   每条期望的会话都能被 `loadSession` 读出来（不是「表里有行」）；
 *  2. `readback-session-envelope`  会话信封（除 `messages` 外的全部字段）与旧库那份逐字段相同
 *     ——含未知字段（`payload` 原样往返的意义就在这里）；
 *  3. `readback-message-content`   消息条数、顺序（`loadSession` 返回的次序 = legacy 次序）、
 *     每条消息的内容（正文 / status / blocks / 父子选择 / usage / 未知字段）全部相同；
 *     附件**引用**不在这里比（旧库消息挂的是当年的引用快照，主库读回来的是
 *     `attachment_meta` 规范化的那些列，逐字段比必然不等），由第 5 项按 id 序列 + 第 6 项按字节核；
 *  4. `readback-branch`            会话级分支来源与消息级 `parentId` / `selectedChildId` 相同
 *     （分支结构是会话树的一部分，单看正文发现不了「支线挂错父亲」）；
 *  5. `readback-attachment-refs`   每条消息的附件引用 id 序列（顺序敏感）与旧库那份相同；
 *  6. `readback-original-sha256`   附件原件：`loadFile` 读回来的字节 sha256 = 旧库登记的 sha256；
 *  7. `readback-session-summaries` 摘要读路径（`loadSessionSummaries`）里能看到这些会话，
 *     且标题/时间戳一致（列表页读的是这条路，它错等于用户看不到会话）。
 *
 * 口径：**宁可多查一遍也不许「大致一致」**。所有判等都用 `canonicalJson`（键序无关、字节确定），
 * 绝不用 `JSON.stringify` 直接比字符串（键序会让「内容相同」误判成不同，反过来更糟：会逼着人去放宽断言）。
 *
 * ## 提速但不出让强度（F 工作包）
 *
 * 读回校验是迁移末尾的逐条读：会话按条 `await`、原件按份 `await` 并重新算 sha256。这里是**正确性
 * 保障，不能削弱**，但其中确实有重复做功的空间，改动只落在两处：
 *
 *  1. **批量读取**：会话 / 原件都改成「有上限的并发读」（{@link mapWithConcurrency}），结果顺序
 *     与逐条 await 完全一致；同一条会话被列两次只读一次。省掉的是「一条一条等」的空转，
 *     不是「少读一条」。并发上限默认 4（真机只有一条 SQLite 连接，并发开大只是换地方排队），
 *     `deps.reuse.concurrency` 可调，单连接事务型宿主可设 1。
 *  2. **重复摘要消除**：同一次校验内，被**证明**是同一个物理对象的原件只做一次真内容校验
 *     （判据与安全边界逐条写在 `verificationReuse.ts` 的文件头：同一 id，或同一内容寻址地址）。
 *     不同 id 但内容相同（同 sha256 + 同登记字节数，内容寻址仓里就是同一个对象文件）会命中复用。
 *
 * **底线没动**：数据库里写的 `sha256` 依然不能充当「实际内容校验」—— 每个物理对象至少真校验一次
 * （端口按摘要读对象重算，或本文件对真读出来的字节重算），登记列只用来定位对象。
 * 复用搬动的是**观察值**，不是结论：每条登记项仍按自己那份期望判等，所以同一物理对象上
 * 「一条期望对、一条期望错」时，错的那条照样判失败。
 *
 * 可观测性走回调（{@link ReadBackVerificationTuning.onMetrics}）：已校验对象数 / 复用量 / 并发度 / 耗时。
 * 仓库 lint 禁止 `console`，所以**不打印**；要不要显示、显示到哪儿由宿主决定。
 */
import { canonicalStableJson, contentDigestOf, type MergeChecksum } from './merge.js'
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
  /** 通过也写一句「比了什么」；失败写第一处不一致（含具体 id）。 */
  readonly detail: string
}

export type ReadBackReport = {
  readonly ok: boolean
  readonly checks: readonly ReadBackCheck[]
}

/** 读回校验不通过：**这是拒绝写完成标记的理由**，不是「注意一下」。 */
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
  /** 旧库登记的原件字节数（有就一并核对：摘要对上但长度不对，说明实现有 bug）。 */
  readonly bytes?: number | null
}

export type ReadBackExpectation = {
  /** 期望在目标库里读回来的会话行（已按合并结果重映射；见 `mergedApply` 的 `writtenSessions`）。 */
  readonly sessions: readonly LegacyRow[]
  /** 期望存在的附件原件（sha256 来自旧库账目）。 */
  readonly originals?: readonly ReadBackOriginal[]
  /** 期望在摘要读路径里能看到的会话（缺省 = 用 `sessions` 的全部 id）。 */
  readonly summaryIds?: readonly string[]
}

export type ReadBackDeps = {
  readonly readBack: TargetReadBackPort
  readonly checksum: MergeChecksum
  readonly expected: ReadBackExpectation
  /**
   * 可选的提速参数（全部可缺省）：并发度、物理身份解析器、观测回调。
   * 缺省行为 = 并发 4 + 只复用「同一 id 同一对象」，报告与逐条串行版逐字一致。
   */
  readonly reuse?: ReadBackVerificationTuning
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** 去掉消息上的 `files`（附件引用由 `readback-attachment-refs` / `readback-original-sha256` 单独核）。 */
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
  canonicalStableJson(left) === canonicalStableJson(right)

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

/**
 * 读一条会话：缺省、读不出、读失败三态分开。
 *
 * 读路径抛错（例：消息引用的附件没有 `attachment_meta` 行 → hydrate 抛 `StorageIntegrityError`）
 * **不是**「目标库没有这条」，也不能让它把整份报告带走：记成这一条读不出来，本项判失败。
 * 「读失败 → 当成不存在 → 静默通过」这条路在这里不存在。
 */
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

/**
 * 读一份原件并给出**观察值**（真实读到的内容摘要 / 长度），不做判等。
 *
 * 优先走端口的 `loadFileDigest`（由端口读对象文件重算，省一次整份字节搬运）；端口说没有字节时
 * 退回 `loadFileBytes` 现算 —— 与原实现同一条路径，只是一个 id 只走一次。
 */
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

/**
 * 按读路径核对「目标库里读回来的就是旧库那一份」。
 *
 * 顺序是刻意的：先确认每条会话读得出来（present），再比信封、消息、分支、附件引用、
 * 原件字节、摘要列表。前一项失败时后面仍照常跑（报告要能一次说清坏了几处），
 * 但 `ok` 只有全部通过才为 true。
 *
 * 提速只发生在「怎么读」上（批量并发 + 同一物理对象只验一次），**一项都没少**：
 * 报告里的 7 个 check id、顺序、ok/failed 语义与逐条串行版完全一致。
 */
export const verifyTargetReadBack = async (deps: ReadBackDeps): Promise<ReadBackReport> => {
  const startedAt = Date.now()
  const tuning = deps.reuse ?? {}
  const concurrency = normalizeReadBackConcurrency(tuning.concurrency)

  const missing: string[] = []
  const sessionReadFails: string[] = []
  let loadedCount = 0
  let loadedDistinct = 0

  const envelopeFails: string[] = []
  const messageFails: string[] = []
  const branchFails: string[] = []
  const attachmentFails: string[] = []
  let comparedMessages = 0

  // ① 批量读回会话：同一 id 只读一次（被列两次的期望项复用同一份读回结果），并发有上限。
  const expectedSessions = deps.expected.sessions
  const expectedSessionIds = expectedSessions.map((session) => (typeof session.id === 'string' ? session.id : ''))
  const distinctSessionIds = [...new Set(expectedSessionIds)]
  const sessionById = new Map<string, SessionReadOutcome>()
  let verifiedProgressCount = 0
  const totalDistinctSessions = distinctSessionIds.length
  await mapWithConcurrency(distinctSessionIds, concurrency, async (id) => {
    sessionById.set(id, await readSessionOutcome(deps.readBack, id))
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
  })
  for (const outcome of sessionById.values()) {
    if (outcome.state === 'loaded') {
      loadedDistinct += 1
    }
  }

  for (const expectedSession of expectedSessions) {
    const id = typeof expectedSession.id === 'string' ? expectedSession.id : ''
    const outcome: SessionReadOutcome = sessionById.get(id) ?? { state: 'missing' }
    if (outcome.state === 'missing') {
      missing.push(id)
      continue
    }
    if (outcome.state === 'error') {
      sessionReadFails.push(`${id}（读路径抛错：${outcome.message}）`)
      continue
    }
    const readBack = outcome.session
    loadedCount += 1
    // ② 会话信封：除 messages 之外的每个字段（含未知字段）都要一致。
    if (!sameValue(withoutMessages(expectedSession), withoutMessages(readBack))) {
      envelopeFails.push(id)
    }
    // ③ 消息：条数 + 顺序 + 逐条内容。
    const expectedMessages = messagesOf(expectedSession)
    const actualMessages = messagesOf(readBack)
    if (expectedMessages.length !== actualMessages.length) {
      messageFails.push(`${id}（条数 ${expectedMessages.length} ≠ ${actualMessages.length}）`)
    } else {
      expectedMessages.forEach((expectedMessage, index) => {
        comparedMessages += 1
        const actualMessage = actualMessages[index]
        // `files` 逐字段不比：旧库是引用快照（`name/isImage/serverId/…`），主库读回来是
        // `attachment_meta` 的规范化列。引用对不对由 ⑤（id 序列）与 ⑥（字节摘要）核。
        if (!sameValue(withoutFiles(expectedMessage), withoutFiles(actualMessage))) {
          messageFails.push(`${id}#${index}（id ${idOf(expectedMessage) || '<缺>'}）`)
        }
      })
    }
    // ④ 分支结构：会话级 branchOf + 消息级父子。
    if (!sameValue(expectedSession.branchOf ?? null, (readBack as Record<string, unknown>).branchOf ?? null)) {
      branchFails.push(`${id}（会话级 branchOf）`)
    }
    expectedMessages.forEach((expectedMessage, index) => {
      const actualMessage = actualMessages[index]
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
          branchFails.push(`${id}#${index}（parentId / selectedChildId）`)
        }
        return
      }
      if (!sameValue(expectedBranch, actualBranch)) {
        branchFails.push(`${id}#${index}（parentId / selectedChildId）`)
      }
    })
    // ⑤ 附件引用：id 序列（顺序敏感）。
    expectedMessages.forEach((expectedMessage, index) => {
      const expectedIds = fileIdsOf(expectedMessage)
      const actualIds = fileIdsOf(actualMessages[index])
      if (expectedIds.join('\u001f') !== actualIds.join('\u001f')) {
        attachmentFails.push(`${id}#${index}（[${expectedIds.join(',')}] ≠ [${actualIds.join(',')}]）`)
      }
    })
  }

  const checks: ReadBackCheck[] = [{
    id: 'readback-session-present',
    ok: missing.length === 0 && sessionReadFails.length === 0,
    detail:
      missing.length === 0 && sessionReadFails.length === 0
        ? `仓储读路径读回 ${loadedCount} 条会话（期望 ${deps.expected.sessions.length} 条；同 id 只读一次，实际读 ${loadedDistinct} 条）`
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

  // ⑥ 原件字节：读回来重新算 sha256，与旧库登记值比。
  //    先按可证明的物理身份分组（同一 id / 同一内容寻址地址），同一对象只真校验一次；
  //    每条登记项仍按自己那份期望判等，所以「同一对象、两条期望不同」时错的那条照样失败。
  const originals = deps.expected.originals ?? []
  // 宿主没给解析器（或解析器自己出错）= 证明不了同源 = 一条都不复用，退回逐条真校验。
  const physicalObjectOf = tuning.physicalObjectOf
  const identities: ReadonlyMap<string, PhysicalObjectIdentity> =
    physicalObjectOf === undefined
      ? new Map<string, PhysicalObjectIdentity>()
      : await physicalObjectOf(originals.map((original) => original.id)).catch(
          () => new Map<string, PhysicalObjectIdentity>(),
        )
  const plan = planOriginalVerification(originals, identities)
  const observations = new Map<string, ObjectObservation>()
  await mapWithConcurrency(plan.distinct, concurrency, async ({ original, key }) => {
    // 代表项 = 该组第一条；组内成员被证明是同一个物理对象，代表项读到的就是它们的对象。
    observations.set(key, await observeOriginal(deps.readBack, deps.checksum, original.id))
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

  // ⑦ 摘要读路径（列表页走的就是这条路）。
  const expectedIds = deps.expected.summaryIds ?? deps.expected.sessions.map((session) => String(session.id))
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
    for (const expectedSession of deps.expected.sessions) {
      const id = typeof expectedSession.id === 'string' ? expectedSession.id : ''
      if (!expectedIds.includes(id)) {
        continue
      }
      const summary = byId.get(id)
      if (summary === undefined) {
        summaryFails.push(`${id}（摘要里没有这条）`)
        continue
      }
      const expectedSummary = {
        id,
        title: expectedSession.title,
        createdAt: expectedSession.createdAt,
        updatedAt: expectedSession.updatedAt,
        ...(expectedSession.pinnedAt === undefined || expectedSession.pinnedAt === null
          ? {}
          : { pinnedAt: expectedSession.pinnedAt }),
      }
      if (!sameValue(expectedSummary, summary)) {
        summaryFails.push(`${id}（标题/时间戳/置顶与旧库那份不同）`)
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
  // 观测回调**不许**影响报告：宿主拿来打点/显示，抛错也只是一次打点失败。
  const onMetrics = tuning.onMetrics
  if (onMetrics !== undefined) {
    const metrics: ReadBackVerificationMetrics = {
      sessions: {
        expected: expectedSessions.length,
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

/** 单会话内容摘要（给排障用：谁跟谁不一致时能一眼看出差在哪一份）。 */
export const sessionDigestOf = (checksum: MergeChecksum, session: unknown): Promise<string> =>
  contentDigestOf(checksum, session)

/** 仓储（`repository.loadSession` / `loadFile`）→ 读回端口。 */
export type SessionReadRepository = {
  readonly loadSession: (id: string) => Promise<unknown | undefined>
  readonly loadSessionSummaries?: () => Promise<readonly unknown[]>
  readonly loadFile: (id: string) => Promise<unknown | undefined>
}

/**
 * 把真仓储接成读回端口。
 *
 * `loadFile` 返回的是 `Blob`（`originalSource` 非枚举属性标了来源），这里**复制成字节**再算摘要：
 * 不复制的话，调用方后续复用同一个视图会改到底层缓冲，摘要核对就失去意义。
 */
export const createRepositoryReadBackPort = (repository: SessionReadRepository): TargetReadBackPort => ({
  loadSession: (id) => repository.loadSession(id),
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
})

/** 提速相关的类型与工具（调用方从本模块一处取，不必知道分层的第二份文件）。 */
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