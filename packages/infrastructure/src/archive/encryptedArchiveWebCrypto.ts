import type { CryptoPort } from './encryptedArchive.js'

/**
 * WebCrypto 适配器：只经 `globalThis.crypto`（getRandomValues / subtle），不引用 window。
 * 能力缺失（旧 WebView 无 subtle、非安全上下文）时在调用时抛错，不在加载时抛，避免拖垮无关页面。
 * WebView 内的真机行为本机无法验证；Node 下的 `globalThis.crypto` 只是同一接口的替身。
 */
const webCrypto = (): Crypto => {
  const c = globalThis.crypto as Crypto | undefined
  if (!c || !c.subtle || typeof c.getRandomValues !== 'function') {
    throw new Error('WebCrypto is not available')
  }
  return c
}

const aesKey = (key: Uint8Array, usage: 'encrypt' | 'decrypt'): Promise<CryptoKey> =>
  webCrypto().subtle.importKey('raw', key as BufferSource, { name: 'AES-GCM' }, false, [usage])

export const createWebCryptoPort = (): CryptoPort => ({
  getRandomBytes: (length) => webCrypto().getRandomValues(new Uint8Array(length)),
  pbkdf2Sha256: async (passphrase, salt, iterations, lengthBytes) => {
    const { subtle } = webCrypto()
    const base = await subtle.importKey('raw', passphrase as BufferSource, 'PBKDF2', false, ['deriveBits'])
    const bits = await subtle.deriveBits(
      { name: 'PBKDF2', hash: 'SHA-256', salt: salt as BufferSource, iterations },
      base,
      lengthBytes * 8
    )
    return new Uint8Array(bits)
  },
  aesGcmEncrypt: async (key, nonce, plain, aad) => {
    const out = await webCrypto().subtle.encrypt(
      { name: 'AES-GCM', iv: nonce as BufferSource, additionalData: aad as BufferSource, tagLength: 128 },
      await aesKey(key, 'encrypt'),
      plain as BufferSource
    )
    return new Uint8Array(out)
  },
  aesGcmDecrypt: async (key, nonce, data, aad) => {
    const out = await webCrypto().subtle.decrypt(
      { name: 'AES-GCM', iv: nonce as BufferSource, additionalData: aad as BufferSource, tagLength: 128 },
      await aesKey(key, 'decrypt'),
      data as BufferSource
    )
    return new Uint8Array(out)
  },
  sha256: async (data) => new Uint8Array(await webCrypto().subtle.digest('SHA-256', data as BufferSource)),
})
