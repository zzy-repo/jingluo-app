/** Native SecureStorePort adapter (expo-secure-store): fail-closed on missing bridge, lockscreen, or >2048B values. */
import { expoSecureStoreModule } from '@jingluo/infrastructure/security/native'
import { SecureStoreError, assertSecureKey, assertSecureValue, classifyStorageFault, type SecureStorePort } from '@jingluo/contracts/security'

export const NATIVE_SECURE_VALUE_MAX_BYTES = 2048
export const NATIVE_KEYCHAIN_ACCESSIBLE_VALUES = [
  'WHEN_UNLOCKED_THIS_DEVICE_ONLY', 'AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY', 'WHEN_PASSCODE_SET_THIS_DEVICE_ONLY',
] as const
export type NativeKeychainAccessible = (typeof NATIVE_KEYCHAIN_ACCESSIBLE_VALUES)[number]
export const DEFAULT_KEYCHAIN_ACCESSIBLE: NativeKeychainAccessible = 'WHEN_UNLOCKED_THIS_DEVICE_ONLY'
const SECURE_KEY_SHAPE = /^[A-Za-z0-9._-]+$/

/**
 * Android Keystore cipher/key invalidation patterns observed after Huawei Phone Clone, OS backup restore,
 * or biometric/lockscreen credential reset where old SharedPreferences ciphertext can no longer be decrypted.
 */
const KEYSTORE_CORRUPT_SLOT_PATTERN =
  /AEADBadTagException|BadPaddingException|KeyPermanentlyInvalidatedException|UnrecoverableKeyException|InvalidKeyException|IllegalBlockSizeException|Could not decrypt|decrypt(?:ion)? failed|KeyStoreException/i

const isCorruptKeystoreSlotError = (error: unknown): boolean => {
  if (error instanceof SecureStoreError) return error.kind === 'corrupt'
  const name = typeof (error as { readonly name?: unknown } | null)?.name === 'string'
    ? String((error as { readonly name: string }).name)
    : ''
  if (name === 'SecurityError' || name === 'NotAllowedError') return false
  const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
  return KEYSTORE_CORRUPT_SLOT_PATTERN.test(message)
}

export type NativeSecureStoreCall = { keychainAccessible?: NativeKeychainAccessible; keychainService?: string; requireAuthentication?: boolean }
export type NativeSecureStoreModule = {
  getItemAsync(key: string, options?: NativeSecureStoreCall): Promise<string | null>
  setItemAsync(key: string, value: string, options?: NativeSecureStoreCall): Promise<void>
  deleteItemAsync(key: string, options?: NativeSecureStoreCall): Promise<void>
  isAvailableAsync?(): Promise<boolean>
}
export type NativeSecureStoreOptions = {
  module?: NativeSecureStoreModule | null; prefix?: string; maxValueBytes?: number
  keychainAccessible?: NativeKeychainAccessible; keychainService?: string; listKeys?: () => Promise<string[]>
}

export class SecureValueTooLargeError extends TypeError {
  readonly bytes: number
  readonly limit: number
  constructor(bytes: number, limit: number) {
    super(`secure value is ${bytes} bytes, over the ${limit}-byte single-value limit (split it; this port never truncates)`)
    this.name = 'SecureValueTooLargeError'
    this.bytes = bytes
    this.limit = limit
  }
}

const defaultModule = expoSecureStoreModule as NativeSecureStoreModule

export const createNativeSecureStore = (options: NativeSecureStoreOptions = {}): SecureStorePort => {
  const prefix = options.prefix ?? 'jingluo.secure'
  const maxValueBytes = options.maxValueBytes ?? NATIVE_SECURE_VALUE_MAX_BYTES
  if (!SECURE_KEY_SHAPE.test(prefix)) throw new TypeError(`secure store prefix must match ${SECURE_KEY_SHAPE.source}: ${prefix}`)
  if (!Number.isInteger(maxValueBytes) || maxValueBytes < 1) throw new TypeError(`maxValueBytes must be a positive integer, got ${String(maxValueBytes)}`)
  const accessible = options.keychainAccessible ?? DEFAULT_KEYCHAIN_ACCESSIBLE
  if (typeof accessible !== 'string' || !(NATIVE_KEYCHAIN_ACCESSIBLE_VALUES as readonly string[]).includes(accessible)) {
    throw new TypeError(`keychainAccessible must be one of ${NATIVE_KEYCHAIN_ACCESSIBLE_VALUES.join(' / ')} (device-only values only)`)
  }
  const native = options.module === undefined ? defaultModule : options.module
  const nativeCall: NativeSecureStoreCall = {
    keychainAccessible: accessible,
    ...(options.keychainService === undefined ? {} : { keychainService: options.keychainService }),
  }
  let tail: Promise<unknown> = Promise.resolve()
  const enqueue = <T>(task: () => Promise<T>): Promise<T> => {
    const result = tail.then(task)
    tail = result.catch(() => undefined)
    return result
  }
  const composeKey = (key: string): string => {
    const name = `${prefix}.${key}`
    if (!SECURE_KEY_SHAPE.test(name)) throw new TypeError(`secure store key "${key}" does not compose to a valid SecureStore name`)
    return name
  }
  const guarded = async <T>(what: string, task: (mod: NativeSecureStoreModule) => Promise<T>): Promise<T> => {
    if (native === null) throw new SecureStoreError('unavailable', `secure store module is not installed (cannot ${what})`)
    if (typeof native.isAvailableAsync === 'function') {
      let usable = false
      try { usable = await native.isAvailableAsync() } catch (error) { throw classifyStorageFault(error) }
      if (!usable) throw new SecureStoreError('unavailable', 'Keystore is not available on this device (emulator without hardware keystore, or device still locked)')
    }
    try {
      return await task(native)
    } catch (error) {
      if (what === 'read' && isCorruptKeystoreSlotError(error)) {
        throw new SecureStoreError('corrupt', 'secure storage entry corrupted after keystore change', error)
      }
      throw classifyStorageFault(error)
    }
  }

  return {
    get: (key) => { const composite = composeKey(assertSecureKey(key)); return enqueue(() => guarded('read', (m) => m.getItemAsync(composite, nativeCall))) },
    set: async (key, value) => {
      const composite = composeKey(assertSecureKey(key))
      const text = assertSecureValue(value)
      const bytes = new TextEncoder().encode(text).byteLength
      if (bytes > maxValueBytes) throw new SecureValueTooLargeError(bytes, maxValueBytes)
      await enqueue(() => guarded('write', async (m) => {
        try {
          await m.setItemAsync(composite, text, nativeCall)
        } catch (error) {
          if (!isCorruptKeystoreSlotError(error)) throw error
          // Clear unrecoverable cloned/invalidated Keystore entry and re-establish a fresh key slot.
          await m.deleteItemAsync(composite, nativeCall).catch(() => undefined)
          await m.setItemAsync(composite, text, nativeCall)
        }
      }))
    },
    remove: async (key) => { const composite = composeKey(assertSecureKey(key)); await enqueue(() => guarded('delete', (m) => m.deleteItemAsync(composite, nativeCall))) },
    keys: async () => {
      const listKeys = options.listKeys
      if (listKeys === undefined) throw new SecureStoreError('unavailable', 'expo-secure-store cannot enumerate keys; inject listKeys (a write-synchronized index) to use keys()')
      return enqueue(async () => (await listKeys()).filter((k) => typeof k === 'string' && SECURE_KEY_SHAPE.test(`${prefix}.${k}`)).sort())
    },
  }
}
