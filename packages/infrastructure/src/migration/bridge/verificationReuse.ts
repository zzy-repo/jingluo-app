/**
 * 读回校验的**批量读取 + 重复摘要消除**基座（`readBack.ts` 的配套模块）。
 *
 * ## 这一份解决的是「重复」而不是「少查」
 *
 * 读回校验原本逐会话、逐原件串行 `await`：几百条会话是几百轮「查会话行 → 查消息 → 查块 →
 * 查附件引用 → 查附件元数据」的往返，几百份原件是几百轮「读字节 → 算 sha256」。
 * 其中确实有一部分是**对同一个物理对象重复做功**（同一条会话被列两次、同一份内容挂在两个
 * 附件 id 下）。本模块只消除这部分：
 *
 *  1. `mapWithConcurrency`：把「一条一条等」换成「有上限的并发」——结果顺序与逐条 await 完全一致，
 *     只是不再空等；错误仍由调用方逐条吞下并计入报告（不会因为一条坏就丢掉整份报告）。
 *  2. {@link planOriginalVerification}：按**可证明的物理身份**给原件分组，同一组只做一次真内容校验。
 *
 * ## 复用的安全边界（**这一节是判据，不是说明**）
 *
 * 只有能证明「两个登记项指向同一个物理对象」时才允许复用观察值：
 *
 *  · **同一 id** —— 一个 id 只指向一份对象，这是定义上的同一，无条件允许；
 *  · **同一内容寻址地址** —— `addressBy === 'content-store'` 且 `sha256` / `byteLength` 相同。
 *    读路径（`repository.readFileObjectBytes`）把原件字节按 **sha256** 定位（对象文件名就是摘要的
 *    投影，见 `content-store.ts` 的 `objectPathOf`），所以两个 id 用同一个 sha256 读，读到的是
 *    **同一个文件**；`byte_length` 进 key 是必须的：读路径会拿登记长度核对实际长度，
 *    两条登记长度不同 ⇒ 其中一条必然读失败，把它们并成一组会把那次失败抹掉。
 *  · **其它一切情况都不复用** —— 尤其是老路径（原件 `bytes` 躺在各自的行里）：两份字节是不是同一份，
 *    只有真读出来比过才知道，「假定相同」正好会放过被换掉的那一份。
 *
 * ## 复用的是**观察值**，不是结论
 *
 * 每个登记项仍按自己那份期望逐项判等（`sha256` + 登记字节数）。所以「同一个物理对象、两条登记期望
 * 不同」时，一条照样能过、另一条照样判失败 —— 复用不会把结论一起搬过去。
 *
 * ## 为什么这样不会漏检（三个条件同时成立才可能复用，缺一条就没有复用）
 *
 *  1. **每个物理对象一定被真读过一次**：`distinct` 每组留一个代表项，代表项走的还是原来的读取
 *     路径（端口读对象文件重算，或本模块对真读出来的字节重算）；登记列只用来**定位**对象。
 *     没有「登记写好了就跳过读取」这条路 —— 那等于拿数据库里的 `sha256` 当证据。
 *  2. **结论不跟着观察值搬**：复用的是「实际读到的摘要 + 实际长度」，每个登记项拿它跟**自己那份
 *     期望**判等。同组两条期望不同时，观察值只满足其中一条，另一条照样判失败
 *     （用例见 `tests/unit/import-perf-readback-verify.test.mjs` 的 [2]）。
 *  3. **分组依据是读路径本身**：只有读路径会把两个 id 解析到**同一个对象文件**时才归一组
 *     （同一 id，或同 `sha256` + 同登记长度且 `addressBy === 'content-store'`）。证明不了 ——
 *     老路径的 `bytes` 行、解析器抛错、表结构不认识 —— 就退回逐条真校验；最坏情况是**慢回原样**，
 *     不是少查一次。
 *
 * ## 底线：数据库里写的 sha256 永远不是判等依据
 *
 * 观察值只有两个来源：端口按摘要真校验过的对象（`loadFileDigest`，由端口负责读对象文件重算），
 * 或本模块调用方对**真实读出的字节**重算的 sha256。登记列只用来**定位**对象，从不用来**判定**对象。
 * 每一个物理对象至少被真校验一次 —— 复用发生在「同一对象第二次被问到」时，不在它还没被验时。
 */
import type { SqlValue } from '../../storage/sqlite/driver.js'

/**
 * 一个附件 id 在读路径上指向的**物理对象**。
 *
 * 由宿主注入的解析器给出（见 {@link PhysicalObjectResolver}）：只有宿主能证明「这个 id 的字节
 * 从哪儿来」——本模块不去猜表结构，拿不到身份就当成「不可复用」。
 */
export type PhysicalObjectIdentity = {
  /** 读路径定位对象用的摘要（内容寻址仓里就是对象文件名）。 */
  readonly sha256: string
  /** 读路径登记的原件字节数（`readFileObjectBytes` 会拿它核对实际长度）。 */
  readonly byteLength: number
  /**
   * 字节怎么被定位：
   *  · `'content-store'`：按 `sha256` 取对象文件（同一摘要 ⇒ 同一物理文件，可跨 id 复用）；
   *  · `'legacy-bytes'`：躺在该行自己的 `bytes` 列里（每行一份，**不可**跨 id 复用）。
   */
  readonly addressBy: 'content-store' | 'legacy-bytes'
  /** 仅诊断用：登记的原件路径。**不参与**复用判定（读路径按 sha 取，不拿它拼路径）。 */
  readonly storagePath?: string
}

/**
 * 批量解析器：一次给一批 id 的物理身份（不在返回映射里 = 给不出证明）。
 *
 * 单批而不是逐条，是为了让宿主能用一条 `WHERE attachment_id IN (…)` 回答 —— 这也是本工作包
 * 「附件引用按批取」的落点。抛错或返回空映射都只表示「没有证明」，不会让校验本身失败。
 */
export type PhysicalObjectResolver = (ids: readonly string[]) => Promise<ReadonlyMap<string, PhysicalObjectIdentity>>

/** 解析器可用的最小查询面（`SqliteDriverPort` / 事务句柄都结构化满足它，便于用例替身）。 */
export type IdentityQueryScope = {
  readonly prepare: (sql: string) => Promise<{
    readonly all: (params?: readonly SqlValue[]) => Promise<readonly Readonly<Record<string, SqlValue>>[]>
  }>
}

/** 一条 `IN (…)` 的绑定上限，与仓储 `loadByKeys` 同一口径（低于 SQLite 的可移植上限）。 */
const IDENTITY_BATCH = 256

/**
 * 真库的物理身份解析器（一条批量查询）。
 *
 * `storage_path` 非空 = 该行已迁到内容寻址仓（读路径按 sha256 取对象，不按这一列拼路径 ——
 * 见 `repository.readFileObjectBytes`），否则字节还在 `bytes` 列里。
 *
 * 查不出来（老 schema 没有这些列 / 表不存在 / 快照只读）一律**返回空映射**：这不是校验失败，
 * 是放弃复用 —— 后面每条原件照旧逐条真读，强度不变、只是没提速。
 */
export const createFileObjectIdentityResolver =
  (scope: IdentityQueryScope): PhysicalObjectResolver =>
  async (ids) => {
    const identities = new Map<string, PhysicalObjectIdentity>()
    const unique: string[] = []
    const seen = new Set<string>()
    for (const id of ids) {
      if (typeof id !== 'string' || id.length === 0 || seen.has(id)) {
        continue
      }
      seen.add(id)
      unique.push(id)
    }
    for (let offset = 0; offset < unique.length; offset += IDENTITY_BATCH) {
      const batch = unique.slice(offset, offset + IDENTITY_BATCH)
      const placeholders = batch.map(() => '?').join(', ')
      let rows: readonly Readonly<Record<string, SqlValue>>[]
      try {
        rows = await (
          await scope.prepare(
            `SELECT attachment_id, storage_path, sha256, byte_length FROM file_objects WHERE attachment_id IN (${placeholders})`,
          )
        ).all(batch)
      } catch {
        return identities
      }
      for (const row of rows) {
        const id = row.attachment_id
        const sha256 = row.sha256
        const byteLength = row.byte_length
        if (typeof id !== 'string' || typeof sha256 !== 'string' || sha256.length === 0 || typeof byteLength !== 'number') {
          continue
        }
        const storagePath = row.storage_path
        const addressBy = typeof storagePath === 'string' && storagePath.length > 0 ? 'content-store' : 'legacy-bytes'
        identities.set(id, {
          sha256,
          byteLength,
          addressBy,
          ...(addressBy === 'content-store' ? { storagePath: storagePath as string } : {}),
        })
      }
    }
    return identities
  }

/**
 * 一次真内容校验的**观察值**（读到了什么，而不是「通过/不通过」）。
 *
 * 复用搬动的是它：同一物理对象第二次被问到时直接拿这份观察值，再按各自期望判等。
 */
export type ObjectObservation =
  /** 真读到了字节 / 真校验过对象，`sha256` 是**实际内容**的摘要。 */
  | { readonly state: 'observed'; readonly sha256: string; readonly byteLength: number; readonly via: 'file-digest' | 'bytes' }
  /** 端口说这份原件不存在（`loadFileBytes` 返回 undefined）。 */
  | { readonly state: 'missing' }
  /** 读路径抛错（已有引用、对象没了之类）：**失败**，不是「没有」。 */
  | { readonly state: 'error'; readonly message: string }

/** 一个待校验的原件在分组里的落位。 */
export type PlannedOriginal<Original> = {
  readonly original: Original
  readonly key: string
}

/** 分组结果：`entries` 与输入同序同长；`distinct` 是每组一个代表（真校验只做这些）。 */
export type OriginalVerificationPlan<Original> = {
  readonly entries: readonly PlannedOriginal<Original>[]
  readonly distinct: readonly PlannedOriginal<Original>[]
  /** 被证明与别人是同一物理对象、因而省掉一次真校验的条目数（可观测性用）。 */
  readonly reused: number
}

/**
 * 一个原件的复用 key。
 *
 * 只有「内容寻址 + 摘要 + 长度」三者齐备才允许跨 id 落到同一个 key；否则退化成 `id:` ——
 * 同一 id 重复出现仍然只验一次（定义上同一），不同 id 一律各验一次。
 */
export const physicalKeyOf = (id: string, identity: PhysicalObjectIdentity | undefined): string => {
  if (
    identity !== undefined &&
    identity.addressBy === 'content-store' &&
    typeof identity.sha256 === 'string' &&
    identity.sha256.length > 0 &&
    typeof identity.byteLength === 'number'
  ) {
    return `object\u001f${identity.sha256}\u001f${identity.byteLength}`
  }
  return `id\u001f${id}`
}

/** 按物理身份给原件分组（顺序保持输入顺序，代表取该组第一条）。 */
export const planOriginalVerification = <Original extends { readonly id: string }>(
  originals: readonly Original[],
  identities: ReadonlyMap<string, PhysicalObjectIdentity>,
): OriginalVerificationPlan<Original> => {
  const entries: PlannedOriginal<Original>[] = []
  const distinct: PlannedOriginal<Original>[] = []
  const seen = new Set<string>()
  for (const original of originals) {
    const key = physicalKeyOf(original.id, identities.get(original.id))
    entries.push({ original, key })
    if (seen.has(key)) {
      continue
    }
    seen.add(key)
    distinct.push({ original, key })
  }
  return { entries, distinct, reused: entries.length - distinct.length }
}

/**
 * 一次 `loadSession` 的结果。
 *
 * 读路径抛错与「没有这条」在这里是**两类**：前者是「说有却读不出来」（必须失败并说明原因），
 * 后者是「确实没有」。两者都不会被当成通过。
 */
export type SessionReadOutcome =
  | { readonly state: 'loaded'; readonly session: unknown }
  | { readonly state: 'missing' }
  | { readonly state: 'error'; readonly message: string }

/** 读回校验可观测性（阶段结束回调，见 `ReadBackVerificationTuning.onMetrics`）。 */
export type ReadBackVerificationMetrics = {
  readonly sessions: {
    readonly expected: number
    /** 真正按读路径读回来的期望条目数（含同一 id 被列多次的那些）。 */
    readonly loaded: number
    /** 去重后实际读了几条（`loadSession` 调用次数）。 */
    readonly distinctReads: number
    readonly readErrors: number
  }
  readonly originals: {
    readonly expected: number
    /** 分组后实际需要真校验的物理对象数。 */
    readonly distinctObjects: number
    /** 真做了内容校验的次数（读字节 / 端口按摘要校验对象）。 */
    readonly verified: number
    /** 被证明同一物理对象而省掉的次数。 */
    readonly reused: number
    readonly unreadable: number
  }
  readonly concurrency: number
  readonly elapsedMs: number
}

/** 可选的提速参数（**全部可选**：不传就是「并发 4 + 只用同一 id 复用」，行为不变、强度不降）。 */
export type ReadBackVerificationTuning = {
  /** 同时进行的读回调用数，默认 {@link DEFAULT_READBACK_CONCURRENCY}；上限 {@link MAX_READBACK_CONCURRENCY}。 */
  readonly concurrency?: number
  /** 物理身份解析器（批量）。不给 = 只做「同一 id 一次」这一条定义上成立的复用。 */
  readonly physicalObjectOf?: PhysicalObjectResolver
  /** 阶段结束回调（已校验对象数 / 复用量 / 耗时）。抛错只会被吞掉，不会影响报告。 */
  readonly onMetrics?: (metrics: ReadBackVerificationMetrics) => void
  /** 会话逐条读回进度回调（仅供 UI 进度条展示，抛错不影响报告）。 */
  readonly onSessionProgress?: (processedSessions: number, totalSessions: number) => void
  /** 附件原件逐份核对进度回调（仅供 UI 进度条展示，抛错不影响报告）。 */
  readonly onOriginalProgress?: (processedOriginals: number, totalOriginals: number) => void
}

export const DEFAULT_READBACK_CONCURRENCY = 4
export const MAX_READBACK_CONCURRENCY = 16

/** 收敛并发度：非数 / 0 / 负数 → 1，超上限 → 上限。 */
export const normalizeReadBackConcurrency = (value: number | undefined): number => {
  if (value === undefined || !Number.isFinite(value)) {
    return DEFAULT_READBACK_CONCURRENCY
  }
  const rounded = Math.trunc(value)
  if (rounded < 1) {
    return 1
  }
  return rounded > MAX_READBACK_CONCURRENCY ? MAX_READBACK_CONCURRENCY : rounded
}

/**
 * 有上限的并发 map：**结果顺序与输入顺序一致**（读回报告的失败清单顺序不能变）。
 *
 * 为什么要有上限而不是 `Promise.all`：会话对象可能很大，几百条同时 hydrate 会把内存打满；
 * 真机的 SQLite 连接也只有一条，并发开太大只是把排队搬到 JS 里，还多占内存。
 */
export const mapWithConcurrency = async <Item, Result>(
  items: readonly Item[],
  concurrency: number,
  work: (item: Item, index: number) => Promise<Result>,
): Promise<Result[]> => {
  const results = new Array<Result>(items.length)
  const limit = Math.max(1, Math.min(normalizeReadBackConcurrency(concurrency), items.length))
  if (items.length === 0) {
    return results
  }
  let cursor = 0
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = cursor
      if (index >= items.length) {
        return
      }
      cursor += 1
      // `items` 是稠密数组（调用方给的都是 `[...new Set(…)]` / 期望列表），下标访问不会取空。
      results[index] = await work(items[index], index)
    }
  }
  await Promise.all(Array.from({ length: limit }, () => worker()))
  return results
}

/** 错误 → 一句话（读失败的说明里要能看见原因，而不是「失败」两个字）。 */
export const messageOfError = (error: unknown): string => {
  if (error instanceof Error) {
    return error.message
  }
  return String(error)
}