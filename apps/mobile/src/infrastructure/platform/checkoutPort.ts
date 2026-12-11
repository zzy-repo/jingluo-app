/** CheckoutPort contract & shared server-authoritative payment core (openPayPage never implies paid). */
import { capabilityAvailable, capabilityBlocked, requireCapability, type Capability } from '@jingluo/contracts/capability'

export const CHECKOUT_PORT = 'checkoutPort'

export type CheckoutErrorKind = 'blocked' | 'invalid-url' | 'open-failed' | 'unverified' | 'client-claim-rejected'

export class CheckoutError extends Error {
  readonly kind: CheckoutErrorKind
  constructor(kind: CheckoutErrorKind, message: string, cause?: unknown) {
    super(message)
    if (cause !== undefined) (this as { cause?: unknown }).cause = cause
    this.name = 'CheckoutError'
    this.kind = kind
  }
}

export type ServerPaymentStatus = 'paid' | 'pending' | 'failed' | 'unknown'
export type PaymentVerification = {
  readonly orderId: string
  readonly status: ServerPaymentStatus
  readonly verifiedBy: 'server'
  readonly clientClaimIgnored: true
}
export type PayPageResult = { readonly opened: true }
export type OrderLookup = (orderId: string) => Promise<unknown>

export interface CheckoutPort {
  capability(): Capability
  openPayPage(input: { orderId: string; url: string }): Promise<PayPageResult>
  verifyPayment(input: { orderId: string; clientClaim?: unknown }): Promise<PaymentVerification>
}

export const clientClaimedPaid = (claim: unknown): boolean => {
  const raw = typeof claim === 'string' ? claim : (claim as { status?: unknown } | null)?.status
  if (typeof raw !== 'string') return false
  const value = raw.trim().toLowerCase()
  return value === 'paid' || value === 'success' || value === 'succeeded'
}

export const requireHttpsPayUrl = (url: string, allowedHosts?: readonly string[]): string => {
  let parsed: URL
  try { parsed = new URL(url) } catch { throw new CheckoutError('invalid-url', `收款页地址不是合法 URL: ${url}`) }
  if (parsed.protocol !== 'https:') throw new CheckoutError('invalid-url', `收款页必须是 https（当前 ${parsed.protocol}）`)
  if (allowedHosts !== undefined && allowedHosts.length > 0 && !allowedHosts.includes(parsed.host)) {
    throw new CheckoutError('invalid-url', `收款页主机不在白名单内: ${parsed.host}`)
  }
  return parsed.toString()
}

const KNOWN_STATUSES: readonly ServerPaymentStatus[] = ['paid', 'pending', 'failed', 'unknown']

export const normalizeServerStatus = (value: unknown): ServerPaymentStatus =>
  typeof value === 'string' && (KNOWN_STATUSES as readonly string[]).includes(value)
    ? (value as ServerPaymentStatus)
    : 'unknown'

export const settlePayment = (input: {
  orderId: string
  serverStatus: ServerPaymentStatus
  clientClaim?: unknown
}): PaymentVerification => {
  const orderId = input.orderId.trim()
  if (orderId === '') throw new CheckoutError('unverified', '订单号为空，无法向服务端核验')
  if (input.serverStatus === 'unknown') {
    throw new CheckoutError('unverified', `订单 ${orderId}：服务端未给出结论，不能据此加余额或重试扣费`)
  }
  if (clientClaimedPaid(input.clientClaim) && input.serverStatus !== 'paid') {
    throw new CheckoutError('client-claim-rejected', `订单 ${orderId}：客户端声称已支付，但服务端状态是 ${input.serverStatus}`)
  }
  return { orderId, status: input.serverStatus, verifiedBy: 'server', clientClaimIgnored: true }
}

export type CheckoutPortCoreOptions = {
  lookupOrder: OrderLookup | null
  allowedHosts?: readonly string[]
  openCapability(): Capability
  openUrl(url: string): Promise<void>
  extractStatus?: (raw: unknown) => unknown
  lookupFailurePrefix?: string
}

/** Shared CheckoutPort orchestration for Web & Native adapters. */
export const createCheckoutPortCore = (options: CheckoutPortCoreOptions): CheckoutPort => {
  const { lookupOrder, allowedHosts, openCapability, openUrl, extractStatus, lookupFailurePrefix } = options
  const capability = (): Capability =>
    lookupOrder === null
      ? capabilityBlocked('missing-bridge', '没有服务端订单查询接口：无法核验支付，整条支付链路阻断')
      : openCapability()

  return {
    capability,
    async openPayPage(input): Promise<PayPageResult> {
      requireCapability(CHECKOUT_PORT, capability())
      const url = requireHttpsPayUrl(input.url, allowedHosts)
      await openUrl(url)
      return { opened: true }
    },
    async verifyPayment(input): Promise<PaymentVerification> {
      requireCapability(CHECKOUT_PORT, capability())
      if (lookupOrder === null) throw new CheckoutError('unverified', '没有服务端订单查询接口')
      const orderId = input.orderId.trim()
      let raw: unknown
      try {
        raw = await lookupOrder(orderId)
      } catch (error) {
        const prefix = lookupFailurePrefix ?? `订单 ${orderId} 核验失败`
        throw new CheckoutError('unverified', `${prefix}: ${String(error)}`, error)
      }
      return settlePayment({
        orderId,
        serverStatus: normalizeServerStatus(extractStatus ? extractStatus(raw) : raw),
        clientClaim: input.clientClaim,
      })
    },
  }
}

export { capabilityAvailable, capabilityBlocked }
export const CHECKOUT_PORT_METHODS: readonly string[] = ['capability', 'openPayPage', 'verifyPayment']
