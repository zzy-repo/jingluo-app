import { createRoundCancellation, RoundInterrupted, withinRoundStage } from '../../../../../src/features/chat/index.js'
import type { Cancellation } from '../../../../../src/features/chat/index.js'

import type { RootContainer } from '../../shell/composeRoot.js'
import type { PresentationWaiter } from './chatScreenCore.js'
import { chatStreamBus } from '../../shell/adapters/chatStreamBus.js'
import { buildMeta, flushOfflineTelemetry, record, recordAction, recordError } from '../../shell/logging.js'
import { readWebTestGatewayOrigin } from './chatWebHostAdapter.js'
import { createMessageImagePreviewResolver } from '../../shell/adapters/messageImagePreview.js'
import { MAX_RESPONSES_ROUND_IMAGE_BYTES } from '../../shell/adapters/responsesImages.js'
import { createComposerDraftStore } from '../../shell/adapters/composerDraftStore.js'
import { acquireInFlightAttachment, DEFAULT_ATTACHMENT_TOKEN_BUDGET, persistAttachmentTexts } from '../../shell/adapters/chatAttachmentContext.js'
import {
  buildContextPlan,
  gateAttachmentSend,
  removeBlockedAttachments,
  renderContextText,
  type ContextAttachment,
  type ContextBudget,
  type ContextInjectionPlan,
  type DraftAttachment,
  type GateResult,
} from '@jingluo/core/assets'
import { getReplyText, settleReply } from '../../../../../src/services/chat/index.js'
import { guessExtensionByLanguage } from '../../../../../src/services/markdown/codeLines.js'
import type { BranchCreationResult } from './BranchFromHereDialog.js'
import type { RoundDiagnosticChannel } from './roundDiagnosticMeta.js'
import {
  patchCachedSessionMeta,
  setCachedSession,
  subscribeCachedSessionMeta,
  updateCachedSessionIfPresent,
  type CachedSessionMetaListener,
} from './chatSessionCache.js'
import type { AttachmentErrorCode } from './attachmentDraft.js'
import type { RichCopyPayload } from './RichMessageBody.js'
import { normalizeProviderKind } from './chatRichViewModel.js'
import type {
  ChatScreenPorts,
  ClientTelemetryPort,
  RoundCorrelation,
  RoundResultView,
  SessionLoadResultView,
  VersionSwitchResultView,
} from './chatScreenCore.js'
import type { CheckpointRecoveryPort, InterruptedCheckpointView } from './checkpointRecovery.js'
import { projectMessageItems, toMessageFiles } from './chatScreenModel.js'
import { projectMessageItem, type ChatErrorDetails, type MessageItemView, type MessageTokenUsageView } from './chatViewModel.js'
import { CHAT_HISTORY_PAGE_SIZE } from './chatHistoryWindow.js'
import { checkSendGuard, type SendGuardInput, type SendGuardVerdict } from './sendGuard.js'
import { translateUntrusted } from './chatI18n.js'
import { getSpec, type ProviderKind } from '../../../../../src/services/api/providers.js'

type OpenOutcome = Awaited<ReturnType<RootContainer['features']['sessions']['open']>>
type Session = Extract<OpenOutcome, { ok: true }>['value']

type SendOutcome = Awaited<ReturnType<RootContainer['features']['chat']['send']>>
type Round = Extract<SendOutcome, { ok: true }>['value']
type Reply = Round['reply']
type SendInput = Parameters<RootContainer['features']['chat']['send']>[0]
export type SendFileInput = SendInput['files'][number]

const NON_RETRYABLE: readonly string[] = [
  'chat-session-busy',
  'chat-busy',
  'chat-cancelled',
  'chat-empty-text',
  'official-no-document-attachment',
  'unknown-channel-no-document-attachment',
]

export { DEFAULT_ATTACHMENT_TOKEN_BUDGET }

export const DEFAULT_DOWNLOAD_DIR = 'downloads'

const protocolToProviderKind = (protocol: string | undefined, locked: boolean): ProviderKind => {
  if (locked) {
    return 'ours'
  }
  const value = (protocol ?? '').toLowerCase()
  if (value.includes('anthropic')) {
    return 'anthropic'
  }
  if (value.includes('deepseek')) {
    return 'deepseek'
  }
  return 'openai'
}

const isSupportedCatalogProtocol = (protocol: string | undefined): boolean => {
  if (protocol === undefined || protocol.trim() === '') return true
  const value = protocol.toLowerCase()
  return value.includes('openai') || value.includes('anthropic') || value.includes('deepseek')
}

const errorTextOf = (error: Reply['error']): string | null => {
  const value: unknown = error
  if (typeof value === 'string') {
    return value
  }
  if (value !== null && typeof value === 'object' && typeof (value as { message?: unknown }).message === 'string') {
    return (value as { message: string }).message
  }
  return null
}

const errorDetailsOf = (error: Reply['error']): ChatErrorDetails | undefined => {
  if (error === null || typeof error !== 'object') {
    return undefined
  }
  const value = error as {
    kind?: unknown
    code?: unknown
    status?: unknown
    upstreamCode?: unknown
    detail?: unknown
  }
  const details: ChatErrorDetails = {
    ...(typeof value.kind === 'string' && value.kind !== '' ? { kind: value.kind } : {}),
    ...(typeof value.code === 'string' && value.code !== '' ? { apiCode: value.code } : {}),
    ...(typeof value.status === 'number' && Number.isFinite(value.status) ? { status: value.status } : {}),
    ...(typeof value.upstreamCode === 'string' && value.upstreamCode.trim() !== ''
      ? { upstreamCode: value.upstreamCode }
      : {}),
    ...(typeof value.detail === 'string' && value.detail.trim() !== '' ? { detail: value.detail } : {}),
  }
  return Object.keys(details).length === 0 ? undefined : details
}

const usageFromReply = (usage: Reply['usage']): MessageTokenUsageView | null => {
  if (usage === undefined) return null
  const values = [
    usage.input_tokens,
    usage.cache_creation_input_tokens,
    usage.cache_read_input_tokens,
    usage.output_tokens,
  ]
  if (values.some((v) => !Number.isFinite(v) || v < 0) || values.every((v) => v === 0)) {
    return null
  }
  return {
    inputTokens: usage.input_tokens,
    cacheCreationInputTokens: usage.cache_creation_input_tokens,
    cacheReadInputTokens: usage.cache_read_input_tokens,
    outputTokens: usage.output_tokens,
  }
}

const toRoundView = (round: Round, onSession?: (session: Session) => void): RoundResultView => {
  onSession?.(round.session)
  const failure = errorDetailsOf(round.reply.error)
  const usage = usageFromReply(round.reply.usage)
  return {
    ok: true,
    session: round.session,
    replyId: round.reply.id,
    text: getReplyText(round.reply),
    status: round.status,
    errorMessage: errorTextOf(round.reply.error),
    ...(round.persistenceNotice === undefined ? {} : { persistenceNotice: round.persistenceNotice }),
    ...(failure === undefined ? {} : { failure }),
    ...(usage === null ? {} : { usage }),
  }
}

const roundFailure = (code: string, message: string): RoundResultView => ({
  ok: false,
  code,
  message,
  retryable: !NON_RETRYABLE.includes(code),
})

const recordUploadError = (label: string, error: unknown): string => {
  const reason = error instanceof Error ? error.message : 'unknown'
  try {
    record('error', 'error', label, {
      reason,
      ...buildMeta({ flow: 'chat', stage: 'chat.upload', attempt: 1, status: 'error' }),
    })
  } catch {}
  return error instanceof Error ? error.message : String(error)
}

export interface BuildAttachmentContextInput {
  readonly text: string
  readonly attachments: readonly ContextAttachment[]
  readonly budget?: ContextBudget
}

export interface BuildAttachmentContextOutput {
  readonly composedText: string

  readonly contextText: string

  readonly plan: ContextInjectionPlan
}

export const buildAttachmentContext = (input: BuildAttachmentContextInput): BuildAttachmentContextOutput => {
  const budget: ContextBudget = input.budget ?? { availableTokens: DEFAULT_ATTACHMENT_TOKEN_BUDGET }
  const plan = buildContextPlan({
    attachments: input.attachments,
    budget,
  })
  const contextText = renderContextText(plan)
  const composedText =
    contextText === ''
      ? input.text
      : input.text.trim() === ''
        ? contextText
        : `${contextText}\n\n${input.text}`
  return { composedText, contextText, plan }
}

const hasControlOrPathSeparator = (ch: string): boolean => {
  const code = ch.charCodeAt(0)
  return ch === '\\' || ch === '/' || ch === ':' || code <= 0x1f || code === 0x7f
}

const sanitizeFileSegment = (name: string): string => {
  let out = ''
  let lastUnderscore = false
  for (let i = 0; i < name.length; i += 1) {
    const ch = name[i] ?? ''
    if (hasControlOrPathSeparator(ch)) {
      if (!lastUnderscore) {
        out += '_'
        lastUnderscore = true
      }
    } else {
      out += ch
      lastUnderscore = false
    }
  }
  const cleaned = out.trim()
  return cleaned === '' || cleaned === '.' || cleaned === '..' ? 'code-snippet' : cleaned
}

export const resolveCodeDownloadPath = (input: {
  readonly fileName?: string
  readonly language?: string | null
  readonly downloadDir?: string
}): { readonly fileName: string; readonly path: string } => {
  const dir = (input.downloadDir ?? DEFAULT_DOWNLOAD_DIR).replace(/^\/+|\/+$/g, '')
  const ext = guessExtensionByLanguage(input.language ?? null)
  const rawName = input.fileName !== undefined && input.fileName.trim() !== '' ? sanitizeFileSegment(input.fileName) : ''

  let fileName: string
  if (rawName === '') {
    fileName = `code-snippet${ext}`
  } else if (input.language !== undefined) {
    // 显式指定了 language 时，保证后缀由 guessExtensionByLanguage(language) 决定
    const dotIndex = rawName.lastIndexOf('.')
    const stem = dotIndex > 0 ? rawName.slice(0, dotIndex) : rawName
    fileName = `${stem}${ext}`
  } else if (rawName.includes('.')) {
    fileName = rawName
  } else {
    fileName = `${rawName}${ext}`
  }

  const path = dir === '' ? fileName : `${dir}/${fileName}`
  return { fileName, path }
}

export interface RichAttachmentItem {
  readonly attachmentId: string
  readonly name: string

  readonly kind?: DraftAttachment['kind']
  readonly status?: ContextAttachment['status']
  readonly text?: string
  readonly sha256?: string

  readonly parserVersion?: string
  readonly alreadyInjected?: boolean
  readonly readable?: boolean

  readonly file?: SendFileInput
  readonly errorCode?: AttachmentErrorCode
  readonly isImage?: boolean

  readonly imageBytes?: Uint8Array
}

export interface RichChatHandlersOptions {
  readonly sessionId?: string | null

  readonly providerKind?: string | (() => string)

  readonly attachmentBudget?: ContextBudget

  readonly downloadDir?: string

  readonly onBranchCreated?: (newSessionId: string) => void

  readonly initialAttachments?: readonly RichAttachmentItem[]
}

export interface CodeDownloadInput {
  readonly text: string
  readonly fileName?: string
  readonly language?: string | null
}

export interface CodeDownloadResult {
  readonly ok: boolean
  readonly path: string
  readonly fileName: string
  readonly byteLength: number
  readonly error?: string
}

export interface ForkFromMessageInput {
  readonly sessionId?: string
  readonly sourceSessionId?: string
  readonly atMessageId?: string
  readonly pivotMessageId?: string
  readonly title?: string
}

export interface RichChatHandlers {
  copyText(payload: RichCopyPayload | string): Promise<void>

  downloadCode(input: CodeDownloadInput): Promise<CodeDownloadResult>

  forkFromHere(input: ForkFromMessageInput): Promise<BranchCreationResult>

  getAttachments(): readonly RichAttachmentItem[]

  setAttachments(next: readonly RichAttachmentItem[]): void

  subscribeAttachments(listener: () => void): () => void

  getEditAttachments(): readonly RichAttachmentItem[]

  setEditAttachments(next: readonly RichAttachmentItem[]): void

  subscribeEditAttachments(listener: () => void): () => void

  getProviderKind(): string

  setProviderKind(providerKind: string): void

  checkAttachmentGate(overrideDrafts?: readonly DraftAttachment[]): GateResult

  sendWithAttachments(input: {
    readonly streamRoundId?: string
    readonly billingRoundId?: string
    readonly attempt?: number
    readonly cancellation?: Cancellation
    readonly onQuestionPersisted?: (persisted?: { readonly session: Session; readonly reply: Reply }) => void
    readonly text: string
    readonly session?: Session | null
    readonly beforeSettles?: PresentationWaiter
    readonly attachments?: readonly RichAttachmentItem[]
    readonly budget?: ContextBudget
    readonly providerKind?: string
  }): Promise<RoundResultView & { readonly plan?: ContextInjectionPlan; readonly gate?: GateResult }>

  editWithAttachments(input: {
    readonly sessionId: string
    readonly session?: Session | null
    readonly messageId: string
    readonly content: string
    readonly streamRoundId?: string
    readonly billingRoundId?: string
    readonly attempt?: number
    readonly cancellation?: Cancellation
    readonly beforeSettles?: PresentationWaiter
    readonly onInitialPersisted?: (session: Session, replyId: string) => void
    readonly attachments?: readonly RichAttachmentItem[]
    readonly budget?: ContextBudget
    readonly providerKind?: string
  }): Promise<RoundResultView & { readonly plan?: ContextInjectionPlan; readonly gate?: GateResult }>

  removeBlockedAndSend(input: {
    readonly text: string
    readonly session?: Session | null
    readonly budget?: ContextBudget
  }): Promise<RoundResultView & { readonly plan?: ContextInjectionPlan; readonly remainingAttachments: readonly RichAttachmentItem[] }>
}

export type ChatScreenWiringOptions = {
  readonly sessionId: string | null
  readonly preloadedSession?: ChatScreenPorts['preloadedSession']
  readonly insets?: { readonly top: number; readonly bottom: number }

  readonly providerKind?: string | (() => string)
  readonly attachmentBudget?: ContextBudget
  readonly downloadDir?: string
  readonly onBranchCreated?: (newSessionId: string) => void
  readonly initialAttachments?: readonly RichAttachmentItem[]
}

const toDraftAttachment = (item: RichAttachmentItem): DraftAttachment => ({
  attachmentId: item.attachmentId,
  name: item.name,
  kind: item.kind ?? 'document',
  ...(item.readable === undefined ? {} : { readable: item.readable }),
})

const toContextAttachment = (item: RichAttachmentItem): ContextAttachment => ({
  attachmentId: item.attachmentId,
  name: item.name,
  status: item.status ?? 'parsed',
  ...(item.text === undefined ? {} : { text: item.text }),
  ...(item.sha256 === undefined ? {} : { sha256: item.sha256 }),
  ...(item.alreadyInjected === undefined ? {} : { alreadyInjected: item.alreadyInjected }),
})

export const createRichChatHandlers = (
  container: RootContainer,
  options: RichChatHandlersOptions = {},
  sessionAccess?: {
    readonly getCurrent: () => Session | null
    readonly setCurrent: (session: Session) => void
  }
): RichChatHandlers => {
  let attachments: readonly RichAttachmentItem[] = options.initialAttachments ?? []
  const attachmentListeners = new Set<() => void>()
  const updateAttachments = (next: readonly RichAttachmentItem[]): void => {
    attachments = next
    for (const listener of attachmentListeners) listener()
  }
  let editAttachments: readonly RichAttachmentItem[] = []
  const editAttachmentListeners = new Set<() => void>()
  const updateEditAttachments = (next: readonly RichAttachmentItem[]): void => {
    if (editAttachments.length === 0 && next.length === 0) return
    editAttachments = next
    for (const listener of editAttachmentListeners) listener()
  }
  let dynamicProviderKind: string | null = null

  const readProviderKind = (): string => {
    if (dynamicProviderKind !== null) {
      return normalizeProviderKind(dynamicProviderKind)
    }
    if (typeof options.providerKind === 'function') {
      return normalizeProviderKind(options.providerKind())
    }
    return normalizeProviderKind(options.providerKind ?? 'third-party')
  }

  const syncRound = (round: Round) => toRoundView(round, sessionAccess?.setCurrent)

  return {
    async copyText(payload: RichCopyPayload | string): Promise<void> {
      const text = typeof payload === 'string' ? payload : payload.text
      await container.ports.adapters.clipboardAudio.writeText(text)
    },

    async downloadCode(input: CodeDownloadInput): Promise<CodeDownloadResult> {
      const { fileName, path } = resolveCodeDownloadPath({
        fileName: input.fileName,
        language: input.language,
        downloadDir: options.downloadDir,
      })
      const bytes = new TextEncoder().encode(input.text)
      try {
        await container.ports.files.writeBytes(path, bytes)
        return { ok: true, path, fileName, byteLength: bytes.byteLength }
      } catch (error) {
        return {
          ok: false,
          path,
          fileName,
          byteLength: bytes.byteLength,
          error: error instanceof Error ? error.message : String(error),
        }
      }
    },

    async forkFromHere(input: ForkFromMessageInput): Promise<BranchCreationResult> {
      const sourceId =
        input.sourceSessionId ??
        input.sessionId ??
        sessionAccess?.getCurrent()?.id ??
        options.sessionId ??
        null
      if (sourceId === null || sourceId === '') {
        return { ok: false, reason: '当前还没有已落盘的会话，无法从这里分支' }
      }
      const pivotId = input.pivotMessageId ?? input.atMessageId
      try {
        const result = await container.features.sessions.fork({
          sessionId: sourceId,
          ...(pivotId === undefined ? {} : { atMessageId: pivotId }),
          ...(input.title === undefined ? {} : { title: input.title }),
        })
        if (!result.ok) {
          return { ok: false, reason: result.error.message }
        }
        const newSessionId = result.value.id
        options.onBranchCreated?.(newSessionId)
        return { ok: true, sessionId: newSessionId }
      } catch (error) {
        return {
          ok: false,
          reason: error instanceof Error ? error.message : String(error),
        }
      }
    },

    getAttachments(): readonly RichAttachmentItem[] {
      return attachments
    },

    setAttachments(next: readonly RichAttachmentItem[]): void {
      updateAttachments([...next])
    },

    subscribeAttachments(listener): () => void {
      attachmentListeners.add(listener)
      return () => { attachmentListeners.delete(listener) }
    },

    getEditAttachments(): readonly RichAttachmentItem[] {
      return editAttachments
    },

    setEditAttachments(next: readonly RichAttachmentItem[]): void {
      updateEditAttachments([...next])
    },

    subscribeEditAttachments(listener): () => void {
      editAttachmentListeners.add(listener)
      return () => { editAttachmentListeners.delete(listener) }
    },

    getProviderKind(): string {
      return readProviderKind()
    },

    setProviderKind(providerKind: string): void {
      dynamicProviderKind = providerKind
    },

    checkAttachmentGate(overrideDrafts?: readonly DraftAttachment[]): GateResult {
      const drafts = overrideDrafts ?? attachments.map(toDraftAttachment)
      return gateAttachmentSend({ providerKind: readProviderKind(), drafts })
    },

    async sendWithAttachments(input): Promise<
      RoundResultView & { readonly plan?: ContextInjectionPlan; readonly gate?: GateResult }
    > {
      const activeAttachments = input.attachments ?? attachments
      const providerKind =
        input.providerKind === undefined ? readProviderKind() : normalizeProviderKind(input.providerKind)
      const drafts = activeAttachments.map(toDraftAttachment)
      const gate = gateAttachmentSend({ providerKind, drafts })
      if (!gate.allowed) {
        const first = gate.blocked[0]
        return {
          ...roundFailure(
            first?.code ?? 'official-no-document-attachment',
            first?.label ?? '当前渠道不支持所选文档附件，请先移除再发送'
          ),
          gate,
        }
      }

      const documentAttachments = activeAttachments
        .filter((item) => (item.kind ?? 'document') === 'document')
        .map(toContextAttachment)
      const built = buildAttachmentContext({
        text: input.text,
        attachments: documentAttachments,
        budget: input.budget ?? options.attachmentBudget,
      })
      const unsendableDoc = built.plan.dropped.find(
        (item) => item.reason === 'empty-text' || item.reason === 'budget-exhausted' || item.reason === 'unavailable',
      )
      if (documentAttachments.length > 0 && unsendableDoc !== undefined) {
        if (unsendableDoc.reason === 'empty-text') {
          return { ...roundFailure('attachment-empty-text', translateUntrusted('chat.attachment.error.emptyText')), plan: built.plan, gate }
        }
        if (unsendableDoc.reason === 'budget-exhausted') {
          return { ...roundFailure('attachment-budget-exhausted', translateUntrusted('chat.attachment.error.budgetExhausted')), plan: built.plan, gate }
        }
        return { ...roundFailure('attachment-unavailable', translateUntrusted('chat.attachment.error.unreadable')), plan: built.plan, gate }
      }
      if (documentAttachments.length > 0 && built.plan.pending.length > 0 && built.plan.injected.length === 0) {
        return { ...roundFailure('attachment-not-ready', '文档还在解析中，请稍候再发送'), plan: built.plan, gate }
      }
      const files: readonly SendFileInput[] = activeAttachments
        .map((item) => item.file)
        .filter((file): file is SendFileInput => file !== undefined)

      const images = activeAttachments.filter((item) => item.kind === 'image')
      const prepare = async (canWrite: () => boolean): Promise<(RoundResultView & { plan?: ContextInjectionPlan; gate?: GateResult }) | undefined> => {
        try {
          recordAction('nav', 'upload-attachment', {
            count: activeAttachments.length,
            ...buildMeta({ flow: 'chat', stage: 'chat.upload', attempt: 1, status: 'ok' }),
          })
        } catch {}
        if (images.length > 0) {
          try {
            const attachmentStore = container.ports.features.attachments.port
            const seenImageIds = new Set<string>()
            for (const { file, imageBytes, sha256 } of images) {
              if (file === undefined || imageBytes === undefined || sha256 === undefined) continue
              if (seenImageIds.has(file.id)) continue
              seenImageIds.add(file.id)
              const meta = await attachmentStore.readMeta(file.id)
              if (!canWrite()) return
              const existingOriginal = await attachmentStore.readOriginal(file.id).catch(() => undefined)
              if (!canWrite()) return
              const needsOriginalWrite =
                existingOriginal === undefined || existingOriginal.byteLength !== imageBytes.byteLength
              if (meta === undefined || meta.sha256 !== sha256 || needsOriginalWrite) {
                await attachmentStore.writeMeta({
                  id: file.id,
                  name: file.name,
                  size: file.size,
                  mimeType: file.mimeType,
                  sha256,
                })
                if (!canWrite()) return
              }
              if (needsOriginalWrite) {
                await attachmentStore.writeOriginal(file.id, imageBytes)
                if (!canWrite()) return
              }
            }
          } catch (error) {
            const reason = recordUploadError('image prepare failed', error)
            return { ...roundFailure('attachment-image-store-failed', `图片保存失败：${reason}`), gate }
          }
        }

        try {
          const persistable = activeAttachments.flatMap((item) =>
            item.file === undefined || item.text === undefined || (item.kind ?? 'document') !== 'document'
              ? []
              : [{
                  id: item.file.id,
                  name: item.file.name,
                  mimeType: item.file.mimeType,
                  size: item.file.size,
                  sha256: item.sha256 ?? '',
                  text: item.text,
                  ...(item.parserVersion === undefined ? {} : { parserVersion: item.parserVersion }),
                }]
          )
          if (persistable.length > 0) {
            if (!canWrite()) return
            await persistAttachmentTexts(container.ports.features.attachments.port, persistable)
            if (!canWrite()) return
          }
        } catch (error) {
          const reason = recordUploadError('attachment prepare failed', error)
          return {
            ...roundFailure('attachment-text-store-failed', `附件正文保存失败：${reason}`),
            plan: built.plan,
            gate,
          }
        }
        return undefined
      }
      const targetSession = input.session !== undefined ? input.session : (sessionAccess?.getCurrent() ?? null)
      // 获取在途附件租约，直到本轮 chat.send() 将 message_attachments 落盘完成后才释放（INV-08）。
      const attachmentLeases: (() => void)[] = []
      for (const item of activeAttachments) {
        if (item.file?.id !== undefined) {
          attachmentLeases.push(acquireInFlightAttachment(item.file.id))
        }
      }
      try {
        if (images.length > 0) {
          if (images.some((item) => item.status === 'parsing')) {
            return { ...roundFailure('attachment-image-not-ready', '图片正在处理中，请稍候再发送'), plan: built.plan, gate }
          }
          if (images.some((item) => item.imageBytes === undefined || item.file === undefined || item.sha256 === undefined)) {
            return { ...roundFailure('attachment-image-not-ready', '图片原件不可用，请移除该图片或重新选择原件'), plan: built.plan, gate }
          }
          if (images.reduce((sum, item) => sum + (item.imageBytes?.length ?? 0), 0) > MAX_RESPONSES_ROUND_IMAGE_BYTES) {
            return { ...roundFailure('attachment-images-too-large', '图片总大小超出当前请求限制'), plan: built.plan, gate }
          }
          const canSend = await container.ports.readResponsesImageCapability?.().catch(() => false)
          if (input.cancellation?.cancelled) throw new RoundInterrupted('附件准备', true)
          if (canSend !== true) return { ...roundFailure('attachment-image-unsupported', '当前渠道不支持发送图片，请移除图片后再发'), plan: built.plan, gate }
        }
        const preparationFailure = await withinRoundStage('附件准备', prepare, input.cancellation)
        if (preparationFailure !== undefined) return { ...preparationFailure, plan: built.plan, gate }
        if (input.cancellation?.cancelled) throw new RoundInterrupted('附件准备', true)

        const sentDrafts = new Set(activeAttachments.filter((item) => item.file !== undefined))
        const result = await container.features.chat.send({
          session: targetSession,
          text: input.text,
          ...(input.beforeSettles === undefined ? {} : { beforeSettles: input.beforeSettles }),
          files,
          ...(input.streamRoundId === undefined ? {} : { streamRoundId: input.streamRoundId }),
          ...(input.billingRoundId === undefined ? {} : { billingRoundId: input.billingRoundId }),
          ...(input.attempt === undefined ? {} : { attempt: input.attempt }),
          ...(input.cancellation === undefined ? {} : { cancellation: input.cancellation }),
          onQuestionPersisted: (persisted) => {
            const next = attachments.filter((item) => !sentDrafts.has(item))
            if (next.length !== attachments.length) updateAttachments(next)
            if (persisted !== undefined) {
              sessionAccess?.setCurrent(persisted.session)
            }
            input.onQuestionPersisted?.(persisted)
          },
        })
        if (!result.ok) {
          return { ...roundFailure(result.error.code, result.error.message), plan: built.plan, gate }
        }
        return { ...syncRound(result.value), plan: built.plan, gate }
      } catch (error) {
        if (error instanceof RoundInterrupted) {
          return { ...roundFailure(error.stopped ? 'chat-round-stopped' : 'chat-attachment-timeout', error.message), plan: built.plan, gate }
        }
        return {
          ...roundFailure('chat-transport-failed', error instanceof Error ? error.message : String(error)),
          plan: built.plan,
          gate,
        }
      } finally {
        while (attachmentLeases.length > 0) {
          attachmentLeases.pop()?.()
        }
      }
    },

    async removeBlockedAndSend(input): Promise<
      RoundResultView & { readonly plan?: ContextInjectionPlan; readonly remainingAttachments: readonly RichAttachmentItem[] }
    > {
      const drafts = attachments.map(toDraftAttachment)
      const gate = gateAttachmentSend({ providerKind: readProviderKind(), drafts })
      const keptDrafts = removeBlockedAttachments(drafts, gate)
      const keptIds = new Set(keptDrafts.map((item) => item.attachmentId))
      const remaining = attachments.filter((item) => keptIds.has(item.attachmentId))
      updateAttachments(remaining)

      const sent = await this.sendWithAttachments({
        text: input.text,
        ...(input.session === undefined ? {} : { session: input.session }),
        attachments: remaining,
        ...(input.budget === undefined ? {} : { budget: input.budget }),
      })
      return { ...sent, remainingAttachments: remaining }
    },

    async editWithAttachments(input): Promise<
      RoundResultView & { readonly plan?: ContextInjectionPlan; readonly gate?: GateResult }
    > {
      const activeAttachments = input.attachments ?? editAttachments
      const providerKind =
        input.providerKind === undefined ? readProviderKind() : normalizeProviderKind(input.providerKind)
      const drafts = activeAttachments.map(toDraftAttachment)
      const gate = gateAttachmentSend({ providerKind, drafts })
      if (!gate.allowed) {
        const first = gate.blocked[0]
        return {
          ...roundFailure(
            first?.code ?? 'official-no-document-attachment',
            first?.label ?? '当前渠道不支持所选文档附件，请先移除再发送'
          ),
          gate,
        }
      }

      const documentAttachments = activeAttachments
        .filter((item) => (item.kind ?? 'document') === 'document')
        .map(toContextAttachment)
      const built = buildAttachmentContext({
        text: input.content,
        attachments: documentAttachments,
        budget: input.budget ?? options.attachmentBudget,
      })
      const unsendableDoc = built.plan.dropped.find(
        (item) => item.reason === 'empty-text' || item.reason === 'budget-exhausted' || item.reason === 'unavailable',
      )
      if (documentAttachments.length > 0 && unsendableDoc !== undefined) {
        if (unsendableDoc.reason === 'empty-text') {
          return { ...roundFailure('attachment-empty-text', translateUntrusted('chat.attachment.error.emptyText')), plan: built.plan, gate }
        }
        if (unsendableDoc.reason === 'budget-exhausted') {
          return { ...roundFailure('attachment-budget-exhausted', translateUntrusted('chat.attachment.error.budgetExhausted')), plan: built.plan, gate }
        }
        return { ...roundFailure('attachment-unavailable', translateUntrusted('chat.attachment.error.unreadable')), plan: built.plan, gate }
      }
      if (documentAttachments.length > 0 && built.plan.pending.length > 0) {
        return { ...roundFailure('attachment-not-ready', '文档还在解析中，请稍候再发送'), plan: built.plan, gate }
      }
      const newFiles: readonly SendFileInput[] = activeAttachments
        .map((item) => item.file)
        .filter((file): file is SendFileInput => file !== undefined)

      const images = activeAttachments.filter((item) => item.kind === 'image')
      const prepare = async (canWrite: () => boolean): Promise<(RoundResultView & { plan?: ContextInjectionPlan; gate?: GateResult }) | undefined> => {
        try {
          recordAction('nav', 'upload-attachment', {
            count: activeAttachments.length,
            ...buildMeta({ flow: 'chat', stage: 'chat.upload', attempt: 1, status: 'ok' }),
          })
        } catch {}
        if (images.length > 0) {
          try {
            const attachmentStore = container.ports.features.attachments.port
            const seenImageIds = new Set<string>()
            for (const { file, imageBytes, sha256 } of images) {
              if (file === undefined || imageBytes === undefined || sha256 === undefined) continue
              if (seenImageIds.has(file.id)) continue
              seenImageIds.add(file.id)
              const meta = await attachmentStore.readMeta(file.id)
              if (!canWrite()) return
              const existingOriginal = await attachmentStore.readOriginal(file.id).catch(() => undefined)
              if (!canWrite()) return
              const needsOriginalWrite =
                existingOriginal === undefined || existingOriginal.byteLength !== imageBytes.byteLength
              if (meta === undefined || meta.sha256 !== sha256 || needsOriginalWrite) {
                await attachmentStore.writeMeta({
                  id: file.id,
                  name: file.name,
                  size: file.size,
                  mimeType: file.mimeType,
                  sha256,
                })
                if (!canWrite()) return
              }
              if (needsOriginalWrite) {
                await attachmentStore.writeOriginal(file.id, imageBytes)
                if (!canWrite()) return
              }
            }
          } catch (error) {
            const reason = recordUploadError('image prepare failed', error)
            return { ...roundFailure('attachment-image-store-failed', `图片保存失败：${reason}`), gate }
          }
        }

        try {
          const persistable = activeAttachments.flatMap((item) =>
            item.file === undefined || item.text === undefined || (item.kind ?? 'document') !== 'document'
              ? []
              : [{
                  id: item.file.id,
                  name: item.file.name,
                  mimeType: item.file.mimeType,
                  size: item.file.size,
                  sha256: item.sha256 ?? '',
                  text: item.text,
                  ...(item.parserVersion === undefined ? {} : { parserVersion: item.parserVersion }),
                }]
          )
          if (persistable.length > 0) {
            if (!canWrite()) return
            await persistAttachmentTexts(container.ports.features.attachments.port, persistable)
            if (!canWrite()) return
          }
        } catch (error) {
          const reason = recordUploadError('attachment prepare failed', error)
          return {
            ...roundFailure('attachment-text-store-failed', `附件正文保存失败：${reason}`),
            plan: built.plan,
            gate,
          }
        }
        return undefined
      }

      const attachmentLeases: (() => void)[] = []
      for (const item of activeAttachments) {
        if (item.file?.id !== undefined) {
          attachmentLeases.push(acquireInFlightAttachment(item.file.id))
        }
      }
      try {
        if (images.length > 0) {
          if (images.some((item) => item.status === 'parsing')) {
            return { ...roundFailure('attachment-image-not-ready', '图片正在处理中，请稍候再发送'), plan: built.plan, gate }
          }
          if (images.some((item) => item.imageBytes === undefined || item.file === undefined || item.sha256 === undefined)) {
            return { ...roundFailure('attachment-image-not-ready', '图片原件不可用，请移除该图片或重新选择原件'), plan: built.plan, gate }
          }
          if (images.reduce((sum, item) => sum + (item.imageBytes?.length ?? 0), 0) > MAX_RESPONSES_ROUND_IMAGE_BYTES) {
            return { ...roundFailure('attachment-images-too-large', '图片总大小超出当前请求限制'), plan: built.plan, gate }
          }
          const canSend = await container.ports.readResponsesImageCapability?.().catch(() => false)
          if (input.cancellation?.cancelled) throw new RoundInterrupted('附件准备', true)
          if (canSend !== true) return { ...roundFailure('attachment-image-unsupported', '当前渠道不支持发送图片，请移除图片后再发'), plan: built.plan, gate }
        }
        const preparationFailure = await withinRoundStage('附件准备', prepare, input.cancellation)
        if (preparationFailure !== undefined) return { ...preparationFailure, plan: built.plan, gate }
        if (input.cancellation?.cancelled) throw new RoundInterrupted('附件准备', true)

        const store = container.ports.features.sessions.store
        const baseSession =
          input.session !== undefined && input.session !== null && input.session.id === input.sessionId
            ? input.session
            : (sessionAccess?.getCurrent()?.id === input.sessionId
                ? sessionAccess.getCurrent()!
                : await store.loadSession(input.sessionId))
        const targetMsg = baseSession?.messages.find((message) => message.id === input.messageId)
        const previousFiles: readonly SendFileInput[] = targetMsg?.role === 'user'
          ? targetMsg.files.map((file) => ({ ...file, serverId: file.serverId ?? '' }))
          : []
        const seenIds = new Set(previousFiles.map((file) => file.id))
        const mergedFiles: readonly SendFileInput[] = [
          ...previousFiles,
          ...newFiles.filter((file) => {
            if (seenIds.has(file.id)) return false
            seenIds.add(file.id)
            return true
          }),
        ]

        const sentDrafts = new Set(activeAttachments.filter((item) => item.file !== undefined))
        const result = await container.features.chat.edit({
          sessionId: input.sessionId,
          ...(baseSession == null ? {} : { session: baseSession }),
          messageId: input.messageId,
          content: input.content,
          files: mergedFiles,
          ...(input.streamRoundId === undefined ? {} : { streamRoundId: input.streamRoundId }),
          ...(input.billingRoundId === undefined ? {} : { billingRoundId: input.billingRoundId }),
          ...(input.attempt === undefined ? {} : { attempt: input.attempt }),
          ...(input.beforeSettles === undefined ? {} : { beforeSettles: input.beforeSettles }),
          onInitialPersisted: ({ session, reply }) => {
            const next = editAttachments.filter((item) => !sentDrafts.has(item))
            if (next.length !== editAttachments.length) updateEditAttachments(next)
            sessionAccess?.setCurrent(session)
            input.onInitialPersisted?.(session, reply.id)
          },
        })
        if (!result.ok) {
          return { ...roundFailure(result.error.code, result.error.message), plan: built.plan, gate }
        }
        return { ...syncRound(result.value), plan: built.plan, gate }
      } catch (error) {
        if (error instanceof RoundInterrupted) {
          return { ...roundFailure(error.stopped ? 'chat-round-stopped' : 'chat-attachment-timeout', error.message), plan: built.plan, gate }
        }
        return {
          ...roundFailure('chat-transport-failed', error instanceof Error ? error.message : String(error)),
          plan: built.plan,
          gate,
        }
      } finally {
        while (attachmentLeases.length > 0) {
          attachmentLeases.pop()?.()
        }
      }
    },
  }
}

// ── W11-06 / WP-C：中断检查点的移动端恢复实现 ────────────────────────────────────────
//
// Web 端那条路（`src/services/chat/store.ts` 的 `recoverInterruptedCheckpoints`）读的是
// IndexedDB 里的 outbox 检查点，移动端**没有** outbox 通道（也不许 import idb），所以这里
// 换一条同口径、但不冒充的路：**扫盘上仍是 pending / streaming 的助手消息**，把它们收尾成
// `stopped`（= 中断态）并整会话落盘，字数只数落盘那条正文的文本块。
//
// 三条不许打折的口径（与 `checkpointRecovery.ts` 的注释一致）：
//   1. 只写 `stopped`，绝不写 `done` —— 恢复出来的正文没有终态（A19 的违约形态就是写成 done）；
//   2. `savedChars` 不估：直接数 `getReplyText(...)` 的字符数，不按块数 / 字节 / 时长折算；
//   3. 收尾语义复用 `services/chat/pure/reply` 的 `settleReply`（拒绝回答丢正文、封口未结束的思考块
//      都在里面），不在这里另写一份 —— 两份实现迟早分叉；
//   4. 一条中断消息都没有时返回空数组（界面横幅据此消失），不编一条「已恢复」。

type SessionStoreForRecovery = RootContainer['ports']['features']['sessions']['store']

export type RecoveredReplyRow = {
  readonly messageId: string
  readonly sessionId: string

  readonly replyStatus: 'stopped'

  readonly savedChars: number

  readonly savedSeq: number
  readonly savedAt: number
}

export type RecoverInterruptedRepliesDeps = {
  readonly store: SessionStoreForRecovery
  readonly isActive?: (sessionId: string) => boolean
  readonly onSessionRecovered?: (session: Session) => void

  readonly now: () => number
}

export const recoverInterruptedReplies = async (
  deps: RecoverInterruptedRepliesDeps
): Promise<readonly RecoveredReplyRow[]> => {
  const sessionIds = deps.store.loadInterruptedReplySessionIds === undefined
    ? (await deps.store.loadSessionSummaries()).map(({ id }) => id)
    : await deps.store.loadInterruptedReplySessionIds()
  const recovered: RecoveredReplyRow[] = []
  for (const sessionId of sessionIds) {
    const canWrite = () => deps.isActive?.(sessionId) !== true
    if (!canWrite()) continue
    const session = await deps.store.loadSession(sessionId)
    if (session === undefined) {
      // 摘要里有、读不到：不猜它没中断，跳过（上层只看到「没恢复这条」，不会看到「已保存」）
      continue
    }
    const settledAt = deps.now()
    let changed = false
    const recoveredBeforeSession = recovered.length
    const messages = session.messages.map((message) => {
      if (message.role !== 'assistant') {
        return message
      }
      if (message.status !== 'streaming' && message.status !== 'pending') {
        return message
      }
      const settled = settleReply(message, 'stopped', settledAt)
      changed = true
      recovered.push({
        messageId: settled.id,
        sessionId: session.id,
        replyStatus: 'stopped',
        savedChars: getReplyText(settled).length,
        savedSeq: recovered.length + 1,
        savedAt: settledAt,
      })
      return settled
    })
    if (changed) {
      const next = { ...session, messages }
      const save = deps.store.saveRecoveredSession
      let saved = false
      if (save === undefined) {
        if (canWrite()) {
          await deps.store.saveSession(next)
          saved = true
        } else {
          recovered.length = recoveredBeforeSession
        }
      } else if (await save.call(deps.store, session, next, canWrite)) {
        saved = true
      } else {
        recovered.length = recoveredBeforeSession
      }
      if (saved) {
        deps.onSessionRecovered?.(next)
      }
    }
  }
  return recovered
}

const activeRecoveryByStore = new WeakMap<SessionStoreForRecovery, Promise<readonly RecoveredReplyRow[]>>()

export const createCheckpointRecoveryPort = (deps: RecoverInterruptedRepliesDeps): CheckpointRecoveryPort => ({
  async recoverInterruptedCheckpoints(): Promise<readonly InterruptedCheckpointView[]> {
    let recovery = activeRecoveryByStore.get(deps.store)
    if (recovery === undefined) {
      recovery = recoverInterruptedReplies(deps).finally(() => activeRecoveryByStore.delete(deps.store))
      activeRecoveryByStore.set(deps.store, recovery)
    }
    const rows = await recovery
    return rows.map((row) => ({
      messageId: row.messageId,
      sessionId: row.sessionId,
      replyStatus: row.replyStatus,
      savedChars: row.savedChars,
      savedAt: row.savedAt,
    }))
  },
})

export type ChatScreenPortsExtras = {
  readonly rich: RichChatHandlers
  readonly resolveImagePreview: ReturnType<typeof createMessageImagePreviewResolver>

  readonly currentSessionId: () => string | null

  readonly resetSession: () => void

  readonly modelCapabilities: () => Promise<Readonly<Record<string, boolean>> | null>

  readonly readChannelDiagnosticHint?: () => Promise<{
    readonly channel: RoundDiagnosticChannel
    readonly managedBilling: boolean
    readonly model?: string
  } | null>
}

const backgroundAutoTitledByContainer = new WeakMap<RootContainer, Set<string>>()

const ensureAutoTitledSet = (container: RootContainer): Set<string> => {
  let set = backgroundAutoTitledByContainer.get(container)
  if (set === undefined) {
    set = new Set<string>()
    backgroundAutoTitledByContainer.set(container, set)
  }
  return set
}

export const createChatScreenPorts = (
  container: RootContainer,
  options: ChatScreenWiringOptions
): ChatScreenPorts & ChatScreenPortsExtras => {
  const isBackgroundRoundActive = (sessionId: string | null | undefined): boolean =>
    typeof sessionId === 'string' &&
    sessionId !== '' &&
    sessionId !== 'new' &&
    (container.ports?.features?.chat?.registry?.isActive?.(sessionId) === true ||
      chatStreamBus.getActiveRound?.(sessionId) !== undefined)

  // 目标会话后台仍有流式轮次在飞时，拒绝使用可能滞后于实时分支的静态缓存快照覆盖首屏（防刷新切走再切回闪回旧分支）。
  const effectivePreloadedSession = isBackgroundRoundActive(options.sessionId)
    ? undefined
    : options.preloadedSession

  let detached = false
  let current: Session | null = effectivePreloadedSession?.peek() ?? null
  if (current !== null) setCachedSession(container, current)
  const updateCurrent = (session: Session | null): void => {
    if (detached) return
    current = session
    if (session !== null) setCachedSession(container, session)
  }

  const maybeGenerateNewSessionTitleInBackground = (settledSession: Session, firstUserText: string): void => {
    if (detached) return
    const generator = container.ports?.generateSessionTitle
    if (!generator) return
    const currentTitle = settledSession.title.trim()
    const untitled = translateUntrusted('untitledChat')
    if (currentTitle !== '' && currentTitle !== untitled) return
    const promptText = firstUserText.trim()
    if (promptText === '') return
    const seen = ensureAutoTitledSet(container)
    if (seen.has(settledSession.id)) return
    seen.add(settledSession.id)
    void Promise.resolve()
      .then(async () => {
        // 让前台 useChatAutoTitle 优先观察，若用户已切去别的对话导致前台未命名，则由后台兜底完成命名并同步侧边栏。
        await new Promise<void>((resolve) => { setTimeout(resolve, 40) })
        if (detached) return
        const latestMeta = await container.ports?.features?.sessions?.store?.loadSessionMeta?.(settledSession.id).catch(() => undefined)
        if (latestMeta !== undefined && latestMeta.title.trim() !== '' && latestMeta.title.trim() !== untitled) {
          return
        }
        const generated = (await generator(promptText)).trim()
        if (generated === '' || detached) return
        const latestBeforeWrite = await container.ports?.features?.sessions?.store?.loadSessionMeta?.(settledSession.id).catch(() => undefined)
        if (latestBeforeWrite !== undefined && latestBeforeWrite.title.trim() !== '' && latestBeforeWrite.title.trim() !== untitled) {
          return
        }
        const renamed = await container.features.sessions.rename(settledSession.id, generated)
        if (renamed.ok) {
          patchCachedSessionMeta(container, settledSession.id, { title: generated })
        }
      })
      .catch(() => undefined)
  }
  const sessionMetaListeners = new Set<CachedSessionMetaListener>()
  const applyMetaPatchToCurrent = (
    sessionId: string,
    patch: { readonly title?: string; readonly pinnedAt?: number | undefined; readonly hasPinnedAt?: boolean },
  ): void => {
    if (detached || current === null || current.id !== sessionId) return
    const nextTitle = patch.title !== undefined ? patch.title : current.title
    const nextPinnedAt = patch.hasPinnedAt ? patch.pinnedAt : current.pinnedAt
    if (nextTitle === current.title && nextPinnedAt === current.pinnedAt) return
    const refreshed: Session = { ...current, title: nextTitle }
    if (nextPinnedAt === undefined) {
      delete (refreshed as { pinnedAt?: number }).pinnedAt
    } else {
      ;(refreshed as { pinnedAt?: number }).pinnedAt = nextPinnedAt
    }
    current = refreshed
  }
  let activeSend: ReturnType<typeof createRoundCancellation> | undefined

  const rich = createRichChatHandlers(container, options, {
    getCurrent: () => current,
    setCurrent: updateCurrent,
  })

  const newDraft = createComposerDraftStore(container.ports.files)
  let draftSessionId = options.sessionId
  let activeDraft = draftSessionId === null ? newDraft : createComposerDraftStore(container.ports.files, draftSessionId)
  let resettingDraft = false
  const draftStore = () => activeDraft

  const syncRound = (round: Round) => toRoundView(round, updateCurrent)
  const stoppedOverrides = new Map<string, string>()
  const completedRounds = new Map<string, Round>()

  const clampReplyBlocks = <B extends { readonly type: string; readonly text?: string }>(
    blocks: readonly B[],
    settledText: string,
  ): readonly B[] => {
    const textIndexes: number[] = []
    blocks.forEach((b, idx) => {
      if (b.type === 'text') textIndexes.push(idx)
    })
    if (textIndexes.length === 0) {
      return settledText === '' ? blocks : ([...blocks, { type: 'text', text: settledText }] as unknown as B[])
    }
    let cursor = 0
    const lastTextIndex = textIndexes[textIndexes.length - 1]
    const next: B[] = []
    blocks.forEach((b, idx) => {
      if (b.type !== 'text') {
        next.push(b)
        return
      }
      if (cursor >= settledText.length && idx > textIndexes[0]) {
        return
      }
      const origLen = typeof b.text === 'string' ? b.text.length : 0
      const nextText = idx === lastTextIndex ? settledText.slice(cursor) : settledText.slice(cursor, cursor + origLen)
      cursor += nextText.length
      next.push({ ...b, text: nextText })
    })
    return next
  }

  const clampRoundToText = async (round: Round, settledText: string): Promise<Round> => {
    const clampedReply = {
      ...round.reply,
      status: 'stopped' as const,
      blocks: clampReplyBlocks(round.reply.blocks, settledText) as typeof round.reply.blocks,
    }
    const clampedSession: Session = {
      ...round.session,
      messages: round.session.messages.map((message) =>
        message.id === round.reply.id && message.role === 'assistant' ? clampedReply : message,
      ),
    }
    updateCurrent(clampedSession)
    try {
      const store = container.ports.features.sessions.store
      if (typeof store.saveRoundChanges === 'function') {
        await store.saveRoundChanges(clampedSession, clampedReply.id)
      } else {
        await store.saveSession(clampedSession)
      }
    } catch {}
    return {
      ...round,
      status: 'stopped',
      reply: clampedReply,
      session: clampedSession,
    }
  }

  const finalizeRound = async (round: Round, streamRoundId: string): Promise<RoundResultView> => {
    const overrideText = stoppedOverrides.get(streamRoundId)
    if (overrideText !== undefined) {
      stoppedOverrides.delete(streamRoundId)
      const clamped = await clampRoundToText(round, overrideText)
      return syncRound(clamped)
    }
    completedRounds.set(streamRoundId, round)
    return syncRound(round)
  }

  const runSessionRound = async (
    streamRoundId: string,
    missingMessage: string,
    exec: (sessionId: string) => Promise<SendOutcome>,
  ): Promise<RoundResultView> => {
    if (current === null) return { ok: false, code: 'chat-no-session', message: missingMessage, retryable: false }
    const sessionId = current.id
    chatStreamBus.startRound?.(sessionId, streamRoundId)
    try {
      const result = await exec(sessionId)
      return result.ok ? await finalizeRound(result.value, streamRoundId) : roundFailure(result.error.code, result.error.message)
    } catch (error) {
      return roundFailure('chat-transport-failed', error instanceof Error ? error.message : String(error))
    } finally {
      chatStreamBus.finishRound?.(sessionId, streamRoundId)
      completedRounds.delete(streamRoundId)
    }
  }

  const readSendGuardInput = async (): Promise<SendGuardInput> => {
    const testGatewayOrigin = readWebTestGatewayOrigin(container.platform)
    if (testGatewayOrigin !== undefined) {
      return {
        updateRequired: false, authenticated: true, apiKey: 'test-gateway-proxy',
        baseUrl: testGatewayOrigin, model: 'mock-openai', spec: getSpec('openai'),
      }
    }
    const identity = container.features.accounts.service.getSnapshot().identity
    const selection = await container.ports.features.models.selection.read()

    const effectiveSourceId = selection?.sourceId ?? 'builtin'
    const facts = await container.ports.features.models.catalog.get(effectiveSourceId)
    if (selection === null && facts === null) {
      return {
        updateRequired: false,
        authenticated: identity !== null,
        apiKey: '',
        baseUrl: '',
        model: '',
        spec: getSpec(null),
      }
    }
    const locked = facts?.locked === true
    // 托管 Key 是**账号**的：已登录且托管 Key 槽为空时，允许经 readManagedModelApiKey 自动触发一次幂等领取（INV-07），
    // 不再在守卫阶段提前挡死 ensureManagedKeyBootstrap。
    let key = ''
    if (!locked) {
      key = (await container.ports.features.models.credentials.read(effectiveSourceId)) ?? ''
    } else if (identity !== null) {
      const cachedKey = (await container.features.accounts.sessionProvider.getModelApiKey()) ?? ''
      key = cachedKey.trim() !== ''
        ? cachedKey
        : ((await container.ports.readManagedModelApiKey?.()) ?? '')
    }
    // 托管渠道发送前按严格新鲜窗口（5s）核对服务端 /v1/models 名单，下架模型立即拦截不发调用；
    // 加 2.5s 软预算，避免弱网 4G 机型撞上 5s SEND_GUARD_TIMEOUT_MS 误报错（超时则交由底层 prepare() 继续兜底）
    let managedAvailableModels: readonly string[] | null = null
    if (locked && identity !== null && key.trim() !== '' && typeof container.ports.readManagedModelDirectory === 'function') {
      const directory = await new Promise<Awaited<ReturnType<NonNullable<typeof container.ports.readManagedModelDirectory>>> | undefined>((resolve) => {
        let settled = false
        const timer = setTimeout(() => {
          if (!settled) {
            settled = true
            resolve(undefined)
          }
        }, 2_500)
        void container.ports.readManagedModelDirectory!({ maxAgeMs: 5_000 }).then(
          (res) => {
            if (!settled) {
              settled = true
              clearTimeout(timer)
              resolve(res)
            }
          },
          () => {
            if (!settled) {
              settled = true
              clearTimeout(timer)
              resolve(undefined)
            }
          },
        )
      })
      if (directory?.status === 'ready') {
        managedAvailableModels = directory.options
      }
    }
    return {
      updateRequired: false,
      authenticated: identity !== null,
      apiKey: key,
      managedSource: locked,
      managedAvailableModels,
      unsupportedProtocol: !isSupportedCatalogProtocol(facts?.protocol),
      baseUrl: selection?.baseUrl || facts?.defaults.baseUrl || '',
      model: selection?.model || facts?.defaults.model || '',
      spec: getSpec(protocolToProviderKind(facts?.protocol, locked)),
    }  }

  const loadRecentHistoryPage = container.ports.features.sessions?.store?.loadRecentHistoryPage
  let beforeMessageId: string | null = null
  let historyPageSessionId: string | null = null
  let historyPageRequest: Promise<readonly MessageItemView[]> | null = null
  const fetchOlderHistoryPage = async (): Promise<readonly MessageItemView[]> => {
    const sessionId = options.sessionId
    if (sessionId === null || detached || loadRecentHistoryPage === undefined) return []
    if (historyPageSessionId !== sessionId) {
      const initial = await loadRecentHistoryPage(sessionId, CHAT_HISTORY_PAGE_SIZE)
      if (detached || initial?.sessionId !== sessionId) return []
      historyPageSessionId = sessionId
      beforeMessageId = initial.beforeMessageId
    }
    if (beforeMessageId === null) return []
    if (historyPageRequest !== null) return historyPageRequest
    const cursor = beforeMessageId
    const request = (async (): Promise<readonly MessageItemView[]> => {
      const page = await loadRecentHistoryPage(sessionId, CHAT_HISTORY_PAGE_SIZE, cursor)
      if (detached || options.sessionId !== sessionId || historyPageSessionId !== sessionId || page?.sessionId !== sessionId) return []
      beforeMessageId = page.beforeMessageId
      const messages = projectMessageItems(page.messages as unknown as readonly Session['messages'][number][])
      return messages.map(projectMessageItem)
    })()
    historyPageRequest = request
    try {
      return await request
    } finally {
      if (historyPageRequest === request) historyPageRequest = null
    }
  }
  return {
    sessionId: options.sessionId ?? 'new',
    ...(options.sessionId === null || loadRecentHistoryPage === undefined ? {} : {
      loadRecentHistory: async () => {
        const sessionId = options.sessionId
        if (sessionId === null || detached) return undefined
        const page = await loadRecentHistoryPage(sessionId, CHAT_HISTORY_PAGE_SIZE)
        if (detached || page?.sessionId !== sessionId || options.sessionId !== sessionId) return undefined
        historyPageSessionId = sessionId
        beforeMessageId = page.beforeMessageId
        const messages = projectMessageItems(page.messages as unknown as readonly Session['messages'][number][])
        return { title: page.title, messages: messages.map(projectMessageItem) }
      },
      loadOlderHistoryPage: fetchOlderHistoryPage,
    }),
    ...(effectivePreloadedSession === undefined ? {} : { preloadedSession: effectivePreloadedSession }),
    ...(options.insets === undefined ? {} : { insets: options.insets }),
    clock: container.ports.clock,
    ids: container.ports.ids,

    // 异步是有意的：登录态、凭证槽、来源事实都在存储/安全槽里，同步读会读到半截。
    sendGuard: {
      check: async (): Promise<SendGuardVerdict> => {
        const input = await readSendGuardInput()
        const verdict = checkSendGuard(input)
        if (!verdict.ok && verdict.code === 'no_api_key' && input.managedSource === true) {
          return { ...verdict, telemetryCode: 'managed_key_missing' }
        }
        return verdict
      },
    },
    telemetry: (() => {
      const portTelemetry = (container.ports as { readonly telemetry?: ClientTelemetryPort }).telemetry
      const forward = (priority: boolean, event: string, detail: Readonly<Record<string, unknown>>) => {
        try {
          if (priority) {
            ;(portTelemetry?.recordPriority ?? portTelemetry?.record)?.(event, detail)
          } else {
            portTelemetry?.record?.(event, detail)
          }
        } catch {}
        try {
          const attempt = typeof detail.attempt === 'number' ? detail.attempt : 1
          const durationMs = typeof detail.durationMs === 'number' ? detail.durationMs : undefined
          const bytes = typeof detail.totalBytes === 'number' ? detail.totalBytes : undefined
          const firstTokenMs = typeof detail.ttftMs === 'number' ? detail.ttftMs : undefined
          const chunks = typeof detail.chunks === 'number' ? detail.chunks : undefined
          const status = detail.status === 'done' ? 'ok' : detail.status === 'stopped' ? 'aborted' : priority || detail.status === 'error' ? 'error' : 'ok'
          const meta = {
            ...buildMeta({
              flow: 'chat',
              stage: 'chat.settle',
              attempt,
              status,
              ...(durationMs === undefined ? {} : { durationMs }),
              ...(bytes === undefined ? {} : { bytes }),
              ...(firstTokenMs === undefined ? {} : { firstTokenMs }),
              ...(chunks === undefined ? {} : { chunks }),
            }),
            event,
            ...(typeof detail.requestId === 'string' ? { requestId: detail.requestId } : {}),
            ...(typeof detail.billingRoundId === 'string' ? { correlationId: detail.billingRoundId } : {}),
            ...(typeof detail.code === 'string' ? { detail: detail.code } : {}),
            ...(typeof detail.errorTier === 'string' ? { result: detail.errorTier } : typeof detail.tier === 'string' ? { result: detail.tier } : {}),
            ...(typeof detail.count === 'number' ? { count: detail.count } : {}),
          }
          if (priority) {
            recordError(event, meta)
            void flushOfflineTelemetry({ reason: event })
          } else {
            record('chat_done', 'info', event, meta)
          }
        } catch {}
      }
      return {
        record: (event, detail) => forward(false, event, detail),
        recordPriority: (event, detail) => forward(true, event, detail),
      }
    })(),
    rich,
    flushStreamingCheckpoint: () =>
      container.ports.features.chat.registry.flushCheckpoints?.(current?.id) ?? Promise.resolve(),
    draft: {
      load: () => draftStore().load(),
      restoreAttachments: rich.setAttachments,
      save: async (text, editing) => {
        if (!resettingDraft) {
          await draftStore().save({
            text,
            attachments: rich.getAttachments(),
            ...(editing === undefined ? {} : { editing }),
          })
        }
      },
      adoptSession: async (sessionId, text, editing) => {
        if (draftSessionId !== null) return
        draftSessionId = sessionId
        activeDraft = createComposerDraftStore(container.ports.files, sessionId)
        await activeDraft.save({
          text,
          attachments: rich.getAttachments(),
          ...(editing === undefined ? {} : { editing }),
        })
        await newDraft.save({ text: '', attachments: [] })
      },
    },
    resolveImagePreview: createMessageImagePreviewResolver(
      (id) => container.features.attachments.resolve(id),
      container.platform === 'web',
      (id) =>
        rich.getAttachments().find((item) => item.file?.id === id)?.imageBytes ??
        rich.getEditAttachments().find((item) => item.file?.id === id)?.imageBytes,
      container.features.attachments,
    ),
    // 发送中的提问可立即使用草稿图片；草稿清除后由附件仓库接手。
    hasPendingFiles: () => rich.getAttachments().some((item) => item.file !== undefined),
    subscribePendingFiles: (listener) => rich.subscribeAttachments(listener),
    hasPendingEditFiles: () => rich.getEditAttachments().some((item) => item.file !== undefined),
    subscribePendingEditFiles: (listener) => rich.subscribeEditAttachments(listener),
    clearPendingEditFiles: () => rich.setEditAttachments([]),
    subscribeSessionMeta: (listener) => {
      if (sessionMetaListeners.size === 0) {
        const unsubCache = subscribeCachedSessionMeta(container, (event) => {
          applyMetaPatchToCurrent(event.sessionId, event.patch)
          for (const item of Array.from(sessionMetaListeners)) item(event)
        })
        sessionMetaListeners.add(listener)
        return () => {
          sessionMetaListeners.delete(listener)
          if (sessionMetaListeners.size === 0) unsubCache()
        }
      }
      sessionMetaListeners.add(listener)
      return () => {
        sessionMetaListeners.delete(listener)
      }
    },
    pendingFiles: () =>
      toMessageFiles(
        rich.getAttachments().flatMap((item) => (item.file === undefined ? [] : [item.file])),
      ),
    currentSessionId: (): string | null => current?.id ?? (detached ? null : (options.sessionId ?? null)),
    resetSession: (): void => {
      // 「开启新对话」发生在「当前已经是新会话」时，路由参数没变、端口不会重建：
      // 这里把装配层持有的会话与待发附件清空，界面再换一个端口身份就是一屏全新对话。
      // 「脱离」标记同样管删除：删掉的正是路由里那条会话时，这个端口此后既不报它的 id、
      // 也不会再去盘上读它（否则任何一次重建 core 都会拿着已删 id 读出 session-not-found）。
      current = null
      detached = true
      draftSessionId = null
      activeDraft = newDraft
      resettingDraft = true
      try {
        rich.setAttachments([])
        rich.setEditAttachments([])
      } finally {
        resettingDraft = false
      }
    },

    // 读不到就给 null，界面按平台再判一次 —— 这里**不**把「读不到」吞成「不支持」，
    // 否则没选过来源的全新安装会被说成「这个渠道不能朗读」。
    modelCapabilities: async (): Promise<Readonly<Record<string, boolean>> | null> => {
      try {
        const selection = await container.features.models.current()
        // 没选过来源（全新安装）= 不知道，不是「内置渠道不支持」：两者差别见 `useReadAloudCapability` 头注释
        if (selection === null) {
          return null
        }
        const snapshot = await container.features.models.capabilities(selection.sourceId)
        return snapshot.capabilities
      } catch {
        return null
      }
    },
    readChannelDiagnosticHint: async () => {
      try {
        const selection = await container.ports.features.models.selection.read()
        const effectiveSourceId = selection?.sourceId ?? 'builtin'
        const facts = await container.ports.features.models.catalog.get(effectiveSourceId)
        const locked = facts?.locked === true
        const channel: RoundDiagnosticChannel =
          locked || effectiveSourceId === 'builtin'
            ? 'builtin'
            : facts?.protocol === 'deepseek'
              ? 'official'
              : 'third-party'
        const model = selection?.model || facts?.defaults.model || ''
        return {
          channel,
          managedBilling: locked,
          ...(model === '' ? {} : { model }),
        }
      } catch {
        return null
      }
    },
    takeRoundTransportMeta: (roundId) => chatStreamBus.takeRoundMeta?.(roundId),
    // 流式增量：传输层每收到一段正文就广播一次，核心把它合并进「在飞的那条回复」。
    // 取消订阅后不再回调（总线 `subscribe` 的返回值）。
    stream: {
      subscribe: (listener, roundId, sessionId) =>
        chatStreamBus.subscribe((text, kind) => listener({ kind, text }), roundId, sessionId),
      getActiveRound: (sessionId) => chatStreamBus.getActiveRound?.(sessionId),
      isSessionActive: (sessionId) => isBackgroundRoundActive(sessionId),
      subscribeCompletion: (sessionId, listener) =>
        chatStreamBus.subscribeCompletion?.(sessionId, listener) ?? (() => {}),
    },
    schedule: (intervalMs, tick) => {
      const timer = setInterval(tick, intervalMs)
      return () => clearInterval(timer)
    },
    // W11-06 / WP-C：中断检查点端口。此前这里漏传，聊天页因此常驻「本机装配未完成」。
    lifecycle: container.ports.adapters.lifecycle,
    checkpoints: createCheckpointRecoveryPort({
      store: container.ports.features.sessions.store,
      isActive: (sessionId) => container.ports?.features?.chat?.registry?.isActive?.(sessionId) === true,
      onSessionRecovered: (recovered) => {
        updateCachedSessionIfPresent(container, recovered)
        if (!detached && current !== null && current.id === recovered.id) {
          current = recovered
        }
      },
      now: () => container.ports.clock.now(),
    }),
    useCases: {
      async load(): Promise<SessionLoadResultView> {
        // Ports created for a new chat can outlive the route that adopted its persisted ID.
        const sessionId = options.sessionId ?? current?.id ?? null
        if (sessionId === null || detached) {
          return { ok: true, session: null }
        }
        try {
          const opened = await container.features.sessions.open(sessionId)
          if (!opened.ok) {
            return { ok: false, code: opened.error.code, message: opened.error.message }
          }
          updateCurrent(opened.value)
          return { ok: true, session: opened.value }
        } catch (error) {
          return { ok: false, code: 'session-store-failed', message: recordUploadError('attachment prepare failed', error) }
        }
      },

      async send(
        text: string,
        streamRoundId: string,
        onQuestionPersisted?: (persisted?: { readonly session: Session; readonly reply: Reply }) => void,
        correlation?: RoundCorrelation,
        beforeSettles?: PresentationWaiter,
      ): Promise<RoundResultView> {
        const startedAt = Date.now()
        const wasNewSession = current === null
        try {
          recordAction('chat_send', 'send-message', {
            hasFiles: rich.getAttachments().length > 0,
            ...buildMeta({ flow: 'chat', stage: 'chat.send', attempt: correlation?.attempt ?? 1, status: 'ok' }),
            ...(correlation === undefined ? {} : { correlationId: correlation.billingRoundId }),
          })
        } catch {}
        const presentation = beforeSettles === undefined ? {} : { beforeSettles }
        const cancellation = createRoundCancellation()
        activeSend = cancellation
        let trackedSessionId: string | null = current?.id ?? null
        if (trackedSessionId !== null) {
          chatStreamBus.startRound?.(trackedSessionId, streamRoundId)
        }
        const handleInitialSendPersisted = (persisted?: { readonly session: Session; readonly reply: Reply }): void => {
          if (persisted !== undefined) {
            updateCurrent(persisted.session)
            if (trackedSessionId === null) {
              trackedSessionId = persisted.session.id
              chatStreamBus.startRound?.(trackedSessionId, streamRoundId)
            }
          }
          onQuestionPersisted?.(persisted)
        }
        const persistence = { onQuestionPersisted: handleInitialSendPersisted }
        try {
          // 已有会话发送前同步盘上最新会话信封（title / pinnedAt），避免抽屉改名/置顶/自动标题被闭包旧快照回滚（INV-06），
          // 同时保持内存消息树原样，避免重灌 attachment_meta 字段与当轮新附件元数据产生形态差异。
          if (current !== null) {
            const store = container.ports.features.sessions.store
            const latest = await (
              typeof store.loadSessionMeta === 'function'
                ? store.loadSessionMeta(current.id)
                : store.loadSession(current.id)
            ).catch(() => undefined)
            if (latest !== undefined) {
              const refreshed: Session = { ...current, title: latest.title }
              if (latest.pinnedAt === undefined) {
                delete (refreshed as { pinnedAt?: number }).pinnedAt
              } else {
                ;(refreshed as { pinnedAt?: number }).pinnedAt = latest.pinnedAt
              }
              current = refreshed
            }
          }
          if (rich.getAttachments().length > 0) {
            const view = await rich.sendWithAttachments({
              text,
              session: current,
              streamRoundId,
              ...(correlation === undefined ? {} : { billingRoundId: correlation.billingRoundId, attempt: correlation.attempt }),
              cancellation,
              ...presentation,
              ...persistence,
            })
            const overrideText = stoppedOverrides.get(streamRoundId)
            const settledView =
              view.ok && overrideText !== undefined
                ? await (async (): Promise<RoundResultView> => {
                    stoppedOverrides.delete(streamRoundId)
                    const clampedSession: Session = {
                      ...view.session,
                      messages: view.session.messages.map((message) =>
                        message.id === view.replyId && message.role === 'assistant'
                          ? {
                              ...message,
                              status: 'stopped',
                              blocks: clampReplyBlocks(message.blocks, overrideText) as typeof message.blocks,
                            }
                          : message,
                      ),
                    }
                    updateCurrent(clampedSession)
                    try {
                      const store = container.ports.features.sessions.store
                      if (typeof store.saveRoundChanges === 'function') {
                        await store.saveRoundChanges(clampedSession, view.replyId)
                      } else {
                        await store.saveSession(clampedSession)
                      }
                    } catch {}
                    return { ...view, text: overrideText, status: 'stopped', session: clampedSession }
                  })()
                : view
            if (settledView.ok) {
              trackedSessionId = settledView.session.id
              if (wasNewSession) maybeGenerateNewSessionTitleInBackground(settledView.session, text)
            }
            try {
              const durationMs = Math.max(0, Date.now() - startedAt)
              if (settledView.ok) {
                if (settledView.text.length > 0) record('chat_first_token', 'info', 'chat first token observed', { flow: 'chat', durationMs })
                record('chat_done', 'info', 'chat round finished', { flow: 'chat', durationMs })
              } else if (settledView.code === 'chat-round-stopped') {
                record('chat_abort', 'info', 'chat round aborted', { flow: 'chat', durationMs })
              }
            } catch {}
            return settledView
          }
          const result = await container.features.chat.send({
            session: current,
            text,
            files: [],
            streamRoundId,
            ...(correlation === undefined ? {} : { billingRoundId: correlation.billingRoundId, attempt: correlation.attempt }),
            cancellation,
            ...presentation,
            ...persistence,
          })
          if (result.ok) trackedSessionId = result.value.session.id
          try {
            const durationMs = Math.max(0, Date.now() - startedAt)
            if (result.ok) {
              const replyText = getReplyText(result.value.reply)
              if (replyText.length > 0) record('chat_first_token', 'info', 'chat first token observed', { flow: 'chat', durationMs })
              record('chat_done', 'info', 'chat round finished', { flow: 'chat', durationMs })
            } else if (result.error.code === 'chat-round-stopped') {
              record('chat_abort', 'info', 'chat round aborted', { flow: 'chat', durationMs })
            }
          } catch {}
          if (!result.ok) {
            return roundFailure(result.error.code, result.error.message)
          }
          const finalized = await finalizeRound(result.value, streamRoundId)
          if (finalized.ok && wasNewSession) {
            maybeGenerateNewSessionTitleInBackground(finalized.session, text)
          }
          return finalized
        } catch (error) {
          return roundFailure('chat-transport-failed', error instanceof Error ? error.message : String(error))
        } finally {
          cancellation.dispose()
          if (activeSend === cancellation) activeSend = undefined
          if (trackedSessionId !== null) {
            chatStreamBus.finishRound?.(trackedSessionId, streamRoundId)
          }
          completedRounds.delete(streamRoundId)
        }
      },

      async stop(
        stopInput?: string | { readonly requestId?: string; readonly settledText?: string; readonly visiblePrefix?: string },
      ): Promise<{ ok: boolean; message: string | null }> {
        const stopOptions = typeof stopInput === 'string' ? { visiblePrefix: stopInput } : stopInput
        const visiblePrefix = stopOptions?.visiblePrefix
        if (stopOptions?.requestId !== undefined && stopOptions.settledText !== undefined) {
          const completed = completedRounds.get(stopOptions.requestId)
          if (completed !== undefined) {
            completedRounds.delete(stopOptions.requestId)
            await clampRoundToText(completed, stopOptions.settledText)
          } else {
            stoppedOverrides.set(stopOptions.requestId, stopOptions.settledText)
          }
        }
        if (activeSend !== undefined) {
          if (visiblePrefix !== undefined) {
            if (current !== null) {
              try {
                container.features.chat.stop(current.id, visiblePrefix)
              } catch {}
            } else {
              const registry = container.ports.features.chat.registry as {
                abortAll?: (prefix?: string) => number
              }
              registry.abortAll?.(visiblePrefix)
            }
          }
          activeSend.abort()
          return { ok: true, message: null }
        }
        if (current === null) {
          const registry = container.ports.features.chat.registry as {
            abortAll?: (visiblePrefix?: string) => number
          }
          if (typeof registry.abortAll === 'function' && registry.abortAll(visiblePrefix) > 0) {
            return { ok: true, message: null }
          }
          return { ok: false, message: '当前没有会话可停止' }
        }
        try {
          const result = await container.features.chat.stop(current.id, visiblePrefix)
          return result.ok ? { ok: true, message: null } : { ok: false, message: result.error.message }
        } catch (error) {
          return { ok: false, message: recordUploadError('attachment prepare failed', error) }
        }
      },

      regenerate: (messageId, streamRoundId, correlation, beforeSettles) =>
        runSessionRound(streamRoundId, '还没有会话，无法重新生成', (sessionId) =>
          container.features.chat.regenerate({
            sessionId,
            ...(current !== null && current.id === sessionId ? { session: current } : {}),
            messageId,
            streamRoundId,
            ...(correlation === undefined ? {} : { billingRoundId: correlation.billingRoundId, attempt: correlation.attempt }),
            ...(beforeSettles === undefined ? {} : { beforeSettles }),
            onInitialPersisted: ({ session }) => {
              updateCurrent(session)
            },
          })),

      continueGeneration: (messageId, streamRoundId, correlation, beforeSettles) =>
        runSessionRound(streamRoundId, '还没有会话，无法继续生成', (sessionId) =>
          container.features.chat.continue({
            sessionId,
            ...(current !== null && current.id === sessionId ? { session: current } : {}),
            messageId,
            streamRoundId,
            ...(correlation === undefined ? {} : { billingRoundId: correlation.billingRoundId, attempt: correlation.attempt }),
            ...(beforeSettles === undefined ? {} : { beforeSettles }),
            onInitialPersisted: ({ session }) => {
              updateCurrent(session)
            },
          })),

      async switchVersion(messageId: string): Promise<VersionSwitchResultView> {
        if (current === null) {
          return { ok: false, code: 'session-missing', message: '还没有会话可切换版本' }
        }
        // 流式生成进行中拒绝切分支，避免与后台 saveRoundChanges 竞态覆盖（INV-02）。
        if (container.ports.features.chat.registry.isActive?.(current.id) === true) {
          return { ok: false, code: 'chat-round-busy', message: '当前回复正在生成，请先停止再切换版本' }
        }
        const store = container.ports.features.sessions.store
        const latest = await store.loadSession(current.id).catch(() => undefined)
        const baseSession = latest ?? current
        const selected = container.features.messages.selectVersion({ session: baseSession, messageId })
        if (!selected.ok) {
          return { ok: false, code: selected.error.code, message: selected.error.message }
        }
        try {
          if (store.updateSelectedChild !== undefined) {
            const target = selected.value.messages.find((item) => item.id === messageId)
            const parentId = target?.parentId ?? null
            // 沿选中链路推算新的 active tip，同步维护分页游标且不触碰 sessions.title/pinned_at（INV-06）。
            const byId = new Map(selected.value.messages.map((item) => [item.id, item]))
            let cursor: string | null | undefined = selected.value.rootMessageId ?? null
            let tip: string | null = null
            while (typeof cursor === 'string' && cursor.length > 0) {
              const node = byId.get(cursor)
              if (node === undefined) {
                tip = null
                break
              }
              byId.delete(cursor)
              tip = node.id
              cursor = node.selectedChildId ?? null
            }
            await store.updateSelectedChild(selected.value.id, parentId, messageId, tip)
          } else {
            await store.saveSession(selected.value)
          }
        } catch (error) {
          return { ok: false, code: 'session-store-failed', message: recordUploadError('attachment prepare failed', error) }
        }
        updateCurrent(selected.value)
        return { ok: true, session: selected.value }
      },

      edit: async (input) => {
        if (rich.getEditAttachments().length > 0) {
          if (current === null) {
            return { ok: false, code: 'chat-no-session', message: '还没有会话，无法修改提问', retryable: false }
          }
          const sessionId = current.id
          const cancellation = createRoundCancellation()
          activeSend = cancellation
          chatStreamBus.startRound?.(sessionId, input.streamRoundId)
          try {
            const view = await rich.editWithAttachments({
              sessionId,
              session: current,
              messageId: input.messageId,
              content: input.content,
              streamRoundId: input.streamRoundId,
              ...(input.billingRoundId === undefined ? {} : { billingRoundId: input.billingRoundId }),
              ...(input.attempt === undefined ? {} : { attempt: input.attempt }),
              ...(input.beforeSettles === undefined ? {} : { beforeSettles: input.beforeSettles }),
              cancellation,
              onInitialPersisted: (session, replyId) => {
                updateCurrent(session)
                input.onInitialPersisted?.(session, replyId)
              },
            })
            const overrideText = stoppedOverrides.get(input.streamRoundId)
            if (view.ok && overrideText !== undefined) {
              stoppedOverrides.delete(input.streamRoundId)
              const clampedSession: Session = {
                ...view.session,
                messages: view.session.messages.map((message) =>
                  message.id === view.replyId && message.role === 'assistant'
                    ? {
                        ...message,
                        status: 'stopped',
                        blocks: clampReplyBlocks(message.blocks, overrideText) as typeof message.blocks,
                      }
                    : message,
                ),
              }
              updateCurrent(clampedSession)
              try {
                const store = container.ports.features.sessions.store
                if (typeof store.saveRoundChanges === 'function') {
                  await store.saveRoundChanges(clampedSession, view.replyId)
                } else {
                  await store.saveSession(clampedSession)
                }
              } catch {}
              return { ...view, text: overrideText, status: 'stopped', session: clampedSession }
            }
            return view
          } finally {
            cancellation.dispose()
            if (activeSend === cancellation) activeSend = undefined
            chatStreamBus.finishRound?.(sessionId, input.streamRoundId)
            completedRounds.delete(input.streamRoundId)
          }
        }
        return runSessionRound(input.streamRoundId, '还没有会话，无法修改提问', (sessionId) =>
          container.features.chat.edit({
            sessionId,
            ...(current !== null && current.id === sessionId ? { session: current } : {}),
            messageId: input.messageId,
            content: input.content,
            streamRoundId: input.streamRoundId,
            ...(input.billingRoundId === undefined ? {} : { billingRoundId: input.billingRoundId }),
            ...(input.attempt === undefined ? {} : { attempt: input.attempt }),
            ...(input.beforeSettles === undefined ? {} : { beforeSettles: input.beforeSettles }),
            onInitialPersisted: ({ session, reply }) => {
              updateCurrent(session)
              input.onInitialPersisted?.(session, reply.id)
            },
          }))
      },
    },
  }
}
