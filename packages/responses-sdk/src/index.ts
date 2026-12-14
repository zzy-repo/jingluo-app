/**
 * SR（vLLM Semantic Router）增量续接 SDK 的唯一入口。
 *
 * 对外只有两件事：
 * 1. `ResponsesContinuationSdk` —— 决定每轮发全量还是增量，并管理内存续接点；
 * 2. `mapResponsesFrame` 等纯函数 —— 把 SR 的流帧翻成鲸落内部事件。
 *
 * 它不发 HTTP、不碰存储、不改宿主历史。默认关闭；只有显式配置且确认支持
 * Responses 的 SR 端点才 `enabled: true`，其余部署每一轮都退回原来的请求格式。
 */
export {
  DEFAULT_CONTINUATION_MAX_AGE_MS,
  ResponsesContinuationSdk,
  nextInputOf,
} from './continuation.js'

export {
  ResponsesGateway,
  type AttemptEvidence,
  type FetchLike,
  type GatewayConfig,
  type ResponsesTimeouts,
  type ResponsesTimingEvent,
  type RoundResult,
  type RoundStatus,
  type SendOptions,
} from './gateway.js'

export {
  ResponsesStreamError,
  extractNeedFullContextPermit,
  isContinuationInvalid,
  isNeedFullContext,
  mapResponsesFrame,
  toMessageUsage,
  type ResponsesStreamFrame,
} from './eventMap.js'

export { fingerprintOf } from './hash.js'

export type {
  CommitInput,
  PendingCommit,
  CommitOutcome,
  CommitRejection,
  ContinuationKey,
  ContinuationPoint,
  PreparedReason,
  PreparedRound,
  RequestSemantics,
  ResponsesInputItem,
  ResponsesMessageItem,
  ResponsesRequest,
  ResponsesTool,
  ResponsesToolChoice,
  RoundLineage,
  RoundRequest,
  SdkConfig,
} from './types.js'
