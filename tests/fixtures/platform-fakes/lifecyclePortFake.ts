/**
 * LifecyclePort 的 fake 实现：内存状态 + 手动 push。
 *
 * 与 Web 实现共用同一份合同（tests/unit/w8-16-platform-adapters-contract.test.mjs）：
 * 两个实现的差别只允许在「宿主从哪来」，不允许在「订阅语义 / 阻断语义」上有差别。
 *
 * `unavailable: true` 用来复现「宿主没有这个能力」：能力必须 blocked，`snapshot()` /
 * `subscribe()` 必须抛 CapabilityError，而不是返回默认值。
 */
import {
  CapabilityError,
  capabilityAvailable,
  capabilityBlocked,
  capabilityDegraded,
  requireCapability,
  type Capability,
} from '@jingluo/contracts/capability'
import {
  LIFECYCLE_PORT,
  lifecycleSnapshot,
  type AppVisibility,
  type ConnectivityHint,
  type LifecycleListener,
  type LifecyclePort,
  type LifecycleSnapshot,
} from '../../../apps/mobile/src/infrastructure/platform/lifecyclePort.js'

export type FakeLifecycleOptions = {
  /** true = 复现「宿主没有该能力」 */
  unavailable?: boolean
  visibility?: AppVisibility
  connectivity?: ConnectivityHint
}

export type FakeLifecyclePort = LifecyclePort & {
  /** 改状态并通知订阅者（合同测试用它模拟前后台切换 / 断网） */
  push(next: { visibility?: AppVisibility; connectivity?: ConnectivityHint }): void
  /** 当前还活着的订阅数（用来断言退订真的生效，不是只把回调置空） */
  listenerCount(): number
}

export const createFakeLifecyclePort = (options: FakeLifecycleOptions = {}): FakeLifecyclePort => {
  const unavailable = options.unavailable === true
  let visibility: AppVisibility = options.visibility ?? 'foreground'
  let connectivity: ConnectivityHint = options.connectivity ?? 'online'
  const listeners = new Set<LifecycleListener>()
  const capability = (): Capability => {
    if (unavailable) {
      return capabilityBlocked('missing-bridge', 'fake: 宿主没有生命周期能力')
    }
    return connectivity === 'unknown'
      ? capabilityDegraded('not-implemented', 'fake: 不提供连通性信息')
      : capabilityAvailable()
  }
  const current = (): LifecycleSnapshot => lifecycleSnapshot(visibility, connectivity)
  return {
    capability,
    snapshot() {
      requireCapability(LIFECYCLE_PORT, capability())
      return current()
    },
    subscribe(listener) {
      requireCapability(LIFECYCLE_PORT, capability())
      listeners.add(listener)
      listener(current())
      return () => {
        listeners.delete(listener)
      }
    },
    push(next) {
      if (unavailable) {
        throw new CapabilityError(LIFECYCLE_PORT, capability())
      }
      visibility = next.visibility ?? visibility
      connectivity = next.connectivity ?? connectivity
      const snapshot = current()
      for (const listener of [...listeners]) {
        listener(snapshot)
      }
    },
    listenerCount: () => listeners.size,
  }
}
