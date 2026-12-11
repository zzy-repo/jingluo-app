// P3-g 独立参考实现：直接按 README 的字段表用 node:crypto 手工拼字节，不 import 任何 src。
// 用来对账 src 实现（防止「实现和测试一起漂移」）。随机数序列与 createDeterministicPort 一致：
// CEK(32) = 01..20，salt(16) = 21..30，wrapNonce(12) = 31..3c，contentNonce(12) = 3d..48。
import { createCipheriv, createHash, pbkdf2Sync } from 'node:crypto'

const seq = (start, length) => Buffer.from(Array.from({ length }, (_, i) => (start + i) & 0xff))

export const referenceEncrypt = (plain, passphrase, iterations) => {
  const cek = seq(1, 32)
  const salt = seq(33, 16)
  const wrapNonce = seq(49, 12)
  const contentNonce = seq(61, 12)
  const u16 = (n) => Buffer.from([n >>> 8, n & 0xff])
  const u32 = (n) => Buffer.from([n >>> 24, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff])
  const aes = (key, nonce, data, aad) => {
    const c = createCipheriv('aes-256-gcm', key, nonce)
    c.setAAD(aad)
    return Buffer.concat([c.update(data), c.final(), c.getAuthTag()])
  }
  const magic = Buffer.from('JLENCARC', 'ascii')
  const cipherId = Buffer.from([1])
  const contentAad = Buffer.concat([magic, u16(1), cipherId, contentNonce, u32(plain.length)])
  const content = aes(cek, contentNonce, plain, contentAad)
  const kdfParams = Buffer.concat([u32(iterations), salt])
  const headerLen = 12 + 1 + 12 + 4 + 1 + 1 + kdfParams.length + 12 + 48
  const prefix = Buffer.concat([
    magic, u16(1), u16(headerLen), cipherId, contentNonce, u32(plain.length),
    Buffer.from([1, kdfParams.length]), kdfParams, wrapNonce,
  ])
  const kek = pbkdf2Sync(Buffer.from(passphrase.normalize('NFKC'), 'utf8'), salt, iterations, 32, 'sha256')
  const wrapped = aes(kek, wrapNonce, cek, Buffer.concat([prefix, content.subarray(content.length - 16)]))
  return new Uint8Array(Buffer.concat([prefix, wrapped, content]))
}

export const sha256Hex = (bytes) => createHash('sha256').update(bytes).digest('hex')
