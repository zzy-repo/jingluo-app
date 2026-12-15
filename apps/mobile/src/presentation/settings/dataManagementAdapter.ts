/**
 * 「数据管理」页的平台适配器（Controller 侧的 IO 实现；**本文件是这四个平台能力的唯一落点**）。
 *
 * Issue #21 第 3 条：原先 `useDataManagement.ts` 一个文件里同时 import 了
 * `expo-document-picker`（选文件）、`expo-file-system`（读 / 写缓存）、`expo-sharing`（系统分享）
 * 外加一个裸 `fetch(`（从链接下载备份包），还用了 `Alert` 弹「选哪种导入方式」。
 * 那是把「平台分支 + 网络 IO + 对话框」三样东西一起塞进了 presentation 的钩子：
 *   · 钩子从此不能在裸 Node 里加载（import 一次就要先有 React Native 运行时）；
 *   · 换个介质（Web / 桌面）等于改 presentation；
 *   · `tests/unit/guard-ui-layer-boundaries.test.mjs` 的 UI-PRES-LEAK 规则正是冲着这条来的。
 *
 * 现在口径：**端口在 `DataManagementIo`，实现在本文件**（文件名以 `Adapter` 结尾，
 * 是那条规则唯一认的适配器豁免形状；豁免会打在门禁 stdout 上，不会静默消失）。
 * ZIP 冲突模式由页面弹窗提供，文件选择、下载和分享通过这个 IO 端口执行。
 *
 * 错误口径保持不变：本文件的失败一律 `throw`，抛出的 `message` 是中性的技术事实
 * （例如 `服务器返回 404`），由钩子拼上「读取失败 / 下载失败 / 导出失败」前缀后上屏。
 */
import * as DocumentPicker from 'expo-document-picker'
// 平台文件 I/O 只经 packages/infrastructure（门禁 MONO-PLATFORM-ISOLATION，feat/v1-merge-core Phase 6）
// 采用命名空间导入以兼容仅局部 stub `readUriBytes` / `writeCacheBytes` 的存量单元测试。
import { readUriBytes, writeCacheBytes } from '@jingluo/infrastructure/filesystem/native'
import * as NativeFs from '@jingluo/infrastructure/filesystem/native'
import * as Sharing from 'expo-sharing'

import { createNativeExportCacheIo, removeImportCopy } from '../data-protection/exportCacheNativeIo.js'
import {
  deliverExportFile,
  readImportCopyThenDiscard,
  sweepExportCacheQuietly,
  uniqueDiagnosticTxtCacheName,
  uniqueExportZipCacheName,
} from '../data-protection/exportCacheSweep.js'
import type { ArchiveEntrySpillStore, ZipRandomAccessSource } from './archiveZip.js'
import { downloadBytesInBrowser, isBrowserHost, readBrowserFileBytes } from './browserDownloadAdapter.js'
import {
  assertImportArchiveSize,
  ImportTooLargeError,
  planDownloadGate,
} from './dataManagementRuntime.js'
import { DEFAULT_MAX_IMPORT_BYTES } from '@jingluo/contracts/limits'
import { HistoryLinkHttpError, isOfficialObsZipLink } from './historyZipLink.js'
import { Platform } from 'react-native'
import { pickWebFilesWithDomInput } from '../chat/chatPlatformAdapter.js'

/**
 * 「数据管理」需要的全部平台能力。钩子只认识这个形状：
 * 没有任何一个方法暴露 uri / 编码 / MIME —— 那些都是平台细节。
 */
export interface StagedZipImportHandle {
  readonly source: ZipRandomAccessSource
  readonly spill?: ArchiveEntrySpillStore & { cleanup(): Promise<void> }
  /** 关闭源句柄并删除导入副本（可早于 spill 清理调用） */
  releaseSource(): Promise<void>
  /** 清理全部导入暂存与溢出文件（幂等） */
  cleanup(): Promise<void>
}

export type ArchiveByteProgress = {
  readonly loaded: number
  readonly total: number | undefined
}

export interface DataManagementIo {
  /** 选一个 ZIP 并读出字节；用户取消回 `null`（不是错误） */
  pickZip(): Promise<Uint8Array | null>
  /** 大包防 OOM：选一个 ZIP 并返回随机切片句柄与磁盘溢出池，零整包读入 JS 堆 */
  pickZipSource?(): Promise<StagedZipImportHandle | null>
  /** 从 http(s) 链接下载 ZIP；失败时 `throw`（`message` 里带 HTTP 状态码） */
  downloadZip(url: string, signal?: AbortSignal, onProgress?: (progress: ArchiveByteProgress) => void): Promise<Uint8Array>
  /** 大包防 OOM：流式下载 ZIP 到私有暂存文件并返回随机切片句柄与磁盘溢出池 */
  downloadZipSource?(url: string, signal?: AbortSignal, onProgress?: (progress: ArchiveByteProgress) => void): Promise<StagedZipImportHandle>
  /**
   * 把 ZIP 写到本机缓存并发起系统分享。
   * `shared: false` 时，`fileName` 是保存在缓存里的实际文件名。
   */
  saveZip(input: { readonly bytes: Uint8Array; readonly fileName: string }): Promise<{ readonly shared: boolean; readonly fileName?: string }>
  /** 大包防 OOM：按块流式写入缓存 ZIP 文件并发起分享（返回 `empty: true` 时不落空文件） */
  saveZipStream?<T>(input: {
    readonly fileName: string
    readonly produce: (onChunk: (chunk: Uint8Array) => Promise<void>) => Promise<{ readonly empty: boolean; readonly value: T }>
  }): Promise<{ readonly empty: boolean; readonly shared: boolean; readonly fileName?: string; readonly value: T }>
  saveText?(input: { readonly content: string; readonly fileName: string; readonly dialogTitle?: string }): Promise<{ readonly shared: boolean; readonly fileName?: string }>
}

/** 选文件时允许的 MIME（与旧实现逐字一致；放宽会让用户选到非 ZIP 文件才在解压时失败） */
const ZIP_MIME_TYPES = ['application/zip', 'application/x-zip-compressed', 'application/octet-stream']
const LINK_DOWNLOAD_TIMEOUT_MS = 60_000

export interface BoundedZipDownloadOptions {
  readonly fetchResponse?: (url: string, init: Pick<RequestInit, 'signal' | 'redirect' | 'credentials'>) => Promise<Pick<Response, 'ok' | 'status' | 'headers' | 'body'>>
  readonly signal?: AbortSignal
  readonly limitBytes?: number
  readonly timeoutMs?: number
  readonly onProgress?: (progress: ArchiveByteProgress) => void
}

const abortError = (message: string, name: 'AbortError' | 'TimeoutError'): Error => {
  const error = new Error(message)
  error.name = name
  return error
}

export interface BoundedZipSinkOptions extends BoundedZipDownloadOptions {
  readonly onChunk: (chunk: Uint8Array) => void | Promise<void>
}

/** Stream a bounded ZIP body into a caller-provided chunk sink (disk or memory) without arrayBuffer/blob buffering. */
export const streamZipBounded = async (
  url: string,
  options: BoundedZipSinkOptions,
): Promise<number> => {
  const limitBytes = options.limitBytes ?? DEFAULT_MAX_IMPORT_BYTES
  const timeoutMs = options.timeoutMs ?? LINK_DOWNLOAD_TIMEOUT_MS
  const controller = new AbortController()
  const callerSignal = options.signal
  let timedOut = false
  const forwardAbort = (): void => controller.abort()
  if (callerSignal?.aborted) controller.abort()
  else callerSignal?.addEventListener('abort', forwardAbort, { once: true })
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)

  let response: Pick<Response, 'ok' | 'status' | 'headers' | 'body'>
  let rejectFetchAbort: (reason: Error) => void = () => {}
  const fetchAbort = new Promise<never>((_resolve, reject) => { rejectFetchAbort = reject })
  const onFetchAbort = (): void => rejectFetchAbort(timedOut
    ? abortError('下载超时。', 'TimeoutError')
    : abortError('下载已取消。', 'AbortError'))
  if (controller.signal.aborted) onFetchAbort()
  else controller.signal.addEventListener('abort', onFetchAbort, { once: true })
  try {
    const request: RequestInit = { signal: controller.signal, credentials: 'omit' }
    if (isOfficialObsZipLink(url)) request.redirect = 'manual'
    response = await Promise.race([(options.fetchResponse ?? fetch)(url, request), fetchAbort])
  } catch (error) {
    clearTimeout(timer)
    callerSignal?.removeEventListener('abort', forwardAbort)
    if (timedOut) throw abortError('下载超时。', 'TimeoutError')
    throw error
  } finally {
    controller.signal.removeEventListener('abort', onFetchAbort)
  }

  const cancelBody = async (): Promise<void> => {
    try { await response.body?.cancel() } catch { /* best-effort release; preserve primary error */ }
  }
  if (!response.ok) {
    await cancelBody()
    clearTimeout(timer)
    callerSignal?.removeEventListener('abort', forwardAbort)
    throw new HistoryLinkHttpError(response.status)
  }

  const declared = Number(response.headers.get('content-length'))
  const totalDeclared = Number.isFinite(declared) && declared > 0 ? declared : undefined
  const gate = planDownloadGate(totalDeclared, limitBytes)
  if (!gate.ok) {
    await cancelBody()
    clearTimeout(timer)
    callerSignal?.removeEventListener('abort', forwardAbort)
    throw new ImportTooLargeError(gate.actualBytes ?? gate.limitBytes, gate.limitBytes)
  }
  options.onProgress?.({ loaded: 0, total: totalDeclared })

  const reader = response.body?.getReader()
  if (reader === undefined) {
    await cancelBody()
    clearTimeout(timer)
    callerSignal?.removeEventListener('abort', forwardAbort)
    throw new Error('响应不支持安全的流式读取。')
  }
  if (controller.signal.aborted) {
    void reader.cancel().catch(() => {})
    clearTimeout(timer)
    callerSignal?.removeEventListener('abort', forwardAbort)
    throw timedOut ? abortError('下载超时。', 'TimeoutError') : abortError('下载已取消。', 'AbortError')
  }
  const cancelOnAbort = (): void => { void reader.cancel().catch(() => {}) }
  controller.signal.addEventListener('abort', cancelOnAbort, { once: true })
  let totalBytes = 0
  let rejectAbort: (reason: Error) => void = () => {}
  const abortPromise = new Promise<never>((_resolve, reject) => { rejectAbort = reject })
  const onAbort = (): void => rejectAbort(timedOut
    ? abortError('下载超时。', 'TimeoutError')
    : abortError('下载已取消。', 'AbortError'))
  controller.signal.addEventListener('abort', onAbort, { once: true })
  try {
    while (true) {
      const part = await Promise.race([reader.read(), abortPromise])
      if (controller.signal.aborted) {
        throw timedOut ? abortError('下载超时。', 'TimeoutError') : abortError('下载已取消。', 'AbortError')
      }
      if (part.done) break
      totalBytes += part.value.byteLength
      if (totalBytes > limitBytes) {
        void reader.cancel().catch(() => {})
        throw new ImportTooLargeError(totalBytes, limitBytes)
      }
      await options.onChunk(part.value)
      options.onProgress?.({ loaded: totalBytes, total: totalDeclared })
    }
    if (totalBytes > 0 || totalDeclared !== undefined) {
      options.onProgress?.({ loaded: totalBytes, total: totalDeclared ?? totalBytes })
    }
    return totalBytes
  } catch (error) {
    void reader.cancel().catch(() => {})
    throw error
  } finally {
    clearTimeout(timer)
    callerSignal?.removeEventListener('abort', forwardAbort)
    controller.signal.removeEventListener('abort', cancelOnAbort)
    controller.signal.removeEventListener('abort', onAbort)
    try { reader.releaseLock() } catch { /* reader may already be released */ }
  }
}

/** Fetch a ZIP with a strict streaming cap; never buffer an untrusted body with arrayBuffer/blob. */
export const fetchZipBytesBounded = async (
  url: string,
  options: BoundedZipDownloadOptions = {},
): Promise<Uint8Array> => {
  const limitBytes = options.limitBytes ?? DEFAULT_MAX_IMPORT_BYTES
  const timeoutMs = options.timeoutMs ?? LINK_DOWNLOAD_TIMEOUT_MS
  const controller = new AbortController()
  const callerSignal = options.signal
  let timedOut = false
  const forwardAbort = (): void => controller.abort()
  if (callerSignal?.aborted) controller.abort()
  else callerSignal?.addEventListener('abort', forwardAbort, { once: true })
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)

  let response: Pick<Response, 'ok' | 'status' | 'headers' | 'body'>
  let rejectFetchAbort!: (reason: Error) => void
  const fetchAbort = new Promise<never>((_resolve, reject) => { rejectFetchAbort = reject })
  const onFetchAbort = (): void => rejectFetchAbort(timedOut
    ? abortError('下载超时。', 'TimeoutError')
    : abortError('下载已取消。', 'AbortError'))
  if (controller.signal.aborted) onFetchAbort()
  else controller.signal.addEventListener('abort', onFetchAbort, { once: true })
  try {
    const request: RequestInit = { signal: controller.signal, credentials: 'omit' }
    if (isOfficialObsZipLink(url)) request.redirect = 'manual'
    response = await Promise.race([(options.fetchResponse ?? fetch)(url, request), fetchAbort])
  } catch (error) {
    clearTimeout(timer)
    callerSignal?.removeEventListener('abort', forwardAbort)
    if (timedOut) throw abortError('下载超时。', 'TimeoutError')
    throw error
  } finally {
    controller.signal.removeEventListener('abort', onFetchAbort)
  }

  const cancelBody = async (): Promise<void> => {
    try { await response.body?.cancel() } catch { /* best-effort release; preserve primary error */ }
  }
  if (!response.ok) {
    await cancelBody()
    clearTimeout(timer)
    callerSignal?.removeEventListener('abort', forwardAbort)
    throw new HistoryLinkHttpError(response.status)
  }

  const declared = Number(response.headers.get('content-length'))
  const totalDeclared = Number.isFinite(declared) && declared > 0 ? declared : undefined
  const gate = planDownloadGate(totalDeclared, limitBytes)
  if (!gate.ok) {
    await cancelBody()
    clearTimeout(timer)
    callerSignal?.removeEventListener('abort', forwardAbort)
    throw new ImportTooLargeError(gate.actualBytes ?? gate.limitBytes, gate.limitBytes)
  }
  options.onProgress?.({ loaded: 0, total: totalDeclared })

  const reader = response.body?.getReader()
  if (reader === undefined) {
    await cancelBody()
    clearTimeout(timer)
    callerSignal?.removeEventListener('abort', forwardAbort)
    throw new Error('响应不支持安全的流式读取。')
  }
  if (controller.signal.aborted) {
    void reader.cancel().catch(() => {})
    clearTimeout(timer)
    callerSignal?.removeEventListener('abort', forwardAbort)
    throw timedOut ? abortError('下载超时。', 'TimeoutError') : abortError('下载已取消。', 'AbortError')
  }
  const cancelOnAbort = (): void => { void reader.cancel().catch(() => {}) }
  controller.signal.addEventListener('abort', cancelOnAbort, { once: true })
  const chunks: Uint8Array[] = []
  let totalBytes = 0
  let rejectAbort!: (reason: Error) => void
  const abortPromise = new Promise<never>((_resolve, reject) => { rejectAbort = reject })
  const onAbort = (): void => rejectAbort(timedOut
    ? abortError('下载超时。', 'TimeoutError')
    : abortError('下载已取消。', 'AbortError'))
  controller.signal.addEventListener('abort', onAbort, { once: true })
  try {
    while (true) {
      const part = await Promise.race([reader.read(), abortPromise])
      if (controller.signal.aborted) {
        throw timedOut ? abortError('下载超时。', 'TimeoutError') : abortError('下载已取消。', 'AbortError')
      }
      if (part.done) break
      totalBytes += part.value.byteLength
      if (totalBytes > limitBytes) {
        void reader.cancel().catch(() => {})
        throw new ImportTooLargeError(totalBytes, limitBytes)
      }
      chunks.push(part.value)
      options.onProgress?.({ loaded: totalBytes, total: totalDeclared })
    }
    if (totalBytes > 0 || totalDeclared !== undefined) {
      options.onProgress?.({ loaded: totalBytes, total: totalDeclared ?? totalBytes })
    }
    const bytes = new Uint8Array(totalBytes)
    let offset = 0
    for (const chunk of chunks) {
      bytes.set(chunk, offset)
      offset += chunk.byteLength
    }
    return bytes
  } catch (error) {
    void reader.cancel().catch(() => {})
    throw error
  } finally {
    clearTimeout(timer)
    callerSignal?.removeEventListener('abort', forwardAbort)
    controller.signal.removeEventListener('abort', cancelOnAbort)
    controller.signal.removeEventListener('abort', onAbort)
    try { reader.releaseLock() } catch { /* reader may already be released */ }
  }
}


/**
 * expo 实现。**不做任何业务判断**：不校验包内容、不决定冲突策略、不翻译错误文案
 * （那些分别在 `dataManagementRuntime.ts` 与 `useDataManagement.ts`）。
 */
let adapterImportStageSeq = 0

const hasNativeStreamingFs = (): boolean =>
  typeof NativeFs.openCacheWriteStream === 'function' &&
  typeof NativeFs.openUriRandomAccessReader === 'function' &&
  typeof NativeFs.openPrivateImportWriteStream === 'function' &&
  typeof NativeFs.createPrivateArchiveSpillStore === 'function'

const isPickerCopyUri = (uri: string, browser: boolean): boolean =>
  !browser &&
  /^file:\/\/\/[^?#]*\/DocumentPicker\/[^/?#]+$/.test(uri) &&
  !/(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)|%2f|%5c|\\/i.test(uri)

const memoryZipSourceOf = (bytes: Uint8Array): ZipRandomAccessSource => ({
  size: bytes.byteLength,
  readSlice: async (start, length) => bytes.subarray(start, start + length),
})

const pickZipDocumentCrossPlatform = async (acceptTypes: readonly string[]) => {
  if (Platform.OS === 'web' && typeof document !== 'undefined' && typeof document.createElement === 'function' && document.body) {
    const files = await pickWebFilesWithDomInput({ accept: acceptTypes, multiple: false })
    const first = files?.[0]
    if (first === undefined) {
      return { canceled: true as const, assets: [] as const }
    }
    const uri = typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function'
      ? URL.createObjectURL(first)
      : ''
    return {
      canceled: false as const,
      assets: [
        {
          uri,
          name: first.name,
          size: first.size,
          mimeType: first.type || 'application/zip',
          file: first,
        },
      ],
    }
  }
  return DocumentPicker.getDocumentAsync({
    type: [...acceptTypes],
    copyToCacheDirectory: true,
    multiple: false,
  })
}

export const createExpoDataManagementIo = (): DataManagementIo => {
  const streamingSupported = hasNativeStreamingFs()
  const baseIo: DataManagementIo = {
    async pickZip() {
      const picked = await pickZipDocumentCrossPlatform(ZIP_MIME_TYPES)
      if (picked.canceled || picked.assets.length === 0) {
        return null
      }
      const asset = picked.assets[0]
      if (asset === undefined) {
        return null
      }
      const browser = isBrowserHost()
      const read = async (uri: string): Promise<Uint8Array> => {
        // Expo DocumentPicker 的 asset.size 仅供预检，实际读取始终受上限约束。
        assertImportArchiveSize(typeof asset.size === 'number' ? asset.size : undefined)
        const bytes = browser
          ? await readBrowserFileBytes(uri)
          : await readUriBytes(uri, { maxBytes: DEFAULT_MAX_IMPORT_BYTES }).catch((error: unknown) => {
              if (error instanceof RangeError && error.message === 'picked-file-too-large') {
                throw new ImportTooLargeError(DEFAULT_MAX_IMPORT_BYTES + 1, DEFAULT_MAX_IMPORT_BYTES)
              }
              throw error
            })
        assertImportArchiveSize(bytes.byteLength)
        if (typeof asset.size === 'number' && Number.isFinite(asset.size) && asset.size !== bytes.byteLength) {
          throw new Error('picked-file-size-changed')
        }
        return bytes
      }
      // Expo 在 Android 和 iOS 上都将副本直接写入缓存的 DocumentPicker 子目录。
      // 识别副本路径后，清理端口还会检查缓存根目录。
      const { uri } = asset
      return isPickerCopyUri(uri, browser)
        ? readImportCopyThenDiscard(uri, { read, remove: removeImportCopy })
        : read(uri)
    },

    async downloadZip(url: string, signal?: AbortSignal, onProgress?: (progress: ArchiveByteProgress) => void) {
      if (Platform?.OS === 'android' || Platform?.OS === 'ios') {
        const { fetch: nativeFetch } = await import('expo/fetch')
        return fetchZipBytesBounded(url, { signal, fetchResponse: nativeFetch, onProgress })
      }
      return fetchZipBytesBounded(url, { signal, onProgress })
    },

    async saveZip(input) {
      // Web（基准 92b87a24 的行为）：浏览器直接下载 zip。expo-file-system / 分享面板在 Web 上都不可用。
      if (isBrowserHost()) {
        const downloaded = downloadBytesInBrowser(input.bytes, input.fileName, 'application/zip')
        if (!downloaded.ok) {
          throw new Error(`浏览器没有触发下载：${downloaded.reason}`)
        }
        return { shared: true }
      }
      const fileName = uniqueExportZipCacheName(input.fileName)
      const delivery = await deliverExportFile({
        fileName,
        bytes: input.bytes,
        io: createNativeExportCacheIo(),
        writeCache: writeCacheBytes,
        shareAvailable: () => Sharing.isAvailableAsync(),
        share: (uri) => Sharing.shareAsync(uri, { mimeType: 'application/zip', dialogTitle: '导出历史对话' }),
      })
      return delivery.ok ? { shared: true } : { shared: false, fileName }
    },

    async saveText(input) {
      const bytes = new TextEncoder().encode(input.content)
      if (isBrowserHost()) {
        const downloaded = downloadBytesInBrowser(bytes, input.fileName, 'text/plain;charset=utf-8')
        if (!downloaded.ok) {
          throw new Error(`浏览器没有触发下载：${downloaded.reason}`)
        }
        return { shared: true }
      }
      const fileName = uniqueDiagnosticTxtCacheName(input.fileName)
      const delivery = await deliverExportFile({
        fileName,
        bytes,
        io: createNativeExportCacheIo(),
        writeCache: writeCacheBytes,
        shareAvailable: () => Sharing.isAvailableAsync(),
        share: (uri) =>
          Sharing.shareAsync(uri, {
            mimeType: 'text/plain',
            UTI: 'public.plain-text',
            dialogTitle: input.dialogTitle ?? '分享诊断文件',
          }),
      })
      return delivery.ok ? { shared: true } : { shared: false, fileName }
    },
  }

  if (!streamingSupported) {
    return baseIo
  }

  return {
    ...baseIo,
    async pickZipSource(): Promise<StagedZipImportHandle | null> {
      const picked = await pickZipDocumentCrossPlatform(ZIP_MIME_TYPES)
      if (picked.canceled || picked.assets.length === 0) {
        return null
      }
      const asset = picked.assets[0]
      if (asset === undefined) {
        return null
      }
      const browser = isBrowserHost()
      const { uri } = asset
      const pickerCopy = isPickerCopyUri(uri, browser)
      const cleanupPickerCopy = async (): Promise<void> => {
        if (pickerCopy) {
          await removeImportCopy(uri).catch(() => undefined)
        }
      }
      try {
        assertImportArchiveSize(typeof asset.size === 'number' ? asset.size : undefined)
        if (browser) {
          const bytes = await readBrowserFileBytes(uri)
          assertImportArchiveSize(bytes.byteLength)
          if (typeof asset.size === 'number' && Number.isFinite(asset.size) && asset.size !== bytes.byteLength) {
            throw new Error('picked-file-size-changed')
          }
          return {
            source: memoryZipSourceOf(bytes),
            releaseSource: async () => {},
            cleanup: async () => {},
          }
        }
        if (typeof NativeFs.sweepPrivateImportFiles === 'function') {
          await NativeFs.sweepPrivateImportFiles({ olderThanMs: 60 * 60 * 1000 }).catch(() => 0)
        }
        let targetUri = uri
        let stagedUri: string | undefined
        if (!uri.startsWith('file://')) {
          adapterImportStageSeq += 1
          const staged = await NativeFs.stagePrivateImportFile(uri, {
            fileName: `picker-${Date.now().toString(36)}-${adapterImportStageSeq}.zip`,
            maxBytes: DEFAULT_MAX_IMPORT_BYTES,
          }).catch((error: unknown) => {
            if (error instanceof RangeError && error.message === 'picked-file-too-large') {
              throw new ImportTooLargeError(DEFAULT_MAX_IMPORT_BYTES + 1, DEFAULT_MAX_IMPORT_BYTES)
            }
            throw error
          })
          stagedUri = staged.uri
          targetUri = staged.uri
        }
        let reader: NativeFs.NativeRandomAccessReader
        try {
          reader = NativeFs.openUriRandomAccessReader(targetUri, { maxBytes: DEFAULT_MAX_IMPORT_BYTES })
        } catch (error) {
          if (stagedUri !== undefined) {
            await NativeFs.removePrivateImportFile(stagedUri).catch(() => undefined)
          }
          if (error instanceof RangeError && error.message === 'picked-file-too-large') {
            throw new ImportTooLargeError(DEFAULT_MAX_IMPORT_BYTES + 1, DEFAULT_MAX_IMPORT_BYTES)
          }
          throw error
        }
        assertImportArchiveSize(reader.size)
        if (typeof asset.size === 'number' && Number.isFinite(asset.size) && asset.size !== reader.size) {
          await reader.close().catch(() => undefined)
          if (stagedUri !== undefined) {
            await NativeFs.removePrivateImportFile(stagedUri).catch(() => undefined)
          }
          throw new Error('picked-file-size-changed')
        }
        const spill = NativeFs.createPrivateArchiveSpillStore()
        let sourceReleased = false
        const releaseSource = async (): Promise<void> => {
          if (sourceReleased) return
          sourceReleased = true
          await reader.close().catch(() => undefined)
          if (stagedUri !== undefined) {
            await NativeFs.removePrivateImportFile(stagedUri).catch(() => undefined)
          }
          await cleanupPickerCopy()
        }
        return {
          source: reader,
          spill,
          releaseSource,
          cleanup: async () => {
            await releaseSource()
            await spill.cleanup().catch(() => undefined)
          },
        }
      } catch (error) {
        await cleanupPickerCopy()
        throw error
      }
    },

    async downloadZipSource(url: string, signal?: AbortSignal, onProgress?: (progress: ArchiveByteProgress) => void): Promise<StagedZipImportHandle> {
      if (isBrowserHost()) {
        const bytes = await fetchZipBytesBounded(url, { signal, onProgress })
        return {
          source: memoryZipSourceOf(bytes),
          releaseSource: async () => {},
          cleanup: async () => {},
        }
      }
      if (typeof NativeFs.sweepPrivateImportFiles === 'function') {
        await NativeFs.sweepPrivateImportFiles({ olderThanMs: 60 * 60 * 1000 }).catch(() => 0)
      }
      adapterImportStageSeq += 1
      const stageWriter = NativeFs.openPrivateImportWriteStream({
        fileName: `download-${Date.now().toString(36)}-${adapterImportStageSeq}.zip`,
        maxBytes: DEFAULT_MAX_IMPORT_BYTES,
      })
      let committedUri: string | undefined
      try {
        const fetchResponse =
          Platform?.OS === 'android' || Platform?.OS === 'ios'
            ? (await import('expo/fetch')).fetch
            : undefined
        await streamZipBounded(url, {
          signal,
          ...(fetchResponse === undefined ? {} : { fetchResponse }),
          onProgress,
          onChunk: async (chunk) => {
            await stageWriter.write(chunk).catch((error: unknown) => {
              if (error instanceof RangeError && error.message === 'picked-file-too-large') {
                throw new ImportTooLargeError(DEFAULT_MAX_IMPORT_BYTES + 1, DEFAULT_MAX_IMPORT_BYTES)
              }
              throw error
            })
          },
        })
        const committed = await stageWriter.commit()
        committedUri = committed.uri
        const reader = NativeFs.openUriRandomAccessReader(committed.uri, { maxBytes: DEFAULT_MAX_IMPORT_BYTES })
        const spill = NativeFs.createPrivateArchiveSpillStore()
        let sourceReleased = false
        const releaseSource = async (): Promise<void> => {
          if (sourceReleased) return
          sourceReleased = true
          await reader.close().catch(() => undefined)
          if (committedUri !== undefined) {
            await NativeFs.removePrivateImportFile(committedUri).catch(() => undefined)
          }
        }
        return {
          source: reader,
          spill,
          releaseSource,
          cleanup: async () => {
            await releaseSource()
            await spill.cleanup().catch(() => undefined)
          },
        }
      } catch (error) {
        await stageWriter.abort().catch(() => undefined)
        if (committedUri !== undefined) {
          await NativeFs.removePrivateImportFile(committedUri).catch(() => undefined)
        }
        throw error
      }
    },

    async saveZipStream<T>(input: {
      readonly fileName: string
      readonly produce: (onChunk: (chunk: Uint8Array) => Promise<void>) => Promise<{ readonly empty: boolean; readonly value: T }>
    }) {
      if (isBrowserHost()) {
        const chunks: Uint8Array[] = []
        let total = 0
        const produced = await input.produce(async (chunk) => {
          const copy = chunk.slice()
          chunks.push(copy)
          total += copy.byteLength
        })
        if (produced.empty) {
          return { empty: true, shared: false, value: produced.value }
        }
        const merged = new Uint8Array(total)
        let at = 0
        for (const piece of chunks) {
          merged.set(piece, at)
          at += piece.byteLength
        }
        const downloaded = downloadBytesInBrowser(merged, input.fileName, 'application/zip')
        if (!downloaded.ok) {
          throw new Error(`浏览器没有触发下载：${downloaded.reason}`)
        }
        return { empty: false, shared: true, value: produced.value }
      }

      const cacheFileName = uniqueExportZipCacheName(input.fileName)
      await sweepExportCacheQuietly({ io: createNativeExportCacheIo() })
      const writer = NativeFs.openCacheWriteStream(cacheFileName)
      try {
        const produced = await input.produce(async (chunk) => {
          await writer.write(chunk)
        })
        if (produced.empty) {
          await writer.abort()
          return { empty: true, shared: false, value: produced.value }
        }
        const committed = await writer.commit()
        if (!(await Sharing.isAvailableAsync())) {
          return { empty: false, shared: false, fileName: cacheFileName, value: produced.value }
        }
        await Sharing.shareAsync(committed.uri, { mimeType: 'application/zip', dialogTitle: '导出历史对话' })
        return { empty: false, shared: true, fileName: cacheFileName, value: produced.value }
      } catch (error) {
        await writer.abort().catch(() => undefined)
        throw error
      }
    },
  }
}
