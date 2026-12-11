import type { ResolvedAttachment } from '@jingluo/core/assets'
import { imageMimeOf, MAX_RESPONSES_IMAGE_BYTES } from './responsesImages.js'

const unavailable = (label = '图片原件不可用') => ({ state: 'unavailable', label } as const)
type Lease = { readonly uri: string; readonly release: () => void }
type Preview = ({ readonly state: 'ready'; readonly openOriginal?: () => Promise<Preview> } & Lease) | ReturnType<typeof unavailable>
type MakeNativeImage = (bytes: Uint8Array, mime: string, original: boolean) => Promise<Lease>
const MAX_IDLE_THUMBNAILS = 32
const scopes = new WeakMap<object, number>()
let scopeSerial = 0
const thumbnails = new Map<string, { preview: Promise<Preview>; users: number }>()
// 允许最多 2 路并发缩略图解码（P7），消除多图气泡排队串行卡顿。
const DECODE_CONCURRENCY = 2
const decodeLanes: Promise<void>[] = Array.from({ length: DECODE_CONCURRENCY }, () => Promise.resolve())
let decodeCursor = 0

const rasterMimeOf = (bytes: Uint8Array): string | undefined => {
  // Historical photos can have blank/octet-stream metadata. Never generate a URI for active content.
  const gif = bytes.length >= 13 && (String.fromCharCode(...bytes.subarray(0, 6)) === 'GIF87a' ||
    String.fromCharCode(...bytes.subarray(0, 6)) === 'GIF89a')
  return gif ? 'image/gif' : imageMimeOf(bytes)
}

const makeWebPreview = (bytes: Uint8Array, mime: string): Lease => {
  const uri = URL.createObjectURL(new Blob([Uint8Array.from(bytes)], { type: mime }))
  let released = false
  return {
    uri,
    release: () => {
      if (released) return
      released = true
      URL.revokeObjectURL(uri)
    },
  }
}

const trimThumbnails = () => {
  const idle = [...thumbnails].filter(([, entry]) => entry.users === 0)
  for (const [key, entry] of idle.slice(0, Math.max(0, idle.length - MAX_IDLE_THUMBNAILS))) {
    thumbnails.delete(key)
    void entry.preview.then((result) => { if (result.state === 'ready') result.release() })
  }
}

const leasedThumbnail = async (key: string, make: () => Promise<Preview>): Promise<Preview> => {
  let entry = thumbnails.get(key)
  if (entry === undefined) {
    const lane = decodeCursor++ % DECODE_CONCURRENCY
    const preview = decodeLanes[lane]!.then(make)
    decodeLanes[lane] = preview.then(() => {}, () => {})
    entry = { preview, users: 0 }
  } else {
    thumbnails.delete(key)
  }
  thumbnails.set(key, entry)
  entry.users++
  const result = await entry.preview
  if (result.state === 'unavailable') {
    if (thumbnails.get(key) === entry) thumbnails.delete(key)
    return result
  }
  let released = false
  return {
    ...result,
    release: () => {
      if (released) return
      released = true
      entry.users--
      trimThumbnails()
    },
  }
}

const defaultNativeImage: MakeNativeImage = async (bytes, mime, original) =>
  (await import('./messageImagePreviewNative.js')).makeNativeMessageImage(bytes, mime, original)

/** The cache is scoped to the attachment store and the actual persisted file ID. */
export const createMessageImagePreviewResolver = (
  resolve: (id: string) => Promise<ResolvedAttachment>,
  web: boolean,
  readDraftBytes?: (id: string) => Uint8Array | undefined,
  scope: object = resolve,
  makeNativeImage: MakeNativeImage = defaultNativeImage,
) => {
  const scopeId = scopes.get(scope) ?? ++scopeSerial
  scopes.set(scope, scopeId)
  const previewFor = async (id: string, variant: 'thumbnail' | 'original' = 'thumbnail'): Promise<Preview> => {
    const draft = readDraftBytes?.(id)
    const prepare = async (): Promise<Preview> => {
      try {
        const result = draft === undefined ? await resolve(id) : undefined
        if (result?.state === 'missing') return unavailable(result.label)
        const bytes = draft ?? result?.bytes
        if (bytes === undefined) return unavailable()
        const mime = rasterMimeOf(bytes)
        if (mime === undefined) return unavailable('无法预览此图片')
        if (!web && bytes.byteLength > MAX_RESPONSES_IMAGE_BYTES) return unavailable('图片太大，无法预览')
        const preview = web ? makeWebPreview(bytes, mime) : await makeNativeImage(bytes, mime, variant === 'original')
        return { state: 'ready', ...preview }
      } catch {
        return unavailable()
      }
    }
    // Drafts can be discarded without ever reaching the attachment store.
    if (web || variant === 'original' || draft !== undefined) return prepare()
    return leasedThumbnail(`${scopeId}:${id}`, prepare)
  }
  return async (id: string): Promise<Preview> => {
    const preview = await previewFor(id)
    return preview.state === 'ready' && !web
      ? { ...preview, openOriginal: () => previewFor(id, 'original') }
      : preview
  }
}
