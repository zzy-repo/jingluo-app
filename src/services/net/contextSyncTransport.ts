/**
 * V1 热态增量同步（Delta Sync）的传输层：把「应用 prepare → 发送 → 观测响应头 → 409 静默重发」
 * 收在这一个文件里，`web.ts` 的 `send()` 只做一行接线。
 *
 * 为什么放在网络层而不是 api/client.ts：Web 与移动端共用同一个 `createWebNetworkPort`，
 * 409 回退这种「用户无感」的逻辑只写一份，两端天然一致；client.ts 只负责把调用选项透传下来。
 *
 * 三条纪律：
 * 1. **不适用就原样走旧路径**：条件不全满足（没选项 / 非官方网关 / 非 POST / 路径不是对话接口 /
 *    请求体不是 JSON 对象）时，本模块不改请求头、不改请求体、不读响应——一个字节都不碰。
 * 2. **409 只重发一次**：网关热态失效回 `409 context_resync_required`，这里清游标后用完整请求体
 *    重发 1 次；重发后再 409 就把错误抛给上层，绝不循环。
 * 3. **日志不带对话正文**：只记模式、原因、节省字节数、是否重发与请求 id。
 *
 * tracker 的任何异常都不许影响请求：prepare 抛错按「不参与」处理，请求照旧发出。
 */
// 相对路径而非裸包名：这条依赖在 web.ts → client.ts 的必经链上，不少单测不装 workspace 解析钩子，
// 裸包名会让它们在 import 阶段就 ERR_MODULE_NOT_FOUND；契约文件零依赖，相对引用没有副作用。
import { CONTEXT_RESYNC_REQUIRED_TYPE } from '../../../packages/contracts/src/contextSync.js'
import type {
  ContextSyncPrepared,
  ContextSyncPrepareInput,
  ContextSyncProtocol,
  ContextSyncRef,
} from '../../../packages/core/src/contextSync/index.js'
import type { CallGuard, RawResponse } from './call.js'
import { logGatewayDiagnostic } from './gatewayRequest.js'
import { BODY_PREVIEW_LIMIT, NetworkError } from './port.js'
import type { NetworkCallOptions, NetworkRequest } from './port.js'

/** 一次底层发送的结果（`web.ts` 的 `send` 的返回形状，外加本次请求的 id 供日志对账） */
export type SentOnce = {
  readonly guard: CallGuard
  readonly raw: RawResponse
  readonly requestId: string
  readonly clientRequestId?: string
  readonly serverRequestId?: string
}

export type SendOnce = (request: NetworkRequest, callOptions?: NetworkCallOptions) => Promise<SentOnce>

const CHAT_SUFFIX = '/chat/completions'
const MESSAGES_SUFFIX = '/messages'

/** 命中条件的判定结果：`null` = 不适用 */
type SyncPlan = {
  readonly ref: ContextSyncRef
  readonly input: ContextSyncPrepareInput
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

/** URL → 协议与端点键；路径后缀不是对话接口（含 `/messages/count_tokens`）返回 null */
const classifyEndpoint = (
  url: string
): { readonly protocol: ContextSyncProtocol; readonly endpointKey: string } | null => {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return null
  }
  const path = parsed.pathname.replace(/\/+$/, '')
  const protocol: ContextSyncProtocol | null = path.endsWith(CHAT_SUFFIX)
    ? 'chat'
    : path.endsWith(MESSAGES_SUFFIX)
      ? 'messages'
      : null
  return protocol === null ? null : { protocol, endpointKey: `${parsed.origin}${path}` }
}

const planContextSync = (
  request: NetworkRequest,
  callOptions: NetworkCallOptions | undefined
): SyncPlan | null => {
  const option = callOptions?.contextSync
  if (option === undefined || option.eligible !== true) {
    return null
  }
  if (request.method !== 'POST' || typeof request.body !== 'string') {
    return null
  }
  const endpoint = classifyEndpoint(request.url)
  if (endpoint === null) {
    return null
  }
  let payload: unknown
  try {
    payload = JSON.parse(request.body)
  } catch {
    return null
  }
  if (!isPlainObject(payload)) {
    return null
  }
  const ref: ContextSyncRef = { scopeId: option.scopeId, sessionId: option.sessionId }
  return {
    ref,
    input: {
      ...ref,
      endpointKey: endpoint.endpointKey,
      protocol: endpoint.protocol,
      byok: false,
      payload,
    },
  }
}

/** 追加同步头：先剔掉同名旧头（大小写不敏感），避免同一个头出现两种写法 */
const withSyncHeaders = (
  headers: Record<string, string> | undefined,
  extra: Readonly<Record<string, string>>
): Record<string, string> => {
  const drop = new Set(Object.keys(extra).map((key) => key.toLowerCase()))
  const merged: Record<string, string> = {}
  for (const [key, value] of Object.entries(headers ?? {})) {
    if (!drop.has(key.toLowerCase())) {
      merged[key] = value
    }
  }
  return { ...merged, ...extra }
}

/** 响应头记录（键已小写）→ tracker 要的 `get` 形状 */
const headerReader = (headers: Record<string, string>) => ({
  get: (name: string): string | null => headers[name.toLowerCase()] ?? null,
})

/** 读 409 的小 JSON 正文（上限 BODY_PREVIEW_LIMIT，读完即取消），随后撤守卫 */
const readSmallBody = async (sent: SentOnce): Promise<string> => {
  const source = sent.raw.body
  if (source === null) {
    sent.guard.release()
    return ''
  }
  const reader = source.getReader()
  const parts: Uint8Array[] = []
  let total = 0
  try {
    while (total < BODY_PREVIEW_LIMIT) {
      const { done, value } = await reader.read()
      if (done) {
        break
      }
      parts.push(value)
      total += value.length
    }
  } catch {
    // 预览读不到不影响主流程：按「不是 resync 类型」处理
  }
  await reader.cancel().catch(() => undefined)
  sent.guard.release()
  const bytes = new Uint8Array(total)
  let at = 0
  for (const part of parts) {
    bytes.set(part, at)
    at += part.length
  }
  return new TextDecoder().decode(bytes.subarray(0, BODY_PREVIEW_LIMIT))
}

/** 409 正文里是不是 `{ error: { type: 'context_resync_required' } }` */
const isResyncRequired = (bodyText: string): boolean => {
  try {
    const parsed: unknown = JSON.parse(bodyText)
    if (!isPlainObject(parsed)) {
      return false
    }
    const error = parsed.error
    return isPlainObject(error) && error.type === CONTEXT_RESYNC_REQUIRED_TYPE
  } catch {
    return false
  }
}

/** 与 `settleStream` 抛出的 http-status 同形：409 的正文已被本模块读走，只能照样自己构造 */
const httpStatusFrom = (sent: SentOnce, bodyText: string): NetworkError =>
  new NetworkError('http-status', `HTTP ${sent.raw.status}`, {
    status: sent.raw.status,
    headers: sent.raw.headers,
    bodyText,
  })

const logSync = (
  prepared: ContextSyncPrepared,
  requestId: string,
  resynced: boolean,
  message: string
): void => {
  logGatewayDiagnostic('net_request', 'info', message, {
    'context.sync.mode': prepared.mode,
    'context.sync.reason': prepared.reason,
    'context.sync.savedBytes': prepared.savedBytes,
    'context.sync.resynced': resynced,
    'request.id': requestId,
  })
}

/**
 * 带热态同步的一次发送。不适用时**直接**交给 `sendOnce`，与改动前完全一致。
 * 返回值与 `sendOnce` 同形：409 重发成功时调用方拿到的就是重发那次的响应，全程无感。
 */
export const sendWithContextSync = async (
  sendOnce: SendOnce,
  request: NetworkRequest,
  callOptions: NetworkCallOptions | undefined
): Promise<SentOnce> => {
  const plan = planContextSync(request, callOptions)
  const tracker = callOptions?.contextSync?.tracker
  if (plan === null || tracker === undefined) {
    return sendOnce(request, callOptions)
  }
  let prepared: ContextSyncPrepared
  try {
    prepared = tracker.prepare(plan.input)
  } catch {
    // tracker 出任何问题都按「不参与」处理：请求照旧发出
    return sendOnce(request, callOptions)
  }
  if (prepared.mode === 'off') {
    logSync(prepared, '', false, 'context sync skipped')
    return sendOnce(request, callOptions)
  }

  const first = await sendOnce(
    {
      ...request,
      headers: withSyncHeaders(request.headers, prepared.headers),
      body: JSON.stringify(prepared.body),
    },
    callOptions
  )
  logSync(prepared, first.requestId, false, 'context sync request')
  if (first.raw.status === 200) {
    tracker.observeResponse(plan.ref, headerReader(first.raw.headers))
    return first
  }
  if (first.raw.status !== 409) {
    return first
  }

  // ── 409：先看是不是「热态失效」，不是就原样当 http-status 抛 ──
  const firstBody = await readSmallBody(first)
  if (!isResyncRequired(firstBody)) {
    throw httpStatusFrom(first, firstBody)
  }
  // 用户已取消：不重发，按取消处理（上层把 aborted 还原成调用方自己的取消原因，不会变成 502 弹窗）
  if (callOptions?.signal?.aborted === true) {
    throw new NetworkError('aborted', 'request aborted', { original: callOptions.signal.reason })
  }
  tracker.resync(plan.ref)

  // 重新 prepare：游标已清，必走 full。万一 tracker 仍给出 delta / off，
  // 兜底用完整请求体且不带任何同步头——重发这一次绝不可能再是 delta。
  let retry: ContextSyncPrepared | null = null
  try {
    retry = tracker.prepare(plan.input)
  } catch {
    retry = null
  }
  const asFull = retry !== null && retry.mode === 'full'
  const retryHeaders = asFull && retry !== null ? retry.headers : {}
  const retryBody = asFull && retry !== null ? retry.body : prepared.fullBody
  const second = await sendOnce(
    {
      ...request,
      clientRequestId: undefined,
      headers: withSyncHeaders(request.headers, retryHeaders),
      body: JSON.stringify(retryBody),
    },
    callOptions
  )
  if (retry !== null) {
    logSync(retry, second.requestId, true, 'context sync resent as full')
  }
  if (second.raw.status === 200) {
    tracker.observeResponse(plan.ref, headerReader(second.raw.headers))
    return second
  }
  if (second.raw.status === 409) {
    // 重发后仍 409：不再重发。正文带着 context_resync_required，错误映射层按「上游不可用、可重试」处理
    throw httpStatusFrom(second, await readSmallBody(second))
  }
  return second
}
