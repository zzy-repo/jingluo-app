/** Android BackNavigationPort: wraps injected `BackHandler.addEventListener('hardwareBackPress', ...)`. */
import { CapabilityError, capabilityAvailable, capabilityBlocked, requireCapability, type Capability } from '@jingluo/contracts/capability'
import { BACK_NAVIGATION_PORT, backNavigationAvailable, type BackNavigationHandler, type BackNavigationPort } from '../backNavigationPort.js'
import { removeNativeSubscription } from './lifecycleNative.js'

export type BackNavigationHandle = { addEventListener(event: 'hardwareBackPress', listener: () => boolean): unknown }
export type NativeBackNavigationOptions = { backHandler: BackNavigationHandle | null }

export const createNativeBackNavigationPort = (options: NativeBackNavigationOptions): BackNavigationPort => {
  const backHandler = options.backHandler
  const capability = (): Capability =>
    backHandler === null || typeof backHandler.addEventListener !== 'function'
      ? capabilityBlocked('missing-bridge', '宿主没有 BackHandler：物理返回键注册不上')
      : capabilityAvailable('Android 物理返回键（hardwareBackPress）')
  return {
    available: backNavigationAvailable(capability()),
    capability,
    subscribe(handler: BackNavigationHandler): () => void {
      requireCapability(BACK_NAVIGATION_PORT, capability())
      if (backHandler === null || typeof backHandler.addEventListener !== 'function') {
        throw new CapabilityError(BACK_NAVIGATION_PORT, capability())
      }
      const subscription = backHandler.addEventListener('hardwareBackPress', () => { handler(); return true })
      let active = true
      return () => { if (!active) return; active = false; removeNativeSubscription(subscription) }
    },
  }
}
