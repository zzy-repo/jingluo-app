import { listCacheFiles, removeCacheUri, writeCacheBytes } from '@jingluo/infrastructure/filesystem/native'

export const MESSAGE_THUMBNAIL_EDGE = 384
const MAX_THUMBNAIL_BYTES = 640 * 1024
const cacheName = /^message-preview-v1-\d+-\d+\.(?:jpg|png|webp|gif)$/
let serial = 0
let sweep: Promise<void> | undefined

const remove = (uri: string) => removeCacheUri(uri).catch(() => undefined)
const filename = (extension: string) => `message-preview-v1-${Date.now()}-${++serial}.${extension}`
const prepareCache = () => sweep ??= listCacheFiles({ nameFilter: cacheName })
  .then(async (files) => { await Promise.all(files.map(({ uri }) => remove(uri))) })
  .catch(() => undefined)

export const makeNativeMessageImage = async (
  bytes: Uint8Array,
  mime: string,
  original: boolean,
): Promise<{ uri: string; release: () => void }> => {
  await prepareCache()
  const source = await writeCacheBytes(filename(mime === 'image/jpeg' ? 'jpg' : mime.slice(6)), bytes)
  if (original) return { uri: source, release: () => { void remove(source) } }

  let generated: string | undefined
  let keepSource = false
  let keepGenerated = false
  try {
    const { ImageManipulator, SaveFormat } = await import('expo-image-manipulator')
    const context = ImageManipulator.manipulate(source, {
      maxWidth: MESSAGE_THUMBNAIL_EDGE, maxHeight: MESSAGE_THUMBNAIL_EDGE,
    })
    try {
      const image = await context.renderAsync()
      try {
        if (image.width < 1 || image.height < 1 ||
            image.width > MESSAGE_THUMBNAIL_EDGE || image.height > MESSAGE_THUMBNAIL_EDGE) {
          throw new Error('Invalid thumbnail dimensions')
        }
        // 非 PNG（或大尺寸照片）直接输出 JPEG(0.85)，且复用 saveAsync 产物路径不再整文件回读二次写盘（P7）。
        const format = mime === 'image/png' ? SaveFormat.PNG : SaveFormat.JPEG
        const saved = await image.saveAsync({ format, ...(format === SaveFormat.JPEG ? { compress: 0.85 } : {}) })
        generated = saved.uri
      } finally {
        image.release()
      }
    } finally {
      context.release()
    }
    keepGenerated = true
    return { uri: generated, release: () => { void remove(generated!) } }
  } catch (error) {
    // Small legacy images can still be decoded directly by React Native Image.
    if (bytes.byteLength > MAX_THUMBNAIL_BYTES) throw error
    keepSource = true
    return { uri: source, release: () => { void remove(source) } }
  } finally {
    if (!keepSource) await remove(source)
    if (!keepGenerated && generated !== undefined) await remove(generated)
  }
}
