/** Web CheckoutPort adapter: delegates gate & verification to `createCheckoutPortCore`. */
import {
  CheckoutError,
  capabilityAvailable,
  capabilityBlocked,
  createCheckoutPortCore,
  type CheckoutPort,
  type OrderLookup,
} from './checkoutPort.js'

export type { OrderLookup }
export type PayPageOpener = (url: string) => Promise<boolean>

export type WebCheckoutOptions = {
  openUrl?: PayPageOpener | null
  lookupOrder?: OrderLookup | null
  allowedHosts?: readonly string[]
}

export const createWebCheckoutPort = (options: WebCheckoutOptions = {}): CheckoutPort => {
  const openUrl = options.openUrl ?? null
  return createCheckoutPortCore({
    lookupOrder: options.lookupOrder ?? null,
    allowedHosts: options.allowedHosts,
    openCapability: () =>
      openUrl === null
        ? capabilityBlocked('not-implemented', '当前宿主没有可用的收银台打开方式')
        : capabilityAvailable(),
    openUrl: async (url) => {
      if (openUrl === null) throw new CheckoutError('open-failed', '收银台打开方式未注入')
      let opened: boolean
      try { opened = await openUrl(url) } catch (error) {
        throw new CheckoutError('open-failed', `打开收款页失败: ${String(error)}`, error)
      }
      if (!opened) throw new CheckoutError('open-failed', '系统拒绝了收款页的打开请求')
    },
  })
}
