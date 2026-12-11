/**
 * 诊断服务对**包外**（apps/mobile）的公开出口。
 *
 * 为什么要有这个桶：`src/services/diagnostics/` 一直是「一个功能一个文件」的平铺目录，没有
 * barrel —— `collector / fields / reasons / types / logView / export / redact` 各开各的门。
 * 这在 Web 壳里没问题（同一个包内的相对路径不越界），但移动壳是**另一个包**：`apps/mobile`
 * 里每处 `../../../../src/services/diagnostics/<某文件>.js` 都是一条越过包边界的相对 import，
 * 会被 `check-mono-boundaries`（MONO-CROSS-PKG-REL）与 `check-mobile-imports` 各记一笔债务。
 * 2026-12-03 的一轮并发改动（c37aff89 / b2c721b4 / 7b23a938 / 6ec0bf81）四个文件各自伸手取了
 * 日志函数，一口气加了 10 条越界边，把两条棘轮都顶红了 —— 根因就是「没有唯一出口」。
 *
 * 收口口径（同 `apps/mobile/src/presentation/accounts/rateLimit.ts` 的先例）：
 *   1. 本文件是根 `src` 侧**唯一**的公开面：只再导出移动壳真正要用的符号，不 `export *`，
 *      免得将来诊断内部加个实现细节就悄悄变成包外 API；
 *   2. 类型一律带 `type` 修饰再导出 —— 移动壳里只借类型的文件（`mobileDiagnostics` /
 *      `productionAssembly`）保持 `import type`，编译后整条 import 被擦掉，不会因为借道这里
 *      就把 `collector`（连带 Capacitor / IndexedDB）拖进自己的运行时依赖图；
 *   3. 语义原样透传：这里不重写任何判据、不改任何默认值，「记什么」留在 `collector.ts`，
 *      「字段怎么拼」留在 `fields.ts`，「原因码」留在 `reasons.ts`。
 *
 * 等「根 src 收口」切片把诊断服务搬进包时，改的只是本文件的一行 export 源，移动壳不用动。
 */

// 埋点入口：记一条事件 / 记一条错误 / 记一条用户动作 / 脱敏遥测与计费异常上报 / 两步透明反馈
export {
  configureTelemetry,
  createFeedbackDiagnosticPreview,
  enqueueTelemetry,
  flushTelemetryBatch,
  getTelemetryQueue,
  record,
  recordAction,
  recordBillingDeliveryFailed,
  recordError,
  scrubTelemetryPayload,
  submitFeedbackToGateway,
  type BillingDeliveryFailedInput,
  type FeedbackDiagnosticContext,
  type FeedbackDiagnosticPreview,
  type SubmitFeedbackOptions,
  type SubmitFeedbackResult,
  type TelemetryConfig,
  type TelemetryEvent,
  type TelemetryFlushRequest,
  type TelemetryFlushResult,
  type TelemetryPriority,
  type TelemetryStoragePort,
  type TelemetryTransport,
} from './collector.js'
// meta 拼装（脱敏、截断、上限都在源文件里判）
export { buildMeta } from './fields.js'
// 机器可读原因码（`LogReason` 是它的字面量并集）
export { REASON, type LogReason } from './reasons.js'
// 条目 / 快照的形状与版本号
export {
  FEEDBACK_SCHEMA_VERSION,
  type EventKind,
  type LogEntry,
  type LogLevel,
  type LogSnapshot,
  type SystemInfo,
} from './types.js'
// 日志视图（筛选 / 分组 / 复制的纯函数，界面层用）
export {
  buildLogView,
  formatEntryForCopy,
  isFilterActive,
  kindsPresent,
  toggleSelection,
  type LogFamily,
} from './logView.js'
// 反馈导出载荷（脱敏后的快照 → 可直接落盘的文本）
export { buildFeedbackExport } from './export.js'
// 脱敏规则本体（零依赖文件，反馈提交路径的 redactor 端口用它）
export { redact } from './redact.js'
