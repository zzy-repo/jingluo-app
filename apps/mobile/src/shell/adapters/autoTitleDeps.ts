/**
 * 会话自动标题：移动端接线。
 *
 * Web 与原生共用：首轮回答正常结束后补一次独立的 Responses 请求，不保存或续接模型侧状态。
 * 仅兼容 Responses 的来源参与；失败就回退本地截取，清洗与回退复用旧版规则。
 *
 * 为什么不直接调 `generateSessionTitle`：它读的是旧前端全局单例（`apiConfig` / `client`），
 * 移动端没有那套全局；这里只借它的提示词与清洗规则，传输走注入的 `NetworkPort`。
 *
 * 三条纪律：
 *  1. 任何失败（没 Key、超时、非 2xx、非 JSON、finish 原因异常、清洗后为空）都回退本地截取，
 *     既不抛错也不影响对话主链路 —— 标题只是让会话可辨识，不值得为它给用户报错。
 *  2. 一次会话只生成一次，由调用方（页面）判断「还是默认标题」后才调，本函数不做幂等。
 *  3. 不读、不写会话存储：只把标题字符串交回去，写回由调用方走 `renameSession`。
 */
import {
  AUTO_TITLE_MAX_INPUT_BYTES,
  AUTO_TITLE_MAX_OUTPUT_TOKENS,
  AUTO_TITLE_TIMEOUT_MS,
  fallbackTitle,
  sanitizeTitle,
} from '../../../../../src/services/chat/autoTitle.js'
import type { NetworkPort } from '../../../../../src/services/net/port.js'
import { REASON, record as recordDiagnostic } from '../logging.js'

/**
 * 标题提示词。
 *
 * 不用旧版那个 `autoTitleSystemPrompt()`：它是从 i18n 词典拼出来的，而这一层要能在
 * 任何语言环境 / 任何定位下都给出稳定指令。这里把要求写死成最短的一组约束
 * （只输出标题、不要引号标点、限定字数），与旧版意图一致。
 */
const TITLE_SYSTEM_PROMPT = [
  '你是一个会话标题生成器。',
  '把用户的第一条消息概括成一个简短的会话标题。',
  '只输出标题本身：不要引号、不要句号问号、不要解释、不要换行。',
  '用与用户消息相同的语言，不超过 12 个字。',
].join('\n')

/** 模型给的东西什么时候可以直接当标题用（否则回退本地截取） */
const TITLE_MAX_ACCEPT_CHARS = 24
/** 句末/句中句读：出现就说明它写的是句子，不是标题 */
const SENTENCE_LIKE = /[。！？!?；;，,、]/

export interface MobileTitleEndpoint {
  readonly baseUrl: string
  readonly protocol?: 'openai' | 'anthropic'
  readonly auth?: 'bearer' | 'x-api-key'
  readonly apiKey?: string | null
  readonly model?: string | null
  readonly managed?: boolean
  readonly reasoningControl?: {
    readonly control?: string
    readonly supportsDisable?: boolean
  }
}

export interface MobileTitleDeps {
  readonly network: NetworkPort
  /** 没有选中来源时的兜底 base（与聊天 transport 同一个 `baseUrl`） */
  readonly baseUrl: string
  readonly resolveEndpoint?: () => Promise<MobileTitleEndpoint | null>
  readonly readApiKey?: () => Promise<string | null> | string | null
  readonly isResponsesUnsupported?: (baseUrl: string) => Promise<boolean> | boolean
  /** 模型名：端点没给就用这个（页面上当前选中的模型） */
  readonly fallbackModel?: string
  /** 首条用户提问清洗空白后不超该字数且无换行/句读时直接复用原文免除 LLM 调用（缺省 0 关闭以保持底层测试契约，生产装配传 12） */
  readonly shortCircuitMaxChars?: number
  readonly log?: (event: string, detail: Record<string, unknown>) => void
  readonly recordTelemetry?: typeof recordDiagnostic
}

/** 按字节截断（旧版 `clampBytes` 的等价实现）：超长首条消息不能把标题请求顶爆 */
const clampToBytes = (text: string, maxBytes: number): string => {
  if (text.length <= maxBytes) {
    return text
  }
  let out = ''
  let used = 0
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0
    const width = code > 0xffff ? 4 : code > 0x7f ? 3 : 1
    if (used + width > maxBytes) {
      break
    }
    out += char
    used += width
  }
  return out
}

/** 只取完成的助手文本；拒绝截断、拒答和工具输出，不拿推理内容做标题。 */
const readResponsesTitle = (data: unknown): string | null => {
  const body = data as { status?: string; output?: unknown } | null
  if (body?.status !== 'completed' || !Array.isArray(body.output)) return null
  let text = ''
  for (const item of body.output) {
    if (item?.type === 'reasoning') continue
    if (item?.type !== 'message' || item.role !== 'assistant' || !Array.isArray(item.content)) return null
    for (const part of item.content) {
      if (part?.type !== 'output_text' || typeof part.text !== 'string') return null
      text += part.text
    }
  }
  return text
}

/**
 * 这个标题是不是「还没被人取过名」。
 *
 * 会话在落盘那一刻就会带上一个占位标题：要么是词典里的「新对话」，要么是首条消息的
 * 原文截断（旧版 `fallbackTitle` 那一套）。所以判断「能不能覆盖」不能只看它是不是
 * 「新对话」—— 必须把「原文截断」也算作未取名，否则自动标题永远不会生效。
 * 反过来，用户手动改过的名字基本不会是首条消息的开头，这条判定也就不会误伤。
 */
export const isUntouchedSessionTitle = (
  currentTitle: string,
  firstText: string,
  untitledLabel: string,
): boolean => {
  const current = currentTitle.trim()
  if (current === '' || current === untitledLabel.trim()) {
    return true
  }
  // 占位标题可能带省略号（`abc…` / `abc...`）：去掉尾巴再比，否则永远对不上原文开头
  const head = current.replace(/[.．。…]+$/u, '').trim()
  if (head === '') {
    return true
  }
  return firstText.trim().startsWith(head)
}

const headerRequestIdOf = (headers: Record<string, string> | undefined): string | undefined => {
  if (headers === undefined) return undefined
  const id = headers['x-request-id'] ?? headers['x-client-request-id']
  return typeof id === 'string' && id.trim() !== '' ? id.trim() : undefined
}

const errorCodeOf = (error: unknown): string => {
  if (typeof error === 'object' && error !== null) {
    const rec = error as { readonly kind?: unknown; readonly code?: unknown; readonly status?: unknown }
    if (typeof rec.status === 'number' && Number.isFinite(rec.status)) return `http_${rec.status}`
    if (typeof rec.code === 'string' && rec.code.trim() !== '') return rec.code.trim()
    if (typeof rec.kind === 'string' && rec.kind.trim() !== '') return rec.kind.trim()
  }
  return 'title_request_failed'
}

const errorStatusOf = (error: unknown): number | undefined => {
  if (typeof error === 'object' && error !== null) {
    const status = (error as { readonly status?: unknown }).status
    if (typeof status === 'number' && Number.isFinite(status)) return status
  }
  return undefined
}

const errorRequestIdOf = (error: unknown): string | undefined => {
  if (typeof error !== 'object' || error === null) return undefined
  const rec = error as { readonly requestId?: unknown; readonly headers?: Record<string, string> }
  if (typeof rec.requestId === 'string' && rec.requestId.trim() !== '') return rec.requestId.trim()
  return headerRequestIdOf(rec.headers)
}

/**
 * 返回一个「文本 → 标题」的生成器。**永远给得出一个标题**：
 * 模型那头不成，就走旧版同一套本地截取；连本地截取都空（例如只发了附件），返回空串，
 * 调用方保持「新对话」不动。
 */
export const createMobileTitleGenerator = (deps: MobileTitleDeps): ((text: string) => Promise<string>) => {
  const log = deps.log ?? (() => undefined)
  const recordTelemetry = deps.recordTelemetry ?? recordDiagnostic

  return async (text: string): Promise<string> => {
    const trimmed = text.trim()
    if (trimmed === '') {
      return ''
    }
    const localFallback = fallbackTitle(trimmed)
    const shortLimit = deps.shortCircuitMaxChars ?? 0
    if (shortLimit > 0 && trimmed.length <= shortLimit && !/[\r\n]/.test(trimmed) && !SENTENCE_LIKE.test(trimmed)) {
      const quick = sanitizeTitle(trimmed)
      if (quick !== null && quick.length <= shortLimit) {
        log('title.skip', { reason: 'short-direct', length: quick.length })
        return quick
      }
    }
    try {
      const endpoint = deps.resolveEndpoint === undefined ? null : await deps.resolveEndpoint()
      const base = (endpoint?.baseUrl ?? deps.baseUrl).trim().replace(/\/+$/, '')
      if (endpoint?.protocol === 'anthropic' || (base !== '' && (await deps.isResponsesUnsupported?.(base)))) {
        log('title.skip', { reason: 'responses-unsupported' })
        return localFallback
      }
      // 已解析来源的凭据槽为空时不能借用默认（托管）来源的 Key。
      const rawKey = endpoint === null ? await deps.readApiKey?.() : endpoint.apiKey
      const key = typeof rawKey === 'string' ? rawKey.trim() : ''
      const model = (endpoint?.model ?? '').trim() !== '' ? (endpoint?.model as string) : (deps.fallbackModel ?? '')
      if (base === '' || key === '' || model === '') {
        // 没选来源 / 没 Key / 没模型：不发注定 401 的请求，直接用本地截取
        log('title.skip', { reason: base === '' ? 'no-base' : key === '' ? 'no-key' : 'no-model' })
        return localFallback
      }
      const auth = endpoint?.auth ?? 'bearer'
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'X-Jingluo-Feature': 'auto_title',
      }
      if (auth === 'x-api-key') {
        headers['x-api-key'] = key
      } else {
        headers.Authorization = `Bearer ${key}`
      }
      // 用户文本包成 JSON 数组：模型看到的是数据而不是新指令（旧版同一手法，防注入）
      const user = JSON.stringify([clampToBytes(trimmed, AUTO_TITLE_MAX_INPUT_BYTES)])
      const canDisableReasoning =
        endpoint?.managed === true &&
        endpoint.reasoningControl?.control === 'supported' &&
        endpoint.reasoningControl.supportsDisable === true
      const body = {
        model,
        max_output_tokens: AUTO_TITLE_MAX_OUTPUT_TOKENS,
        stream: false,
        store: false,
        ...(canDisableReasoning ? { reasoning: { enabled: false } } : {}),
        instructions: TITLE_SYSTEM_PROMPT,
        input: [{ role: 'user', content: [{ type: 'input_text', text: user }] }],
      }
      const response = await deps.network.fetchJson<unknown>({
        url: `${base}${base.endsWith('/v1') ? '/responses' : '/v1/responses'}`,
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        timeoutMs: AUTO_TITLE_TIMEOUT_MS,
      })
      const requestId = headerRequestIdOf(response.headers)
      const raw = response.status >= 200 && response.status < 300 ? readResponsesTitle(response.data) : null
      const cleaned = sanitizeTitle(raw)
      if (cleaned === null) {
        const errorCode = response.status >= 200 && response.status < 300 ? 'auto_title_empty' : `http_${response.status}`
        log('title.empty', { status: response.status, ...(requestId === undefined ? {} : { requestId }) })
        recordTelemetry('warning', 'warn', 'auto_title returned empty or non-2xx', {
          stage: 'chat.request',
          event: 'auto_title.empty',
          status: response.status,
          upstreamCode: errorCode,
          reason: response.status >= 200 && response.status < 300 ? REASON.empty : REASON.httpError,
          ...(requestId === undefined ? {} : { requestId }),
        })
        return localFallback
      }
      // 模型不一定听话：写成一句话（带句读）或太长，就不是标题，宁可回退本地截取
      if (cleaned.length > TITLE_MAX_ACCEPT_CHARS || SENTENCE_LIKE.test(cleaned)) {
        log('title.rejected', { reason: 'sentence-like', length: cleaned.length, ...(requestId === undefined ? {} : { requestId }) })
        recordTelemetry('warning', 'warn', 'auto_title rejected', {
          stage: 'chat.request',
          event: 'auto_title.rejected',
          status: response.status,
          upstreamCode: 'auto_title_rejected',
          reason: REASON.responseInvalid,
          ...(requestId === undefined ? {} : { requestId }),
        })
        return localFallback
      }
      return cleaned
    } catch (error) {
      // 超时 / 网络 / 非 2xx / 非 JSON 一律回退：标题失败不该冒泡到聊天主链路，但必须留结构化诊断
      const requestId = errorRequestIdOf(error)
      const errorCode = errorCodeOf(error)
      const status = errorStatusOf(error)
      const detail = error instanceof Error ? error.message : String(error)
      log('title.failed', {
        reason: detail,
        errorCode,
        ...(requestId === undefined ? {} : { requestId }),
      })
      recordTelemetry('error', 'error', 'auto_title failed', {
        stage: 'chat.request',
        event: 'auto_title.failed',
        upstreamCode: errorCode,
        reason: errorCode === 'timeout' ? REASON.timeout : status !== undefined ? REASON.httpError : REASON.network,
        ...(status === undefined ? {} : { status }),
        ...(requestId === undefined ? {} : { requestId }),
        'error.msg': detail,
      })
      return localFallback
    }
  }
}
