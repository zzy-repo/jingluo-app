/**
 * F06 feedback 的真实端口接线（W15-02 子项 A + 容器级 feedbackPreview / feedbackSubmit）。
 *
 * 两块依赖（`FeaturePorts['feedback']`）：
 *   · `preview: PreviewDeps` —— 注入 `FeedbackDiagnosticsPort` + `createRedactorPort(redact)` + `now`；
 *   · `submit: Omit<SubmitDeps, 'preview'>` —— 通过 `NetworkPort.fetchJson` 提交脱敏后的反馈载荷到 `/api/v1/feedback`，
 *     只认服务端返回的非空 `id` 为成功（无回执 id 一律按失败关闭）。
 */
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
import type { NetworkPort } from './modelsDeps.js'
import type { FeaturePorts } from '../featurePorts.js'

export const FEEDBACK_SUBMIT_PATH = CONSUME_PATHS.feedback
export const MAX_FEEDBACK_NOTE_CHARS = 500

const nextClientRequestId = (): string => {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto
  if (typeof c?.randomUUID === 'function') return c.randomUUID()
  return `fb-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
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
    const base = input.baseUrl.trim().replace(/\/+$/, '')
    const path = input.path ?? FEEDBACK_SUBMIT_PATH
    const url = `${base}${path.startsWith('/') ? path : `/${path}`}`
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
      const response = await input.network.fetchJson<Record<string, unknown>>({
        url,
        method: 'POST',
        headers,
        body: JSON.stringify(request),
        timeoutMs: 30_000,
      })
      const data = response.data
      const id =
        typeof data === 'object' && data !== null
          ? typeof data.id === 'string' && data.id.trim() !== ''
            ? data.id.trim()
            : typeof data.feedbackId === 'string' && data.feedbackId.trim() !== ''
              ? data.feedbackId.trim()
              : typeof data.ticketId === 'string' && data.ticketId.trim() !== ''
                ? data.ticketId.trim()
                : ''
          : ''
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
          detail: '当前版本未启用反馈上传服务，请先复制诊断摘要并通过其他渠道提交。',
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
        ? draftInput.description.trim().slice(0, MAX_FEEDBACK_NOTE_CHARS)
        : ''
      const draft = createFeedbackDraft(
        {
          description: note,
          category: draftInput.category ?? 'bug',
          ...(draftInput.contact === undefined ? {} : { contact: draftInput.contact }),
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
      const draft = createFeedbackDraft(
        {
          description: rawNote,
          category: submitInput.category ?? 'bug',
          ...(submitInput.contact === undefined ? {} : { contact: submitInput.contact }),
          allowUserContent: submitInput.allowUserContent ?? (preview?.includesUserContent ?? rawNote !== ''),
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
