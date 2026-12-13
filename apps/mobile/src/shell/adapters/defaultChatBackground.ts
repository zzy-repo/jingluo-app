import type { ChatBackgroundFault, ChatBackgroundPreview, ChatBackgroundUriPort } from '@jingluo/contracts/storage'
import type { SqliteDriverPort } from '@jingluo/infrastructure/storage/sqlite'
import { tableSchemaVersion } from '@jingluo/infrastructure/storage/sqlite/dbSchema'

// Same fixed key written by legacy IDB and its bridge; session-specific keys are never touched.
const BACKGROUND_KEY = 'chat-background'
export const BACKGROUND_EDGE = 1600
export const BACKGROUND_JPEG_QUALITY = 0.85
export const MAX_PICKED_BACKGROUND_BYTES = 20 * 1024 ** 2
export const MAX_BACKGROUND_BYTES = 4 * 1024 ** 2

export class ChatBackgroundError extends Error {
  readonly kind: ChatBackgroundFault

  constructor(kind: ChatBackgroundFault) {
    super(kind)
    this.name = 'ChatBackgroundError'
    this.kind = kind
  }
}

export type RasterMime = 'image/jpeg' | 'image/png'
const matches = (bytes: Uint8Array, offset: number, values: readonly number[]) =>
  offset >= 0 &&
  offset + values.length <= bytes.length &&
  values.every((value, index) => bytes[offset + index] === value)

export const backgroundMime = (bytes: Uint8Array): RasterMime => {
  if (bytes.length >= 33 && matches(bytes, 0, [137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82])) {
    return 'image/png'
  }
  if (bytes.length >= 8 && matches(bytes, 0, [255, 216, 255]) && matches(bytes, bytes.length - 2, [255, 217])) {
    return 'image/jpeg'
  }
  throw new ChatBackgroundError('invalid-image')
}

/**
 * 原生选图解码前的魔数校验：允许标准 JPEG 及带尾部 XMP / Motion Photo 数据的相机实拍 JPEG、
 * PNG、WebP、HEIF/HEIC/AVIF、GIF、BMP（交由 `ImageManipulator` 统一缩放并重编码为干净 JPEG），
 * 同时拒绝任意非光栅图片字节。
 */
export const assertSupportedPickedImageBytes = (bytes: Uint8Array): void => {
  const isPng =
    bytes.length >= 33 && matches(bytes, 0, [137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82])
  const isJpeg = bytes.length >= 8 && matches(bytes, 0, [255, 216, 255])
  const isWebp =
    bytes.length >= 16 && matches(bytes, 0, [82, 73, 70, 70]) && matches(bytes, 8, [87, 69, 66, 80])
  const isGif =
    bytes.length >= 14 &&
    matches(bytes, 0, [71, 73, 70, 56]) &&
    (bytes[4] === 55 || bytes[4] === 57) &&
    bytes[5] === 97
  const isBmp = bytes.length >= 26 && matches(bytes, 0, [66, 77])
  const isHeifFamily = bytes.length >= 16 && matches(bytes, 4, [102, 116, 121, 112])
  if (isPng || isJpeg || isWebp || isGif || isBmp || isHeifFamily) {
    return
  }
  throw new ChatBackgroundError('invalid-image')
}

export type DefaultBackgroundMedia = {
  compressPicked(uri: string, reportedSize?: number): Promise<Uint8Array>
  discardPicked(uri: string): Promise<void>
  preparePreview(bytes: Uint8Array, mime: RasterMime): Promise<ChatBackgroundPreview>
}

/** Active workspace only. Uses its revision-wrapped driver and the existing app_assets row. */
export const createDefaultChatBackgroundPort = (
  driver: SqliteDriverPort,
  now: () => number,
  media: DefaultBackgroundMedia,
): ChatBackgroundUriPort => ({
  async read() {
    // Bound the BLOB before transferring it through the SQLite bridge.
    const row = await (await driver.prepare(
      'SELECT CASE WHEN length(bytes) <= ? THEN bytes ELSE NULL END AS bytes, mime_type FROM app_assets WHERE key = ?',
    )).get([MAX_BACKGROUND_BYTES, BACKGROUND_KEY])
    if (row === undefined) return null
    if (!(row.bytes instanceof Uint8Array)) throw new ChatBackgroundError('too-large')
    const mime = backgroundMime(row.bytes)
    // Some legacy Blob descriptors omitted their type. Sniff only our two raster formats.
    if (row.mime_type !== mime && row.mime_type !== '' && row.mime_type !== 'application/octet-stream') {
      throw new ChatBackgroundError('invalid-image')
    }
    return media.preparePreview(row.bytes, mime)
  },
  async writePicked(uri, size, isCurrent = () => true) {
    if (!isCurrent()) {
      await media.discardPicked(uri)
      throw new ChatBackgroundError('unavailable')
    }
    const bytes = await media.compressPicked(uri, size)
    if (bytes.length > MAX_BACKGROUND_BYTES) throw new ChatBackgroundError('too-large')
    if (backgroundMime(bytes) !== 'image/jpeg') throw new ChatBackgroundError('invalid-image')
    const next = await media.preparePreview(bytes, 'image/jpeg')
    try {
      const statement = await driver.prepare(`INSERT INTO app_assets (key, bytes, mime_type, updated_at, schema_version)
        VALUES (?, ?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET
          bytes = excluded.bytes, mime_type = excluded.mime_type, updated_at = excluded.updated_at,
          schema_version = excluded.schema_version`)
      if (!isCurrent()) throw new ChatBackgroundError('unavailable')
      await statement.run([BACKGROUND_KEY, bytes, 'image/jpeg', now(), tableSchemaVersion('app_assets')])
    } catch (error) {
      next.release()
      throw error
    }
    return next
  },
  discardPicked: (uri) => media.discardPicked(uri),
  async clear() {
    await (await driver.prepare('DELETE FROM app_assets WHERE key = ?')).run([BACKGROUND_KEY])
  },
})
