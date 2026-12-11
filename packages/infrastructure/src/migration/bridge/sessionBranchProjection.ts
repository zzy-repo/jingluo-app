/**
 * W14-08：会话级分支来源（上游 #831 `branchOf = { sessionId, messageId }`）的**投影 + 三分账**。
 *
 * 为什么要单独一个模块，而不是把判定写在 `reconcile.ts` 里：
 *   1. 对账只需要「数」和「判定」，落库需要「真的 UPDATE 到列上」——两件事的失败面不同
 *      （对账失败 = 拒绝提交；投影失败 = 少了一列值，必须能定位到 sessionId）；
 *   2. 「三分账」是**可复算的算术**：已投影 + 源无分支 + 异常 = 总数。把它写成纯函数，
 *      才能用一条断言钉住「没有条目在分类时被吃掉」——第一处静默丢数据就长在这里；
 *   3. W13-01 当时把 `branchOf` 记成「显式未投影」（只有 payload 保真、没有列可查），
 *      W14-08 加列之后这个结论必须**收口**：同一个字段名从「未投影」变成「已投影」，
 *      判定与计数都得跟着走一遍，不能只改一句话。
 *
 * 三类的判据（每一类都要能定位到具体 sessionId）：
 *   · 已投影：`branchOf` 是对象且 `sessionId` 为非空字符串（`messageId` 允许 null）；
 *   · 源无分支：`branchOf` 缺失 / 为 null —— **正常语义**，不是「丢失」，两列落 NULL；
 *   · 异常：`branchOf` 形状不对（不是对象、sessionId 空/非字符串、messageId 非字符串），
 *     或者同一个会话在 `sessions` 与 `sessionSummaries` 两个 store 里给出的分支来源**不一致**。
 *     异常一律失败关闭：分支来源写坏 = UI 上把「有来源」显示成「没来源」，那是静默降级。
 *
 * 不建外键到 `sessions(id)`（见 `sqlite/schema.ts` 的列注释）：投影的目标行可能**不存在**
 * （父会话已删 / staging 里只有摘要行），此时 `UPDATE ... WHERE id = ?` 影响 0 行，
 * 本模块把它记成 `missingSessionIds` 交给调用方，而不是猜一个父会话塞进去。
 */
import type { SqliteDriverPort } from '../../storage/sqlite/driver.js'
/**
 * 投影目标列名（与 `storage/sqlite/dbSchema.ts` 的 `SESSION_BRANCH_COLUMNS` 逐字相等）。
 *
 * 为什么不 `import` 它：那个真源按约定**仍留在根 `src/`**（`w14-08-branch-column` 直接读它的源码断言
 * 「`PRAGMA foreign_keys` 必须是建库语句数组的第一条」，门面化会当场变红），迁移切片搬进
 * `packages/infrastructure` 之后再用相对路径去够它就是跨包逃逸（MONO-CROSS-PKG-REL），
 * 反向依赖 `@jingluo/core` 更被 MONO-INFRA-NO-DOMAIN 明令禁止。
 *
 * **口径依然只有一个**：改列名必须两处一起改 —— `tests/unit/p4m-migration-ports.test.mjs` 直接读
 * `schema.ts` 的源码核对这两个字面量，漂移当场红（与本文件上方「分支来源写坏 = 静默降级」同一口径）。
 */
const SESSION_BRANCH_COLUMNS = {
  sessionId: 'branch_of_session_id',
  messageId: 'branch_of_message_id',
} as const

/** 旧库里带会话级分支来源的一条行（`store` 是旧 store 名，用于定位「谁说的」）。 */
export type BranchOriginRecord = {
  readonly store: string
  readonly sessionId: string
  readonly branchOf: unknown
}

/** 一条可投影的分支来源。`sessionId` = 子会话，`sourceSessionId` = 父会话。 */
export type SessionBranchOrigin = {
  readonly sessionId: string
  readonly sourceSessionId: string
  /** 分叉点消息；`null` = 从空白会话分叉（W13-05 允许）。 */
  readonly sourceMessageId: string | null
  readonly store: string
}

/** 一条异常：必须能直接定位到哪个会话、哪条 store、为什么。 */
export type SessionBranchAnomaly = {
  readonly sessionId: string
  readonly store: string
  readonly reason: string
}

export type SessionBranchLedger = {
  /** 去重后的会话数（= 已投影 + 源无分支 + 异常）。 */
  readonly total: number
  readonly projected: readonly SessionBranchOrigin[]
  readonly sourceWithoutBranch: readonly string[]
  readonly anomalies: readonly SessionBranchAnomaly[]
  /** 进对账 `detail` 的一句话：三分账 + 双写说明。 */
  readonly detail: string
}

type ParsedBranch =
  | { readonly kind: 'none' }
  | { readonly kind: 'branch'; readonly sourceSessionId: string; readonly sourceMessageId: string | null }
  | { readonly kind: 'anomaly'; readonly reason: string }

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * 解析一个 `branchOf` 值。
 *
 * `undefined` / `null` 都算「没有分支」：旧库里两种写法都出现过（字段不存在 vs 显式空值），
 * 仓库既有口径是「`branchOf` 缺省 = 不是分支会话」，这里沿用，不把它算成异常。
 */
export const parseBranchOrigin = (value: unknown): ParsedBranch => {
  if (value === undefined || value === null) {
    return { kind: 'none' }
  }
  if (!isRecord(value)) {
    return { kind: 'anomaly', reason: `branchOf 不是对象（${typeof value}）` }
  }
  const sessionId = value.sessionId
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    return {
      kind: 'anomaly',
      reason: `branchOf.sessionId 不是非空字符串（${typeof sessionId}：${String(sessionId)}）`,
    }
  }
  const messageId = value.messageId
  if (messageId === undefined || messageId === null || messageId === '') {
    return { kind: 'branch', sourceSessionId: sessionId, sourceMessageId: null }
  }
  if (typeof messageId !== 'string') {
    return {
      kind: 'anomaly',
      reason: `branchOf.messageId 不是字符串也不是 null（${typeof messageId}：${String(messageId)}）`,
    }
  }
  return { kind: 'branch', sourceSessionId: sessionId, sourceMessageId: messageId }
}

/**
 * 三分账（纯函数）。
 *
 * 每个会话**只归一类**，优先级：异常 > 已投影 > 源无分支。理由：一个会话若在
 * `sessions` 里说「没有分支」、在 `sessionSummaries` 里说「从 X 分支而来」，那是源数据自相矛盾，
 * 归到「异常」里点名要比「按某个优先级挑一个」安全——后者会把矛盾洗成正常值。
 *
 * `detail` 里点名两个列名（`sessions.branch_of_session_id` /
 * `sessions.branch_of_message_id`）与 `sessions.payload`：
 * 前者是「投影到哪儿」，后者是「老读路径为什么不会炸」（双写）。
 */
export const summarizeSessionBranchLedger = (records: readonly BranchOriginRecord[]): SessionBranchLedger => {
  const order: string[] = []
  const bySession = new Map<string, BranchOriginRecord[]>()
  for (const record of records) {
    const existing = bySession.get(record.sessionId)
    if (existing === undefined) {
      bySession.set(record.sessionId, [record])
      order.push(record.sessionId)
      continue
    }
    existing.push(record)
  }

  const projected: SessionBranchOrigin[] = []
  const sourceWithoutBranch: string[] = []
  const anomalies: SessionBranchAnomaly[] = []

  for (const sessionId of order) {
    const group = bySession.get(sessionId) ?? []
    const reasons: SessionBranchAnomaly[] = []
    const branches: SessionBranchOrigin[] = []
    for (const record of group) {
      const parsed = parseBranchOrigin(record.branchOf)
      if (parsed.kind === 'anomaly') {
        reasons.push({ sessionId, store: record.store, reason: parsed.reason })
        continue
      }
      if (parsed.kind === 'branch') {
        branches.push({
          sessionId,
          sourceSessionId: parsed.sourceSessionId,
          sourceMessageId: parsed.sourceMessageId,
          store: record.store,
        })
      }
    }
    if (reasons.length > 0) {
      anomalies.push(...reasons)
      continue
    }
    if (branches.length === 0) {
      sourceWithoutBranch.push(sessionId)
      continue
    }
    const distinct = new Set(
      branches.map((branch) => `${branch.sourceSessionId}\u001f${branch.sourceMessageId ?? ''}`),
    )
    if (distinct.size > 1) {
      anomalies.push({
        sessionId,
        store: branches.map((branch) => branch.store).join('+'),
        reason: `两个 store 给出的分支来源不一致：${branches
          .map((branch) => `${branch.store}=${branch.sourceSessionId}/${branch.sourceMessageId ?? 'null'}`)
          .join(' vs ')}`,
      })
      continue
    }
    // 同源重复（`sessions` + `sessionSummaries` 各说一遍且一致）：只投影一次，取第一个。
    projected.push(branches[0] as SessionBranchOrigin)
  }

  const total = order.length
  const detail = `分支来源 ${projected.length} 条已投影到 ${SESSION_BRANCH_COLUMNS.sessionId} / ${SESSION_BRANCH_COLUMNS.messageId}；源无分支 ${sourceWithoutBranch.length} 条（列为 NULL，属正常语义）；异常 ${anomalies.length} 条；sessions.payload 里的 branchOf 双写保留，老读路径不依赖新列`
  return { total, projected, sourceWithoutBranch, anomalies, detail }
}

/** 投影结果：真正 UPDATE 到几行、哪些会话的目标行不存在、哪些异常没被投影。 */
export type SessionBranchProjectionResult = {
  readonly updated: number
  readonly missingSessionIds: readonly string[]
  readonly anomalies: readonly SessionBranchAnomaly[]
  readonly ledger: SessionBranchLedger
}

/**
 * 把账本里「已投影」的那些条目**真正写进列**（一个事务，逐条 UPDATE）。
 *
 * 为什么不是 `INSERT`：会话行由仓储/迁移的会话写入负责建，本函数只补两列；
 * 目标行不存在时**不造行**（造行意味着凭空编一份会话对象），记进 `missingSessionIds`
 * 让调用方决定——这正是「父会话已删、子会话要活着」那条语义的另一面。
 */
export const projectSessionBranches = async (
  driver: SqliteDriverPort,
  ledger: SessionBranchLedger,
): Promise<SessionBranchProjectionResult> => {
  let updated = 0
  const missingSessionIds: string[] = []
  if (ledger.projected.length > 0) {
    await driver.transaction(async (scope) => {
      const statement = await scope.prepare(
        `UPDATE sessions SET ${SESSION_BRANCH_COLUMNS.sessionId} = ?, ${SESSION_BRANCH_COLUMNS.messageId} = ? WHERE id = ?`,
      )
      for (const origin of ledger.projected) {
        const result = await statement.run([origin.sourceSessionId, origin.sourceMessageId, origin.sessionId])
        if (result.changes === 0) {
          missingSessionIds.push(origin.sessionId)
          continue
        }
        updated += 1
      }
    })
  }
  const anomalies = [
    ...ledger.anomalies,
    ...missingSessionIds.map((sessionId) => ({
      sessionId,
      store: 'sessions',
      reason: '投影目标行不存在（会话尚未写进 SQLite，或父会话已删）',
    })),
  ]
  return { updated, missingSessionIds, anomalies, ledger }
}
