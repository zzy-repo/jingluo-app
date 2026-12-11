import type { Session } from '../../../services/contracts/chat.js'

/**
 * chat 用例需要的最小会话读写面：读一条、写一条。
 *
 * 为什么不复用 F01 的 `SessionStorePort`：F03 不该拥有「列表 / 重命名 / 删除」，
 * 端口越窄，越不可能在编排里顺手删掉一个会话。两者在结构上是同一份实现的子集，
 * 装配层把同一个仓储对象喂给两边即可（TS 结构类型，不需要适配器）。
 */
export type ChatSessionStore = {
  loadSession(id: string): Promise<Session | undefined>
  saveSession(session: Session, guard?: () => boolean): Promise<void>
  /** Persist append-only round start changes or replace only the existing round reply. */
  saveRoundChanges?(session: Session, replyId: string, previous?: Session, guard?: () => boolean): Promise<void>
}
