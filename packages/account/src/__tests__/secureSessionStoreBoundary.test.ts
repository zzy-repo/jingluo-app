import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  SessionPayloadTooLargeError,
  createSecureSessionStore,
  utf8ByteLength,
} from '../store/secureSessionStore.js'
import type { SecureKvPort } from '../ports.js'
import type { StoredSession } from '../types.js'

const memoryKv = (): SecureKvPort & { readonly data: Map<string, string> } => {
  const data = new Map<string, string>()
  return {
    data,
    get: async (key) => data.get(key) ?? null,
    set: async (key, value) => {
      data.set(key, value)
    },
    remove: async (key) => {
      data.delete(key)
    },
  }
}

const sessionWith = (accountId: string, displayName: string): StoredSession => ({
  identity: { accountId, email: 'b@example.com', displayName },
  token: { accessToken: 't', refreshToken: null, expiresAtMs: 1 },
})

/** 用 ASCII 填充把序列化后的 UTF-8 字节数精确调到 target。 */
const sessionOfExactBytes = (accountId: string, head: string, target: number): StoredSession => {
  const base = JSON.stringify(sessionWith(accountId, head))
  const pad = target - utf8ByteLength(base)
  assert.ok(pad >= 0, `head too long for target: ${pad}`)
  const session = sessionWith(accountId, head + 'x'.repeat(pad))
  assert.equal(utf8ByteLength(JSON.stringify(session)), target)
  return session
}

describe('utf8ByteLength boundaries', () => {
  it('matches TextEncoder at every UTF-8 width boundary, for surrogate pairs and lone surrogates', () => {
    const encoder = new TextEncoder()
    const samples = [
      '\u007f', // 1 byte 上界
      '\u0080', // 2 byte 下界
      '\u07ff', // 2 byte 上界
      '\u0800', // 3 byte 下界
      '\uffff', // BMP 上界
      '\ud7ff', // 代理区之前
      '\ue000', // 代理区之后
      '\u{10000}', // 4 byte 下界
      '\u{10ffff}', // 4 byte 上界
      '👨‍👩‍👧', // ZWJ 序列
      'a\u{1f680}b中é',
      '\ud83d', // 孤立高代理（TextEncoder 替换为 U+FFFD = 3 byte）
      '\ude80', // 孤立低代理
      'x\ud83d', // 高代理位于末尾
      '\ud83dx', // 高代理后跟非低代理
    ]
    for (const sample of samples) {
      assert.equal(utf8ByteLength(sample), encoder.encode(sample).length, JSON.stringify(sample))
    }
  })
})

describe('createSecureSessionStore byte limit boundaries', () => {
  it('accepts a payload of exactly 2048 bytes and rejects 2049 bytes without touching KV', async () => {
    const okKv = memoryKv()
    const okStore = createSecureSessionStore(okKv)
    await okStore.writeSession(sessionOfExactBytes('acct-edge', '', 2048))
    assert.ok(okKv.data.has('jingluo:acct:v1:session:acct-edge'))

    const badKv = memoryKv()
    const badStore = createSecureSessionStore(badKv)
    await assert.rejects(
      () => badStore.writeSession(sessionOfExactBytes('acct-edge', '', 2049)),
      (err: unknown) =>
        err instanceof SessionPayloadTooLargeError &&
        err.byteLength === 2049 &&
        err.maxPayloadBytes === 2048,
    )
    assert.equal(badKv.data.size, 0)
    assert.deepEqual(await badStore.listAccountIds(), [])
  })

  it('counts a 4-byte emoji straddling the limit by UTF-8 bytes (UTF-16 length would under-count)', async () => {
    const kv = memoryKv()
    const store = createSecureSessionStore(kv, { maxPayloadBytes: 600 })
    const at599 = sessionOfExactBytes('acct-emoji', 'é', 599)
    await store.writeSession(at599)
    const over = sessionWith('acct-emoji', at599.identity.displayName + '🚀')
    const serialized = JSON.stringify(over)
    assert.equal(utf8ByteLength(serialized), 603)
    assert.ok(serialized.length < 603, 'UTF-16 length must under-count the real byte size')
    await assert.rejects(() => store.writeSession(over), SessionPayloadTooLargeError)
    // 失败写入不得破坏既有会话
    assert.equal((await store.readSession('acct-emoji'))?.identity.displayName, at599.identity.displayName)
  })

  it('rejects an over-limit multi-byte modelKey and leaves the existing key intact', async () => {
    const kv = memoryKv()
    const store = createSecureSessionStore(kv, { maxPayloadBytes: 30 })
    const exact = '中'.repeat(10) // 30 字节，恰好上限
    await store.writeModelKey('A', exact)
    assert.equal(await store.readModelKey('A'), exact)
    await assert.rejects(() => store.writeModelKey('A', exact + 'x'), SessionPayloadTooLargeError)
    assert.equal(await store.readModelKey('A'), exact)
  })

  it('rejects the write when only the account index outgrows the limit, with no partial write', async () => {
    const kv = memoryKv()
    const limit = 200
    const store = createSecureSessionStore(kv, { maxPayloadBytes: limit })
    const ids: string[] = []
    let failedId: string | null = null
    for (let i = 0; i < 40 && failedId === null; i += 1) {
      const id = `acct-${String(i).padStart(2, '0')}`
      const session = sessionWith(id, '')
      assert.ok(utf8ByteLength(JSON.stringify(session)) <= limit, 'session body itself stays within the limit')
      try {
        await store.writeSession(session)
        ids.push(id)
      } catch (err) {
        assert.ok(err instanceof SessionPayloadTooLargeError)
        failedId = id
      }
    }
    assert.ok(failedId !== null, 'index must eventually exceed the limit')
    assert.ok(ids.length > 0)
    // 失败账号既没有会话键，也没有进入索引；既有账号不受影响
    assert.equal(kv.data.has(`jingluo:acct:v1:session:${failedId}`), false)
    assert.deepEqual(await store.listAccountIds(), ids)
    assert.equal(await store.readSession(failedId as string), null)
    assert.equal((await store.readSession(ids[0] as string))?.identity.accountId, ids[0])
  })

  it('reads corrupted or malformed stored payloads back as null instead of throwing', async () => {
    const kv = memoryKv()
    const store = createSecureSessionStore(kv)
    kv.data.set('jingluo:acct:v1:session:bad', '{not json')
    kv.data.set('jingluo:acct:v1:session:shape', JSON.stringify({ identity: {}, token: {} }))
    assert.equal(await store.readSession('bad'), null)
    assert.equal(await store.readSession('shape'), null)
    kv.data.set('jingluo:acct:v1:index', JSON.stringify(['a', 'a', '', 7, 'b']))
    assert.deepEqual(await store.listAccountIds(), ['a', 'b'])
  })
})
