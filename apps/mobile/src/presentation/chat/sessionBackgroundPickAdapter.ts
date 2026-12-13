import * as DocumentPicker from 'expo-document-picker'

import { compressChatBackground } from '../../../../../src/services/chat/sessionBackground/index.js'
import type { PickedSessionBackgroundImage } from './useChatSessionBackground.js'

const tryCreateBlobPreview = (
  blob: Blob,
): { readonly previewUri: string | null; readonly releasePreview?: () => void } => {
  if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
    return { previewUri: null }
  }
  try {
    const previewUri = URL.createObjectURL(blob)
    return {
      previewUri,
      releasePreview: () => {
        try {
          URL.revokeObjectURL(previewUri)
        } catch {
          // ignore revoke faults
        }
      },
    }
  } catch {
    return { previewUri: null }
  }
}

export const pickSessionBackgroundImage = async (): Promise<PickedSessionBackgroundImage | null> => {
  const picked = await DocumentPicker.getDocumentAsync({
    type: ['image/*'],
    copyToCacheDirectory: true,
    multiple: false,
    base64: false,
  })
  const asset = picked.canceled ? undefined : picked.assets[0]
  if (asset === undefined) return null

  const candidate: unknown = (asset as { readonly file?: unknown }).file
  if (typeof File === 'function' && candidate instanceof File) {
    if (typeof asset.uri === 'string' && asset.uri.startsWith('blob:')) {
      try {
        URL.revokeObjectURL(asset.uri)
      } catch {
        // ignore revoke faults
      }
    }
    const blob = await compressChatBackground(candidate)
    return { data: blob, ...tryCreateBlobPreview(blob) }
  }

  const { compressPickedSessionBackgroundNative } = await import(
    '../../shell/adapters/defaultChatBackgroundNative.js'
  )
  return compressPickedSessionBackgroundNative(
    asset.uri,
    typeof asset.size === 'number' ? asset.size : undefined,
  )
}
