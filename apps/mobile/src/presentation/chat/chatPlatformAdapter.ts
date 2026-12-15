import { createElement, type ChangeEvent, type ReactNode } from 'react'
import * as DocumentPicker from 'expo-document-picker'
import { Alert, BackHandler, Keyboard, Linking, Platform, Share } from 'react-native'
import type { EnterKeyMode } from '../settings/usePreferenceSettings.js'
import { createNativeBackNavigationPort } from '../../infrastructure/platform/native/backNavigationNative.js'
import { shouldSubmitWebEnter } from './imeGuard.js'

interface WebViewportBridge {
  readonly getSnapshot: () => { readonly keyboardVisible: boolean }
  readonly subscribe: (listener: (snapshot: { readonly keyboardVisible: boolean }) => void) => () => void
}

const readWebViewportBridge = (): WebViewportBridge | undefined =>
  (globalThis as unknown as { __JINGLUO_WEB_VIEWPORT__?: WebViewportBridge }).__JINGLUO_WEB_VIEWPORT__

export const isSoftwareKeyboardVisible = (): boolean =>
  Platform.OS === 'web' ? (readWebViewportBridge()?.getSnapshot().keyboardVisible === true) : Keyboard.isVisible()

export const subscribeWebKeyboardVisible = (callback: (visible: boolean) => void): (() => void) => {
  if (Platform.OS !== 'web') return () => undefined
  const bridge = readWebViewportBridge()
  if (!bridge) return () => undefined
  return bridge.subscribe((snapshot) => {
    callback(snapshot.keyboardVisible)
  })
}

// 关键修复：react-native-web 的 ScrollView._handleScroll 在 keyboardDismissMode === 'on-drag' 时
// 不会检查用户是否正在触摸拖拽，只要发生任何 DOM scroll 事件（包括软键盘弹出收缩 #root 引发的
// FlashList 尺寸重排与自动贴底滚动）就会无条件调用 dismissKeyboard() 强制 blur 当前输入框，
// 导致 iOS Safari / 主屏幕 Web App 点击输入框弹出键盘 130ms 后立即自动闪退收起。Web 端必须使用 'none'。
export const listKeyboardDismissMode = (): 'none' | 'interactive' | 'on-drag' =>
  Platform.OS === 'web' ? 'none' : Platform.OS === 'ios' ? 'interactive' : 'on-drag'

export const dismissKeyboard = (): void => {
  Keyboard.dismiss()
  if (Platform.OS === 'web' && typeof document !== 'undefined') {
    const active = document.activeElement as { readonly blur?: () => void } | null
    if (active && typeof active.blur === 'function') {
      try {
        active.blur()
      } catch {
        // ignore non-focusable activeElement
      }
    }
  }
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
  if (Platform.OS === 'web') {
    const bridge = readWebViewportBridge()
    if (!bridge) return () => undefined
    return bridge.subscribe(() => {
      callback()
    })
  }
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
  const normalized = (rawMime ?? '').trim()
  const base = (normalized === '' ? 'application/octet-stream' : normalized).toLowerCase().split(';', 1)[0]?.trim() ?? ''
  if (EXTENSION_GUESSED_IMAGE_MIMES.has(base)) return 'image/*'
  return normalized === '' ? 'application/octet-stream' : normalized
}

// 规避 iOS Safari `<input type="file">` 传入全通配符时的兼容性缺陷：
// 全通配 MIME 在部分 iOS WebKit 版本下会过滤掉无系统注册 MIME 的文档（如 .md / .jsonl / .docx），
// 仅在明确指定具体类型（如 image/* 或 .zip）时下发 accept 属性。
export const normalizeWebFileInputAccept = (accept: string | readonly string[] | undefined): string | undefined => {
  if (accept === undefined) return undefined
  const parts = (Array.isArray(accept) ? accept : [accept])
    .map((item) => String(item).trim())
    .filter((item) => item !== '' && item !== '*/*')
  return parts.length === 0 ? undefined : parts.join(',')
}

export const webFileToPickedDocument = (
  file: Blob & { readonly name?: string; readonly type?: string; readonly size?: number },
): PickedDocument => {
  let uri = ''
  if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
    try {
      uri = URL.createObjectURL(file)
    } catch {
      uri = ''
    }
  }
  return {
    uri,
    name: typeof file.name === 'string' && file.name !== '' ? file.name : 'attachment',
    mimeType: normalizeDocumentPickedMime(typeof file.type === 'string' && file.type !== '' ? file.type : undefined),
    size: typeof file.size === 'number' && Number.isFinite(file.size) ? file.size : 0,
    file,
  }
}

/**
 * 为输入栏草稿缩略图分配独立于 `readPickedResponsesImage` 的预览 `blob:` URL，
 * 避免选图解析器在 `finally` 中回收 `picked.uri` 导致 iOS Safari 缩略图加载断裂。
 */
export const createWebDraftThumbnailUrl = (picked: PickedDocument): {
  readonly url: string
  readonly owned: boolean
} => {
  if (picked.file !== undefined && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
    try {
      return { url: URL.createObjectURL(picked.file), owned: true }
    } catch {
      // 回退至原始 uri
    }
  }
  return { url: picked.uri, owned: false }
}

export const revokeWebDraftThumbnailUrl = (url: string): void => {
  if (url.startsWith('blob:') && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
    try {
      URL.revokeObjectURL(url)
    } catch {
      // ignore revoke faults
    }
  }
}

/**
 * 绕过 `expo-document-picker@58.0.5` Web 端两处致命缺陷的原生 DOM 文件选择器：
 *  1. `ExpoDocumentPicker.web.js` 使用 `input.style.display = 'none'` + 非受信任 `new MouseEvent('click')`，
 *     在 iOS Safari / 主屏幕 Web App (`WKWebView`) 触屏事件中会被 WebKit 静默拦截，且 Promise 永不 settle；
 *  2. 旧版 iOS Safari 关闭系统选图/文件面板时不派发 `cancel` 事件，本实现同时绑定 `window` 回焦兜底定时器，
 *     杜绝取消一次后 `picking.current` 永久锁死。
 */
export const pickWebFilesWithDomInput = (options: {
  readonly accept?: string | readonly string[]
  readonly multiple: boolean
  readonly doc?: Document
  readonly win?: Window
  readonly focusCancelDelayMs?: number
}): Promise<readonly File[] | null> =>
  new Promise((resolve) => {
    const doc = options.doc ?? (typeof document !== 'undefined' ? document : undefined)
    const win = options.win ?? (typeof window !== 'undefined' ? window : undefined)
    if (!doc || typeof doc.createElement !== 'function' || !doc.body) {
      resolve(null)
      return
    }

    const input = doc.createElement('input')
    input.type = 'file'
    input.multiple = options.multiple
    const normalizedAccept = normalizeWebFileInputAccept(options.accept)
    if (normalizedAccept !== undefined) {
      input.setAttribute('accept', normalizedAccept)
    }
    // 严禁使用 display: none（iOS WebKit 会拒绝激活隐藏文件控件），改用屏外 1x1 零透明固定定位
    input.style.position = 'fixed'
    input.style.left = '-9999px'
    input.style.top = '-9999px'
    input.style.width = '1px'
    input.style.height = '1px'
    input.style.opacity = '0'
    input.style.pointerEvents = 'none'
    input.tabIndex = -1
    input.setAttribute('aria-hidden', 'true')
    doc.body.appendChild(input)

    let settled = false
    let focusTimer: ReturnType<typeof setTimeout> | null = null
    const focusDelay = options.focusCancelDelayMs ?? 450

    const cleanup = (): void => {
      if (focusTimer !== null) {
        clearTimeout(focusTimer)
        focusTimer = null
      }
      input.removeEventListener('change', onChange)
      input.removeEventListener('cancel', onCancel)
      win?.removeEventListener?.('focus', onWindowFocus)
      try {
        input.remove()
      } catch {
        // ignore DOM removal faults
      }
    }

    const finish = (files: readonly File[] | null): void => {
      if (settled) return
      settled = true
      cleanup()
      resolve(files)
    }

    const onChange = (): void => {
      const list = input.files ? Array.from(input.files) : []
      finish(list.length === 0 ? null : list)
    }

    const onCancel = (): void => {
      finish(null)
    }

    const onWindowFocus = (): void => {
      if (settled || focusTimer !== null) return
      focusTimer = setTimeout(() => {
        focusTimer = null
        if (!settled) {
          const list = input.files ? Array.from(input.files) : []
          finish(list.length === 0 ? null : list)
        }
      }, focusDelay)
    }

    input.addEventListener('change', onChange)
    input.addEventListener('cancel', onCancel)
    win?.addEventListener?.('focus', onWindowFocus)

    try {
      input.click()
    } catch {
      finish(null)
    }
  })

/**
 * Web 端在「相册 / 文件」面板按钮上方铺设真实透明 `<input type="file" multiple>` 兄弟层：
 * 用户手指点击直接命中原生文件控件，不经 `Pressable` 的 `touchend.preventDefault()`，
 * 100% 免疫 iOS Safari、iOS 主屏幕 Web App (`WKWebView`) 与微信内置浏览器的手势激活拦截。
 */
export function renderWebDirectFileInputOverlay(options: {
  readonly enabled: boolean
  readonly filter: DocumentPickFilter
  readonly label: string
  readonly onFiles: (files: readonly File[], filter: DocumentPickFilter) => void
}): ReactNode {
  if (!options.enabled || !usesWebChatRenderer()) {
    return null
  }
  const accept = normalizeWebFileInputAccept(options.filter)
  return createElement('input', {
    type: 'file',
    multiple: true,
    ...(accept === undefined ? {} : { accept }),
    'aria-label': options.label,
    'data-web-direct-file-input': options.filter === 'image/*' ? 'library' : 'file',
    onChange: (event: ChangeEvent<HTMLInputElement>) => {
      const target = event.currentTarget
      const selected = target?.files ? Array.from(target.files) : []
      if (target) {
        try {
          target.value = ''
        } catch {
          // ignore value reset error
        }
      }
      if (selected.length > 0) {
        options.onFiles(selected, options.filter)
      }
    },
    style: {
      position: 'absolute',
      top: 0,
      right: 0,
      bottom: 0,
      left: 0,
      width: '100%',
      height: '100%',
      opacity: 0,
      margin: 0,
      padding: 0,
      cursor: 'pointer',
      zIndex: 3,
    },
  })
}

const canUseBrowserDomFilePicker = (): boolean =>
  usesWebChatRenderer() &&
  typeof document !== 'undefined' &&
  typeof document.createElement === 'function' &&
  Boolean(document.body)

export const pickDocumentWithSystemPicker: DocumentPickPort['pick'] = async (filter = '*/*') => {
  if (canUseBrowserDomFilePicker()) {
    const files = await pickWebFilesWithDomInput({ accept: filter, multiple: false })
    const first = files?.[0]
    return first === undefined ? null : webFileToPickedDocument(first)
  }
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
  if (canUseBrowserDomFilePicker()) {
    const files = await pickWebFilesWithDomInput({ accept: filter, multiple: true })
    if (!files || files.length === 0) return null
    return files.map((file) => webFileToPickedDocument(file))
  }
  const result = await DocumentPicker.getDocumentAsync({
    type: filter,
    copyToCacheDirectory: true,
    multiple: true,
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
