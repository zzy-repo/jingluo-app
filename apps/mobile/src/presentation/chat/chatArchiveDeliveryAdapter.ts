import { Platform, Share } from 'react-native'

import { createExpoDataManagementIo } from '../settings/dataManagementAdapter.js'

export type ArchiveDelivery = 'download' | 'shared' | 'cache'

export type DiagnosticTextDelivery =
  | { readonly ok: true; readonly status: 'download' | 'shared' | 'text-shared' }
  | { readonly ok: false; readonly status: 'canceled' | 'unavailable' | 'failed'; readonly reason?: string }

const REVOKE_DELAY_MS = 10_000

const triggerBrowserDownload = (blob: Blob, fileName: string): void => {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = fileName
  link.rel = 'noopener'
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
    // 复制一份独立缓冲区：`zipArchive` 返回的视图可能只是大 buffer 的一段，直接交给 Blob 会截错
    const blob = new Blob([new Uint8Array(input.bytes)], { type: 'application/zip' })
    triggerBrowserDownload(blob, input.fileName)
    return 'download'
  }
  // 原生：复用设置页那套「写缓存 + 系统分享」，参数形状逐字相同（bytes / fileName）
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
