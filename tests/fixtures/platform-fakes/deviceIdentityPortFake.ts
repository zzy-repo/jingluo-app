/**
 * DeviceIdentityPort 的 fake 实现：内存设备码 + 可注入的伪造来源。
 *
 * `forge(extra)` 复现「原生桥/某实现想把硬件指纹塞进身份」这种现场：身份端口必须拒绝
 * （`forged-fingerprint`）。合同测试里除了跑这个 fake，还会拿一个「照单全收」的坏实现做负向对照，
 * 证明这条检查不是摆设。
 */
import { createDeviceId, type RandomBytes } from '../../../src/services/invite/device.js'
import {
  DEVICE_IDENTITY_PORT,
  DeviceIdentityError,
  assertNoCrossPlatformFingerprint,
  makeDeviceIdentity,
  type DeviceIdentity,
  type DeviceIdentityPort,
} from '../../../apps/mobile/src/infrastructure/platform/deviceIdentityPort.js'
import { capabilityAvailable, capabilityBlocked, requireCapability, type Capability } from '@jingluo/contracts/capability'

export type FakeDeviceIdentityOptions = {
  /** true = 既没有原生桥也没有存储（能力 blocked） */
  unavailable?: boolean
  deviceId?: string
  /** 一次写存储就失败（配额满 / 隐私模式） */
  failWrite?: boolean
  randomBytes?: RandomBytes
}

export type FakeDeviceIdentityPort = DeviceIdentityPort & {
  /** 之后的 read()/rotate() 把这份对象当成来源返回（含拒绝字段时端口必须抛 forged-fingerprint） */
  forge(value: Record<string, unknown>): void
  clearForge(): void
  /** 写存储次数（断言 rotate 真的落盘，不是只返回值） */
  writes(): number
  /** 当前存储里的值（null = 还没写过） */
  readonly stored: string | null
}

export const createFakeDeviceIdentityPort = (
  options: FakeDeviceIdentityOptions = {}
): FakeDeviceIdentityPort => {
  const unavailable = options.unavailable === true
  let stored: string | null = options.deviceId ?? null
  let forged: Record<string, unknown> | null = null
  let writes = 0
  let failWrite = options.failWrite === true
  const capability = (): Capability =>
    unavailable
      ? capabilityBlocked('missing-bridge', 'fake: 既没有原生身份桥也没有存储')
      : capabilityAvailable()
  const write = (value: string): void => {
    if (failWrite) {
      throw new DeviceIdentityError('storage-unavailable', 'fake: 本地存储写入失败')
    }
    stored = value
    writes += 1
  }
  const fromForged = (): DeviceIdentity => {
    const source = forged ?? {}
    // 顺序与 Web 实现一致：先扫禁止字段，再取 deviceId —— 伪造现场不会被「取字段」这一步掩盖
    assertNoCrossPlatformFingerprint(source, 'forgedIdentity')
    const deviceId = source.deviceId
    if (typeof deviceId !== 'string') {
      throw new DeviceIdentityError('invalid-device-id', 'fake: 伪造来源没有字符串 deviceId')
    }
    return makeDeviceIdentity({ deviceId, source: 'platform-keystore', scope: 'app-install' })
  }
  return {
    capability,
    async read(): Promise<DeviceIdentity> {
      requireCapability(DEVICE_IDENTITY_PORT, capability())
      if (forged !== null) {
        return fromForged()
      }
      if (stored !== null) {
        return makeDeviceIdentity({ deviceId: stored, source: 'web-site-storage', scope: 'site-origin' })
      }
      const created = createDeviceId(options.randomBytes)
      write(created)
      return makeDeviceIdentity({ deviceId: created, source: 'web-site-storage', scope: 'site-origin' })
    },
    async rotate(): Promise<DeviceIdentity> {
      requireCapability(DEVICE_IDENTITY_PORT, capability())
      if (forged !== null) {
        return fromForged()
      }
      const created = createDeviceId(options.randomBytes)
      write(created)
      return makeDeviceIdentity({ deviceId: created, source: 'web-site-storage', scope: 'site-origin' })
    },
    forge(value) {
      forged = value
    },
    clearForge() {
      forged = null
    },
    writes: () => writes,
    get stored() {
      return stored
    },
  }
}
