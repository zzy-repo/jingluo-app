import * as DocumentPicker from 'expo-document-picker'
import { Alert, BackHandler, Keyboard, Linking, Platform, Share } from 'react-native'
import type { EnterKeyMode } from '../settings/usePreferenceSettings.js'
import { createNativeBackNavigationPort } from '../../infrastructure/platform/native/backNavigationNative.js'
import { shouldSubmitWebEnter } from './imeGuard.js'

export const isSoftwareKeyboardVisible = (): boolean => Platform.OS !== 'web' && Keyboard.isVisible()

export const listKeyboardDismissMode = (): 'interactive' | 'on-drag' =>
  Platform.OS === 'ios' ? 'interactive' : 'on-drag'

export const dismissKeyboard = (): void => {
  Keyboard.dismiss()
}

export const usesWebChatRenderer = (): boolean => Platform.OS === 'web'

export const multilineInputNeedsMirror = usesWebChatRenderer

export const supportsNativeDrawerSwipe = (): boolean => !usesWebChatRenderer()

export const voiceInputAvailable = (): boolean => {
  if (Platform.OS !== 'web') return true
  if (typeof window === 'undefined') return true
  return window.isSecureContext === true
}

export function subscribeToDrawerHardwareBack(close: () => void): (() => void) | undefined {
  if (usesWebChatRenderer()) return
  return createNativeBackNavigationPort({ backHandler: BackHandler }).subscribe(close)
}

export function bindWebEscapeClose(enabled: boolean, onClose: () => void): (() => void) | undefined {
  if (!enabled || !usesWebChatRenderer() || typeof document === 'undefined') return undefined
  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key !== 'Escape') return
    event.preventDefault()
    onClose()
  }
  document.addEventListener('keydown', onKeyDown)
  return () => {
    document.removeEventListener('keydown', onKeyDown)
  }
}

export function subscribeToKeyboardLayoutChange(callback: () => void): () => void {
  const shown = Keyboard.addListener('keyboardDidShow', callback)
  const hidden = Keyboard.addListener('keyboardDidHide', callback)
  return () => {
    shown.remove()
    hidden.remove()
  }
}

type WebComposerActions = {
  readonly enterKeyMode: EnterKeyMode
  readonly onCompositionStart: () => void
  readonly onCompositionEnd: () => void
  readonly onSubmit: () => void
}

export function bindWebComposerKeyboard(input: unknown, actions: () => WebComposerActions): (() => void) | undefined {
  if (!usesWebChatRenderer() || typeof HTMLElement === 'undefined' || !(input instanceof HTMLElement)) return

  let composing = false
  const start = () => {
    composing = true
    actions().onCompositionStart()
  }
  const end = () => {
    if (!composing) return
    composing = false
    actions().onCompositionEnd()
  }
  const keyDown = (event: KeyboardEvent) => {
    const { enterKeyMode, onSubmit } = actions()
    if (!shouldSubmitWebEnter(enterKeyMode, event, composing)) return
    event.preventDefault()
    if (!event.repeat) onSubmit()
  }
  input.addEventListener('compositionstart', start)
  input.addEventListener('compositionend', end)
  input.addEventListener('blur', end)
  input.addEventListener('keydown', keyDown)
  return () => {
    input.removeEventListener('compositionstart', start)
    input.removeEventListener('compositionend', end)
    input.removeEventListener('blur', end)
    input.removeEventListener('keydown', keyDown)
    end()
  }
}

export interface TextSharePort {
  shareText(text: string): Promise<boolean>
}

export const createSystemSharePort = (): TextSharePort => ({
  shareText: async (text: string): Promise<boolean> => {
    if (typeof document !== 'undefined') return false
    return Share.share({ message: text }).then(
      () => true,
      () => false,
    )
  },
})

export const systemSharePort: TextSharePort = createSystemSharePort()

export const openExternalUrl = (url: string): Promise<void> => Linking.openURL(url)

export const showNotice = (message: string): void => {
  Alert.alert(message)
}

export const copyTextWithFeedback = async (
  copy: () => Promise<void>,
  notify: (message: string) => void,
  failureMessage: string,
): Promise<boolean> => {
  try {
    await copy()
    return true
  } catch {
    notify(failureMessage)
    return false
  }
}

export interface PickedDocument {
  readonly uri: string
  readonly name: string
  readonly mimeType: string
  readonly size: number
  readonly file?: Blob
}

export type DocumentPickFilter = 'image/*' | '*/*'

export interface DocumentPickPort {
  pick(filter?: DocumentPickFilter): Promise<PickedDocument | null>
  pickMultiple?(filter?: DocumentPickFilter): Promise<readonly PickedDocument[] | null>
}

const EXTENSION_GUESSED_IMAGE_MIMES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/pjpeg',
  'image/png',
  'image/x-png',
  'image/webp',
  'image/gif',
])

/**
 * 系统文件选择器（DocumentPicker）通常只按扩展名猜图片 MIME；
 * 社交软件/浏览器导出的 WebP/PNG 常被保存为 `.jpg`，交给下游按文件头魔数识别真实格式，避免误报损坏。
 */
export const normalizeDocumentPickedMime = (rawMime: string | undefined): string => {
  const normalized = (rawMime ?? 'application/octet-stream').trim().toLowerCase().split(';', 1)[0]?.trim() ?? ''
  if (EXTENSION_GUESSED_IMAGE_MIMES.has(normalized)) return 'image/*'
  return rawMime ?? 'application/octet-stream'
}

export const pickDocumentWithSystemPicker: DocumentPickPort['pick'] = async (filter = '*/*') => {
  const result = await DocumentPicker.getDocumentAsync({
    type: filter,
    copyToCacheDirectory: true,
    multiple: false,
    base64: false,
  })
  if (result.canceled) return null
  const asset = result.assets[0]
  if (asset === undefined) return null
  return {
    uri: asset.uri,
    name: asset.name,
    mimeType: normalizeDocumentPickedMime(asset.mimeType),
    size: asset.size ?? 0,
    ...(asset.file === undefined ? {} : { file: asset.file }),
  }
}

export const pickDocumentsWithSystemPicker: NonNullable<DocumentPickPort['pickMultiple']> = async (filter = '*/*') => {
  const result = await DocumentPicker.getDocumentAsync({
    type: filter,
    copyToCacheDirectory: true,
    multiple: filter === 'image/*',
    base64: false,
  })
  if (result.canceled || !Array.isArray(result.assets) || result.assets.length === 0) return null
  return result.assets.map((asset) => ({
    uri: asset.uri,
    name: asset.name,
    mimeType: normalizeDocumentPickedMime(asset.mimeType),
    size: asset.size ?? 0,
    ...(asset.file === undefined ? {} : { file: asset.file }),
  }))
}

export const createExpoDocumentPickPort = (): DocumentPickPort => ({
  pick: pickDocumentWithSystemPicker,
  pickMultiple: pickDocumentsWithSystemPicker,
})

export const expoDocumentPickPort: DocumentPickPort = createExpoDocumentPickPort()
