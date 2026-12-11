/** LifecyclePort contract: visibility + connectivity hints (`connectivityProvesService` is always false). */
import type { Capability } from '@jingluo/contracts/capability'

export type AppVisibility = 'foreground' | 'background'
export type ConnectivityHint = 'online' | 'offline' | 'unknown'

export type LifecycleSnapshot = {
  readonly visibility: AppVisibility
  readonly connectivity: ConnectivityHint
  readonly connectivityProvesService: false
}

export type LifecycleListener = (snapshot: LifecycleSnapshot) => void

export interface LifecyclePort {
  capability(): Capability
  snapshot(): LifecycleSnapshot
  subscribe(listener: LifecycleListener): () => void
}

export const LIFECYCLE_PORT = 'lifecyclePort'

export const lifecycleSnapshot = (visibility: AppVisibility, connectivity: ConnectivityHint): LifecycleSnapshot =>
  ({ visibility, connectivity, connectivityProvesService: false })

export const LIFECYCLE_PORT_METHODS: readonly string[] = ['capability', 'snapshot', 'subscribe']
