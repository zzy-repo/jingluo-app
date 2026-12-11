/**
 * F12 反馈：草稿 / 预览 / 导出 / 提交 —— 类型与端口。
 *
 * 为什么要有这一层：反馈弹窗现在的逻辑散在 `components/settings/FeedbackDialog.tsx` 里，
 * 「哪些字段会离开本机」这件事只能靠读组件代码猜。这里把它收成一条可断言的链路：
 *
 *   draft（用户填的）→ preview（用户点「查看要上传的内容」）→ submit（只有预览过的草稿能提交）
 *
 * 三条硬约束（改代码前先读）：
 * 1. **默认不上传隐私内容**：正文 / 联系方式只有草稿里 `allowUserContent === true` 才进载荷；
 *    否则载荷里的 `userContent` 恒为 `null`（不是空串，空串会让人以为「传了个空字段」）。
 * 2. **诊断必须经脱敏端口**：本层不做脱敏，只接受注入的 `RedactorPort`；
 *    没接端口 = 没有诊断可传（`diagnostics-missing`），不回落到「没脱敏的原始数据」。
 * 3. **没有预览不提交**：`FeedbackPreview.draftFingerprint` 必须与当前草稿一致，
 *    否则拒绝上传并提示重新预览 —— 防的是「预览看的是 A 版、上传的却是 B 版」。
 *
 * 本层零 IO、零网络：提交走注入的 `FeedbackSubmitPort`，采集走注入的 `FeedbackDiagnosticsPort`。
 * 具体接线（diagnostics/transport.http.ts）不在本包，见报告「跨 WP 依赖」。
 */
import type { FeedbackCategory } from '../../services/diagnostics/types.js'

/** 载荷 schema 版本：与后端 `POST /api/v1/feedback` 的 schema 对齐，改字段必须同步升版本。 */
export const FEEDBACK_UPLOAD_SCHEMA_VERSION = 1

/** 正文长度上限：后端按 4000 字符截断，本地先截，避免用户以为全传上去了。 */
export const MAX_FEEDBACK_DESCRIPTION_CHARS = 4000
/** 联系方式长度上限：邮箱 / QQ 号都够用，超长的一律截断而不是拒收。 */
export const MAX_FEEDBACK_CONTACT_CHARS = 200

/** 用户填写的原始输入（组件直接透传，本层负责归一）。 */
export type FeedbackDraftInput = {
  description: string
  category: FeedbackCategory
  contact?: string
  /**
   * 用户是否明确同意「把正文和联系方式一起上传」。
   * 缺省（含 undefined）按 false 处理 —— 隐私默认值宁可少传。
   */
  allowUserContent?: boolean
}

/** 归一后的草稿。`updatedAt` 由注入的 clock 给出，本层不读系统时钟。 */
export type FeedbackDraft = {
  description: string
  category: FeedbackCategory
  contact: string
  allowUserContent: boolean
  updatedAt: number
}

/** 已脱敏的诊断视图：`fields` 让界面能如实列出「到底传了哪几类信息」。 */
export type FeedbackDiagnostics = {
  redacted: Record<string, unknown>
  fields: readonly string[]
  /** 被脱敏端口替换掉的字符串条数；0 表示确实没有命中任何敏感内容（不等于"没脱敏"）。 */
  redactedCount: number
}

/** 预览：用户点「查看要上传的内容」后得到的唯一凭据。 */
export type FeedbackPreview = {
  /** 草稿指纹；提交时逐字比较，不一致就要求重新预览。 */
  draftFingerprint: string
  includesUserContent: boolean
  diagnostics: FeedbackDiagnostics
  /** 未获同意时恒为 null。 */
  userContent: { description: string; contact: string } | null
  previewedAt: number
}

/** 上传载荷：字段集合固定，别顺手加「设备 id」这类没有脱敏口径的东西。 */
export type FeedbackUpload = {
  schemaVersion: typeof FEEDBACK_UPLOAD_SCHEMA_VERSION
  category: FeedbackCategory
  diagnostics: Record<string, unknown>
  userContent: { description: string; contact: string } | null
  draftFingerprint: string
  submittedAt: number
}

/** 拒绝提交的机器可读原因（界面据此给一句能行动的话，不显示「提交失败」了事）。 */
export type FeedbackRefusalCode =
  | 'preview-required'
  | 'diagnostics-missing'
  | 'unredacted-diagnostics'
  | 'forbidden-user-content'
  | 'transport-failed'
  | 'transport-invalid'

export type FeedbackSubmitOutcome =
  | { ok: true; id: string }
  | { ok: false; code: FeedbackRefusalCode; detail: string }

/** 诊断采集端口：失败必须抛错（本层不当成「没有诊断」，也不会拿空对象顶替）。 */
export interface FeedbackDiagnosticsPort {
  collect(): Promise<Record<string, unknown>>
}

/** 上传端口：只认 `ok:true` + 非空 id 为成功。 */
export interface FeedbackSubmitPort {
  send(request: FeedbackUpload): Promise<{ ok: true; id?: string } | { ok: false; error: string }>
}

/** 预览阶段的统一错误：`code` 用于界面区分「诊断采集失败」与「端口拒绝」。 */
export class FeedbackPreviewError extends Error {
  readonly code: 'diagnostics-missing' | 'diagnostics-failed'

  constructor(code: FeedbackPreviewError['code'], detail: string) {
    super(`feedback preview failed (${code}): ${detail}`)
    this.name = 'FeedbackPreviewError'
    this.code = code
  }
}
