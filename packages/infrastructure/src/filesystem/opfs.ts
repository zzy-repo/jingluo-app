/**
 * 基于浏览器 Origin Private File System (OPFS) 的 DurableFilePort 生产实现。
 *
 * 契约对齐（@jingluo/contracts/files & FILE-ENGINE-LAYER §4.2）：
 *  1. 路径安全：所有入口统一先过 normalizeLogicalPath，拒绝绝对路径、`..`、空段与控制字符；
 *  2. 跨内核双模写入（iOS Safari / WebKit 兼容）：
 *     - Chromium / Firefox 等支持主线程 `FileSystemFileHandle.createWritable` 的内核直接走主线程异步流；
 *     - iOS Safari / WebKit 等主线程无 `createWritable`（`undefined`）的内核，自动通过懒加载内联 Dedicated Worker
 *       调用 `FileSystemFileHandle.createSyncAccessHandle()` 完成真实 OPFS 磁盘流式写入、刷盘（`flush`）与锁释放；
 *     - `probeOpfsAvailable()` 执行 1 字节真实写读探针，若主线程与 Worker 均不可写则诚实返回 `false`，
 *       由装配层平滑回退至 IndexedDB `DurableByteStoreFilePort`（完整含 `openNewWriter` / `openReader`）；
 *  3. 原子发布（writeAtomic / openNewWriter）：先写同目录隐藏暂存文件 `.jingluo-tmp-<ts>-<seq>` → close() 刷盘 →
 *     原生 move 覆盖（无 move 的早期 WebKit 走双模流式拷入目标句柄并清理暂存）→
 *     调用流式 hashFile 回读校验长度与 SHA-256；校验不符立即删除目标文件并抛 corrupt；
 *  4. 有界内存（openReader / copyStream / hashFile）：全程按 256KiB（DEFAULT_OPFS_CHUNK_BYTES）分片读取 File.slice()
 *     并喂入纯 TS createSha256Stream()，100MB+ 附件下 JS 堆峰值仅单块大小；
 *  5. 容量诚实（availableDiskBytes）：仅在 navigator.storage.estimate() 返回合法有限数值时计算剩余字节，
 *     其余一律返回 null，绝不编造剩余空间。
 */
import {
  FilePortError,
  assertBytes,
  classifyFileFault,
  isUnderPrefix,
  normalizeLogicalPath,
  type ByteStore,
  type DurableFilePort,
  type DurableWriteReceipt,
  type FilePortReader,
} from '@jingluo/contracts/files'
import { createSha256Stream, sha256Hex } from '../crypto/sha256.js'
import { createWebFilePort } from './web.js'

export const DEFAULT_OPFS_CHUNK_BYTES = 256 * 1024
const TEMP_FILE_PREFIX = '.jingluo-tmp-'
const WORKER_OPEN_TIMEOUT_MS = 5_000
const WORKER_IO_TIMEOUT_MS = 60_000

export interface OpfsBlobSlice {
  readonly size: number
  arrayBuffer(): Promise<ArrayBuffer>
}

export interface OpfsReadFile extends OpfsBlobSlice {
  readonly lastModified: number
  slice(start?: number, end?: number): OpfsBlobSlice
}

export interface OpfsWritableStream {
  write(data: Uint8Array): Promise<void>
  close(): Promise<void>
  abort(reason?: unknown): Promise<void>
}

export interface OpfsFileHandle {
  readonly kind: 'file'
  readonly name: string
  getFile(): Promise<OpfsReadFile>
  /** WebKit / iOS Safari 主线程可能未实现 `createWritable`（为 `undefined`），此时由 Worker `createSyncAccessHandle` 接管。 */
  createWritable?(options?: { readonly keepExistingData?: boolean }): Promise<OpfsWritableStream>
  move?(destinationParent: OpfsDirectoryHandle, newName: string): Promise<void>
}

export interface OpfsDirectoryHandle {
  readonly kind: 'directory'
  readonly name: string
  getDirectoryHandle(name: string, options?: { readonly create?: boolean }): Promise<OpfsDirectoryHandle>
  getFileHandle(name: string, options?: { readonly create?: boolean }): Promise<OpfsFileHandle>
  removeEntry(name: string, options?: { readonly recursive?: boolean }): Promise<void>
  entries(): AsyncIterableIterator<readonly [string, OpfsDirectoryHandle | OpfsFileHandle]>
}

export interface WebLockLike {
  request<T>(
    name: string,
    options: { readonly mode: 'exclusive' | 'shared' },
    callback: () => Promise<T>,
  ): Promise<T>
}

export interface StorageManagerLike {
  getDirectory?: () => Promise<OpfsDirectoryHandle>
  estimate?: () => Promise<{ readonly quota?: number; readonly usage?: number }>
  persist?: () => Promise<boolean>
}

/**
 * Dedicated Worker `FileSystemSyncAccessHandle` 写入桥接接口（供 iOS Safari / WebKit 主线程无 `createWritable` 时使用）。
 */
export interface OpfsSyncWriteBridge {
  open(segmentsFromOriginRoot: readonly string[]): Promise<number>
  write(streamId: number, chunk: Uint8Array): Promise<void>
  close(streamId: number): Promise<void>
  abort(streamId: number): Promise<void>
}

export interface OpfsDurableFilePortOptions {
  readonly rootDirectoryName?: string
  readonly chunkBytes?: number
  readonly storageManager?: StorageManagerLike | null
  readonly locks?: WebLockLike | null
  readonly syncWriteBridge?: OpfsSyncWriteBridge | null
  readonly now?: () => number
}

const OPFS_SYNC_WRITER_WORKER_SOURCE = `
'use strict';
const streams = new Map();
let nextStreamId = 1;
let queue = Promise.resolve();

async function openSyncHandleBySegments(segments) {
  if (!Array.isArray(segments) || segments.length === 0) {
    throw new Error('OPFS sync writer requires non-empty path segments');
  }
  if (!self.navigator || !self.navigator.storage || typeof self.navigator.storage.getDirectory !== 'function') {
    throw new Error('OPFS navigator.storage.getDirectory unavailable in Worker');
  }
  let dir = await self.navigator.storage.getDirectory();
  for (let i = 0; i < segments.length - 1; i += 1) {
    dir = await dir.getDirectoryHandle(segments[i], { create: true });
  }
  const leaf = segments[segments.length - 1];
  const fileHandle = await dir.getFileHandle(leaf, { create: true });
  if (typeof fileHandle.createSyncAccessHandle !== 'function') {
    throw new Error('OPFS createSyncAccessHandle unavailable in Worker');
  }
  const accessHandle = await fileHandle.createSyncAccessHandle();
  try {
    await accessHandle.truncate(0);
  } catch (err) {
    try { await accessHandle.close(); } catch (_) {}
    throw err;
  }
  return accessHandle;
}

async function handleRequest(msg) {
  const op = msg && msg.op;
  if (op === 'open') {
    const accessHandle = await openSyncHandleBySegments(msg.segments);
    const streamId = nextStreamId++;
    streams.set(streamId, { accessHandle, offset: 0 });
    return streamId;
  }
  if (op === 'write') {
    const entry = streams.get(msg.streamId);
    if (!entry) {
      throw new Error('OPFS sync stream not open: ' + String(msg.streamId));
    }
    const bytes = new Uint8Array(msg.buffer, msg.byteOffset || 0, msg.byteLength);
    let writtenTotal = 0;
    while (writtenTotal < bytes.byteLength) {
      const slice = writtenTotal === 0 ? bytes : bytes.subarray(writtenTotal);
      const written = await entry.accessHandle.write(slice, { at: entry.offset });
      const step = typeof written === 'number' && written > 0 ? written : slice.byteLength;
      entry.offset += step;
      writtenTotal += step;
    }
    return null;
  }
  if (op === 'close') {
    const entry = streams.get(msg.streamId);
    if (!entry) return null;
    streams.delete(msg.streamId);
    try {
      await entry.accessHandle.flush();
    } finally {
      await entry.accessHandle.close();
    }
    return null;
  }
  if (op === 'abort') {
    const entry = streams.get(msg.streamId);
    if (!entry) return null;
    streams.delete(msg.streamId);
    try {
      await entry.accessHandle.close();
    } catch (_) {}
    return null;
  }
  throw new Error('Unknown OPFS sync worker op: ' + String(op));
}

self.onmessage = (event) => {
  const msg = event.data;
  const id = msg && msg.id;
  queue = queue.then(async () => {
    try {
      const result = await handleRequest(msg);
      self.postMessage({ id, ok: true, result });
    } catch (error) {
      self.postMessage({
        id,
        ok: false,
        name: error && error.name ? String(error.name) : 'Error',
        message: error && error.message ? String(error.message) : String(error),
      });
    }
  });
};
`

interface MinimalWorkerLike {
  onmessage: ((event: { readonly data: unknown }) => void) | null
  onerror: ((event: { readonly message?: string }) => void) | null
  postMessage(message: unknown, transfer?: Transferable[]): void
  terminate(): void
}

const createInlineWorkerOpfsSyncWriteBridge = (): OpfsSyncWriteBridge | null => {
  const g = globalThis as {
    Worker?: new (scriptURL: string) => MinimalWorkerLike
    Blob?: typeof Blob
    URL?: {
      createObjectURL?: (blob: Blob) => string
      revokeObjectURL?: (url: string) => void
    }
  }
  if (
    typeof g.Worker !== 'function' ||
    typeof g.Blob !== 'function' ||
    typeof g.URL?.createObjectURL !== 'function'
  ) {
    return null
  }

  let worker: MinimalWorkerLike | null = null
  let blobUrlRevoked = false
  let blobUrl: string | null = null
  let rpcId = 0
  const pending = new Map<
    number,
    {
      readonly resolve: (value: unknown) => void
      readonly reject: (reason: Error) => void
      readonly timer: ReturnType<typeof setTimeout>
    }
  >()

  const revokeUrlOnce = (): void => {
    if (!blobUrlRevoked && blobUrl !== null) {
      blobUrlRevoked = true
      try {
        g.URL?.revokeObjectURL?.(blobUrl)
      } catch {
        // ignore revoke faults
      }
      blobUrl = null
    }
  }

  const teardownWorker = (reason: Error): void => {
    revokeUrlOnce()
    if (worker !== null) {
      try {
        worker.onmessage = null
        worker.onerror = null
        worker.terminate()
      } catch {
        // ignore terminate faults
      }
      worker = null
    }
    for (const [, entry] of pending) {
      clearTimeout(entry.timer)
      entry.reject(reason)
    }
    pending.clear()
  }

  const ensureWorker = (): MinimalWorkerLike => {
    if (worker !== null) return worker
    const blob = new g.Blob!([OPFS_SYNC_WRITER_WORKER_SOURCE], { type: 'application/javascript' })
    blobUrl = g.URL!.createObjectURL!(blob)
    let created: MinimalWorkerLike
    try {
      created = new g.Worker!(blobUrl)
    } catch (error) {
      revokeUrlOnce()
      throw error instanceof Error ? error : new Error(String(error))
    }
    created.onmessage = (event) => {
      revokeUrlOnce()
      const payload = event.data as {
        readonly id?: number
        readonly ok?: boolean
        readonly result?: unknown
        readonly name?: string
        readonly message?: string
      } | null
      if (!payload || typeof payload.id !== 'number') return
      const waiter = pending.get(payload.id)
      if (waiter === undefined) return
      pending.delete(payload.id)
      clearTimeout(waiter.timer)
      if (payload.ok) {
        waiter.resolve(payload.result)
      } else {
        const err = new Error(payload.message ?? 'OPFS sync worker operation failed')
        if (typeof payload.name === 'string' && payload.name !== '') {
          err.name = payload.name
        }
        waiter.reject(err)
      }
    }
    created.onerror = (event) => {
      const msg = typeof event?.message === 'string' && event.message !== ''
        ? event.message
        : 'OPFS sync write Worker failed to initialize'
      teardownWorker(new FilePortError('unavailable', msg))
    }
    worker = created
    return created
  }

  const callWorker = <T>(
    message: Record<string, unknown>,
    transfer: Transferable[],
    timeoutMs: number,
  ): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      let activeWorker: MinimalWorkerLike
      try {
        activeWorker = ensureWorker()
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)))
        return
      }
      rpcId += 1
      const id = rpcId
      const timer = setTimeout(() => {
        pending.delete(id)
        if (message.op === 'open') {
          teardownWorker(new FilePortError('unavailable', 'OPFS sync write Worker timed out'))
        }
        reject(new FilePortError('unavailable', `OPFS sync write Worker timeout on ${String(message.op)}`))
      }, timeoutMs)
      ;(timer as unknown as { unref?: () => void })?.unref?.()
      pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      })
      try {
        activeWorker.postMessage({ ...message, id }, transfer)
      } catch (error) {
        pending.delete(id)
        clearTimeout(timer)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })

  return {
    open: (segments) => callWorker<number>({ op: 'open', segments: [...segments] }, [], WORKER_OPEN_TIMEOUT_MS),
    async write(streamId, chunk) {
      const valid = assertBytes(chunk)
      if (valid.byteLength === 0) return
      const copy = new Uint8Array(valid.byteLength)
      copy.set(valid)
      await callWorker<null>(
        {
          op: 'write',
          streamId,
          buffer: copy.buffer,
          byteOffset: 0,
          byteLength: copy.byteLength,
        },
        [copy.buffer],
        WORKER_IO_TIMEOUT_MS,
      )
    },
    close: (streamId) => callWorker<null>({ op: 'close', streamId }, [], WORKER_IO_TIMEOUT_MS).then(() => undefined),
    abort: (streamId) => callWorker<null>({ op: 'abort', streamId }, [], WORKER_OPEN_TIMEOUT_MS).then(() => undefined),
  }
}

let sharedDefaultSyncWriteBridge: OpfsSyncWriteBridge | null | undefined

const getDefaultSyncWriteBridge = (): OpfsSyncWriteBridge | null => {
  if (sharedDefaultSyncWriteBridge === undefined) {
    sharedDefaultSyncWriteBridge = createInlineWorkerOpfsSyncWriteBridge()
  }
  return sharedDefaultSyncWriteBridge
}

/**
 * 打开 OPFS 文件句柄的跨内核可写流：
 * - 主线程支持 `handle.createWritable` 时直接调用；
 * - 主线程缺失 `createWritable`（如 iOS Safari / WebKit）时，透明回落至 Worker `createSyncAccessHandle` 桥接。
 */
export const openOpfsHandleWritable = async (
  handle: OpfsFileHandle,
  segmentsFromOriginRoot: readonly string[],
  syncBridge?: OpfsSyncWriteBridge | null,
): Promise<OpfsWritableStream> => {
  if (typeof handle.createWritable === 'function') {
    return handle.createWritable({ keepExistingData: false })
  }
  const bridge = syncBridge === undefined ? getDefaultSyncWriteBridge() : syncBridge
  if (bridge === null) {
    throw new FilePortError(
      'unavailable',
      'OPFS FileSystemFileHandle.createWritable is undefined and Worker SyncAccessHandle bridge is unavailable',
    )
  }
  const streamId = await bridge.open(segmentsFromOriginRoot)
  let closed = false
  return {
    async write(data: Uint8Array): Promise<void> {
      if (closed) {
        throw new FilePortError('unavailable', 'OPFS sync writable stream is already closed')
      }
      await bridge.write(streamId, data)
    },
    async close(): Promise<void> {
      if (closed) return
      closed = true
      await bridge.close(streamId)
    },
    async abort(): Promise<void> {
      if (closed) return
      closed = true
      await bridge.abort(streamId).catch(() => undefined)
    },
  }
}

const defaultStorageManager = (): StorageManagerLike | null => {
  const nav = (globalThis as { navigator?: { storage?: StorageManagerLike } }).navigator
  return nav?.storage ?? null
}

const defaultWebLocks = (): WebLockLike | null => {
  const nav = (globalThis as { navigator?: { locks?: WebLockLike } }).navigator
  return nav?.locks && typeof nav.locks.request === 'function' ? nav.locks : null
}

const isNotFoundDomError = (error: unknown): boolean => {
  const name = (error as { name?: unknown } | null)?.name
  return name === 'NotFoundError' || name === 'TypeMismatchError'
}

const isTempSegment = (name: string): boolean => name.startsWith(TEMP_FILE_PREFIX)

const splitSegments = (logicalPath: string): { readonly dirs: readonly string[]; readonly leaf: string } => {
  const normalized = normalizeLogicalPath(logicalPath)
  const parts = normalized.split('/')
  const leaf = parts[parts.length - 1]
  if (leaf === undefined || isTempSegment(leaf)) {
    throw new FilePortError('invalid_path', `reserved or empty file name: ${normalized}`)
  }
  for (const dir of parts.slice(0, -1)) {
    if (isTempSegment(dir)) {
      throw new FilePortError('invalid_path', `reserved directory segment: ${normalized}`)
    }
  }
  return { dirs: parts.slice(0, -1), leaf }
}

const readDiskAllowance = async (storage: StorageManagerLike | null): Promise<number | null> => {
  if (!storage || typeof storage.estimate !== 'function') {
    return null
  }
  try {
    const { quota, usage } = await storage.estimate()
    if (
      typeof quota !== 'number' ||
      typeof usage !== 'number' ||
      !Number.isFinite(quota) ||
      !Number.isFinite(usage) ||
      quota < 0 ||
      usage < 0 ||
      quota < usage
    ) {
      return null
    }
    return Math.floor(quota - usage)
  } catch {
    return null
  }
}

/**
 * 端到端 OPFS 可写性真探针：
 * 不仅验证 `navigator.storage.getDirectory()` 可打开，还真实执行一次 1 字节创建、写入、刷盘关闭与长度回读校验。
 * 在 iOS Safari 上自动验证 Worker `createSyncAccessHandle` 桥接可用；若主线程与 Worker 均不可写则返回 `false`。
 */
const OPFS_PROBE_SESSION_CACHE_KEY = 'jingluo:opfs-probe:v1'
let opfsProbeMemo = new WeakMap<object, Promise<boolean>>()

const readOpfsSessionCache = (): boolean => {
  try {
    const s = (globalThis as { sessionStorage?: { getItem?: (k: string) => string | null } }).sessionStorage
    return typeof s?.getItem === 'function' && s.getItem(OPFS_PROBE_SESSION_CACHE_KEY) === '1'
  } catch {
    return false
  }
}

const writeOpfsSessionCache = (): void => {
  try {
    const s = (globalThis as { sessionStorage?: { setItem?: (k: string, v: string) => void } }).sessionStorage
    s?.setItem?.(OPFS_PROBE_SESSION_CACHE_KEY, '1')
  } catch {
    // ignore restricted sessionStorage
  }
}

export const resetOpfsProbeCacheForTesting = (): void => {
  opfsProbeMemo = new WeakMap<object, Promise<boolean>>()
  try {
    const s = (globalThis as { sessionStorage?: { removeItem?: (k: string) => void } }).sessionStorage
    s?.removeItem?.(OPFS_PROBE_SESSION_CACHE_KEY)
  } catch {
    // ignore restricted sessionStorage
  }
}

const runOpfsWriteProbe = async (
  storage: StorageManagerLike,
  useSessionCache: boolean,
  syncWriteBridge?: OpfsSyncWriteBridge | null,
): Promise<boolean> => {
  if (typeof storage.getDirectory !== 'function') {
    return false
  }
  let root: OpfsDirectoryHandle
  try {
    root = await storage.getDirectory()
    if (
      root === null ||
      typeof root.getDirectoryHandle !== 'function' ||
      typeof root.getFileHandle !== 'function'
    ) {
      return false
    }
  } catch {
    return false
  }

  if (useSessionCache && readOpfsSessionCache()) {
    return true
  }

  const probeName = `${TEMP_FILE_PREFIX}probe-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  let writable: OpfsWritableStream | null = null
  try {
    const probeHandle = await root.getFileHandle(probeName, { create: true })
    writable = await openOpfsHandleWritable(probeHandle, [probeName], syncWriteBridge)
    await writable.write(new Uint8Array([0x4a]))
    await writable.close()
    writable = null
    const probeFile = await probeHandle.getFile()
    const ok = probeFile.size === 1
    if (ok && useSessionCache) {
      writeOpfsSessionCache()
    }
    return ok
  } catch {
    await writable?.abort().catch(() => undefined)
    return false
  } finally {
    await root.removeEntry?.(probeName).catch(() => undefined)
  }
}

export const probeOpfsAvailable = async (
  storage?: StorageManagerLike | null,
  options?: { readonly syncWriteBridge?: OpfsSyncWriteBridge | null; readonly force?: boolean },
): Promise<boolean> => {
  const isImplicitDefault = storage === undefined
  const resolvedStorage = isImplicitDefault ? defaultStorageManager() : storage
  if (!resolvedStorage || typeof resolvedStorage.getDirectory !== 'function') {
    return false
  }

  const canMemoize = options?.syncWriteBridge === undefined && options?.force !== true
  if (canMemoize && typeof resolvedStorage === 'object') {
    const hit = opfsProbeMemo.get(resolvedStorage)
    if (hit !== undefined) {
      return hit
    }
    const pending = runOpfsWriteProbe(resolvedStorage, isImplicitDefault, options?.syncWriteBridge).then((ok) => {
      if (!ok) {
        opfsProbeMemo.delete(resolvedStorage)
      }
      return ok
    })
    opfsProbeMemo.set(resolvedStorage, pending)
    return pending
  }

  return runOpfsWriteProbe(resolvedStorage, false, options?.syncWriteBridge)
}

export const createOpfsDurableFilePort = (
  options: OpfsDurableFilePortOptions = {},
): DurableFilePort => {
  const rootDirName = normalizeLogicalPath(options.rootDirectoryName ?? 'jingluo-files')
  const rootSegments = rootDirName.split('/')
  const chunkBytes = Math.max(16 * 1024, options.chunkBytes ?? DEFAULT_OPFS_CHUNK_BYTES)
  const storage = options.storageManager === undefined ? defaultStorageManager() : options.storageManager
  const locks = options.locks === undefined ? defaultWebLocks() : options.locks
  const syncWriteBridge = options.syncWriteBridge
  const now = options.now ?? Date.now
  const lockName = `jingluo:opfs:fs:${rootDirName}`

  let seq = 0
  let tail: Promise<unknown> = Promise.resolve()
  let cachedRootPromise: Promise<OpfsDirectoryHandle> | null = null

  const originSegmentsOf = (dirs: readonly string[], leafName: string): readonly string[] => [
    ...rootSegments,
    ...dirs,
    leafName,
  ]

  const openWritable = (
    handle: OpfsFileHandle,
    dirs: readonly string[],
    leafName: string,
  ): Promise<OpfsWritableStream> =>
    openOpfsHandleWritable(handle, originSegmentsOf(dirs, leafName), syncWriteBridge)

  const resolveRootDir = async (): Promise<OpfsDirectoryHandle> => {
    if (!storage || typeof storage.getDirectory !== 'function') {
      throw new FilePortError('unavailable', 'OPFS navigator.storage.getDirectory is unavailable')
    }
    if (cachedRootPromise === null) {
      cachedRootPromise = (async () => {
        const originRoot = await storage.getDirectory!()
        let current = originRoot
        for (const seg of rootSegments) {
          current = await current.getDirectoryHandle(seg, { create: true })
        }
        return current
      })().catch((error) => {
        cachedRootPromise = null
        throw classifyFileFault(error)
      })
    }
    return cachedRootPromise
  }

  const runSerialized = <T>(
    mode: 'shared' | 'exclusive',
    work: (root: OpfsDirectoryHandle) => Promise<T>,
  ): Promise<T> => {
    const execute = async (): Promise<T> => {
      const task = async (): Promise<T> => {
        try {
          const root = await resolveRootDir()
          return await work(root)
        } catch (error) {
          throw classifyFileFault(error)
        }
      }
      return locks ? locks.request(lockName, { mode }, task) : task()
    }
    const next = tail.then(execute)
    tail = next.catch(() => undefined)
    return next
  }

  const navigateDirectory = async (
    root: OpfsDirectoryHandle,
    dirs: readonly string[],
    create: boolean,
  ): Promise<OpfsDirectoryHandle> => {
    let current = root
    for (const seg of dirs) {
      try {
        current = await current.getDirectoryHandle(seg, { create })
      } catch (error) {
        if (!create && isNotFoundDomError(error)) {
          throw new FilePortError('not_found', `directory segment not found: ${seg}`, error)
        }
        throw classifyFileFault(error)
      }
    }
    return current
  }

  const resolveFileHandle = async (
    root: OpfsDirectoryHandle,
    logicalPath: string,
    create: boolean,
  ): Promise<{
    readonly parent: OpfsDirectoryHandle
    readonly handle: OpfsFileHandle
    readonly dirs: readonly string[]
    readonly leaf: string
  }> => {
    const { dirs, leaf } = splitSegments(logicalPath)
    const parent = await navigateDirectory(root, dirs, create)
    try {
      const handle = await parent.getFileHandle(leaf, { create })
      return { parent, handle, dirs, leaf }
    } catch (error) {
      if (!create && isNotFoundDomError(error)) {
        throw new FilePortError('not_found', `no such file: ${logicalPath}`, error)
      }
      throw classifyFileFault(error)
    }
  }

  const hashReadFileBounded = async (file: OpfsReadFile): Promise<{ byteLength: number; sha256: string }> => {
    const total = file.size
    const hasher = createSha256Stream()
    for (let offset = 0; offset < total; offset += chunkBytes) {
      const end = Math.min(total, offset + chunkBytes)
      const sliceBuffer = await file.slice(offset, end).arrayBuffer()
      hasher.update(new Uint8Array(sliceBuffer))
    }
    return { byteLength: total, sha256: hasher.digest() }
  }

  const writeStreamChunks = async (
    writable: OpfsWritableStream,
    bytes: Uint8Array,
  ): Promise<{ byteLength: number; sha256: string }> => {
    const hasher = createSha256Stream()
    try {
      for (let offset = 0; offset < bytes.byteLength; offset += chunkBytes) {
        const chunk = bytes.subarray(offset, Math.min(bytes.byteLength, offset + chunkBytes))
        hasher.update(chunk)
        await writable.write(chunk)
      }
      await writable.close()
      return { byteLength: bytes.byteLength, sha256: hasher.digest() }
    } catch (error) {
      await writable.abort(error).catch(() => undefined)
      throw error
    }
  }

  const nextTempLeaf = (leaf: string): string => {
    seq += 1
    return `${TEMP_FILE_PREFIX}${leaf}-${now()}-${seq}`
  }

  const publishTempHandle = async (
    parent: OpfsDirectoryHandle,
    dirs: readonly string[],
    tempHandle: OpfsFileHandle,
    tempName: string,
    leaf: string,
  ): Promise<OpfsFileHandle> => {
    if (typeof tempHandle.move === 'function') {
      await tempHandle.move(parent, leaf)
      return parent.getFileHandle(leaf, { create: false })
    }
    const tempFile = await tempHandle.getFile()
    const targetHandle = await parent.getFileHandle(leaf, { create: true })
    const writable = await openWritable(targetHandle, dirs, leaf)
    try {
      for (let offset = 0; offset < tempFile.size; offset += chunkBytes) {
        const part = new Uint8Array(
          await tempFile.slice(offset, Math.min(tempFile.size, offset + chunkBytes)).arrayBuffer(),
        )
        await writable.write(part)
      }
      await writable.close()
    } catch (error) {
      await writable.abort(error).catch(() => undefined)
      throw error
    } finally {
      await parent.removeEntry(tempName).catch(() => undefined)
    }
    return targetHandle
  }

  const readBytes: DurableFilePort['readBytes'] = async (path) => {
    const normalized = normalizeLogicalPath(path)
    return runSerialized('shared', async (root) => {
      const { handle } = await resolveFileHandle(root, normalized, false)
      const file = await handle.getFile()
      return new Uint8Array(await file.arrayBuffer())
    })
  }

  const openReader: NonNullable<DurableFilePort['openReader']> = async (path) => {
    const normalized = normalizeLogicalPath(path)
    const file = await runSerialized('shared', async (root) => {
      const { handle } = await resolveFileHandle(root, normalized, false)
      return handle.getFile()
    })
    let offset = 0
    let closed = false
    return {
      size: file.size,
      async read(maxBytes: number): Promise<Uint8Array> {
        if (closed) {
          throw new FilePortError('unavailable', `reader already closed for ${normalized}`)
        }
        if (!Number.isFinite(maxBytes) || maxBytes <= 0 || offset >= file.size) {
          return new Uint8Array(0)
        }
        const end = Math.min(file.size, offset + Math.floor(maxBytes))
        const chunk = new Uint8Array(await file.slice(offset, end).arrayBuffer())
        offset = end
        return chunk
      },
      async close(): Promise<void> {
        closed = true
      },
    } satisfies FilePortReader
  }

  const hashFile: NonNullable<DurableFilePort['hashFile']> = async (path) => {
    const normalized = normalizeLogicalPath(path)
    return runSerialized('shared', async (root) => {
      const { handle } = await resolveFileHandle(root, normalized, false)
      const file = await handle.getFile()
      return hashReadFileBounded(file)
    })
  }

  const writeBytes: DurableFilePort['writeBytes'] = async (path, bytes) => {
    const normalized = normalizeLogicalPath(path)
    const copy = assertBytes(bytes).slice()
    await runSerialized('exclusive', async (root) => {
      const { handle, dirs, leaf } = await resolveFileHandle(root, normalized, true)
      const writable = await openWritable(handle, dirs, leaf)
      await writeStreamChunks(writable, copy)
    })
  }

  const writeAtomic: DurableFilePort['writeAtomic'] = async (targetPath, bytes) => {
    const normalized = normalizeLogicalPath(targetPath)
    const copy = assertBytes(bytes).slice()
    return runSerialized('exclusive', async (root) => {
      const { dirs, leaf } = splitSegments(normalized)
      const parent = await navigateDirectory(root, dirs, true)
      const tempName = nextTempLeaf(leaf)
      const tempHandle = await parent.getFileHandle(tempName, { create: true })
      try {
        const writable = await openWritable(tempHandle, dirs, tempName)
        const written = await writeStreamChunks(writable, copy)
        const targetHandle = await publishTempHandle(parent, dirs, tempHandle, tempName, leaf)
        const actual = await hashReadFileBounded(await targetHandle.getFile())
        if (actual.byteLength !== copy.byteLength || actual.sha256 !== written.sha256) {
          await parent.removeEntry(leaf).catch(() => undefined)
          throw new FilePortError(
            'corrupt',
            `OPFS writeAtomic verification mismatch on ${normalized}: expected ${written.sha256} (${copy.byteLength}B), got ${actual.sha256} (${actual.byteLength}B)`,
          )
        }
        return {
          path: normalized,
          byteLength: actual.byteLength,
          sha256: actual.sha256,
        } satisfies DurableWriteReceipt
      } catch (error) {
        await parent.removeEntry(tempName).catch(() => undefined)
        throw classifyFileFault(error)
      }
    })
  }

  const openNewWriter: NonNullable<DurableFilePort['openNewWriter']> = async (path) => {
    const normalized = normalizeLogicalPath(path)
    const root = await resolveRootDir()
    const { dirs, leaf } = splitSegments(normalized)
    const parent = await navigateDirectory(root, dirs, true)
    const tempName = nextTempLeaf(leaf)
    const tempHandle = await parent.getFileHandle(tempName, { create: true })
    let writable: OpfsWritableStream
    try {
      writable = await openWritable(tempHandle, dirs, tempName)
    } catch (error) {
      await parent.removeEntry(tempName).catch(() => undefined)
      throw classifyFileFault(error)
    }
    let settled = false

    return {
      async write(chunk: Uint8Array): Promise<void> {
        if (settled) {
          throw new FilePortError('unavailable', `writer already closed for ${normalized}`)
        }
        await writable.write(assertBytes(chunk))
      },
      async close(): Promise<void> {
        if (settled) return
        settled = true
        await runSerialized('exclusive', async () => {
          try {
            await writable.close()
            await publishTempHandle(parent, dirs, tempHandle, tempName, leaf)
          } catch (error) {
            await writable.abort(error).catch(() => undefined)
            await parent.removeEntry(tempName).catch(() => undefined)
            throw classifyFileFault(error)
          }
        })
      },
      async discard(): Promise<void> {
        if (settled) return
        settled = true
        await writable.abort('discarded').catch(() => undefined)
        await parent.removeEntry(tempName).catch(() => undefined)
      },
    }
  }

  const renameAtomic: DurableFilePort['renameAtomic'] = async (fromPath, toPath) => {
    const normalizedFrom = normalizeLogicalPath(fromPath)
    const normalizedTo = normalizeLogicalPath(toPath)
    await runSerialized('exclusive', async (root) => {
      const source = await resolveFileHandle(root, normalizedFrom, false)
      if (normalizedFrom === normalizedTo) {
        return
      }
      const { dirs: toDirs, leaf: toLeaf } = splitSegments(normalizedTo)
      const destParent = await navigateDirectory(root, toDirs, true)
      if (typeof source.handle.move === 'function') {
        await source.handle.move(destParent, toLeaf)
        return
      }
      const sourceFile = await source.handle.getFile()
      const sourceDigest = await hashReadFileBounded(sourceFile)
      const destHandle = await destParent.getFileHandle(toLeaf, { create: true })
      const writable = await openWritable(destHandle, toDirs, toLeaf)
      try {
        for (let offset = 0; offset < sourceFile.size; offset += chunkBytes) {
          const slice = new Uint8Array(
            await sourceFile.slice(offset, Math.min(sourceFile.size, offset + chunkBytes)).arrayBuffer(),
          )
          await writable.write(slice)
        }
        await writable.close()
      } catch (error) {
        await writable.abort(error).catch(() => undefined)
        throw classifyFileFault(error)
      }
      const destDigest = await hashReadFileBounded(await destHandle.getFile())
      if (destDigest.byteLength !== sourceDigest.byteLength || destDigest.sha256 !== sourceDigest.sha256) {
        await destParent.removeEntry(toLeaf).catch(() => undefined)
        throw new FilePortError('corrupt', `OPFS renameAtomic verification failed: ${normalizedFrom} -> ${normalizedTo}`)
      }
      await source.parent.removeEntry(source.leaf)
    })
  }

  const copyStream: DurableFilePort['copyStream'] = async (fromPath, toPath, onProgress) => {
    const normalizedFrom = normalizeLogicalPath(fromPath)
    const normalizedTo = normalizeLogicalPath(toPath)
    return runSerialized('exclusive', async (root) => {
      const source = await resolveFileHandle(root, normalizedFrom, false)
      const sourceFile = await source.handle.getFile()
      const { dirs: toDirs, leaf: toLeaf } = splitSegments(normalizedTo)
      const destParent = await navigateDirectory(root, toDirs, true)
      const tempName = nextTempLeaf(toLeaf)
      const tempHandle = await destParent.getFileHandle(tempName, { create: true })
      const writable = await openWritable(tempHandle, toDirs, tempName)
      const hasher = createSha256Stream()
      let written = 0
      try {
        for (let offset = 0; offset < sourceFile.size; offset += chunkBytes) {
          const end = Math.min(sourceFile.size, offset + chunkBytes)
          const part = new Uint8Array(await sourceFile.slice(offset, end).arrayBuffer())
          hasher.update(part)
          await writable.write(part)
          written += part.byteLength
          onProgress?.(written)
        }
        await writable.close()
        const expectedSha256 = hasher.digest()
        const published = await publishTempHandle(destParent, toDirs, tempHandle, tempName, toLeaf)
        const verified = await hashReadFileBounded(await published.getFile())
        if (verified.byteLength !== written || verified.sha256 !== expectedSha256) {
          await destParent.removeEntry(toLeaf).catch(() => undefined)
          throw new FilePortError('corrupt', `OPFS copyStream verification failed on ${normalizedTo}`)
        }
        return { byteLength: verified.byteLength, sha256: verified.sha256 }
      } catch (error) {
        await writable.abort(error).catch(() => undefined)
        await destParent.removeEntry(tempName).catch(() => undefined)
        throw classifyFileFault(error)
      }
    })
  }

  const stat: DurableFilePort['stat'] = async (path) => {
    const normalized = normalizeLogicalPath(path)
    return runSerialized('shared', async (root) => {
      try {
        const { handle } = await resolveFileHandle(root, normalized, false)
        const file = await handle.getFile()
        return { byteLength: file.size, mtimeMs: file.lastModified }
      } catch (error) {
        if (error instanceof FilePortError && error.kind === 'not_found') {
          return null
        }
        throw error
      }
    })
  }

  const exists: DurableFilePort['exists'] = async (path) => (await stat(path)) !== null

  const remove: DurableFilePort['remove'] = async (path) => {
    const normalized = normalizeLogicalPath(path)
    await runSerialized('exclusive', async (root) => {
      const { dirs, leaf } = splitSegments(normalized)
      let parent: OpfsDirectoryHandle
      try {
        parent = await navigateDirectory(root, dirs, false)
      } catch (error) {
        if (error instanceof FilePortError && error.kind === 'not_found') {
          return
        }
        throw error
      }
      try {
        await parent.removeEntry(leaf)
      } catch (error) {
        if (isNotFoundDomError(error)) {
          return
        }
        throw classifyFileFault(error)
      }
    })
  }

  const list: DurableFilePort['list'] = async (prefix) => {
    const dirPrefix = prefix === undefined || prefix === '' ? '' : normalizeLogicalPath(prefix)
    return runSerialized('shared', async (root) => {
      const results: string[] = []
      const walk = async (dir: OpfsDirectoryHandle, relPrefix: string): Promise<void> => {
        for await (const [entryName, handle] of dir.entries()) {
          if (isTempSegment(entryName)) {
            continue
          }
          const fullPath = relPrefix === '' ? entryName : `${relPrefix}/${entryName}`
          if (handle.kind === 'file') {
            if (isUnderPrefix(fullPath, dirPrefix)) {
              results.push(fullPath)
            }
          } else if (
            dirPrefix === '' ||
            isUnderPrefix(fullPath, dirPrefix) ||
            dirPrefix.startsWith(`${fullPath}/`) ||
            dirPrefix === fullPath
          ) {
            await walk(handle, fullPath)
          }
        }
      }
      await walk(root, '')
      return results.sort()
    })
  }

  const availableDiskBytes: DurableFilePort['availableDiskBytes'] = () => readDiskAllowance(storage)

  return {
    readBytes,
    openReader,
    hashFile,
    writeBytes,
    openNewWriter,
    exists,
    remove,
    list,
    writeAtomic,
    renameAtomic,
    copyStream,
    stat,
    availableDiskBytes,
  }
}

/**
 * 受限 WebView / 隐私窗口禁用 OPFS 时的 DurableFilePort 降级适配器（基于 IndexedDB ByteStore）。
 */
export const createDurableByteStoreFilePort = (options: {
  readonly store: ByteStore | null | undefined
  readonly storageManager?: StorageManagerLike | null
  readonly now?: () => number
}): DurableFilePort => {
  const base = createWebFilePort({ store: options.store })
  const storage = options.storageManager === undefined ? defaultStorageManager() : options.storageManager

  const hashFile: NonNullable<DurableFilePort['hashFile']> = async (path) => {
    const bytes = await base.readBytes(path)
    return { byteLength: bytes.byteLength, sha256: sha256Hex(bytes) }
  }

  const writeAtomic: DurableFilePort['writeAtomic'] = async (targetPath, bytes) => {
    const normalized = normalizeLogicalPath(targetPath)
    const copy = assertBytes(bytes).slice()
    const expectedSha256 = sha256Hex(copy)
    await base.writeBytes(normalized, copy)
    const actual = await hashFile(normalized)
    if (actual.byteLength !== copy.byteLength || actual.sha256 !== expectedSha256) {
      await base.remove(normalized).catch(() => undefined)
      throw new FilePortError('corrupt', `ByteStore writeAtomic verification failed on ${normalized}`)
    }
    return { path: normalized, byteLength: actual.byteLength, sha256: expectedSha256 }
  }

  const openNewWriter: NonNullable<DurableFilePort['openNewWriter']> = async (path) => {
    const normalized = normalizeLogicalPath(path)
    if (!options.store) {
      throw new FilePortError('unavailable', 'no file store available')
    }
    const chunks: Uint8Array[] = []
    let total = 0
    let settled = false
    return {
      async write(chunk: Uint8Array): Promise<void> {
        if (settled) {
          throw new FilePortError('unavailable', `writer already closed for ${normalized}`)
        }
        const copy = assertBytes(chunk).slice()
        if (copy.byteLength > 0) {
          chunks.push(copy)
          total += copy.byteLength
        }
      },
      async close(): Promise<void> {
        if (settled) return
        settled = true
        const merged = new Uint8Array(total)
        let offset = 0
        for (const part of chunks) {
          merged.set(part, offset)
          offset += part.byteLength
        }
        chunks.length = 0
        await writeAtomic(normalized, merged)
      },
      async discard(): Promise<void> {
        if (settled) return
        settled = true
        chunks.length = 0
        total = 0
      },
    }
  }

  return {
    ...base,
    async openReader(path) {
      const bytes = await base.readBytes(path)
      let offset = 0
      let closed = false
      return {
        size: bytes.byteLength,
        async read(maxBytes: number): Promise<Uint8Array> {
          if (closed) throw new FilePortError('unavailable', `reader already closed for ${path}`)
          if (!Number.isFinite(maxBytes) || maxBytes <= 0 || offset >= bytes.byteLength) {
            return new Uint8Array(0)
          }
          const end = Math.min(bytes.byteLength, offset + Math.floor(maxBytes))
          const chunk = bytes.subarray(offset, end).slice()
          offset = end
          return chunk
        },
        async close(): Promise<void> {
          closed = true
        },
      }
    },
    openNewWriter,
    hashFile,
    writeAtomic,
    async renameAtomic(fromPath, toPath) {
      const from = normalizeLogicalPath(fromPath)
      const to = normalizeLogicalPath(toPath)
      const bytes = await base.readBytes(from)
      if (from === to) return
      await writeAtomic(to, bytes)
      await base.remove(from)
    },
    async copyStream(fromPath, toPath, onProgress) {
      const bytes = await base.readBytes(fromPath)
      const receipt = await writeAtomic(toPath, bytes)
      onProgress?.(receipt.byteLength)
      return { byteLength: receipt.byteLength, sha256: receipt.sha256 }
    },
    async stat(path) {
      try {
        const bytes = await base.readBytes(path)
        return { byteLength: bytes.byteLength, mtimeMs: (options.now ?? Date.now)() }
      } catch (error) {
        if (error instanceof FilePortError && error.kind === 'not_found') return null
        throw error
      }
    },
    availableDiskBytes: () => readDiskAllowance(storage),
  }
}
