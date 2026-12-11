/**
 * C 工作包：**单次导入内**的源侧内容寻址摘要缓存。
 *
 * 解决什么：同一份附件原件在一次导入里会被读/摘要多次 ——
 *   · 导出阶段剥 `files.blob` 时算一次（`exporter.ts`，sealed 源是 `hashOriginal`）；
 *   · staging 阶段为了证明「源没在迁移过程中被改」再算一次（`staging.ts`）；
 *   · `appAssets` 这类行内的二进制（背景图）同样是「导出算一次、staging 再算一次」。
 * 缓存按**不可变源记录的身份**记账（`files:<fileId>` / `bin:<store>:<key>:<field>:<字节数>`），
 * 于是「同一条源记录」在一次导入里最多摘要一次；同一份在飞计算还会被合并（并发去重）。
 *
 * 三条硬口径：
 *  1. **不跨导入复用**。缓存挂在源端口的实例上（`WeakMap<LegacySourcePort, cache>`），
 *     并且导出阶段进入就 `clear()`、导入结束/失败就 `release()`。跨导入复用会把「上一批
 *     源的摘要」当成「这一批源的摘要」——那正好会把源被改动的事实掩盖掉，是数据事故的起点。
 *  2. **有上界**。摘要条数有界（默认 4096），旁存的字节有界（默认 4 MiB 总量 / 单条 256 KiB）。
 *     超出按最久未用淘汰；淘汰只丢「省一次计算」的机会，不影响任何判定 —— 缓存永远只是
 *     「已经算过的事实」，不是「事实的来源」。
 *  3. **默认不改变校验语义**。`staging.ts` 的 `verifySource` 默认仍是 `'rehash'`（重新读、
 *     重新算）。缓存默认只用于「同一阶段内重复的同一身份」与「阶段间共享已算过的摘要供
 *     灰度的 `'cached'` 模式使用」，见 `staging.ts` 的 `StageOptions.verifySource` 注释。
 */

/** 一份字节的摘要事实：sha256 与字节数是**一起**记账的（只对 sha256 不够：字节数变了要能看出来）。 */
export type SourceDigest = { readonly sha256: string; readonly byteLength: number }

/** 缓存命中统计。给报告与用例用；**不参与**任何对账判定。 */
export type SourceContentCacheStats = {
  readonly entries: number
  readonly retainedBytes: number
  readonly hits: number
  readonly misses: number
  readonly evictions: number
  readonly clearReason?: string
}

export type SourceContentCacheLimits = {
  /** 摘要条数上限（默认 4096 ≈ 4096 × 约 100 字节，远小于一兆）。 */
  readonly maxEntries?: number
  /** 旁存字节总量上限（默认 4 MiB）。 */
  readonly maxRetainedBytes?: number
  /** 单条字节旁存上限（默认 256 KiB）；超过只留摘要，不留字节。 */
  readonly maxEntryBytes?: number
}

export type SourceContentCache = {
  /** 取（或算一次）`key` 的摘要。`compute` 返回 undefined = 源上读不出来（不记账，可重试）。 */
  digest(key: string, compute: () => Promise<SourceDigest | undefined>): Promise<SourceDigest | undefined>
  /** 直接登记一份已算出的摘要（导出阶段用 `withBinaryDescriptors` 算出时就地入账）。 */
  remember(key: string, digest: SourceDigest, bytes?: Uint8Array): void
  /** 只查不触发计算。给 `verifySource: 'cached'` 用。 */
  peek(key: string): SourceDigest | undefined
  /** 旁存的字节（没旁存/已淘汰 = undefined）。 */
  bytesOf(key: string): Uint8Array | undefined
  /** 显式清空（导入结束 / 失败）。 */
  clear(reason?: string): void
  stats(): SourceContentCacheStats
}

const DEFAULT_MAX_ENTRIES = 4096
const DEFAULT_MAX_RETAINED_BYTES = 4 * 2 ** 20
const DEFAULT_MAX_ENTRY_BYTES = 256 * 2 ** 10

/** 附件原件的身份键：旧库里 `files` 的主键是 `id`，它在一次导入内不可变。 */
export const sourceFileDigestKey = (fileId: string): string => `files:${fileId}`

/**
 * 行内二进制的身份键：`store + 主键 + 字段路径 + 字节数`。
 *
 * 为什么把字节数拼进键里：字段路径相同的两次读取，若字节数变了，那就**不是同一份内容**
 * （旧壳正在改写或者是另一行），此时命中旧摘要就是错的。字节数是最便宜的「内容没变」证据。
 */
export const sourceBinaryDigestKey = (store: string, key: string, field: string, byteLength: number): string =>
  `bin:${store}:${key}:${field}:${byteLength}`

type Entry = { digest?: SourceDigest; bytes?: Uint8Array }

export const createSourceContentCache = (limits: SourceContentCacheLimits = {}): SourceContentCache => {
  const maxEntries = Math.max(1, Math.floor(limits.maxEntries ?? DEFAULT_MAX_ENTRIES))
  const maxRetainedBytes = Math.max(0, Math.floor(limits.maxRetainedBytes ?? DEFAULT_MAX_RETAINED_BYTES))
  const maxEntryBytes = Math.max(0, Math.floor(limits.maxEntryBytes ?? DEFAULT_MAX_ENTRY_BYTES))

  /** Map 的插入顺序就是 LRU 顺序：命中时「删了再放」把它挪到队尾，淘汰取队首。 */
  const entries = new Map<string, Entry>()
  /** 在飞的计算：同一个 key 的并发请求共用一次计算（这才是「同一次导入内不重复摘要」的落点）。 */
  const pending = new Map<string, Promise<SourceDigest | undefined>>()
  /**
   * 代际计数器：`clear()` 会 +1。
   *
   * 为什么需要它：`clear()` 之后，**在飞的计算仍会跑完**（算法本身取消不了），它回来时会调用
   * `remember` —— 若不加这道闸，一份「上一批源」的摘要会被写进已经清空的本批缓存里，
   * 于是本批的 `peek` 命中上一批的内容，正好制造出「缓存命中错误内容」这个最坏形态。
   * 计算只在**启动时那一代**仍然有效时入账；跨代的现成结果仍会返回给发起方（它就是那一代的事实）。
   */
  let epoch = 0
  let retainedBytes = 0
  let hits = 0
  let misses = 0
  let evictions = 0
  let clearReason: string | undefined

  const dropBytes = (entry: Entry): Entry => {
    if (entry.bytes !== undefined) {
      retainedBytes -= entry.bytes.byteLength
      return { ...(entry.digest === undefined ? {} : { digest: entry.digest }) }
    }
    return entry
  }

  const touch = (key: string, entry: Entry): void => {
    entries.delete(key)
    entries.set(key, entry)
  }

  const evictOverflow = (): void => {
    while (entries.size > maxEntries) {
      const oldest = entries.keys().next()
      if (oldest.done === true) {
        return
      }
      const entry = entries.get(oldest.value)
      if (entry !== undefined) {
        retainedBytes -= entry.bytes?.byteLength ?? 0
      }
      entries.delete(oldest.value)
      evictions += 1
    }
  }

  /**
   * 旁存字节前的腾位：**先丢别人的字节，再决定要不要旁存**。
   *
   * 丢字节不改变「摘要已算过」这个事实（摘要还在），只是丢掉「下次不用再读」的机会 ——
   * 所以腾位永远不影响任何判定。`dropBytes` 不搬动 LRU 位置（`Map.set` 对已存在的键不改顺序），
   * 「这个键最近用过」这件事不该被腾位改写。
   */
  const evictBytesFor = (needed: number, exceptKey: string): void => {
    if (retainedBytes + needed <= maxRetainedBytes) {
      return
    }
    for (const [key, entry] of [...entries.entries()]) {
      if (retainedBytes + needed <= maxRetainedBytes) {
        return
      }
      if (entry.bytes === undefined || key === exceptKey) {
        continue
      }
      entries.set(key, dropBytes(entry))
    }
  }

  const retainBytes = (key: string, entry: Entry, bytes: Uint8Array): Entry => {
    const length = bytes.byteLength
    if (length > maxEntryBytes || length > maxRetainedBytes) {
      // 单条太大：这份字节不值得为「省一次读」长期占内存（读一次更便宜）。
      return dropBytes(entry)
    }
    // 先把自己旧字节的计数退掉，否则同一条重复旁存会把 retainedBytes 越算越大。
    const withoutBytes = dropBytes(entry)
    evictBytesFor(length, key)
    if (retainedBytes + length > maxRetainedBytes) {
      return withoutBytes
    }
    retainedBytes += length
    return { ...withoutBytes, bytes }
  }

  const remember: SourceContentCache['remember'] = (key, digest, bytes) => {
    const current = entries.get(key) ?? {}
    const withDigest: Entry = { ...current, digest }
    const next = bytes === undefined ? dropBytes(withDigest) : retainBytes(key, withDigest, bytes)
    touch(key, next)
    evictOverflow()
  }

  return {
    digest: async (key, compute) => {
      const known = entries.get(key)?.digest
      if (known !== undefined) {
        hits += 1
        touch(key, entries.get(key) as Entry)
        return known
      }
      const inFlight = pending.get(key)
      if (inFlight !== undefined) {
        hits += 1
        return await inFlight
      }
      misses += 1
      const startedAt = epoch
      const task = (async (): Promise<SourceDigest | undefined> => {
        const value = await compute()
        // 只有「发起时那一代」仍然有效才入账；`clear()` 之后回来的结果**不许**污染新一批。
        if (epoch === startedAt && value !== undefined && value.sha256.length > 0 && Number.isFinite(value.byteLength)) {
          remember(key, value)
        }
        return value
      })()
      pending.set(key, task)
      try {
        return await task
      } finally {
        if (pending.get(key) === task) {
          pending.delete(key)
        }
      }
    },
    remember,
    peek: (key) => entries.get(key)?.digest,
    bytesOf: (key) => entries.get(key)?.bytes,
    clear: (reason) => {
      // 先换代再清表：任何在本轮 clear 之前发起、之后才返回的计算都拿旧代，入账时被上面的闸挡掉。
      epoch += 1
      entries.clear()
      pending.clear()
      retainedBytes = 0
      hits = 0
      misses = 0
      evictions = 0
      clearReason = reason
    },
    stats: () => ({ entries: entries.size, retainedBytes, hits, misses, evictions, ...(clearReason === undefined ? {} : { clearReason }) }),
  }
}

/**
 * 源端口实例 → 缓存。**一次导入一份**：同一个端口对象在导出与 staging 之间共享同一份缓存
 * （这正是「同一附件不重复摘要」能成立的原因），而新的一次导入会拿到新的端口对象。
 *
 * 用 `WeakMap` 而不是 `Map`：即使调用方忘了 `release`，端口被回收时缓存也一起走，
 * 不会变成进程级的隐式全局状态（那是最容易跨导入复用的形态）。
 */
const caches = new WeakMap<object, SourceContentCache>()

export const sourceContentCacheFor = (source: object, limits?: SourceContentCacheLimits): SourceContentCache => {
  const existing = caches.get(source)
  if (existing !== undefined) {
    return existing
  }
  const created = createSourceContentCache(limits)
  caches.set(source, created)
  return created
}

/**
 * 导入结束 / 失败时的释放点。
 *
 * 为什么不只是 `clear()` 还要 `delete`：删掉登记，下一次导入若复用同一个端口对象，
 * 拿到的必然是一份**新的空缓存**（`sourceContentCacheFor` 会重建），而不是上一轮的残留。
 */
export const releaseSourceContentCache = (source: object, reason = 'import-end'): void => {
  const existing = caches.get(source)
  if (existing === undefined) {
    return
  }
  existing.clear(reason)
  caches.delete(source)
}