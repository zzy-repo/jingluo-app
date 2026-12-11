/**
 * 统一安全会话存储（基于 `SecureKvPort`）。
 *
 * 设计要点：
 * 1. 纯 ESNext `utf8ByteLength` 校验写入字节上限（默认 2048 字节，兼容 iOS Keychain / Android Keystore
 *    及 Expo SecureStore 的单条值大小约束），避免按 UTF-16 `.length` 误判多字节 CJK / Emoji。
 * 2. `token` 槽（`jingluo:acct:v1:session:<id>`）与 `modelKey` 槽（`jingluo:acct:v1:modelkey:<id>`）
 *    分键存放；`dropSession(id)` 只删会话键与索引，不触碰模型 Key 与其他账号。
 * 3. `writeSession` 按 LRU 将最近活跃账号移至索引末尾。
 */
import type { SecureKvPort, SessionStorePort } from '../ports.js'
import type { StoredSession } from '../types.js'

export const DEFAULT_MAX_SESSION_BYTES = 2048

const SESSION_INDEX_KEY = 'jingluo:acct:v1:index'
const sessionKeyFor = (accountId: string): string => `jingluo:acct:v1:session:${accountId}`
const modelKeyFor = (accountId: string): string => `jingluo:acct:v1:modelkey:${accountId}`

export const utf8ByteLength = (input: string): number => {
  let bytes = 0
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i)
    if (code <= 0x7f) {
      bytes += 1
    } else if (code <= 0x7ff) {
      bytes += 2
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < input.length) {
      const next = input.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4
        i += 1
      } else {
        bytes += 3
      }
    } else {
      bytes += 3
    }
  }
  return bytes
}

export class SessionPayloadTooLargeError extends Error {
  readonly byteLength: number
  readonly maxPayloadBytes: number

  constructor(byteLength: number, maxPayloadBytes: number) {
    super(`Session payload size (${byteLength} bytes) exceeds limit (${maxPayloadBytes} bytes)`)
    this.name = 'SessionPayloadTooLargeError'
    this.byteLength = byteLength
    this.maxPayloadBytes = maxPayloadBytes
  }
}

export interface SecureSessionStoreOptions {
  readonly maxPayloadBytes?: number
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null

const parseStoredSession = (raw: string): StoredSession | null => {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!isRecord(parsed) || !isRecord(parsed.identity) || !isRecord(parsed.token)) {
    return null
  }
  const { identity, token } = parsed
  if (
    typeof identity.accountId !== 'string' ||
    typeof identity.email !== 'string' ||
    typeof identity.displayName !== 'string' ||
    typeof token.accessToken !== 'string' ||
    (token.refreshToken !== null && typeof token.refreshToken !== 'string') ||
    typeof token.expiresAtMs !== 'number'
  ) {
    return null
  }
  return {
    identity: {
      accountId: identity.accountId,
      email: identity.email,
      displayName: identity.displayName,
    },
    token: {
      accessToken: token.accessToken,
      refreshToken: token.refreshToken,
      expiresAtMs: token.expiresAtMs,
    },
  }
}

const parseAccountIndex = (raw: string | null): string[] => {
  if (raw === null) {
    return []
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return []
  }
  if (!Array.isArray(parsed)) {
    return []
  }
  const seen = new Set<string>()
  const result: string[] = []
  for (const item of parsed) {
    if (typeof item === 'string' && item.length > 0 && !seen.has(item)) {
      seen.add(item)
      result.push(item)
    }
  }
  return result
}

const assertWithinLimit = (serialized: string, maxPayloadBytes: number): void => {
  const byteLength = utf8ByteLength(serialized)
  if (byteLength > maxPayloadBytes) {
    throw new SessionPayloadTooLargeError(byteLength, maxPayloadBytes)
  }
}

export const createSecureSessionStore = (
  kv: SecureKvPort,
  opts?: SecureSessionStoreOptions,
): SessionStorePort => {
  const maxPayloadBytes = opts?.maxPayloadBytes ?? DEFAULT_MAX_SESSION_BYTES

  const readIndex = async (): Promise<string[]> => parseAccountIndex(await kv.get(SESSION_INDEX_KEY))

  return {
    async readSession(accountId: string): Promise<StoredSession | null> {
      const raw = await kv.get(sessionKeyFor(accountId))
      if (raw === null) {
        return null
      }
      return parseStoredSession(raw)
    },

    async writeSession(session: StoredSession): Promise<void> {
      const serialized = JSON.stringify(session)
      assertWithinLimit(serialized, maxPayloadBytes)

      const accountId = session.identity.accountId
      const existing = await readIndex()
      const nextIndex = [...existing.filter((id) => id !== accountId), accountId]
      const serializedIndex = JSON.stringify(nextIndex)
      assertWithinLimit(serializedIndex, maxPayloadBytes)

      await kv.set(sessionKeyFor(accountId), serialized)
      await kv.set(SESSION_INDEX_KEY, serializedIndex)
    },

    async dropSession(accountId: string): Promise<void> {
      await kv.remove(sessionKeyFor(accountId))
      const existing = await readIndex()
      const nextIndex = existing.filter((id) => id !== accountId)
      if (nextIndex.length === 0) {
        await kv.remove(SESSION_INDEX_KEY)
      } else {
        await kv.set(SESSION_INDEX_KEY, JSON.stringify(nextIndex))
      }
    },

    async readModelKey(accountId: string): Promise<string | null> {
      return kv.get(modelKeyFor(accountId))
    },

    async writeModelKey(accountId: string, key: string | null): Promise<void> {
      if (key === null) {
        await kv.remove(modelKeyFor(accountId))
        return
      }
      assertWithinLimit(key, maxPayloadBytes)
      await kv.set(modelKeyFor(accountId), key)
    },

    async listAccountIds(): Promise<readonly string[]> {
      return readIndex()
    },
  }
}
