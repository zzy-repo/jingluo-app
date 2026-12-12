/**
 * 高风险操作事务协议 ——— 恢复 / 批量导入 / 历史迁移 / 批量删除的**唯一**状态机实现。
 *
 *   staged（暂存区已校验、主库未动）
 *     → applying（撤销记录 + journal 已落盘，开始写主库）
 *     → committed（全部写成功并回读核对）| rolled-back（按撤销记录撤回且**全部撤成功**）
 *
 * 为什么要有它：恢复与导入原先各写一套失败处理（一个 catch 里标 `rolled-back`、另一个把
 * 「补偿失败」也当成功），两套口径迟早漂移 —— 而漂移的那一步就是「回滚虚报」：
 * 有撤销项失败却写 `rolled-back`，下一次启动读到「已回滚」直接放行，用户在半截数据上继续写。
 *
 * 本协议对「虚报」的处理是硬的：
 *   · 任一撤销项失败 ⇒ journal **保持 `applying`**、撤销记录与暂存区都留着、抛错；
 *   · 只有全部撤成功才写 `rolled-back`；
 *   · 结清幂等：读到 `committed` / `rolled-back` 一律 no-op，重复结清不会改数据。
 *
 * 关于「逻辑原子提交」：本层**没有**造第二套在线数据库，也不假装有 SQLite 单事务端口。
 * 真实顺序是：CAS 原件先发布并校验哈希 → 结构化记录（含文件引用/revision/提交标记）在一次
 * 激活里顺序写入 → 回读核对 → 写提交标记；旧原件在整个事务与保护窗口（`protectUntil`）内
 * 不回收。中途被杀由 journal + 撤销记录结清，语义上等价于「要么完整旧态、要么完整新态」。
 */
import { assertTxnTransition } from './state.js'
import { removeTree, type StagingJournalPort, type TxnFileStore } from './journal.js'
import { createUndoStore, type UndoStore } from './undo.js'
import {
  TxnProtocolError,
  describeTxnError,
  type HighRiskJournalRecord,
  type HighRiskOperation,
  type TxnSettlement,
  type TxnState,
  type TxnStep,
  type UndoRecord,
} from './types.js'

/** 提交后「旧原件不得回收」的默认保护窗口（10 分钟）：给外部副本/回滚留出窗口。 */
export const DEFAULT_PROTECT_WINDOW_MS = 10 * 60 * 1000

/**
 * 关键步骤注入点。语义：**该步骤完成之后**调用 —— 抛错 = 模拟「进程正好死在这一步之后」。
 * 生产不注入；单测用它把 7~9 个步骤各强杀一次，断言现场只能是完整旧态或完整新态。
 */
export type TxnHook = (
  step: TxnStep,
  context: { readonly txId: string; readonly operation: HighRiskOperation },
) => void | Promise<void>

export type StagedObjectInput =
  | { readonly id: string; readonly bytes: Uint8Array; readonly readBytes?: undefined }
  | {
      readonly id: string
      readonly bytes?: undefined
      readonly byteLength?: number
      readonly sha256?: string
      readonly readBytes: () => Promise<Uint8Array>
    }

export type StagedObject = {
  readonly id: string
  readonly path: string
  readonly bytes: Uint8Array
  readonly byteLength?: number
  readonly sha256: string
}

export type RollbackOutcome = {
  readonly ok: boolean
  readonly state: TxnState | null
  readonly problems: readonly string[]
}

export type CommitOutcome = {
  readonly committedAt: number
  readonly protectUntil: number
}

export type HighRiskTxn = {
  readonly txId: string
  readonly operation: HighRiskOperation
  readonly state: TxnState | null
  readonly undo: UndoStore
  readonly stagingBase: string
  /** 关键步骤注入点（生产不用；测试用它模拟强杀）。 */
  point(step: TxnStep): Promise<void>
  stageObjects(objects: readonly StagedObjectInput[]): Promise<readonly StagedObject[]>
  verifyStaged(staged: readonly StagedObject[]): Promise<void>
  markStaged(input: { readonly objectCount: number; readonly planDigest: string }): Promise<void>
  markApplying(record: UndoRecord): Promise<void>
  markApplyingWithWitness(): Promise<void>
  markCommitted(note: string): Promise<CommitOutcome>
  rollback(reason: string): Promise<RollbackOutcome>
  settle(): Promise<TxnSettlement>
  discardStaging(): Promise<void>
}

export type HighRiskTxnConfig = {
  readonly operation: HighRiskOperation
  readonly scopeId: string
  readonly txId: string
  readonly targetId: string
  readonly journal: StagingJournalPort
  readonly files: TxnFileStore
  readonly hash: (bytes: Uint8Array) => Promise<string>
  readonly now: () => number
  /** 撤销执行器：逐项执行、返回问题清单（空 = 全部撤成功）。各端自己知道怎么写回去。 */
  readonly applyUndo: (record: UndoRecord) => Promise<readonly string[]>
  readonly hook?: TxnHook
  readonly protectWindowMs?: number
}

/**
 * 结清**任意** journal（不看是谁开的）：恢复与导入共用这一个入口，
 * 也就是「启动闸门只 settle 导入」的缺陷在这里被消掉。
 */
export const settlePendingJournal = async (input: {
  readonly journal: StagingJournalPort
  readonly files: TxnFileStore
  readonly hash: (bytes: Uint8Array) => Promise<string>
  readonly now: () => number
  readonly applyUndo: (record: UndoRecord) => Promise<readonly string[]>
  readonly hasCommitWitness?: (record: HighRiskJournalRecord) => Promise<boolean>
}): Promise<TxnSettlement> => {
  const record = await input.journal.read()
  if (record === null) {
    return { state: 'none', note: '没有未完成的高风险事务', txId: null, operation: null }
  }
  const undo = createUndoStore({
    files: input.files,
    journal: input.journal,
    txId: record.txId,
    hash: input.hash,
  })
  const stagingBase = input.journal.pathOf(`staging/${record.txId}`)
  const write = async (state: TxnState, note: string, attempts: number): Promise<void> => {
    const next: HighRiskJournalRecord = {
      ...record,
      state,
      updatedAt: input.now(),
      note,
      ...(attempts === 0 ? {} : { settleAttempts: attempts }),
    }
    await input.journal.write(next)
  }

  if (record.state === 'committed') {
    await removeTree(input.files, stagingBase)
    await undo.remove()
    return {
      state: 'committed',
      note: `上次${record.operation}（${record.targetId}）已提交，无需结清`,
      txId: record.txId,
      operation: record.operation,
    }
  }
  if (record.state === 'rolled-back') {
    await removeTree(input.files, stagingBase)
    await undo.remove()
    return {
      state: 'rolled-back',
      note: `上次${record.operation}（${record.targetId}）已回滚，无残留`,
      txId: record.txId,
      operation: record.operation,
    }
  }
  if (record.state === 'staged') {
    // 激活还没开始：主库一个字节都没动，不需要撤销记录。
    await write('rolled-back', '上次事务停在暂存阶段，主库未动，已标回滚', 0)
    await removeTree(input.files, stagingBase)
    await undo.remove()
    return {
      state: 'rolled-back',
      note: `上次${record.operation}（${record.targetId}）停在 staged，主库未动，已标回滚`,
      txId: record.txId,
      operation: record.operation,
    }
  }

  if (record.activation !== undefined) {
    if (record.activation !== 'sqlite-witness-v1' || input.hasCommitWitness === undefined) {
      throw new TxnProtocolError('settle-incomplete', '无法核验事务提交见证', { txId: record.txId })
    }
    const committed = await input.hasCommitWitness(record)
    const state = committed ? 'committed' : 'rolled-back'
    const note = committed ? 'SQLite 提交见证已核验' : 'SQLite 无提交见证，事务未提交'
    await write(state, note, 0)
    await removeTree(input.files, stagingBase)
    return { state, note, txId: record.txId, operation: record.operation }
  }

  // 旧协议的 applying 只能重放前像。
  const loaded = await undo.readRecord({ operation: record.operation, scopeId: record.scopeId })
  const undoRecord = loaded?.record
  if (undoRecord === undefined) {
    // 不知道该撤什么 ⇒ 不标 rolled-back（标了就是假装干净），直接拒绝。
    throw new TxnProtocolError(
      'undo-missing',
      `事务 ${record.txId} 停在 applying 但撤销记录缺失：主库可能处于半截状态，拒绝继续` +
        '（journal 保持 applying，下次启动仍会拒绝）',
      { txId: record.txId },
    )
  }
  const problems = await input.applyUndo(undoRecord)
  const attempts = (record.settleAttempts ?? 0) + 1
  if (problems.length > 0) {
    // 关键：补偿失败**不**写 rolled-back。写了的话下次结清读到「已回滚」直接放行，
    // 用户就在半截数据上继续写 —— 这正是「回滚虚报」的翻版。
    await write('applying', `结清有 ${problems.length} 项失败（保留 applying 以便下次继续）：${problems.join('; ')}`, attempts)
    throw new TxnProtocolError(
      'settle-incomplete',
      `上次${record.operation}结清有残留 ${problems.length} 项：${problems.join('; ')}（journal 保持 applying）`,
      { txId: record.txId, problems },
    )
  }
  await write(
    'rolled-back',
    loaded?.legacy === true
      ? `判定上次${record.operation}未提交，已按旧格式撤销记录回滚（旧格式没有原件前像，原件区按内容寻址不受影响）`
      : `判定上次${record.operation}未提交，已按撤销记录回滚`,
    attempts,
  )
  await removeTree(input.files, stagingBase)
  await undo.remove()
  return {
    state: 'rolled-back',
    note: `上次${record.operation}（${record.targetId}）停在 applying，已按撤销记录回滚`,
    txId: record.txId,
    operation: record.operation,
  }
}

export const createHighRiskTxn = (config: HighRiskTxnConfig): HighRiskTxn => {
  const journal = config.journal
  const files = config.files
  const now = config.now
  const stagingBase = journal.pathOf(`staging/${config.txId}`)
  const undo = createUndoStore({ files, journal, txId: config.txId, hash: config.hash })
  const protectWindowMs = config.protectWindowMs ?? DEFAULT_PROTECT_WINDOW_MS

  let state: TxnState | null = null
  let activation: HighRiskJournalRecord['activation']
  let planDigest = ''
  let objectCount = 0
  let protectUntil: number | null = null
  let committedAt: number | null = null
  let settleAttempts = 0
  const startedAt = now()

  const recordOf = (next: TxnState, note: string | undefined): HighRiskJournalRecord => ({
    schema: 1,
    operation: config.operation,
    scopeId: config.scopeId,
    txId: config.txId,
    targetId: config.targetId,
    state: next,
    startedAt,
    updatedAt: now(),
    objectCount,
    planDigest,
    ...(activation === undefined ? {} : { activation }),
    ...(committedAt === null ? {} : { committedAt }),
    ...(protectUntil === null ? {} : { protectUntil }),
    ...(note === undefined ? {} : { note }),
    ...(settleAttempts === 0 ? {} : { settleAttempts }),
  })

  const point = async (step: TxnStep): Promise<void> => {
    if (config.hook === undefined) {
      return
    }
    await config.hook(step, { txId: config.txId, operation: config.operation })
  }

  const writeState = async (next: TxnState, note?: string): Promise<void> => {
    assertTxnTransition(state, next, config.txId)
    try {
      await journal.write(recordOf(next, note))
    } catch (error) {
      throw new TxnProtocolError('journal-write-failed', `journal 写入失败（${next}）：${describeTxnError(error)}`, {
        txId: config.txId,
      })
    }
    state = next
  }

  const discardStaging = async (): Promise<void> => {
    await removeTree(files, stagingBase)
  }

  const EMPTY_STAGED_BYTES = new Uint8Array(0)

  const stageObjects = async (
    objects: readonly StagedObjectInput[],
  ): Promise<readonly StagedObject[]> => {
    const staged: StagedObject[] = []
    try {
      for (const object of objects) {
        const path = `${stagingBase}/${staged.length.toString().padStart(4, '0')}.bin`
        if (object.bytes !== undefined) {
          const sha256 = (await config.hash(object.bytes)).toLowerCase()
          await files.writeBytes(path, object.bytes)
          staged.push({ id: object.id, path, bytes: object.bytes, byteLength: object.bytes.byteLength, sha256 })
        } else {
          const raw = await object.readBytes()
          if (object.byteLength !== undefined && raw.byteLength !== object.byteLength) {
            throw new Error(`${object.id}: 懒读取原件长度 ${raw.byteLength} ≠ 预期 ${object.byteLength}`)
          }
          const sha256 = (await config.hash(raw)).toLowerCase()
          if (object.sha256 !== undefined && object.sha256.toLowerCase() !== sha256) {
            throw new Error(`${object.id}: 懒读取原件 sha256 与解压摘要不符`)
          }
          await files.writeBytes(path, raw)
          staged.push({ id: object.id, path, bytes: EMPTY_STAGED_BYTES, byteLength: raw.byteLength, sha256 })
        }
      }
    } catch (error) {
      await discardStaging()
      throw new TxnProtocolError('staging-write-failed', `暂存区写入失败：${describeTxnError(error)}`, {
        txId: config.txId,
      })
    }
    await point('stage')
    return staged
  }

  const verifyStaged = async (staged: readonly StagedObject[]): Promise<void> => {
    const problems: string[] = []
    for (const item of staged) {
      const expectedLength = item.byteLength ?? item.bytes.length
      try {
        if (typeof files.hashFile === 'function') {
          const hashed = await files.hashFile(item.path)
          if (hashed.byteLength !== expectedLength) {
            problems.push(`${item.id}: 暂存字节数 ${hashed.byteLength} ≠ ${expectedLength}`)
            continue
          }
          if (hashed.sha256.toLowerCase() !== item.sha256) {
            problems.push(`${item.id}: 暂存 sha256 与计划不符`)
          }
          continue
        }
        const back = await files.readBytes(item.path)
        if (back.length !== expectedLength) {
          problems.push(`${item.id}: 暂存字节数 ${back.length} ≠ ${expectedLength}`)
          continue
        }
        if ((await config.hash(back)).toLowerCase() !== item.sha256) {
          problems.push(`${item.id}: 暂存 sha256 与计划不符`)
        }
      } catch (error) {
        problems.push(`${item.id}: 暂存区读不回来（${describeTxnError(error)}）`)
      }
    }
    if (problems.length > 0) {
      throw new TxnProtocolError('staging-verify-failed', `暂存区校验失败：${problems.join('; ')}`, {
        txId: config.txId,
        problems,
      })
    }
    await point('verify-staging')
  }

  const markStaged = async (input: { readonly objectCount: number; readonly planDigest: string }): Promise<void> => {
    objectCount = input.objectCount
    planDigest = input.planDigest
    await writeState('staged', '暂存区已写入并校验，主库未动')
    await point('journal-staged')
  }

  const markApplying = async (record: UndoRecord): Promise<void> => {
    // 顺序不可换：撤销记录必须先于 journal 的 applying 落盘。
    // 反过来的话，崩在两步之间就会得到一个「applying 但不知道该撤什么」的事务。
    try {
      await undo.writeRecord(record)
    } catch (error) {
      throw new TxnProtocolError('journal-write-failed', `撤销记录写入失败：${describeTxnError(error)}`, {
        txId: config.txId,
      })
    }
    protectUntil = record.protectUntil
    await writeState('applying', '撤销记录已落盘，开始写主库')
    await point('journal-applying')
  }

  const markApplyingWithWitness = async (): Promise<void> => {
    activation = 'sqlite-witness-v1'
    await writeState('applying', 'SQLite 事务开始激活，结清必须核验提交见证')
    await point('journal-applying')
  }

  const markCommitted = async (note: string): Promise<CommitOutcome> => {
    if (state !== 'applying') {
      throw new TxnProtocolError('invalid-transition', `只有 applying 能提交（当前 ${String(state)}）`, {
        txId: config.txId,
      })
    }
    const at = now()
    committedAt = at
    protectUntil = at + protectWindowMs
    await writeState('committed', note)
    // 提交后清理：撤销记录留着会让人误以为还能撤；暂存区没用了。
    // **旧原件不在这里回收** —— 回收由 protectUntil（保护窗口）决定。
    await undo.remove()
    await discardStaging()
    await point('commit-marker')
    return { committedAt: at, protectUntil: at + protectWindowMs }
  }

  const rollback = async (reason: string): Promise<RollbackOutcome> => {
    if (state === null) {
      return { ok: true, state: null, problems: [] }
    }
    if (state === 'committed') {
      throw new TxnProtocolError(
        'invalid-transition',
        `事务 ${config.txId} 已提交，不能用 rollback 撤销（要回到旧数据请另开一次恢复/导入）`,
        { txId: config.txId },
      )
    }
    if (state === 'rolled-back') {
      return { ok: true, state, problems: [] }
    }
    if (state === 'staged') {
      // 主库未动：没有撤销记录也不需要。
      await writeState('rolled-back', `激活未开始，主库未动：${reason}`)
      await undo.remove()
      await discardStaging()
      return { ok: true, state: 'rolled-back', problems: [] }
    }
    if (activation !== undefined) {
      throw new TxnProtocolError('settle-incomplete', 'SQLite 激活须按提交见证结清', { txId: config.txId })
    }
    const loaded = await undo.readRecord({ operation: config.operation, scopeId: config.scopeId })
    const record = loaded?.record
    if (record === undefined) {
      throw new TxnProtocolError(
        'undo-missing',
        `事务 ${config.txId} 停在 applying 但撤销记录缺失：主库可能处于半截状态，拒绝改动（journal 保留 applying）`,
        { txId: config.txId },
      )
    }
    const problems = await config.applyUndo(record)
    if (problems.length > 0) {
      settleAttempts += 1
      await writeState(
        'applying',
        `回滚有 ${problems.length} 项失败（保留 applying 与撤销记录，下次启动继续）：${problems.join('; ')}`,
      )
      return { ok: false, state: 'applying', problems }
    }
    await writeState('rolled-back', `已按撤销记录回滚：${reason}`)
    await undo.remove()
    await discardStaging()
    return { ok: true, state: 'rolled-back', problems: [] }
  }

  return {
    txId: config.txId,
    operation: config.operation,
    get state() {
      return state
    },
    undo,
    stagingBase,
    point,
    stageObjects,
    verifyStaged,
    markStaged,
    markApplying,
    markApplyingWithWitness,
    markCommitted,
    rollback,
    discardStaging,
    settle: () =>
      settlePendingJournal({
        journal,
        files,
        hash: config.hash,
        now,
        applyUndo: config.applyUndo,
      }),
  }
}
