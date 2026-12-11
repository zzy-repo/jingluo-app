/**
 * 加密归档（P3-g）：把现有导出 ZIP 字节封装成「口令 → KEK 包裹随机 CEK → AES-256-GCM 加密内容」的二级信封。
 * 字段表、参数与升级路径见 `src/services/chat/history/README.md` 末尾「加密归档封装格式」
 * （本文件随 Phase 4 归档切片下沉到基础设施包，说明文档留在原处）。
 *
 * 本文件不 import 任何运行时模块，也不直接触碰 crypto / 时钟 / 随机数：全部经调用方注入的 CryptoPort
 * （Web 端用 ./encryptedArchiveWebCrypto.ts，测试用 Node 适配器）。
 */

/** 密码学能力端口。所有字节数组入参都不得被实现修改。 */
export type CryptoPort = {
  /** 密码学安全随机字节。 */
  getRandomBytes(length: number): Uint8Array
  /** PBKDF2-HMAC-SHA256，输出 lengthBytes 字节。 */
  pbkdf2Sha256(
    passphrase: Uint8Array,
    salt: Uint8Array,
    iterations: number,
    lengthBytes: number
  ): Promise<Uint8Array>
  /** AES-256-GCM 加密，返回 密文‖16 字节 tag。 */
  aesGcmEncrypt(
    key: Uint8Array,
    nonce: Uint8Array,
    plain: Uint8Array,
    aad: Uint8Array
  ): Promise<Uint8Array>
  /** AES-256-GCM 解密（入参为 密文‖tag）；认证失败必须 reject。 */
  aesGcmDecrypt(
    key: Uint8Array,
    nonce: Uint8Array,
    data: Uint8Array,
    aad: Uint8Array
  ): Promise<Uint8Array>
  sha256(data: Uint8Array): Promise<Uint8Array>
}

/**
 * 错误类别。口令错误与任何篡改一律是 `wrong-passphrase-or-corrupt`，不向调用方区分（防止成为判别口令的预言机）。
 * `invalid-input` 只用于调用方自己的参数错误（空口令、非字节输入等），不携带归档内容信息。
 */
export type EncryptedArchiveErrorKind =
  | 'wrong-passphrase-or-corrupt'
  | 'unsupported-version'
  | 'weak-params'
  | 'truncated'
  | 'invalid-input'

const MESSAGES: Record<EncryptedArchiveErrorKind, string> = {
  'wrong-passphrase-or-corrupt': 'Encrypted archive: wrong passphrase or corrupted data',
  'unsupported-version': 'Encrypted archive: unsupported format version or algorithm',
  'weak-params': 'Encrypted archive: key-derivation parameters below the minimum',
  truncated: 'Encrypted archive: data is truncated',
  'invalid-input': 'Encrypted archive: invalid input',
}

export class EncryptedArchiveError extends Error {
  readonly kind: EncryptedArchiveErrorKind

  constructor(kind: EncryptedArchiveErrorKind) {
    super(MESSAGES[kind])
    this.name = 'EncryptedArchiveError'
    this.kind = kind
  }
}

const fail = (kind: EncryptedArchiveErrorKind): never => {
  throw new EncryptedArchiveError(kind)
}

/** PBKDF2 迭代次数下限：低于它的头部一律拒绝（防降级）；写入时也强制。 */
export const MIN_PBKDF2_ITERATIONS = 100_000
/** 新归档默认迭代次数（OWASP 2023 对 PBKDF2-HMAC-SHA256 的建议值）。 */
export const DEFAULT_PBKDF2_ITERATIONS = 600_000
/** 上限：恶意头部写巨大迭代次数会把解密变成 DoS，超过即按不支持处理。 */
export const MAX_PBKDF2_ITERATIONS = 10_000_000

const MAGIC = Uint8Array.of(0x4a, 0x4c, 0x45, 0x4e, 0x43, 0x41, 0x52, 0x43) // "JLENCARC"
const HEADER_VERSION = 1
const CIPHER_AES_256_GCM = 1
const KDF_PBKDF2_SHA256 = 1
const KEY_LENGTH = 32
const NONCE_LENGTH = 12
const TAG_LENGTH = 16
const SALT_LENGTH = 16
const WRAPPED_CEK_LENGTH = KEY_LENGTH + TAG_LENGTH
/** 头部偏移：魔数 0 / 版本 8 / 头长 10 / 算法 12 / 内容 nonce 13 / 明文长 25 / KDF 标识 29 / KDF 参数长 30 / KDF 参数 31。 */
const KDF_PARAMS_AT = 31
const MIN_PARAMS = 4 + SALT_LENGTH
const MAX_PARAMS = 4 + 64
/** 头部总长 = 31 + KDF 参数长 + 包裹 nonce(12) + 包裹后的 CEK(48)。 */
const headerLengthFor = (paramsLength: number): number =>
  KDF_PARAMS_AT + paramsLength + NONCE_LENGTH + WRAPPED_CEK_LENGTH

const isBytes = (value: unknown): value is Uint8Array => value instanceof Uint8Array

const concat = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0))
  let at = 0
  for (const part of parts) {
    out.set(part, at)
    at += part.length
  }
  return out
}

const u16 = (value: number): Uint8Array => Uint8Array.of(value >>> 8, value & 0xff)
const u32 = (value: number): Uint8Array =>
  Uint8Array.of(value >>> 24, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff)
const readU16 = (bytes: Uint8Array, at: number): number => (bytes[at] << 8) | bytes[at + 1]
const readU32 = (bytes: Uint8Array, at: number): number =>
  ((bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3]) >>> 0

/** 口令统一 NFKC 归一后按 UTF-8 编码，保证不同平台输入法组合形式不同也能互通。 */
const passphraseBytes = (passphrase: string): Uint8Array =>
  new TextEncoder().encode(passphrase.normalize('NFKC'))

/** 内容 GCM 的 AAD：魔数、头部版本、算法、内容 nonce、明文长度（不含 KDF/包裹部分，轮换不改变它）。 */
const contentAad = (contentNonce: Uint8Array, plainLength: number): Uint8Array =>
  concat(MAGIC, u16(HEADER_VERSION), Uint8Array.of(CIPHER_AES_256_GCM), contentNonce, u32(plainLength))

/** 包裹 GCM 的 AAD：头部除包裹后 CEK 之外的全部字节，再加内容 tag（把包裹与这份内容绑定）。 */
const wrapAad = (prefix: Uint8Array, contentTag: Uint8Array): Uint8Array => concat(prefix, contentTag)

type Header = {
  length: number
  contentNonce: Uint8Array
  plainLength: number
  iterations: number
  salt: Uint8Array
  wrapNonce: Uint8Array
  wrappedCek: Uint8Array
}

const startsWithMagic = (bytes: Uint8Array, count: number): boolean => {
  for (let i = 0; i < count; i += 1) {
    if (bytes[i] !== MAGIC[i]) {
      return false
    }
  }
  return true
}

/** 先结构后密码学：全部校验在昂贵的 KDF 之前完成。 */
const parseHeader = (bytes: Uint8Array): Header => {
  if (!isBytes(bytes)) {
    return fail('invalid-input')
  }
  const n = bytes.length
  if (n < MAGIC.length) {
    // 空输入与魔数前缀视为截断；其余短输入不是本格式
    return fail(startsWithMagic(bytes, n) ? 'truncated' : 'wrong-passphrase-or-corrupt')
  }
  if (!startsWithMagic(bytes, MAGIC.length)) {
    return fail('wrong-passphrase-or-corrupt')
  }
  if (n < 12) {
    return fail('truncated')
  }
  if (readU16(bytes, 8) !== HEADER_VERSION) {
    return fail('unsupported-version')
  }
  const length = readU16(bytes, 10)
  if (length > n) {
    return fail('truncated')
  }
  if (length < headerLengthFor(MIN_PARAMS) || length > headerLengthFor(MAX_PARAMS)) {
    return fail('wrong-passphrase-or-corrupt')
  }
  if (bytes[12] !== CIPHER_AES_256_GCM || bytes[29] !== KDF_PBKDF2_SHA256) {
    return fail('unsupported-version')
  }
  const paramsLength = bytes[30]
  if (paramsLength < MIN_PARAMS || paramsLength > MAX_PARAMS || headerLengthFor(paramsLength) !== length) {
    return fail('wrong-passphrase-or-corrupt')
  }
  const iterations = readU32(bytes, KDF_PARAMS_AT)
  if (iterations < MIN_PBKDF2_ITERATIONS) {
    return fail('weak-params')
  }
  if (iterations > MAX_PBKDF2_ITERATIONS) {
    return fail('unsupported-version')
  }
  const plainLength = readU32(bytes, 25)
  const cipherLength = n - length
  if (cipherLength < plainLength + TAG_LENGTH) {
    return fail('truncated')
  }
  if (cipherLength > plainLength + TAG_LENGTH) {
    return fail('wrong-passphrase-or-corrupt')
  }
  const saltAt = KDF_PARAMS_AT + 4
  const wrapAt = KDF_PARAMS_AT + paramsLength
  return {
    length,
    contentNonce: bytes.slice(13, 25),
    plainLength,
    iterations,
    salt: bytes.slice(saltAt, wrapAt),
    wrapNonce: bytes.slice(wrapAt, wrapAt + NONCE_LENGTH),
    wrappedCek: bytes.slice(length - WRAPPED_CEK_LENGTH, length),
  }
}

/** 加密 / 轮换可选项。iterations 缺省为 DEFAULT_PBKDF2_ITERATIONS，低于下限直接拒绝。 */
export type EncryptOptions = { iterations?: number }

const checkIterations = (value: number | undefined): number => {
  const iterations = value ?? DEFAULT_PBKDF2_ITERATIONS
  if (!Number.isInteger(iterations)) {
    return fail('invalid-input')
  }
  if (iterations < MIN_PBKDF2_ITERATIONS) {
    return fail('weak-params')
  }
  return iterations > MAX_PBKDF2_ITERATIONS ? fail('invalid-input') : iterations
}

/** 写入侧口令：必须是非空字符串（归一后也不能为空）。 */
const newPassphrase = (passphrase: unknown): Uint8Array => {
  if (typeof passphrase !== 'string') {
    return fail('invalid-input')
  }
  const bytes = passphraseBytes(passphrase)
  return bytes.length === 0 ? fail('invalid-input') : bytes
}

/** 头部中「包裹后 CEK 之前」的部分；加密与轮换共用同一个拼装函数，保证布局只有一处。 */
const buildPrefix = (
  contentNonce: Uint8Array,
  plainLength: number,
  iterations: number,
  salt: Uint8Array,
  wrapNonce: Uint8Array
): Uint8Array => {
  const params = concat(u32(iterations), salt)
  return concat(
    MAGIC,
    u16(HEADER_VERSION),
    u16(headerLengthFor(params.length)),
    Uint8Array.of(CIPHER_AES_256_GCM),
    contentNonce,
    u32(plainLength),
    Uint8Array.of(KDF_PBKDF2_SHA256, params.length),
    params,
    wrapNonce
  )
}

const tagOf = (bytes: Uint8Array): Uint8Array => bytes.subarray(bytes.length - TAG_LENGTH)

/** 用口令派生 KEK 包裹 CEK，返回完整头部（前缀 + 包裹后 CEK）。 */
const wrapCek = async (
  cek: Uint8Array,
  pass: Uint8Array,
  iterations: number,
  contentNonce: Uint8Array,
  plainLength: number,
  contentTag: Uint8Array,
  salt: Uint8Array,
  wrapNonce: Uint8Array,
  port: CryptoPort
): Promise<Uint8Array> => {
  const prefix = buildPrefix(contentNonce, plainLength, iterations, salt, wrapNonce)
  const kek = await port.pbkdf2Sha256(pass, salt, iterations, KEY_LENGTH)
  const wrapped = await port.aesGcmEncrypt(kek, wrapNonce, cek, wrapAad(prefix, contentTag))
  return concat(prefix, wrapped)
}

/**
 * 加密：输入是现有导出归档字节（未加密 ZIP），输出是封装后的字节。
 * 随机数取用顺序：CEK(32)、盐(16)、包裹 nonce(12)、内容 nonce(12)。
 */
export const encryptArchive = async (
  plain: Uint8Array,
  passphrase: string,
  port: CryptoPort,
  options: EncryptOptions = {}
): Promise<Uint8Array> => {
  if (!isBytes(plain) || plain.length > 0xffffffff - TAG_LENGTH) {
    return fail('invalid-input')
  }
  const pass = newPassphrase(passphrase)
  const iterations = checkIterations(options.iterations)
  const cek = port.getRandomBytes(KEY_LENGTH)
  const salt = port.getRandomBytes(SALT_LENGTH)
  const wrapNonce = port.getRandomBytes(NONCE_LENGTH)
  const contentNonce = port.getRandomBytes(NONCE_LENGTH)
  const content = await port.aesGcmEncrypt(cek, contentNonce, plain, contentAad(contentNonce, plain.length))
  const tag = tagOf(content)
  const header = await wrapCek(cek, pass, iterations, contentNonce, plain.length, tag, salt, wrapNonce, port)
  return concat(header, content)
}

/** 校验口令并解出 CEK。包裹认证失败（口令错或头部/内容 tag 被改）统一为同一个错误。 */
const unwrapCek = async (bytes: Uint8Array, header: Header, passphrase: unknown, port: CryptoPort) => {
  if (typeof passphrase !== 'string') {
    return fail('invalid-input')
  }
  const pass = passphraseBytes(passphrase)
  if (pass.length === 0) {
    return fail('wrong-passphrase-or-corrupt')
  }
  try {
    const kek = await port.pbkdf2Sha256(pass, header.salt, header.iterations, KEY_LENGTH)
    const prefix = bytes.subarray(0, header.length - WRAPPED_CEK_LENGTH)
    const cek = await port.aesGcmDecrypt(kek, header.wrapNonce, header.wrappedCek, wrapAad(prefix, tagOf(bytes)))
    if (cek.length === KEY_LENGTH) {
      return cek
    }
  } catch {
    // 端口抛出的任何错误（WebCrypto OperationError 等）都不外泄细节
  }
  return fail('wrong-passphrase-or-corrupt')
}

/** 解密：输出可直接交给 importArchive 的原始归档字节。永不返回部分明文。 */
export const decryptArchive = async (
  bytes: Uint8Array,
  passphrase: string,
  port: CryptoPort
): Promise<Uint8Array> => {
  const header = parseHeader(bytes)
  const cek = await unwrapCek(bytes, header, passphrase, port)
  try {
    const content = bytes.subarray(header.length)
    const aad = contentAad(header.contentNonce, header.plainLength)
    const plain = await port.aesGcmDecrypt(cek, header.contentNonce, content, aad)
    if (plain.length === header.plainLength) {
      return plain
    }
  } catch {
    // 同上
  }
  return fail('wrong-passphrase-or-corrupt')
}

/**
 * 轮换口令：旧口令解出 CEK，用新口令（新盐、新 nonce）重新包裹，内容密文段逐字节不变。
 * 包裹认证绑定头部与内容 tag，所以头部或 tag 被改会在这里被发现；内容主体不在这里解密校验。
 * 注意：CEK 不变，持有「旧文件副本 + 旧口令」的人仍能解出内容；需要吊销旧副本时请「解密再重新加密」。
 */
export const rewrapArchive = async (
  bytes: Uint8Array,
  oldPassphrase: string,
  newPassphraseText: string,
  port: CryptoPort,
  options: EncryptOptions = {}
): Promise<Uint8Array> => {
  const header = parseHeader(bytes)
  const pass = newPassphrase(newPassphraseText)
  const iterations = checkIterations(options.iterations)
  const cek = await unwrapCek(bytes, header, oldPassphrase, port)
  const salt = port.getRandomBytes(SALT_LENGTH)
  const wrapNonce = port.getRandomBytes(NONCE_LENGTH)
  const content = bytes.subarray(header.length)
  const newHeader = await wrapCek(
    cek, pass, iterations, header.contentNonce, header.plainLength, tagOf(bytes), salt, wrapNonce, port
  )
  return concat(newHeader, content)
}

/** 仅按魔数判断；与 ZIP 的 `PK` 开头不冲突。不校验其余结构。 */
export const isEncryptedArchive = (bytes: unknown): boolean =>
  isBytes(bytes) && bytes.length >= MAGIC.length && startsWithMagic(bytes, MAGIC.length)

/** 密文段（头部之后）的 SHA-256：轮换前后保持不变，可作为内容身份写进备份清单。 */
export const contentDigest = async (bytes: Uint8Array, port: CryptoPort): Promise<Uint8Array> =>
  port.sha256(bytes.subarray(parseHeader(bytes).length))
