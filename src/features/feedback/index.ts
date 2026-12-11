/**
 * F12 反馈模块的唯一入口。
 * 用法（界面侧）：createFeedbackDraft → previewFeedback（用户点「查看要上传的内容」）→ submitFeedback。
 * 导出走 exportFeedbackBundle；三者都不碰网络与存储，接线由调用方注入端口。
 */
export * from './types.js'
export * from './draft.js'
export * from './submit.js'

/**
 * `FeedbackCategory`（bug / feature / other）是反馈载荷的分类字段，语义归 F12。
 *
 * 定义仍在 `services/diagnostics/types.ts`（诊断上传与反馈共用同一张分类表，不在这里
 * 再写一份，避免两处字面量分叉）；本入口只把它转出来，这样移动壳的反馈界面
 * （`presentation/settings/FeedbackSheet.tsx` / `feedbackRuntime.ts` / `feedbackDraftStore.ts`）
 * 取这个类型时走 F12 的公开入口，而不是继续深引诊断服务的内部文件。
 */
export type { FeedbackCategory } from '../../services/diagnostics/types.js'
