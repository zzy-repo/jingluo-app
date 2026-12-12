/**
 * 两步透明错误反馈弹层的纯函数视图模型。
 *
 * 纪律（UI-VM-PURE）：零 react-native / expo / Platform.OS / Date.now / Math.random / fetch(。
 */

export const MAX_FEEDBACK_NOTE_CHARS = 500

export type FeedbackFlowStep = 'preview' | 'compose' | 'submitted'

export interface FeedbackIssueContext {
  readonly requestId?: string | null
  readonly errorTier?: string | null
  readonly errorCode?: string | null
  readonly upstreamSummary?: string | null
  readonly privacyNotice?: string
}

export interface FeedbackBootSummary {
  readonly outcome?: string
  readonly code?: string | null
  readonly reason?: string | null
  readonly steps?: readonly string[]
  readonly gaps?: readonly string[]
}

export interface FeedbackReportPreview {
  readonly appVersion: string
  readonly platform: string
  readonly bootStatus: string
  readonly capabilityStatus: string
  readonly recentErrorCode: string | null
  readonly requestId: string | null
  readonly errorTier: string | null
  readonly upstreamSummary: string | null
  readonly privacyNotice: string
  readonly diagnosticLines: readonly string[]
  readonly serializedBundle: string
}

export const FEEDBACK_PRIVACY_NOTICE =
  '仅包含脱敏后的技术诊断摘要，不含任何聊天正文、API Key 或账号密码。'

export const FEEDBACK_UNWIRED_NOTICE =
  '当前未接通在线反馈提交通道，不会假装提交成功。请复制下方完整诊断包发送给我们。'

export const clampFeedbackNote = (raw: string): string =>
  raw.length > MAX_FEEDBACK_NOTE_CHARS ? raw.slice(0, MAX_FEEDBACK_NOTE_CHARS) : raw

export const remainingFeedbackNoteChars = (note: string): number =>
  Math.max(0, MAX_FEEDBACK_NOTE_CHARS - clampFeedbackNote(note).length)

export const isFeedbackSubmitWired = (port: unknown): boolean => typeof port === 'function'

const cleanLine = (value: string, redactText: (text: string) => string): string =>
  redactText(value).replace(/\s+/g, ' ').trim()

const extractRecentBugCode = (recentBugText: string | null): string | null => {
  if (recentBugText === null || recentBugText.trim() === '') return null
  try {
    const parsed = JSON.parse(recentBugText) as {
      readonly events?: readonly { readonly code?: unknown }[]
      readonly startup?: readonly { readonly failureCode?: unknown; readonly isolated?: unknown }[]
    }
    const lastEvent = parsed.events?.at(-1)?.code
    if (typeof lastEvent === 'string' && lastEvent !== '') return lastEvent
    if (Array.isArray(parsed.startup)) {
      for (let index = parsed.startup.length - 1; index >= 0; index -= 1) {
        const code = parsed.startup[index]?.failureCode
        if (typeof code === 'string' && code !== '') return code
      }
      if (parsed.startup.at(-1)?.isolated === true) {
        return 'isolated-recovery-workspace'
      }
    }
  } catch {
    return null
  }
  return null
}

export const buildSanitizedFeedbackPreview = (input: {
  readonly appVersion: string
  readonly platform: string
  readonly bootSummary?: FeedbackBootSummary | null
  readonly capabilityStatus: string
  readonly issueContext?: FeedbackIssueContext | null
  readonly recentBugText: string | null
  readonly remoteDiagnostics?: Readonly<Record<string, unknown>> | null
  readonly redactText: (text: string) => string
  readonly privacyNotice?: string
}): FeedbackReportPreview => {
  const { redactText } = input
  const resolvedPrivacyNotice = input.privacyNotice ?? FEEDBACK_PRIVACY_NOTICE
  const appVersion = input.appVersion.trim() === '' ? 'unknown' : cleanLine(input.appVersion, redactText)
  const platform = input.platform.trim() === '' ? 'unknown' : cleanLine(input.platform, redactText)
  const bootOutcome = input.bootSummary?.outcome ?? 'ready'
  const bootCode = input.bootSummary?.code ? cleanLine(input.bootSummary.code, redactText) : null
  const bootSteps = input.bootSummary?.steps?.length ? input.bootSummary.steps.join(' -> ') : null
  const bootGaps = input.bootSummary?.gaps?.length ? input.bootSummary.gaps.join(', ') : null
  const bootStatusParts = [bootOutcome]
  if (bootCode !== null) bootStatusParts.push(`code=${bootCode}`)
  if (bootSteps !== null) bootStatusParts.push(`steps=${bootSteps}`)
  if (bootGaps !== null) bootStatusParts.push(`gaps=${bootGaps}`)
  const bootStatus = cleanLine(bootStatusParts.join(' · '), redactText)
  const capabilityStatus =
    input.capabilityStatus.trim() === '' ? 'unknown' : cleanLine(input.capabilityStatus, redactText)

  const requestId =
    input.issueContext?.requestId && input.issueContext.requestId.trim() !== ''
      ? cleanLine(input.issueContext.requestId, redactText)
      : null
  const errorTier =
    input.issueContext?.errorTier && input.issueContext.errorTier.trim() !== ''
      ? cleanLine(input.issueContext.errorTier, redactText)
      : null
  const recentErrorCode =
    (input.issueContext?.errorCode && input.issueContext.errorCode.trim() !== ''
      ? cleanLine(input.issueContext.errorCode, redactText)
      : null) ?? extractRecentBugCode(input.recentBugText)
  const upstreamSummary =
    input.issueContext?.upstreamSummary && input.issueContext.upstreamSummary.trim() !== ''
      ? redactText(input.issueContext.upstreamSummary).trim()
      : null

  const diagnosticLines: string[] = [
    `应用版本：${appVersion}`,
    `运行平台：${platform}`,
    `启动状态：${bootStatus}`,
    `能力状态：${capabilityStatus}`,
    `最近错误码：${recentErrorCode ?? '无'}`,
    `请求编号 (requestId)：${requestId ?? '无'}`,
    `错误分级 (tier)：${errorTier ?? '无'}`,
  ]
  if (upstreamSummary !== null) {
    diagnosticLines.push(`脱敏上游摘要：${upstreamSummary}`)
  }

  const bundle = {
    schemaVersion: 1,
    privacyNotice: resolvedPrivacyNotice,
    appVersion,
    platform,
    bootStatus,
    capabilityStatus,
    recentErrorCode,
    requestId,
    errorTier,
    ...(upstreamSummary === null ? {} : { upstreamSummary }),
    ...(input.remoteDiagnostics ? { redactedDiagnostics: input.remoteDiagnostics } : {}),
  }

  return {
    appVersion,
    platform,
    bootStatus,
    capabilityStatus,
    recentErrorCode,
    requestId,
    errorTier,
    upstreamSummary,
    privacyNotice: resolvedPrivacyNotice,
    diagnosticLines,
    serializedBundle: JSON.stringify(bundle, null, 2),
  }
}

export const formatFeedbackNoteBundle = (bundleJson: string, note: string, redactText: (text: string) => string): string => {
  const clamped = clampFeedbackNote(note).trim()
  if (clamped === '') return bundleJson
  return `${bundleJson}\n\n# 用户补充说明（已脱敏）\n${redactText(clamped)}`
}
