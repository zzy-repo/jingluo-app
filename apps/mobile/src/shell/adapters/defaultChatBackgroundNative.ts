import { Image } from 'react-native'
import { listCacheFiles, readUriBytes, removeCacheUri, writeCacheBytes } from '@jingluo/infrastructure/filesystem/native'
import {
  assertSupportedPickedImageBytes,
  BACKGROUND_EDGE,
  BACKGROUND_JPEG_QUALITY,
  backgroundMime,
  ChatBackgroundError,
  MAX_BACKGROUND_BYTES,
  MAX_PICKED_BACKGROUND_BYTES,
  type DefaultBackgroundMedia,
  type RasterMime,
} from './defaultChatBackground.js'
import type { SessionBackgroundPreviewMedia } from './sessionBackground.js'

const removeTemporary = (uri: string): Promise<void> => removeCacheUri(uri).catch(() => undefined)
const validSize = (width: number, height: number) =>
  Number.isInteger(width) && width > 0 && width <= BACKGROUND_EDGE &&
  Number.isInteger(height) && height > 0 && height <= BACKGROUND_EDGE

let previewSerial = 0
let stalePreviewCleanup: Promise<void> | undefined
const cleanStalePreviews = (): Promise<void> => stalePreviewCleanup ??= listCacheFiles({
  nameFilter: /^(?:default|session)-background-\d+-\d+\.(?:jpg|png)$/,
}).then(async (files) => {
  await Promise.all(files.map(({ uri }) => removeTemporary(uri)))
}).catch(() => undefined)

const prepareNamedPreview = async (prefix: 'default' | 'session', bytes: Uint8Array, mime: RasterMime) => {
  // A killed process cannot release its handle. Sweep only background feature cache files once.
  await cleanStalePreviews()
  const name = `${prefix}-background-${Date.now()}-${++previewSerial}.${mime === 'image/png' ? 'png' : 'jpg'}`
  const uri = await writeCacheBytes(name, bytes)
  try {
    // Reopen the exact file RN will display. Bad/unreadable previews cannot replace the durable row.
    const { width, height } = await Image.getSize(uri)
    if (!validSize(width, height)) throw new ChatBackgroundError('invalid-image')
  } catch (error) {
    await removeTemporary(uri)
    throw error
  }
  return { uri, release: () => { void removeTemporary(uri) } }
}

export const nativeDefaultBackgroundMedia: DefaultBackgroundMedia = {
  discardPicked: removeTemporary,
  async compressPicked(uri, size) {
    if (!uri.startsWith('file://') || uri.split('/').some((part) => part === '..' || /%2e/i.test(part))) {
      throw new ChatBackgroundError('invalid-image')
    }
    let output: string | undefined
    try {
      if (size !== undefined && size > MAX_PICKED_BACKGROUND_BYTES) throw new ChatBackgroundError('too-large')
      // Validate the bytes rather than trusting the file name or document provider MIME.
      assertSupportedPickedImageBytes(await readUriBytes(uri, { maxBytes: MAX_PICKED_BACKGROUND_BYTES }))
      // SDK 58 downsamples at load and guarantees aspect-preserving max bounds on the rendered image.
      const { ImageManipulator, SaveFormat } = await import('expo-image-manipulator')
      const context = ImageManipulator.manipulate(uri, { maxWidth: BACKGROUND_EDGE, maxHeight: BACKGROUND_EDGE })
      try {
        let image = await context.renderAsync()
        try {
          if ((image.width > BACKGROUND_EDGE || image.height > BACKGROUND_EDGE) && typeof context.reset === 'function' && typeof context.resize === 'function') {
            const resize = image.width >= image.height ? { width: BACKGROUND_EDGE } : { height: BACKGROUND_EDGE }
            image.release()
            context.reset().resize(resize)
            image = await context.renderAsync()
          }
          if (!validSize(image.width, image.height)) throw new ChatBackgroundError('invalid-image')
          const saved = await image.saveAsync({ format: SaveFormat.JPEG, compress: BACKGROUND_JPEG_QUALITY })
          output = saved.uri
          return await readUriBytes(saved.uri, { maxBytes: MAX_BACKGROUND_BYTES })
        } finally {
          image.release()
        }
      } finally {
        context.release()
      }
    } finally {
      await removeTemporary(uri)
      if (output !== undefined) await removeTemporary(output)
    }
  },
  preparePreview: (bytes, mime) => prepareNamedPreview('default', bytes, mime),
}

export const nativeSessionBackgroundPreviewMedia: SessionBackgroundPreviewMedia = {
  preparePreview: (bytes, mime) => prepareNamedPreview('session', bytes, mime),
}

export const compressPickedSessionBackgroundNative = async (
  uri: string,
  size?: number,
): Promise<{
  readonly data: Uint8Array
  readonly previewUri: string
  readonly releasePreview: () => void
}> => {
  const bytes = await nativeDefaultBackgroundMedia.compressPicked(uri, size)
  if (bytes.byteLength > MAX_BACKGROUND_BYTES) throw new ChatBackgroundError('too-large')
  if (backgroundMime(bytes) !== 'image/jpeg') throw new ChatBackgroundError('invalid-image')
  const preview = await nativeSessionBackgroundPreviewMedia.preparePreview(bytes, 'image/jpeg')
  return {
    data: bytes,
    previewUri: preview.uri,
    releasePreview: preview.release,
  }
}
