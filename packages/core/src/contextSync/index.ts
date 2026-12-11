/**
 * `@jingluo/core/contextSync` 的公开出口：V1 热态增量同步（Delta Sync）的纯内存游标跟踪器。
 *
 * 只有纯逻辑：哈希、时钟由调用方注入；零 IO、零平台依赖、零随机。
 * 依赖方向：只允许 import `@jingluo/contracts/*` 与本目录（`MONO-CORE-PURE`）。
 */

export type {
  ContextSyncCallOption,
  ContextSyncDeps,
  ContextSyncPrepareInput,
  ContextSyncPrepared,
  ContextSyncProtocol,
  ContextSyncReason,
  ContextSyncRef,
  ContextSyncTracker,
} from './types.js'
export { canonicalJson } from './canonical.js'
export { createContextSyncTracker } from './tracker.js'
