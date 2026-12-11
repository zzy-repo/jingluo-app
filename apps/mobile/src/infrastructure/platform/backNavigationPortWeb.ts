/** Web BackNavigationPort: same-URL `history.pushState` sentinel + `popstate` listener. */
import { CapabilityError, capabilityAvailable, capabilityBlocked, requireCapability, type Capability } from '@jingluo/contracts/capability'
import { BACK_NAVIGATION_PORT, backNavigationAvailable, type BackNavigationHandler, type BackNavigationPort, type BackNavigationScope } from './backNavigationPort.js'

export type WebBackNavigationHost = {
  currentHref(): string; pushSentinel(): void; back(): void; onPopState(listener: () => void): () => void
}

type HistoryLike = { state?: unknown; pushState?: (state: unknown, title: string, url?: string) => void; back?: () => void }
type PopStateWindow = {
  history?: HistoryLike; location?: { href?: string }
  addEventListener?: (type: string, listener: () => void) => void; removeEventListener?: (type: string, listener: () => void) => void
}

export const browserBackNavigationHost = (): WebBackNavigationHost | null => {
  const win = (globalThis as { window?: PopStateWindow }).window
  const history = win?.history
  const location = win?.location
  if (!win || !history || !location || typeof history.pushState !== 'function' ||
      typeof history.back !== 'function' || typeof win.addEventListener !== 'function' || typeof location.href !== 'string') {
    return null
  }
  return {
    currentHref: () => location.href ?? '',
    pushSentinel: () => { history.pushState?.(history.state ?? null, '', location.href ?? '') },
    back: () => { history.back?.() },
    onPopState: (listener) => {
      const onPopState = (): void => listener()
      win.addEventListener?.('popstate', onPopState)
      return () => win.removeEventListener?.('popstate', onPopState)
    },
  }
}

export type WebBackNavigationOptions = { host?: WebBackNavigationHost | null; schedule?: (task: () => void) => void }

export const createWebBackNavigationPort = (options: WebBackNavigationOptions = {}): BackNavigationPort => {
  const host = options.host === undefined ? browserBackNavigationHost() : options.host
  const schedule = options.schedule ?? ((task: () => void) => void setTimeout(task, 0))
  const handlers = new Set<BackNavigationHandler>()
  let sentinel = false
  let sentinelHref = ''
  let pendingRelease: object | undefined
  const capability = (): Capability => host === null
    ? capabilityBlocked('missing-bridge', '当前宿主没有 history / popstate，拿不到浏览器后退')
    : capabilityAvailable('浏览器后退（同地址哨兵条目 + popstate）')

  const requireHost = (): WebBackNavigationHost => {
    if (host === null) throw new CapabilityError(BACK_NAVIGATION_PORT, capability())
    return host
  }

  const release = (): void => {
    if (!sentinel) return
    sentinel = false
    if (host === null || host.currentHref() !== sentinelHref) return
    host.back()
  }

  if (host !== null) {
    host.onPopState(() => {
      if (!sentinel) return
      sentinel = false
      pendingRelease = undefined
      for (const handler of Array.from(handlers)) handler()
    })
  }

  return {
    available: backNavigationAvailable(capability()),
    capability,
    subscribe(handler: BackNavigationHandler, scope?: BackNavigationScope): () => void {
      requireCapability(BACK_NAVIGATION_PORT, capability())
      const target = requireHost()
      let active = true
      const activate = (): boolean => {
        if (scope !== undefined && (!scope.isFocused() || new URL(target.currentHref()).pathname !== scope.pathname)) return false
        pendingRelease = undefined
        if (!sentinel) {
          sentinelHref = target.currentHref()
          target.pushSentinel()
          sentinel = true
        }
        handlers.add(handler)
        return true
      }
      const cancelPending = activate() ? undefined : target.onPopState(() => {
        schedule(() => { if (active && activate()) cancelPending?.() })
      })
      return () => {
        if (!active) return
        active = false
        cancelPending?.()
        if (!handlers.delete(handler) || handlers.size > 0) return
        const ticket = {}
        pendingRelease = ticket
        schedule(() => {
          if (pendingRelease !== ticket) return
          pendingRelease = undefined
          if (scope !== undefined && !scope.isFocused()) { sentinel = false; return }
          release()
        })
      }
    },
  }
}
