import { Platform, Share } from 'react-native'

import { createExpoDataManagementIo } from '../settings/dataManagementAdapter.js'

export type ArchiveDelivery = 'download' | 'shared' | 'cache'

export type DiagnosticTextDelivery =
  | { readonly ok: true; readonly status: 'download' | 'shared' | 'text-shared' }
  | { readonly ok: false; readonly status: 'canceled' | 'unavailable' | 'failed'; readonly reason?: string }

const REVOKE_DELAY_MS = 30_000
const OPFS_EXPORT_CLEANUP_DELAY_MS = 60_000
const OPFS_EXPORT_TMP_DIR = '.export-tmp'
const EXPORT_WORKER_TIMEOUT_MS = 30_000

interface OpfsExportWritable {
  write(chunk: Uint8Array): Promise<void>
  close(): Promise<void>
  abort?(): Promise<void>
}

interface OpfsExportFileHandle {
  /** iOS Safari / WebKit 主线程可能未提供 `createWritable`（为 `undefined`）。 */
  createWritable?(): Promise<OpfsExportWritable>
  getFile(): Promise<File>
}

interface OpfsExportDirHandle {
  getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<OpfsExportDirHandle>
  getFileHandle(name: string, options?: { create?: boolean }): Promise<OpfsExportFileHandle>
  removeEntry(name: string): Promise<void>
}

const EXPORT_SYNC_WRITER_WORKER_CODE = `
'use strict';
const streams = new Map();
let seq = 1;
let tail = Promise.resolve();

self.onmessage = (ev) => {
  const msg = ev.data || {};
  const id = msg.id;
  tail = tail.then(async () => {
    try {
      if (msg.op === 'open') {
        const root = await self.navigator.storage.getDirectory();
        const dir = await root.getDirectoryHandle(msg.dirName, { create: true });
        const fh = await dir.getFileHandle(msg.fileName, { create: true });
        const sah = await fh.createSyncAccessHandle();
        await sah.truncate(0);
        const sid = seq++;
        streams.set(sid, { sah, offset: 0 });
        self.postMessage({ id, ok: true, result: sid });
        return;
      }
      if (msg.op === 'write') {
        const st = streams.get(msg.sid);
        if (!st) throw new Error('export stream closed');
        const u8 = new Uint8Array(msg.buffer, 0, msg.byteLength);
        let done = 0;
        while (done < u8.byteLength) {
          const part = done === 0 ? u8 : u8.subarray(done);
          const n = await st.sah.write(part, { at: st.offset });
          const step = typeof n === 'number' && n > 0 ? n : part.byteLength;
          st.offset += step;
          done += step;
        }
        self.postMessage({ id, ok: true, result: null });
        return;
      }
      if (msg.op === 'close') {
        const st = streams.get(msg.sid);
        streams.delete(msg.sid);
        if (st) {
          try { await st.sah.flush(); } finally { await st.sah.close(); }
        }
        self.postMessage({ id, ok: true, result: null });
        return;
      }
      if (msg.op === 'abort') {
        const st = streams.get(msg.sid);
        streams.delete(msg.sid);
        if (st) {
          try { await st.sah.close(); } catch (_) {}
        }
        self.postMessage({ id, ok: true, result: null });
        return;
      }
      throw new Error('unknown op');
    } catch (e) {
      self.postMessage({ id, ok: false, message: e && e.message ? String(e.message) : String(e) });
    }
  });
};
`

interface ExportWorkerLike {
  onmessage: ((ev: { readonly data: unknown }) => void) | null
  onerror: ((ev: { readonly message?: string }) => void) | null
  postMessage(msg: unknown, transfer?: Transferable[]): void
  terminate(): void
}

let cachedExportWorkerCtor: unknown
let cachedExportSyncBridge:
  | {
      open(dirName: string, fileName: string): Promise<number>
      write(sid: number, chunk: Uint8Array): Promise<void>
      close(sid: number): Promise<void>
      abort(sid: number): Promise<void>
    }
  | null
  | undefined

const getExportSyncBridge = () => {
  const g = globalThis as {
    Worker?: new (url: string) => ExportWorkerLike
    Blob?: typeof Blob
    URL?: { createObjectURL?: (b: Blob) => string; revokeObjectURL?: (u: string) => void }
  }
  if (typeof g.Worker !== 'function' || typeof g.Blob !== 'function' || typeof g.URL?.createObjectURL !== 'function') {
    return null
  }
  if (cachedExportSyncBridge !== undefined && cachedExportWorkerCtor === g.Worker) {
    return cachedExportSyncBridge
  }
  cachedExportWorkerCtor = g.Worker
  let worker: ExportWorkerLike | null = null
  let blobUrl: string | null = null
  let reqId = 0
  const waiters = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>()

  const revokeUrl = () => {
    if (blobUrl !== null) {
      try { g.URL?.revokeObjectURL?.(blobUrl) } catch { /* ignore */ }
      blobUrl = null
    }
  }
  const resetWorker = (err: Error) => {
    revokeUrl()
    if (worker !== null) {
      try { worker.terminate() } catch { /* ignore */ }
      worker = null
    }
    for (const [, w] of waiters) {
      clearTimeout(w.timer)
      w.reject(err)
    }
    waiters.clear()
  }
  const call = <T>(payload: Record<string, unknown>, transfer: Transferable[] = []): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      if (worker === null) {
        try {
          blobUrl = g.URL!.createObjectURL!(new g.Blob!([EXPORT_SYNC_WRITER_WORKER_CODE], { type: 'application/javascript' }))
          const w = new g.Worker!(blobUrl)
          w.onmessage = (ev) => {
            revokeUrl()
            const d = ev.data as { id?: number; ok?: boolean; result?: unknown; message?: string } | null
            if (!d || typeof d.id !== 'number') return
            const entry = waiters.get(d.id)
            if (!entry) return
            waiters.delete(d.id)
            clearTimeout(entry.timer)
            if (d.ok) entry.resolve(d.result)
            else entry.reject(new Error(d.message ?? 'OPFS export worker failed'))
          }
          w.onerror = (ev) => resetWorker(new Error(ev?.message ?? 'OPFS export worker error'))
          worker = w
        } catch (err) {
          revokeUrl()
          reject(err instanceof Error ? err : new Error(String(err)))
          return
        }
      }
      const id = ++reqId
      const timer = setTimeout(() => {
        waiters.delete(id)
        reject(new Error('OPFS export worker timeout'))
      }, EXPORT_WORKER_TIMEOUT_MS)
      ;(timer as unknown as { unref?: () => void })?.unref?.()
      waiters.set(id, { resolve: resolve as (v: unknown) => void, reject, timer })
      try {
        worker.postMessage({ ...payload, id }, transfer)
      } catch (err) {
        waiters.delete(id)
        clearTimeout(timer)
        reject(err instanceof Error ? err : new Error(String(err)))
      }
    })

  cachedExportSyncBridge = {
    open: (dirName, fileName) => call<number>({ op: 'open', dirName, fileName }),
    async write(sid, chunk) {
      if (chunk.byteLength === 0) return
      const copy = new Uint8Array(chunk.byteLength)
      copy.set(chunk)
      await call<null>({ op: 'write', sid, buffer: copy.buffer, byteLength: copy.byteLength }, [copy.buffer])
    },
    close: (sid) => call<null>({ op: 'close', sid }).then(() => undefined),
    abort: (sid) => call<null>({ op: 'abort', sid }).then(() => undefined),
  }
  return cachedExportSyncBridge
}

const openOpfsExportWritable = async (handle: OpfsExportFileHandle, fileName: string): Promise<OpfsExportWritable> => {
  if (typeof handle.createWritable === 'function') {
    return handle.createWritable()
  }
  const bridge = getExportSyncBridge()
  if (bridge === null) {
    throw new Error('OPFS export writable unavailable')
  }
  const sid = await bridge.open(OPFS_EXPORT_TMP_DIR, fileName)
  let closed = false
  return {
    async write(chunk) {
      if (closed) throw new Error('OPFS export stream already closed')
      await bridge.write(sid, chunk)
    },
    async close() {
      if (closed) return
      closed = true
      await bridge.close(sid)
    },
    async abort() {
      if (closed) return
      closed = true
      await bridge.abort(sid).catch(() => undefined)
    },
  }
}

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
const tryShareBlobOnMobileBrowser = async (
  source: Blob | Uint8Array,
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
    let part: BlobPart
    if (source instanceof Uint8Array) {
      const copy = new Uint8Array(source.byteLength)
      copy.set(source)
      part = copy
    } else {
      part = source
    }
    const file = new File([part], fileName, { type: mimeType })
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
  const timer = setTimeout(() => {
    URL.revokeObjectURL(url)
  }, REVOKE_DELAY_MS)
  ;(timer as unknown as { unref?: () => void })?.unref?.()
}

const openOpfsExportTempDir = async (): Promise<OpfsExportDirHandle | null> => {
  try {
    const storage = (globalThis as { navigator?: { storage?: { getDirectory?: () => Promise<OpfsExportDirHandle> } } }).navigator?.storage
    if (typeof storage?.getDirectory !== 'function') {
      return null
    }
    const root = await storage.getDirectory()
    return await root.getDirectoryHandle(OPFS_EXPORT_TMP_DIR, { create: true })
  } catch {
    return null
  }
}

export const deliverArchiveZip = async (input: {
  readonly bytes: Uint8Array
  readonly fileName: string
}): Promise<ArchiveDelivery> => {
  if (Platform.OS === 'web') {
    const copy = new Uint8Array(input.bytes.byteLength)
    copy.set(input.bytes)
    const mobileShare = await tryShareBlobOnMobileBrowser(copy, input.fileName, 'application/zip')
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

export const deliverArchiveZipStream = async <T>(input: {
  readonly fileName: string
  readonly produce: (onChunk: (chunk: Uint8Array) => Promise<void>) => Promise<{ readonly empty: boolean; readonly value: T }>
}): Promise<{ readonly empty: boolean; readonly delivery?: ArchiveDelivery; readonly value: T }> => {
  if (Platform.OS === 'web') {
    const opfsExportDir = await openOpfsExportTempDir()
    if (opfsExportDir !== null) {
      const tmpName = `zip-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.zip`
      let writable: OpfsExportWritable | null = null
      let handle: OpfsExportFileHandle | null = null
      try {
        handle = await opfsExportDir.getFileHandle(tmpName, { create: true })
        writable = await openOpfsExportWritable(handle, tmpName)
      } catch {
        await writable?.abort?.().catch(() => undefined)
        writable = null
        handle = null
        await opfsExportDir.removeEntry(tmpName).catch(() => undefined)
      }

      if (writable !== null && handle !== null) {
        try {
          const streamTarget = writable
          const produced = await input.produce(async (chunk) => {
            const slice = chunk.byteOffset === 0 && chunk.byteLength === chunk.buffer.byteLength
              ? chunk
              : chunk.slice()
            await streamTarget.write(slice)
          })
          if (produced.empty) {
            await writable.abort?.().catch(() => undefined)
            await opfsExportDir.removeEntry(tmpName).catch(() => undefined)
            return { empty: true, value: produced.value }
          }
          await writable.close()
          writable = null
          const diskBackedFile = await handle.getFile()
          const mobileShare = await tryShareBlobOnMobileBrowser(diskBackedFile, input.fileName, 'application/zip')
          if (mobileShare !== 'shared') {
            triggerBrowserDownload(diskBackedFile, input.fileName)
          }
          const cleanupTimer = setTimeout(() => {
            void opfsExportDir.removeEntry(tmpName).catch(() => undefined)
          }, OPFS_EXPORT_CLEANUP_DELAY_MS)
          ;(cleanupTimer as unknown as { unref?: () => void })?.unref?.()
          return {
            empty: false,
            delivery: mobileShare === 'shared' ? 'shared' : 'download',
            value: produced.value,
          }
        } catch (error) {
          await writable?.abort?.().catch(() => undefined)
          await opfsExportDir.removeEntry(tmpName).catch(() => undefined)
          throw error
        }
      }
    }

    const parts: BlobPart[] = []
    const produced = await input.produce(async (chunk) => {
      const copy = new Uint8Array(chunk.byteLength)
      copy.set(chunk)
      parts.push(copy)
    })
    if (produced.empty) {
      return { empty: true, value: produced.value }
    }
    const blob = new Blob(parts, { type: 'application/zip' })
    const mobileShare = await tryShareBlobOnMobileBrowser(blob, input.fileName, 'application/zip')
    if (mobileShare === 'shared') {
      return { empty: false, delivery: 'shared', value: produced.value }
    }
    triggerBrowserDownload(blob, input.fileName)
    return { empty: false, delivery: 'download', value: produced.value }
  }

  const io = createExpoDataManagementIo()
  if (io.saveZipStream !== undefined) {
    const saved = await io.saveZipStream(input)
    if (saved.empty) {
      return { empty: true, value: saved.value }
    }
    return { empty: false, delivery: saved.shared ? 'shared' : 'cache', value: saved.value }
  }
  const chunks: Uint8Array[] = []
  let total = 0
  const produced = await input.produce(async (chunk) => {
    const copy = chunk.slice()
    chunks.push(copy)
    total += copy.byteLength
  })
  if (produced.empty) {
    return { empty: true, value: produced.value }
  }
  const bytes = new Uint8Array(total)
  let at = 0
  for (const part of chunks) {
    bytes.set(part, at)
    at += part.byteLength
  }
  const delivery = await deliverArchiveZip({ bytes, fileName: input.fileName })
  return { empty: false, delivery, value: produced.value }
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
      const mobileShare = await tryShareBlobOnMobileBrowser(encoded, input.fileName, 'text/plain;charset=utf-8')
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
