/**
 * 「我的邀请」端口的**生产实现**（`GET /api/v1/user/aff`，JWT，用户维度）。
 *
 * 契约真源：只读基准 `wt-rel@92b87a2` 的 `src/services/consume/aff.ts` 里的 `getAffiliate()`
 * （`GET /api/v1/user/aff`，`timeout: 'read'`，JWT 只进 header）。本文件只做四件事：
 *   1. 拼地址（主机来自注入的 `baseUrl`，本层不写死域名 —— `check:endpoints` 会拦）；
 *   2. 走注入的 `NetworkPort.fetchJson`（真机/Web 的实现就是 `fetch` 包装；CI 走脚本回放）——
 *      不自己 `fetch` 一次，那等于开第二个网络栈；
 *   3. 把响应体归一成 `InviteAffDetail`（`aff_code` / `aff_count` / `aff_quota` / …，照抄 `toAffiliate`）；
 *   4. 把失败**如实**归成 `degraded` / `blocked` 五档，**不猜**「有邀请码」也不猜「没有」。
 *
 * 没做的（诚实登记，不是忘）：
 *   · **不走** `createConsumeTransport` 的 401 单飞刷新 —— 那条链路要 `refreshOnce` / `onSessionLost`
 *     两个回调，本端口只拿到窄口 `readAccessToken`。401 因此如实回 `unauthorized`，界面显示
 *     「登录已过期」并**不给重试**。
 *   · **不做** `POST /api/v1/user/aff/transfer`（划转返利，#860 只有 mock 契约、无任何真实响应样本），
 *     所以 `InvitePanel` 的 `transfer` 区块本轮不传。
 */
import { CONSUME_PATHS } from '@jingluo/contracts/consumeEndpoints'
import { isNetworkError, type NetworkPort } from '../../../../../src/services/net/port.js'

import type { InviteAffDetail, InviteAffPort, InviteAffResult } from '../../presentation/wallet/InviteAffPort.js'
import { classifyBindFailure } from '../../presentation/wallet/inviteBindModel.js'
import type { InviteBindResult, InviteTransferResult } from '../../presentation/wallet/inviteBindTypes.js'

/** 唯一地址片段（主机由 `baseUrl` 给）。与基准 `aff.ts` 的 `path` 逐字一致。 */
export const INVITE_AFF_PATH = CONSUME_PATHS.userAff

/** 绑定邀请人的地址（基准 `aff.ts` `bindInviter`：`POST /api/v1/user/aff/bind`，body `{aff_code}`） */
export const INVITE_AFF_BIND_PATH = CONSUME_PATHS.userAffBind

/** 划转返利到余额（基准 `aff.ts:114 transferAffiliate`：POST，无请求体） */
export const INVITE_AFF_TRANSFER_PATH = CONSUME_PATHS.userAffTransfer

/** 写操作预算（基准 `timeout: 'write'`）；不自动重试 */
export const INVITE_AFF_BIND_TIMEOUT_MS = 30_000

/** 预算：与其它读接口同一档（基准是 `timeout: 'read'`）。 */
export const INVITE_AFF_TIMEOUT_MS = 20_000

export type InviteAffWebPortInput = {
  readonly network: NetworkPort
  /** 网关根（`config/endpoints.json` 的 `consume.baseUrl`），本层不写死 */
  readonly baseUrl: string
  /** 现读当前 access token；没有会话回 `null` */
  readonly readAccessToken?: () => string | null
  readonly path?: string
  readonly timeoutMs?: number
}

const asRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null

const str = (value: unknown): string => (typeof value === 'string' ? value : '')

const num = (value: unknown, fallback = 0): number =>
  typeof value === 'number' && Number.isFinite(value) ? value : fallback

/**
 * 信封拆一层：`{ code: 0, data: { aff_code, … } }` 与**平铺** `{ aff_code, … }` 都认。
 * 只有 `data` 里真的出现 `aff_code` 时才用内层 —— 否则说明内层不是这一份契约，别把外层丢掉。
 */
const unwrap = (raw: unknown): Record<string, unknown> | null => {
  const body = asRecord(raw)
  if (body === null) {
    return null
  }
  const inner = asRecord(body.data)
  if (inner !== null && Object.prototype.hasOwnProperty.call(inner, 'aff_code')) {
    return inner
  }
  return body
}

/** 响应体 → `InviteAffDetail`（字段名与缺省口径照抄基准 `toAffiliate`）。 */
export const toInviteAffDetail = (payload: unknown): InviteAffDetail | null => {
  const body = unwrap(payload)
  if (body === null) {
    return null
  }
  const detail: InviteAffDetail = {
    affCode: str(body.aff_code),
    affCount: num(body.aff_count),
    affQuota: num(body.aff_quota),
    affFrozenQuota: num(body.aff_frozen_quota),
    affHistoryQuota: num(body.aff_history_quota),
  }
  const inviterId = typeof body.inviter_id === 'number' ? body.inviter_id : null
  const rate = typeof body.effective_rebate_rate_percent === 'number' ? body.effective_rebate_rate_percent : null
  const remaining =
    typeof body.invite_remaining === 'number' && Number.isFinite(body.invite_remaining)
      ? body.invite_remaining
      : null
  return {
    ...detail,
    ...(inviterId === null ? {} : { inviterId }),
    ...(rate === null ? {} : { effectiveRebateRatePercent: rate }),
    ...(remaining === null ? {} : { inviteRemaining: remaining }),
  }
}

/** 传输层错误 → 端口词汇（`NetworkErrorKind` 五档 → `degraded` 五档，401 单独提到 `unauthorized`）。 */
const classify = (error: unknown): InviteAffResult => {
  if (!isNetworkError(error)) {
    return { status: 'degraded', reason: 'network', detail: '未分类的网络异常（按可重试处理）' }
  }
  switch (error.kind) {
    case 'http-status':
      return error.status === 401
        ? { status: 'degraded', reason: 'unauthorized', detail: 'HTTP 401' }
        : { status: 'degraded', reason: 'http-status', detail: `HTTP ${String(error.status ?? '?')}` }
    case 'timeout':
      return { status: 'degraded', reason: 'timeout', detail: '请求超时' }
    case 'aborted':
      return { status: 'degraded', reason: 'aborted', detail: '请求被取消' }
    case 'protocol':
      return { status: 'degraded', reason: 'protocol', detail: '响应正文不是合法 JSON' }
    case 'network':
    default:
      return { status: 'degraded', reason: 'network', detail: '连接 / 读取失败' }
  }
}

/**
 * 绑定失败的响应正文 → `{ reason?, code? }`（基准 `errors.ts:328 readEnvelope`）：
 * 面板信封 `{code:<整数>, message, reason?}` 取 `reason`；中间件 `{code:'UNAUTHORIZED', …}` 取字符串 `code`。
 * **不读 `message`**（基准：永不把服务端原文当判据 / 给用户）。读不懂 → 两者都空，落「绑定失败」。
 */
export const readBindErrorEnvelope = (bodyText: string | undefined): { reason?: string; code?: string } => {
  if (typeof bodyText !== 'string' || bodyText.trim() === '') {
    return {}
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(bodyText)
  } catch {
    return {}
  }
  const body = asRecord(parsed)
  if (body === null) {
    return {}
  }
  const reason = typeof body.reason === 'string' && body.reason !== '' ? body.reason : undefined
  const code = typeof body.code === 'string' && body.code !== '' ? body.code : undefined
  return { ...(reason === undefined ? {} : { reason }), ...(code === undefined ? {} : { code }) }
}

export const createInviteAffWebPort = (input: InviteAffWebPortInput): InviteAffPort => {
  const readToken = (): string | null => {
    try {
      const token = input.readAccessToken?.() ?? null
      return typeof token === 'string' && token.trim() !== '' ? token.trim() : null
    } catch {
      return null
    }
  }

  return {
    fetchDetail: async (): Promise<InviteAffResult> => {
      const token = readToken()
      if (token === null) {
        // 这条接口要 JWT：没有 token 直接不发请求（基准 `auth: null` 之外的调用都带 JWT）
        return { status: 'blocked', reason: 'signed-out', detail: '没有 access token，未发请求' }
      }
      const base = input.baseUrl.trim().replace(/\/+$/, '')
      const rawPath = (input.path ?? INVITE_AFF_PATH).trim()
      const path = rawPath.startsWith('/') ? rawPath : `/${rawPath}`
      let response: unknown
      try {
        const json = await input.network.fetchJson<unknown>({
          url: `${base}${path}`,
          method: 'GET',
          headers: {
            Accept: 'application/json',
            // JWT 只进 header：不进 URL、不进 body、不进日志
            Authorization: `Bearer ${token}`,
          },
          timeoutMs:
            input.timeoutMs !== undefined && input.timeoutMs > 0 ? input.timeoutMs : INVITE_AFF_TIMEOUT_MS,
        })
        response = json.data
      } catch (error) {
        return classify(error)
      }
      const detail = toInviteAffDetail(response)
      if (detail === null) {
        // 2xx 但正文不是对象：契约不符（不可重试的那一档），**不许**当成「没有邀请码」
        return { status: 'degraded', reason: 'protocol', detail: '响应正文不是对象' }
      }
      return { status: 'available', detail }
    },

    bind: async (code: string): Promise<InviteBindResult> => {
      const token = readToken()
      if (token === null) {
        // 没有 token 不发请求：与读接口同一条底线
        return { ok: false, reason: 'unauthorized' }
      }
      const base = input.baseUrl.trim().replace(/\/+$/, '')
      try {
        const json = await input.network.fetchJson<unknown>({
          url: `${base}${INVITE_AFF_BIND_PATH}`,
          method: 'POST',
          headers: {
            Accept: 'application/json',
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ aff_code: code }),
          timeoutMs: INVITE_AFF_BIND_TIMEOUT_MS,
        })
        // 成功 = 2xx 且 `data.bound === true`（面板信封 `{code:0,data:{bound:true}}` 与平铺 `{bound:true}` 都认）；
        // 2xx 但 bound 不是 true 一律当失败，绝不切只读
        const envelope = asRecord(json.data)
        const inner = envelope === null ? null : asRecord(envelope.data)
        const bound = inner !== null ? inner.bound : envelope?.bound
        return bound === true ? { ok: true } : { ok: false, reason: 'failed' }
      } catch (error) {
        if (isNetworkError(error) && error.kind === 'http-status') {
          return { ok: false, reason: classifyBindFailure({ status: error.status, ...readBindErrorEnvelope(error.bodyText) }) }
        }
        return { ok: false, reason: 'failed' }
      }
    },

    transfer: async (): Promise<InviteTransferResult> => {
      const token = readToken()
      if (token === null) {
        return { ok: false, reason: 'unauthorized' }
      }
      const base = input.baseUrl.trim().replace(/\/+$/, '')
      try {
        const json = await input.network.fetchJson<unknown>({
          url: `${base}${INVITE_AFF_TRANSFER_PATH}`,
          method: 'POST',
          headers: { Accept: 'application/json', Authorization: `Bearer ${token}` },
          timeoutMs: INVITE_AFF_BIND_TIMEOUT_MS,
        })
        // 成功 = 2xx 且响应里 `balance` 是数字（面板信封 `{code:0,data:{balance}}` 与平铺都认）；否则当失败，绝不显示成功
        const envelope = asRecord(json.data)
        const inner = envelope === null ? null : asRecord(envelope.data)
        const balance = inner !== null ? inner.balance : envelope?.balance
        return typeof balance === 'number' && Number.isFinite(balance)
          ? { ok: true, balance }
          : { ok: false, reason: 'failed' }
      } catch (error) {
        if (isNetworkError(error) && error.kind === 'http-status') {
          return { ok: false, reason: classifyBindFailure({ status: error.status, ...readBindErrorEnvelope(error.bodyText) }) === 'unauthorized' ? 'unauthorized' : 'failed' }
        }
        return { ok: false, reason: 'failed' }
      }
    },
  }
}
