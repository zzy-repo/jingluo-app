/**
 * 聊天域**公开契约面**（Wave2 / lane-c-chat）。
 *
 * 为什么要有这个文件：`apps/mobile/src/presentation/chat/**` 此前直接用相对路径抓
 * `services/chat/pure/*`、`view.ts`、`pureMessages.ts`、`describe.ts`、`replyErrorReport.ts`
 * 这些**内部实现文件**（`check-mobile-imports.mjs` 把它们算成「深引」，72 条 presentation 深引里
 * chat 域占了 12 条）。深引的问题是视图层可以跟着实现文件的拆分自由漂移：真源换个文件名，
 * 移动壳就整片编译不过，而这层耦合在门禁上只体现为数字，看不出谁在越界。
 *
 * 口径（刻意窄，不写 `export *`）：
 *   · 只导出**视图层真正会调用**的纯函数与它们的返回类型 —— 纯逻辑、无 store、无 React、无 IO；
 *   · `background.ts`（zustand store + IndexedDB）、`appAssets.ts`（IndexedDB 读写）**不在这里**：
 *     把持久化栈挂到聊天域的纯契约面上，会让任何一个只想拿 `buildReplyView()` 的消费者
 *     把整条存储链拖进打包图。它们的收口要等 `services/chat` 按子域再拆目录，见 Wave2 记录。
 *
 * 新增导出前先自问：它是「视图层需要的聊天域契约」还是「某个实现的内部细节」？后者不要加。
 */

// 消息/会话层的纯投影（无 IO，只吃 Session 数据）
export {
  buildMessageVersions,
  getVisibleMessages,
  type MessageVersions,
  type SessionDamage,
} from './pureMessages.js'

// 回复生命周期纯函数：能不能续写、取正文、收尾封口、交付裁决与历史上下文瘦身
export {
  canContinueReply,
  evaluateDeliveryVerdict,
  getReplyText,
  settleReply,
  settleReplyWithVerdict,
  type DeliveryEvaluation,
  type DeliveryVerdict,
} from './pure/reply.js'
export { slimHistoryMessages, slimWebSearchToolResultBlock } from './pure/requestBody.js'

// 回复渲染视图（时间线/来源/正文）—— 旧壳 useReplyView 的底层真源
export {
  buildReplyView,
  getAreaTitle,
  getSiteName,
  getTotalThinkingSeconds,
  isDeepSearchKind,
  isImageSearchKind,
  type ReplyView,
  type Source,
  type Step,
  type ToolStatus,
} from './view.js'

// 等待阶段文案（纯组合，句子本身仍走 i18n）
export { composeWaitNotice, waitTierLine, type WaitHint, type WaitStage } from './pure/waitStage.js'

// 思考过程三档显隐的判定真源
export {
  hasThinkingContent,
  resolveThinkingLayout,
  selectVisibleSteps,
  type ThinkingDisplay,
  type ThinkingLayout,
} from './pure/thinkingDisplay.js'

// 断流/失败提示条：把一条 AssistantMessage 描述成可渲染的 Notice
export { describeReply, type Notice } from './describe.js'

// 错误上报片段：结构化诊断文本（纯字符串拼装，脱敏在 diagnostics/redact）
export {
  buildReplyErrorReport,
  buildUpstreamSnippet,
  isStreamingFailure,
  parseUpstreamRequestId,
  type ReplyErrorReportInput,
} from './replyErrorReport.js'

// 聊天域数据类型（真源在 services/contracts/chat.ts，这里只是按域再聚合一次）
export type {
  AssistantMessage,
  FileAttachment,
  Message,
  ReplyBlock,
  ReplyStatus,
  Session,
  SessionSummary,
  ThinkingPart,
  UserMessage,
} from './types.js'
