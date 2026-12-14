/**
 * FilePort：二进制文件读写端口。路径是「逻辑路径」，与宿主文件系统无关。
 *
 * 逻辑路径规则（{@link normalizeLogicalPath}）：相对路径，用 `/` 分段，大小写敏感；
 * 每段非空，不得是 `.` / `..`，不得含 `\`、`:`、控制字符（含 NUL）；
 * 绝对路径、盘符、空段（`a//b`、结尾 `/`）、`..` 逃逸一律拒绝（invalid_path）。
 * 不做任何解码（`%2e%2e` 只是普通名字）。
 *
 * 约定：写入存副本、读出给副本；同一实例上的操作按调用顺序生效；
 * remove 不存在的文件视为成功；list(prefix) 按路径段边界匹配、递归、按码元序排序。
 * 原生实现（Capacitor Filesystem / SAF）不在本目录，本机无法验证。
 */
export type FilePortErrorKind = 'invalid_path' | 'not_found' | 'unavailable' | 'denied' | 'corrupt'

export class FilePortError extends Error {
  readonly kind: FilePortErrorKind

  constructor(kind: FilePortErrorKind, message: string, cause?: unknown) {
    // 同 SecureStoreError：`super(message, { cause })` 是 Chrome 93+ 的写法，WebView 83 会丢掉 cause
    super(message)
    if (cause !== undefined) {
      (this as { cause?: unknown }).cause = cause
    }
    this.name = 'FilePortError'
    this.kind = kind
  }
}

export interface FilePortReader {
  /** Known byte length when the host reports it; omitted when unknown. */
  readonly size?: number
  /** Read up to maxBytes sequential bytes; returns empty Uint8Array at EOF. */
  read(maxBytes: number): Promise<Uint8Array>
  close(): Promise<void>
}

export interface FilePort {
  /** 不存在抛 not_found；内容不是字节抛 corrupt */
  readBytes(path: string): Promise<Uint8Array>
  /** Optional bounded-memory sequential reader for streaming large files. */
  openReader?(path: string): Promise<FilePortReader>
  /** Optional bounded-memory digest of a logical file, without writing a copy. */
  hashFile?(path: string): Promise<{ byteLength: number; sha256: string }>
  writeBytes(path: string, bytes: Uint8Array): Promise<void>
  /** Create a new private staging file; callers must close or discard the writer. */
  openNewWriter?(path: string): Promise<{
    write(bytes: Uint8Array): Promise<void>
    close(): Promise<void>
    discard(): Promise<void>
  }>
  exists(path: string): Promise<boolean>
  remove(path: string): Promise<void>
  /** prefix 缺省或 '' 表示根；返回逻辑路径 */
  list(prefix?: string): Promise<string[]>
}

/** 字节存储后端，键是已校验的逻辑路径。 */
export interface ByteStore {
  /** 不存在时返回 undefined，非字节内容由调用方判定为损坏。 */
  get(path: string): Promise<unknown>
  put(path: string, bytes: Uint8Array): Promise<void>
  delete(path: string): Promise<void>
  keys(): Promise<string[]>
  /** 可选：直接判断存在，避免为此读取大文件。 */
  has?(path: string): Promise<boolean>
}

const MAX_PATH = 1024
const MAX_SEGMENT = 255
const hasForbiddenChar = (segment: string): boolean =>
  [...segment].some((ch) => {
    const code = ch.charCodeAt(0)
    return code < 0x20 || code === 0x7f || ch === '\\' || ch === ':'
  })

export const normalizeLogicalPath = (path: unknown): string => {
  const reject = (why: string): never => {
    throw new FilePortError('invalid_path', `invalid logical path: ${why}`)
  }
  if (typeof path !== 'string' || path === '') {
    return reject('must be a non-empty string')
  }
  if (path.length > MAX_PATH) {
    return reject('too long')
  }
  for (const segment of path.split('/')) {
    if (segment === '') {
      reject('empty segment (absolute path or "//")')
    }
    if (segment === '.' || segment === '..') {
      reject('"." / ".." segment')
    }
    if (segment.length > MAX_SEGMENT) {
      reject('segment too long')
    }
    if (hasForbiddenChar(segment)) {
      reject('forbidden character')
    }
  }
  return path
}

export const assertBytes = (bytes: unknown): Uint8Array => {
  if (!(bytes instanceof Uint8Array)) {
    throw new TypeError('FilePort bytes must be a Uint8Array')
  }
  return bytes
}

export const classifyFileFault = (error: unknown): FilePortError => {
  if (error instanceof FilePortError) {
    return error
  }
  const name = (error as { name?: unknown } | null)?.name
  const denied = name === 'SecurityError' || name === 'NotAllowedError'
  return new FilePortError(denied ? 'denied' : 'unavailable', denied ? 'file access denied' : 'file store unavailable', error)
}

/** 路径是否落在 prefix 目录下（段边界；prefix 为空表示根） */
export const isUnderPrefix = (path: string, prefix: string): boolean =>
  prefix === '' || path.startsWith(`${prefix}/`)

// ───────────────────── Phase 1 新增：durable / 内容寻址扩展（FILE-ENGINE-LAYER §4.2、§4.4） ─────────────────────
// 现有 `FilePort` 只保证「读写字节」，不保证「原子发布」。大附件（100MB 级）落盘必须走
// staging → flush → 原子 rename → 哈希校验，否则崩溃/断电会在目标路径留下半个文件，
// 而主库已经把它当成「已 durable 的原件」引用了 —— 这正是 §4.1 L1 禁止的形态。
//
// 为什么单独一个接口而不是给 FilePort 加可选方法：可选方法会让调用方被迫写
// `if (typeof port.writeAtomic === function)` 这种运行期嗅探，等于把「能力缺失」藏起来。
// 拆成独立接口后，装配层要么注入 DurableFilePort，要么显式不提供该能力（fail-closed）。

/** 一次原子写的收据：调用方据此判断「这件事真的落盘了」而不是「调用返回了」。 */
export type DurableWriteReceipt = {
  /** 目标逻辑路径。 */
  readonly path: string
  readonly byteLength: number
  /** 小写十六进制 SHA-256（写入过程中计算，不是写完再读一遍）。 */
  readonly sha256: string
}

/** 原子发布与流式复制能力。原生/POSIX 文件系统必须提供；纯内存实现可显式不实现。 */
export interface DurableFilePort extends FilePort {
  /**
   * 写临时文件 → flush/fsync → 原子 rename 到目标路径。
   * 失败时目标路径保持原状（不得留下半写文件）；临时文件由实现方清理。
   */
  writeAtomic(targetPath: string, bytes: Uint8Array): Promise<DurableWriteReceipt>
  /** 原子改名（跨目录也走同一次 rename；跨设备时实现方必须先复制再 rename 并明确报告）。 */
  renameAtomic(fromPath: string, toPath: string): Promise<void>
  /** 流式分块复制，避免整份原件进 JS 堆；返回校验过的长度与哈希。 */
  copyStream(
    fromPath: string,
    toPath: string,
    onProgress?: (written: number) => void,
  ): Promise<{ byteLength: number; sha256: string }>
  stat(path: string): Promise<{ byteLength: number; mtimeMs: number } | null>
  /** 无法确认剩余空间时**必须返回 null**，严禁编造数字（DataProtection 屏按 null 显示「未知」）。 */
  availableDiskBytes(): Promise<number | null>
}

/** 内容寻址原件仓的落盘收据。 */
export type StoredObjectReceipt = {
  readonly sha256: string
  readonly byteLength: number
  /** 仓内逻辑路径（`objects/<scopeHash>/<sha256[0..2]>/<sha256>`）。 */
  readonly storagePath: string
  /** true = 本次命中已有对象（去重），未重复写入字节。 */
  readonly deduplicated: boolean
}

/**
 * 内容寻址原件仓 —— L1 主存储在**文件侧**的唯一写入口。
 *
 * 强制流程：`staging/<scopeHash>/<txId>.tmp` 写入 + 边写边算 sha256 → flush → 原子 rename 到
 * `objects/<scopeHash>/<sha256[0..1]>/<sha256>` → 回读校验长度与哈希。任何一步失败都不得让
 * 主库拿到可提交的引用（DS02/DS05）。
 *
 * 作用域隔离：`scopeId` 必须参与物理路径（`scopeHash`），否则跨账号内容寻址去重会变成
 * 「A 账号能探测 B 账号有没有某文件」的侧信道（§4.4 明确禁止跨账号去重泄露）。
 */
export interface ContentAddressedStorePort {
  putObject(scopeId: string, source: Uint8Array | { logicalPath: string }, options?: {
    /** Keep a pre-existing object intact when deduplication verification fails. */
    readonly preserveExisting?: boolean
    /** Refuse publication if an already-referenced object is missing. */
    readonly requireExisting?: boolean
  }): Promise<StoredObjectReceipt>
  getObjectBytes(scopeId: string, sha256: string): Promise<Uint8Array | undefined>
  verifyObject(scopeId: string, sha256: string, expectedBytes: number): Promise<ObjectVerifyState>
  /**
   * 仅在「主库引用数 = 0 且没有任何未过期备份 manifest 依赖该对象」时由 GC 调用。
   * activeSha256 是调用方算好的存活集合 —— 仓自己不猜哪些对象还在用。
   */
  sweepUnreferenced(scopeId: string, activeSha256: ReadonlySet<string>): Promise<{ removed: number; freedBytes: number }>
}

export type ObjectVerifyState = 'ok' | 'missing' | 'hash-mismatch' | 'size-mismatch'
