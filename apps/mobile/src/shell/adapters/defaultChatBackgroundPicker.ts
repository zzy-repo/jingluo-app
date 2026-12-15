import * as DocumentPicker from 'expo-document-picker'
import { pickWebFilesWithDomInput } from '../../presentation/chat/chatPlatformAdapter.js'

/** The native URI is only the picker-owned temporary copy, never an external URL to fetch. */
export const pickBackgroundImage = async (web = false) => {
  if (web && typeof document !== 'undefined' && typeof document.createElement === 'function' && document.body) {
    const files = await pickWebFilesWithDomInput({ accept: 'image/*', multiple: false })
    const file = files?.[0]
    if (file === undefined) return null
    if (typeof File === 'function' && file instanceof File) return { kind: 'web', file } as const
  }
  const picked = await DocumentPicker.getDocumentAsync({
    type: ['image/*'],
    copyToCacheDirectory: true,
    multiple: false,
    base64: false,
  })
  const asset = picked.canceled ? undefined : picked.assets[0]
  if (asset === undefined) return null
  if (web) {
    if (asset.uri.startsWith('blob:')) URL.revokeObjectURL(asset.uri)
    if (typeof File === 'function' && asset.file instanceof File) return { kind: 'web', file: asset.file } as const
  } else if (asset.uri.startsWith('file://')) {
    return { kind: 'native', uri: asset.uri, ...(typeof asset.size === 'number' ? { size: asset.size } : {}) } as const
  }
  throw new Error('No usable background selection')
}
