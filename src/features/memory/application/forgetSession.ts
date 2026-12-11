/**
 * 清掉一个会话的全部记忆：**只清该会话**，返回删掉的条数。
 *
 * 这是「删会话 → 连带清理该会话记忆」那条联动的记忆侧实现（上游 #399 / #701）：
 * sessions 模块只声明一个 `SessionMemoryPort`（只要 `dropSession(sessionId)`），
 * 装配层把这里的 `sessionMemoryDropper(store)` 注进去 —— 结构匹配，不需要跨 feature import。
 *
 * 为什么返回条数：删除会话的界面上要说「已清理 N 条记忆」，而不只是「删掉了」。
 * 为什么没有「清全部会话」的入口：那是清库动作，不该由记忆层提供（一次误调就是全用户记忆归零）。
 */
import { requireSessionId } from '../domain/scope.js'
import type { SessionId } from '../domain/memoryRecord.js'
import type { ScopedMemoryStorePort } from '../ports/scopedStore.js'

export type ForgetSessionResult = {
  readonly sessionId: SessionId
  readonly droppedEntries: number
}

export const forgetSession = async (
  deps: { readonly store: ScopedMemoryStorePort },
  sessionId: SessionId
): Promise<ForgetSessionResult> => {
  const scope = requireSessionId(sessionId)
  const droppedEntries = await deps.store.dropSession(scope)
  return { sessionId: scope, droppedEntries }
}

/**
 * 适配成 sessions 模块的 `SessionMemoryPort`（`{ dropSession(sessionId): Promise<number> }`）。
 * 端口形状一致，所以 `deleteSession({ store, memory: sessionMemoryDropper(store) }, id)` 直接可用。
 */
export const sessionMemoryDropper = (
  store: ScopedMemoryStorePort
): { dropSession(sessionId: SessionId): Promise<number> } => ({
  dropSession: async (sessionId) => (await forgetSession({ store }, sessionId)).droppedEntries,
})
