import { ANTHROPIC_VERSION, getSpec, type ProviderKind } from '../../../../../src/services/api/providers.js'
import type { ResponsesRequest, ResponsesToolChoice } from '../../../../../src/services/api/responses/index.js'
import type { ChatRoundRequest } from '../../../../../src/features/chat/ports/chatTransport.js'
import { SAFETY_CHECK, serverTools } from '../../../../../src/services/chat/pure/requestBody.js'
export { ANTHROPIC_VERSION, SAFETY_CHECK, serverTools }
import {
  DEFAULT_CAS_DOCUMENT_MIN_CHARS,
  LEGACY_ATTACHMENT_PREFIX,
  type AttachmentCasCache,
  type AttachmentTextReader,
} from './chatAttachmentContext.js'
import {
  buildContextPayload,
  type MobileChatCompactionWiring,
} from './chatDeps.js'
import { isOutboundImage, outboundModelOf, outboundToolsOf } from './responsesOutbound.js'
import { mapStatelessRoundRequest } from './responsesRoundMapping.js'
import {
  MAX_RESPONSES_ROUND_IMAGE_BYTES,
  readResponsesImage,
  resolveDocumentTextCasContent,
  RESPONSES_IMAGE_UNSUPPORTED,
  supportsResponsesImages,
  type LocalImageReader,
  type ReadResponsesImageOptions,
  type ResponsesImageBlock,
  type UploadAttachmentCas,
} from './responsesImages.js'

type ResponsesRequestEndpoint = {
  readonly baseUrl: string
  readonly id?: string
  readonly protocol?: 'openai' | 'anthropic'
  readonly model?: string | null
  readonly providerKind?: ProviderKind
  readonly vision?: boolean
  readonly managed?: boolean
  readonly reasoningControl?: {
    readonly control?: string
    readonly supportsDisable?: boolean
    readonly transports?: readonly string[]
  }
}

// Direct OpenAI models retain the provider's native effort controls.
export const supportsResponsesThinking = (endpoint: {
  readonly protocol?: string
  readonly baseUrl?: string
  readonly model?: string | null
}): boolean => {
  if (endpoint.protocol !== 'openai') return false
  try {
    const url = new URL(endpoint.baseUrl ?? '')
    if (url.username || url.password || url.search || url.hash || !/^\/(?:v1\/?)?$/.test(url.pathname)) return false
    return url.origin === 'https://api.openai.com' && /^(?:gpt-5\.1(?:-2025-11-13)?|gpt-5\.4(?:-2026-03-05)?)$/.test(endpoint.model ?? '')
  } catch {
    return false
  }
}

type ResponsesLog = (event: string, detail: Record<string, unknown>) => void

export type StatelessResponsesRoundRequestDeps = {
  /** 附件正文读取口（与默认 transport 同一份；不传 = 附件只有文件名没有正文） */
  readonly attachments?: AttachmentTextReader & Partial<LocalImageReader>
  /** 当前账号的自定义提示词（同步读；空串 = 没有） */
  /** 按会话读取自定义系统提示词（支持异步直接查表，避免切会话读到全局串台单例） */
  readonly readCustomPrompt?: (sessionId: string | null) => string | Promise<string>
  readonly baseSystemPrompt?: string
  /** 本轮会话 id 的兜底来源（`request.context.sessionId` 优先） */
  readonly readSessionId?: () => string | null
  readonly compaction?: MobileChatCompactionWiring
  /** 端点解析（模型 / 协议 / 思考字段档位都从这儿来，与默认路径同一份） */
  readonly resolveEndpoint?: () => Promise<ResponsesRequestEndpoint>
  readonly log?: ResponsesLog
  /** 当前账号作用域：仅用于内置托管渠道的多轮 CAS 摘要复用 */
  readonly accountScope?: string
  readonly casCache?: AttachmentCasCache
  /** 可选多模态 CAS 上传通道（成功返回 `cas://...` 引用，失败自动回落内联 Base64） */
  readonly uploadCas?: UploadAttachmentCas
  readonly casMinBytes?: number
  readonly now?: () => number
  readonly onUploadStage?: (stage: 'serialization' | 'attachment_upload', detail?: { readonly pendingBytes?: number }) => void
  readonly onUploadProgress?: (detail?: { readonly uploadedBytes?: number }) => void
}

export const assembleResponsesContext = async (
  deps: StatelessResponsesRoundRequestDeps,
  request: ChatRoundRequest,
  endpoint: ResponsesRequestEndpoint | null,
  sessionId: string | null,
) => {
  const model = outboundModelOf(endpoint?.model, request.switches.model)
  if (model === null || model.trim() === '') throw new Error('responses-model-unavailable')
  const custom = ((await deps.readCustomPrompt?.(sessionId)) ?? '').trim()
  const reuseCas = endpoint?.managed === true && typeof deps.accountScope === 'string' && deps.accountScope.trim() !== ''
  const assembled = await buildContextPayload({
    request,
    attachments: deps.attachments,
    log: deps.log ?? (() => undefined),
    customPrompt: custom === '' ? undefined : custom,
    baseSystemPrompt: deps.baseSystemPrompt,
    sessionId,
    // No local session identity means there are no addressable compaction epochs.
    compaction: sessionId === null ? undefined : deps.compaction,
    ...(reuseCas ? { accountScope: deps.accountScope, reuseCas: true } : {}),
    ...(deps.casCache === undefined ? {} : { casCache: deps.casCache }),
  })
  const spec = getSpec(endpoint?.providerKind ?? (endpoint?.protocol === 'anthropic' ? 'deepseek' : 'ours'))
  const search = request.switches.search === true && spec.caps.search
  /**
   * 内置渠道的搜索走网关：本地**不**声明 `deepseek_web_search`（那是 DeepSeek 官方的扩展协议），
   * 只发标准 `tool_choice` —— 开 = `auto`（网关注入工具并服务端执行），关 = `none`（零工具）。
   * 其它渠道维持原判定：开了搜索才带 DeepSeek 扩展工具，且从不发 `tool_choice`。
   */
  const gatewaySearch = spec.kind === 'ours'
  const toolChoice: ResponsesToolChoice | undefined = gatewaySearch ? (search ? 'auto' : 'none') : undefined
  return {
    assembled,
    model,
    tools: gatewaySearch ? undefined : outboundToolsOf(search, () => serverTools(true)),
    toolChoice,
  }
}

const withImageContent = (
  message: { readonly role: string; readonly content: string },
  images: readonly ResponsesImageBlock[],
) => images.length === 0 ? message : {
  role: 'user',
  content: [
    ...(message.content.trim() === '' ? [] : [{ type: 'input_text', text: message.content }]),
    ...images,
  ],
}

export const createResponsesRoundPayload =
  (deps: StatelessResponsesRoundRequestDeps) =>
  async (request: ChatRoundRequest) => {
    const endpoint = deps.resolveEndpoint === undefined ? null : await deps.resolveEndpoint()
    const sessionId = request.context.sessionId?.trim() || deps.readSessionId?.()?.trim() || null
    const { assembled, model, tools, toolChoice } = await assembleResponsesContext(deps, request, endpoint, sessionId)
    const includeImages = endpoint !== null && supportsResponsesImages({
      ...endpoint,
      sourceId: endpoint.id ?? '',
      model,
    })
    const currentImages = request.context.question.files?.filter(isOutboundImage) ?? []
    if (currentImages.length > 0 && !includeImages) throw new Error(RESPONSES_IMAGE_UNSUPPORTED)

    const reader = deps.attachments?.readMeta !== undefined && deps.attachments.readOriginal !== undefined
      ? { readMeta: deps.attachments.readMeta, readOriginal: deps.attachments.readOriginal }
      : undefined
    let pendingUploadBytesReported = 0
    const onUploadStart = (size: number): void => {
      pendingUploadBytesReported += size
      deps.onUploadStage?.('attachment_upload', { pendingBytes: pendingUploadBytesReported })
    }
    const onUploadDone = (size: number): void => {
      deps.onUploadProgress?.({ uploadedBytes: size })
    }
    const casImageOptions: ReadResponsesImageOptions | undefined =
      endpoint?.managed === true && typeof deps.accountScope === 'string' && deps.accountScope.trim() !== ''
        ? {
            accountScope: deps.accountScope,
            reuseCas: true,
            ...(deps.casCache === undefined ? {} : { casCache: deps.casCache }),
            ...(deps.uploadCas === undefined ? {} : { uploadCas: deps.uploadCas }),
            ...(deps.casMinBytes === undefined ? {} : { casMinBytes: deps.casMinBytes }),
            ...(deps.now === undefined ? {} : { now: deps.now }),
            onUploadStart,
            onUploadDone,
          }
        : undefined
    let remaining = MAX_RESPONSES_ROUND_IMAGE_BYTES
    const IMAGE_READ_CONCURRENCY = 3
    const readImages = async (
      files: typeof currentImages,
      imageOptions?: ReadResponsesImageOptions,
    ): Promise<readonly ResponsesImageBlock[]> => {
      if (files.length === 0) return []
      if (files.length === 1) {
        const { block, size } = await readResponsesImage(reader, files[0]!, remaining, imageOptions)
        remaining -= size
        return [block]
      }
      // 多图受控并发读取与 CAS 上传（上限 3 路并发，保持原始顺序与总字节预算硬校验）
      const budgetAtStart = remaining
      const results = new Array<{ readonly block: ResponsesImageBlock; readonly size: number }>(files.length)
      let cursor = 0
      const worker = async (): Promise<void> => {
        for (;;) {
          const idx = cursor
          cursor += 1
          if (idx >= files.length) return
          results[idx] = await readResponsesImage(reader, files[idx]!, budgetAtStart, imageOptions)
        }
      }
      await Promise.all(
        Array.from({ length: Math.min(IMAGE_READ_CONCURRENCY, files.length) }, () => worker()),
      )
      const blocks: ResponsesImageBlock[] = []
      for (const item of results) {
        remaining -= item.size
        if (remaining < 0) {
          throw new Error('图片总大小超出当前请求限制')
        }
        blocks.push(item.block)
      }
      return blocks
    }
    // Validate the current turn strictly. Old provider IDs and unavailable old originals
    // cannot be replayed; keep their text instead, so old conversations remain usable.
    const current = await readImages(currentImages, casImageOptions)
    const kept = new Set(assembled.plan.keptTurnIds)
    const history = request.context.history.filter((msg) =>
      (msg.role === 'user' || msg.role === 'assistant') && kept.has(msg.id))
    const maybeCasDocumentMessage = async (
      message: { readonly role: string; readonly content: string },
    ): Promise<{ readonly role: string; readonly content: string }> => {
      if (
        casImageOptions === undefined ||
        message.role !== 'user' ||
        !message.content.startsWith(LEGACY_ATTACHMENT_PREFIX) ||
        message.content.length < DEFAULT_CAS_DOCUMENT_MIN_CHARS
      ) {
        return message
      }
      const resolvedContent = await resolveDocumentTextCasContent(message.content, {
        accountScope: casImageOptions.accountScope,
        reuseCas: true,
        ...(casImageOptions.casCache === undefined ? {} : { casCache: casImageOptions.casCache }),
        ...(casImageOptions.uploadCas === undefined ? {} : { uploadCas: casImageOptions.uploadCas }),
        ...(deps.now === undefined ? {} : { now: deps.now }),
        onUploadStart,
        onUploadDone,
        minChars: DEFAULT_CAS_DOCUMENT_MIN_CHARS,
      })
      return resolvedContent === message.content ? message : { ...message, content: resolvedContent }
    }
    const hotWindow = assembled.segments.hotWindow
    const multimodalItems = []
    // Fit the latest historical images first without changing the final message order.
    for (let index = hotWindow.length - 1; index >= 0; index -= 1) {
      const rawMessage = hotWindow[index]
      if (rawMessage === undefined) continue
      const message = await maybeCasDocumentMessage(rawMessage)
      const previous = history[index]
      const images = previous?.role === 'user' && message.role === 'user'
        ? previous.files?.filter(isOutboundImage) ?? []
        : []
      const blocks: ResponsesImageBlock[] = []
      if (includeImages) {
        for (const file of images) {
          try {
            blocks.push(...await readImages([file], casImageOptions))
          } catch {
            // No file identifier, MIME, name or bytes go into diagnostics.
            deps.log?.('responses-history-image-unavailable', {})
          }
        }
      }
      // Keep image-only history valid when its original is not replayable.
      multimodalItems.push(images.length > 0 && message.content.trim() === '' && blocks.length === 0
        ? { role: 'user', content: '[图片原件未提供]' }
        : withImageContent(message, blocks))
    }
    multimodalItems.reverse()
    for (const [index, rawMessage] of assembled.segments.input.entries()) {
      const message = await maybeCasDocumentMessage(rawMessage)
      multimodalItems.push(withImageContent(message, index === 0 ? current : []))
    }
    const mode = request.switches.reasoning
    let reasoning: ResponsesRequest['reasoning']
    if (endpoint?.managed === true) {
      const control = endpoint.reasoningControl
      if (control?.control === 'supported' &&
        control.transports?.includes('sse') !== false &&
        (mode === 'on' || (mode === 'off' && control.supportsDisable === true))) {
        reasoning = { enabled: mode === 'on' }
      }
    } else if (endpoint !== null && supportsResponsesThinking({ ...endpoint, model })) {
      const thinking = mode === 'on' || (mode !== 'off' && request.switches.thinking)
      reasoning = thinking ? { effort: 'high', summary: 'auto' } : { effort: 'none' }
    }
    return { full: mapStatelessRoundRequest({
      assembled, model, multimodalItems,
      ...(tools === undefined ? {} : { tools }),
      ...(toolChoice === undefined ? {} : { toolChoice }),
      ...(reasoning === undefined ? {} : { reasoning }),
    }), deltaLength: assembled.segments.input.length }
  }

export const createStatelessResponsesRoundRequest = (deps: StatelessResponsesRoundRequestDeps) =>
  async (request: ChatRoundRequest): Promise<ResponsesRequest> =>
    (await createResponsesRoundPayload(deps)(request)).full
