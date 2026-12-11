/**
 * 内容寻址原件仓（`ContentAddressedStorePort` 的实现）—— L1 主存储在**文件侧**的唯一写入口。
 *
 * 为什么要有它：SQLite 里存大 BLOB 会把主库撑爆、把备份/迁移拖垮（DS02/DS05）。
 * 原件落成「按内容哈希命名的独立文件」，主库只留 `sha256 + byteLength + 引用计数`。
 *
 * 落盘流程（顺序不可调换）：
 *
 *   staging/<scopeHash>/<txId>.tmp   ← 先写临时文件（进程被杀时残留可见、可被 GC 清掉）
 *        ↓ 边读边分块喂哈希
 *   objects/<scopeHash>/<sha256[0..1]>/<sha256>   ← 一次原子发布（writeAtomic 内部 temp→fsync→rename）
 *        ↓ 回读整份、重算 sha256、核对长度（见 verifyAtPath）
 *   收据 { sha256, byteLength, storagePath, deduplicated }
 *
 * 为什么 staged → rename（而不是直接写目标路径）：目标路径一旦出现，上层就可能已经把它写进
 * 主库当成「已 durable 的原件」。直接写会让崩溃/断电在目标路径留下**半个文件**，而主库的引用
 * 已经成立 —— 这正是 §4.1 L1 禁止的形态。临时文件 + 原子 rename 保证：目标路径要么不存在，
 * 要么就是完整内容。
 *
 * **「原子发布」的边界（S05 要求 4，不许含糊）**：宿主（`expo-file-system`）没有暴露 `fsync(fd)`，
 * 所以这里的 rename 只保证「目录项替换是原子的」且「当前能回读到这份字节」，**不能**保证掉电后
 * 它还在。下文所有「已发布 / 已校验」都按这个强度理解，**不声称已持久化**。要真正 durable，
 * 需要有 fsync 能力的宿主端口（`packages/infrastructure/src/filesystem/native.ts` 之上的一次补齐）。
 *
 * **发布校验的强度（P0-02 审查指出：只核对长度不够）**：`stat` 只能证明「有个这么长的文件」，
 * 证明不了「它就是这份字节」—— 端口实现有 bug、磁盘坏块、别的进程写过同一路径，都会让
 * 「长度对、内容错」的对象出现在目标路径上。所以：
 *   · 发布之后必须**回读整份重算 sha256**，与目标摘要一致才算成功（长度只是廉价的前置筛子）；
 *   · **去重命中**（同 sha256 对象已经在）同样要回读重算，不能凭「文件在」就发收据 ——
 *     否则主库拿到的引用指向一份「看起来存在、内容已经坏了」的对象，而这条路径正是
 *     坏对象被永久引用的唯一入口；
 *   · 校验不过一律**先删掉目标文件再抛错**，这次调用失败、调用方重试时重新发布。
 *     不许留下「路径存在但内容不对」的对象。
 *
 * 为什么跨账号必须物理隔离（DS06 / §4.4）：`scopeId` 若直接拼进路径，账号 id 会出现在磁盘
 * 路径里；而去重命中本身就是一条侧信道 —— B 账号上传某文件时若能命中 A 账号的既有对象，
 * 就等于确认了「A 有这个文件」。所以路径里只出现 `scopeHash`（对 scopeId 做一次稳定哈希后
 * 截断），并且**每个 scope 一棵独立的目录树**：命中只可能发生在同一 scope 内部，
 * 跨账号既不共享对象、也无法从存在性上探测对方。
 *
 * 依赖全部注入（`DurableFilePort` / `now` / `hash`），本文件**不 import 任何平台库**：
 * 浏览器、IDB、原生走的是同一份逻辑，差异只在上层注入哪个 `DurableFilePort`。
 *
 * **两条发布通道（S05 补：大文件必须走分块那条）**
 *   · 字节源（`Uint8Array`）—— 调用方手里本来就是整份字节，摘要直接喂 `hash(bytes)`，
 *     staging 写一份、`writeAtomic` 发布一份；
 *   · 路径源（`{ logicalPath }`）—— **大文件唯一通道**：`copyStream` 分块搬字节并边写边算摘要，
 *     然后 `renameAtomic` 一次就位（staging 已完整，不重写字节）。峰值内存 = 一个块，
 *     与文件大小无关。旧实现把路径源先 `readBytes` 成整份再走字节分支，等于「分块」只写在注释里。
 */
import { FilePortError, normalizeLogicalPath } from '@jingluo/contracts/files'
import type {
  ContentAddressedStorePort,
  DurableFilePort,
  ObjectVerifyState,
  StoredObjectReceipt,
} from '@jingluo/contracts/files'

/** 分块尺寸：256KiB（与原生端口 `DEFAULT_COPY_CHUNK_BYTES` 同口径）。 */
export const CONTENT_STORE_CHUNK_BYTES = 256 * 1024

/** 对象仓根目录前缀（仓内逻辑路径的固定前缀，GC / 审计都按它扫）。 */
const OBJECTS_ROOT = 'objects'
const STAGING_ROOT = 'staging'

/** `scopeHash` 取摘要前 16 位十六进制：够短（不泄露 id）、够宽（64 bit，撞不上）。 */
const SCOPE_HASH_HEX_LEN = 16

const SHA256_HEX = /^[0-9a-f]{64}$/

export type ContentAddressedStoreDeps = {
  /** 已经提供原子发布能力的文件端口（原生/POSIX；内存实现可用于测试）。 */
  readonly files: DurableFilePort
  /** 注入的时钟：只用于生成 staging 事务名，**不**用于判定新鲜度。 */
  readonly now: () => number
  /**
   * 注入的 SHA-256：输入整块字节，返回小写十六进制摘要。
   * 刻意不收增量接口（`update/digest`）：端口契约里 `sha256` 是「写完就能给出」的同步值，
   * 让实现方自己选（Web Crypto 一次性 `crypto.subtle.digest`、原生一次性实现都天然是整块接口）。
   */
  readonly hash: (bytes: Uint8Array) => Promise<string>
}

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text)

const assertScopeId = (scopeId: unknown): string => {
  if (typeof scopeId !== 'string' || scopeId === '') {
    throw new FilePortError('invalid_path', 'scopeId must be a non-empty string')
  }
  return scopeId
}

/** 调用方给的 sha256 会拼进路径，必须先钉死形态，否则就是一次路径穿越（`../`）。 */
const assertSha256 = (sha256: unknown): string => {
  if (typeof sha256 !== 'string' || !SHA256_HEX.test(sha256)) {
    throw new FilePortError('invalid_path', 'sha256 must be 64 lowercase hex chars')
  }
  return sha256
}

const assertDigest = (digest: unknown): string => {
  if (typeof digest !== 'string' || !SHA256_HEX.test(digest)) {
    throw new FilePortError('corrupt', 'injected hash() must return 64 lowercase hex chars')
  }
  return digest
}

const isNotFound = (error: unknown): boolean =>
  error instanceof FilePortError && error.kind === 'not_found'

export const createContentAddressedStore = (deps: ContentAddressedStoreDeps): ContentAddressedStorePort => {
  const { files, now, hash } = deps
  /** 事务序号：只在本进程内递增，与 `now()` 一起构成 staging 文件名（确定、可复现、不用随机数）。 */
  let txSeq = 0

  const scopeHashOf = async (scopeId: string): Promise<string> =>
    assertDigest(await hash(utf8(assertScopeId(scopeId)))).slice(0, SCOPE_HASH_HEX_LEN)

  const objectPathOf = (scopeHash: string, sha256: string): string =>
    normalizeLogicalPath(`${OBJECTS_ROOT}/${scopeHash}/${sha256.slice(0, 2)}/${sha256}`)

  const stagingPathOf = (scopeHash: string): string => {
    txSeq += 1
    return normalizeLogicalPath(`${STAGING_ROOT}/${scopeHash}/${now()}-${txSeq}.tmp`)
  }

  /**
   * 回读校验：把仓内某路径上的文件**整份读回来重算 sha256**，与「期望摘要 + 期望字节数」比对。
   *
   * 为什么不能只 `stat` 看长度：长度对只证明「有个这么长的文件」，证明不了「它就是这份字节」。
   * 长度与哈希分开报（`size-mismatch` / `hash-mismatch`）是因为补救动作不同：长度不对通常是被
   * 截断/覆盖，长度对而哈希不对是字节被改过。两个都要报，不能只报一个。
   */
  const verifyAtPath = async (
    path: string,
    expectedSha256: string,
    expectedBytes: number,
  ): Promise<ObjectVerifyState> => {
    const stat = await files.stat(path)
    if (stat === null) {
      return 'missing' satisfies ObjectVerifyState
    }
    if (stat.byteLength !== expectedBytes) {
      return 'size-mismatch' satisfies ObjectVerifyState
    }
    let bytes: Uint8Array
    try {
      if (files.hashFile) {
        const actual = await files.hashFile(path)
        if (actual.byteLength !== expectedBytes) return 'size-mismatch'
        return assertDigest(actual.sha256) === expectedSha256 ? 'ok' : 'hash-mismatch'
      }
      bytes = await files.readBytes(path)
    } catch (error) {
      if (isNotFound(error)) {
        return 'missing' satisfies ObjectVerifyState
      }
      throw error
    }
    // 读回来的长度也可能与 stat 不符（端口实现/并发写）：先报长度，再报哈希。
    if (bytes.byteLength !== expectedBytes) {
      return 'size-mismatch' satisfies ObjectVerifyState
    }
    // 摘要直接喂整块：本函数拿到的 `bytes` 已经在内存里，再「切块 → 拼回一份连续缓冲」
    // 等于凭空多复制一遍整份原件（旧实现的 joinChunks 就是这个代价）。切块本身不产生新信息，
    // 真正的分块路径是 `putObjectFromPath`（`copyStream` 边搬边算，见文件头）。
    const digest = assertDigest(await hash(bytes))
    return digest === expectedSha256 ? ('ok' satisfies ObjectVerifyState) : ('hash-mismatch' satisfies ObjectVerifyState)
  }

  /**
   * 校验不过的处置：**先删掉目标文件，再抛**。
   *
   * 为什么必须删：留着一个「路径存在、内容对不上」的对象，下一次 putObject 会把它当成去重命中
   * 直接发收据 —— 坏对象就此被主库永久引用。删掉它，这次调用失败（调用方重试即重新发布），
   * 坏对象不再有机会被引用。
   */
  const discardAndFail = async (path: string, detail: string): Promise<void> => {
    await files.remove(path).catch(() => undefined)
    throw new FilePortError('corrupt', `content store publish verification failed: ${detail}`)
  }

  /**
   * **从逻辑路径发布**（大文件的唯一通道）：`copyStream` 按块搬字节，峰值内存 = 一个块。
   *
   * 为什么必须单独一条路，而不是 `readBytes(逻辑路径)` 再走字节分支：后者按定义要求整份原件进
   * JS 堆（`readBytes` 的返回类型就是 `Uint8Array`），100MB 附件在低端机上就是一次 OOM。
   * 这里三件事都与文件大小无关：
   *   · 搬字节 —— `copyStream` 分块，且**边写边算** sha256（摘要不靠事后再读一遍）；
   *   · 发布 —— `renameAtomic`：staging 已经是一份完整文件，一次改名就位，**不重写字节**；
   *   · 校验 —— 复用 `verifyAtPath`（长度 + 摘要）。
   *
   * 代价如实写：`verifyAtPath` 的回读仍是整份 `readBytes`。要把它也变成分块回读，需要端口提供
   * 「边读边算摘要」的只读能力（`copyStream` 会真写一份副本，用它做回读等于多写一次磁盘）；
   * 那是 `@jingluo/contracts/files` 的一次契约补充，不在本切片写域内。
   */
  const rejectDedup = (storagePath: string, state: string, preserveExisting: boolean) => {
    const detail = `dedup hit is ${state} (${storagePath})`
    if (preserveExisting) throw new FilePortError('corrupt', detail)
    return discardAndFail(storagePath, detail)
  }

  const putObjectFromPath = async (scopeId: string, logicalPath: string, options: Parameters<ContentAddressedStorePort['putObject']>[2]): Promise<StoredObjectReceipt> => {
    const scopeHash = await scopeHashOf(scopeId)
    const sourcePath = normalizeLogicalPath(logicalPath)
    const storagePathStaging = stagingPathOf(scopeHash)
    // ① 分块拷贝到 staging：整份原件不进 JS 堆，摘要随块累计
    const copied = await files.copyStream(sourcePath, storagePathStaging)
    const sha256 = assertDigest(copied.sha256)
    const storagePath = objectPathOf(scopeHash, sha256)
    try {
      const existing = await files.stat(storagePath)
      if (existing !== null) {
        // 去重命中同样要回读重算：坏对象不能被当成就绪对象发收据（同字节分支的口径）
        const state = await verifyAtPath(storagePath, sha256, copied.byteLength)
        if (state !== 'ok') {
          await rejectDedup(storagePath, state, options?.preserveExisting === true || options?.requireExisting === true)
        }
        await files.remove(storagePathStaging)
        return {
          sha256,
          byteLength: existing.byteLength,
          storagePath,
          deduplicated: true,
        } satisfies StoredObjectReceipt
      }
      if (options?.requireExisting === true) throw new FilePortError('not_found', '既有原件缺失，拒绝发布')
      // ② 原子发布：一次 rename 就位。staging 已经完整且已算过摘要，不需要再写一遍字节。
      await files.renameAtomic(storagePathStaging, storagePath)
      // ③ 发布校验：长度 + 摘要（与字节分支同一段逻辑）
      const state = await verifyAtPath(storagePath, sha256, copied.byteLength)
      if (state !== 'ok') {
        const detail = `expected ${sha256} / ${copied.byteLength}B, published object is ${state}`
        if (options?.preserveExisting === true) throw new FilePortError('corrupt', detail)
        await discardAndFail(storagePath, detail)
      }
      return {
        sha256,
        byteLength: copied.byteLength,
        storagePath,
        deduplicated: false,
      } satisfies StoredObjectReceipt
    } catch (error) {
      // 失败关闭：staging 残留由 GC（list('staging/')）清理，这里顺手删一次
      await files.remove(storagePathStaging).catch(() => undefined)
      throw error
    }
  }

  const putObject: ContentAddressedStorePort['putObject'] = async (scopeId, source, options) => {
    // 路径源走分块通道（见 putObjectFromPath）：**绝不**在这里 readBytes 整份原件
    if (!(source instanceof Uint8Array)) {
      return await putObjectFromPath(scopeId, (source as { logicalPath: string }).logicalPath, options)
    }
    const bytes = source
    const scopeHash = await scopeHashOf(scopeId)
    const sha256 = assertDigest(await hash(bytes))
    const storagePath = objectPathOf(scopeHash, sha256)

    // ① 内容寻址命中：先核对目标仓路径，去重命中则跳过写入（避免先写全量 staging 再删除的无意义写放大，P2）。
    const existing = await files.stat(storagePath)
    if (existing !== null) {
      const state = await verifyAtPath(storagePath, sha256, bytes.byteLength)
      if (state !== 'ok') {
        await rejectDedup(storagePath, state, options?.preserveExisting === true || options?.requireExisting === true)
      }
      return {
        sha256,
        byteLength: existing.byteLength,
        storagePath,
        deduplicated: true,
      } satisfies StoredObjectReceipt
    }

    if (options?.requireExisting === true) throw new FilePortError('not_found', '既有原件缺失，拒绝发布')
    // ② 原子发布：writeAtomic 内部走 temp → flush → rename，目标路径不会出现半个文件
    const receipt = await files.writeAtomic(storagePath, bytes)

    // ③ 发布校验：回读整份重算 sha256 + 核对长度（防止底层 writeAtomic 未校或写坏）
    const state = await verifyAtPath(storagePath, sha256, bytes.byteLength)
    if (state !== 'ok') {
      const detail = `expected ${sha256} / ${bytes.byteLength}B, published object is ${state}`
      if (options?.preserveExisting === true) throw new FilePortError('corrupt', detail)
      await discardAndFail(storagePath, detail)
    }

    return {
      sha256,
      byteLength: receipt.byteLength === bytes.byteLength ? receipt.byteLength : bytes.byteLength,
      storagePath,
      deduplicated: false,
    } satisfies StoredObjectReceipt
  }

  const getObjectBytes: ContentAddressedStorePort['getObjectBytes'] = async (scopeId, sha256) => {
    const scopeHash = await scopeHashOf(scopeId)
    const storagePath = objectPathOf(scopeHash, assertSha256(sha256))
    try {
      return await files.readBytes(storagePath)
    } catch (error) {
      // 不存在是正常分支（去重命中前先探测也走这里），其它错误照原样抛
      if (isNotFound(error)) {
        return undefined
      }
      throw error
    }
  }

  const verifyObject: ContentAddressedStorePort['verifyObject'] = async (scopeId, sha256, expectedBytes) => {
    const scopeHash = await scopeHashOf(scopeId)
    // 与 putObject 的发布校验是**同一段**逻辑（verifyAtPath）：校验口径只有一处，不会两边漂。
    return await verifyAtPath(objectPathOf(scopeHash, assertSha256(sha256)), sha256, expectedBytes)
  }

  const sweepUnreferenced: ContentAddressedStorePort['sweepUnreferenced'] = async (scopeId, activeSha256) => {
    // ⚠ 前提条件（本函数**不做**校验，因为仓看不到主库）：
    //   调用方必须先确认「主库引用数 = 0」且「没有任何未过期备份 manifest 依赖该对象」，
    //   否则删掉的是一份仍被引用的原件。仓只负责「不在 active 集合里就删」，
    //   存活集合由调用方算 —— 仓不猜。
    const scopeHash = await scopeHashOf(scopeId)
    // list 只列本 scope 的子树：跨账号的物理隔离在这里也是安全边界（别的账号的对象不在前缀里）
    const prefix = `${OBJECTS_ROOT}/${scopeHash}`
    const names = await files.list(prefix)
    let removed = 0
    let freedBytes = 0
    for (const path of names) {
      const segments = path.split('/')
      const sha256 = segments[segments.length - 1] ?? ''
      if (activeSha256.has(sha256)) {
        continue
      }
      const stat = await files.stat(path)
      if (stat === null) {
        continue
      }
      await files.remove(path)
      removed += 1
      freedBytes += stat.byteLength
    }
    return { removed, freedBytes }
  }

  return { putObject, getObjectBytes, verifyObject, sweepUnreferenced }
}
