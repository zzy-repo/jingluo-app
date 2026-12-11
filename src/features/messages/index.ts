/**
 * F02 messages 的唯一公开入口（D01）。依赖方向：本模块 → contracts / services/chat 的纯切片。
 * 新增导出等于扩大契约面，必须同步 README 与 05 §4 的 F02 行。
 */
export { appendMessage } from './application/append.js'
export { editMessage } from './application/edit.js'
export { selectMessageVersion } from './application/selectVersion.js'
export { applyEvent } from './application/applyEvent.js'
export { settleReply } from './application/settle.js'
export { branchOf } from './application/branchOf.js'
export { replaceMessage } from './domain/messageTree.js'
export { messageFail, messageOk, describeError } from './domain/result.js'
export type { MessageFailure, MessageFailureCode, MessageResult } from './domain/result.js'
export type { MessageClock, MessageIdPort } from './ports/clock.js'
export type { SessionExistencePort } from './ports/existence.js'
export type { SettledStatus, SettleOutcome } from './application/settle.js'
