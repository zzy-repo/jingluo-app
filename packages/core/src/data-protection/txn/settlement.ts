/**
 * 启动闸门（settlePending）的**唯一清单**：谁有未结清的高风险事务，就在这里登记。
 *
 * 缺陷来源（复审第 4 条）：启动闸门只 `settlePendingImport()` —— 恢复事务停在 `applying`
 * 时启动照样放行，用户在「恢复改了一半」的库上继续写。而恢复的撤销执行器（草稿/设置/素材/
 * 记忆的写回）只有装配 `createMobileDataProtectionDeps` 的那层知道，闸门拿不到。
 *
 * 所以做成登记制：每个高风险操作的装配方在**构造时**登记自己的结清器（一进程一份，
 * 同 key 后者替换前者 —— 重新装配即换新的），闸门只管挨个跑，任何一个失败就整体抛错
 * ⇒ 装配失败 ⇒ 不进入正常模式（不静默放行）。
 */
import { describeTxnError, TxnProtocolError, type TxnSettlement } from './types.js'

export type SettlementParticipant = {
  /** 结清器归属（日志/诊断用），例如 `restore` / `import`。 */
  readonly name: string
  /** 该结清器消费哪个暂存区根（只用于去重与诊断，不参与判定）。 */
  readonly stagingRoot: string
  settle(): Promise<TxnSettlement>
}

const participants = new Map<string, SettlementParticipant>()

const keyOf = (participant: SettlementParticipant): string => `${participant.stagingRoot}|${participant.name}`

/** 登记结清器；返回注销函数（测试收尾用）。同 key 覆盖：重新装配 = 换新的那一份。 */
export const registerSettlementParticipant = (participant: SettlementParticipant): (() => void) => {
  const key = keyOf(participant)
  participants.set(key, participant)
  return () => {
    if (participants.get(key) === participant) {
      participants.delete(key)
    }
  }
}

/** 当前登记的结清器（诊断/自检用）。 */
export const listSettlementParticipants = (): readonly string[] => [...participants.keys()].sort()

/** 只清空登记表（测试隔离用；不碰任何 journal）。 */
export const resetSettlementParticipants = (): void => {
  participants.clear()
}

/**
 * 逐个结清。**失败关闭**：任何一个结清器抛错就整体抛错（携带已结清的部分结果），
 * 调用方（装配层）必须据此拒绝进入正常模式。
 */
export const settleAllPending = async (): Promise<readonly TxnSettlement[]> => {
  const settled: TxnSettlement[] = []
  for (const key of [...participants.keys()].sort()) {
    const participant = participants.get(key)
    if (participant === undefined) {
      continue
    }
    try {
      settled.push(await participant.settle())
    } catch (error) {
      const detail = error instanceof TxnProtocolError ? error.message : describeTxnError(error)
      throw new TxnProtocolError(
        'settle-incomplete',
        `启动闸门结清「${participant.name}」失败，拒绝进入正常模式：${detail}`,
        {
          txId: error instanceof TxnProtocolError ? error.txId : null,
          problems: error instanceof TxnProtocolError ? error.problems : [describeTxnError(error)],
        },
      )
    }
  }
  return settled
}

/** 汇总口径：有任何一个 rolled-back 就报 rolled-back，否则有 committed 报 committed，全 none 报 none。 */
export const summarizeSettlements = (settled: readonly TxnSettlement[]): TxnSettlement => {
  const rolledBack = settled.filter((item) => item.state === 'rolled-back')
  if (rolledBack.length > 0) {
    return {
      state: 'rolled-back',
      note: rolledBack.map((item) => item.note).join('; '),
      txId: rolledBack[0]?.txId ?? null,
      operation: rolledBack[0]?.operation ?? null,
    }
  }
  const committed = settled.filter((item) => item.state === 'committed')
  if (committed.length > 0) {
    return {
      state: 'committed',
      note: committed.map((item) => item.note).join('; '),
      txId: committed[0]?.txId ?? null,
      operation: committed[0]?.operation ?? null,
    }
  }
  return {
    state: 'none',
    note: settled.length === 0 ? '没有登记任何结清器' : settled.map((item) => item.note).join('; '),
    txId: null,
    operation: null,
  }
}
