import {
  classifyErrorSignature,
  isContextLimitMessage,
  isRetryableStatus,
  parseErrorField,
  UPSTREAM_HTML_CODE,
} from '../../../../../src/services/api/errors.js'
import { messages } from './chatI18n.js'

const hasUserReadableText = (text: string): boolean =>
  /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]/.test(text)

export type ChatErrorTier =
  | 'connectTimeout'
  | 'firstTokenTimeout'
  | 'idleTimeout'
  | 'idleStalled'
  | 'emptyStream'
  | 'upstreamReturnedHtml'
  | 'streamInterrupted'
  | 'networkUnreachable'
  | 'unauthorized'
  | 'insufficientBalance'
  | 'rateLimited'
  | 'serverBusy'
  | 'contentFilter'
  | 'modelInvalid'
  | 'contextLimit'
  | 'upstreamRefusal'
  | 'badRequest'
  | 'upstreamRejected'
  | 'unclassified'
  | 'unknown'

export type ChatErrorExit = 'models' | 'modelPicker' | 'settings' | 'wallet'

export type ChatErrorCategory = 'setup' | 'auth' | 'network' | 'service' | 'content'

const CATEGORY_OF_TIER: Record<ChatErrorTier, ChatErrorCategory> = {
  connectTimeout: 'network',
  firstTokenTimeout: 'service',
  idleTimeout: 'service',
  idleStalled: 'service',
  emptyStream: 'service',
  upstreamReturnedHtml: 'setup',
  streamInterrupted: 'network',
  networkUnreachable: 'network',
  unauthorized: 'auth',
  insufficientBalance: 'service',
  rateLimited: 'service',
  serverBusy: 'service',
  contentFilter: 'content',
  modelInvalid: 'setup',
  contextLimit: 'content',
  upstreamRefusal: 'content',
  badRequest: 'content',
  upstreamRejected: 'content',
  unclassified: 'service',
  unknown: 'service',
}

export interface ChatErrorContext {
  readonly code: string

  readonly message?: string

  readonly kind?: string

  readonly apiCode?: string
  readonly status?: number
  readonly upstreamCode?: string

  readonly detail?: string
}

export interface ChatErrorText {
  readonly title: string

  readonly description: string

  readonly tier: ChatErrorTier

  readonly category: ChatErrorCategory

  readonly action?: ChatErrorExit

  readonly quotaAction?: true

  readonly diagnostics?: string

  readonly upstream?: string
}

const zh = messages.zh

const COPY = {
  requestTimeout: zh['mobileChat.error.requestTimeout'],
  replyFirstTokenTimeout: zh['mobileChat.error.replyFirstTokenTimeout'],
  replyIdleTimeout: zh['mobileChat.error.replyIdleTimeout'],
  replyWaitingStalled: zh['mobileChat.error.replyWaitingStalled'],
  replyEmptyStream: zh['mobileChat.error.replyEmptyStream'],
  upstreamReturnedHtml: zh['mobileChat.error.upstreamReturnedHtml'],
  replyStreamInterrupted: zh['mobileChat.error.replyStreamInterrupted'],
  replyNetworkUnreachable: zh['mobileChat.error.replyNetworkUnreachable'],
  apiKeyRejected: zh['mobileChat.error.apiKeyRejected'],
  replyInsufficientBalance: zh['mobileChat.error.replyInsufficientBalance'],
  replyRateLimited: zh['mobileChat.error.replyRateLimited'],
  replyServerBusy: zh['mobileChat.error.replyServerBusy'],
  replyContentFiltered: zh['mobileChat.error.replyContentFiltered'],
  replyModelInvalid: zh['mobileChat.error.replyModelInvalid'],
  replyContextLimit: zh['mobileChat.error.replyContextLimit'],
  replyUpstreamRefusal: zh['mobileChat.error.replyUpstreamRefusal'],
  replyParamInvalid: zh['mobileChat.error.replyParamInvalid'],
  replyBadRequest: zh['mobileChat.error.replyBadRequest'],
  replyUpstreamRejected: zh['mobileChat.error.replyUpstreamRejected'],
  replyUnclassifiedRetryable: zh['mobileChat.error.replyUnclassifiedRetryable'],
  replyUnclassifiedFatal: zh['mobileChat.error.replyUnclassifiedFatal'],
  replyUnknownError: zh['mobileChat.error.replyUnknownError'],
} as const

const TITLES: Record<ChatErrorTier, string> = {
  connectTimeout: zh['mobileChat.errorTitle.connectTimeout'],
  firstTokenTimeout: zh['mobileChat.errorTitle.firstTokenTimeout'],
  idleTimeout: zh['mobileChat.errorTitle.idleTimeout'],
  idleStalled: zh['mobileChat.errorTitle.idleTimeout'],
  emptyStream: zh['mobileChat.errorTitle.emptyStream'],
  upstreamReturnedHtml: zh['mobileChat.errorTitle.upstreamReturnedHtml'],
  streamInterrupted: zh['mobileChat.errorTitle.streamInterrupted'],
  networkUnreachable: zh['mobileChat.errorTitle.networkUnreachable'],
  unauthorized: zh['mobileChat.errorTitle.unauthorized'],
  insufficientBalance: zh['mobileChat.errorTitle.insufficientBalance'],
  rateLimited: zh['mobileChat.errorTitle.rateLimited'],
  serverBusy: zh['mobileChat.errorTitle.serverBusy'],
  contentFilter: zh['mobileChat.errorTitle.contentFilter'],
  modelInvalid: zh['mobileChat.errorTitle.modelInvalid'],
  contextLimit: zh['mobileChat.errorTitle.contextLimit'],
  upstreamRefusal: zh['mobileChat.errorTitle.upstreamRefusal'],
  badRequest: zh['mobileChat.errorTitle.badRequest'],
  upstreamRejected: zh['mobileChat.errorTitle.badRequest'],
  unclassified: zh['mobileChat.errorTitle.unclassified'],
  unknown: zh['mobileChat.errorTitle.unclassified'],
}

const PARAM_EVIDENCE_CODES: readonly string[] = [
  'invalid_parameter',
  'missing_required_parameter',
  'invalid_request_body',
]

const contextOf = (
  error: ChatErrorContext & { readonly message: string }
): { readonly condition: ReturnType<typeof classifyErrorSignature>; readonly field: string } => {
  const upstreamMessage = [error.message, error.detail ?? '']
    .filter((part) => typeof part === 'string' && part.length > 0)
    .join('\n')
  const condition = classifyErrorSignature({
    status: error.status,

    code:
      error.upstreamCode ??
      (error.apiCode === UPSTREAM_HTML_CODE ? UPSTREAM_HTML_CODE : undefined),
    message: upstreamMessage,
  })
  // 字段证据只认上游原文（我们自己那句文案里的词不算证据）
  return { condition, field: parseErrorField(upstreamMessage) }
}

const hasParamEvidence = (upstreamCode: string | undefined, field: string): boolean => {
  if (field.trim().length > 0) {
    return true
  }
  const code = upstreamCode?.trim().toLowerCase() ?? ''
  return PARAM_EVIDENCE_CODES.includes(code)
}

const pickTier = (
  error: ChatErrorContext & { readonly message: string },
  condition: ReturnType<typeof classifyErrorSignature>
): ChatErrorTier => {
  if (error.apiCode === 'connect_timeout') {
    return 'connectTimeout'
  }
  if (error.apiCode === 'first_token_timeout') {
    return 'firstTokenTimeout'
  }
  if (error.apiCode === 'idle_timeout') {
    return 'idleTimeout'
  }
  if (error.kind === 'idle') {
    return 'idleStalled'
  }
  if (error.apiCode === 'stream_empty' || condition === 'emptyStream') {
    return 'emptyStream'
  }
  if (error.apiCode === UPSTREAM_HTML_CODE || condition === 'upstreamReturnedHtml') {
    return 'upstreamReturnedHtml'
  }
  if (error.kind === 'interrupted') {
    return 'streamInterrupted'
  }
  if (error.kind === 'network' && typeof error.status !== 'number') {
    return 'networkUnreachable'
  }
  if (error.status === 401 || condition === 'unauthorized') {
    return 'unauthorized'
  }
  if (condition === 'insufficientBalance') {
    return 'insufficientBalance'
  }
  if (error.status === 429 || condition === 'rateLimited') {
    return 'rateLimited'
  }
  if (condition === 'serverBusy' || (error.status ?? 0) >= 500) {
    return 'serverBusy'
  }
  if (condition === 'contentFilter') {
    return 'contentFilter'
  }
  if (condition === 'modelInvalid') {
    return 'modelInvalid'
  }
  if (
    error.status === 413 ||
    condition === 'contextLimit' ||
    isContextLimitMessage(error.message)
  ) {
    return 'contextLimit'
  }

  if (
    condition === 'badRequest' ||
    condition === 'tooLarge' ||
    error.status === 400 ||
    error.status === 422
  ) {
    return 'badRequest'
  }
  if (condition === 'upstreamRejected') {
    return 'upstreamRejected'
  }

  if (
    typeof error.status === 'number' ||
    (error.upstreamCode?.trim() ?? '') !== '' ||
    hasUserReadableText(error.message)
  ) {
    return 'unclassified'
  }
  return 'unknown'
}

const LOCAL_BUSY_COPY: Record<string, { title: string; description: string }> = {
  // 引擎里确实还有一轮没释放（正常应当先被 chatScreenCore 的收尾守门挡下，这里是兜底）
  'chat-round-busy': {
    title: '上一条还在收尾',
    description: '刚才那条回答还没完全停下来，等它收尾完再发一次就好（你写的内容还在输入框里）。',
  },
  // CC-1：停止后引擎仍占用
  'chat-round-settling': {
    title: '上一条还在收尾',
    description: '刚才那条回答还没完全停下来，等它收尾完再发一次就好（你写的内容还在输入框里）。',
  },
}

export const humanizeChatError = (input: ChatErrorContext): ChatErrorText => {
  // 上游一个字都没给时按空串走：本函数的每个分支都要能空跑（宁可说「未知错误」也不许抛）
  const error: ChatErrorContext & { readonly message: string } = {
    ...input,
    message: input.message ?? '',
  }
  const local: { readonly title: string; readonly description: string } | undefined =
    LOCAL_BUSY_COPY[error.code]
  if (local !== undefined) {
    return {
      title: local.title,
      tier: 'unclassified',
      category: CATEGORY_OF_TIER.unclassified,
      description: local.description,
    }
  }
  const { condition, field } = contextOf(error)
  const tier = pickTier(error, condition)
  const described = describedOf(error, tier, field)
  return { title: TITLES[tier], tier, category: CATEGORY_OF_TIER[tier], ...described }
}

const describedOf = (
  error: ChatErrorContext & { readonly message: string },
  tier: ChatErrorTier,
  field: string
): Omit<ChatErrorText, 'title' | 'tier' | 'category'> => {
  const raw = error.detail || error.message
  const statusLine = typeof error.status === 'number' ? `HTTP ${error.status}` : ''
  const header = [statusLine, error.upstreamCode ? `code=${error.upstreamCode}` : ''].filter(Boolean).join(' · ')
  const upstreamOf = (): string | undefined =>
    [header, raw === statusLine ? '' : raw].filter(Boolean).join('\n') || undefined
  const diagnosticsOf = (): string => [
    `环节: ${error.kind ?? 'http'}`,
    `HTTP 状态: ${error.status ?? 'unknown'}`,
    `上游 code: ${error.upstreamCode ?? 'unknown'}`,
    raw,
  ].filter(Boolean).join('\n')

  if (error.upstreamCode === 'previous_response_not_found') {
    return { description: '无法续接上一轮回复。手动重试会重新发送完整上下文，可能产生新费用。', diagnostics: diagnosticsOf() }
  }
  if (error.upstreamCode === 'cas_miss') {
    return {
      description: '附件缓存已失效且未能恢复原件，请重新添加附件后再发送。',
      upstream: upstreamOf(),
      diagnostics: diagnosticsOf(),
    }
  }

  if (error.status === 404 && error.upstreamCode === 'model_not_found') {
    return {
      description: '当前模型已不可用，请选择其他模型后重试。',
      action: 'modelPicker',
      upstream: upstreamOf(),
      diagnostics: diagnosticsOf(),
    }
  }
  if (error.status === 502 && error.upstreamCode === 'upstream_error') {
    return { description: '模型服务暂时不可用，请稍后重试。', upstream: upstreamOf(), diagnostics: diagnosticsOf() }
  }

  switch (tier) {
    case 'connectTimeout':
    case 'firstTokenTimeout':
    case 'idleTimeout':
      return { description: '本轮请求超时，结果和费用尚未确认。再次生成可能产生新费用。' }
    case 'idleStalled':
      return { description: COPY.replyWaitingStalled, diagnostics: diagnosticsOf() }
    // 断流 / 断网：诊断照给（这两档最需要反馈证据），正文仍然只有一句话
    case 'streamInterrupted':
      return { description: COPY.replyStreamInterrupted, diagnostics: diagnosticsOf() }
    case 'networkUnreachable':
      return { description: COPY.replyNetworkUnreachable, diagnostics: diagnosticsOf() }
    case 'emptyStream':
      return { description: COPY.replyEmptyStream }
    // 返回网页：最可能是地址填错 → 直接指到「模型来源」
    case 'upstreamReturnedHtml':
      return {
        description: COPY.upstreamReturnedHtml,
        action: 'models',
        upstream: upstreamOf(),
        diagnostics: diagnosticsOf(),
      }
    // 401 / Key 失效：换 Key + 查看额度 + 折叠区 + 诊断（换 Key 在「模型来源」）
    case 'unauthorized':
      return {
        description: COPY.apiKeyRejected,
        action: 'models',
        quotaAction: true,
        upstream: upstreamOf(),
        diagnostics: diagnosticsOf(),
      }
    // 额度不足：唯一出路是充值 / 兑换卡密
    case 'insufficientBalance':
      return { description: COPY.replyInsufficientBalance, action: 'wallet' }
    // 限流：等一会儿就好，不给出口也不给诊断
    case 'rateLimited':
      return { description: COPY.replyRateLimited }
    case 'serverBusy':
      return { description: COPY.replyServerBusy }
    // 内容拦截：原因（若有）进折叠区，正文不抄上游措辞
    case 'contentFilter':
      return {
        description: COPY.replyContentFiltered,
        upstream: upstreamOf(),
        diagnostics: diagnosticsOf(),
      }
    // 模型不可用：换模型 → 「模型来源」
    case 'modelInvalid':
      return {
        description: COPY.replyModelInvalid,
        action: 'models',
        upstream: upstreamOf(),
        diagnostics: diagnosticsOf(),
      }
    case 'contextLimit':
      return { description: COPY.replyContextLimit }
    // 上游拒答内容：**一定不给**「去设置」（这是内容问题，不是配置问题）
    case 'upstreamRefusal':
      return { description: COPY.replyUpstreamRefusal, diagnostics: diagnosticsOf() }

    case 'badRequest': {
      const canOpenModels = hasParamEvidence(error.upstreamCode, field)
      return {
        description: field !== '' ? COPY.replyParamInvalid : COPY.replyBadRequest,
        ...(canOpenModels ? { action: 'models' as const } : {}),
        upstream: upstreamOf(),
        diagnostics: diagnosticsOf(),
      }
    }
    // 其余被上游拒绝的 4xx：不猜原因，原因进折叠区
    case 'upstreamRejected':
      return {
        description: COPY.replyUpstreamRejected,
        upstream: upstreamOf(),
        diagnostics: diagnosticsOf(),
      }
    // 未识别但自证：只有一句话 + 折叠区
    case 'unclassified': {
      const retryable = typeof error.status !== 'number' || isRetryableStatus(error.status)
      return {
        description: retryable ? COPY.replyUnclassifiedRetryable : COPY.replyUnclassifiedFatal,
        upstream: upstreamOf(),
        diagnostics: diagnosticsOf(),
      }
    }
    // 真未知（表最后一行）：没有状态码、没有上游 code、也没有可读原文
    case 'unknown':
    default:
      return { description: COPY.replyUnknownError }
  }
}
