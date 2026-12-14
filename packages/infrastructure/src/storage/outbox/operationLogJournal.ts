/**
 * S07 / L2：核心数据写入的**操作日志**（与主记录同事务提交、幂等重放、可恢复位置）。
 *
 * 设计依据：09-backup-design.md §5.3–5.4、B02；本模块是 L2 的落盘真源，落在
 * `packages/infrastructure/src/storage/outbox/**`（与流式检查点 `outboxJournal.ts` 同一个存储切片）。
 *
 * ── 这条日志是什么、不是什么 ────────────────────────────────────────────────────
 *
 * 是：**核心数据事务的提交记录**。每次核心写入（会话 / 消息 / 附件 / 资产）在**同一个事务**里
 *     追加一条：`opId / scopeId / objectId / revision / seq / checksum / 提交状态`。
 *     事务回滚时这条日志与主记录一起消失 —— 这就是「同事务」在代码里的唯一含义（不是「紧接着写」）。
 *
 * 不是：全量事件溯源。这里只记「哪条对象被改到了第几版、覆盖到第几个写入序号」，
 *     不记正文、不记字段差异、不重放业务动作，也不承担「把库重建出来」的职责。
 *     所以要「不引入全量事件溯源、不把 UI 操作写进日志」：
 *       · 正文与字段值不进来（只有 checksum）—— 日志泄不出去内容，也不会变成第二份数据库；
 *       · `objectId` 必须带核心对象前缀（`session:` / `message:` / `file:` / `asset:`），
 *         `ui:` 开头的一律拒绝（见 `assertLoggableRecord`）。界面点击是**视图状态**，
 *         它不该出现在「核心数据提交日志」里，否则备份的 `lastDurableSequence` 会被鼠标点击推动。
 *
 * ── 三条硬约束 ────────────────────────────────────────────────────────────────
 *
 * 1. **同事务**：`appendWithMainWrite(record, runMainWrite)` 把「写主记录」与「追加日志」放进
 *    调用方注入的单事务 runner 里，且**主记录先写、日志后追加**。反过来（先记日志再写主记录）
 *    崩溃时会留下「日志说提交了、主记录没有」的假记录 —— 恢复侧会据此以为某个 revision 已经落盘。
 *
 * 2. **幂等**：同一 `opId` 重复提交（重试 / 重启后重放同一批）不写第二行，返回 `duplicate`；
 *    同 `opId` 但内容不同 = 两个不同的提交抢一个 id，判 `conflict` 并抛错（静默覆盖会丢一次真实提交）。
 *    序号也必须连续单调：跳号 = 上一次没落盘，`seq-gap` 抛错而不是把断裂的流水当连续。
 *
 * 3. **校验和逐行核验**：每条的 `checksum` 是它**不带 checksum 的正文 JSON** 的摘要，
 *    重放时逐行重算，对不上判损坏并抛错 —— 不返回「尽力而为的部分条目」。
 *    正文 JSON 的字段顺序是**格式的一部分**（v1），用显式字面量而不是通用序列化器。
 *
 * 时间不在这里取：`at` 由调用方传入；本文件不读时钟、没有定时器、没有随机。
 */

/** 磁盘格式版本。加字段 / 改字段顺序都必须升它（v1 的校验和绑定字段顺序）。 */
export const OPERATION_LOG_SCHEMA_VERSION = 1

/** 文件头类型标记：防止把别的 JSONL（流式检查点 / 迁移 journal）误当成本文件读。 */
export const OPERATION_LOG_KIND = 'core-operation-log'

/** 允许进日志的核心对象前缀。`ui:` / `view:` 这类界面动作**故意不在**这里。 */
export const OPERATION_LOG_OBJECT_PREFIXES = ['session:', 'message:', 'file:', 'asset:'] as const

/** 提交状态：`pending` 只出现在「事务还没结束」的中间态；落盘的日志行一律是 `committed`。 */
export type OperationLogCommitState = 'pending' | 'committed'

export type OperationLogRecord = {
  /** 一次核心写入的唯一 id（调用方生成，重试必须复用同一个，幂等就靠它）。 */
  readonly opId: string
  /** 数据归属（设备全局 `device-global` 或账号 scope）；恢复侧据此判定能不能用。 */
  readonly scopeId: string
  /** 被改到的核心对象，形如 `session:<id>` / `message:<id>` / `file:<id>` / `asset:<key>`。 */
  readonly objectId: string
  /** 该对象写入后的修订号（单调递增；同对象 revision 回退 = 数据被旧写覆盖）。 */
  readonly revision: number
  /** 事务级写入序号（≥1，连续单调；备份的 `lastDurableSequence` 就取它）。 */
  readonly seq: number
  /** 不带 checksum 的正文 JSON 的摘要（小写十六进制）。 */
  readonly checksum: string
  readonly commitState: OperationLogCommitState
  /** 调用方传入的毫秒时间戳；本模块只透传与校验。 */
  readonly at: number
}

/** 一条待追加的记录（checksum 由本模块算，调用方不必自己拼摘要；省略 `seq` 时在写事务内基于最新尾号自动分配）。 */
export type OperationLogDraft = Omit<OperationLogRecord, 'checksum' | 'commitState' | 'seq'> & {
  readonly seq?: number
  readonly commitState?: OperationLogCommitState
}

export type OperationLogStore = {
  read(key: string): Promise<string | undefined>
  /** 必须是原子替换语义：要么写成功、要么保留旧值（不许留半截文件）。 */
  write(key: string, text: string): Promise<void>
}

export type OperationLogChecksum = (text: string) => Promise<string>

/**
 * 单事务 runner（由上层 store 注入）。合同：`run` 里的所有写要么一起可见、要么一起不可见。
 * 本模块不实现事务、也不假设它可重入。
 */
export type OperationLogTransaction = <T>(run: () => Promise<T>) => Promise<T>

export type OperationLogDeps = {
  readonly store: OperationLogStore
  readonly checksum: OperationLogChecksum
  readonly transaction: OperationLogTransaction
}

export type OperationLogAppendOutcome =
  | { readonly kind: 'appended'; readonly entry: OperationLogRecord }
  | { readonly kind: 'duplicate'; readonly entry: OperationLogRecord }

/** 重启后「最近确认持久化的位置」。 */
export type DurableResumePoint = {
  readonly seq: number
  readonly revision: number
  readonly opId: string
  readonly objectId: string
  readonly at: number
}

export type OperationLogRepairInput = {
  /** 外部已知最小安全序号下界（例如自动备份调度的 `coveredWriteSeq`），自愈后绝不低于该值。 */
  readonly minSeq?: number
  readonly opId?: string
  readonly revision?: number
  readonly at?: number
}

export type OperationLogRepairResult = {
  readonly repaired: boolean
  readonly previousLastSeq: number
  readonly recoveredSeq: number
  readonly retainedEntries: number
}

export type OperationLog = {
  readonly scopeId: string
  /** 在一个事务里：先写主记录，再追加这条日志；主记录失败则两者都不留。 */
  appendWithMainWrite(draft: OperationLogDraft, runMainWrite: () => Promise<void>): Promise<OperationLogAppendOutcome>
  /** 单独追加（已在别的事务里写过主记录时用；同样幂等）。 */
  append(draft: OperationLogDraft): Promise<OperationLogAppendOutcome>
  /** 按 seq 升序重放 `seq >= fromSeq` 的**已提交**条目，逐行核验 checksum。 */
  replay(fromSeq?: number): Promise<readonly OperationLogRecord[]>
  /** 最近一条已提交的记录（= 重启该从哪继续）。没有任何记录时返回 null。 */
  durableResumePoint(): Promise<DurableResumePoint | null>
  /** 对损坏、校验和失配或含未决尾行的日志做单调自愈恢复。 */
  repair?(input?: OperationLogRepairInput): Promise<OperationLogRepairResult>
}

const fail = (detail: string): never => {
  throw new Error(`operation-log: ${detail}`)
}

const RECOVERABLE_ERROR_MARKERS = [
  'seq-regress:',
  'seq-gap:',
  'checksum-mismatch:',
  'line-not-json:',
  'entry-invalid:',
  'entry-seq-not-increasing:',
  'empty-file',
  'header-kind',
  'header-mismatch',
] as const

export const isOperationLogRecoverableError = (error: unknown): boolean => {
  if (!(error instanceof Error) || !error.message.startsWith('operation-log: ')) {
    return false
  }
  const detail = error.message.slice('operation-log: '.length)
  return RECOVERABLE_ERROR_MARKERS.some((marker) => detail.startsWith(marker))
}

/** 每个 scope 一个日志文件：恢复时按 scope 直接读，不用扫全表。 */
export const operationLogKey = (scopeId: string): string => `operation-log/${scopeId}.jsonl`

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isPositiveInt = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 1

const isNonEmptyString = (value: unknown): value is string => typeof value === 'string' && value.trim() !== ''

const isLoggableObjectId = (value: unknown): value is string =>
  typeof value === 'string' && OPERATION_LOG_OBJECT_PREFIXES.some((prefix) => value.startsWith(prefix) && value.length > prefix.length)

/**
 * 校验 + 拒绝不可记录的条目。返回问题描述（null = 通过）。
 *
 * 「不把 UI 操作写进日志」在这里是硬拦截，不是注释里的呼吁：`ui:` 前缀的 objectId 直接被拒，
 * 理由写在返回值里，调用方能原样展示 / 记诊断。
 */
export const assertLoggableRecord = (
  draft: unknown,
  options?: { readonly allowOmittedSeq?: boolean },
): string | null => {
  if (!isRecord(draft)) {
    return '记录不是一个对象'
  }
  if (!isNonEmptyString(draft.opId)) {
    return 'opId 必须是非空字符串（幂等靠它，不能为空）'
  }
  if (typeof draft.scopeId !== 'string' || draft.scopeId.trim() === '') {
    return 'scopeId 必须是非空字符串'
  }
  if (!isLoggableObjectId(draft.objectId)) {
    return `objectId 必须是 ${OPERATION_LOG_OBJECT_PREFIXES.join(' / ')} 之一开头的核心对象（收到 ${String(draft.objectId)}）；界面动作不属于核心数据提交日志`
  }
  if (!isPositiveInt(draft.revision)) {
    return `revision 必须是 >= 1 的整数（收到 ${String(draft.revision)}）`
  }
  if (!(options?.allowOmittedSeq === true && draft.seq === undefined) && !isPositiveInt(draft.seq)) {
    return `seq 必须是 >= 1 的整数（收到 ${String(draft.seq)}）`
  }
  if (draft.commitState !== undefined && draft.commitState !== 'pending' && draft.commitState !== 'committed') {
    return `commitState 只能是 pending / committed（收到 ${String(draft.commitState)}）`
  }
  if (typeof draft.at !== 'number' || !Number.isFinite(draft.at)) {
    return `at 必须是有限数（收到 ${String(draft.at)}）`
  }
  return null
}

type EntryBody = Omit<OperationLogRecord, 'checksum'>

/**
 * 被摘要的正文文本。**字段顺序是格式的一部分（v1）**：显式字面量，不用通用序列化器
 * （顺序漂移一次，所有旧日志都会被判成损坏）。checksum 与 commitState 都不参与摘要？
 * 参与的是 commitState —— 它决定「这条算不算数」，改它等于改语义，必须被校验和看见。
 */
export const operationLogBodyText = (body: EntryBody): string =>
  JSON.stringify({
    opId: body.opId,
    scopeId: body.scopeId,
    objectId: body.objectId,
    revision: body.revision,
    seq: body.seq,
    commitState: body.commitState,
    at: body.at,
  })

const lineText = (entry: OperationLogRecord): string =>
  JSON.stringify({
    opId: entry.opId,
    scopeId: entry.scopeId,
    objectId: entry.objectId,
    revision: entry.revision,
    seq: entry.seq,
    checksum: entry.checksum,
    commitState: entry.commitState,
    at: entry.at,
  })

const headerText = (scopeId: string): string =>
  JSON.stringify({ kind: OPERATION_LOG_KIND, schemaVersion: OPERATION_LOG_SCHEMA_VERSION, scopeId })

/** 严格解析：读不懂就是损坏（不猜字段、不跳坏行、不返回部分结果）。 */
const parseFile = (text: string, scopeId: string): OperationLogRecord[] => {
  const entries: OperationLogRecord[] = []
  let headerSeen = false
  let header: unknown
  let lastSeq = 0
  let lineNumber = 0
  for (const line of text.split('\n')) {
    lineNumber += 1
    if (line.trim() === '') {
      continue
    }
    let raw: unknown
    try {
      raw = JSON.parse(line) as unknown
    } catch {
      return fail(`line-not-json:${lineNumber}`)
    }
    if (!headerSeen) {
      header = raw
      headerSeen = true
      continue
    }
    if (
      !isRecord(raw) ||
      !isNonEmptyString(raw.opId) ||
      typeof raw.scopeId !== 'string' ||
      raw.scopeId !== scopeId ||
      !isLoggableObjectId(raw.objectId) ||
      !isPositiveInt(raw.revision) ||
      !isPositiveInt(raw.seq) ||
      (raw.commitState !== 'pending' && raw.commitState !== 'committed') ||
      typeof raw.at !== 'number' ||
      !Number.isFinite(raw.at) ||
      typeof raw.checksum !== 'string'
    ) {
      return fail(`entry-invalid:${lineNumber}`)
    }
    if (raw.seq <= lastSeq) {
      return fail(`entry-seq-not-increasing:${lineNumber}`)
    }
    lastSeq = raw.seq
    // 上面已逐个候选校验过取值；这里把两个字面量重新收窄成联合类型（读不出的写法已在上面拒掉）。
    const commitState: OperationLogCommitState = raw.commitState === 'committed' ? 'committed' : 'pending'
    entries.push({
      opId: raw.opId,
      scopeId,
      objectId: raw.objectId,
      revision: raw.revision,
      seq: raw.seq,
      checksum: raw.checksum,
      commitState,
      at: raw.at,
    })
  }
  if (!headerSeen) {
    return fail('empty-file')
  }
  if (!isRecord(header) || header.kind !== OPERATION_LOG_KIND) {
    return fail('header-kind')
  }
  if (header.schemaVersion !== OPERATION_LOG_SCHEMA_VERSION || header.scopeId !== scopeId) {
    return fail('header-mismatch')
  }
  return entries
}

/**
 * 建一个绑定到单个 scope 的操作日志。
 *
 * 为什么不给「一个全局日志 + 手动传 scope」：键里带 scope 才能按归属直接读，
 * 而 `append` 的签名里也就不必再重复一个必然会与键不一致的字段。
 */
export const createOperationLog = (scopeId: string, deps: OperationLogDeps): OperationLog => {
  if (!isNonEmptyString(scopeId)) {
    return fail('createOperationLog: scopeId 为空')
  }
  if (typeof deps?.checksum !== 'function' || typeof deps?.transaction !== 'function') {
    return fail('createOperationLog: 缺少 checksum / transaction 端口')
  }
  const key = operationLogKey(scopeId)

  /** 读 + 全量核验（读路径一律逐行重算 checksum，不拿索引信用替代）。 */
  const load = async (): Promise<{ text: string; entries: OperationLogRecord[] }> => {
    const text = await deps.store.read(key)
    if (text === undefined) {
      return { text: `${headerText(scopeId)}\n`, entries: [] }
    }
    const entries = parseFile(text, scopeId)
    for (const entry of entries) {
      const expected = await deps.checksum(operationLogBodyText(entry))
      if (expected !== entry.checksum) {
        throw new Error(`operation-log: checksum-mismatch:${entry.seq}`)
      }
    }
    return { text, entries }
  }

  const build = async (draft: OperationLogDraft, resolvedSeq?: number): Promise<OperationLogRecord> => {
    const seq = resolvedSeq ?? draft.seq
    const candidate = { ...draft, seq }
    const problem = assertLoggableRecord(candidate)
    if (problem !== null) {
      return fail(problem)
    }
    const body: EntryBody = {
      opId: draft.opId,
      scopeId,
      objectId: draft.objectId,
      revision: draft.revision,
      seq: seq as number,
      commitState: draft.commitState ?? 'committed',
      at: draft.at,
    }
    const checksum = await deps.checksum(operationLogBodyText(body))
    return { ...body, checksum }
  }

  const commit = async (draft: OperationLogDraft, prebuilt?: OperationLogRecord): Promise<OperationLogAppendOutcome> => {
    const { text, entries } = await load()
    const sameId = entries.find((existing) => existing.opId === draft.opId)
    if (sameId !== undefined) {
      const candidate = prebuilt ?? (await build(draft, sameId.seq))
      if (sameId.checksum === candidate.checksum && sameId.seq === candidate.seq) {
        // 幂等命中：同一份提交重放了。不写第二行、不动文件。
        return { kind: 'duplicate', entry: sameId }
      }
      // 同 opId 不同内容：不是重试，是两个不同的提交抢一个 id。写下去就是静默丢一次真实提交。
      return fail(`opId-conflict:${draft.opId}`)
    }
    const lastSeq = entries.length === 0 ? 0 : (entries[entries.length - 1] as OperationLogRecord).seq
    const entry = prebuilt ?? (await build(draft, lastSeq + 1))
    if (entry.seq < lastSeq + 1) {
      return fail(`seq-regress:${entry.seq}（已有更大的 ${lastSeq}）`)
    }
    if (entry.seq > lastSeq + 1) {
      return fail(`seq-gap:${entry.seq}（上一条是 ${lastSeq}，缺号说明上一次没落盘）`)
    }
    await deps.store.write(key, `${text}${lineText(entry)}\n`)
    return { kind: 'appended', entry }
  }

  const append: OperationLog['append'] = async (draft) => {
    if (draft.seq === undefined) {
      const problem = assertLoggableRecord(draft, { allowOmittedSeq: true })
      if (problem !== null) {
        return fail(problem)
      }
      return commit(draft)
    }
    return commit(draft, await build(draft))
  }

  const appendWithMainWrite: OperationLog['appendWithMainWrite'] = async (draft, runMainWrite) => {
    if (typeof runMainWrite !== 'function') {
      return fail('appendWithMainWrite: 缺少主记录写入函数')
    }
    if (draft.seq !== undefined) {
      const entry = await build(draft)
      // 顺序不可换：先主记录、后日志。反过来的话，崩在中间会留下「日志说提交了、主记录没有」的假记录，
      // 而备份的 lastDurableSequence 正是从这份日志取的 —— 那会把一次没落盘的写入算成已备份。
      return deps.transaction(async () => {
        await runMainWrite()
        return commit(draft, entry)
      })
    }
    const problem = assertLoggableRecord(draft, { allowOmittedSeq: true })
    if (problem !== null) {
      return fail(problem)
    }
    return deps.transaction(async () => {
      await runMainWrite()
      return commit(draft)
    })
  }

  const replay: OperationLog['replay'] = async (fromSeq = 1) => {
    if (!isPositiveInt(fromSeq) && fromSeq !== 0) {
      return fail(`replay: fromSeq 必须是 >= 0 的整数（收到 ${String(fromSeq)}）`)
    }
    const { entries } = await load()
    return entries.filter((entry) => entry.commitState === 'committed' && entry.seq >= fromSeq)
  }

  const durableResumePoint: OperationLog['durableResumePoint'] = async () => {
    const { entries } = await load()
    const last = [...entries].reverse().find((entry) => entry.commitState === 'committed')
    if (last === undefined) {
      return null
    }
    return { seq: last.seq, revision: last.revision, opId: last.opId, objectId: last.objectId, at: last.at }
  }

  const repair: NonNullable<OperationLog['repair']> = async (input = {}) =>
    deps.transaction(async () => {
      const rawText = await deps.store.read(key)
      const minFloor = isPositiveInt(input.minSeq) ? input.minSeq : 0
      if (rawText === undefined && minFloor === 0) {
        return { repaired: false, previousLastSeq: 0, recoveredSeq: 0, retainedEntries: 0 }
      }
      const prefixEntries: OperationLogRecord[] = []
      const usedOpIds = new Set<string>()
      let headerSeen = false
      let headerValid = false
      let prefixBroken = rawText === undefined
      let prefixLastSeq = 0
      let maxObservedSeq = 0

      if (rawText !== undefined) {
        for (const line of rawText.split('\n')) {
          if (line.trim() === '') {
            continue
          }
          let raw: unknown
          try {
            raw = JSON.parse(line) as unknown
          } catch {
            prefixBroken = true
            continue
          }
          if (!headerSeen) {
            headerSeen = true
            headerValid =
              isRecord(raw) &&
              raw.kind === OPERATION_LOG_KIND &&
              raw.schemaVersion === OPERATION_LOG_SCHEMA_VERSION &&
              raw.scopeId === scopeId
            if (!headerValid) {
              prefixBroken = true
            }
            continue
          }
          if (isRecord(raw) && isPositiveInt(raw.seq) && raw.seq > maxObservedSeq) {
            maxObservedSeq = raw.seq
          }
          if (prefixBroken) {
            continue
          }
          if (
            !isRecord(raw) ||
            !isNonEmptyString(raw.opId) ||
            usedOpIds.has(raw.opId) ||
            typeof raw.scopeId !== 'string' ||
            raw.scopeId !== scopeId ||
            !isLoggableObjectId(raw.objectId) ||
            !isPositiveInt(raw.revision) ||
            !isPositiveInt(raw.seq) ||
            raw.seq <= prefixLastSeq ||
            raw.commitState !== 'committed' ||
            typeof raw.at !== 'number' ||
            !Number.isFinite(raw.at) ||
            typeof raw.checksum !== 'string'
          ) {
            prefixBroken = true
            continue
          }
          const candidate: OperationLogRecord = {
            opId: raw.opId,
            scopeId,
            objectId: raw.objectId,
            revision: raw.revision,
            seq: raw.seq,
            checksum: raw.checksum,
            commitState: 'committed',
            at: raw.at,
          }
          const expected = await deps.checksum(operationLogBodyText(candidate))
          if (expected !== candidate.checksum) {
            prefixBroken = true
            continue
          }
          prefixEntries.push(candidate)
          usedOpIds.add(candidate.opId)
          prefixLastSeq = candidate.seq
        }
        if (!headerSeen || !headerValid) {
          prefixBroken = true
        }
      }

      const targetFloorSeq = Math.max(prefixLastSeq, maxObservedSeq, minFloor)
      if (!prefixBroken && prefixLastSeq >= targetFloorSeq) {
        return {
          repaired: false,
          previousLastSeq: prefixLastSeq,
          recoveredSeq: prefixLastSeq,
          retainedEntries: prefixEntries.length,
        }
      }

      const lines = [headerText(scopeId), ...prefixEntries.map((entry) => lineText(entry))]
      let recoveredSeq = prefixLastSeq
      if (targetFloorSeq > prefixLastSeq) {
        let opId = isNonEmptyString(input.opId) ? input.opId : `self-heal:${scopeId}:${targetFloorSeq}`
        let suffix = 1
        while (usedOpIds.has(opId)) {
          suffix += 1
          opId = `self-heal:${scopeId}:${targetFloorSeq}:${suffix}`
        }
        const anchor = await build({
          opId,
          scopeId,
          objectId: 'session:journal-self-heal',
          revision: isPositiveInt(input.revision) ? input.revision : 1,
          seq: targetFloorSeq,
          commitState: 'committed',
          at: typeof input.at === 'number' && Number.isFinite(input.at) ? input.at : 0,
        })
        lines.push(lineText(anchor))
        recoveredSeq = targetFloorSeq
      }

      await deps.store.write(key, `${lines.join('\n')}\n`)
      return {
        repaired: true,
        previousLastSeq: prefixLastSeq,
        recoveredSeq,
        retainedEntries: prefixEntries.length,
      }
    })

  return { scopeId, appendWithMainWrite, append, replay, durableResumePoint, repair }
}

/**
 * 重启恢复：流式回复「该从哪继续」。
 *
 * 入参是 `outboxJournal.replay()` 的结果（每条的 `text` 是**累计全文**）。返回最后一个已确认
 * 持久化的检查点位置；空数组 = 这条消息没有可恢复的正文（不要伪造一段空正文当恢复结果）。
 */
export const streamResumePoint = (
  entries: readonly { readonly seq: number; readonly text: string }[]
): { readonly seq: number; readonly textLength: number; readonly text: string } | null => {
  const last = entries.length === 0 ? undefined : entries[entries.length - 1]
  if (last === undefined) {
    return null
  }
  return { seq: last.seq, textLength: last.text.length, text: last.text }
}
