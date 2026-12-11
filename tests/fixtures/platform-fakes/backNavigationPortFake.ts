/**
 * BackNavigationPort 的 fake 实现：内存订阅表 + 手动 `press()`。
 *
 * 与 Web / 原生两份真实现共用同一份合同（`tests/unit/backnav-port.test.mjs` 用同一组检查跑
 * Web 与 fake）：三者的差别只允许在「事件从哪来」，不允许在「订阅 / 退订 / 阻断」语义上有差别。
 *
 * 两个刻意的口子：
 *   · `press()` —— 界面测试里点一下「模拟返回」，不需要真的去碰 `history` 或 `BackHandler`；
 *   · `listenerCount()` —— 让「退订真的生效」可断言，而不是只把回调置空。
 *
 * `unavailable: true` 复现「宿主没有这个能力」：能力必须 `blocked`，`subscribe()` 必须抛
 * `CapabilityError`（`press()` 同样抛 —— 没有订阅源就不该有返回事件）。
 */
import {
  CapabilityError,
  capabilityAvailable,
  capabilityBlocked,
  requireCapability,
  type Capability,
} from '@jingluo/contracts/capability'
import {
  BACK_NAVIGATION_PORT,
  backNavigationAvailable,
  type BackNavigationHandler,
  type BackNavigationPort,
} from '../../../apps/mobile/src/infrastructure/platform/backNavigationPort.js'

export type FakeBackNavigationOptions = {
  /** true = 复现「宿主没有返回能力」 */
  unavailable?: boolean
}

export type FakeBackNavigationPort = BackNavigationPort & {
  /** 模拟宿主触发一次返回（所有订阅者按订阅顺序各回调一次） */
  press(): void
  /** 当前还活着的订阅数（断言退订真的生效） */
  listenerCount(): number
}

export const createFakeBackNavigationPort = (
  options: FakeBackNavigationOptions = {}
): FakeBackNavigationPort => {
  const unavailable = options.unavailable === true
  const handlers = new Set<BackNavigationHandler>()
  const capability = (): Capability =>
    unavailable
      ? capabilityBlocked('missing-bridge', 'fake: 宿主没有返回能力')
      : capabilityAvailable('fake: 手动 press()')
  return {
    available: backNavigationAvailable(capability()),
    capability,
    subscribe(handler) {
      requireCapability(BACK_NAVIGATION_PORT, capability())
      handlers.add(handler)
      let active = true
      return () => {
        if (!active) {
          return
        }
        active = false
        handlers.delete(handler)
      }
    },
    press() {
      if (unavailable) {
        throw new CapabilityError(BACK_NAVIGATION_PORT, capability())
      }
      for (const handler of [...handlers]) {
        handler()
      }
    },
    listenerCount: () => handlers.size,
  }
}
