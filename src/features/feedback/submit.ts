/**
 * F12 反馈：提交（失败关闭）。
 *
 * 六个拒绝理由都是「宁可让用户重试一次」的场景，任何一条不满足都不发网络请求：
 *   1. 没有预览 / 预览与当前草稿不一致 → preview-required
 *   2. 脱敏后仍有可疑敏感值        → unredacted-diagnostics
 *   3. 未获同意却带了正文          → forbidden-user-content
 *   4. 端口抛错 / 返回 ok:false    → transport-failed
 *   5. 端口返回「成功」却没有回执 id → transport-invalid
 *
 * 关键点：**成功只认 `ok:true` + 非空 id**。一个只返回 `{ok:true}` 的端口不算送达 ——
 * 没有回执 id 的实现等于没有证据，把它当成功就是伪造完成（B24 同类问题）。
 */
import { feedbackDraftFingerprint, findUnredactedLeaks } from './draft.js'
import {
  FEEDBACK_UPLOAD_SCHEMA_VERSION,
  type FeedbackDraft,
  type FeedbackPreview,
  type FeedbackRefusalCode,
  type FeedbackSubmitOutcome,
  type FeedbackSubmitPort,
  type FeedbackUpload,
} from './types.js'

export type SubmitDeps = {
  /** 用户点「发送」之前刚看过的那份预览；`null` 表示没预览过。 */
  preview: FeedbackPreview | null
  port: FeedbackSubmitPort
  now: () => number
}

const refuse = (code: FeedbackRefusalCode, detail: string): FeedbackSubmitOutcome => ({
  ok: false,
  code,
  detail,
})

export const submitFeedback = async (
  draft: FeedbackDraft,
  deps: SubmitDeps
): Promise<FeedbackSubmitOutcome> => {
  const { preview } = deps
  if (!preview) {
    return refuse('preview-required', '没有预览：必须先让用户看到要上传的内容')
  }
  if (preview.draftFingerprint !== feedbackDraftFingerprint(draft)) {
    return refuse('preview-required', '草稿在预览之后被改过，需要重新预览')
  }
  const leaks = findUnredactedLeaks(preview.diagnostics.redacted)
  if (leaks.length > 0) {
    return refuse(
      'unredacted-diagnostics',
      `脱敏后仍有可疑敏感值（${leaks.length} 处）：${leaks.slice(0, 5).join(', ')}`
    )
  }
  const includesUserContent = draft.allowUserContent === true
  // 指纹里已经包含 allowUserContent，理论上这一步不会命中；保留是防「指纹碰撞」与将来有人把该字段
  // 从指纹里去掉时静默放开隐私口径 —— 少传是安全的一侧，多传不是。
  if (includesUserContent !== preview.includesUserContent) {
    return refuse('preview-required', '「一起上传正文」的选项在预览之后变了，需要重新预览')
  }
  if (!includesUserContent && preview.userContent !== null) {
    return refuse('forbidden-user-content', '未获同意却存在正文载荷：拒绝上传')
  }
  const upload: FeedbackUpload = {
    schemaVersion: FEEDBACK_UPLOAD_SCHEMA_VERSION,
    category: draft.category,
    diagnostics: preview.diagnostics.redacted,
    userContent: preview.userContent,
    draftFingerprint: preview.draftFingerprint,
    submittedAt: deps.now(),
  }
  let result: Awaited<ReturnType<FeedbackSubmitPort['send']>>
  try {
    result = await deps.port.send(upload)
  } catch (err) {
    // 抛错也是失败：草稿保留（本层不碰草稿的持久化，由调用方决定），不谎报成功。
    return refuse('transport-failed', String(err).slice(0, 200))
  }
  if (!result.ok) {
    return refuse('transport-failed', result.error)
  }
  const id = typeof result.id === 'string' ? result.id.trim() : ''
  if (id === '') {
    return refuse('transport-invalid', '上传端口返回成功但没有回执 id：没有凭据不算送达')
  }
  return { ok: true, id }
}
