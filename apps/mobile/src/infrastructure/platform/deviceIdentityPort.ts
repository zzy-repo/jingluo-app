/** DeviceIdentityPort contract, cross-platform fingerprint blocker, & shared port core. */
import { requireCapability, type Capability } from '@jingluo/contracts/capability'

export const DEVICE_IDENTITY_PORT = 'deviceIdentityPort'
export type DeviceIdentitySource = 'platform-keystore' | 'web-site-storage'
export type DeviceIdentityScope = 'app-install' | 'site-origin'

export type DeviceIdentity = {
  readonly deviceId: string
  readonly source: DeviceIdentitySource
  readonly scope: DeviceIdentityScope
  readonly crossPlatformFingerprint: false
}

export type DeviceIdentityErrorKind = 'blocked' | 'forged-fingerprint' | 'invalid-device-id' | 'storage-unavailable'

export class DeviceIdentityError extends Error {
  readonly kind: DeviceIdentityErrorKind
  constructor(kind: DeviceIdentityErrorKind, message: string, cause?: unknown) {
    super(message)
    if (cause !== undefined) (this as { cause?: unknown }).cause = cause
    this.name = 'DeviceIdentityError'
    this.kind = kind
  }
}

export const DEVICE_ID_PATTERN = /^[A-Za-z0-9._:-]{8,128}$/
export const FORBIDDEN_IDENTITY_KEYS: readonly string[] = [
  'idfv', 'idfa', 'advertisingid', 'adid', 'oaid', 'imei', 'meid', 'androidid',
  'macaddress', 'serial', 'serialnumber', 'hardwareid', 'devicefingerprint', 'fingerprint', 'udid',
]

const FORBIDDEN_LOOKUP = new Set(FORBIDDEN_IDENTITY_KEYS)
const normalizeKey = (key: string): string => key.replace(/[_\-. \s]/g, '').toLowerCase()

/** Recursively reject any cross-platform hardware/advertising identifier fields. */
export const assertNoCrossPlatformFingerprint = (value: unknown, path = 'identity'): void => {
  const visited = new Set<object>()
  const walk = (node: unknown, where: string): void => {
    if (node === null || typeof node !== 'object' || visited.has(node)) return
    visited.add(node)
    for (const [key, child] of Object.entries(node as Record<string, unknown>)) {
      if (FORBIDDEN_LOOKUP.has(normalizeKey(key))) {
        throw new DeviceIdentityError('forged-fingerprint', `${where}.${key} 是跨平台可关联的硬件指纹字段；端口不允许采集`)
      }
      walk(child, `${where}.${key}`)
    }
  }
  walk(value, path)
}

export const makeDeviceIdentity = (input: {
  deviceId: string
  source: DeviceIdentitySource
  scope: DeviceIdentityScope
}): DeviceIdentity => {
  const deviceId = input.deviceId.trim()
  if (!DEVICE_ID_PATTERN.test(deviceId)) {
    throw new DeviceIdentityError('invalid-device-id', `设备码不符合服务端约束（8–128 位 [A-Za-z0-9._:-]）：${deviceId.slice(0, 16)}`)
  }
  const identity: DeviceIdentity = { deviceId, source: input.source, scope: input.scope, crossPlatformFingerprint: false }
  assertNoCrossPlatformFingerprint(identity)
  return identity
}

export interface DeviceIdentityPort {
  capability(): Capability
  read(): Promise<DeviceIdentity>
  rotate(): Promise<DeviceIdentity>
}

export const createDeviceIdentityPortCore = (impl: {
  capability(): Capability
  read(): Promise<DeviceIdentity>
  rotate(): Promise<DeviceIdentity>
}): DeviceIdentityPort => ({
  capability: impl.capability,
  read: async () => {
    requireCapability(DEVICE_IDENTITY_PORT, impl.capability())
    return impl.read()
  },
  rotate: async () => {
    requireCapability(DEVICE_IDENTITY_PORT, impl.capability())
    return impl.rotate()
  },
})

export const DEVICE_IDENTITY_PORT_METHODS: readonly string[] = ['capability', 'read', 'rotate']
