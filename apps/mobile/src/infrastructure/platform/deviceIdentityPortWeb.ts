/** Web DeviceIdentityPort adapter: fail-closed localStorage + optional native keystore bridge. */
import { DEVICE_ID_STORAGE_KEY, createDeviceId, isDeviceId, type RandomBytes } from '../../../../../src/services/invite/device.js'
import {
  DeviceIdentityError,
  assertNoCrossPlatformFingerprint,
  createDeviceIdentityPortCore,
  makeDeviceIdentity,
  type DeviceIdentity,
  type DeviceIdentityPort,
} from './deviceIdentityPort.js'
import { capabilityAvailable, capabilityBlocked, type Capability } from '@jingluo/contracts/capability'

export type IdentityStorage = { read(): string | null; write(value: string): void | Promise<void> }
export type NativeIdentitySource = (input: { rotate: boolean }) => Promise<unknown>
export type WebDeviceIdentityOptions = {
  storage?: IdentityStorage | null
  nativeIdentity?: NativeIdentitySource | null
  randomBytes?: RandomBytes
}

export const browserIdentityStorage = (): IdentityStorage | null => {
  const store = (globalThis as { localStorage?: { getItem?: unknown; setItem?: unknown } }).localStorage
  if (!store || typeof store.getItem !== 'function' || typeof store.setItem !== 'function') return null
  const ls = store as Pick<Storage, 'getItem' | 'setItem'>
  return {
    read: () => { try { return ls.getItem(DEVICE_ID_STORAGE_KEY) } catch { return null } },
    write: (value) => {
      try { ls.setItem(DEVICE_ID_STORAGE_KEY, value) } catch (error) {
        throw new DeviceIdentityError('storage-unavailable', '设备码写不进本地存储（隐私模式或空间已满）。设备码丢失等于丢账号，请先备份当前设备码', error)
      }
    },
  }
}

const fromNativeOrNull = async (source: NativeIdentitySource, rotate: boolean): Promise<DeviceIdentity | null> => {
  const raw = await source({ rotate })
  if (raw === null || raw === undefined) return null
  assertNoCrossPlatformFingerprint(raw, 'nativeIdentity')
  const deviceId = (raw as { deviceId?: unknown }).deviceId
  if (typeof deviceId !== 'string') throw new DeviceIdentityError('invalid-device-id', '原生身份源没有返回字符串 deviceId')
  return makeDeviceIdentity({ deviceId, source: 'platform-keystore', scope: 'app-install' })
}

export const createWebDeviceIdentityPort = (options: WebDeviceIdentityOptions = {}): DeviceIdentityPort => {
  const storage = options.storage === undefined ? browserIdentityStorage() : options.storage
  const nativeIdentity = options.nativeIdentity ?? null
  const capability = (): Capability => nativeIdentity !== null
    ? capabilityAvailable('原生安装级密钥')
    : storage === null
      ? capabilityBlocked('missing-bridge', '没有可写的本地存储，设备码无处安放')
      : capabilityAvailable('站点本地存储（不是设备级，清站点数据会丢）')

  const resolve = async (rotate: boolean): Promise<DeviceIdentity> => {
    if (nativeIdentity !== null) {
      const fromKeystore = await fromNativeOrNull(nativeIdentity, rotate)
      if (fromKeystore !== null) return fromKeystore
    }
    if (storage === null) throw new DeviceIdentityError('blocked', '本地存储不可用，设备码无处安放')
    if (!rotate) {
      const stored = (storage.read() ?? '').trim()
      if (isDeviceId(stored)) return makeDeviceIdentity({ deviceId: stored, source: 'web-site-storage', scope: 'site-origin' })
    }
    const created = createDeviceId(options.randomBytes)
    try { await storage.write(created) } catch (error) {
      throw new DeviceIdentityError('storage-unavailable', `设备码写不进去: ${String(error)}`, error)
    }
    return makeDeviceIdentity({ deviceId: created, source: 'web-site-storage', scope: 'site-origin' })
  }

  return createDeviceIdentityPortCore({ capability, read: () => resolve(false), rotate: () => resolve(true) })
}
