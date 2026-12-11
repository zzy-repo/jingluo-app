import { createBinaryDescriptorWalker } from '../crypto/canonical.js'

export {
  BINARY_MARKER,
  binaryBytesOf,
  binaryDescriptorOf,
  canonicalBytes,
  canonicalJson,
  isBinaryValue,
  utf8,
  webCryptoSha256,
  type BinaryDescriptor,
  type BinaryVisit,
  type BinaryWalkOptions,
  type HashFn,
  type Sha256Fn,
} from '../crypto/canonical.js'

// RN 的 Blob 不支持用 ArrayBufferView 构造。迁移为已解码的原件旁存来源 MIME。
const transportedTypes = new WeakMap<Uint8Array, string>()
export const withTransportedMime = (bytes: Uint8Array, mime?: string): Uint8Array => {
  if (mime) { transportedTypes.set(bytes, mime) }
  return bytes
}

export const binaryTypeOf = (value: unknown): string => {
  if (typeof Blob !== 'undefined' && value instanceof Blob) {
    return typeof value.type === 'string' ? value.type : ''
  }
  return value instanceof Uint8Array ? (transportedTypes.get(value) ?? '') : ''
}

export const withBinaryDescriptors = createBinaryDescriptorWalker(binaryTypeOf)
