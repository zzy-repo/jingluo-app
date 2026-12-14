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

export const NATIVE_SECURE_KEY_INDEX_SLOT = '__jingluo_key_index_v1__'

/**
 * Well-known logical credential keys written across releases (model source API keys, account session index,
 * backup key reference, and install build stamp). Probed when backfilling pre-index SecureStore slots
 * (e.g. isolated recovery workspaces created on vc55/vc56 before write-synchronized indexing).
 */
export const WELL_KNOWN_NATIVE_CREDENTIAL_KEYS: readonly string[] = [
  'jingluo.models.credential.builtin',
  'jingluo.models.credential.thirdparty',
  'jingluo.models.credential.deepseek-official',
  'jingluo.models.credential.ours',
  'jingluo.models.credential.deepseek',
  'jingluo.models.credential.openai',
  'jingluo.models.credential.anthropic',
  'jingluo.backup.keyRef.v1',
  'jingluo.install.lastBuild',
  'jingluo.acct.v1.index',
] as const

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
    ...(options.keychainService === undefined ? {} : { keychainService: keychainServiceOf(options) }),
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

const keychainServiceOf = (options: NativeSecureStoreOptions): string => options.keychainService ?? ''

const sanitizeAccountKeySegment = (raw: string): string => raw.replace(/[^A-Za-z0-9._-]/g, '.')

const expandAccountKeysFromIndexJson = (rawIndex: string | null): string[] => {
  if (typeof rawIndex !== 'string' || rawIndex.trim() === '') return []
  try {
    const parsed: unknown = JSON.parse(rawIndex)
    if (!Array.isArray(parsed)) return []
    const derived: string[] = []
    for (const entry of parsed) {
      if (typeof entry !== 'string' || entry.trim() === '') continue
      const safeId = sanitizeAccountKeySegment(entry.trim())
      if (safeId.length === 0) continue
      derived.push(`jingluo.acct.v1.session.${safeId}`)
      derived.push(`jingluo.acct.v1.modelkey.${safeId}`)
    }
    return derived
  } catch {
    return []
  }
}

export type IndexedNativeSecureStoreOptions = Omit<NativeSecureStoreOptions, 'listKeys'> & {
  /**
   * When true (default in production boot), gracefully falls back to an in-memory session map if
   * hardware Android Keystore is unavailable or permanently broken (e.g. HarmonyOS container / Phone Clone),
   * preventing `SecureStoreError` from bricking app startup.
   */
  readonly memoryFallbackOnHardwareFault?: boolean
  readonly onDegraded?: (reason: string) => void
}

const isRecoverableHardwareFault = (error: unknown): boolean =>
  (error instanceof SecureStoreError && (error.kind === 'unavailable' || error.kind === 'corrupt')) ||
  isCorruptKeystoreSlotError(error)

/**
 * Production wrapper around `createNativeSecureStore` providing:
 *   1. Write-synchronized persistent key index (`__jingluo_key_index_v1__`) so `.keys()` always works
 *      for `mergeIsolatedWorkspaceIntoPrimary` and Settings key reset;
 *   2. Automatic backfill probing of `WELL_KNOWN_NATIVE_CREDENTIAL_KEYS` + dynamic `jingluo.acct.v1.*`
 *      account keys written by earlier builds (vc55/vc56) that lacked a key index;
 *   3. Optional in-memory fallback when Android Keystore hardware is unavailable in containers/clones.
 */
export const createIndexedNativeSecureStore = (
  options: IndexedNativeSecureStoreOptions = {},
): SecureStorePort => {
  const { memoryFallbackOnHardwareFault = true, onDegraded, ...baseOptions } = options
  const prefix = baseOptions.prefix ?? 'jingluo.secure'
  const maxValueBytes = baseOptions.maxValueBytes ?? NATIVE_SECURE_VALUE_MAX_BYTES
  const fallbackMemory = new Map<string, string>()
  const knownIndex = new Set<string>()
  let degradedReported = false

  const reportDegradedOnce = (reason: string): void => {
    if (degradedReported) return
    degradedReported = true
    onDegraded?.(reason)
  }

  let base!: SecureStorePort

  const readPersistedIndex = async (): Promise<string[]> => {
    try {
      const raw = await base.get(NATIVE_SECURE_KEY_INDEX_SLOT)
      if (typeof raw !== 'string' || raw.trim() === '') return []
      const parsed: unknown = JSON.parse(raw)
      if (!Array.isArray(parsed)) return []
      return parsed.filter(
        (item): item is string =>
          typeof item === 'string' &&
          item.length > 0 &&
          item !== NATIVE_SECURE_KEY_INDEX_SLOT &&
          SECURE_KEY_SHAPE.test(`${prefix}.${item}`),
      )
    } catch {
      return []
    }
  }

  const persistIndexBestEffort = async (): Promise<void> => {
    const entries = [...knownIndex].filter((k) => k !== NATIVE_SECURE_KEY_INDEX_SLOT).sort()
    let serialized = JSON.stringify(entries)
    while (entries.length > 0 && new TextEncoder().encode(serialized).byteLength > maxValueBytes) {
      entries.shift()
      serialized = JSON.stringify(entries)
    }
    try {
      await base.set(NATIVE_SECURE_KEY_INDEX_SLOT, serialized)
    } catch {
      // Index persistence is advisory and must never fail a primary credential write.
    }
  }

  const safeReadDirect = async (key: string): Promise<string | null> => {
    try {
      return await base.get(key)
    } catch (error) {
      if (memoryFallbackOnHardwareFault && isRecoverableHardwareFault(error)) {
        reportDegradedOnce('secureStoreHardwareFallback')
        return fallbackMemory.get(key) ?? null
      }
      throw error
    }
  }

  const enumerateAllKeys = async (): Promise<string[]> => {
    const persisted = await readPersistedIndex()
    for (const k of persisted) knownIndex.add(k)
    for (const k of fallbackMemory.keys()) {
      if (k !== NATIVE_SECURE_KEY_INDEX_SLOT) knownIndex.add(k)
    }

    // Backfill well-known static keys written by pre-index builds (vc55/vc56).
    for (const candidate of WELL_KNOWN_NATIVE_CREDENTIAL_KEYS) {
      if (knownIndex.has(candidate)) continue
      const val = await safeReadDirect(candidate).catch(() => null)
      if (val !== null) {
        knownIndex.add(candidate)
      }
    }

    // Dynamically expand account session & modelKey slots from `jingluo.acct.v1.index` if present.
    const rawAcctIndex = await safeReadDirect('jingluo.acct.v1.index').catch(() => null)
    for (const acctKey of expandAccountKeysFromIndexJson(rawAcctIndex)) {
      if (knownIndex.has(acctKey)) continue
      const val = await safeReadDirect(acctKey).catch(() => null)
      if (val !== null) {
        knownIndex.add(acctKey)
      }
    }

    return [...knownIndex].filter((k) => k !== NATIVE_SECURE_KEY_INDEX_SLOT).sort()
  }

  base = createNativeSecureStore({
    ...baseOptions,
    listKeys: enumerateAllKeys,
  })

  return {
    get: async (key) => {
      const validKey = assertSecureKey(key)
      try {
        const val = await base.get(validKey)
        if (val !== null && validKey !== NATIVE_SECURE_KEY_INDEX_SLOT) {
          knownIndex.add(validKey)
        }
        return val ?? (fallbackMemory.get(validKey) ?? null)
      } catch (error) {
        if (memoryFallbackOnHardwareFault && isRecoverableHardwareFault(error)) {
          reportDegradedOnce('secureStoreHardwareFallback')
          return fallbackMemory.get(validKey) ?? null
        }
        throw error
      }
    },
    set: async (key, value) => {
      const validKey = assertSecureKey(key)
      const validVal = assertSecureValue(value)
      const bytes = new TextEncoder().encode(validVal).byteLength
      if (bytes > maxValueBytes) throw new SecureValueTooLargeError(bytes, maxValueBytes)
      try {
        const persisted = await readPersistedIndex()
        for (const k of persisted) knownIndex.add(k)
        await base.set(validKey, validVal)
        fallbackMemory.delete(validKey)
        if (validKey !== NATIVE_SECURE_KEY_INDEX_SLOT) {
          knownIndex.add(validKey)
          await persistIndexBestEffort()
        }
      } catch (error) {
        if (memoryFallbackOnHardwareFault && isRecoverableHardwareFault(error)) {
          reportDegradedOnce('secureStoreHardwareFallback')
          fallbackMemory.set(validKey, validVal)
          if (validKey !== NATIVE_SECURE_KEY_INDEX_SLOT) {
            knownIndex.add(validKey)
          }
          return
        }
        throw error
      }
    },
    remove: async (key) => {
      const validKey = assertSecureKey(key)
      fallbackMemory.delete(validKey)
      try {
        const persisted = await readPersistedIndex()
        for (const k of persisted) knownIndex.add(k)
        await base.remove(validKey)
      } catch (error) {
        if (!(memoryFallbackOnHardwareFault && isRecoverableHardwareFault(error))) {
          throw error
        }
        reportDegradedOnce('secureStoreHardwareFallback')
      }
      if (knownIndex.delete(validKey)) {
        await persistIndexBestEffort()
      }
    },
    keys: () => enumerateAllKeys(),
  }
}
