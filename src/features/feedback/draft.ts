/**
 * F12 反馈：草稿归一、预览（脱敏）、导出、提交前的自检。
 *
 * 这一层是**纯编排**：不读时钟（`now` 注入）、不发网络（端口注入）、不碰 localStorage。
 * 之所以把「预览」做成一个需要凭据的形状而不是一个 UI 状态，是因为这里最容易出的事故是
 * 「用户看到的是脱敏后的样子，实际发出去的是另一次采集的原始数据」——
 * 预览产出 `draftFingerprint`，提交时逐字比对，不一致就必须重新预览。
 */
import type { RedactorPort } from '../../services/diagnostics/ports.js'
import {
  FeedbackPreviewError,
  MAX_FEEDBACK_CONTACT_CHARS,
  MAX_FEEDBACK_DESCRIPTION_CHARS,
  type FeedbackDiagnosticsPort,
  type FeedbackDraft,
  type FeedbackDraftInput,
  type FeedbackPreview,
} from './types.js'

/** 结构化脱敏的深度 / 条目上限：诊断快照是机器生成的，超限一定是形状异常，按截断处理。 */
const MAX_DEPTH = 6
const MAX_ITEMS = 500

/**
 * 敏感键名：与 `services/diagnostics/ports.ts` 的 SECRET_KEY 同口径（那边是给 RedactorPort 用的），
 * 这里再判一次的原因是**值**这条防线不能只依赖键名 —— 键名叫 `note` 里塞 token 一样会漏。
 */
const SECRET_KEY = /(?:api[_-]?key|token|secret|password|authorization|cookie|signature|credential)/i

/** 「漏了就会出事」的形态：命中即拒绝上传（宁可让用户重试，也不把密钥发出去）。 */
const LEAK_PATTERNS: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}/,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/i,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/,
  /\b1[3-9]\d{9}\b/,
]

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const clamp = (text: string, limit: number): string => (text.length > limit ? text.slice(0, limit) : text)

/**
 * 草稿归一：去首尾空白、截断超长、分类只接受三个合法值（脏值回落 `other` 而不是抛错，
 * 否则一个历史分类名就能让用户填完的字全丢掉）。
 */
export const createFeedbackDraft = (input: FeedbackDraftInput, now: () => number): FeedbackDraft => ({
  description: clamp(input.description.trim(), MAX_FEEDBACK_DESCRIPTION_CHARS),
  category: input.category === 'bug' || input.category === 'feature' ? input.category : 'other',
  contact: clamp((input.contact ?? '').trim(), MAX_FEEDBACK_CONTACT_CHARS),
  allowUserContent: input.allowUserContent === true,
  updatedAt: now(),
})

/**
 * 草稿指纹：FNV-1a（同步、确定性、无平台依赖）。
 * 不用 crypto 摘要是因为提交前要同步比较，而 `crypto.subtle` 是异步的；
 * 这里要的是「两次内容是否同一份」而不是抗碰撞 —— 能挡住误发即可，伪造者本来就改得了内存。
 */
export const feedbackDraftFingerprint = (draft: FeedbackDraft): string => {
  const material = JSON.stringify([
    draft.category,
    draft.description,
    draft.contact,
    draft.allowUserContent === true,
  ])
  let hash = 0x811c9dc5
  for (let i = 0; i < material.length; i += 1) {
    hash ^= material.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return `${hash.toString(16).padStart(8, '0')}-${material.length.toString(16)}`
}

type SanitizeState = { redactedCount: number }

/**
 * 逐值过脱敏端口：字符串走 `redactText`，命中敏感键名的整值替换成 `[REDACTED]`。
 * 返回新结构，不改入参；循环引用 / 过深 / 条目过多都降级成占位串（诊断快照不可信时也不能抛，
 * 抛错会让用户彻底没法反馈，而预览本来就是给用户看「这些内容要上传」的）。
 */
const sanitizeValue = (
  input: unknown,
  redactText: (text: string) => string,
  path: readonly object[],
  depth: number,
  state: SanitizeState
): unknown => {
  if (typeof input === 'string') {
    const out = redactText(input)
    if (out !== input) {
      state.redactedCount += 1
    }
    return out
  }
  if (typeof input !== 'object' || input === null) {
    return input
  }
  if (path.includes(input)) {
    return '[Circular]'
  }
  if (depth >= MAX_DEPTH) {
    return '[Truncated]'
  }
  const next = [...path, input]
  if (Array.isArray(input)) {
    return input.slice(0, MAX_ITEMS).map((item) => sanitizeValue(item, redactText, next, depth + 1, state))
  }
  let entries: [string, unknown][]
  try {
    entries = Object.entries(input)
  } catch {
    return '[Unreadable]'
  }
  const out: Record<string, unknown> = {}
  for (const [key, value] of entries) {
    out[key] = SECRET_KEY.test(key) ? '[REDACTED]' : sanitizeValue(value, redactText, next, depth + 1, state)
  }
  return out
}

/** 找出脱敏后仍然像密钥 / 手机号的字符串（返回路径，不含正文本身，可安全进日志）。 */
export const findUnredactedLeaks = (value: unknown): readonly string[] => {
  const found: string[] = []
  const walk = (input: unknown, at: string, depth: number): void => {
    if (depth > MAX_DEPTH) {
      return
    }
    if (typeof input === 'string') {
      if (LEAK_PATTERNS.some((pattern) => pattern.test(input))) {
        found.push(at)
      }
      return
    }
    if (Array.isArray(input)) {
      input.slice(0, MAX_ITEMS).forEach((item, index) => walk(item, `${at}[${index}]`, depth + 1))
      return
    }
    if (!isRecord(input)) {
      return
    }
    for (const [key, item] of Object.entries(input)) {
      walk(item, at === '' ? key : `${at}.${key}`, depth + 1)
    }
  }
  walk(value, '', 0)
  return found
}

export type PreviewDeps = {
  /** 诊断采集端口；不注入 = 没有诊断可传（抛 `diagnostics-missing`），不回落成空对象。 */
  diagnostics?: FeedbackDiagnosticsPort
  /** 脱敏端口（生产 = `diagnostics/redact.ts` 的 `redact` 经 `createRedactorPort` 装配）。 */
  redactor: RedactorPort
  now: () => number
}

/**
 * 生成预览：采集 → 逐值脱敏 → 如实标出「会传什么」。
 * 采集失败一律抛错（界面显示「诊断读不到，可以只发正文」），**不**拿空对象冒充成功。
 */
export const previewFeedback = async (draft: FeedbackDraft, deps: PreviewDeps): Promise<FeedbackPreview> => {
  const { diagnostics } = deps
  if (!diagnostics) {
    throw new FeedbackPreviewError('diagnostics-missing', '没有注入诊断采集端口')
  }
  let raw: unknown
  try {
    raw = await diagnostics.collect()
  } catch (err) {
    throw new FeedbackPreviewError('diagnostics-failed', String(err).slice(0, 200))
  }
  if (!isRecord(raw)) {
    throw new FeedbackPreviewError('diagnostics-failed', '诊断端口返回的不是结构化对象')
  }
  const state: SanitizeState = { redactedCount: 0 }
  const redacted = sanitizeValue(raw, (text) => deps.redactor.redact(text), [], 0, state) as Record<
    string,
    unknown
  >
  const includesUserContent = draft.allowUserContent === true
  return {
    draftFingerprint: feedbackDraftFingerprint(draft),
    includesUserContent,
    diagnostics: {
      redacted,
      fields: Object.keys(redacted).sort(),
      redactedCount: state.redactedCount,
    },
    // 未获同意时恒为 null：不是空串、不是空对象，界面只能显示「不传」。
    userContent: includesUserContent ? { description: draft.description, contact: draft.contact } : null,
    previewedAt: deps.now(),
  }
}

/**
 * 导出成本地文本（用户自己保存/粘贴到工单）。
 *
 * 与上传的区别：导出是**本机副本**，正文与联系方式原样带上（用户要看到的正是自己写的东西），
 * 只有诊断部分过脱敏 —— 因为导出文件经常被转发/贴进工单，脱敏后的诊断才适合离开本机。
 */
export const exportFeedbackBundle = (draft: FeedbackDraft, preview: FeedbackPreview): string => {
  const lines: string[] = [
    '# 反馈（本机导出，诊断已脱敏）',
    `分类: ${draft.category}`,
    `是否包含正文: ${preview.includesUserContent ? '是（用户已同意）' : '否（仅诊断）'}`,
    '',
    '## 正文',
    draft.description === '' ? '(空)' : draft.description,
  ]
  if (draft.contact !== '') {
    lines.push('', '## 联系方式', draft.contact)
  }
  lines.push('', '## 诊断（已脱敏）', JSON.stringify(preview.diagnostics.redacted, null, 2))
  return lines.join('\n')
}
