/**
 * F06 feedback 的真实端口接线（W15-02 子项 A + 容器级 feedbackPreview / feedbackSubmit）。
 *
 * 两块依赖（`FeaturePorts['feedback']`）：
 *   · `preview: PreviewDeps` —— 注入 `FeedbackDiagnosticsPort` + `createRedactorPort(redact)` + `now`；
 *   · `submit: Omit<SubmitDeps, 'preview'>` —— 通过 `NetworkPort.fetchJson` 提交脱敏后的反馈载荷到 `POST /api/v1/feedback`，
 *     只认服务端返回的非空回执 `id` 为成功（无回执 id 一律按失败关闭）。
 */
import { getAppConfig } from '@jingluo/app-config'
import { CONSUME_PATHS } from '@jingluo/contracts/consumeEndpoints'
import {
  createFeedbackDraft,
  feedbackDraftFingerprint,
  findUnredactedLeaks,
  previewFeedback,
  submitFeedback,
  type FeedbackCategory,
  type FeedbackDiagnosticsPort,
  type FeedbackDraftInput,
  type FeedbackPreview,
  type FeedbackSubmitOutcome,
  type FeedbackSubmitPort,
  type FeedbackUpload,
} from '../../../../../src/features/feedback/index.js'
import { createRedactorPort, type RedactorPort } from '@jingluo/contracts/diagnosticsPorts'
import type { CapabilityReport } from '../composeRoot.js'
import { getLastFailureDiagnostic, redact, type LastFailureDiagnostic } from '../logging.js'
import { recentBugDiagnostics, RECENT_DIAGNOSTIC_LOG_LIMIT, type SanitizedDiagnosticEvent } from '../recentBugDiagnostics.js'
import { createNativeNetworkPort } from '../../infrastructure/platform/native/netSseNative.js'
import type { NetworkPort } from './modelsDeps.js'
import type { FeaturePorts } from '../featurePorts.js'

export const FEEDBACK_SUBMIT_PATH = CONSUME_PATHS.feedback
export const MAX_FEEDBACK_NOTE_CHARS = 500
const FEEDBACK_LOG_MAX_UTF8_BYTES = 120 * 1024
const FEEDBACK_BODY_MAX_UTF8_BYTES = 180 * 1024

const utf8ByteLength = (text: string): number => {
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(text).byteLength
  }
  let count = 0
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0
    count += cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4
  }
  return count
}

const nextClientRequestId = (): string => {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto
  if (typeof c?.randomUUID === 'function') return c.randomUUID()
  return `fb-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

export const resolveFeedbackSubmitEndpointUrl = (baseUrl?: string, path: string = FEEDBACK_SUBMIT_PATH): string => {
  const normalizedPath = path.startsWith('/') ? path : `/${path}`
  const trimmedBase = typeof baseUrl === 'string' ? baseUrl.trim().replace(/\/+$/, '') : ''
  if (trimmedBase !== '') {
    if (trimmedBase.endsWith(normalizedPath) || trimmedBase.endsWith('/feedback')) {
      return trimmedBase
    }
    return `${trimmedBase}${normalizedPath}`
  }
  try {
    const cfg = getAppConfig()
    const directUrl = cfg.endpoints.feedbackUrl.trim()
    if (directUrl !== '') return directUrl
    const consumeBase = cfg.endpoints.consume.baseUrl.trim().replace(/\/+$/, '')
    if (consumeBase !== '') return `${consumeBase}${normalizedPath}`
    const chatBase = cfg.endpoints.chatBaseUrl.trim().replace(/\/+$/, '')
    if (chatBase !== '') return `${chatBase}${normalizedPath}`
  } catch {
    // Fallback below when app-config is not initialized in isolated unit harnesses.
  }
  return ''
}

const extractVersionFromDiagnostics = (diagnostics: Readonly<Record<string, unknown>>): string => {
  const appField = diagnostics.app
  if (typeof appField === 'object' && appField !== null) {
    const ver = (appField as Record<string, unknown>).version
    if (typeof ver === 'string' && ver.trim() !== '') return ver.trim()
  }
  if (typeof diagnostics.appVersion === 'string' && diagnostics.appVersion.trim() !== '') {
    return diagnostics.appVersion.trim()
  }
  try {
    const configured = getAppConfig().version.version.trim()
    if (configured !== '') return configured
  } catch {
    // Ignore uninitialized appConfig.
  }
  return 'unknown'
}

const formatBoundedDiagnosticsLog = (diagnostics: Readonly<Record<string, unknown>>, maxBytes: number): string => {
  let serialized = JSON.stringify(diagnostics)
  if (utf8ByteLength(serialized) <= maxBytes) {
    return serialized
  }
  const clone: Record<string, unknown> = { ...diagnostics }
  if (Array.isArray(clone.logs) && clone.logs.length > 0) {
    const logs = [...clone.logs]
    const total = logs.length
    while (logs.length > 0 && utf8ByteLength(JSON.stringify({ ...clone, logs })) > maxBytes - 128) {
      logs.shift()
    }
    clone.logs = logs
    clone.truncatedLogsOmitted = total - logs.length
    serialized = JSON.stringify(clone)
    if (utf8ByteLength(serialized) <= maxBytes) {
      return serialized
    }
  }
  let sliceLen = Math.min(serialized.length, maxBytes)
  while (sliceLen > 0 && utf8ByteLength(serialized.slice(-sliceLen)) > maxBytes - 32) {
    sliceLen = Math.floor(sliceLen * 0.85)
  }
  return `[truncated] ${serialized.slice(-Math.max(1, sliceLen))}`
}

export const buildFeedbackPostBody = (request: FeedbackUpload): Record<string, unknown> => {
  const version = extractVersionFromDiagnostics(request.diagnostics)
  const rawDescription = request.userContent?.description?.trim() ?? ''
  const contact = request.userContent?.contact?.trim() ?? ''
  const content = rawDescription !== '' ? rawDescription : `[diagnostics:${request.category}] v${version}`
  const log = formatBoundedDiagnosticsLog(request.diagnostics, FEEDBACK_LOG_MAX_UTF8_BYTES)

  const fullPayload: Record<string, unknown> = {
    schemaVersion: request.schemaVersion,
    category: request.category,
    type: request.category,
    content,
    contact,
    version,
    log,
    diagnostics: request.diagnostics,
    userContent: request.userContent,
    draftFingerprint: request.draftFingerprint,
    submittedAt: request.submittedAt,
  }

  if (utf8ByteLength(JSON.stringify(fullPayload)) <= FEEDBACK_BODY_MAX_UTF8_BYTES) {
    return fullPayload
  }

  // 当结构化 diagnostics 叠加上 log 超过 180 KiB 网关预算时，瘦身结构化 diagnostics 内的超长 logs 副本，保留完整脱敏 log 文本与核心摘要。
  const compactDiagnostics: Record<string, unknown> = { ...request.diagnostics }
  if (Array.isArray(compactDiagnostics.logs)) {
    compactDiagnostics.logsCount = compactDiagnostics.logs.length
    delete compactDiagnostics.logs
  }
  const compactPayload: Record<string, unknown> = {
    ...fullPayload,
    diagnostics: compactDiagnostics,
  }
  if (utf8ByteLength(JSON.stringify(compactPayload)) <= FEEDBACK_BODY_MAX_UTF8_BYTES) {
    return compactPayload
  }
  return {
    ...compactPayload,
    log: formatBoundedDiagnosticsLog(compactDiagnostics, 48 * 1024),
  }
}

const extractReceiptId = (record: unknown): string => {
  if (typeof record !== 'object' || record === null) return ''
  const obj = record as Record<string, unknown>
  const nested = typeof obj.data === 'object' && obj.data !== null ? (obj.data as Record<string, unknown>) : null
  const candidates: unknown[] = [
    obj.id,
    obj.feedbackId,
    obj.ticketId,
    nested?.id,
    nested?.feedbackId,
    nested?.ticketId,
  ]
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim() !== '') {
      return candidate.trim()
    }
    if (typeof candidate === 'number' && Number.isSafeInteger(candidate) && candidate > 0) {
      return String(candidate)
    }
  }
  return ''
}

export const createMobileFeedbackRedactor = (): RedactorPort => createRedactorPort((text) => redact(text))

export const createMobileFeedbackDiagnosticsPort = (
  collectSnapshot?: () => Promise<Record<string, unknown>> | Record<string, unknown>,
): FeedbackDiagnosticsPort => ({
  collect: async () => {
    if (collectSnapshot !== undefined) {
      return await collectSnapshot()
    }
    return {
      runtime: 'mobile-shell',
      collected: true,
    }
  },
})

export type MobileFeedbackSubmitPortInput = {
  readonly network: NetworkPort
  readonly baseUrl: string
  readonly path?: string
  readonly readAccessToken?: () => string | null
  readonly generateClientRequestId?: () => string
}

export const createMobileFeedbackSubmitPort = (
  input: MobileFeedbackSubmitPortInput,
): FeedbackSubmitPort => ({
  send: async (request: FeedbackUpload) => {
    const url = resolveFeedbackSubmitEndpointUrl(input.baseUrl, input.path ?? FEEDBACK_SUBMIT_PATH)
    if (url === '') {
      return { ok: false, error: '反馈提交地址未配置' }
    }
    const clientRequestId = (input.generateClientRequestId ?? nextClientRequestId)()
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'X-Client-Request-Id': clientRequestId,
    }
    const token = input.readAccessToken?.()
    if (typeof token === 'string' && token.trim() !== '') {
      headers.Authorization = `Bearer ${token.trim()}`
    }
    try {
      const payload = buildFeedbackPostBody(request)
      const response = await input.network.fetchJson<Record<string, unknown>>({
        url,
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        timeoutMs: 30_000,
      })
      const id = extractReceiptId(response.data)
      if (id === '') {
        return { ok: false, error: '服务端未返回反馈回执 id' }
      }
      return { ok: true, id }
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      }
    }
  },
})

export type MobileFeedbackDepsInput = MobileFeedbackSubmitPortInput & {
  readonly now?: () => number
  readonly diagnostics?: FeedbackDiagnosticsPort
  readonly collectDiagnostics?: () => Promise<Record<string, unknown>> | Record<string, unknown>
  readonly redactor?: RedactorPort
}

export const createMobileFeedbackDeps = (
  input: MobileFeedbackDepsInput,
): FeaturePorts['feedback'] => {
  const now = input.now ?? Date.now
  const diagnostics = input.diagnostics ?? createMobileFeedbackDiagnosticsPort(input.collectDiagnostics)
  const redactor = input.redactor ?? createMobileFeedbackRedactor()
  return {
    preview: {
      diagnostics,
      redactor,
      now,
    },
    submit: {
      port: createMobileFeedbackSubmitPort(input),
      now,
    },
  }
}

export type FeedbackPreviewSummary = {
  readonly recentEvents: readonly SanitizedDiagnosticEvent[]
  readonly capabilities: CapabilityReport
  readonly versionCode: number
  readonly lastFailure: LastFailureDiagnostic | null
}

export type FeedbackContainerPreviewResult = {
  readonly preview: FeedbackPreview
  readonly summary: FeedbackPreviewSummary
}

export type FeedbackContainerSubmitInput = {
  readonly preview: FeedbackPreview | FeedbackContainerPreviewResult | null | undefined
  readonly note?: string
  readonly description?: string
  readonly category?: FeedbackCategory
  readonly contact?: string
  readonly allowUserContent?: boolean
}

export type FeedbackPanelPortBridge = {
  readonly preview: (draft: {
    readonly description: string
    readonly category: FeedbackCategory
    readonly contact: string
    readonly allowUserContent: boolean
    readonly updatedAt: number
  }) => Promise<FeedbackPreview>
  readonly submit: (
    draft: {
      readonly description: string
      readonly category: FeedbackCategory
      readonly contact: string
      readonly allowUserContent: boolean
      readonly updatedAt: number
    },
    preview: FeedbackPreview,
  ) => Promise<FeedbackSubmitOutcome>
}

export const adaptFeedbackContainerForPanel = (
  ports: Pick<FeedbackContainerPorts, 'feedbackPreview'> & Partial<Pick<FeedbackContainerPorts, 'feedbackSubmit'>>,
): FeedbackPanelPortBridge => {
  const cachedByPreview = new WeakMap<FeedbackPreview, FeedbackContainerPreviewResult>()
  return {
    preview: async (draft) => {
      const result = await ports.feedbackPreview({
        description: draft.description,
        category: draft.category,
        contact: draft.contact,
        allowUserContent: draft.allowUserContent,
      })
      cachedByPreview.set(result.preview, result)
      return result.preview
    },
    submit: async (draft, preview) => {
      if (typeof ports.feedbackSubmit !== 'function') {
        return {
          ok: false as const,
          code: 'transport-failed' as const,
          detail: '反馈上传通道暂未就绪，请稍后重试。',
        }
      }
      const matched = cachedByPreview.get(preview) ?? preview
      return await ports.feedbackSubmit({
        preview: matched,
        note: draft.description,
        category: draft.category,
        contact: draft.contact,
        allowUserContent: draft.allowUserContent,
      })
    },
  }
}

export type FeedbackContainerPorts = {
  readonly feedbackPreview: (draft?: Partial<FeedbackDraftInput>) => Promise<FeedbackContainerPreviewResult>
  readonly feedbackSubmit: (input: FeedbackContainerSubmitInput) => Promise<FeedbackSubmitOutcome>
  readonly feedbackReport: FeedbackPanelPortBridge
}

export const createMobileFeedbackContainerPorts = (input: {
  readonly network: NetworkPort
  readonly baseUrl: string
  readonly path?: string
  readonly readAccessToken?: () => string | null
  readonly generateClientRequestId?: () => string
  readonly capabilities: CapabilityReport
  readonly versionCode: number
  readonly collectBaseSnapshot?: () => Promise<Record<string, unknown>> | Record<string, unknown>
  readonly readRecentEvents?: () => readonly SanitizedDiagnosticEvent[]
  readonly readLastFailure?: () => LastFailureDiagnostic | null
  readonly redactor?: RedactorPort
  readonly now?: () => number
}): FeedbackContainerPorts => {
  const now = input.now ?? Date.now
  const redactor = input.redactor ?? createMobileFeedbackRedactor()
  const submitPort = createMobileFeedbackSubmitPort({
    network: input.network,
    baseUrl: input.baseUrl,
    ...(input.path === undefined ? {} : { path: input.path }),
    ...(input.readAccessToken === undefined ? {} : { readAccessToken: input.readAccessToken }),
    ...(input.generateClientRequestId === undefined ? {} : { generateClientRequestId: input.generateClientRequestId }),
  })

  const buildSummary = (): FeedbackPreviewSummary => {
    const recentEvents = (input.readRecentEvents?.() ?? recentBugDiagnostics.recentSanitizedEvents(RECENT_DIAGNOSTIC_LOG_LIMIT))
      .slice(-RECENT_DIAGNOSTIC_LOG_LIMIT)
    const rawFailure = input.readLastFailure !== undefined ? input.readLastFailure() : getLastFailureDiagnostic()
    const lastFailure = rawFailure === null
      ? null
      : {
          ...rawFailure,
          msg: redactor.redact(rawFailure.msg),
        }
    return {
      recentEvents,
      capabilities: input.capabilities,
      versionCode: input.versionCode,
      lastFailure,
    }
  }

  const diagnosticsPort: FeedbackDiagnosticsPort = {
    collect: async () => {
      const base = input.collectBaseSnapshot !== undefined ? await input.collectBaseSnapshot() : {}
      const summary = buildSummary()
      return {
        ...base,
        versionCode: summary.versionCode,
        capabilities: summary.capabilities,
        recentEvents: summary.recentEvents,
        lastFailure: summary.lastFailure,
      }
    },
  }

  const containerPorts = {
    feedbackPreview: async (draftInput: Partial<FeedbackDraftInput> = {}) => {
      const note = typeof draftInput.description === 'string'
        ? redactor.redact(draftInput.description.trim().slice(0, MAX_FEEDBACK_NOTE_CHARS))
        : ''
      const safeContact = typeof draftInput.contact === 'string'
        ? redactor.redact(draftInput.contact.trim())
        : undefined
      const draft = createFeedbackDraft(
        {
          description: note,
          category: draftInput.category ?? 'bug',
          ...(safeContact === undefined ? {} : { contact: safeContact }),
          allowUserContent: draftInput.allowUserContent ?? note !== '',
        },
        now,
      )
      const summary = buildSummary()
      const preview = await previewFeedback(draft, { diagnostics: diagnosticsPort, redactor, now })
      return { preview, summary }
    },
    feedbackSubmit: async (submitInput: FeedbackContainerSubmitInput) => {
      const rawPreview = submitInput.preview
      const preview =
        rawPreview === null || rawPreview === undefined
          ? null
          : 'preview' in rawPreview
            ? rawPreview.preview
            : rawPreview
      const rawNote = (submitInput.note ?? submitInput.description ?? '').trim()
      if (rawNote.length > MAX_FEEDBACK_NOTE_CHARS) {
        return {
          ok: false as const,
          code: 'preview-required' as const,
          detail: `补充说明不能超过 ${MAX_FEEDBACK_NOTE_CHARS} 字`,
        }
      }
      if (preview !== null && rawNote !== '' && preview.userContent === null && !preview.includesUserContent) {
        const redactedNote = redactor.redact(rawNote)
        const noteLeaks = findUnredactedLeaks({ note: redactedNote })
        if (noteLeaks.length > 0) {
          return {
            ok: false as const,
            code: 'unredacted-diagnostics' as const,
            detail: `补充说明包含敏感信息（${noteLeaks.length} 处）`,
          }
        }
        const draft = createFeedbackDraft(
          {
            description: redactedNote,
            category: submitInput.category ?? 'bug',
            ...(submitInput.contact === undefined ? {} : { contact: submitInput.contact }),
            allowUserContent: true,
          },
          now,
        )
        const attachedPreview: FeedbackPreview = {
          ...preview,
          includesUserContent: true,
          userContent: { description: redactedNote, contact: draft.contact },
          draftFingerprint: feedbackDraftFingerprint(draft),
        }
        return await submitFeedback(draft, { preview: attachedPreview, port: submitPort, now })
      }
      const safeNote = rawNote === '' ? '' : redactor.redact(rawNote)
      const safeContact = typeof submitInput.contact === 'string'
        ? redactor.redact(submitInput.contact.trim())
        : undefined
      const draft = createFeedbackDraft(
        {
          description: safeNote,
          category: submitInput.category ?? 'bug',
          ...(safeContact === undefined ? {} : { contact: safeContact }),
          allowUserContent: submitInput.allowUserContent ?? (preview?.includesUserContent ?? safeNote !== ''),
        },
        now,
      )
      return await submitFeedback(draft, { preview, port: submitPort, now })
    },
  }
  const panelBridge = adaptFeedbackContainerForPanel(containerPorts as unknown as FeedbackContainerPorts)
  return {
    ...containerPorts,
    feedbackReport: panelBridge,
  }
}

export const createStandaloneFeedbackPanelBridge = (input?: {
  readonly baseUrl?: string
  readonly network?: NetworkPort
  readonly versionCode?: number
  readonly platform?: string
  readonly appVersion?: string
  readonly bootStatus?: string
  readonly capabilityStatus?: string
}): FeedbackPanelPortBridge => {
  const webOrigin =
    input?.platform === 'web'
      ? (globalThis as { location?: { origin?: unknown } }).location?.origin
      : undefined
  const defaultBaseUrl =
    typeof webOrigin === 'string' && /^https?:\/\//i.test(webOrigin)
      ? webOrigin
      : ''
  const ports = createMobileFeedbackContainerPorts({
    network: input?.network ?? createNativeNetworkPort(),
    baseUrl: input?.baseUrl ?? defaultBaseUrl,
    capabilities: {
      'archive-share': 'unavailable',
      'files-and-originals': 'unavailable',
      'in-app-update': 'unavailable',
      'secure-credentials': 'unavailable',
      speech: 'unavailable',
      'sqlite-main-store': 'unavailable',
    },
    versionCode: input?.versionCode ?? 0,
    collectBaseSnapshot: () => ({
      appVersion: input?.appVersion ?? 'unknown',
      platform: input?.platform ?? 'unknown',
      bootStatus: input?.bootStatus ?? 'standalone',
      capabilityStatus: input?.capabilityStatus ?? 'standalone',
    }),
  })
  return ports.feedbackReport
}
