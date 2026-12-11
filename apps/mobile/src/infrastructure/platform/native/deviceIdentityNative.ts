/**
 * Android DeviceIdentityPort adapter: byte-identical `sha256(ANDROID_ID.trim().toLowerCase() + packageName)`
 * fingerprint matching legacy Java plugin; never leaks raw ANDROID_ID or forges rotation.
 */
import { isConstantDeviceFp, interpretFingerprint, DEVICE_FP_PATTERN } from '../../../../../../src/services/invite/fingerprint.js'
import { capabilityAvailable, capabilityBlocked, type Capability } from '@jingluo/contracts/capability'
import {
  assertNoCrossPlatformFingerprint,
  createDeviceIdentityPortCore,
  DeviceIdentityError,
  makeDeviceIdentity,
  type DeviceIdentity,
  type DeviceIdentityPort,
} from '../deviceIdentityPort.js'

export const ANDROID_ID_PLACEHOLDER = '9774d56d682e549c'

const SHA256_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]
const rotr = (v: number, bits: number): number => (v >>> bits) | (v << (32 - bits))

const utf8Bytes = (text: string): number[] => {
  const bytes: number[] = []
  for (const ch of text) {
    const c = ch.codePointAt(0) ?? 0
    if (c < 0x80) bytes.push(c)
    else if (c < 0x800) bytes.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f))
    else if (c < 0x10000) bytes.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f))
    else bytes.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 0x3f), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f))
  }
  return bytes
}

/** Pure-JS SHA-256 -> 64 lowercase hex (independent of TextEncoder / WebCrypto). */
export const sha256Hex = (text: string): string => {
  const bytes = utf8Bytes(text)
  const bitLength = bytes.length * 8
  bytes.push(0x80)
  while (bytes.length % 64 !== 56) bytes.push(0)
  bytes.push(0, 0, 0, 0, (bitLength >>> 24) & 0xff, (bitLength >>> 16) & 0xff, (bitLength >>> 8) & 0xff, bitLength & 0xff)
  const h = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]
  const w = new Int32Array(64)
  for (let off = 0; off < bytes.length; off += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = (bytes[off + i * 4] << 24) | (bytes[off + i * 4 + 1] << 16) | (bytes[off + i * 4 + 2] << 8) | bytes[off + i * 4 + 3]
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3)
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10)
      w[i] = w[i - 16] + s0 + w[i - 7] + s1
    }
    let [a, b, c, d, e, f, g, hh] = h
    for (let i = 0; i < 64; i += 1) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)
      const t1 = (hh + s1 + ((e & f) ^ (~e & g)) + SHA256_K[i] + w[i]) | 0
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) | 0
      hh = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0
    }
    h[0] = (h[0] + a) | 0; h[1] = (h[1] + b) | 0; h[2] = (h[2] + c) | 0; h[3] = (h[3] + d) | 0
    h[4] = (h[4] + e) | 0; h[5] = (h[5] + f) | 0; h[6] = (h[6] + g) | 0; h[7] = (h[7] + hh) | 0
  }
  return h.map((v) => (v >>> 0).toString(16).padStart(8, '0')).join('')
}

const ASCII_PRINTABLE = /^[!-~]*$/

export const javaDeviceFingerprint = (androidId: string, packageName: string): string => {
  const normalized = androidId.trim().toLowerCase()
  if (!ASCII_PRINTABLE.test(normalized)) {
    throw new DeviceIdentityError('blocked', 'ANDROID_ID 含非 ASCII 字符：无法保证与 Java toLowerCase(Locale.US) 逐字节一致')
  }
  return sha256Hex(normalized + packageName)
}

export type DeviceFingerprintModule = {
  deviceFingerprint?(): Promise<unknown>
  androidId?(): Promise<unknown>
  rotate?(): Promise<unknown>
}

export type NativeDeviceIdentityOptions = { module: DeviceFingerprintModule | null; packageName: string }
const PACKAGE_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/

const requireDigest = (value: unknown, where: string): string => {
  const fp = typeof value === 'string' ? value.trim().toLowerCase() : ''
  if (!DEVICE_FP_PATTERN.test(fp)) throw new DeviceIdentityError('invalid-device-id', `${where} 不是 64 位小写十六进制摘要：拒绝当作设备身份`)
  if (isConstantDeviceFp(fp)) throw new DeviceIdentityError('invalid-device-id', `${where} 是常量摘要：拒绝当作设备身份`)
  return fp
}

const identityOf = (digest: string): DeviceIdentity =>
  makeDeviceIdentity({ deviceId: digest, source: 'platform-keystore', scope: 'app-install' })

const identityOfPluginShape = (raw: unknown): DeviceIdentity => {
  assertNoCrossPlatformFingerprint(raw, 'deviceFingerprint')
  const read = interpretFingerprint(raw)
  if (!read.available) throw new DeviceIdentityError('blocked', `原生指纹不可用（${read.reason}）：按「没有指纹」处理`)
  return identityOf(read.fp)
}

export const createNativeDeviceIdentityPort = (options: NativeDeviceIdentityOptions): DeviceIdentityPort => {
  const module = options.module
  const capability = (): Capability => {
    if (module === null) return capabilityBlocked('missing-bridge', '没有注入 DeviceFingerprint 原生模块：取不到稳定设备身份')
    if (!PACKAGE_NAME_PATTERN.test(options.packageName.trim())) return capabilityBlocked('missing-bridge', '没有注入合法包名（config/appIdentity.json 的 applicationId）')
    if (typeof module.deviceFingerprint !== 'function' && typeof module.androidId !== 'function') {
      return capabilityBlocked('missing-bridge', '原生模块既没有 deviceFingerprint() 也没有 androidId()')
    }
    return capabilityAvailable('指纹来源：Settings.Secure.ANDROID_ID + 包名（sha256，64 位小写十六进制）')
  }

  return createDeviceIdentityPortCore({
    capability,
    async read(): Promise<DeviceIdentity> {
      if (module === null) throw new DeviceIdentityError('blocked', '没有注入 DeviceFingerprint 原生模块')
      const pkg = options.packageName.trim()
      if (!PACKAGE_NAME_PATTERN.test(pkg)) throw new DeviceIdentityError('blocked', `包名不合法或缺失（${pkg || '空串'}）`)
      const found: { where: string; digest: string }[] = []
      if (typeof module.deviceFingerprint === 'function') {
        found.push({ where: '原生 deviceFingerprint()', digest: identityOfPluginShape(await module.deviceFingerprint()).deviceId })
      }
      if (typeof module.androidId === 'function') {
        const raw = await module.androidId()
        const id = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
        if (!id) throw new DeviceIdentityError('blocked', '系统没给 ANDROID_ID（android_id_missing）')
        if (id === ANDROID_ID_PLACEHOLDER) throw new DeviceIdentityError('blocked', 'ANDROID_ID 是常量占位值（android_id_placeholder）')
        found.push({ where: 'TS 侧 sha256(ANDROID_ID + 包名)', digest: identityOf(requireDigest(javaDeviceFingerprint(id, pkg), 'TS 侧算出的摘要')).deviceId })
      }
      if (found.length === 0) throw new DeviceIdentityError('blocked', '原生模块没有提供任何可用来源')
      const first = found[0]
      for (const item of found) {
        if (item.digest !== first.digest) {
          throw new DeviceIdentityError('invalid-device-id', `两条来源的摘要不一致（${first.where} ≠ ${item.where}）：算法漂移`)
        }
      }
      return identityOf(first.digest)
    },
    async rotate(): Promise<DeviceIdentity> {
      if (module === null) throw new DeviceIdentityError('blocked', '没有注入 DeviceFingerprint 原生模块')
      if (module.rotate === undefined) throw new DeviceIdentityError('blocked', '设备指纹由系统 ANDROID_ID 派生，客户端无法重置')
      const raw = await module.rotate()
      return typeof raw === 'string' ? identityOf(requireDigest(raw, '原生 rotate()')) : identityOfPluginShape(raw)
    },
  })
}
