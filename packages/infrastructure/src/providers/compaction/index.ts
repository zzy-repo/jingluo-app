/**
 * 压缩端口（C3）对外唯一出口：`@jingluo/infrastructure/providers/compaction`。
 *
 * 为什么要有这个 index：装配层（`apps/mobile/src/shell/adapters/compactionDeps.ts`）只需要一个包名，
 * 不该知道内部按职责切成了几个文件（拆得太细是为了维护性，不是为了给调用方加认知负担）。
 * 目录内各文件的边界写在各自文件头；这里只做出口，不含任何实现。
 *
 * 只导出「真的有人要用的」：
 *   · 适配器工厂（后端 / BYOK 直连）与它们的依赖类型；
 *   · 端点解析与 URL 拼装（装配层要 `endpoints` 与 `targetMaxTokens`，也必须先过校验）；
 *   · 幂等键与取消作用域（装配层的去重表与「一键撤在途」直接依赖它们）。
 * 契约类型**不在这里重新声明**：谁需要 `CompactionExecuteInput` 之类，从
 * `@jingluo/contracts/context` 直接 import —— 出口再抄一遍就是第二次镜像。
 */
export { createCancellationScope } from './cancellation.js'
export type { AdapterCancellation, CompactionCancellationScope } from './cancellation.js'

export { computeBisectionIdempotencyKey, computeCompactionIdempotencyKey } from './idempotency.js'

export { buildCompactionUrl, resolveContextCompactionEndpoints } from './endpoints.js'

export {
  backoffDelayMs,
  bisectionBudgetMs,
  buildDegradedResult,
  classifyFailure,
  classifyStatus,
  createCompactionCircuitBreaker,
  readTransportFailure,
  splitForBisection,
  waitOrCancel,
} from './resilience.js'
export type {
  ClassifiedFailure,
  CompactionCircuitBreaker,
  CompactionLog,
  TransportFailure,
} from './resilience.js'

export { buildCompactBody, describeCancellation, sendCompactRequest, serializeTurn } from './httpTransport.js'
export type { CompactAttempt, CompactionJsonTransport } from './httpTransport.js'

export { mergeCompactedResults, parseCompactedResult, parseSummary } from './summaryCodec.js'

export { createBackendCompactionAdapter } from './backendAdapter.js'
export type { BackendCompactionAdapter, BackendCompactionAdapterDeps } from './backendAdapter.js'

export { createDirectModelCompactionAdapter, renderCompactionBlock } from './directAdapter.js'
export type { DirectCompactionDeps, DirectCompactionEndpoint } from './directAdapter.js'
