/**
 * CheckoutPort 的 fake 实现：脚本化的服务端订单状态 + 记录打开过的收款页。
 *
 * `setServerStatus('unknown')` 复现「服务端没给结论」，`setLookupAvailable(false)` 复现
 * 「没有核验接口」。合同测试靠这两个开关证明：两种现场都不会被当成支付成功。
 */
import {
  CheckoutError,
  CHECKOUT_PORT,
  requireHttpsPayUrl,
  settlePayment,
  type CheckoutPort,
  type PayPageResult,
  type PaymentVerification,
  type ServerPaymentStatus,
} from '../../../apps/mobile/src/infrastructure/platform/checkoutPort.js'
import { capabilityAvailable, capabilityBlocked, requireCapability, type Capability } from '@jingluo/contracts/capability'

export type FakeCheckoutOptions = {
  serverStatus?: ServerPaymentStatus
  /** false = 没有服务端核验接口（能力 blocked） */
  lookupAvailable?: boolean
  /** 'fail' = 宿主拒绝打开收款页 */
  openResult?: 'ok' | 'fail'
  allowedHosts?: readonly string[]
}

export type FakeCheckoutPort = CheckoutPort & {
  setServerStatus(status: ServerPaymentStatus): void
  setLookupAvailable(available: boolean): void
  setOpenResult(result: 'ok' | 'fail'): void
  /** 让服务端查询抛错（模拟超时 / 断网） */
  failLookup(): void
  readonly opened: readonly string[]
  readonly lookups: readonly string[]
}

export const createFakeCheckoutPort = (options: FakeCheckoutOptions = {}): FakeCheckoutPort => {
  let serverStatus: ServerPaymentStatus = options.serverStatus ?? 'pending'
  let lookupAvailable = options.lookupAvailable !== false
  let openResult: 'ok' | 'fail' = options.openResult ?? 'ok'
  let lookupBroken = false
  const opened: string[] = []
  const lookups: string[] = []
  const allowedHosts = options.allowedHosts
  const capability = (): Capability =>
    lookupAvailable
      ? capabilityAvailable()
      : capabilityBlocked('missing-bridge', 'fake: 没有服务端订单查询接口')
  return {
    capability,
    async openPayPage(input): Promise<PayPageResult> {
      requireCapability(CHECKOUT_PORT, capability())
      const url = requireHttpsPayUrl(input.url, allowedHosts)
      if (openResult === 'fail') {
        throw new CheckoutError('open-failed', 'fake: 宿主拒绝了收款页打开请求')
      }
      opened.push(url)
      return { opened: true }
    },
    async verifyPayment(input): Promise<PaymentVerification> {
      requireCapability(CHECKOUT_PORT, capability())
      if (lookupBroken) {
        throw new CheckoutError('unverified', `fake: 订单 ${input.orderId} 查询超时`)
      }
      lookups.push(input.orderId)
      return settlePayment({
        orderId: input.orderId,
        serverStatus,
        clientClaim: input.clientClaim,
      })
    },
    setServerStatus(status) {
      serverStatus = status
    },
    setLookupAvailable(available) {
      lookupAvailable = available
    },
    setOpenResult(result) {
      openResult = result
    },
    failLookup() {
      lookupBroken = true
    },
    get opened() {
      return opened
    },
    get lookups() {
      return lookups
    },
  }
}
