/** Local-only Responses image policy, CAS reference cache, and wire encoding. No picker URI or provider ID is replayable. */
import type { AttachmentPorts } from '@jingluo/core/assets'
import { sha256Hex } from '@jingluo/infrastructure/crypto/sha256'
import { gzipBytesOrNull } from '../../infrastructure/gzipBytes.js'

export const MAX_RESPONSES_IMAGE_BYTES = 20 * 1024 ** 2
export const MAX_RESPONSES_ROUND_IMAGE_BYTES = 30 * 1024 ** 2
export const MAX_RESPONSES_IMAGE_EDGE = 2048
export const MAX_RESPONSES_IMAGE_COMPACT_BYTES = 512 * 1024
export const RESPONSES_IMAGE_COMPRESS_QUALITY = 0.82
export const ATTACHMENT_CAS_MAX_ENTRIES = 64
export const ATTACHMENT_CAS_DEFAULT_SERVER_TTL_SEC = 7200
export const ATTACHMENT_CAS_SAFETY_MARGIN_MS = 10 * 60 * 1000
/** 预留 15 分钟安全提前量（服务端 Redis 默认 2h TTL），避免边界时刻命中刚过期的 CAS 引用。 */
export const ATTACHMENT_CAS_TTL_MS = 105 * 60 * 1000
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
    const isManagedLoopbackHttp =
      url.protocol === 'http:' &&
      endpoint.managed === true &&
      ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    if ((url.protocol !== 'https:' && !isManagedLoopbackHttp) || url.username || url.password || url.search || url.hash) {
      return false
    }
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
  readonly expiresAt?: number
}

export type AttachmentCasCache = {
  get(accountScope: string, sha256: string): AttachmentCasEntry | undefined
  set(accountScope: string, entry: Omit<AttachmentCasEntry, 'uploadedAt'> & { readonly uploadedAt?: number }): AttachmentCasEntry
  has(accountScope: string, sha256: string): boolean
  delete(accountScope: string, sha256: string): boolean
  deleteScope(accountScope: string): number
  deleteByAccount?(accountId: string): number
  clear(): void
  size(): number
}

export type PersistedAttachmentCasCache = AttachmentCasCache & {
  hydrate(): Promise<void>
  flush(): Promise<void>
  deleteByAccount(accountId: string): number
}

/** 构造按「账号/scope + 网关 baseUrl」隔离的 CAS 分区键，切换账号或网关地址时天然不串用。 */
export const casPartitionScope = (accountIdOrScope: string, baseUrl?: string): string => {
  const acct = accountIdOrScope.trim()
  if (acct === '') return ''
  const normalizedBase = (baseUrl ?? '').trim().replace(/\/+$/, '')
  return normalizedBase === '' ? acct : `${acct}\u0001${normalizedBase}`
}

/** 依据网关返回的 expires_in（秒，默认 7200s）计算本地安全过期时间戳（毫秒），预留提前量避免撞边界 409。 */
export const computeCasExpiresAt = (nowMs: number, expiresInSec?: number): number => {
  if (typeof expiresInSec === 'number' && Number.isFinite(expiresInSec) && expiresInSec > 0) {
    const ttlMs = Math.floor(expiresInSec * 1000)
    const margin = Math.min(ATTACHMENT_CAS_SAFETY_MARGIN_MS, Math.floor(ttlMs * 0.25))
    return nowMs + Math.max(1_000, ttlMs - margin)
  }
  return nowMs + ATTACHMENT_CAS_TTL_MS
}

const isCasEntryExpired = (entry: AttachmentCasEntry, at: number, fallbackTtlMs: number): boolean =>
  entry.expiresAt !== undefined ? at >= entry.expiresAt : at - entry.uploadedAt >= fallbackTtlMs

/**
 * 进程内附件 CAS 引用 LRU 登记表（键 `${accountScope}:${sha256}`，支持显式 `expiresAt` 与默认 TTL）。
 * 面向内置网关的多轮对话中，已上传过的图片与大文档在后续追问轮次可复用摘要元数据，避免重复传数兆 Base64。
 */
export const createAttachmentCasCache = (options: {
  readonly maxEntries?: number
  readonly ttlMs?: number
  readonly now?: () => number
  readonly entriesMap?: Map<string, AttachmentCasEntry>
  readonly onMutate?: () => void
} = {}): AttachmentCasCache & { deleteByAccount(accountId: string): number } => {
  const maxEntries = Math.max(1, Math.floor(options.maxEntries ?? ATTACHMENT_CAS_MAX_ENTRIES))
  const ttlMs = Math.max(1, Math.floor(options.ttlMs ?? ATTACHMENT_CAS_TTL_MS))
  const now = options.now ?? Date.now
  const entries = options.entriesMap ?? new Map<string, AttachmentCasEntry>()

  const keyOf = (accountScope: string, sha256: string): string => `${accountScope}:${sha256.toLowerCase()}`

  const pruneExpired = (at: number): boolean => {
    let changed = false
    for (const [key, entry] of entries) {
      if (isCasEntryExpired(entry, at, ttlMs)) {
        entries.delete(key)
        changed = true
      }
    }
    return changed
  }

  const get = (accountScope: string, sha256: string): AttachmentCasEntry | undefined => {
    if (accountScope.trim() === '' || sha256.trim() === '') return undefined
    const key = keyOf(accountScope, sha256)
    const entry = entries.get(key)
    if (entry === undefined) return undefined
    const current = now()
    if (isCasEntryExpired(entry, current, ttlMs)) {
      entries.delete(key)
      options.onMutate?.()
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
        ...(input.expiresAt === undefined ? {} : { expiresAt: input.expiresAt }),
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
      options.onMutate?.()
      return stored
    },
    has: (accountScope, sha256) => get(accountScope, sha256) !== undefined,
    delete: (accountScope, sha256) => {
      if (accountScope.trim() === '' || sha256.trim() === '') return false
      const deleted = entries.delete(keyOf(accountScope, sha256))
      if (deleted) options.onMutate?.()
      return deleted
    },
    deleteScope: (accountScope) => {
      const prefix = `${accountScope}:`
      let removed = 0
      for (const key of entries.keys()) {
        if (key.startsWith(prefix)) {
          entries.delete(key)
          removed += 1
        }
      }
      if (removed > 0) options.onMutate?.()
      return removed
    },
    deleteByAccount: (accountId) => {
      const acct = accountId.trim()
      if (acct === '') return 0
      const legacyPrefix = `${acct}:`
      const scopedPrefix = `${acct}\u0001`
      let removed = 0
      for (const key of entries.keys()) {
        if (key.startsWith(legacyPrefix) || key.startsWith(scopedPrefix)) {
          entries.delete(key)
          removed += 1
        }
      }
      if (removed > 0) options.onMutate?.()
      return removed
    },
    clear: () => {
      if (entries.size === 0) return
      entries.clear()
      options.onMutate?.()
    },
    size: () => {
      if (pruneExpired(now())) options.onMutate?.()
      return entries.size
    },
  }
}

/** 持久化 CAS 有效期索引（仅保存摘要/过期时间戳，不存任何正文；单飞 hydrate + 串行写盘）。 */
export const createPersistedAttachmentCasCache = (deps: {
  readonly read: (key: string) => Promise<string | null>
  readonly write: (key: string, value: string) => Promise<void>
  readonly now?: () => number
  readonly maxEntries?: number
  readonly ttlMs?: number
  readonly storageKey?: string
}): PersistedAttachmentCasCache => {
  const storageKey = deps.storageKey ?? 'jingluo.attachments.casIndex.v1'
  const maxEntries = Math.max(1, Math.floor(deps.maxEntries ?? 256))
  const ttlMs = Math.max(1, Math.floor(deps.ttlMs ?? ATTACHMENT_CAS_TTL_MS))
  const now = deps.now ?? Date.now
  const entries = new Map<string, AttachmentCasEntry>()
  let hydratePromise: Promise<void> | null = null
  let flushChain: Promise<void> = Promise.resolve()

  const hydrate = (): Promise<void> => {
    if (hydratePromise !== null) return hydratePromise
    hydratePromise = (async () => {
      try {
        const raw = await deps.read(storageKey)
        if (!raw) return
        const parsed: unknown = JSON.parse(raw)
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
        const at = now()
        for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
          if (!key || !value || typeof value !== 'object') continue
          const rec = value as Partial<AttachmentCasEntry>
          if (
            typeof rec.sha256 === 'string' &&
            (rec.kind === 'image' || rec.kind === 'document') &&
            typeof rec.mimeType === 'string' &&
            typeof rec.size === 'number' &&
            typeof rec.uploadedAt === 'number' &&
            typeof rec.casRef === 'string' &&
            rec.casRef.trim().startsWith('cas://')
          ) {
            const candidate: AttachmentCasEntry = {
              sha256: rec.sha256.toLowerCase(),
              kind: rec.kind,
              mimeType: rec.mimeType,
              size: rec.size,
              casRef: rec.casRef.trim(),
              uploadedAt: rec.uploadedAt,
              ...(typeof rec.expiresAt === 'number' && Number.isFinite(rec.expiresAt) ? { expiresAt: rec.expiresAt } : {}),
            }
            if (!isCasEntryExpired(candidate, at, ttlMs) && !entries.has(key)) {
              entries.set(key, candidate)
            }
          }
        }
      } catch {
        // 索引损坏不影响正常在线上传兜底
      }
    })()
    return hydratePromise
  }

  const flush = (): Promise<void> => {
    const next = flushChain.then(async () => {
      await hydrate()
      const at = now()
      for (const [key, entry] of entries) {
        if (isCasEntryExpired(entry, at, ttlMs)) entries.delete(key)
      }
      while (entries.size > maxEntries) {
        const oldest = entries.keys().next().value
        if (oldest === undefined) break
        entries.delete(oldest)
      }
      await deps.write(storageKey, JSON.stringify(Object.fromEntries(entries))).catch(() => undefined)
    })
    flushChain = next.catch(() => undefined)
    return next
  }

  const core = createAttachmentCasCache({
    maxEntries,
    ttlMs,
    now,
    entriesMap: entries,
    onMutate: () => {
      void flush()
    },
  })

  return {
    ...core,
    hydrate,
    flush,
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

export const invalidateUploadedAttachmentCas = (
  accountScope: string,
  sha256: string,
  cache: AttachmentCasCache = attachmentCasCache,
): boolean => cache.delete(accountScope, sha256)

export type BinaryGzipPayload = {
  readonly body: Uint8Array
  readonly compressed: boolean
  readonly contentEncoding?: 'gzip'
  readonly rawBytes: number
}

/** 将二进制或文本载荷优先压为 Gzip Uint8Array（Hermes 等无 CompressionStream 宿主自动回退纯 JS fflate；不可压缩载荷原样回退）。 */
export const compressGzipPayload = async (input: Uint8Array | string): Promise<BinaryGzipPayload> => {
  const raw = typeof input === 'string' ? new TextEncoder().encode(input) : input
  const compressedOut = await gzipBytesOrNull(raw)
  if (compressedOut !== null && compressedOut.byteLength < raw.byteLength) {
    return { body: compressedOut, compressed: true, contentEncoding: 'gzip', rawBytes: raw.byteLength }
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
export type UploadAttachmentCasResult =
  | string
  | {
      readonly casRef: string
      readonly expiresInSec?: number
    }
export type UploadAttachmentCas = (input: UploadAttachmentCasInput) => Promise<UploadAttachmentCasResult | null>
export type ReadResponsesImageOptions = {
  readonly accountScope?: string
  readonly reuseCas?: boolean
  readonly casCache?: AttachmentCasCache
  readonly uploadCas?: UploadAttachmentCas
  readonly casMinBytes?: number
  readonly now?: () => number
  readonly onUploadStart?: (size: number) => void
  readonly onUploadDone?: (size: number) => void
}

export const normalizeCasUploadResult = (
  result: UploadAttachmentCasResult | null | undefined,
): { readonly casRef: string; readonly expiresInSec?: number } | null => {
  if (typeof result === 'string') {
    const trimmed = result.trim()
    return trimmed.startsWith('cas://') ? { casRef: trimmed } : null
  }
  if (result && typeof result === 'object' && typeof result.casRef === 'string') {
    const trimmed = result.casRef.trim()
    if (!trimmed.startsWith('cas://')) return null
    return {
      casRef: trimmed,
      ...(typeof result.expiresInSec === 'number' && Number.isFinite(result.expiresInSec) && result.expiresInSec > 0
        ? { expiresInSec: result.expiresInSec }
        : {}),
    }
  }
  return null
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
    // 仅当真正收到服务端成功响应并登记了非空 casRef 时才允许发 cas:// 引用，杜绝上传失败后次轮伪命中导致 invalid_image
    if (
      casHit !== undefined &&
      casHit.mimeType === meta.mimeType &&
      casHit.size === meta.size &&
      typeof casHit.casRef === 'string' &&
      casHit.casRef.trim() !== ''
    ) {
      return {
        block: {
          type: 'input_image',
          image_url: casHit.casRef.trim(),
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
    options.onUploadStart?.(bytes.length)
    const rawResult = await options.uploadCas({
      sha256: meta.sha256,
      mimeType: meta.mimeType,
      size: bytes.length,
      bytes,
      kind: 'image',
    }).catch(() => null)
    options.onUploadDone?.(bytes.length)
    const uploaded = normalizeCasUploadResult(rawResult)
    if (uploaded !== null) {
      const nowMs = (options.now ?? Date.now)()
      registerUploadedAttachmentCas(
        options.accountScope,
        {
          sha256: meta.sha256,
          mimeType: meta.mimeType,
          size: bytes.length,
          kind: 'image',
          casRef: uploaded.casRef,
          uploadedAt: nowMs,
          expiresAt: computeCasExpiresAt(nowMs, uploaded.expiresInSec),
        },
        options.casCache,
      )
      rememberCasSourcePayload(options.accountScope, {
        sha256: meta.sha256,
        mimeType: meta.mimeType,
        kind: 'image',
        bytes,
      })
      return {
        block: {
          type: 'input_image',
          image_url: uploaded.casRef,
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

type CasSourcePayload = {
  readonly sha256: string
  readonly mimeType: string
  readonly kind: AttachmentCasKind
  readonly bytes: Uint8Array
  readonly text?: string
}

const RECENT_CAS_SOURCE_MAX_ITEMS = 32
const RECENT_CAS_SOURCE_MAX_BYTES = 24 * 1024 * 1024
const recentCasSources = new Map<string, CasSourcePayload>()
let recentCasSourceBytes = 0

export const rememberCasSourcePayload = (accountScope: string, item: CasSourcePayload): void => {
  if (accountScope.trim() === '' || item.sha256.trim() === '' || item.bytes.byteLength > RECENT_CAS_SOURCE_MAX_BYTES) {
    return
  }
  const key = `${accountScope}:${item.sha256.toLowerCase()}`
  const existing = recentCasSources.get(key)
  if (existing !== undefined) {
    recentCasSourceBytes -= existing.bytes.byteLength
    recentCasSources.delete(key)
  }
  while (
    recentCasSources.size >= RECENT_CAS_SOURCE_MAX_ITEMS ||
    recentCasSourceBytes + item.bytes.byteLength > RECENT_CAS_SOURCE_MAX_BYTES
  ) {
    const oldestKey = recentCasSources.keys().next().value
    if (oldestKey === undefined) break
    const oldest = recentCasSources.get(oldestKey)
    if (oldest !== undefined) recentCasSourceBytes -= oldest.bytes.byteLength
    recentCasSources.delete(oldestKey)
  }
  recentCasSources.set(key, { ...item, sha256: item.sha256.toLowerCase() })
  recentCasSourceBytes += item.bytes.byteLength
}

export const lookupCasSourcePayload = (accountScope: string, sha256: string): CasSourcePayload | undefined =>
  recentCasSources.get(`${accountScope}:${sha256.toLowerCase()}`)

const utf8TextEncoder = new TextEncoder()
const utf8TextDecoder = new TextDecoder()

/**
 * 将已完成上下文预算编排的长文档用户消息无损映射为服务端 text/plain CAS 引用（`cas://sha256/<hex>`）。
 * 网关 `CASAttachmentService.ResolveBodyReferences` 会在收到请求后原地逐字节还原为同一字符串，模型输入 100% 不变。
 */
export const resolveDocumentTextCasContent = async (
  content: string,
  options?: {
    readonly accountScope?: string
    readonly reuseCas?: boolean
    readonly casCache?: AttachmentCasCache
    readonly uploadCas?: UploadAttachmentCas
    readonly minChars?: number
    readonly now?: () => number
    readonly onUploadStart?: (size: number) => void
    readonly onUploadDone?: (size: number) => void
  },
): Promise<string> => {
  const minChars = options?.minChars ?? 4096
  const scope = options?.accountScope?.trim() ?? ''
  if (options?.reuseCas !== true || scope === '' || content.length < minChars) {
    return content
  }
  const bytes = utf8TextEncoder.encode(content)
  const sha = sha256Hex(bytes)
  const mimeType = 'text/plain; charset=utf-8'
  rememberCasSourcePayload(scope, { sha256: sha, mimeType, kind: 'document', bytes, text: content })

  const cache = options.casCache ?? attachmentCasCache
  const casHit = cache.get(scope, sha)
  if (
    casHit !== undefined &&
    casHit.kind === 'document' &&
    casHit.size === bytes.byteLength &&
    typeof casHit.casRef === 'string' &&
    casHit.casRef.trim().startsWith('cas://')
  ) {
    return casHit.casRef.trim()
  }

  if (options.uploadCas === undefined) {
    return content
  }
  options.onUploadStart?.(bytes.byteLength)
  const rawResult = await options.uploadCas({
    sha256: sha,
    mimeType: 'text/plain',
    size: bytes.byteLength,
    bytes,
    kind: 'document',
  }).catch(() => null)
  options.onUploadDone?.(bytes.byteLength)
  const uploaded = normalizeCasUploadResult(rawResult)
  if (uploaded !== null) {
    const nowMs = (options.now ?? Date.now)()
    registerUploadedAttachmentCas(
      scope,
      {
        sha256: sha,
        mimeType,
        size: bytes.byteLength,
        kind: 'document',
        casRef: uploaded.casRef,
        uploadedAt: nowMs,
        expiresAt: computeCasExpiresAt(nowMs, uploaded.expiresInSec),
      },
      cache,
    )
    return uploaded.casRef
  }
  return content
}

/** 解析网关 `HTTP 409 cas_miss` 响应中的缺失/过期 sha256 列表。 */
export const extractCasMissHashes = (status: number | undefined, bodyText: string | undefined): readonly string[] => {
  if (status !== 409 || typeof bodyText !== 'string' || bodyText.trim() === '') return []
  try {
    const parsed = JSON.parse(bodyText) as Record<string, unknown> | null
    if (parsed === null || typeof parsed !== 'object') return []
    const err = (parsed.error && typeof parsed.error === 'object' ? parsed.error : parsed) as Record<string, unknown>
    const code = typeof err.code === 'string' ? err.code : typeof err.type === 'string' ? err.type : ''
    if (code !== 'cas_miss') return []
    const list = Array.isArray(err.missing_sha256) ? err.missing_sha256 : []
    const seen = new Set<string>()
    const out: string[] = []
    for (const item of list) {
      if (typeof item === 'string' && /^[a-f0-9]{64}$/i.test(item.trim())) {
        const lower = item.trim().toLowerCase()
        if (!seen.has(lower)) {
          seen.add(lower)
          out.push(lower)
        }
      }
    }
    return out
  } catch {
    return []
  }
}

const replaceCasRefInJsonBody = (rawJson: string, sha256: string, inlineValue: string): string => {
  const escaped = JSON.stringify(inlineValue)
  return rawJson
    .split(`"cas://sha256/${sha256}"`).join(escaped)
    .split(`"cas://${sha256}"`).join(escaped)
}

export type CasRecoverableFetchInit = {
  readonly method: string
  readonly headers: Readonly<Record<string, string>>
  readonly body: string
  readonly signal?: AbortSignal
}

export type CasRecoverableFetchResponse = {
  readonly ok: boolean
  readonly status: number
  readonly headers?: { get(name: string): string | null }
  text: () => Promise<string>
  readonly body: ReadableStream<Uint8Array> | null
}

export type CasRecoveryDiagnosticEvent = {
  readonly status: number
  readonly bodyLen: number
  readonly missingCount: number
  readonly sourceFound?: boolean
  readonly outcome: 'no_missing_hashes' | 'aborted' | 'missing_source' | 'reupload_ok' | 'inline_fallback'
}

/**
 * 为托管渠道的 `responsesFetch` 挂载 `409 cas_miss` 透明自愈（仅限单次恢复）：
 * 当服务端 Redis 重启或 TTL 竞态导致 CAS 未命中时，自动驱逐本地缓存、重传原件（重传失败则无损退回内联原文/Base64）并重发请求。
 */
export const wrapFetchWithCasMissRecovery = <
  TFetch extends (url: string, init: CasRecoverableFetchInit) => Promise<CasRecoverableFetchResponse>,
>(
  baseFetch: TFetch,
  deps: {
    readonly accountScope: string
    readonly casCache?: AttachmentCasCache
    readonly uploadCas?: UploadAttachmentCas
    readonly imageReader?: LocalImageReader
    readonly now?: () => number
    readonly onRecoveryDiagnostic?: (detail: CasRecoveryDiagnosticEvent) => void
  },
): TFetch => {
  const cache = deps.casCache ?? attachmentCasCache
  const withReplayableErrorText = (
    first: CasRecoverableFetchResponse,
    rawErrorText: string,
  ): CasRecoverableFetchResponse => ({
    ...first,
    ok: first.ok,
    status: first.status,
    ...(first.headers === undefined ? {} : { headers: first.headers }),
    text: async () => rawErrorText,
    body: null,
  })
  const wrapped = async (url: string, init: CasRecoverableFetchInit): Promise<CasRecoverableFetchResponse> => {
    const first = await baseFetch(url, init)
    if (first.status !== 409 || typeof init.body !== 'string' || !init.body.includes('cas://')) {
      return first
    }
    const rawErrorText = await first.text().catch(() => '')
    const missing = extractCasMissHashes(first.status, rawErrorText)
    if (missing.length === 0) {
      deps.onRecoveryDiagnostic?.({
        status: first.status,
        bodyLen: rawErrorText.length,
        missingCount: 0,
        outcome: 'no_missing_hashes',
      })
      return withReplayableErrorText(first, rawErrorText)
    }
    if (init.signal?.aborted) {
      deps.onRecoveryDiagnostic?.({
        status: first.status,
        bodyLen: rawErrorText.length,
        missingCount: missing.length,
        outcome: 'aborted',
      })
      return withReplayableErrorText(first, rawErrorText)
    }

    let nextBody = init.body
    let inlineFallbackCount = 0
    for (const sha of missing) {
      invalidateUploadedAttachmentCas(deps.accountScope, sha, cache)
      let source = lookupCasSourcePayload(deps.accountScope, sha)
      if (source === undefined && deps.imageReader !== undefined) {
        const attId = `att:${sha}`
        const meta = await deps.imageReader.readMeta(attId).catch(() => undefined)
        const bytes = meta !== undefined ? await deps.imageReader.readOriginal(attId).catch(() => undefined) : undefined
        if (meta !== undefined && bytes !== undefined && bytes.byteLength === meta.size) {
          const detectedMime = imageMimeOf(bytes) ?? meta.mimeType
          source = { sha256: sha, mimeType: detectedMime, kind: 'image', bytes }
          rememberCasSourcePayload(deps.accountScope, source)
        }
      }
      if (source === undefined) {
        // 缺少本地原件无法恢复时原样交回 409，不伪造数据
        deps.onRecoveryDiagnostic?.({
          status: first.status,
          bodyLen: rawErrorText.length,
          missingCount: missing.length,
          sourceFound: false,
          outcome: 'missing_source',
        })
        return withReplayableErrorText(first, rawErrorText)
      }

      let rawReupload: UploadAttachmentCasResult | null = null
      if (deps.uploadCas !== undefined) {
        rawReupload = await deps.uploadCas({
          sha256: sha,
          mimeType: source.kind === 'document' ? 'text/plain' : source.mimeType,
          size: source.bytes.byteLength,
          bytes: source.bytes,
          kind: source.kind,
        }).catch(() => null)
      }
      const reuploaded = normalizeCasUploadResult(rawReupload)
      if (reuploaded !== null) {
        const nowMs = (deps.now ?? Date.now)()
        registerUploadedAttachmentCas(
          deps.accountScope,
          {
            sha256: sha,
            mimeType: source.mimeType,
            size: source.bytes.byteLength,
            kind: source.kind,
            casRef: reuploaded.casRef,
            uploadedAt: nowMs,
            expiresAt: computeCasExpiresAt(nowMs, reuploaded.expiresInSec),
          },
          cache,
        )
      } else {
        inlineFallbackCount += 1
        const inlineFallback = source.kind === 'document'
          ? (source.text ?? utf8TextDecoder.decode(source.bytes))
          : `data:${source.mimeType};base64,${encodeBase64(source.bytes)}`
        nextBody = replaceCasRefInJsonBody(nextBody, sha, inlineFallback)
      }
    }

    if (init.signal?.aborted) {
      deps.onRecoveryDiagnostic?.({
        status: first.status,
        bodyLen: rawErrorText.length,
        missingCount: missing.length,
        sourceFound: true,
        outcome: 'aborted',
      })
      throw new Error('Responses request aborted')
    }
    deps.onRecoveryDiagnostic?.({
      status: first.status,
      bodyLen: rawErrorText.length,
      missingCount: missing.length,
      sourceFound: true,
      outcome: inlineFallbackCount > 0 ? 'inline_fallback' : 'reupload_ok',
    })
    return await baseFetch(url, { ...init, body: nextBody })
  }
  return wrapped as TFetch
}
