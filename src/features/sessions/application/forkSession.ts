import { toSessionSummary, type SessionSummary } from '../../../services/contracts/chat.js'
import {
  planBranchSession,
  unavailableAttachmentIds,
  type BranchOrigin,
  type SessionIdSource,
} from '../domain/fork.js'
import { describeError, sessionFail, sessionOk, type SessionResult } from '../domain/result.js'
import { openSession } from './openSession.js'
import type { SessionStorePort } from '../ports/sessionStore.js'
import type { SessionClock } from '../ports/clock.js'

/**
 * 附件可用性端口：回答「这份附件原件还在本机吗」。
 *
 * 只声明一个同步布尔判定：fork 只是在**复制引用**，不需要读字节，也不需要知道原件的名字/大小。
 * 端口缺省时用例照常分叉，`unavailableAttachmentIds` 返回空数组 —— 但那个空数组的语义是
 * **「没有声明谁不可用」**，不是「全部可用」，装配层应当注入它（界面据此显示「附件不可用」）。
 */
export type AttachmentAvailabilityPort = {
  hasLocalOriginal(attachmentId: string): boolean
}

/**
 * fork 用例的返回值：会话摘要 + 分叉点数字 + 附件降级信息。
 *
 * 为什么是 `SessionSummary` 的**超集**而不是另起一个壳：调用方（列表刷新 / 跳到新会话）
 * 要的就是一份摘要；分叉点数字与不可用附件是给确认弹层与消息区的补充信息。
 * 合成一个对象的好处是「新会话 id」只有一个来源，不会出现 `value.id` 与 `value.summary.id` 打架。
 */
export type ForkSessionOutcome = SessionSummary & {
  /** 我从哪条会话的哪条消息处来（父会话里的原 messageId） */
  readonly branchOf: BranchOrigin
  /** 带入 N 条 / 分叉点之后不带入 M 条 */
  readonly branchPoint: { readonly kept: number; readonly dropped: number }
  /** 引用但原件不在本机的附件 id（界面降级成「附件不可用」，不抛错） */
  readonly unavailableAttachmentIds: readonly string[]
}

/**
 * 用例：从某条消息处分叉出一个新会话。
 *
 * 顺序：读源会话 → 域内规划（只读源、产出新对象）→ 落盘新会话。
 * 落盘失败时返回明确错误，绝不把「只在内存里存在过」的分支当成功
 * （否则用户分出去的分支刷新就没了）。
 *
 * 源会话全程只出现在 `openSession` 的返回值里：本用例没有 `saveSession(source)` 这一步，
 * 「复制不是移动」因此在编排层面也成立，而不只是域函数的自觉。
 */
export const forkSession = async (
  ports: {
    store: SessionStorePort
    clock: SessionClock
    ids: SessionIdSource
    attachments?: AttachmentAvailabilityPort
  },
  input: { sessionId: string; atMessageId?: string; title?: string }
): Promise<SessionResult<ForkSessionOutcome>> => {
  const opened = await openSession(ports, input.sessionId)
  if (!opened.ok) {
    return opened
  }
  const now = ports.clock.now()
  const plan = planBranchSession(opened.value, input.atMessageId, ports.ids, now)
  if (plan === null) {
    return sessionFail(
      'fork-point-not-found',
      `锚点 ${input.atMessageId ?? '(末条)'} 不在会话 ${input.sessionId} 的可见路径上`,
      input.sessionId
    )
  }
  const attachments = ports.attachments
  const missing =
    attachments === undefined
      ? []
      : unavailableAttachmentIds(plan.session.messages, (id) => attachments.hasLocalOriginal(id))
  const session = { ...plan.session, title: input.title?.trim() || plan.session.title }
  try {
    await ports.store.saveSession(session)
  } catch (error) {
    return sessionFail(
      'session-store-failed',
      `saveSession(fork) failed: ${describeError(error)}`,
      plan.session.id
    )
  }
  return sessionOk({
    ...toSessionSummary(session),
    branchOf: plan.session.branchOf as BranchOrigin,
    branchPoint: { kept: plan.point.kept, dropped: plan.point.dropped },
    unavailableAttachmentIds: missing,
  })
}
