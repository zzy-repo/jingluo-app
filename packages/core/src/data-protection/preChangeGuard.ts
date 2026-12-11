/**
 * S07 / L5：破坏性操作前的固定恢复点（变更前保护）。
 *
 * 口径只有一条，但必须机械成立：**完整快照验证通过之后，才允许执行破坏性操作**。
 *
 * 为什么不能「先备份再干活」就算完：`capture()` 返回成功只说明「字节写出去了」（端口的 resolve
 * 什么也证明不了 —— 它可能是空实现、可能写完就坏了）。真正决定用户能不能回滚的是**对账**：
 * 逐对象读回、长度与 sha256 对齐、依赖不缺、清单认证通过。所以本模块把顺序钉成：
 *
 *     固定恢复点 → 独立验证 → （全过）才执行 → 执行失败也把恢复点 id 带回去
 *                ↘（任一条不过）**绝不执行**，原样返回失败原因
 *
 * 三条不做的事：
 *   1. 不「尽力而为地先执行」—— 快照没过就动手，等于把「有回滚点」这件事变成谎话；
 *   2. 不把 `capture` 的自称值当验证结果（`verifiedObjects` / `failures` 必须来自独立对账）；
 *   3. 不在失败时悄悄丢掉恢复点 id —— 用户需要知道「有个半成品点，但它读不回来」。
 */

/** 一次「变更前固定点」的验证事实（由调用方用独立对账产出，不是 capture 的自称值）。 */
export type ProtectionPointFacts = {
  readonly backupId: string
  /** 清单的提交状态；只有 `COMMITTED` 才可能通过。 */
  readonly commitState: string
  /** 清单声明要有的对象数。 */
  readonly declaredObjects: number
  /** 真正读回并核过摘要的对象数。 */
  readonly verifiedObjects: number
  /** 对账失败码（空数组 = 全过）。 */
  readonly failures: readonly string[]
  /** 认证（AEAD tag / 签名）是否通过。 */
  readonly authenticationPassed: boolean
}

export type ProtectionPointProblem = {
  readonly code:
    | 'no-point'
    | 'not-committed'
    | 'objects-unverified'
    | 'authentication-failed'
    | 'capture-failed'
    | 'operation-failed'
  readonly detail: string
  readonly failures?: readonly string[]
}

export type PreChangeGuardOutcome<T> =
  | {
      readonly ok: true
      readonly protectionPointId: string
      readonly verifiedObjects: number
      readonly value: T
    }
  | {
      readonly ok: false
      readonly protectionPointId: string | null
      readonly problem: ProtectionPointProblem
    }

export type PreChangeGuardDeps<T> = {
  /** 破坏性操作名（`import-overwrite` / `clear-history` / `pre-restore` …），只进日志与结果。 */
  readonly operation: string
  /** 固定恢复点并做独立对账；返回 null = 没有固定成功（不得继续）。 */
  readonly capturePoint: () => Promise<ProtectionPointFacts | null>
  /** 真正的破坏性动作。**只有验证全过才会被调用**。 */
  readonly runOperation: () => Promise<T>
}

/** 判定一份保护点够不够格挡在破坏性操作前面（纯函数，便于单测逐条钉住）。 */
export const judgeProtectionPoint = (facts: ProtectionPointFacts | null): ProtectionPointProblem | null => {
  if (facts === null || facts === undefined) {
    return { code: 'no-point', detail: '没有固定出恢复点：拒绝执行破坏性操作' }
  }
  if (facts.commitState !== 'COMMITTED') {
    return { code: 'not-committed', detail: `恢复点未提交（${facts.commitState}）：拒绝执行破坏性操作` }
  }
  const failures = facts.failures ?? []
  if (failures.length > 0) {
    return {
      code: 'objects-unverified',
      detail: `恢复点对账失败：${failures.join('; ')}`,
      failures,
    }
  }
  if (!(facts.verifiedObjects > 0) || facts.verifiedObjects !== facts.declaredObjects) {
    return {
      code: 'objects-unverified',
      detail: `只核了 ${facts.verifiedObjects} / ${facts.declaredObjects} 个对象：验证没走完，拒绝执行破坏性操作`,
    }
  }
  if (facts.authenticationPassed !== true) {
    return { code: 'authentication-failed', detail: '恢复点未通过认证（清单可能被替换）：拒绝执行破坏性操作' }
  }
  return null
}

/**
 * 变更前保护的主入口。**先固定、先验证、后执行**；验证不过时 `runOperation` 一次都不会被调用
 * （用例用「执行计数必须为 0」钉住这一点，而不是只断言返回值）。
 */
export const guardDestructiveOperation = async <T>(
  deps: PreChangeGuardDeps<T>
): Promise<PreChangeGuardOutcome<T>> => {
  let facts: ProtectionPointFacts | null
  try {
    facts = await deps.capturePoint()
  } catch (err) {
    return {
      ok: false,
      protectionPointId: null,
      problem: { code: 'capture-failed', detail: `固定恢复点失败：${String(err).slice(0, 200)}` },
    }
  }
  const problem = judgeProtectionPoint(facts)
  if (problem !== null) {
    return { ok: false, protectionPointId: facts?.backupId ?? null, problem }
  }
  const point = facts as ProtectionPointFacts
  let value: T
  try {
    value = await deps.runOperation()
  } catch (err) {
    // 操作自己失败：恢复点 id 照样带回 —— 「有这个点」和「操作成功」是两件事。
    return {
      ok: false,
      protectionPointId: point.backupId,
      problem: { code: 'operation-failed', detail: `破坏性操作 ${deps.operation} 执行失败：${String(err).slice(0, 200)}` },
    }
  }
  return { ok: true, protectionPointId: point.backupId, verifiedObjects: point.verifiedObjects, value }
}
