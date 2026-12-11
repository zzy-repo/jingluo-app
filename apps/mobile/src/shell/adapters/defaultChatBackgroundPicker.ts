import * as DocumentPicker from 'expo-document-picker'

/** The native URI is only the picker-owned temporary copy, never an external URL to fetch. */
export const pickBackgroundImage = async (web = false) => {
  const picked = await DocumentPicker.getDocumentAsync({
    type: web ? ['image/*'] : ['image/jpeg', 'image/png'],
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
    return { kind: 'native', uri: asset.uri, ...(asset.size === undefined ? {} : { size: asset.size }) } as const
  }
  throw new Error('No usable background selection')
}
