/**
 * 状态机的**唯一**迁移表（纯函数，无 IO）。
 *
 * 为什么单独一层：恢复与导入原先是两套判据（一个 `state` 字段 + 各自 if 分支），
 * 「什么状态算未结清」「什么时候可以写主库」迟早漂成两套口径 —— 那正是半截数据被当成
 * 已回滚的来源。现在两边都只能走这张表。
 */
import { TxnProtocolError, type TxnState } from './types.js'

const ALLOWED: Record<TxnState, readonly TxnState[]> = {
  // 暂存完成 → 开始写主库（applying）或就地放弃（rolled-back，主库未动）
  staged: ['applying', 'rolled-back'],
  // 写主库中 → 提交，或按撤销记录撤回
  applying: ['committed', 'rolled-back'],
  committed: [],
  'rolled-back': [],
}

export const isTerminalTxnState = (state: TxnState): boolean =>
  state === 'committed' || state === 'rolled-back'

/** `staged` / `applying` = 未结清：**禁止开放业务写入**。 */
export const isPendingTxnState = (state: TxnState): boolean => !isTerminalTxnState(state)

/**
 * 迁移校验：`from === null` 表示「还没有 journal」，只允许进入 `staged`。
 * 同态重写（`from === to`）视作幂等写，放行。
 */
export const assertTxnTransition = (from: TxnState | null, to: TxnState, txId?: string): void => {
  if (from === null) {
    if (to !== 'staged') {
      throw new TxnProtocolError('invalid-transition', `没有 journal 时不能直接进入 ${to}`, {
        txId: txId ?? null,
      })
    }
    return
  }
  if (from === to) {
    return
  }
  if (!ALLOWED[from].includes(to)) {
    throw new TxnProtocolError('invalid-transition', `${from} → ${to} 不是合法迁移`, {
      txId: txId ?? null,
    })
  }
}

/**
 * 此时是否允许写业务数据。
 * 未结清（`staged` / `applying`）一律**不允许** —— 恢复/导入正在改库时叠加写入，
 * 会把补偿变成了「补偿 + 一层新写入」，谁也说不清回滚该回到哪。
 */
export const writesAllowedInState = (state: TxnState | null): boolean => state === null || isTerminalTxnState(state)
