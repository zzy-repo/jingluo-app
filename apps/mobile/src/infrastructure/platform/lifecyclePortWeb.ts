/** Web/shared LifecyclePort implementation: injects host (DOM or AppState) and enforces fail-closed capability. */
import { CapabilityError, capabilityAvailable, capabilityBlocked, capabilityDegraded, requireCapability, type Capability } from '@jingluo/contracts/capability'
import { LIFECYCLE_PORT, lifecycleSnapshot, type AppVisibility, type ConnectivityHint, type LifecycleListener, type LifecyclePort, type LifecycleSnapshot } from './lifecyclePort.js'

export type LifecycleHost = { visibility(): AppVisibility; connectivity(): ConnectivityHint; subscribe(onChange: () => void): () => void }
export type WebLifecycleOptions = { host?: LifecycleHost | null }

type VisibilityDocument = { visibilityState?: string; addEventListener?: (t: string, l: () => void) => void; removeEventListener?: (t: string, l: () => void) => void }
type ConnectivityWindow = { addEventListener?: (t: string, l: () => void) => void; removeEventListener?: (t: string, l: () => void) => void }

export const browserLifecycleHost = (): LifecycleHost | null => {
  const doc = (globalThis as { document?: VisibilityDocument }).document
  if (doc === undefined || typeof doc.addEventListener !== 'function') return null
  const win = (globalThis as { window?: ConnectivityWindow }).window
  const nav = (globalThis as { navigator?: { onLine?: boolean } }).navigator
  return {
    visibility: () => (doc.visibilityState === 'visible' ? 'foreground' : 'background'),
    connectivity: () => (typeof nav?.onLine !== 'boolean' ? 'unknown' : nav.onLine ? 'online' : 'offline'),
    subscribe: (onChange) => {
      const onVisibility = (): void => onChange()
      doc.addEventListener?.('visibilitychange', onVisibility)
      win?.addEventListener?.('online', onVisibility)
      win?.addEventListener?.('offline', onVisibility)
      return () => {
        doc.removeEventListener?.('visibilitychange', onVisibility)
        win?.removeEventListener?.('online', onVisibility)
        win?.removeEventListener?.('offline', onVisibility)
      }
    },
  }
}

export const createWebLifecyclePort = (options: WebLifecycleOptions = {}): LifecyclePort => {
  const host = options.host === undefined ? browserLifecycleHost() : options.host
  const capability = (): Capability => {
    if (host === null) return capabilityBlocked('missing-bridge', '当前宿主没有 document / AppState，读不到生命周期')
    return host.connectivity() === 'unknown'
      ? capabilityDegraded('not-implemented', '宿主不提供连通性信息，只有前后台可用')
      : capabilityAvailable()
  }
  const read = (target: LifecycleHost): LifecycleSnapshot => lifecycleSnapshot(target.visibility(), target.connectivity())
  const requireHost = (): LifecycleHost => {
    if (host === null) throw new CapabilityError(LIFECYCLE_PORT, capability())
    return host
  }
  return {
    capability,
    snapshot() {
      requireCapability(LIFECYCLE_PORT, capability())
      return read(requireHost())
    },
    subscribe(listener: LifecycleListener) {
      requireCapability(LIFECYCLE_PORT, capability())
      const target = requireHost()
      let active = true
      const unsubscribeHost = target.subscribe(() => { if (active) listener(read(target)) })
      listener(read(target))
      return () => {
        if (!active) return
        active = false
        unsubscribeHost()
      }
    },
  }
}
