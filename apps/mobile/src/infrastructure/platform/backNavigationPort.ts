/** BackNavigationPort contract: cross-platform back press/popstate with idempotent unsubscribe. */
import type { Capability } from '@jingluo/contracts/capability'

export type BackNavigationHandler = () => void
export interface BackNavigationScope { readonly pathname: string; readonly isFocused: () => boolean }

export interface BackNavigationPort {
  readonly available: boolean
  capability(): Capability
  subscribe(handler: BackNavigationHandler, scope?: BackNavigationScope): () => void
}

export const BACK_NAVIGATION_PORT = 'backNavigationPort'
export const BACK_NAVIGATION_PORT_MEMBERS: readonly string[] = ['available', 'capability', 'subscribe']
export const backNavigationAvailable = (capability: Capability): boolean => capability.status !== 'blocked'
