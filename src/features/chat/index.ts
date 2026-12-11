/**
 * F03 chat 的唯一公开入口（D01）。
 *
 * 依赖方向：F03 → contracts、services/chat 的纯计划函数、F02 messages 的 **公开 index**。
 * F01/F02 不得反向依赖本模块；本模块不持有第二份消息树与余额。
 */
export { sendRound } from './application/send.js'
export { regenerateRound } from './application/regenerate.js'
export { editRound } from './application/edit.js'
export { continueRound } from './application/continue.js'
export { stopRound } from './application/stop.js'
export { runRound } from './application/runRound.js'
export { createRoundCancellation, RoundInterrupted, withinRoundStage, ROUND_STAGE_TIMEOUT_MS } from './application/roundLifecycle.js'
export { chatFail, chatOk, describeError } from './domain/result.js'
export { replySwitches } from './domain/switches.js'
export { toReplyError } from './domain/replyError.js'
export type { ChatPorts } from './application/ports.js'
export type { RoundOutcome } from './application/runRound.js'
export type { ChatFailure, ChatFailureCode, ChatResult } from './domain/result.js'
export type { ReplySwitches } from './domain/switches.js'
export type {
  Cancellation,
  ChatContext,
  ChatRoundRequest,
  ChatStreamEvent,
  ChatTransport,
} from './ports/chatTransport.js'
export type { ChatRoundRegistry } from './ports/chatRoundRegistry.js'
export type { ChatSessionStore } from './ports/chatSessionStore.js'
