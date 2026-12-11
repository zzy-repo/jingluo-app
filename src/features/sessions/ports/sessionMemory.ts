/**
 * 会话删除要用到的**记忆清理端口**（由装配层注入记忆模块的实现）。
 *
 * 为什么端口里只有 `dropSession(sessionId)`：
 * 1. 删除会话时唯一需要的记忆能力就是「把这个会话的记忆全清掉」；
 * 2. 端口里**没有**跨会话方法（没有「清全部」「按 key 清」），所以「删一条会话顺手清掉别人记忆」
 *    这件事在类型上就写不出来 —— 这是安全边界，不是调用方的自觉。
 *
 * 为什么不在 sessions 模块里 import memory 模块：跨 feature 只能走对方 `index.ts`（D01），
 * 而这里连那一步都不需要 —— 端口是结构化的，记忆模块的实现对象直接可赋值（见 `deleteSession`）。
 */
export type SessionMemoryPort = {
  /** 清掉该会话的记忆，返回删掉的条数（供上层提示「已清理 N 条」） */
  dropSession(sessionId: string): Promise<number>
}
