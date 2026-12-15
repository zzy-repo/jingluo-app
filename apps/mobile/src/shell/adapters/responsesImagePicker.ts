import { readUriBytes, removeCacheUri } from '@jingluo/infrastructure/filesystem/native'
import { getNativeCryptoHost } from '../../infrastructure/platform/native/nativeCryptoHostRegistry.js'
import { fallbackSha256Hex } from './productionAssembly.js'
import {
  imageDimensionsOf,
  imageMimeOf,
  MAX_RESPONSES_IMAGE_BYTES,
  MAX_RESPONSES_IMAGE_COMPACT_BYTES,
  MAX_RESPONSES_IMAGE_EDGE,
  RESPONSES_IMAGE_COMPRESS_QUALITY,
} from './responsesImages.js'

export class PickedImageError extends Error {
  readonly reason: 'too-large' | 'unsupported-format' | 'heif' | 'corrupt' | 'no-capability'

  constructor(reason: PickedImageError['reason']) {
    super(reason)
    this.name = 'PickedImageError'
    this.reason = reason
  }
}

const heifBrands = new Set(['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'hevm', 'hevs', 'mif1', 'msf1'])
const isHeif = (bytes: Uint8Array): boolean => {
  if (bytes.length < 16 || String.fromCharCode(...bytes.subarray(4, 8)) !== 'ftyp') return false
  const boxSize = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0)
  const major = String.fromCharCode(...bytes.subarray(8, 12))
  if (major === 'avif' || major === 'avis') return false
  if (heifBrands.has(major)) return true
  for (let offset = 16; offset + 4 <= Math.min(boxSize, bytes.length, 128); offset += 4) {
    if (heifBrands.has(String.fromCharCode(...bytes.subarray(offset, offset + 4)))) return true
  }
  return false
}

const isAvif = (bytes: Uint8Array): boolean => {
  if (bytes.length < 16 || String.fromCharCode(...bytes.subarray(4, 8)) !== 'ftyp') return false
  const boxSize = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0)
  const major = String.fromCharCode(...bytes.subarray(8, 12))
  if (major === 'avif' || major === 'avis') return true
  for (let offset = 16; offset + 4 <= Math.min(boxSize, bytes.length, 128); offset += 4) {
    const brand = String.fromCharCode(...bytes.subarray(offset, offset + 4))
    if (brand === 'avif' || brand === 'avis') return true
  }
  return false
}

const isBmp = (bytes: Uint8Array): boolean =>
  bytes.length >= 26 && bytes[0] === 0x42 && bytes[1] === 0x4d

const hasJpegSoiHeader = (bytes: Uint8Array): boolean =>
  bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff

export const computePickedImageSha256Hex = async (bytes: Uint8Array): Promise<string> => {
  const nativeApi = getNativeCryptoHost()?.api
  if (typeof nativeApi?.createHash === 'function') {
    try {
      const hasher = nativeApi.createHash('sha256')
      hasher.update(bytes)
      return hasher.digest('hex').toLowerCase()
    } catch {
      // 回退 WebCrypto 或纯 TS SHA-256
    }
  }
  const subtle = globalThis.crypto?.subtle
  if (typeof subtle?.digest === 'function') {
    try {
      const copy = new Uint8Array(bytes.byteLength)
      copy.set(bytes)
      const digest = await subtle.digest('SHA-256', copy)
      let hex = ''
      for (const byte of new Uint8Array(digest)) hex += byte.toString(16).padStart(2, '0')
      return hex
    } catch {
      // 回退 fallbackSha256Hex
    }
  }
  return fallbackSha256Hex(bytes)
}

export type ImageManipulatorLike = {
  readonly ImageManipulator: {
    manipulate(
      source: string,
      options?: { readonly maxWidth?: number; readonly maxHeight?: number },
    ): {
      renderAsync(): Promise<{
        readonly width: number
        readonly height: number
        saveAsync(options: { readonly format: string; readonly compress?: number }): Promise<{ readonly uri: string }>
        release(): void
      }>
      release(): void
    }
  }
  readonly SaveFormat: { readonly WEBP: string; readonly JPEG: string }
}

export type PickedImageCompressOptions = {
  readonly loadManipulator?: () => Promise<ImageManipulatorLike>
  readonly readUri?: (uri: string, options: { readonly maxBytes: number }) => Promise<Uint8Array>
  readonly removeUri?: (uri: string) => Promise<void>
  readonly compressWeb?: (
    bytes: Uint8Array,
    mimeType: string,
    target: { readonly maxEdge: number; readonly quality: number },
  ) => Promise<{ readonly bytes: Uint8Array; readonly mimeType: string } | undefined>
}

const scaledDimensions = (width: number, height: number, maxEdge: number): { readonly width: number; readonly height: number } => {
  if (width <= 0 || height <= 0) return { width: maxEdge, height: maxEdge }
  const longest = Math.max(width, height)
  if (longest <= maxEdge) return { width, height }
  const ratio = maxEdge / longest
  return {
    width: Math.max(1, Math.round(width * ratio)),
    height: Math.max(1, Math.round(height * ratio)),
  }
}

const encodeCanvasBlob = async (
  canvas: { toBlob?: (cb: (blob: Blob | null) => void, type?: string, quality?: number) => void },
  mimeType: string,
  quality: number,
): Promise<Blob | null> => {
  if (typeof canvas.toBlob !== 'function') return null
  return await new Promise<Blob | null>((resolve) => {
    try {
      canvas.toBlob!((blob) => resolve(blob), mimeType, quality)
    } catch {
      resolve(null)
    }
  })
}

const compressWithWebCanvas = async (
  bytes: Uint8Array,
  mimeType: string,
  maxEdge: number,
  quality: number,
): Promise<{ readonly bytes: Uint8Array; readonly mimeType: string } | undefined> => {
  const createBitmap = (globalThis as { createImageBitmap?: typeof createImageBitmap }).createImageBitmap
  const OffscreenCtor = (globalThis as { OffscreenCanvas?: typeof OffscreenCanvas }).OffscreenCanvas
  const doc = (globalThis as {
    document?: { createElement?: (tag: string) => HTMLCanvasElement }
  }).document
  const hasOffscreen = typeof OffscreenCtor === 'function'
  const hasHtmlCanvas = typeof doc?.createElement === 'function'
  if (typeof createBitmap !== 'function' || (!hasOffscreen && !hasHtmlCanvas)) {
    return undefined
  }
  const sourceCopy = new Uint8Array(bytes.byteLength)
  sourceCopy.set(bytes)
  const bitmap = await createBitmap(new Blob([sourceCopy], { type: mimeType }))
  try {
    const target = scaledDimensions(bitmap.width, bitmap.height, maxEdge)
    const drawToContext = (ctx: { drawImage: (img: ImageBitmap, dx: number, dy: number, dw: number, dh: number) => void } | null) => {
      if (ctx === null) throw new PickedImageError('corrupt')
      ctx.drawImage(bitmap, 0, 0, target.width, target.height)
    }
    const readBlob = async (blob: Blob | null, expectedMime: string): Promise<Uint8Array | undefined> => {
      if (blob === null) return undefined
      const outBytes = new Uint8Array(await blob.arrayBuffer())
      return imageMimeOf(outBytes) === expectedMime ? outBytes : undefined
    }
    if (hasOffscreen) {
      const offscreen = new OffscreenCtor(target.width, target.height)
      drawToContext(offscreen.getContext('2d'))
      const webpBlob = await offscreen.convertToBlob({ type: 'image/webp', quality }).catch(() => null)
      const webpBytes = await readBlob(webpBlob, 'image/webp')
      if (webpBytes !== undefined) return { bytes: webpBytes, mimeType: 'image/webp' }
      const jpegBlob = await offscreen.convertToBlob({ type: 'image/jpeg', quality }).catch(() => null)
      const jpegBytes = await readBlob(jpegBlob, 'image/jpeg')
      if (jpegBytes !== undefined) return { bytes: jpegBytes, mimeType: 'image/jpeg' }
      throw new PickedImageError('corrupt')
    }
    const canvas = doc!.createElement!('canvas')
    canvas.width = target.width
    canvas.height = target.height
    drawToContext(canvas.getContext('2d'))
    const webpBlob = await encodeCanvasBlob(canvas, 'image/webp', quality)
    const webpBytes = await readBlob(webpBlob, 'image/webp')
    if (webpBytes !== undefined) return { bytes: webpBytes, mimeType: 'image/webp' }
    const jpegBlob = await encodeCanvasBlob(canvas, 'image/jpeg', quality)
    const jpegBytes = await readBlob(jpegBlob, 'image/jpeg')
    if (jpegBytes !== undefined) return { bytes: jpegBytes, mimeType: 'image/jpeg' }
    throw new PickedImageError('corrupt')
  } finally {
    bitmap.close?.()
  }
}

const compressWithNativeManipulator = async (
  uri: string,
  options: PickedImageCompressOptions,
): Promise<{ readonly bytes: Uint8Array; readonly mimeType: string }> => {
  const loadManipulator = options.loadManipulator ?? (async () =>
    (await import('expo-image-manipulator')) as unknown as ImageManipulatorLike)
  const readUri = options.readUri ?? readUriBytes
  const removeUri = options.removeUri ?? removeCacheUri
  const { ImageManipulator, SaveFormat } = await loadManipulator()
  const context = ImageManipulator.manipulate(uri, {
    maxWidth: MAX_RESPONSES_IMAGE_EDGE,
    maxHeight: MAX_RESPONSES_IMAGE_EDGE,
  })
  let savedUri: string | undefined
  try {
    const image = await context.renderAsync()
    try {
      if (image.width < 1 || image.height < 1 ||
          image.width > MAX_RESPONSES_IMAGE_EDGE || image.height > MAX_RESPONSES_IMAGE_EDGE) {
        throw new PickedImageError('corrupt')
      }
      let saved: { readonly uri: string }
      try {
        saved = await image.saveAsync({ format: SaveFormat.WEBP, compress: RESPONSES_IMAGE_COMPRESS_QUALITY })
      } catch {
        saved = await image.saveAsync({ format: SaveFormat.JPEG, compress: RESPONSES_IMAGE_COMPRESS_QUALITY })
      }
      savedUri = saved.uri
      const outBytes = await readUri(saved.uri, { maxBytes: MAX_RESPONSES_IMAGE_BYTES })
      const outMime = imageMimeOf(outBytes)
      if (outMime !== 'image/webp' && outMime !== 'image/jpeg') {
        throw new PickedImageError('corrupt')
      }
      return { bytes: outBytes, mimeType: outMime }
    } finally {
      image.release()
    }
  } finally {
    context.release()
    if (savedUri !== undefined && savedUri !== uri) {
      await removeUri(savedUri).catch(() => undefined)
    }
  }
}

const transcodeOrCompressPickedImage = async (
  uri: string,
  isNativeFile: boolean,
  rawBytes: Uint8Array,
  sourceMime: string,
  options: PickedImageCompressOptions,
): Promise<{ readonly bytes: Uint8Array; readonly mimeType: string } | undefined> => {
  try {
    let result: { readonly bytes: Uint8Array; readonly mimeType: string } | undefined
    if (options.compressWeb !== undefined) {
      result = await options.compressWeb(rawBytes, sourceMime, {
        maxEdge: MAX_RESPONSES_IMAGE_EDGE,
        quality: RESPONSES_IMAGE_COMPRESS_QUALITY,
      })
    } else if (isNativeFile || options.loadManipulator !== undefined) {
      result = await compressWithNativeManipulator(uri, options)
    } else {
      result = await compressWithWebCanvas(
        rawBytes,
        sourceMime,
        MAX_RESPONSES_IMAGE_EDGE,
        RESPONSES_IMAGE_COMPRESS_QUALITY,
      )
    }
    if (result !== undefined && result.bytes.byteLength > MAX_RESPONSES_IMAGE_BYTES) {
      throw new PickedImageError('too-large')
    }
    return result
  } catch (error) {
    if (error instanceof PickedImageError && error.reason === 'too-large') {
      throw error
    }
    return undefined
  }
}

/** Consume an image supplied by either picker; never fetch arbitrary URLs. */
export const readPickedResponsesImage = async (picked: {
  readonly name?: string
  readonly uri: string
  readonly file?: Blob
  readonly size: number
  readonly mimeType: string
}, capable: boolean, options: PickedImageCompressOptions = {}): Promise<{
  readonly bytes: Uint8Array
  readonly mimeType: string
  readonly sha256: string
}> => {
  const isNativeFile = picked.uri.startsWith('file://')
  const readUri = options.readUri ?? readUriBytes
  const removeUri = options.removeUri ?? removeCacheUri
  try {
    if (!capable) throw new PickedImageError('no-capability')
    if (picked.size > MAX_RESPONSES_IMAGE_BYTES || (picked.file?.size ?? 0) > MAX_RESPONSES_IMAGE_BYTES) {
      throw new PickedImageError('too-large')
    }
    const providerMime = picked.mimeType.toLowerCase().split(';', 1)[0]?.trim() ?? ''
    const isHeifMimeHint = /^image\/(?:x-)?hei[cf](?:-sequence)?$/.test(providerMime)
    const canAttemptWebHeifTranscode =
      !isNativeFile &&
      (options.compressWeb !== undefined ||
        typeof (globalThis as { createImageBitmap?: unknown }).createImageBitmap === 'function')
    if (isHeifMimeHint && !canAttemptWebHeifTranscode) throw new PickedImageError('heif')
    const mimeHint = providerMime === 'image/jpg' || providerMime === 'image/pjpeg'
      ? 'image/jpeg'
      : providerMime === 'image/x-png' ? 'image/png'
        : providerMime === 'image/*' ? '' : providerMime
    const transcodeableHint = mimeHint === 'image/avif' || mimeHint === 'image/bmp' || (isHeifMimeHint && canAttemptWebHeifTranscode)
    if (mimeHint !== '' && mimeHint !== 'application/octet-stream' &&
        !['image/jpeg', 'image/png', 'image/webp', 'image/gif'].includes(mimeHint) && !transcodeableHint) {
      throw new PickedImageError('unsupported-format')
    }
    const rawBytes = picked.file !== undefined
      ? new Uint8Array(await picked.file.arrayBuffer())
      : isNativeFile
        ? await readUri(picked.uri, { maxBytes: MAX_RESPONSES_IMAGE_BYTES })
        : undefined
    const rawMime = rawBytes === undefined ? undefined : imageMimeOf(rawBytes)
    if (rawMime === undefined && ((rawBytes !== undefined && isHeif(rawBytes)) || isHeifMimeHint || /\.hei[cf]$/i.test(picked.name ?? ''))) {
      if (canAttemptWebHeifTranscode && rawBytes !== undefined && rawBytes.byteLength >= 16) {
        const transcodedHeif = await transcodeOrCompressPickedImage(
          picked.uri,
          false,
          rawBytes,
          isHeifMimeHint ? providerMime : 'image/heic',
          options,
        )
        if (transcodedHeif !== undefined) {
          const sha256 = await computePickedImageSha256Hex(transcodedHeif.bytes)
          return { bytes: transcodedHeif.bytes, mimeType: transcodedHeif.mimeType, sha256 }
        }
      }
      throw new PickedImageError('heif')
    }
    const detectedTranscodeableMime = rawBytes === undefined
      ? undefined
      : isAvif(rawBytes)
        ? 'image/avif'
        : isBmp(rawBytes)
          ? 'image/bmp'
          : undefined
    if (rawMime === undefined && rawBytes !== undefined && detectedTranscodeableMime !== undefined) {
      const transcoded = await transcodeOrCompressPickedImage(
        picked.uri,
        isNativeFile,
        rawBytes,
        detectedTranscodeableMime,
        options,
      )
      if (transcoded === undefined) {
        throw new PickedImageError('unsupported-format')
      }
      const sha256 = await computePickedImageSha256Hex(transcoded.bytes)
      return { bytes: transcoded.bytes, mimeType: transcoded.mimeType, sha256 }
    }
    if (transcodeableHint && rawMime === undefined) {
      throw new PickedImageError('unsupported-format')
    }
    // 部分真机相册/社交应用导出的 JPEG 缺少尾标 0xFFD9，宿主图像解码器能正常解出画面；先尝试解码重编码为规范图，解不出来再判损坏
    if (rawMime === undefined && rawBytes !== undefined && hasJpegSoiHeader(rawBytes) &&
        (mimeHint === '' || mimeHint === 'application/octet-stream' || mimeHint === 'image/jpeg')) {
      const rescued = await transcodeOrCompressPickedImage(
        picked.uri,
        isNativeFile,
        rawBytes,
        'image/jpeg',
        options,
      )
      if (rescued !== undefined) {
        const sha256 = await computePickedImageSha256Hex(rescued.bytes)
        return { bytes: rescued.bytes, mimeType: rescued.mimeType, sha256 }
      }
    }
    if (rawBytes === undefined || rawMime === undefined ||
        (mimeHint !== '' && mimeHint !== 'application/octet-stream' && mimeHint !== rawMime)) {
      throw new PickedImageError('corrupt')
    }

    let finalBytes = rawBytes
    let finalMime = rawMime
    // 动图 GIF 与小体积、未超 2048px 的图片保持原样，不二次有损重编码
    if (rawMime !== 'image/gif') {
      const dims = imageDimensionsOf(rawBytes, rawMime)
      const maxEdge = dims === undefined ? 0 : Math.max(dims.width, dims.height)
      const needsResize = maxEdge > MAX_RESPONSES_IMAGE_EDGE
      const needsCompact = rawBytes.byteLength > MAX_RESPONSES_IMAGE_COMPACT_BYTES
      if (needsResize || needsCompact) {
        // 原图已通过魔数与 20 MiB 校验，压缩失败时安全回退原图，绝不误报损坏
        const compressed = await transcodeOrCompressPickedImage(
          picked.uri,
          isNativeFile,
          rawBytes,
          rawMime,
          options,
        )
        if (compressed !== undefined) {
          // 若原图分辨率未超限且重编码反而更大，保留体积更小的原图
          if (needsResize || compressed.bytes.byteLength < rawBytes.byteLength) {
            finalBytes = compressed.bytes
            finalMime = compressed.mimeType
          }
        }
      }
    }

    const sha256 = await computePickedImageSha256Hex(finalBytes)
    return { bytes: finalBytes, mimeType: finalMime, sha256 }
  } catch (error) {
    if (error instanceof PickedImageError) throw error
    throw new PickedImageError('corrupt')
  } finally {
    if (isNativeFile) await removeUri(picked.uri).catch(() => undefined)
    if (picked.file !== undefined && picked.uri.startsWith('blob:')) URL.revokeObjectURL(picked.uri)
  }
}
