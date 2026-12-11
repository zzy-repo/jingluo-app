/** Android CheckoutPort adapter (Custom Tabs + foreground return watcher); conclusions remain server-only. */
import { capabilityAvailable, capabilityBlocked, requireCapability, type Capability } from '@jingluo/contracts/capability'
import { CHECKOUT_PORT, CheckoutError, createCheckoutPortCore, type CheckoutPort, type OrderLookup } from '../checkoutPort.js'
import { appStateLifecycleHost, removeNativeSubscription, type AppStateHandle } from './lifecycleNative.js'

export type CheckoutBrowserModule = {
  open?(input: { readonly url: string }): Promise<unknown>
  resolveLocation?(input: { readonly url: string }): Promise<unknown>
  onReturnToForeground?(listener: () => void): unknown
}

export type NativeCheckoutOptions = {
  module: CheckoutBrowserModule | null
  lookupOrder: OrderLookup | null
  allowedHosts?: readonly string[]
}

const recordOf = (raw: unknown): Record<string, unknown> =>
  raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}

export const createNativeCheckoutPort = (options: NativeCheckoutOptions): CheckoutPort => {
  const module = options.module
  return createCheckoutPortCore({
    lookupOrder: options.lookupOrder,
    allowedHosts: options.allowedHosts,
    openCapability: () => {
      if (module === null) return capabilityBlocked('missing-bridge', '没有注入 CheckoutBrowser 原生模块：拉不起 Custom Tabs')
      if (typeof module.open !== 'function') return capabilityBlocked('missing-bridge', '原生模块没有 open()：拉不起收款页')
      return capabilityAvailable('收款页由 Custom Tabs 打开；支付结论只来自服务端订单查询')
    },
    openUrl: async (url) => {
      if (module === null || module.open === undefined) throw new CheckoutError('open-failed', '原生模块没有 open()：拉不起收款页')
      let raw: unknown
      try { raw = await module.open({ url }) } catch (error) {
        throw new CheckoutError('open-failed', `打开收款页失败: ${String(error)}`, error)
      }
      if (recordOf(raw).opened !== true) throw new CheckoutError('open-failed', 'Custom Tabs 未确认打开（返回里没有 opened: true）')
    },
    extractStatus: (raw) => (raw !== null && typeof raw === 'object' ? recordOf(raw).status : raw),
    lookupFailurePrefix: '服务端订单查询失败，无法确认支付结果',
  })
}

export type NativeCheckoutReturnWatcher = {
  capability(): Capability
  subscribe(onReturn: () => void): () => void
}

export const createNativeCheckoutReturnWatcher = (options: {
  module: CheckoutBrowserModule | null
  appState?: AppStateHandle | null
  debounceMs?: number
}): NativeCheckoutReturnWatcher => {
  const { module } = options
  const hasModuleEvent = module !== null && typeof module.onReturnToForeground === 'function'
  const fallbackHost = options.appState === undefined ? null : appStateLifecycleHost(options.appState)
  const hasAppStateFallback = fallbackHost !== null && options.appState?.addListener !== undefined
  const debounceMs = options.debounceMs ?? 300

  const capability = (): Capability => {
    if (hasModuleEvent) return capabilityAvailable()
    if (hasAppStateFallback) return capabilityAvailable('浏览器回前台事件由 AppState 协同监听（适配非 Custom Tabs 降级路径）')
    return capabilityBlocked('missing-bridge', '原生模块没有 onReturnToForeground()：拿不到「支付结束回到 App」的时刻')
  }

  return {
    capability,
    subscribe(onReturn) {
      requireCapability(CHECKOUT_PORT, capability())
      let active = true
      let lastNotifiedAt = -Infinity
      const emitReturn = () => {
        if (!active) return
        const now = Date.now()
        if (now - lastNotifiedAt < debounceMs) return
        lastNotifiedAt = now
        onReturn()
      }
      const unsubscribes: Array<() => void> = []
      if (hasModuleEvent && module?.onReturnToForeground) {
        const sub = module.onReturnToForeground(emitReturn)
        unsubscribes.push(() => removeNativeSubscription(sub))
      }
      if (hasAppStateFallback && fallbackHost) {
        let lastVisibility = fallbackHost.visibility()
        unsubscribes.push(fallbackHost.subscribe(() => {
          const next = fallbackHost.visibility()
          const returned = lastVisibility === 'background' && next === 'foreground'
          lastVisibility = next
          if (returned) emitReturn()
        }))
      }
      if (unsubscribes.length === 0) throw new CheckoutError('blocked', '原生模块没有 onReturnToForeground()')
      return () => { active = false; for (const unsub of unsubscribes) unsub() }
    },
  }
}
