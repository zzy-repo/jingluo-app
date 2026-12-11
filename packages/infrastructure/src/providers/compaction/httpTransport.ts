/**
 * 请求装配与实际发送（C3）：把一次压缩请求从「输入」变成「结果或一次分档失败」。
 *
 * 职责与边界：
 *   · 这里是**唯一**摸网络的地方（`fetchJson`）；重试、退避、熔断、二分全部由 `resilience.ts` /
 *     `backendAdapter.ts` 决定「发几次」，本文件只管「怎么把这一枪发好」；
 *   · 只依赖注入的窄接口 `CompactionJsonTransport`，不 import 根 `src/`（包边界门禁 `MONO-CROSS-PKG-REL`
 *     禁止跨包相对路径，而根 `src/` 没有可寻址的包名），也不碰 `window` / `document`；
 *   · 请求体里**必须带 `algorithmVersion`**（方案 §5.1）：服务端靠它选提示词模板。原来这里漏了它 ——
 *     变量算了不读被 TS6133 抓到，根因就在这一行没进 body；
 *   · 响应只认 `parseCompactedResult`（`summaryCodec.ts`）：`renderedBlock` 逐字节透传，一个字符都不改。
 */
import {
  COMPACTION_SCHEMA_VERSION,
  PRIOR_CONTEXT_HINT_MAX_CHARS,
  type CompactionCompactedResult,
  type CompactionExecuteInput,
  type CompactionSourceTurn,
} from '@jingluo/contracts/context'

import type { AdapterCancellation } from './cancellation.js'
import { classifyFailure, classifyStatus, type ClassifiedFailure, type CompactionLog } from './resilience.js'
import { parseCompactedResult } from './summaryCodec.js'

/**
 * 网络窄接口：只要「发一次 JSON 请求」。
 *
 * 结构上与根 `src/services/net/port.ts` 的 `NetworkPort` 兼容（装配层直接把 `NetworkPort` 传进来即可：
 * 方法参数的 bivariance 让更宽的 `NetworkRequest` 接受本类型）。错误口径沿用端口契约：
 * 非 2xx 抛带 `kind: 'http-status'` + `status` 的错误，超时 `kind: 'timeout'`，
 * 调用方取消 `kind: 'aborted'`（见 `resilience.ts` 的 `classifyFailure`）。
 */
export interface CompactionJsonTransport {
  fetchJson<T = unknown>(
    request: {
      readonly url: string
      readonly method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
      readonly headers?: Record<string, string>
      readonly body?: string
      readonly timeoutMs?: number
    },
    options?: { readonly signal?: AbortSignal }
  ): Promise<{
    readonly status: number
    readonly headers: Record<string, string>
    readonly data: T | null
  }>
}

/** 单发一枪的结果：成功给摘要，失败给**已分档**的原因（调用方据此决定重试 / 二分 / 降级） */
export type CompactAttempt =
  | { readonly ok: true; readonly value: CompactionCompactedResult }
  | {
      readonly ok: false
      readonly failure: ClassifiedFailure
      readonly message: string
      readonly retryAfterMs?: number
    }

/**
 * 单条 turn 的线上形状（后端与 BYOK 共用一份）。
 *
 * 附件只带引用与摘录，正文归内容寻址原件仓（CAS）：压缩请求是零留存的，把原文件塞进请求体
 * 既撑爆 413 的边界，又把「原文主权在客户端」这条不变量让渡出去。
 */
export const serializeTurn = (turn: CompactionSourceTurn): Record<string, unknown> => ({
  turnId: turn.turnId,
  role: turn.role,
  content: turn.content,
  ...(turn.attachments === undefined || turn.attachments.length === 0
    ? {}
    : {
        attachments: turn.attachments.map((attachment) => ({
          id: attachment.id,
          name: attachment.name,
          ...(attachment.excerpt === undefined ? {} : { excerpt: attachment.excerpt }),
        })),
      }),
})

/**
 * 请求体（方案 §5.2）。`algorithmVersion` 与 `schemaVersion` 都是**协议字节**的一部分：
 * 前者让服务端选提示词模板、后者让它按同一结构校验；两者都不能由调用方临时改写。
 * `priorContextHint` 按契约上限硬截断（后端按同一上限校验，超限就是 413/400）。
 */
export const buildCompactBody = (
  input: CompactionExecuteInput,
  turns: readonly CompactionSourceTurn[],
  algorithmVersion: string
): string => {
  const hint =
    input.priorContextHint === undefined ? undefined : input.priorContextHint.slice(0, PRIOR_CONTEXT_HINT_MAX_CHARS)
  return JSON.stringify({
    schemaVersion: COMPACTION_SCHEMA_VERSION,
    algorithmVersion,
    mode: input.mode,
    locale: input.locale,
    targetMaxTokens: input.targetMaxTokens,
    ...(input.level === 2 ? { level: 2 } : {}),
    ...(hint === undefined || hint === '' ? {} : { priorContextHint: hint }),
    turns: turns.map(serializeTurn),
  })
}

const buildHeaders = (args: {
  readonly token: string
  readonly idempotencyKey: string
  readonly clientVersion: string
}): Record<string, string> => ({
  'Content-Type': 'application/json',
  Accept: 'application/json',
  Authorization: `Bearer ${args.token}`,
  'Idempotency-Key': args.idempotencyKey,
  ...(args.clientVersion === '' ? {} : { 'X-Client-Version': args.clientVersion }),
})

/** 取消的降级文案：把「谁撤的」写进去（`cancel('account-switch')` → 「取消：未发请求（account-switch）」） */
export const describeCancellation = (cancel: AdapterCancellation, detail: string): string =>
  cancel.reason === undefined ? detail : `${detail}（${cancel.reason}）`

/**
 * 发一枪。所有「算不算失败」的判定都在这里归一成 `ClassifiedFailure`：
 * 没有令牌（不发注定 401 的请求）/ 抛错（网络、超时、abort）/ 非 2xx（再兜一层替身把 4xx 当成功交上来）
 * / 结构不符（`protocol`）。
 */
export const sendCompactRequest = async (args: {
  readonly transport: CompactionJsonTransport
  readonly url: string
  readonly readAccessToken: () => string | null
  readonly clientVersion: string
  readonly algorithmVersion: string
  readonly input: CompactionExecuteInput
  readonly turns: readonly CompactionSourceTurn[]
  readonly timeoutMs: number
  readonly idempotencyKey: string
  readonly cancel: AdapterCancellation
  readonly log: CompactionLog
}): Promise<CompactAttempt> => {
  const token = args.readAccessToken()
  const trimmedToken = typeof token === 'string' ? token.trim() : ''
  if (trimmedToken === '') {
    return {
      ok: false,
      failure: { reason: 'not-configured', retryable: false },
      message: '没有账户令牌（或未配置压缩端点），本轮直接降级',
    }
  }

  const headers = buildHeaders({
    token: trimmedToken,
    idempotencyKey: args.idempotencyKey,
    clientVersion: args.clientVersion,
  })

  let response: { readonly status: number; readonly data: unknown }
  try {
    response = await args.transport.fetchJson<unknown>(
      {
        url: args.url,
        method: 'POST',
        headers,
        body: buildCompactBody(args.input, args.turns, args.algorithmVersion),
        timeoutMs: args.timeoutMs,
      },
      { signal: args.cancel.signal }
    )
  } catch (error) {
    const classified = classifyFailure(error, args.cancel)
    args.log('compaction.request.failed', {
      reason: classified.reason,
      status: classified.status ?? null,
      retryable: classified.retryable,
      ...(args.cancel.reason === undefined ? {} : { cancelReason: args.cancel.reason }),
    })
    const detail = error instanceof Error ? error.message : String(error)
    return {
      ok: false,
      failure: classified,
      // 取消要给得出「谁撤的」：在途 abort 时 error.message 只有 "aborted"，不带原因就分不清
      // 是账号切换、删会话还是退到后台 —— 那个死变量 `reason` 的用处正在这里。
      message: classified.reason === 'cancelled' ? describeCancellation(args.cancel, detail) : detail,
    }
  }

  // 端口契约只在 2xx 返回；这里再兜一层，免得替身 / 未来适配器把 4xx 当成功交上来
  if (response.status >= 400) {
    const classified = classifyStatus(response.status)
    args.log('compaction.request.failed', {
      reason: classified.reason,
      status: response.status,
      retryable: classified.retryable,
    })
    return { ok: false, failure: classified, message: `HTTP ${response.status}` }
  }

  const parsed = parseCompactedResult(response.data)
  if (parsed === null) {
    args.log('compaction.response.invalid', { status: response.status })
    return { ok: false, failure: { reason: 'protocol', retryable: false }, message: '响应不是约定的摘要结构' }
  }

  return { ok: true, value: parsed }
}
