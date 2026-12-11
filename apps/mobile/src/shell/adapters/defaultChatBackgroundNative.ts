import { Image } from 'react-native'
import { listCacheFiles, readUriBytes, removeCacheUri, writeCacheBytes } from '@jingluo/infrastructure/filesystem/native'
import {
  BACKGROUND_EDGE, BACKGROUND_JPEG_QUALITY, ChatBackgroundError, MAX_BACKGROUND_BYTES,
  MAX_PICKED_BACKGROUND_BYTES, backgroundMime, type DefaultBackgroundMedia,
} from './defaultChatBackground.js'

const removeTemporary = (uri: string): Promise<void> => removeCacheUri(uri).catch(() => undefined)
const validSize = (width: number, height: number) =>
  Number.isInteger(width) && width > 0 && width <= BACKGROUND_EDGE &&
  Number.isInteger(height) && height > 0 && height <= BACKGROUND_EDGE

let previewSerial = 0
let stalePreviewCleanup: Promise<void> | undefined
const cleanStalePreviews = (): Promise<void> => stalePreviewCleanup ??= listCacheFiles({
  nameFilter: /^default-background-\d+-\d+\.(?:jpg|png)$/,
}).then(async (files) => {
  await Promise.all(files.map(({ uri }) => removeTemporary(uri)))
}).catch(() => undefined)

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
      backgroundMime(await readUriBytes(uri, { maxBytes: MAX_PICKED_BACKGROUND_BYTES }))
      // SDK 58 downsamples at load and guarantees aspect-preserving max bounds on the rendered image.
      const { ImageManipulator, SaveFormat } = await import('expo-image-manipulator')
      const context = ImageManipulator.manipulate(uri, { maxWidth: BACKGROUND_EDGE, maxHeight: BACKGROUND_EDGE })
      try {
        const image = await context.renderAsync()
        try {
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
  async preparePreview(bytes, mime) {
    // A killed process cannot release its handle. Sweep only this feature's old cache files once.
    await cleanStalePreviews()
    const name = `default-background-${Date.now()}-${++previewSerial}.${mime === 'image/png' ? 'png' : 'jpg'}`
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
  },
}
