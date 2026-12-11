import * as DocumentPicker from 'expo-document-picker'
import { ImageManipulator, SaveFormat } from 'expo-image-manipulator'

import { compressChatBackground } from '../../../../../src/services/chat/sessionBackground/index.js'

const MAX_EDGE_PX = 1600
const JPEG_QUALITY = 0.85

export const pickSessionBackgroundImage = async (): Promise<Blob | null> => {
  const picked = await DocumentPicker.getDocumentAsync({ type: ['image/*'], copyToCacheDirectory: true, multiple: false })
  const asset = picked.canceled ? undefined : picked.assets[0]
  if (asset === undefined) return null

  const candidate: unknown = (asset as { readonly file?: unknown }).file
  if (typeof File === 'function' && candidate instanceof File) {
    return compressChatBackground(candidate)
  }

  const context = ImageManipulator.manipulate(asset.uri, { maxWidth: MAX_EDGE_PX, maxHeight: MAX_EDGE_PX })
  let rendered = await context.renderAsync()
  try {
    if (rendered.width > MAX_EDGE_PX || rendered.height > MAX_EDGE_PX) {
      const resize = rendered.width >= rendered.height ? { width: MAX_EDGE_PX } : { height: MAX_EDGE_PX }
      rendered.release()
      context.reset().resize(resize)
      rendered = await context.renderAsync()
    }
    const manipulated = await rendered.saveAsync({ format: SaveFormat.JPEG, compress: JPEG_QUALITY })
    return await fetch(manipulated.uri).then((r) => r.blob())
  } finally {
    rendered.release()
    context.release()
  }
}
