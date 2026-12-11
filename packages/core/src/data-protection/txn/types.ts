/**
 * S03 · 高风险操作事务协议的**类型与错误真源**。
 *
 * 恢复 / 批量导入 / 历史迁移 / 批量删除共用一套状态机，不再各写一套失败处理：
 *
 *   `staged`（暂存区已落盘、主库未动）
 *     → `applying`（撤销记录已落盘，开始写主库）
 *     → `committed`（全部写成功并回读核对）| `rolled-back`（按撤销记录撤回且**全部撤成功**）
 *
 * 两条不可退让的口径：
 *   1. `applying` 是**未结清**状态：未结清前禁止开放业务写入，启动闸门必须先结清它；
 *      结清不成功就保留 `applying` 并抛错，绝不写 `rolled-back`（那等于对下次启动谎报「干净」）。
 *   2. 前像读取失败要**终止**操作，不能当成「记录不存在」——把读异常折成空前像，
 *      回滚时就会「成功」地删掉本来存在的数据。
 *
 * 本文件是纯类型 + 纯判断，不含 IO。
 */

/** 共用这一套协议的高风险操作。 */
export type HighRiskOperation = 'restore' | 'import' | 'history-migration' | 'bulk-delete'

export const HIGH_RISK_OPERATIONS: readonly HighRiskOperation[] = Object.freeze([
  'restore',
  'import',
  'history-migration',
  'bulk-delete',
])

export const isHighRiskOperation = (value: unknown): value is HighRiskOperation =>
  typeof value === 'string' && (HIGH_RISK_OPERATIONS as readonly string[]).includes(value)

/** 状态机取值（顺序即正常推进顺序；`rolled-back` 是补充分支，不是下一步）。 */
export type TxnState = 'staged' | 'applying' | 'committed' | 'rolled-back'

export const TXN_STATES: readonly TxnState[] = Object.freeze([
  'staged',
  'applying',
  'committed',
  'rolled-back',
])

/** journal 记录：一次高风险事务的**唯一**进度凭据（断点续作与「重复结清」都以它为准）。 */
export type HighRiskJournalRecord = {
  readonly schema: 1
  readonly operation: HighRiskOperation
  readonly scopeId: string
  readonly txId: string
  /** 恢复点 id / 导入批次 id / 迁移 id：幂等与「同一份计划重跑」的锚点。 */
  readonly targetId: string
  readonly state: TxnState
  readonly startedAt: number
  readonly updatedAt: number
  readonly objectCount: number
  /** 计划摘要（对象 id + sha256 的摘要）：同一份计划重跑可识别。 */
  readonly planDigest: string
  /** A witness-backed activation never has before-images to replay. */
  readonly activation?: 'sqlite-witness-v1'
  readonly committedAt?: number
  readonly note?: string
  /** 保护窗口结束时间：此前**旧原件不得回收**（提交后也照样尊重它）。 */
  readonly protectUntil?: number
  /** 结清失败的重试次数：如实记账，不做「已回滚」的假象。 */
  readonly settleAttempts?: number
}

/**
 * 关键步骤名。每一步之后都有一个可注入的失败点（`TxnHook`），
 * 用来模拟「进程正好死在这一步之后」—— 7~9 个点各强杀一次，现场只能是完整旧态或完整新态。
 */
export type TxnStep =
  | 'stage'
  | 'verify-staging'
  | 'journal-staged'
  | 'before-images'
  | 'journal-applying'
  | 'publish-originals'
  | 'apply-structured'
  | 'verify-readback'
  | 'commit-marker'

/** 撤销项类别：**每一类数据都要有同等的后像保护**，缺一类就是缺项。 */
export type UndoEntryKind =
  /** 会话（含消息与分支：一整份 Session） */
  | 'session'
  /** 附件元数据行 */
  | 'attachment-meta'
  /** 附件原件字节（内容寻址仓里的对象） */
  | 'attachment-original'
  /** 草稿 */
  | 'draft'
  /** 用户设置（含自定义指令） */
  | 'settings'
  /** 用户单独素材 appAssets */
  | 'app-asset'
  /** 会话记忆 session_memory */
  | 'session-memory'
  /** 其它结构化记录（迁移 / 批量删除用） */
  | 'record'

export const UNDO_ENTRY_KINDS: readonly UndoEntryKind[] = Object.freeze([
  'session',
  'attachment-meta',
  'attachment-original',
  'draft',
  'settings',
  'app-asset',
  'session-memory',
  'record',
])

/**
 * 一条撤销项 = 一件记录的**前像**。
 *   · `existed: true`  ⇒ 撤销时把 `before`（或 `blobPath` 里的字节）写回去；
 *   · `existed: false` ⇒ 本次是**新增**，撤销时删除它；
 *   · `deleted: true`  ⇒ 本次是**删除**，撤销时按前像重建。
 * 大对象（原件字节 / 素材字节）不进 JSON，落成 `blobPath` 指向的撤销区文件。
 */
export type UndoEntry = {
  readonly kind: UndoEntryKind
  readonly id: string
  readonly existed: boolean
  /** JSON 安全的前像；`existed: false` 时必须是 null。 */
  readonly before: unknown
  readonly deleted?: boolean
  readonly blobPath?: string
  readonly sha256?: string
  readonly byteLength?: number
}

/** 撤销记录（`undo/<txId>/record.json`）：写主库之前必须已经落盘。 */
export type UndoRecord = {
  readonly schema: 1
  readonly operation: HighRiskOperation
  readonly txId: string
  readonly scopeId: string
  readonly createdAt: number
  /** 保护窗口：旧原件在此之前不得回收。 */
  readonly protectUntil: number
  readonly entries: readonly UndoEntry[]
}

/** 结清/回滚的结果：`state` 如实反映 journal 的最终状态，`problems` 非空即未结清干净。 */
export type TxnSettlement = {
  readonly state: 'none' | 'committed' | 'rolled-back'
  readonly note: string
  readonly txId: string | null
  readonly operation: HighRiskOperation | null
}

export type TxnProtocolErrorCode =
  | 'invalid-transition'
  | 'before-image-unreadable'
  | 'before-image-inconsistent'
  | 'staging-write-failed'
  | 'staging-verify-failed'
  | 'journal-write-failed'
  | 'undo-missing'
  | 'rollback-incomplete'
  | 'settle-incomplete'
  | 'writes-blocked'

export class TxnProtocolError extends Error {
  readonly code: TxnProtocolErrorCode
  readonly txId: string | null
  readonly problems: readonly string[]

  constructor(
    code: TxnProtocolErrorCode,
    detail: string,
    options: { readonly txId?: string | null; readonly problems?: readonly string[] } = {},
  ) {
    super(`txn (${code}): ${detail}`)
    this.name = 'TxnProtocolError'
    this.code = code
    this.txId = options.txId ?? null
    this.problems = options.problems ?? []
  }
}

/** 错误描述：只留前 200 字符（日志/提示用，不含正文）。 */
export const describeTxnError = (error: unknown): string =>
  (error instanceof Error ? error.message : String(error)).slice(0, 200)
