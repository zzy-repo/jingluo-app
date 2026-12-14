/**
 * 基于浏览器 Origin Private File System (OPFS) 的 DurableFilePort 生产实现。
 *
 * 契约对齐（@jingluo/contracts/files & FILE-ENGINE-LAYER §4.2）：
 *  1. 路径安全：所有入口统一先过 normalizeLogicalPath，拒绝绝对路径、`..`、空段与控制字符；
 *  2. 原子发布（writeAtomic）：先写同目录隐藏暂存文件 `.jingluo-tmp-<ts>-<seq>` → close() 刷盘 →
 *     原生 move 覆盖（无 move 的 WebKit 内核走浏览器底层 swap-file createWritable 原子切换并清理暂存）→
 *     调用流式 hashFile 回读校验长度与 SHA-256；校验不符立即删除目标文件并抛 corrupt；
 *  3. 有界内存（copyStream / hashFile）：全程按 256KiB（DEFAULT_OPFS_CHUNK_BYTES）分片读取 File.slice()
 *     并喂入纯 TS createSha256Stream()，100MB 附件下 JS 堆峰值仅单块大小；
 *  4. 容量诚实（availableDiskBytes）：仅在 navigator.storage.estimate() 返回合法有限数值时计算剩余字节，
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
} from '@jingluo/contracts/files'
import { createSha256Stream, sha256Hex } from '../crypto/sha256.js'
import { createWebFilePort } from './web.js'

export const DEFAULT_OPFS_CHUNK_BYTES = 256 * 1024
const TEMP_FILE_PREFIX = '.jingluo-tmp-'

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
  createWritable(options?: { readonly keepExistingData?: boolean }): Promise<OpfsWritableStream>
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

export interface OpfsDurableFilePortOptions {
  readonly rootDirectoryName?: string
  readonly chunkBytes?: number
  readonly storageManager?: StorageManagerLike | null
  readonly locks?: WebLockLike | null
  readonly now?: () => number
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

export const probeOpfsAvailable = async (
  storage: StorageManagerLike | null = defaultStorageManager(),
): Promise<boolean> => {
  if (!storage || typeof storage.getDirectory !== 'function') {
    return false
  }
  try {
    const root = await storage.getDirectory()
    return root !== null && typeof root.getDirectoryHandle === 'function'
  } catch {
    return false
  }
}

export const createOpfsDurableFilePort = (
  options: OpfsDurableFilePortOptions = {},
): DurableFilePort => {
  const rootDirName = normalizeLogicalPath(options.rootDirectoryName ?? 'jingluo-files')
  const chunkBytes = Math.max(16 * 1024, options.chunkBytes ?? DEFAULT_OPFS_CHUNK_BYTES)
  const storage = options.storageManager === undefined ? defaultStorageManager() : options.storageManager
  const locks = options.locks === undefined ? defaultWebLocks() : options.locks
  const now = options.now ?? Date.now
  const lockName = `jingluo:opfs:fs:${rootDirName}`

  let seq = 0
  let tail: Promise<unknown> = Promise.resolve()
  let cachedRootPromise: Promise<OpfsDirectoryHandle> | null = null

  const resolveRootDir = async (): Promise<OpfsDirectoryHandle> => {
    if (!storage || typeof storage.getDirectory !== 'function') {
      throw new FilePortError('unavailable', 'OPFS navigator.storage.getDirectory is unavailable')
    }
    if (cachedRootPromise === null) {
      cachedRootPromise = (async () => {
        const originRoot = await storage.getDirectory!()
        let current = originRoot
        for (const seg of rootDirName.split('/')) {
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
  ): Promise<{ readonly parent: OpfsDirectoryHandle; readonly handle: OpfsFileHandle; readonly leaf: string }> => {
    const { dirs, leaf } = splitSegments(logicalPath)
    const parent = await navigateDirectory(root, dirs, create)
    try {
      const handle = await parent.getFileHandle(leaf, { create })
      return { parent, handle, leaf }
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
    const writable = await targetHandle.createWritable({ keepExistingData: false })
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
      const { handle } = await resolveFileHandle(root, normalized, true)
      const writable = await handle.createWritable({ keepExistingData: false })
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
        const writable = await tempHandle.createWritable({ keepExistingData: false })
        const written = await writeStreamChunks(writable, copy)
        const targetHandle = await publishTempHandle(parent, tempHandle, tempName, leaf)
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
    const writable = await tempHandle.createWritable({ keepExistingData: false })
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
            await publishTempHandle(parent, tempHandle, tempName, leaf)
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
      const writable = await destHandle.createWritable({ keepExistingData: false })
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
      const writable = await tempHandle.createWritable({ keepExistingData: false })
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
        const published = await publishTempHandle(destParent, tempHandle, tempName, toLeaf)
        const verified = await hashReadFileBounded(await published.getFile())
        if (verified.byteLength !== written || verified.sha256 !== expectedSha256) {
          await destParent.removeEntry(toLeaf).catch(() => undefined)
          throw new FilePortError('corrupt', `OPFS copyStream verification failed on ${normalizedTo}`)
        }
        return { byteLength: written, sha256: expectedSha256 }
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
