// P3-g 测试用 CryptoPort：只用 node:crypto，独立于 src 里的 WebCrypto 适配器（两套实现互相对账）。
import { createCipheriv, createDecipheriv, createHash, pbkdf2, randomBytes } from 'node:crypto'

const u8 = (buf) => new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)

/** pbkdf2 同参数结果缓存：只加速测试里的重复派生（口令/盐/迭代相同则结果必然相同）。 */
const kdfCache = new Map()

export const createNodePort = ({ cacheKdf = true } = {}) => ({
  getRandomBytes: (length) => u8(randomBytes(length)),
  pbkdf2Sha256: (passphrase, salt, iterations, length) => {
    const key = `${Buffer.from(passphrase).toString('hex')}|${Buffer.from(salt).toString('hex')}|${iterations}|${length}`
    if (cacheKdf && kdfCache.has(key)) {
      return Promise.resolve(kdfCache.get(key).slice())
    }
    return new Promise((resolve, reject) => {
      pbkdf2(passphrase, salt, iterations, length, 'sha256', (error, derived) => {
        if (error) {
          reject(error)
          return
        }
        const out = u8(derived)
        if (cacheKdf) {
          kdfCache.set(key, out.slice())
        }
        resolve(out)
      })
    })
  },
  aesGcmEncrypt: async (key, nonce, plain, aad) => {
    const cipher = createCipheriv('aes-256-gcm', key, nonce)
    cipher.setAAD(aad)
    const body = Buffer.concat([cipher.update(plain), cipher.final()])
    return u8(Buffer.concat([body, cipher.getAuthTag()]))
  },
  aesGcmDecrypt: async (key, nonce, data, aad) => {
    const decipher = createDecipheriv('aes-256-gcm', key, nonce)
    decipher.setAAD(aad)
    decipher.setAuthTag(data.subarray(data.length - 16))
    return u8(Buffer.concat([decipher.update(data.subarray(0, data.length - 16)), decipher.final()]))
  },
  sha256: async (data) => u8(createHash('sha256').update(data).digest()),
})

/** 确定性「随机」：按调用顺序吐出 0x01,0x02,... 的递增字节流（只给已知答案测试用）。 */
export const createDeterministicPort = (base = createNodePort()) => {
  let counter = 0
  return {
    ...base,
    getRandomBytes: (length) => {
      const out = new Uint8Array(length)
      for (let i = 0; i < length; i += 1) {
        counter = (counter + 1) & 0xff
        out[i] = counter
      }
      return out
    },
  }
}
