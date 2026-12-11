/** Local-only Responses image policy, CAS reference cache, and wire encoding. No picker URI or provider ID is replayable. */
import type { AttachmentPorts } from '@jingluo/core/assets'

export const MAX_RESPONSES_IMAGE_BYTES = 20 * 1024 ** 2
export const MAX_RESPONSES_ROUND_IMAGE_BYTES = 30 * 1024 ** 2
export const MAX_RESPONSES_IMAGE_EDGE = 2048
export const MAX_RESPONSES_IMAGE_COMPACT_BYTES = 512 * 1024
export const RESPONSES_IMAGE_COMPRESS_QUALITY = 0.82
export const ATTACHMENT_CAS_MAX_ENTRIES = 64
export const ATTACHMENT_CAS_TTL_MS = 2 * 60 * 60 * 1000
export const DEFAULT_ATTACHMENT_CAS_MIN_BYTES = 16 * 1024
export const RESPONSES_IMAGE_UNSUPPORTED = '当前渠道不支持发送图片，请移除图片后再发'
export const RESPONSES_IMAGE_MISSING = '图片原件不可用，请移除该图片或重新选择原件'

export const supportsResponsesImages = (endpoint: {
  readonly protocol?: string
  readonly sourceId?: string
  readonly baseUrl?: string
  readonly model?: string | null
  readonly vision?: boolean
  readonly managed?: boolean
}): boolean => {
  if (endpoint.protocol !== 'openai') return false
  // Generic sources have no per-model metadata. Use narrow host/model pairs, not
  // a claim that a proxy recognizes any model purely because of its name.
  try {
    const url = new URL(endpoint.baseUrl ?? '')
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return false
    const model = endpoint.model?.trim() ?? ''
    if (model === '') return false
    if (endpoint.vision === true) return true
    if (endpoint.managed === true && endpoint.vision === false) return false
    if (!/^\/(?:v1\/?)?$/.test(url.pathname)) return false
    const source = endpoint.sourceId ?? ''
    if (
      (endpoint.managed === true && (source === '' || ['builtin', 'ours'].includes(source))) ||
      // check-consume-api-allow: 保留已下线官方域的纯策略单元回归匹配
      (url.origin === 'https://api.nekoai.com.cn' && ['builtin', 'ours'].includes(source))
    ) {
      // #208: verified specifically against this managed model and /v1/responses.
      return model === 'deepseek-v4.1-flash'
    }
    return url.origin === 'https://api.openai.com' && ['openai', 'thirdparty'].includes(source) &&
      /^gpt-4o(?:-mini)?(?:-\d{4}-\d{2}-\d{2})?$/.test(model)
  } catch {
    return false
  }
}

const matches = (bytes: Uint8Array, offset: number, signature: readonly number[]) =>
  signature.every((byte, i) => bytes[offset + i] === byte)

const hasJpegEoi = (bytes: Uint8Array): boolean => {
  if (matches(bytes, bytes.length - 2, [255, 217])) return true
  // 真机相册/社交应用导出的 JPEG 常在 EOI(0xFFD9) 后附带动态照片、MPF 或零填充尾字节
  for (let i = bytes.length - 3; i >= 4; i -= 1) {
    if (bytes[i] === 255 && bytes[i + 1] === 217) return true
  }
  return false
}

export const isGifBytes = (bytes: Uint8Array): boolean =>
  bytes.length >= 13 &&
  ((bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61))

export const imageMimeOf = (bytes: Uint8Array): string | undefined => {
  if (bytes.length >= 24 && matches(bytes, 0, [137, 80, 78, 71, 13, 10, 26, 10]) &&
      matches(bytes, 8, [0, 0, 0, 13, 73, 72, 68, 82])) return 'image/png'
  if (bytes.length >= 8 && matches(bytes, 0, [255, 216, 255]) && hasJpegEoi(bytes)) return 'image/jpeg'
  if (bytes.length >= 20 && matches(bytes, 0, [82, 73, 70, 70]) &&
      matches(bytes, 8, [87, 69, 66, 80, 86, 80, 56])) return 'image/webp'
  if (isGifBytes(bytes)) return 'image/gif'
  return undefined
}

const u16Le = (bytes: Uint8Array, offset: number): number =>
  (bytes[offset] ?? 0) | ((bytes[offset + 1] ?? 0) << 8)

const u16Be = (bytes: Uint8Array, offset: number): number =>
  ((bytes[offset] ?? 0) << 8) | (bytes[offset + 1] ?? 0)

const u32Be = (bytes: Uint8Array, offset: number): number =>
  (((bytes[offset] ?? 0) << 24) | ((bytes[offset + 1] ?? 0) << 16) |
    ((bytes[offset + 2] ?? 0) << 8) | (bytes[offset + 3] ?? 0)) >>> 0

/** Parse pixel dimensions from PNG/GIF/WebP/JPEG headers without decoding full raster pixels. */
export const imageDimensionsOf = (
  bytes: Uint8Array,
  mimeHint?: string,
): { readonly width: number; readonly height: number } | undefined => {
  const mime = mimeHint ?? imageMimeOf(bytes)
  if (mime === 'image/png' && bytes.length >= 24) {
    const width = u32Be(bytes, 16)
    const height = u32Be(bytes, 20)
    return width > 0 && height > 0 ? { width, height } : undefined
  }
  if (mime === 'image/gif' && bytes.length >= 10) {
    const width = u16Le(bytes, 6)
    const height = u16Le(bytes, 8)
    return width > 0 && height > 0 ? { width, height } : undefined
  }
  if (mime === 'image/webp' && bytes.length >= 30) {
    const chunk = String.fromCharCode(bytes[12] ?? 0, bytes[13] ?? 0, bytes[14] ?? 0, bytes[15] ?? 0)
    if (chunk === 'VP8 ' && bytes.length >= 30) {
      const width = u16Le(bytes, 26) & 0x3fff
      const height = u16Le(bytes, 28) & 0x3fff
      return width > 0 && height > 0 ? { width, height } : undefined
    }
    if (chunk === 'VP8L' && bytes.length >= 25) {
      const b0 = bytes[21] ?? 0
      const b1 = bytes[22] ?? 0
      const b2 = bytes[23] ?? 0
      const b3 = bytes[24] ?? 0
      const bits = b0 | (b1 << 8) | (b2 << 16) | (b3 << 24)
      const width = (bits & 0x3fff) + 1
      const height = ((bits >>> 14) & 0x3fff) + 1
      return width > 0 && height > 0 ? { width, height } : undefined
    }
    if (chunk === 'VP8X' && bytes.length >= 30) {
      const width = 1 + ((bytes[24] ?? 0) | ((bytes[25] ?? 0) << 8) | ((bytes[26] ?? 0) << 16))
      const height = 1 + ((bytes[27] ?? 0) | ((bytes[28] ?? 0) << 8) | ((bytes[29] ?? 0) << 16))
      return width > 0 && height > 0 ? { width, height } : undefined
    }
    return undefined
  }
  if (mime === 'image/jpeg' && bytes.length >= 4) {
    let offset = 2
    while (offset + 4 <= bytes.length) {
      if (bytes[offset] !== 0xff) break
      while (offset < bytes.length && bytes[offset] === 0xff) offset += 1
      if (offset >= bytes.length) break
      const marker = bytes[offset] ?? 0
      offset += 1
      if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue
      if (offset + 2 > bytes.length) break
      const segLen = u16Be(bytes, offset)
      if (segLen < 2 || offset + segLen > bytes.length) break
      const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
      if (isSof && segLen >= 7) {
        const height = u16Be(bytes, offset + 3)
        const width = u16Be(bytes, offset + 5)
        return width > 0 && height > 0 ? { width, height } : undefined
      }
      offset += segLen
    }
  }
  return undefined
}

const base64Alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
const encodeBase64 = (bytes: Uint8Array): string => {
  // 原生 Hermes/Node 若带 Buffer（由 react-native-quick-crypto/Buffer 注入），优先走 C++/native 实现（提速 20x–50x，P7）。
  const MaybeBuffer = (globalThis as { Buffer?: { from(input: Uint8Array): { toString(enc: 'base64'): string } } }).Buffer
  if (MaybeBuffer !== undefined && typeof MaybeBuffer.from === 'function') {
    try {
      return MaybeBuffer.from(bytes).toString('base64')
    } catch {
      // 回落安全分块实现
    }
  }
  const chunks: string[] = []
  let chunk = ''
  for (let i = 0; i < bytes.length; i += 3) {
    const first = bytes[i] ?? 0
    const second = bytes[i + 1] ?? 0
    const third = bytes[i + 2] ?? 0
    chunk += base64Alphabet.charAt(first >> 2) + base64Alphabet.charAt(((first & 3) << 4) | (second >> 4)) +
      (i + 1 < bytes.length ? base64Alphabet.charAt(((second & 15) << 2) | (third >> 6)) : '=') +
      (i + 2 < bytes.length ? base64Alphabet.charAt(third & 63) : '=')
    if (chunk.length === 8192) {
      chunks.push(chunk)
      chunk = ''
    }
  }
  return chunks.join('') + chunk
}

// 受限 Base64 dataUrl LRU（按 sha256 + mime 索引，最多保留 4 张图片），避免多轮对话每轮重读 20MB 原件并重编码。
const IMAGE_BLOCK_LRU_MAX = 4
const imageBlockCache = new Map<string, { readonly block: ResponsesImageBlock; readonly size: number }>()
const setCachedImageBlock = (key: string, value: { readonly block: ResponsesImageBlock; readonly size: number }): void => {
  if (imageBlockCache.has(key)) {
    imageBlockCache.delete(key)
  } else if (imageBlockCache.size >= IMAGE_BLOCK_LRU_MAX) {
    const oldest = imageBlockCache.keys().next().value
    if (oldest !== undefined) imageBlockCache.delete(oldest)
  }
  imageBlockCache.set(key, value)
}

export type AttachmentCasKind = 'image' | 'document'

export type AttachmentCasEntry = {
  readonly sha256: string
  readonly kind: AttachmentCasKind
  readonly mimeType: string
  readonly size: number
  readonly casRef?: string
  readonly uploadedAt: number
}

export type AttachmentCasCache = {
  get(accountScope: string, sha256: string): AttachmentCasEntry | undefined
  set(accountScope: string, entry: Omit<AttachmentCasEntry, 'uploadedAt'> & { readonly uploadedAt?: number }): AttachmentCasEntry
  has(accountScope: string, sha256: string): boolean
  deleteScope(accountScope: string): number
  clear(): void
  size(): number
}

/**
 * 进程内附件 CAS 引用 LRU 登记表（键 `${accountScope}:${sha256}`，TTL 2 小时，上限 64 项）。
 * 面向内置网关的多轮对话中，已上传过的图片与大文档在后续追问轮次可复用摘要元数据，避免重复传数兆 Base64。
 */
export const createAttachmentCasCache = (options: {
  readonly maxEntries?: number
  readonly ttlMs?: number
  readonly now?: () => number
} = {}): AttachmentCasCache => {
  const maxEntries = Math.max(1, Math.floor(options.maxEntries ?? ATTACHMENT_CAS_MAX_ENTRIES))
  const ttlMs = Math.max(1, Math.floor(options.ttlMs ?? ATTACHMENT_CAS_TTL_MS))
  const now = options.now ?? Date.now
  const entries = new Map<string, AttachmentCasEntry>()

  const keyOf = (accountScope: string, sha256: string): string => `${accountScope}:${sha256.toLowerCase()}`

  const pruneExpired = (at: number): void => {
    for (const [key, entry] of entries) {
      if (at - entry.uploadedAt >= ttlMs) {
        entries.delete(key)
      }
    }
  }

  const get = (accountScope: string, sha256: string): AttachmentCasEntry | undefined => {
    if (accountScope.trim() === '' || sha256.trim() === '') return undefined
    const key = keyOf(accountScope, sha256)
    const entry = entries.get(key)
    if (entry === undefined) return undefined
    const current = now()
    if (current - entry.uploadedAt >= ttlMs) {
      entries.delete(key)
      return undefined
    }
    entries.delete(key)
    entries.set(key, entry)
    return entry
  }

  return {
    get,
    set: (accountScope, input) => {
      const current = input.uploadedAt ?? now()
      pruneExpired(current)
      const normalizedSha = input.sha256.toLowerCase()
      const key = keyOf(accountScope, normalizedSha)
      const stored: AttachmentCasEntry = {
        sha256: normalizedSha,
        kind: input.kind,
        mimeType: input.mimeType,
        size: input.size,
        ...(input.casRef === undefined ? {} : { casRef: input.casRef }),
        uploadedAt: current,
      }
      if (entries.has(key)) {
        entries.delete(key)
      } else {
        while (entries.size >= maxEntries) {
          const oldest = entries.keys().next().value
          if (oldest === undefined) break
          entries.delete(oldest)
        }
      }
      entries.set(key, stored)
      return stored
    },
    has: (accountScope, sha256) => get(accountScope, sha256) !== undefined,
    deleteScope: (accountScope) => {
      const prefix = `${accountScope}:`
      let removed = 0
      for (const key of entries.keys()) {
        if (key.startsWith(prefix)) {
          entries.delete(key)
          removed += 1
        }
      }
      return removed
    },
    clear: () => entries.clear(),
    size: () => {
      pruneExpired(now())
      return entries.size
    },
  }
}

export const attachmentCasCache = createAttachmentCasCache()

export const registerUploadedAttachmentCas = (
  accountScope: string,
  entry: Omit<AttachmentCasEntry, 'uploadedAt'> & { readonly uploadedAt?: number },
  cache: AttachmentCasCache = attachmentCasCache,
): AttachmentCasEntry => cache.set(accountScope, entry)

export const lookupUploadedAttachmentCas = (
  accountScope: string,
  sha256: string,
  cache: AttachmentCasCache = attachmentCasCache,
): AttachmentCasEntry | undefined => cache.get(accountScope, sha256)

export type BinaryGzipPayload = {
  readonly body: Uint8Array
  readonly compressed: boolean
  readonly contentEncoding?: 'gzip'
  readonly rawBytes: number
}

/** 将二进制或文本载荷优先压为 Gzip Uint8Array（宿主不支持 CompressionStream 时原样回退明文字节）。 */
export const compressGzipPayload = async (input: Uint8Array | string): Promise<BinaryGzipPayload> => {
  const raw = typeof input === 'string' ? new TextEncoder().encode(input) : input
  const StreamCtor = (globalThis as { CompressionStream?: typeof CompressionStream }).CompressionStream
  if (typeof StreamCtor === 'function') {
    try {
      const cs = new StreamCtor('gzip')
      const writer = cs.writable.getWriter()
      const writePromise = writer.write(new Uint8Array(raw)).then(() => writer.close())
      const reader = cs.readable.getReader()
      const chunks: Uint8Array[] = []
      let total = 0
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (value !== undefined) {
          chunks.push(value)
          total += value.byteLength
        }
      }
      await writePromise
      const out = new Uint8Array(total)
      let offset = 0
      for (const chunk of chunks) {
        out.set(chunk, offset)
        offset += chunk.byteLength
      }
      return { body: out, compressed: true, contentEncoding: 'gzip', rawBytes: raw.byteLength }
    } catch {
      // 回退未压缩二进制载荷
    }
  }
  return { body: raw, compressed: false, rawBytes: raw.byteLength }
}

/** 构造面向网关的 CAS/二进制载荷（支持可选 Gzip 压缩透传）。 */
export const buildAttachmentCasPayload = async (input: {
  readonly accountScope: string
  readonly sha256: string
  readonly mimeType: string
  readonly size: number
  readonly kind: AttachmentCasKind
  readonly bytes?: Uint8Array
  readonly gzip?: boolean
  readonly casCache?: AttachmentCasCache
}): Promise<{
  readonly headers: Record<string, string>
  readonly body: Uint8Array
  readonly casReused: boolean
  readonly compressed: boolean
}> => {
  const cache = input.casCache ?? attachmentCasCache
  const hit = cache.get(input.accountScope, input.sha256)
  if (hit !== undefined) {
    const metaPayload = JSON.stringify({
      cas: {
        sha256: hit.sha256,
        mimeType: hit.mimeType,
        size: hit.size,
        kind: hit.kind,
        ...(hit.casRef === undefined ? {} : { casRef: hit.casRef }),
      },
    })
    const packed = input.gzip === true
      ? await compressGzipPayload(metaPayload)
      : { body: new TextEncoder().encode(metaPayload), compressed: false }
    return {
      headers: {
        'Content-Type': 'application/json',
        'X-Attachment-Sha256': hit.sha256,
        'X-Attachment-Cas-Reuse': '1',
        ...(packed.compressed ? { 'Content-Encoding': 'gzip' } : {}),
      },
      body: packed.body,
      casReused: true,
      compressed: packed.compressed,
    }
  }
  const raw = input.bytes ?? new Uint8Array(0)
  const packed = input.gzip === true ? await compressGzipPayload(raw) : { body: raw, compressed: false }
  return {
    headers: {
      'Content-Type': input.mimeType || 'application/octet-stream',
      'X-Attachment-Sha256': input.sha256.toLowerCase(),
      ...(packed.compressed ? { 'Content-Encoding': 'gzip' } : {}),
    },
    body: packed.body,
    casReused: false,
    compressed: packed.compressed,
  }
}

export type LocalImageReader = Pick<AttachmentPorts, 'readMeta' | 'readOriginal'>
export type ResponsesImageBlock = {
  readonly type: 'input_image'
  readonly image_url: string
  readonly detail: 'auto'
  readonly sha256?: string
  readonly cas_reused?: boolean
}
export type ImageReference = { readonly id: string; readonly serverId?: string | null; readonly mimeType?: string }
export type UploadAttachmentCasInput = {
  readonly sha256: string
  readonly mimeType: string
  readonly size: number
  readonly bytes: Uint8Array
  readonly kind: AttachmentCasKind
}
export type UploadAttachmentCas = (input: UploadAttachmentCasInput) => Promise<string | null>
export type ReadResponsesImageOptions = {
  readonly accountScope?: string
  readonly reuseCas?: boolean
  readonly casCache?: AttachmentCasCache
  readonly uploadCas?: UploadAttachmentCas
  readonly casMinBytes?: number
}

const resolveDefaultCasMinBytes = (): number => {
  const raw = typeof process !== 'undefined' ? process.env?.EXPO_PUBLIC_ATTACHMENT_CAS_MIN_BYTES : undefined
  if (typeof raw === 'string' && raw.trim() !== '') {
    const parsed = Number(raw.trim())
    if (Number.isFinite(parsed) && parsed >= 0) return Math.floor(parsed)
  }
  return DEFAULT_ATTACHMENT_CAS_MIN_BYTES
}

export const LOCAL_RESPONSES_IMAGE_ID = /^att:[a-f0-9]{64}$/
export const readResponsesImage = async (
  reader: LocalImageReader | undefined,
  file: ImageReference,
  remaining: number,
  options?: ReadResponsesImageOptions,
): Promise<{ readonly block: ResponsesImageBlock; readonly size: number; readonly casReused?: boolean }> => {
  if (reader === undefined || !LOCAL_RESPONSES_IMAGE_ID.test(file.id) || file.serverId?.trim()) {
    throw new Error(RESPONSES_IMAGE_MISSING)
  }
  const meta = await reader.readMeta(file.id).catch(() => undefined)
  if (meta === undefined || meta.sha256 !== file.id.slice(4) || meta.size <= 0 ||
      !Number.isSafeInteger(meta.size) || (file.mimeType && meta.mimeType !== file.mimeType)) {
    throw new Error(RESPONSES_IMAGE_MISSING)
  }
  if (options?.reuseCas === true && options.accountScope !== undefined && options.accountScope.trim() !== '') {
    const casHit = (options.casCache ?? attachmentCasCache).get(options.accountScope, meta.sha256)
    if (casHit !== undefined && casHit.mimeType === meta.mimeType && casHit.size === meta.size) {
      return {
        block: {
          type: 'input_image',
          image_url: casHit.casRef ?? `cas://sha256/${meta.sha256}`,
          detail: 'auto',
          sha256: meta.sha256,
          cas_reused: true,
        },
        size: 0,
        casReused: true,
      }
    }
  }
  if (meta.size > MAX_RESPONSES_IMAGE_BYTES || meta.size > remaining) {
    throw new Error('图片总大小超出当前请求限制')
  }
  const bytes = await reader.readOriginal(file.id).catch(() => undefined)
  if (bytes === undefined || bytes.length !== meta.size || imageMimeOf(bytes) !== meta.mimeType) {
    throw new Error(RESPONSES_IMAGE_MISSING)
  }
  if (
    options?.reuseCas === true &&
    options.accountScope !== undefined &&
    options.accountScope.trim() !== '' &&
    options.uploadCas !== undefined &&
    bytes.length >= (options.casMinBytes ?? resolveDefaultCasMinBytes())
  ) {
    const casRef = await options.uploadCas({
      sha256: meta.sha256,
      mimeType: meta.mimeType,
      size: bytes.length,
      bytes,
      kind: 'image',
    }).catch(() => null)
    if (typeof casRef === 'string' && casRef.trim() !== '') {
      const normalizedRef = casRef.trim()
      registerUploadedAttachmentCas(
        options.accountScope,
        {
          sha256: meta.sha256,
          mimeType: meta.mimeType,
          size: bytes.length,
          kind: 'image',
          casRef: normalizedRef,
        },
        options.casCache,
      )
      return {
        block: {
          type: 'input_image',
          image_url: normalizedRef,
          detail: 'auto',
          sha256: meta.sha256,
        },
        size: 0,
      }
    }
  }
  const cacheKey = `${meta.sha256}:${meta.mimeType}:${bytes.length}`
  const cached = imageBlockCache.get(cacheKey)
  if (cached !== undefined && cached.size === meta.size) {
    imageBlockCache.delete(cacheKey)
    imageBlockCache.set(cacheKey, cached)
    return cached
  }
  const encoded = {
    block: { type: 'input_image' as const, image_url: `data:${meta.mimeType};base64,${encodeBase64(bytes)}`, detail: 'auto' as const },
    size: bytes.length,
  }
  setCachedImageBlock(cacheKey, encoded)
  return encoded
}
