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
  readonly subStage?: string | null
  readonly reason?: string | null
  readonly steps?: readonly string[]
  readonly gaps?: readonly string[]
}

export interface FeedbackLastFailure {
  readonly category?: string | null
  readonly code?: string | null
  readonly requestId?: string | null
  readonly msg?: string | null
}

export interface FeedbackRecentEventSummary {
  readonly kind?: string
  readonly level?: string
  readonly event?: string
  readonly code?: string
  readonly reason?: string
  readonly detail?: string
  readonly msg?: string
}

export interface FeedbackReportPreview {
  readonly appVersion: string
  readonly platform: string
  readonly bootStatus: string
  readonly bootSubStage?: string | null
  readonly bootReason?: string | null
  readonly capabilityStatus: string
  readonly recentErrorCode: string | null
  readonly requestId: string | null
  readonly errorTier: string | null
  readonly lastFailureSummary?: string | null
  readonly upstreamSummary: string | null
  readonly recentEventSummaries?: readonly string[]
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

const SYMPTOM_ONLY_BUG_CODES = new Set(['chatAssemblyUnavailable', 'startupUpdateCheckFailed'])

interface ParsedRecentBugPayload {
  readonly events?: readonly { readonly code?: unknown }[]
  readonly startup?: readonly {
    readonly outcome?: unknown
    readonly stage?: unknown
    readonly subStage?: unknown
    readonly failureCode?: unknown
    readonly isolated?: unknown
    readonly utcMinute?: unknown
  }[]
}

const parseRecentBugPayload = (recentBugText: string | null): ParsedRecentBugPayload | null => {
  if (recentBugText === null || recentBugText.trim() === '') return null
  try {
    const parsed = JSON.parse(recentBugText) as ParsedRecentBugPayload
    return parsed !== null && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

const extractRecentBugCode = (recentBugText: string | null): string | null => {
  const parsed = parseRecentBugPayload(recentBugText)
  if (parsed === null) return null
  if (Array.isArray(parsed.events)) {
    for (let index = parsed.events.length - 1; index >= 0; index -= 1) {
      const code = parsed.events[index]?.code
      if (typeof code === 'string' && code !== '' && !SYMPTOM_ONLY_BUG_CODES.has(code)) {
        return code
      }
    }
  }
  if (Array.isArray(parsed.startup)) {
    for (let index = parsed.startup.length - 1; index >= 0; index -= 1) {
      const code = parsed.startup[index]?.failureCode
      if (typeof code === 'string' && code !== '' && code !== 'unknown') return code
    }
    if (parsed.startup.at(-1)?.isolated === true) {
      return 'isolated-recovery-workspace'
    }
  }
  if (Array.isArray(parsed.events)) {
    const lastEvent = parsed.events.at(-1)?.code
    if (typeof lastEvent === 'string' && lastEvent !== '') return lastEvent
  }
  if (Array.isArray(parsed.startup)) {
    const lastFailureCode = parsed.startup.at(-1)?.failureCode
    if (typeof lastFailureCode === 'string' && lastFailureCode !== '') return lastFailureCode
  }
  return null
}

const summarizeStartupHistory = (
  parsed: ParsedRecentBugPayload | null,
  redactText: (text: string) => string,
): readonly string[] => {
  if (parsed === null || !Array.isArray(parsed.startup) || parsed.startup.length === 0) return []
  return parsed.startup.slice(-5).map((entry) => {
    const parts: string[] = []
    if (typeof entry.outcome === 'string' && entry.outcome !== '') parts.push(entry.outcome)
    if (typeof entry.stage === 'string' && entry.stage !== '') {
      const subStage =
        typeof entry.subStage === 'string' && entry.subStage !== '' ? `/${entry.subStage}` : ''
      parts.push(`stage=${entry.stage}${subStage}`)
    }
    if (typeof entry.failureCode === 'string' && entry.failureCode !== '') {
      parts.push(`code=${entry.failureCode}`)
    }
    if (entry.isolated === true) parts.push('isolated=true')
    if (typeof entry.utcMinute === 'string' && entry.utcMinute !== '') parts.push(entry.utcMinute)
    return cleanLine(parts.join(' '), redactText)
  })
}

const formatLastFailureSummary = (
  lastFailure: FeedbackLastFailure | null | undefined,
  redactText: (text: string) => string,
): string | null => {
  if (lastFailure === null || lastFailure === undefined) return null
  const parts: string[] = []
  if (lastFailure.category && lastFailure.category.trim() !== '') {
    parts.push(cleanLine(lastFailure.category, redactText))
  }
  if (lastFailure.code && lastFailure.code.trim() !== '') {
    parts.push(`code=${cleanLine(lastFailure.code, redactText)}`)
  }
  if (lastFailure.msg && lastFailure.msg.trim() !== '') {
    parts.push(cleanLine(lastFailure.msg, redactText))
  }
  return parts.length === 0 ? null : parts.join(' · ')
}

const formatRecentEventSummaries = (
  events: readonly FeedbackRecentEventSummary[] | undefined,
  redactText: (text: string) => string,
): readonly string[] => {
  if (!Array.isArray(events) || events.length === 0) return []
  return events
    .slice(-10)
    .map((item) => {
      const parts: string[] = []
      const tag = item.event ?? item.kind ?? item.level
      if (typeof tag === 'string' && tag.trim() !== '') parts.push(cleanLine(tag, redactText))
      if (typeof item.code === 'string' && item.code.trim() !== '') {
        parts.push(`code=${cleanLine(item.code, redactText)}`)
      }
      if (typeof item.reason === 'string' && item.reason.trim() !== '') {
        parts.push(`reason=${cleanLine(item.reason, redactText)}`)
      }
      if (typeof item.detail === 'string' && item.detail.trim() !== '') {
        parts.push(cleanLine(item.detail, redactText))
      } else if (typeof item.msg === 'string' && item.msg.trim() !== '') {
        parts.push(cleanLine(item.msg, redactText))
      }
      return parts.join(' | ')
    })
    .filter((line) => line !== '')
}

export const buildSanitizedFeedbackPreview = (input: {
  readonly appVersion: string
  readonly platform: string
  readonly bootSummary?: FeedbackBootSummary | null
  readonly capabilityStatus: string
  readonly issueContext?: FeedbackIssueContext | null
  readonly recentBugText: string | null
  readonly lastFailure?: FeedbackLastFailure | null
  readonly recentEvents?: readonly FeedbackRecentEventSummary[]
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
  const bootSubStage = input.bootSummary?.subStage ? cleanLine(input.bootSummary.subStage, redactText) : null
  const bootReason = input.bootSummary?.reason ? cleanLine(input.bootSummary.reason, redactText) : null
  const bootSteps = input.bootSummary?.steps?.length ? input.bootSummary.steps.join(' -> ') : null
  const bootGaps = input.bootSummary?.gaps?.length ? input.bootSummary.gaps.join(', ') : null
  const bootStatusParts = [bootOutcome]
  if (bootCode !== null) bootStatusParts.push(`code=${bootCode}`)
  if (bootSubStage !== null) bootStatusParts.push(`subStage=${bootSubStage}`)
  if (bootSteps !== null) bootStatusParts.push(`steps=${bootSteps}`)
  if (bootGaps !== null) bootStatusParts.push(`gaps=${bootGaps}`)
  const bootStatus = cleanLine(bootStatusParts.join(' · '), redactText)
  const capabilityStatus =
    input.capabilityStatus.trim() === '' ? 'unknown' : cleanLine(input.capabilityStatus, redactText)

  const requestId =
    (input.issueContext?.requestId && input.issueContext.requestId.trim() !== ''
      ? cleanLine(input.issueContext.requestId, redactText)
      : null) ??
    (input.lastFailure?.requestId && input.lastFailure.requestId.trim() !== ''
      ? cleanLine(input.lastFailure.requestId, redactText)
      : null)
  const errorTier =
    input.issueContext?.errorTier && input.issueContext.errorTier.trim() !== ''
      ? cleanLine(input.issueContext.errorTier, redactText)
      : null
  const lastFailureCode =
    input.lastFailure?.code && input.lastFailure.code.trim() !== ''
      ? cleanLine(input.lastFailure.code, redactText)
      : null
  const recentBugCode = extractRecentBugCode(input.recentBugText)
  const recentErrorCode =
    (input.issueContext?.errorCode && input.issueContext.errorCode.trim() !== ''
      ? cleanLine(input.issueContext.errorCode, redactText)
      : null) ??
    (bootCode !== null && bootCode !== 'unknown' ? bootCode : null) ??
    (recentBugCode !== null && !SYMPTOM_ONLY_BUG_CODES.has(recentBugCode) ? recentBugCode : null) ??
    (lastFailureCode !== null && lastFailureCode !== 'unknown' ? lastFailureCode : null) ??
    recentBugCode ??
    bootCode
  const upstreamSummary =
    input.issueContext?.upstreamSummary && input.issueContext.upstreamSummary.trim() !== ''
      ? redactText(input.issueContext.upstreamSummary).trim()
      : null
  const lastFailureSummary = formatLastFailureSummary(input.lastFailure, redactText)
  const startupHistory = summarizeStartupHistory(parseRecentBugPayload(input.recentBugText), redactText)
  const recentEventSummaries = formatRecentEventSummaries(input.recentEvents, redactText)

  const diagnosticLines: string[] = [
    `应用版本：${appVersion}`,
    `运行平台：${platform}`,
    `启动状态：${bootStatus}`,
    ...(bootReason === null ? [] : [`启动失败摘要：${bootReason}`]),
    `能力状态：${capabilityStatus}`,
    `最近错误码：${recentErrorCode ?? '无'}`,
    `请求编号 (requestId)：${requestId ?? '无'}`,
    `错误分级 (tier)：${errorTier ?? '无'}`,
  ]
  if (lastFailureSummary !== null) {
    diagnosticLines.push(`最近故障记录：${lastFailureSummary}`)
  }
  if (upstreamSummary !== null) {
    diagnosticLines.push(`脱敏上游摘要：${upstreamSummary}`)
  }
  if (startupHistory.length > 0) {
    diagnosticLines.push(`启动历史：${startupHistory.slice(-3).join(' | ')}`)
  }
  if (recentEventSummaries.length > 0) {
    diagnosticLines.push(`最近异常轨迹：${recentEventSummaries.slice(-5).join(' ; ')}`)
  }

  const bundle = {
    schemaVersion: 1,
    privacyNotice: resolvedPrivacyNotice,
    appVersion,
    platform,
    bootStatus,
    ...(bootSubStage === null ? {} : { bootSubStage }),
    ...(bootReason === null ? {} : { bootReason }),
    capabilityStatus,
    recentErrorCode,
    requestId,
    errorTier,
    ...(lastFailureSummary === null ? {} : { lastFailure: lastFailureSummary }),
    ...(upstreamSummary === null ? {} : { upstreamSummary }),
    ...(startupHistory.length === 0 ? {} : { startupHistory }),
    ...(recentEventSummaries.length === 0 ? {} : { recentEvents: recentEventSummaries }),
    ...(input.remoteDiagnostics ? { redactedDiagnostics: input.remoteDiagnostics } : {}),
  }

  return {
    appVersion,
    platform,
    bootStatus,
    bootSubStage,
    bootReason,
    capabilityStatus,
    recentErrorCode,
    requestId,
    errorTier,
    lastFailureSummary,
    upstreamSummary,
    recentEventSummaries,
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
