/**
 * 原生（Expo `expo-file-system`，SDK 52+ 的 File / Directory API）文件端口的真实现：
 * 归档的导入 / 导出走**分块流式拷贝**，绝不把整个 zip 读进内存。
 *
 * 为什么不能只实现 `FilePort.readBytes`：那个方法的返回值就是 `Uint8Array`，天生要求整份在内存里。
 * 归档动辄几十上百 MB（`LIMITS.importMaxBytes` 默认 200MB），用它搬 zip 只会在低端机上 OOM。
 * 所以本文件在 `FilePort` 之上补三个归档专用方法（{@link NativeArchiveFilePort}）：
 *
 *   copyStreamed(sourceUri, targetPath)   任意 uri → 沙盒逻辑路径，按 `chunkBytes` 分块
 *   importArchive(sourceUri, targetPath)  SAF / 分享进来的内容 → 沙盒（同上，语义命名）
 *   exportArchive(logicalPath, options)   沙盒 → 缓存副本 → **注入的分享端口**（不 import expo-sharing）
 *
 * 三条硬约束：
 *
 * 1. **分块读写**：`File.open()` 拿句柄，`readBytes(chunkBytes)` → `writeBytes` 循环；
 *    峰值内存 ≈ 一个块（默认 256KiB），与文件大小无关。分块次数进 `onProgress`，可被单测断言。
 * 2. **分享出口可替换**：`expo-sharing` / SAF 不在这里直接调，走注入的 {@link NativeSharePort}。
 *    没注入 → `exportArchive` 抛 `unavailable`，**不**返回一个「已导出」的假结果。
 * 3. **失败关闭**：空间不足 / 权限拒绝 / 路径不存在一律抛 `FilePortError`（kind 沿用
 *    `services/platform/filePort.ts` 的四档）；空间不足单独给 {@link FilePortNoSpaceError}
 *    （kind 仍是 `unavailable`，不新增对外 kind）。
 *
 * 逻辑路径规则、`remove` 幂等、`list` 段边界等语义**不在这里重写**：直接用
 * `services/platform/filePort.ts` 的 `normalizeLogicalPath` / `assertBytes` / `classifyFileFault`。
 *
 * 依赖注入：`expo-file-system` 的模块与分享端口都从构造参数进来，单测注入替身即可；
 * `expo-file-system` 的 import **只在本文件出现一处**。
 *
 * **R2 P0-01 补齐：原子发布五件套（`DurableFilePort`）**
 * 本端口现在自己实现 `writeAtomic / renameAtomic / copyStream / stat / availableDiskBytes`。
 * 在此之前它只有整份读写，`resolveBootDurableFiles()` 据此判 blocked ⇒ 内容寻址仓不激活、
 * 原件继续进 `file_objects.bytes`（兼容窗口内的老 BLOB 路径）。四条硬口径：
 *   · `writeAtomic`：写 `<target>.tmp-<n>` → flush → **原生 move（overwrite）** → 回读重算 sha256
 *     与长度。失败只删临时文件，**目标原文件保持原样**（发布之后若回读不符，删掉目标并抛
 *     `corrupt`：宁可「不存在」，也不留一个「存在但内容不对」的对象被主库永久引用）；
 *   · `renameAtomic`：只走原生 move。跨设备（EXDEV）一律 `unavailable`，**不静默退化成复制**
 *     （复制 + 删源不是原子动作：中途失败会留下两份或零份，而调用方已经拿到成功回执）；
 *   · `copyStream`：按 `DEFAULT_COPY_CHUNK_BYTES` 分块，边写边累计 sha256，峰值内存 = 一个块；
 *   · `stat` 缺失返回 `null`（不抛错）；`availableDiskBytes` 读不到返回 `null`（**绝不编数字**）。
 *
 * SDK 58 的两处运行期形态（照文档抄的签名曾把这两条写错，真机上直接炸，见 W11-03 回归）：
 *   · `Paths.document` / `Paths.cache` 是 **`Directory` 实例**，字符串在 `.uri` 上 → 统一走 `toUri`；
 *   · `File.bytes()` 返回 **`Promise<Uint8Array>`**（同步版是 `bytesSync()`）→ 调用处必须 `await`。
 *
 * 真机 / 模拟器验证：**NOT_RUN**（见 W11-03-REPORT.md）。
 */
import * as ExpoFileSystem from 'expo-file-system'

import {
  FilePortError,
  assertBytes,
  classifyFileFault,
  normalizeLogicalPath,
} from '@jingluo/contracts/files'
import type { DurableFilePort, DurableWriteReceipt } from '@jingluo/contracts/files'

// 摘要真源：`crypto/sha256` 的纯 TS 实现（单次 + 增量共用一份轮函数）。
// 这里**不再手写一份** SHA-256：内容寻址里的摘要就是用户数据的身份，两份实现漂开没人抓得住。
import { createSha256Stream, sha256Hex } from '../crypto/sha256.js'

/** 默认单块字节数：256KiB（峰值内存约为它的两倍：读缓冲 + 写缓冲） */
export const DEFAULT_COPY_CHUNK_BYTES = 256 * 1024

export type NativeFileHandle = {
  /** 读写偏移；写入前由调用方显式赋值（追加写不靠「当前位置」隐式推进） */
  offset: number
  /** 最多读 length 字节；到文件末尾返回空数组 */
  readBytes(length: number): Uint8Array | Promise<Uint8Array>
  /** 从当前 offset 写入 */
  writeBytes(bytes: Uint8Array): void | Promise<void>
  close(): void
}

export type NativeFileEntry = {
  readonly uri: string
  readonly name: string
  exists: boolean
  readonly size: number
  /**
   * 整份读出（大文件禁止走这条，用句柄分块）。
   *
   * **异步**：SDK 52+ 的 `File.bytes()` 返回 `Promise<Uint8Array>`（同步版另有 `bytesSync()`）。
   * 类型上两者都收，调用方必须 `await` —— 不 await 拿到的是 Promise 对象，
   * `instanceof Uint8Array` 恒为 false，每次读文件都会被误判成「文件损坏」。
   */
  bytes(): Uint8Array | Promise<Uint8Array>
  /** 整份写入（SDK 52+ 返回 `Promise<void>`，另有 `writeSync()`） */
  write(content: string | Uint8Array): void | Promise<void>
  open(): NativeFileHandle
  delete(): void
  /**
   * 原生改名 / 移动（`rename(2)` 语义）。SDK 52+ 返回 `Promise<void>`，老实现是同步。
   *
   * `options.overwrite` 默认 `false`：目标已存在时原生实现抛 `DestinationAlreadyExists` ——
   * `writeAtomic` 的「覆盖发布」必须显式传 `true`，否则第二次发布永远失败。
   * 没有这个方法 = 宿主给不了原子改名 ⇒ 端口抛 `unavailable`，绝不退化成「删目标再复制」。
   */
  move?(
    destination: NativeFileEntry,
    options?: { readonly overwrite?: boolean }
  ): void | Promise<void>
  /** 最后修改时间（毫秒）。老宿主 / 只读介质上可能是 null 或不存在 → 即「读不到」 */
  readonly modificationTime?: number | null
  /** 同 `modificationTime`（SDK 58 起的新名字）；两者取先有值的那一个 */
  readonly lastModified?: number | null
}

/**
 * 目录列表里的一项。目录与文件的区分用**鸭子类型**（目录有 `list`），
 * 不用 `instanceof` —— 注入的替身与真包不是同一个类构造器。
 */
export type NativeDirectoryChild = {
  readonly uri: string
  readonly name: string
  /** 目录才有；文件缺省 */
  list?: () => NativeDirectoryChild[]
}

export type NativeDirectoryEntry = NativeDirectoryChild & {
  exists: boolean
  create(options?: { intermediates?: boolean; idempotent?: boolean }): void
  list(): NativeDirectoryChild[]
}

/**
 * 路径取值的三种真实形态（`Paths.document` / `Paths.cache` / `baseUri` 都走它）：
 *
 *   · `string`                 —— 老版本 API 与单测替身给的就是一串 uri；
 *   · `{ uri: string }`        —— **SDK 52+ 的 `Paths.document` 是 `Directory` 实例**，
 *                                 字符串在它的 `.uri` 上（`file:///data/user/0/<pkg>/files/`）；
 *   · 其它                     —— 明确的 `unavailable`，不做「凑合当字符串用」。
 *
 * 这一条是「读不到恢复点目录」的真正原因：对 `Directory` 实例调 `.replace()` 会抛
 * `TypeError: uri.replace is not a function`，`listBackupSets` 第一步就炸。
 */
export type NativePathLike = string | { readonly uri: string }

/** 注入点：`expo-file-system` 的模块形状（只写本端口用到的成员） */
export type NativeFileSystemModule = {
  File: new (uri: string) => NativeFileEntry
  Directory: new (uri: string) => NativeDirectoryEntry
  Paths: {
    document: NativePathLike
    cache: NativePathLike
    /** 设备剩余空间（字节）；SDK 52+ 有这个只读属性，老宿主可能没有 → 缺省即「读不到」 */
    availableDiskSpace?: number
  }
}

/** 注入点：分享 / SAF 出口（`expo-sharing` 由组合根注入，端口层不认识它） */
export type NativeSharePayload = {
  uri: string
  mimeType: string
  dialogTitle?: string
}

export type NativeSharePort = {
  /** 真的交出去了返回 true；宿主拒绝 / 不可用返回 false（端口会把它转成抛错） */
  share(payload: NativeSharePayload): Promise<boolean>
}

export type NativeFilePortOptions = {
  /** 缺省用真 `expo-file-system`；`null` = 宿主没有这个能力（每次调用都抛 unavailable） */
  module?: NativeFileSystemModule | null
  /** 沙盒根；缺省取 `module.Paths.document`。字符串或 `Directory` 实例（取 `.uri`）都收 */
  baseUri?: NativePathLike
  /** Optional single safe segment under the sandbox root (never the main file namespace). */
  workspaceDirectory?: string
  /** 分享出口；不注入则 `exportArchive` 抛 unavailable */
  share?: NativeSharePort
  /** 默认分块大小，可被单次调用的 `chunkBytes` 覆盖 */
  chunkBytes?: number
}

export type CopyProgress = {
  copiedBytes: number
  totalBytes: number
  /** 已完成的块数（证明是分块搬的，不是一次性整份读） */
  chunks: number
}

export type CopyOptions = {
  chunkBytes?: number
  onProgress?: (progress: CopyProgress) => void
}

export type CopyResult = {
  copiedBytes: number
  totalBytes: number
  chunks: number
}

export type ArchiveExportOptions = CopyOptions & {
  mimeType?: string
  dialogTitle?: string
  /** 缓存副本的文件名；缺省用源文件名 */
  fileName?: string
}

export type ArchiveExportResult = CopyResult & {
  /** 交给分享端口的缓存副本 uri */
  uri: string
}

/**
 * 文件端口的原生实现：`DurableFilePort`（`FilePort` + 原子发布五件套）+ 归档流式三件套。
 *
 * `DurableFilePort` 不是外面包的一层，而是本端口自己实现的五个方法：
 *   `writeAtomic` / `renameAtomic` / `copyStream` / `stat` / `availableDiskBytes`。
 * 有了它们，`resolveBootDurableFiles()` 才敢把这个实例判成可用、内容寻址仓才会被注入。
 */
export type NativeArchiveFilePort = DurableFilePort & {
  copyStreamed(
    sourceUri: string,
    targetPath: string,
    options?: CopyOptions
  ): Promise<CopyResult>
  importArchive(
    sourceUri: string,
    targetPath: string,
    options?: CopyOptions
  ): Promise<CopyResult>
  exportArchive(path: string, options?: ArchiveExportOptions): Promise<ArchiveExportResult>
}

/**
 * 空间不足。kind 仍是 `unavailable`（沿用端口既有四档，不新增 kind）：
 * 对调用方来说「这块介质现在写不进去」，与介质不可用是同一档处置（降级 / 提示清理空间），
 * 但类型上区分开，避免上层把「磁盘满」当成「Keystore 式不可用」而永久放弃写入。
 */
export class FilePortNoSpaceError extends FilePortError {
  /** 出问题的逻辑路径 / uri（给人看的定位信息） */
  readonly target: string

  constructor(target: string, cause?: unknown) {
    super('unavailable', `no space left on device while writing ${target}`, cause)
    this.name = 'FilePortNoSpaceError'
    this.target = target
  }
}

/**
 * 跨设备改名（`rename(2)` 返回 EXDEV）：**只许报错**。
 *
 * 为什么不能用「复制 + 删源」兜底：那不是原子动作 —— 复制中途失败是两份、删源失败是零份，
 * 而调用方拿到成功回执后已经把路径写进主库。`unavailable` 把选择权交回上层，别在这里猜。
 */
const CROSS_DEVICE = /(?:EXDEV|cross[- ]device|Invalid cross-device link)/i
const NO_SPACE = /(?:ENOSPC|no space left|not enough space|insufficient (?:storage|space)|disk is full|disk full)/i
const DENIED = /(?:EACCES|EPERM|permission denied|not authorized|operation not permitted)/i
const MISSING = /(?:ENOENT|does not exist|no such file|not found)/i

/** 底层异常归类：空间 → 权限 → 不存在，其余交给端口既有的 `classifyFileFault` */
const classifyNativeFault = (error: unknown, target: string): FilePortError => {
  if (error instanceof FilePortError) {
    return error
  }
  const message =
    error instanceof Error ? `${error.name}: ${error.message}` : String(error)
  if (CROSS_DEVICE.test(message)) {
    return new FilePortError('unavailable', `cross-device rename is not supported: ${target}`, error)
  }
  if (NO_SPACE.test(message)) {
    return new FilePortNoSpaceError(target, error)
  }
  if (DENIED.test(message)) {
    return new FilePortError('denied', `file access denied: ${target}`, error)
  }
  if (MISSING.test(message)) {
    return new FilePortError('not_found', `no such file: ${target}`, error)
  }
  return classifyFileFault(error)
}

const trimTrailing = (uri: string): string => uri.replace(/\/+$/, '')

/**
 * 把 {@link NativePathLike} 归一成 uri 字符串。
 *
 * 只在**进入**本端口时做一次：里面所有字符串操作（`trimTrailing` / 拼 `/` / 判断前缀）
 * 拿到的就一定是 `string`，不会再出现「对 Directory 实例调 `.replace()`」那类运行期爆点。
 * 认不出形态时抛 `unavailable`（kind 不新增，仍是既有四档），而不是悄悄把对象当路径用。
 */
const toUri = (value: NativePathLike | null | undefined, label: string): string => {
  const raw =
    typeof value === 'string' ? value : value !== null && typeof value === 'object' ? value.uri : undefined
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new FilePortError('unavailable', `${label} is not a usable uri: ${typeof value}`)
  }
  return raw
}

const assertChunkBytes = (value: unknown, label: string): number => {
  if (!Number.isInteger(value) || (value as number) < 1) {
    throw new TypeError(`${label} must be a positive integer, got ${String(value)}`)
  }
  return value as number
}

const defaultModule = ExpoFileSystem as unknown as NativeFileSystemModule

/**
 * 尽力而为地读**设备剩余空间**（字节）。
 *
 * 为什么探测放在本文件、而不是放在屏幕里：`expo-file-system` 全仓只在本文件 import 一处
 * （见文件头「模块纪律」）。屏幕要真实数字，就从这里拿；单测注入替身也只需要替
 * `Paths.availableDiskSpace`。
 *
 * 读不到（宿主没有这个字段、原生取值抛错、返回 NaN / 负数）一律返回 `null` ——
 * 上层据此落到「系统没有返回剩余空间」的诚实文案，**绝不编一个数字**替它。
 */
export const readAvailableDiskSpaceBytes = (
  module: NativeFileSystemModule | null = defaultModule
): number | null => {
  try {
    if (module === null) {
      return null
    }
    const value = module.Paths.availableDiskSpace
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
  } catch {
    // 原生属性取值失败（老宿主 / 权限 / Web 壳）不是错误状态，只是「不知道」
    return null
  }
}

export const createNativeFilePort = (
  options: NativeFilePortOptions = {}
): NativeArchiveFilePort => {
  const native = options.module === undefined ? defaultModule : options.module
  const defaultChunkBytes = assertChunkBytes(
    options.chunkBytes ?? DEFAULT_COPY_CHUNK_BYTES,
    'chunkBytes'
  )
  const share = options.share

  const requireModule = (): NativeFileSystemModule => {
    if (native === null) {
      throw new FilePortError('unavailable', 'expo-file-system module is not installed')
    }
    return native
  }

  // 沙盒根：`baseUri` 与 `Paths.document` 都可能是 Directory 实例，统一走 toUri 取字符串
  const workspaceDirectory = options.workspaceDirectory
  if (workspaceDirectory !== undefined && !/^[a-z][a-z0-9-]{0,63}$/u.test(workspaceDirectory)) {
    throw new TypeError('Invalid file workspace directory')
  }
  const base = (): string => {
    const root = trimTrailing(
      options.baseUri === undefined
        ? toUri(requireModule().Paths.document, 'Paths.document')
        : toUri(options.baseUri, 'baseUri')
    )
    return workspaceDirectory === undefined ? root : `${root}/${workspaceDirectory}`
  }
  const uriOf = (logical: string): string => `${base()}/${logical}`
  const logicalOf = (uri: string): string => {
    const root = `${base()}/`
    return uri.startsWith(root) ? uri.slice(root.length) : uri
  }

  const fileAt = (logical: string): NativeFileEntry => {
    const mod = requireModule()
    return new mod.File(uriOf(logical))
  }

  const dirAt = (relative: string): NativeDirectoryEntry => {
    const mod = requireModule()
    return new mod.Directory(relative === '' ? base() : `${base()}/${relative}`)
  }

  /** 目标父目录不存在就建（`intermediates`：一次建多层） */
  const ensureParentUri = (mod: NativeFileSystemModule, targetUri: string): void => {
    const slash = targetUri.lastIndexOf('/')
    if (slash <= 0) {
      return
    }
    const dir = new mod.Directory(targetUri.slice(0, slash))
    if (!dir.exists) {
      dir.create({ intermediates: true, idempotent: true })
    }
  }

  const closeQuietly = (handle: NativeFileHandle): void => {
    try {
      handle.close()
    } catch (error) {
      // 关闭失败不该掩盖拷贝结论（真正的失败在读写那一步已经抛过了）
      void error
    }
  }

  const run = async <T>(target: string, task: () => Promise<T> | T): Promise<T> => {
    try {
      return await task()
    } catch (error) {
      throw classifyNativeFault(error, target)
    }
  }

  /** 临时文件序号：进程内单调递增；再拼上时间戳，避免上次崩溃留下的同名残骸被复用 */
  let tempSeq = 0
  const tempUriOf = (targetUri: string): string => {
    tempSeq += 1
    return `${targetUri}.tmp-${Date.now().toString(36)}-${tempSeq}`
  }

  /** 尽力删掉一个文件（清理路径专用：清理失败不能掩盖真正的失败原因） */
  const deleteQuietly = (file: NativeFileEntry): void => {
    try {
      if (file.exists) {
        file.delete()
      }
    } catch (error) {
      void error
    }
  }

  /**
   * 一次原生 move（覆盖式）。这是 `writeAtomic` / `renameAtomic` 唯一的发布动作。
   *
   * 宿主没有 `move()` 时抛 `unavailable`：**不提供**「删除目标 + 整份复制」的替代路径 ——
   * 那正好是原子性被破坏的形态（发布中途断电会留下半个目标文件，而调用方以为已 durable）。
   * 跨设备的 EXDEV 由 {@link classifyNativeFault} 归到 `unavailable`，同样不降级。
   *
   * **这条路径的强度上限（S05 要求 4，必须如实标注，不许含糊）**：
   * `expo-file-system` 的 `File.move()` 没有暴露 `fsync(fd)` / `fsync(dirfd)`，所以这一次
   * rename 只能保证两件事 ——
   *   ① 「目录项替换是原子的」：目标路径不会被观察到「半个文件」；
   *   ② 「当前能回读」：`writeAtomic` 之后的分块回读（`digestOfUri`）能读到这份字节。
   * 它**不能**保证「掉电/内核崩溃之后这份字节还在」（文件数据与目录项可能仍在页缓存里）。
   * 因此本端口与上层的措辞一律是「已发布 + 已回读校验」，**不声称已持久化（durable）**；
   * 真正的 durable 需要有 fsync 能力的宿主端口 —— 那是宿主能力补齐，不是本文件能补的。
   */
  const moveFile = async (
    mod: NativeFileSystemModule,
    from: NativeFileEntry,
    toUri: string
  ): Promise<void> => {
    const move = from.move
    if (typeof move !== 'function') {
      throw new FilePortError(
        'unavailable',
        'host File has no move(): atomic rename is not available on this host'
      )
    }
    await move.call(from, new mod.File(toUri), { overwrite: true })
  }

  /**
   * 分块读一个 uri 边累计 sha256 —— 回读校验用。
   *
   * 为什么不用 `readBytes`：那会把整个对象再搬进内存一次（200MB 上限下等于峰值翻倍）。
   * 这里峰值仍是一个块，得到的仍是「磁盘上那份字节的真实摘要」。
   */
  const digestOfUri = async (
    mod: NativeFileSystemModule,
    uri: string,
    chunkBytes: number
  ): Promise<{ byteLength: number; sha256: string }> => {
    const file = new mod.File(uri)
    if (!file.exists) {
      throw new FilePortError('not_found', `no such file: ${uri}`)
    }
    const handle = file.open()
    const hasher = createSha256Stream()
    let byteLength = 0
    let lastYieldAt = Date.now()
    try {
      for (;;) {
        const piece = await handle.readBytes(chunkBytes)
        const bytes = piece instanceof Uint8Array ? piece : new Uint8Array(0)
        if (bytes.length === 0) {
          break
        }
        hasher.update(bytes)
        byteLength += bytes.length
        if (Date.now() - lastYieldAt >= 12) {
          await new Promise<void>((resolve) => setTimeout(resolve, 4))
          lastYieldAt = Date.now()
        }
      }
    } finally {
      closeQuietly(handle)
    }
    return { byteLength, sha256: hasher.digest() }
  }

  /** 分块拷贝的核心：只在这一处碰句柄，峰值内存 = 一个块 */
  const copyToUri = async (
    sourceUri: string,
    targetUri: string,
    copyOptions: CopyOptions
  ): Promise<CopyResult> =>
    run(targetUri, async () => {
      const mod = requireModule()
      const chunkBytes = assertChunkBytes(copyOptions.chunkBytes ?? defaultChunkBytes, 'chunkBytes')
      const onProgress = copyOptions.onProgress
      const source = new mod.File(sourceUri)
      if (!source.exists) {
        throw new FilePortError('not_found', `no such file: ${sourceUri}`)
      }
      const totalBytes = source.size
      ensureParentUri(mod, targetUri)
      const target = new mod.File(targetUri)
      if (target.exists) {
        // 覆盖写：先删掉旧文件，否则旧内容的尾巴会留在新文件后面
        target.delete()
      }
      const input = source.open()
      const output = target.open()
      let copiedBytes = 0
      let chunks = 0
      try {
        for (;;) {
          const piece = await input.readBytes(chunkBytes)
          const bytes = piece instanceof Uint8Array ? piece : new Uint8Array(0)
          if (bytes.length === 0) {
            break
          }
          output.offset = copiedBytes
          await output.writeBytes(bytes)
          copiedBytes += bytes.length
          chunks += 1
          if (onProgress !== undefined) {
            onProgress({ copiedBytes, totalBytes, chunks })
          }
          if (totalBytes > 0 && copiedBytes >= totalBytes) {
            // 源大小是已知的：到量就停，避免宿主 readBytes 不返回空导致死循环
            break
          }
        }
      } finally {
        closeQuietly(input)
        closeQuietly(output)
      }
      return { copiedBytes, totalBytes, chunks }
    })

  const collectFrom = (dir: NativeDirectoryChild, out: string[]): void => {
    // 必须按方法调用（`dir.list()`）：注入的目录对象可能是类实例，解构出来的函数拿不到 this
    if (typeof dir.list !== 'function') {
      out.push(logicalOf(dir.uri))
      return
    }
    for (const child of dir.list()) {
      collectFrom(child, out)
    }
  }

  return {
    async openNewWriter(path) {
      const logical = normalizeLogicalPath(path)
      return run(logical, async () => {
        const mod = requireModule()
        const uri = uriOf(logical)
        ensureParentUri(mod, uri)
        const file = new mod.File(uri)
        if (file.exists) throw new FilePortError('invalid_path', 'staging file already exists')
        await file.write(new Uint8Array(0))
        let handle: NativeFileHandle | undefined
        try { handle = file.open() } catch (error) { deleteQuietly(file); throw error }
        let offset = 0
        const close = () => {
          if (handle === undefined) return
          const current = handle
          handle = undefined
          current.close()
        }
        return {
          write: (bytes) => run(logical, async () => {
            if (handle === undefined) throw new FilePortError('unavailable', 'staging writer is closed')
            handle.offset = offset
            await handle.writeBytes(assertBytes(bytes))
            offset += bytes.byteLength
          }),
          close: () => run(logical, close),
          discard: () => run(logical, () => { try { close() } finally { if (file.exists) file.delete() } }),
        }
      })
    },

    async openReader(path) {
      const logical = normalizeLogicalPath(path)
      return run(logical, () => {
        const file = fileAt(logical)
        if (!file.exists) {
          throw new FilePortError('not_found', `no such file: ${logical}`)
        }
        const rawSize = file.size
        const totalBytes = typeof rawSize === 'number' && Number.isFinite(rawSize) && rawSize >= 0 ? rawSize : undefined
        let handle: NativeFileHandle | undefined = file.open()
        let offset = 0
        const close = () => {
          if (handle === undefined) return
          const current = handle
          handle = undefined
          closeQuietly(current)
        }
        return {
          ...(totalBytes === undefined ? {} : { size: totalBytes }),
          read: (maxBytes) =>
            run(logical, async () => {
              const requested = assertChunkBytes(maxBytes, 'maxBytes')
              if (handle === undefined) {
                throw new FilePortError('unavailable', 'file reader is closed')
              }
              if (totalBytes !== undefined && offset >= totalBytes) {
                return new Uint8Array(0)
              }
              const toRead = totalBytes !== undefined ? Math.min(requested, totalBytes - offset) : requested
              if (toRead <= 0) {
                return new Uint8Array(0)
              }
              handle.offset = offset
              const piece = await handle.readBytes(toRead)
              const bytes = piece instanceof Uint8Array ? piece : new Uint8Array(0)
              offset += bytes.byteLength
              return bytes
            }),
          close: () => run(logical, close),
        }
      })
    },

    async hashFile(path) {
      const logical = normalizeLogicalPath(path)
      return run(logical, () => digestOfUri(requireModule(), uriOf(logical), defaultChunkBytes))
    },

    async readBytes(path) {
      const logical = normalizeLogicalPath(path)
      return run(logical, async () => {
        const file = fileAt(logical)
        if (!file.exists) {
          throw new FilePortError('not_found', `no such file: ${logical}`)
        }
        // 必须 await：SDK 52+ 的 `File.bytes()` 返回 Promise，不 await 拿到的是 Promise 对象，
        // 下面的 instanceof 恒为 false → 每次读文件都被误判成 corrupt
        const bytes = await file.bytes()
        if (!(bytes instanceof Uint8Array)) {
          throw new FilePortError('corrupt', `file is corrupt: ${logical}`)
        }
        return bytes.slice()
      })
    },

    async writeBytes(path, bytes) {
      const logical = normalizeLogicalPath(path)
      const copy = assertBytes(bytes).slice()
      return run(logical, async () => {
        const mod = requireModule()
        ensureParentUri(mod, uriOf(logical))
        const file = new mod.File(uriOf(logical))
        // 同理 await：`write()` 在新 API 里是异步的，不等它落地就 reload 会读到「还没写完」
        await file.write(copy)
      })
    },

    async exists(path) {
      const logical = normalizeLogicalPath(path)
      return run(logical, () => fileAt(logical).exists)
    },

    async remove(path) {
      const logical = normalizeLogicalPath(path)
      return run(logical, () => {
        const file = fileAt(logical)
        // 删不存在的文件视为成功（端口约定）
        if (file.exists) {
          file.delete()
        }
      })
    },

    async list(prefix) {
      const dir = prefix === undefined || prefix === '' ? '' : normalizeLogicalPath(prefix)
      return run(dir === '' ? 'list' : dir, () => {
        const root = dirAt(dir)
        if (!root.exists) {
          return []
        }
        const out: string[] = []
        collectFrom(root, out)
        return out.sort()
      })
    },

    /* ── 原子发布五件套（`DurableFilePort`）：内容寻址仓的唯一写入口 ──────────────
     *
     * 路径口径与其余 `FilePort` 方法一致：收**逻辑路径**，进端口先 `normalizeLogicalPath`
     * （穿越 / 绝对路径 → `invalid_path`）。异常一律经 `run()` 归到端口四档 kind。
     */

    async writeAtomic(targetPath, bytes) {
      const logical = normalizeLogicalPath(targetPath)
      // 先拷一份再动：调用方后续就地改写自己的缓冲，不该影响这次发布的字节与摘要
      const payload = assertBytes(bytes).slice()
      const expectedSha256 = sha256Hex(payload)
      return run(logical, async (): Promise<DurableWriteReceipt> => {
        const mod = requireModule()
        const targetUri = uriOf(logical)
        ensureParentUri(mod, targetUri)
        const temp = new mod.File(tempUriOf(targetUri))
        try {
          // ① 临时文件：内容只写到这里。目标路径上此前的文件一个字节都没被碰过。
          //    `write()` 的 Promise 完成 = 原生侧已把这块字节交出去（宿主不暴露 fsync）。
          await temp.write(payload)
          // ② 原子发布：一次原生 move（rename 语义 + overwrite）。
          //    目标已存在 → 被整体替换，不存在中间态。
          await moveFile(mod, temp, targetUri)
        } catch (error) {
          // 失败保护：只拆临时文件。目标路径要么是原来那份、要么不存在 —— 绝不半写。
          deleteQuietly(temp)
          throw error
        }
        // ③ 回读校验：磁盘上那份字节真的是刚写的这份吗（长度 + sha256，分块算，不再翻一份内存）。
        const published = await digestOfUri(mod, targetUri, defaultChunkBytes)
        if (published.byteLength !== payload.byteLength || published.sha256 !== expectedSha256) {
          // 目标路径上出现了「长度或内容与写入不符」的文件。宁可让它不存在，也不让上层把它
          // 当成 durable 原件（仓的发布校验也会先删再抛，这里先删掉是同一个口径）。
          deleteQuietly(new mod.File(targetUri))
          throw new FilePortError(
            'corrupt',
            `readback verification failed for ${logical}: wrote ${payload.byteLength}B/${expectedSha256}, ` +
              `disk has ${published.byteLength}B/${published.sha256}`
          )
        }
        return { path: logical, byteLength: published.byteLength, sha256: published.sha256 }
      })
    },

    async renameAtomic(fromPath, toPath) {
      const from = normalizeLogicalPath(fromPath)
      const to = normalizeLogicalPath(toPath)
      if (from === to) {
        return
      }
      return run(to, async () => {
        const mod = requireModule()
        const source = new mod.File(uriOf(from))
        if (!source.exists) {
          throw new FilePortError('not_found', `no such file: ${from}`)
        }
        const targetUri = uriOf(to)
        ensureParentUri(mod, targetUri)
        // 只有原生 move 这一条路。跨设备（EXDEV）→ `unavailable`，**不**静默退化成复制。
        await moveFile(mod, source, targetUri)
      })
    },

    async copyStream(fromPath, toPath, onProgress) {
      const from = normalizeLogicalPath(fromPath)
      const to = normalizeLogicalPath(toPath)
      return run(from, async (): Promise<{ byteLength: number; sha256: string }> => {
        const mod = requireModule()
        const source = new mod.File(uriOf(from))
        if (!source.exists) {
          throw new FilePortError('not_found', `no such file: ${from}`)
        }
        const totalBytes = source.size
        const targetUri = uriOf(to)
        ensureParentUri(mod, targetUri)
        const target = new mod.File(targetUri)
        if (target.exists) {
          // 覆盖写：先删旧文件，否则旧内容的尾巴会留在新文件后面
          target.delete()
        }
        const hasher = createSha256Stream()
        const input = source.open()
        const output = target.open()
        let written = 0
        try {
          for (;;) {
            const piece = await input.readBytes(defaultChunkBytes)
            const bytes = piece instanceof Uint8Array ? piece : new Uint8Array(0)
            if (bytes.length === 0) {
              break
            }
            output.offset = written
            await output.writeBytes(bytes)
            // 边写边累计：整份原件不进 JS 堆，摘要也不靠事后再读一遍
            hasher.update(bytes)
            written += bytes.length
            if (onProgress !== undefined) {
              // 单调递增：调用方据此画进度，永远不会看到回退
              onProgress(written)
            }
            if (totalBytes > 0 && written >= totalBytes) {
              // 源大小已知：到量就停，避免宿主 readBytes 不返回空导致死循环
              break
            }
          }
        } catch (error) {
          // 半份副本不许留在目标路径上冒充完整文件
          deleteQuietly(target)
          throw error
        } finally {
          closeQuietly(input)
          closeQuietly(output)
        }
        return { byteLength: written, sha256: hasher.digest() }
      })
    },

    async stat(path) {
      const logical = normalizeLogicalPath(path)
      return run(logical, (): { byteLength: number; mtimeMs: number } | null => {
        const file = fileAt(logical)
        if (!file.exists) {
          // 不存在不是错误，是「这里没有东西」：内容寻址仓据此判去重、GC 据此跳过
          return null
        }
        const size = file.size
        const mtime = file.modificationTime ?? file.lastModified ?? null
        return {
          byteLength: typeof size === 'number' && Number.isFinite(size) ? size : 0,
          // 宿主不提供时间戳时给 0（「不知道」），不编一个看似合理的时间
          mtimeMs: typeof mtime === 'number' && Number.isFinite(mtime) ? mtime : 0,
        }
      })
    },

    async availableDiskBytes() {
      // 读不到就是 null：DataProtection 屏据此显示「未知」，绝不编一个数字让用户照着去清空间
      return readAvailableDiskSpaceBytes(native)
    },

    async copyStreamed(sourceUri, targetPath, copyOptions = {}) {
      const logical = normalizeLogicalPath(targetPath)
      return copyToUri(sourceUri, uriOf(logical), copyOptions)
    },

    async importArchive(sourceUri, targetPath, copyOptions = {}) {
      // 导入与 copyStreamed 是同一条流式路径；留一个归档语义的名字给接线层，读代码时不用猜方向
      const logical = normalizeLogicalPath(targetPath)
      return copyToUri(sourceUri, uriOf(logical), copyOptions)
    },

    async exportArchive(path, exportOptions = {}) {
      const logical = normalizeLogicalPath(path)
      return run(logical, async () => {
        const mod = requireModule()
        const file = new mod.File(uriOf(logical))
        if (!file.exists) {
          throw new FilePortError('not_found', `no such file: ${logical}`)
        }
        if (share === undefined) {
          throw new FilePortError(
            'unavailable',
            'no share port injected (cannot hand the archive to SAF/sharing)'
          )
        }
        // 导出的是缓存副本：沙盒原件保持不动，分享端拿到的是这份临时文件
        const targetUri = `${trimTrailing(toUri(mod.Paths.cache, 'Paths.cache'))}/${
          exportOptions.fileName ?? file.name
        }`
        const copied = await copyToUri(file.uri, targetUri, {
          ...(exportOptions.chunkBytes === undefined ? {} : { chunkBytes: exportOptions.chunkBytes }),
          ...(exportOptions.onProgress === undefined ? {} : { onProgress: exportOptions.onProgress }),
        })
        const delivered = await share.share({
          uri: targetUri,
          mimeType: exportOptions.mimeType ?? 'application/zip',
          ...(exportOptions.dialogTitle === undefined
            ? {}
            : { dialogTitle: exportOptions.dialogTitle }),
        })
        if (!delivered) {
          // 分享端口说没交出去：不能当成「已导出」
          throw new FilePortError(
            'unavailable',
            'share port refused to deliver the archive (not treated as exported)'
          )
        }
        return { uri: targetUri, ...copied }
      })
    },
  }
}

/* ── 整份字节 ⇄ uri：归档导入 / 导出用的两个动作 ────────────────────────────────
 *
 * 为什么需要它们：屏幕（`useDataManagement.ts`）只要两件事 —— 「把用户选中的 ZIP 变成字节」和
 * 「把打包好的字节写成缓存里的一个文件，再交给分享面板」。它不需要整个 `FilePort`（那套是**逻辑
 * 路径 + 分块流**，给备份 / 恢复搬几十上百 MB 的归档用）。收口前屏幕直接
 * `import * as FileSystem from 'expo-file-system/legacy'`，于是平台库在 `apps/mobile` 里出现了
 * 第二处直连（门禁只允许 `expo-file-system` 出现在本文件）。
 *
 * 用本文件已在用的 SDK 52+ File API 实现，不额外 import `expo-file-system/legacy` —— 理由不只是
 * 「少一个 platform 依赖点」，还有体积与峰值内存：legacy 的
 * `readAsStringAsync(..., { encoding: 'Base64' })` 要先把字节编成一整条 base64 字符串，调用方再
 * 解回字节；`File.bytes()` / `File.write(Uint8Array)` 直接搬字节，省掉一次编解码和一份常驻大字符串。
 *
 * 与 `FilePort` 的分工：这两个函数吃 / 吐**任意 uri**（DocumentPicker 的缓存副本、缓存目录），
 * 不做逻辑路径归一（`normalizeLogicalPath` 会把 `file:///…` 判成非法）。归档导入之后的落盘仍然
 * 走 `FilePort`，边界清晰。
 */

/** 这两个动作的注入点：与 {@link NativeFilePortOptions.module} 同一口径 */
export type NativeUriIoOptions = {
  /** 缺省用真 `expo-file-system`；`null` = 宿主没有这个能力（调用即抛 unavailable） */
  module?: NativeFileSystemModule | null
  /** Read at most this many bytes; reject oversized input before whole-file allocation. */
  maxBytes?: number
}

/**
 * 有界读的选项。`chunkBytes` 只影响「一次从原生搬多少」，不改变返回的字节，
 * 也不改变 `maxBytes` 的含义：它仍然是**整份**的上限，不是单块上限。
 */
export type NativeUriReadOptions = NativeUriIoOptions & {
  /** 分块字节数；缺省 {@link DEFAULT_BOUNDED_READ_CHUNK_BYTES}（4MiB） */
  chunkBytes?: number
}

/** 关句柄：读已经失败时，关失败不许掩盖真正的失败（与端口里的 `closeQuietly` 同一口径） */
const closeHandleQuietly = (handle: NativeFileHandle): void => {
  try {
    const closing = handle.close() as unknown
    if (closing !== null && typeof closing === 'object' && 'then' in (closing as object)) {
      // 宿主给了 Promise 形态的 close：吞掉它的拒绝（真正的失败在读写那一步已经抛过了）
      void (closing as Promise<void>).catch(() => undefined)
    }
  } catch (error) {
    void error
  }
}

/** 缓存文件名只允许安全字符：拼 uri 时不接受分隔符进来（`../` 之类直接 TypeError，不是转义） */
const CACHE_FILE_NAME = /^[A-Za-z0-9._-]+$/

const resolveModule = (options: NativeUriIoOptions): NativeFileSystemModule => {
  const native = options.module === undefined ? defaultModule : options.module
  if (native === null) {
    throw new FilePortError('unavailable', 'expo-file-system module is not installed')
  }
  return native
}

/** 与 `createNativeFilePort` 里的 `run` 同一口径：底层异常一律归到端口的四档 kind 上 */
const runUri = async <T>(target: string, task: () => Promise<T> | T): Promise<T> => {
  try {
    return await task()
  } catch (error) {
    throw classifyNativeFault(error, target)
  }
}

/**
 * 读任意 `file://` uri 的**整份**字节（DocumentPicker 的缓存副本、分享进来的临时文件）。
 *
 * 给 `maxBytes` 时走**有界分块读**（见 {@link readUriBytesChunked}）：峰值 = 目标缓冲 + 一个块，
 * 而不是「整份读一份 + 再切片复制一份」。不给 `maxBytes` 时仍然是宿主 `bytes()` 整份读 ——
 * 那条路没有任何上限，只能整份进内存，大文件必须用有界那条。
 *
 * 文件不存在抛 `not_found`、读回来不是字节抛 `corrupt`、超限抛 `RangeError('picked-file-too-large')`
 * （presentation 层按这条 message 判「文件过大」）、读到一半长度变了抛
 * `RangeError('picked-file-size-changed')`、空间/权限按 `classifyNativeFault` 分类 ——
 * 一律抛，不返回空数组假装「文件是空的」。
 */
export const readUriBytes = (uri: string, options: NativeUriReadOptions = {}): Promise<Uint8Array> => {
  const mod = resolveModule(options)
  if (options.maxBytes !== undefined) {
    return readUriBytesChunked(uri, { ...options, maxBytes: options.maxBytes })
  }
  return runUri(uri, async () => {
    const file = new mod.File(uri)
    if (!file.exists) {
      throw new FilePortError('not_found', `no such file: ${uri}`)
    }
    // 必须 await：SDK 52+ 的 `File.bytes()` 返回 Promise，不 await 拿到的是 Promise 对象，
    // 下面的 instanceof 恒为 false → 每次读都被误判成 corrupt
    const bytes = await file.bytes()
    if (!(bytes instanceof Uint8Array)) {
      throw new FilePortError('corrupt', `file is corrupt: ${uri}`)
    }
    return bytes.slice()
  })
}

/** 缺省分块：4MiB —— 大文件读的峰值因此是「目标缓冲 + 4MiB」，与文件多大无关。 */
export const DEFAULT_BOUNDED_READ_CHUNK_BYTES = 4 * 1024 * 1024

/**
 * **有界**读整份字节：一次精确分配 + 分块灌入，峰值 = `size` + 一个块。
 *
 * 与 `readUriBytes` 的旧实现（`readBytes(size + 1)` 之后再 `.slice()`）差在哪：
 *   · 旧：原生侧整份 200MB 缓冲 + 桥上一次 200MB 拷贝 + JS 上一次 200MB 切片 ⇒ 峰值约 2×size；
 *   · 新：JS 侧只分配一次 `size`，每块 4MiB 从原生搬过来直接写进目标 ⇒ 峰值约 size + 4MiB。
 * 两者返回的字节**逐字节相同**（都是 `[0, size)` 那一段），判据也相同：
 *   · 声明长度不是安全整数 / 超过 `maxBytes` ⇒ `RangeError('picked-file-too-large')`（分配前拒）；
 *   · 读到 EOF 之前就没有字节了 / 读到 size 之后还有字节 ⇒ `RangeError('picked-file-size-changed')`；
 *   · 拿回来的不是 `Uint8Array` 或比请求的长 ⇒ `corrupt`。
 * 失败时**不留半成品**：目标缓冲是本地变量，异常路径上直接丢弃（没有任何磁盘落点）；
 * 句柄在 `finally` 里关，不依赖调用方。
 */
export const readUriBytesChunked = (uri: string, options: NativeUriReadOptions): Promise<Uint8Array> => {
  const mod = resolveModule(options)
  const declared = options.maxBytes
  if (declared === undefined) {
    throw new TypeError('readUriBytesChunked requires a maxBytes bound')
  }
  const chunkBytes = assertChunkBytes(options.chunkBytes ?? DEFAULT_BOUNDED_READ_CHUNK_BYTES, 'chunkBytes')
  return runUri(uri, async () => {
    const file = new mod.File(uri)
    if (!file.exists) {
      throw new FilePortError('not_found', `no such file: ${uri}`)
    }
    const size = file.size
    if (!Number.isSafeInteger(size) || size < 0 || size > declared) {
      throw new RangeError('picked-file-too-large')
    }
    const target = new Uint8Array(size)
    if (size === 0) {
      return target
    }
    const handle = file.open()
    try {
      let at = 0
      while (at < size) {
        const want = Math.min(chunkBytes, size - at)
        const piece = await handle.readBytes(want)
        if (!(piece instanceof Uint8Array)) {
          throw new FilePortError('corrupt', `file is corrupt: ${uri}`)
        }
        if (piece.byteLength === 0) {
          // 声明 size 但先到 EOF：文件在读的过程中被截断
          throw new RangeError('picked-file-size-changed')
        }
        if (piece.byteLength > want) {
          throw new FilePortError('corrupt', `file is corrupt: ${uri}`)
        }
        target.set(piece, at)
        at += piece.byteLength
      }
      // 到量之后再探一个字节：读到内容 ⇒ 文件比声明的大（旧实现读 size+1 的同一判据）
      const probe = await handle.readBytes(1)
      if (probe instanceof Uint8Array && probe.byteLength > 0) {
        throw new RangeError('picked-file-size-changed')
      }
    } finally {
      closeHandleQuietly(handle)
    }
    return target
  })
}

/** Read the picker cache through the native handle, never through a whole-file API. */
export const openNativePickedByteReader = (uri: string, options: NativeUriIoOptions = {}) => {
  const mod = resolveModule(options)
  if (!uri.startsWith('file://')) throw new FilePortError('invalid_path', 'expected a local picker cache URI')
  const file = new mod.File(uri)
  if (!file.exists) throw new FilePortError('not_found', 'picker cache file not found')
  const handle = file.open()
  return {
    async readInto(target: Uint8Array): Promise<number> {
      const bytes = await handle.readBytes(target.byteLength)
      if (!(bytes instanceof Uint8Array) || bytes.byteLength > target.byteLength) {
        throw new FilePortError('corrupt', 'native picker byte reader returned invalid bytes')
      }
      target.set(bytes)
      return bytes.byteLength
    },
    async close(): Promise<void> { await handle.close() },
  }
}

/**
 * 把字节写成**缓存目录**下的一个文件，返回它的 uri（交给 `expo-sharing` 的就是这一份副本）。
 *
 * 写出的是副本，不是原件：调用方拿到的 uri 只用于「交出去」，缓存由系统回收，不需要也不该由这里
 * 清理。覆盖同名旧文件（先删再写）—— 否则上一次导出的尾巴会留在新文件后面。
 */
export const writeCacheBytes = (
  fileName: string,
  bytes: Uint8Array,
  options: NativeUriIoOptions = {}
): Promise<string> => {
  const mod = resolveModule(options)
  if (!CACHE_FILE_NAME.test(fileName)) {
    throw new TypeError(`cache file name must match ${String(CACHE_FILE_NAME)}, got ${fileName}`)
  }
  const copy = assertBytes(bytes).slice()
  const cacheUri = trimTrailing(toUri(mod.Paths.cache, 'Paths.cache'))
  const targetUri = `${cacheUri}/${fileName}`
  return runUri(targetUri, async () => {
    // 缓存目录按约定已存在，但宿主清过缓存 / 首启时可能不在：建一次是幂等动作
    const dir = new mod.Directory(cacheUri)
    if (!dir.exists) {
      dir.create({ intermediates: true, idempotent: true })
    }
    const target = new mod.File(targetUri)
    if (target.exists) {
      target.delete()
    }
    await target.write(copy)
    return targetUri
  })
}

/* ── 缓存目录的列举 / 回收（导出残留与导入副本的清扫口）────────────────────────────
 *
 * 为什么放在端口层：`Sharing.shareAsync` 在 Android 上拉起面板就 resolve，导出的 `.jlpk` 缓存副本
 * 没有「用完」的确定时刻，只能事后宽限期清扫；清扫要列目录、读 mtime、删文件 ——
 * 这些都是文件 IO，表现层不得直接碰（AGENTS.md 红线 1），所以补在这里，上层只拿到「名字 + 字节 + mtime」。
 *
 * 口径：
 *   · 只看缓存目录的**直接子文件**（不递归、不碰子目录）；
 *   · `mtimeMs` 宿主给不出就是 `null`（不是 0、不是「现在」）—— 调用方据此「不删」；
 *   · 删除只收两种入参：缓存里的**纯文件名**（过 `CACHE_FILE_NAME`），或**落在缓存目录之下**的 uri。
 */

/** 缓存目录里的一个文件 */
export type CacheFileInfo = {
  readonly name: string
  readonly uri: string
  readonly byteLength: number
  /** 最后修改时间（毫秒）；宿主给不出 = `null`（绝不编一个） */
  readonly mtimeMs: number | null
}

export type ListCacheFilesOptions = NativeUriIoOptions & {
  /** 只返回文件名匹配的项（不匹配的连 `stat` 都不碰）。请传不带 g / y 标志的正则 */
  readonly nameFilter?: RegExp
}

/** 列缓存目录的直接子文件。目录不存在 = 空数组。 */
export const listCacheFiles = async (options: ListCacheFilesOptions = {}): Promise<readonly CacheFileInfo[]> => {
  const mod = resolveModule(options)
  const cacheUri = trimTrailing(toUri(mod.Paths.cache, 'Paths.cache'))
  return runUri(cacheUri, async () => {
    const dir = new mod.Directory(cacheUri)
    if (!dir.exists) {
      return []
    }
    const out: CacheFileInfo[] = []
    for (const child of dir.list()) {
      // 目录有 `list`（鸭子类型，与 `collectFrom` 同一口径）：子目录整个跳过，不递归
      if (typeof child.list === 'function') {
        continue
      }
      if (options.nameFilter !== undefined && !options.nameFilter.test(child.name)) {
        continue
      }
      const file = new mod.File(child.uri)
      if (!file.exists) {
        continue
      }
      const size = file.size
      const mtime = file.modificationTime ?? file.lastModified ?? null
      out.push({
        name: child.name,
        uri: child.uri,
        byteLength: typeof size === 'number' && Number.isFinite(size) && size >= 0 ? size : 0,
        mtimeMs: typeof mtime === 'number' && Number.isFinite(mtime) && mtime > 0 ? mtime : null,
      })
    }
    return out
  })
}

/** 删缓存目录里的一个文件（只收纯文件名；不存在视为成功，与 `FilePort.remove` 同约定）。 */
export const removeCacheFile = async (fileName: string, options: NativeUriIoOptions = {}): Promise<void> => {
  const mod = resolveModule(options)
  if (!CACHE_FILE_NAME.test(fileName)) {
    throw new TypeError(`cache file name must match ${String(CACHE_FILE_NAME)}, got ${fileName}`)
  }
  const targetUri = `${trimTrailing(toUri(mod.Paths.cache, 'Paths.cache'))}/${fileName}`
  return runUri(targetUri, () => {
    const file = new mod.File(targetUri)
    if (file.exists) {
      file.delete()
    }
  })
}

/**
 * 删**缓存目录之下**的一个 uri（DocumentPicker `copyToCacheDirectory` 产生的导入副本）。
 * 不在缓存目录下、或带 `..` 段 ⇒ 抛 `denied`，绝不替调用方删缓存之外的东西。不存在视为成功。
 */
export const removeCacheUri = async (uri: string, options: NativeUriIoOptions = {}): Promise<void> => {
  const mod = resolveModule(options)
  const cacheUri = trimTrailing(toUri(mod.Paths.cache, 'Paths.cache'))
  if (!uri.startsWith(`${cacheUri}/`) || uri.split('/').includes('..')) {
    throw new FilePortError('denied', `refuse to delete outside the cache directory: ${uri}`)
  }
  return runUri(uri, () => {
    const file = new mod.File(uri)
    if (file.exists) {
      file.delete()
    }
  })
}

/* ── 大包导入的**私有**暂存区（名字一律带 `legacy-import` 前缀）───────────────────────
 *
 * 放在缓存目录下的一个子目录里（`<cache>/legacy-import/`），而不是公共目录：
 *   · 缓存目录与 files 目录都是**应用私有**的，文件管理器 / SAF 选择器看不到、
 *     用户选不中（这正是任务要求的那条：临时文件不许落在能被用户选中的公共目录）；
 *   · 它在 `removeCacheUri` 的管辖范围内 —— 清理口只有一个，不存在「另一个删除 API」；
 *   · 系统清缓存会连带回收，最坏情况也不会永久占着用户的空间。
 *
 * 谁在用：手动导入（`legacyBackupImportNative.ts`）只在 picker 给回来的地址**不是**
 * `file://` 本地副本时（SAF `content://`，那次读取授权只活在「刚选完」那一段）才把大包
 * 分块搬进来，拿到一个稳定、可重读的本地地址再读，读完立刻删。**正常路径（`file://`）
 * 不复制**：复制 200MB 只会多一次写盘 + 一次读盘，属于纯减速。
 */

/** 私有暂存子目录名（在缓存目录之下）。 */
export const PRIVATE_IMPORT_DIR_NAME = 'legacy-import'

/** 暂存文件前缀：任何落在这里的文件名都带它，便于清理与人工辨认。 */
export const PRIVATE_IMPORT_FILE_PREFIX = 'legacy-import-'

/** 拼出暂存目录 uri（不保证存在）。 */
const privateImportDirUri = (mod: NativeFileSystemModule): string =>
  `${trimTrailing(toUri(mod.Paths.cache, 'Paths.cache'))}/${PRIVATE_IMPORT_DIR_NAME}`

/** 暂存文件名：调用方给的原名只允许安全字符，再统一加前缀。 */
const privateImportFileName = (fileName: string): string => {
  if (!CACHE_FILE_NAME.test(fileName)) {
    throw new TypeError(`private import file name must match ${String(CACHE_FILE_NAME)}, got ${fileName}`)
  }
  return `${PRIVATE_IMPORT_FILE_PREFIX}${fileName}`
}

export type PrivateImportStage = {
  /** 暂存副本的 uri（在缓存目录之下，可用 {@link removePrivateImportFile} 删除） */
  readonly uri: string
  readonly byteLength: number
}

/** 暂存选项：`fileName` 是**原名**（不含前缀），实现会加上 `legacy-import-` 前缀。 */
export type PrivateImportStageOptions = NativeUriReadOptions & {
  readonly fileName: string
}

/** 清扫选项：`olderThanMs` 是「至少这么久没动过」才删；`now` 只为测试注入。 */
export type PrivateImportSweepOptions = NativeUriIoOptions & {
  readonly olderThanMs: number
  readonly now?: () => number
}

/**
 * 把一个 uri 的字节**分块**搬进私有暂存区，返回它的本地地址。
 *
 * 峰值 = 一个块（`chunkBytes`，缺省 4MiB）：花的是磁盘，不是堆。所以它是「大包」的落点，
 * 不是「顺手全读一遍」的捷径。语义与 `copyStreamed` 一致：
 *   · 目标已存在就先删（同名旧文件不得把尾巴留在新文件后面）；
 *   · 中途失败 / 超 `maxBytes` ⇒ **删掉半份副本**再抛（绝不留一个像完整文件的半成品）；
 *   · 句柄在 `finally` 里关；源不存在抛 `not_found`。
 */
export const stagePrivateImportFile = async (
  sourceUri: string,
  options: PrivateImportStageOptions,
): Promise<PrivateImportStage> => {
  const mod = resolveModule(options)
  const targetName = privateImportFileName(options.fileName)
  const chunkBytes = assertChunkBytes(options.chunkBytes ?? DEFAULT_BOUNDED_READ_CHUNK_BYTES, 'chunkBytes')
  const maxBytes = options.maxBytes
  const dirUri = privateImportDirUri(mod)
  const targetUri = `${dirUri}/${targetName}`
  return runUri(targetUri, async () => {
    const source = new mod.File(sourceUri)
    if (!source.exists) {
      throw new FilePortError('not_found', `no such file: ${sourceUri}`)
    }
    const declaredSize = source.size
    if (maxBytes !== undefined && Number.isSafeInteger(declaredSize) && declaredSize > maxBytes) {
      throw new RangeError('picked-file-too-large')
    }
    const dir = new mod.Directory(dirUri)
    if (!dir.exists) {
      dir.create({ intermediates: true, idempotent: true })
    }
    const target = new mod.File(targetUri)
    if (target.exists) {
      target.delete()
    }
    const input = source.open()
    let output: NativeFileHandle | undefined
    let written = 0
    try {
      output = target.open()
      for (;;) {
        const piece = await input.readBytes(chunkBytes)
        if (!(piece instanceof Uint8Array)) {
          throw new FilePortError('corrupt', `file is corrupt: ${sourceUri}`)
        }
        if (piece.byteLength === 0) {
          break
        }
        if (maxBytes !== undefined && written + piece.byteLength > maxBytes) {
          throw new RangeError('picked-file-too-large')
        }
        output.offset = written
        await output.writeBytes(piece)
        written += piece.byteLength
        if (Number.isSafeInteger(declaredSize) && declaredSize > 0 && written >= declaredSize) {
          // 声明大小已知：到量就停，避免宿主 `readBytes` 不返回空导致死循环
          break
        }
      }
    } catch (error) {
      // 半份副本不许留在暂存区冒充完整文件
      try {
        if (target.exists) {
          target.delete()
        }
      } catch (cleanupError) {
        void cleanupError
      }
      throw error
    } finally {
      closeHandleQuietly(input)
      if (output !== undefined) {
        closeHandleQuietly(output)
      }
    }
    return { uri: targetUri, byteLength: written }
  })
}

/** 删一个暂存副本（只收缓存目录之下的 uri；不在其下 ⇒ `denied`，与 `removeCacheUri` 同口径）。 */
export const removePrivateImportFile = (
  uri: string,
  options: NativeUriIoOptions = {},
): Promise<void> => removeCacheUri(uri, options)

/**
 * 清扫**过期**的暂存副本（崩溃 / 被杀进程留下的；正常情况下 `finally` 已经删过了）。
 *
 * 只碰 `<cache>/legacy-import/` 里、文件名带前缀、且 mtime **读得出来**并且确实早于
 * `olderThanMs` 的文件 —— 读不到 mtime 就不删（与导出缓存清扫同一条规矩：不知道就别动）。
 * 目录不存在 = 0 个。
 */
export const sweepPrivateImportFiles = async (
  options: PrivateImportSweepOptions,
): Promise<number> => {
  const mod = resolveModule(options)
  if (!Number.isFinite(options.olderThanMs) || options.olderThanMs < 0) {
    throw new TypeError(`olderThanMs must be a non-negative finite number, got ${String(options.olderThanMs)}`)
  }
  const dirUri = privateImportDirUri(mod)
  return runUri(dirUri, () => {
    const dir = new mod.Directory(dirUri)
    if (!dir.exists) {
      return 0
    }
    const now = options.now?.() ?? Date.now()
    let removed = 0
    for (const child of dir.list()) {
      if (typeof child.list === 'function') {
        continue
      }
      if (!child.name.startsWith(PRIVATE_IMPORT_FILE_PREFIX)) {
        continue
      }
      const file = new mod.File(child.uri)
      if (!file.exists) {
        continue
      }
      const mtime = file.modificationTime ?? file.lastModified ?? null
      if (typeof mtime !== 'number' || !Number.isFinite(mtime) || mtime <= 0) {
        continue
      }
      if (now - mtime < options.olderThanMs) {
        continue
      }
      file.delete()
      removed += 1
    }
    return removed
  })
}

/* ── 流式 ZIP 落盘 / 随机切片读取 / 私有原件溢出暂存（大包导入导出防 OOM）──────── */

const STREAM_WRITE_BUFFER_BYTES = 512 * 1024
let streamTempSeq = 0

export type NativeStreamFileWriter = {
  write(chunk: Uint8Array): Promise<void>
  commit(): Promise<{ readonly uri: string; readonly byteLength: number }>
  abort(): Promise<void>
}

const createBufferedUriWriter = (
  mod: NativeFileSystemModule,
  tempUri: string,
  finalUri: string,
  maxBytes?: number,
): NativeStreamFileWriter => {
  let handle: NativeFileHandle | undefined
  let tempFile: NativeFileEntry | undefined
  const buffer = new Uint8Array(STREAM_WRITE_BUFFER_BYTES)
  let buffered = 0
  let written = 0
  let closed = false

  const ensureOpen = (): NativeFileHandle => {
    if (handle !== undefined) return handle
    const slash = tempUri.lastIndexOf('/')
    if (slash > 0) {
      const dir = new mod.Directory(tempUri.slice(0, slash))
      if (!dir.exists) {
        dir.create({ intermediates: true, idempotent: true })
      }
    }
    const file = new mod.File(tempUri)
    if (file.exists) {
      file.delete()
    }
    tempFile = file
    handle = file.open()
    return handle
  }

  const flushBuffer = async (): Promise<void> => {
    if (buffered === 0) return
    const active = ensureOpen()
    const slice = buffer.subarray(0, buffered)
    active.offset = written
    // Copy slice so downstream native implementations holding buffer asynchronously cannot see mutations.
    await active.writeBytes(slice.slice())
    written += buffered
    buffered = 0
  }

  const cleanupTemp = (): void => {
    if (handle !== undefined) {
      closeHandleQuietly(handle)
      handle = undefined
    }
    if (tempFile !== undefined) {
      try {
        if (tempFile.exists) tempFile.delete()
      } catch {
        // Ignore best-effort cleanup error.
      }
      tempFile = undefined
    }
  }

  return {
    write: (chunk) =>
      runUri(finalUri, async () => {
        if (closed) {
          throw new FilePortError('unavailable', 'stream writer is already closed')
        }
        const bytes = assertBytes(chunk)
        if (bytes.byteLength === 0) return
        if (maxBytes !== undefined && written + buffered + bytes.byteLength > maxBytes) {
          closed = true
          cleanupTemp()
          throw new RangeError('picked-file-too-large')
        }
        let cursor = 0
        while (cursor < bytes.byteLength) {
          const room = STREAM_WRITE_BUFFER_BYTES - buffered
          const take = Math.min(room, bytes.byteLength - cursor)
          buffer.set(bytes.subarray(cursor, cursor + take), buffered)
          buffered += take
          cursor += take
          if (buffered === STREAM_WRITE_BUFFER_BYTES) {
            await flushBuffer()
          }
        }
      }),
    commit: () =>
      runUri(finalUri, async () => {
        if (closed) {
          throw new FilePortError('unavailable', 'stream writer is already closed')
        }
        ensureOpen()
        await flushBuffer()
        closed = true
        if (handle !== undefined) {
          closeHandleQuietly(handle)
          handle = undefined
        }
        const source = tempFile ?? new mod.File(tempUri)
        tempFile = undefined
        if (tempUri !== finalUri) {
          const target = new mod.File(finalUri)
          try {
            if (typeof source.move === 'function') {
              await source.move(target, { overwrite: true })
            } else {
              if (target.exists) target.delete()
              const r = source.open()
              const w = target.open()
              let at = 0
              try {
                for (;;) {
                  const piece = await r.readBytes(STREAM_WRITE_BUFFER_BYTES)
                  if (!(piece instanceof Uint8Array) || piece.byteLength === 0) break
                  w.offset = at
                  await w.writeBytes(piece)
                  at += piece.byteLength
                  if (written > 0 && at >= written) break
                }
              } finally {
                closeHandleQuietly(r)
                closeHandleQuietly(w)
              }
              if (source.exists) source.delete()
            }
          } catch (error) {
            try {
              if (source.exists) source.delete()
            } catch {}
            throw error
          }
        }
        return { uri: finalUri, byteLength: written }
      }),
    abort: async () => {
      closed = true
      cleanupTemp()
    },
  }
}

/** 流式写入缓存目录下的导出文件（峰值缓冲 512KiB，写完原子就位，中断自动删半成品）。 */
export const openCacheWriteStream = (
  fileName: string,
  options: NativeUriIoOptions = {},
): NativeStreamFileWriter => {
  const mod = resolveModule(options)
  if (!CACHE_FILE_NAME.test(fileName)) {
    throw new TypeError(`cache file name must match ${String(CACHE_FILE_NAME)}, got ${fileName}`)
  }
  streamTempSeq += 1
  const cacheUri = trimTrailing(toUri(mod.Paths.cache, 'Paths.cache'))
  const finalUri = `${cacheUri}/${fileName}`
  const tempUri = `${cacheUri}/.partial-${Date.now().toString(36)}-${streamTempSeq}-${fileName}`
  return createBufferedUriWriter(mod, tempUri, finalUri)
}

/** 流式写入私有导入暂存区（例如 HTTP 链接下载 ZIP 流式落盘，超 maxBytes 立即中止并清零临时文件）。 */
export const openPrivateImportWriteStream = (
  options: PrivateImportStageOptions,
): NativeStreamFileWriter => {
  const mod = resolveModule(options)
  const targetName = privateImportFileName(options.fileName)
  streamTempSeq += 1
  const dirUri = privateImportDirUri(mod)
  const finalUri = `${dirUri}/${targetName}`
  const tempUri = `${dirUri}/${PRIVATE_IMPORT_FILE_PREFIX}part-${Date.now().toString(36)}-${streamTempSeq}.tmp`
  return createBufferedUriWriter(mod, tempUri, finalUri, options.maxBytes)
}

export type NativeRandomAccessReader = {
  readonly size: number
  readSlice(start: number, length: number): Promise<Uint8Array>
  close(): Promise<void>
}

/** 打开本地 `file://` 归档句柄做随机偏移切片读取（无需将 200MiB ZIP 整份装入 JS 堆）。 */
export const openUriRandomAccessReader = (
  uri: string,
  options: NativeUriIoOptions = {},
): NativeRandomAccessReader => {
  const mod = resolveModule(options)
  const file = new mod.File(uri)
  if (!file.exists) {
    throw new FilePortError('not_found', `no such file: ${uri}`)
  }
  const size = file.size
  if (!Number.isSafeInteger(size) || size < 0) {
    throw new FilePortError('corrupt', `invalid file size for ${uri}`)
  }
  if (options.maxBytes !== undefined && size > options.maxBytes) {
    throw new RangeError('picked-file-too-large')
  }
  let handle: NativeFileHandle | undefined = file.open()
  let queue: Promise<unknown> = Promise.resolve()

  return {
    size,
    readSlice: (start, length) => {
      const task = queue.catch(() => undefined).then(() =>
        runUri(uri, async () => {
          if (handle === undefined) {
            throw new FilePortError('unavailable', 'random-access reader is closed')
          }
          if (!Number.isSafeInteger(start) || !Number.isSafeInteger(length) || start < 0 || length < 0 || start + length > size) {
            throw new RangeError('slice-out-of-bounds')
          }
          if (length === 0) return new Uint8Array(0)
          const out = new Uint8Array(length)
          let at = 0
          while (at < length) {
            handle.offset = start + at
            const piece = await handle.readBytes(length - at)
            if (!(piece instanceof Uint8Array) || piece.byteLength === 0 || piece.byteLength > length - at) {
              throw new FilePortError('corrupt', `unexpected EOF while slicing ${uri}`)
            }
            out.set(piece, at)
            at += piece.byteLength
          }
          return out
        }),
      )
      queue = task
      return task
    },
    close: async () => {
      const current = handle
      handle = undefined
      if (current !== undefined) {
        closeHandleQuietly(current)
      }
    },
  }
}

export type PrivateArchiveSpillEntryWriter = {
  write(chunk: Uint8Array): Promise<void>
  finish(): Promise<{
    readonly byteLength: number
    readonly sha256: string
    readonly readBytes: () => Promise<Uint8Array>
  }>
  abort(): Promise<void>
}

export type PrivateArchiveSpillStore = {
  openEntryWriter(): PrivateArchiveSpillEntryWriter
  cleanup(): Promise<void>
}

/**
 * 导入解压期二进制附件的私有磁盘溢出池（`<cache>/legacy-import/` 下）：
 * 解压出的附件原件直接流式写盘并同步累计 SHA-256，在用户选择导入策略与结构校验期间零原件驻留 JS 堆；
 * 提交阶段按需逐个 `readBytes()` 读取，结束后 `cleanup()` 一键清空。
 */
export const createPrivateArchiveSpillStore = (
  options: NativeUriIoOptions = {},
): PrivateArchiveSpillStore => {
  const mod = resolveModule(options)
  streamTempSeq += 1
  const runTag = `${Date.now().toString(36)}-${streamTempSeq}`
  const dirUri = privateImportDirUri(mod)
  const trackedUris = new Set<string>()
  let entrySeq = 0
  let cleaned = false

  return {
    openEntryWriter(): PrivateArchiveSpillEntryWriter {
      if (cleaned) {
        throw new FilePortError('unavailable', 'archive spill store already cleaned up')
      }
      entrySeq += 1
      const targetUri = `${dirUri}/${PRIVATE_IMPORT_FILE_PREFIX}spill-${runTag}-${entrySeq}.bin`
      trackedUris.add(targetUri)
      const writer = createBufferedUriWriter(mod, `${targetUri}.part`, targetUri)
      const hasher = createSha256Stream()
      let totalBytes = 0
      return {
        async write(chunk: Uint8Array): Promise<void> {
          if (chunk.byteLength === 0) return
          hasher.update(chunk)
          totalBytes += chunk.byteLength
          await writer.write(chunk)
        },
        async finish() {
          const committed = await writer.commit()
          const sha256 = hasher.digest()
          return {
            byteLength: committed.byteLength === totalBytes ? totalBytes : committed.byteLength,
            sha256,
            readBytes: () => readUriBytesChunked(targetUri, { ...options, maxBytes: Math.max(1, totalBytes) }),
          }
        },
        async abort(): Promise<void> {
          await writer.abort()
          trackedUris.delete(targetUri)
          try {
            const f = new mod.File(targetUri)
            if (f.exists) f.delete()
          } catch {}
        },
      }
    },
    async cleanup(): Promise<void> {
      cleaned = true
      for (const uri of [...trackedUris]) {
        trackedUris.delete(uri)
        try {
          const f = new mod.File(uri)
          if (f.exists) f.delete()
        } catch {}
        try {
          const part = new mod.File(`${uri}.part`)
          if (part.exists) part.delete()
        } catch {}
      }
    },
  }
}
