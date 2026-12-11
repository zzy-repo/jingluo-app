/**
 * 过渡期兼容门面（decouple/w1-lane-a-infra）：契约真源已迁到
 * `packages/contracts/src/diagnosticsPorts.ts`（子路径 `@jingluo/contracts/diagnosticsPorts`）。
 * 保留本路径只为不打断既有调用方（`src/features/feedback/draft.ts`、`t4-diagnostics-sink`
 * 等合同测试）；移动壳已改走包名，其余调用方收口后再删这个文件。
 */
export * from '../../../packages/contracts/src/diagnosticsPorts.js'
