import { Platform, Share } from 'react-native'

import { createExpoDataManagementIo } from '../settings/dataManagementAdapter.js'

export type ArchiveDelivery = 'download' | 'shared' | 'cache'

export type DiagnosticTextDelivery =
  | { readonly ok: true; readonly status: 'download' | 'shared' | 'text-shared' }
  | { readonly ok: false; readonly status: 'canceled' | 'unavailable' | 'failed'; readonly reason?: string }

const REVOKE_DELAY_MS = 30_000

const isMobileTouchBrowser = (): boolean => {
  const g = globalThis as {
    navigator?: { maxTouchPoints?: number; userAgent?: string }
    matchMedia?: (q: string) => { matches: boolean }
  }
  if (typeof g.matchMedia === 'function' && g.matchMedia('(pointer: coarse)').matches) {
    return true
  }
  return (g.navigator?.maxTouchPoints ?? 0) > 0 && /Mobile|Android|iPhone|iPad|MicroMessenger/i.test(g.navigator?.userAgent ?? '')
}

/**
 * 手机端内置 WebView（微信 / 抖音 / 旧版 iOS Safari）常静默丢弃 blob `<a download>`：
 * 若检测到触屏移动浏览器且支持 Web Share API Level 2 文件分享，优先拉起原生系统「存储到文件 / 分享」面板。
 */
const tryShareFileOnMobileBrowser = async (
  bytes: Uint8Array,
  fileName: string,
  mimeType: string,
): Promise<'shared' | 'canceled' | 'unsupported'> => {
  if (!isMobileTouchBrowser() || typeof File !== 'function') {
    return 'unsupported'
  }
  const nav = (globalThis as {
    navigator?: {
      canShare?: (data: { files: File[] }) => boolean
      share?: (data: { files: File[]; title?: string }) => Promise<void>
    }
  }).navigator
  if (typeof nav?.canShare !== 'function' || typeof nav?.share !== 'function') {
    return 'unsupported'
  }
  try {
    const copy = new Uint8Array(bytes.byteLength)
    copy.set(bytes)
    const file = new File([copy], fileName, { type: mimeType })
    if (!nav.canShare({ files: [file] })) {
      return 'unsupported'
    }
    await nav.share({ files: [file], title: fileName })
    return 'shared'
  } catch (error) {
    const name = (error as { name?: unknown } | null)?.name
    if (name === 'AbortError') {
      return 'canceled'
    }
    return 'unsupported'
  }
}

const triggerBrowserDownload = (blob: Blob, fileName: string): void => {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = fileName
  link.rel = 'noopener'
  link.style.display = 'none'
  document.body.appendChild(link)
  link.click()
  link.remove()
  setTimeout(() => {
    URL.revokeObjectURL(url)
  }, REVOKE_DELAY_MS)
}

export const deliverArchiveZip = async (input: {
  readonly bytes: Uint8Array
  readonly fileName: string
}): Promise<ArchiveDelivery> => {
  if (Platform.OS === 'web') {
    const copy = new Uint8Array(input.bytes.byteLength)
    copy.set(input.bytes)
    const mobileShare = await tryShareFileOnMobileBrowser(copy, input.fileName, 'application/zip')
    if (mobileShare === 'shared') {
      return 'shared'
    }
    const blob = new Blob([copy], { type: 'application/zip' })
    triggerBrowserDownload(blob, input.fileName)
    return 'download'
  }
  const { shared } = await createExpoDataManagementIo().saveZip(input)
  return shared ? 'shared' : 'cache'
}

export const deliverDiagnosticTextFile = async (input: {
  readonly content: string
  readonly fileName: string
  readonly dialogTitle?: string
}): Promise<DiagnosticTextDelivery> => {
  if (Platform.OS === 'web') {
    if (typeof Blob === 'undefined' || typeof URL === 'undefined' || typeof document === 'undefined') {
      return { ok: false, status: 'unavailable', reason: 'browser-download-unavailable' }
    }
    try {
      const encoded = new TextEncoder().encode(input.content)
      const mobileShare = await tryShareFileOnMobileBrowser(encoded, input.fileName, 'text/plain;charset=utf-8')
      if (mobileShare === 'shared') {
        return { ok: true, status: 'shared' }
      }
      if (mobileShare === 'canceled') {
        return { ok: false, status: 'canceled' }
      }
      const blob = new Blob([input.content], { type: 'text/plain;charset=utf-8' })
      triggerBrowserDownload(blob, input.fileName)
      return { ok: true, status: 'download' }
    } catch (error) {
      return {
        ok: false,
        status: 'failed',
        reason: error instanceof Error ? error.message : String(error),
      }
    }
  }
  try {
    const io = createExpoDataManagementIo()
    const saved = io.saveText === undefined ? { shared: false } : await io.saveText(input)
    if (saved.shared) {
      return { ok: true, status: 'shared' }
    }
    const fallback = await Share.share({
      message: input.content,
      ...(input.dialogTitle === undefined ? {} : { title: input.dialogTitle }),
    })
    if (fallback.action === Share.dismissedAction) {
      return { ok: false, status: 'canceled' }
    }
    return { ok: true, status: 'text-shared' }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (/cancel/i.test(message)) {
      return { ok: false, status: 'canceled' }
    }
    return { ok: false, status: 'failed', reason: message }
  }
}
