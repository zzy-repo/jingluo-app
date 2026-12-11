import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_MAX_SESSION_BYTES,
  SessionPayloadTooLargeError,
  createSecureSessionStore,
  utf8ByteLength,
} from '../store/secureSessionStore.js'
import type { SecureKvPort } from '../ports.js'
import type { StoredSession } from '../types.js'

const createMemoryKv = (): SecureKvPort & { readonly data: Map<string, string> } => {
  const data = new Map<string, string>()
  return {
    data,
    async get(key: string): Promise<string | null> {
      return data.has(key) ? (data.get(key) ?? null) : null
    },
    async set(key: string, value: string): Promise<void> {
      data.set(key, value)
    },
    async remove(key: string): Promise<void> {
      data.delete(key)
    },
  }
}

const makeSession = (accountId: string, displayName = `User ${accountId}`): StoredSession => ({
  identity: {
    accountId,
    email: `${accountId}@example.com`,
    displayName,
  },
  token: {
    accessToken: `access-${accountId}`,
    refreshToken: `refresh-${accountId}`,
    expiresAtMs: 1_700_000_000_000,
  },
})

describe('utf8ByteLength', () => {
  it('computes exact UTF-8 byte lengths for ASCII, 2-byte, 3-byte CJK, and 4-byte emoji surrogate pairs', () => {
    assert.equal(utf8ByteLength(''), 0)
    assert.equal(utf8ByteLength('hello'), 5)
    assert.equal(utf8ByteLength('é'), 2) // U+00E9 -> 2 bytes
    assert.equal(utf8ByteLength('中'), 3) // U+4E2D -> 3 bytes
    assert.equal(utf8ByteLength('你好世界'), 12) // 4 CJK chars -> 12 bytes
    assert.equal(utf8ByteLength('🚀'), 4) // U+1F680 (UTF-16 length 2) -> 4 bytes
    assert.equal(utf8ByteLength('aé中🚀'), 1 + 2 + 3 + 4)
  })
})

describe('createSecureSessionStore', () => {
  it('throws SessionPayloadTooLargeError for CJK displayName whose UTF-16 length < 2048 but UTF-8 bytes > 2048 without writing to KV', async () => {
    const kv = createMemoryKv()
    const store = createSecureSessionStore(kv)

    // 750 CJK chars: 750 UTF-16 code units, 2250 UTF-8 bytes.
    // Total JSON string length is well under 2048, while UTF-8 byte length exceeds 2048.
    const cjkDisplayName = '经'.repeat(750)
    const session = makeSession('acct-cjk', cjkDisplayName)
    const serialized = JSON.stringify(session)

    assert.ok(serialized.length < DEFAULT_MAX_SESSION_BYTES, `expected UTF-16 length < 2048, got ${serialized.length}`)
    assert.ok(utf8ByteLength(serialized) > DEFAULT_MAX_SESSION_BYTES, `expected UTF-8 bytes > 2048, got ${utf8ByteLength(serialized)}`)

    await assert.rejects(
      () => store.writeSession(session),
      (err: unknown) => err instanceof SessionPayloadTooLargeError,
    )

    assert.equal(kv.data.size, 0)
    assert.deepEqual(await store.listAccountIds(), [])
  })

  it('maintains LRU order on writeSession(A) -> writeSession(B) -> writeSession(A)', async () => {
    const kv = createMemoryKv()
    const store = createSecureSessionStore(kv)

    await store.writeSession(makeSession('A'))
    await store.writeSession(makeSession('B'))
    await store.writeSession(makeSession('A'))

    assert.deepEqual(await store.listAccountIds(), ['B', 'A'])
    assert.equal((await store.readSession('A'))?.identity.accountId, 'A')
    assert.equal((await store.readSession('B'))?.identity.accountId, 'B')
  })

  it('dropSession(A) removes A session and index entry without deleting B session or modelKey', async () => {
    const kv = createMemoryKv()
    const store = createSecureSessionStore(kv)

    await store.writeSession(makeSession('A'))
    await store.writeSession(makeSession('B'))
    await store.writeModelKey('A', 'sk-a')
    await store.writeModelKey('B', 'sk-b')

    await store.dropSession('A')

    assert.equal(await store.readSession('A'), null)
    assert.deepEqual(await store.listAccountIds(), ['B'])
    assert.equal((await store.readSession('B'))?.identity.accountId, 'B')
    assert.equal(await store.readModelKey('A'), 'sk-a')
    assert.equal(await store.readModelKey('B'), 'sk-b')
  })
})
