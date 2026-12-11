/**
 * C 工作包：**有界、保序**的异步流水线（读取 → 解析 → 摘要 的重叠执行）。
 *
 * 为什么需要它：导入大包时，`读取（readAll / readOriginal / hashFile）` 与 `摘要（sha256）`
 * 是两段互不依赖的等待 —— 前一段在等 IO / 解码，后一段在算 CPU。串行执行时这两段永远在互相等。
 * 把「下一个」提前发出去，吞吐就能重叠起来，而**输出顺序不变**（每个结果按输入下标产出）。
 *
 * 三条口径（缺一条就会变成新的正确性缺口或内存缺口）：
 *  1. **保序**：`yield` / 返回的顺序与输入下标严格一致。桥接的产物（`stores` / `binaries` /
 *     staging 行）顺序参与规范化哈希与对账，错序等于换了口径。实现方式是「先发后取」的窗口：
 *     窗口里是 `[i, i+1, …]` 的 promise，消费端永远按 `i` 取，所以重排不可能发生。
 *  2. **有界**：同时在飞的任务数不超过 `limit`。并发度越大，峰值内存越高（每个在飞任务都可能
 *     攥着一份 Blob 字节或一整张旧表），所以默认保守（见 `DEFAULT_IMPORT_CONCURRENCY`）。
 *  3. **失败只在其本位抛出**：第 `i` 个任务失败时，`i` 之前已产出的结果照常交付，`i` 处抛错；
 *     `i` 之后已经发出去的任务结果被丢弃（它们的拒绝**不会**变成 unhandledRejection —— 这里
 *     给每个 promise 挂了空拒绝处理器，只在本位 `await` 时重新抛出）。
 *
 * 不引入取消语义：端口层（`LegacySourcePort` / `StagingTx`）没有 AbortSignal，能做的只有
 * 「不再发新的」；在飞的那 `limit - 1` 个仍会跑完。这一点是刻意的 —— 假装能取消而实际不能，
 * 比诚实地承认「窗口内会白跑」更容易在失败路径上留下半截状态。
 */

/** 导入默认并发度。**保守的 2**：稳态峰值只多一份在飞负载（一张表 / 一份原件），
 *  而「读」与「摘要」已经能重叠起来；大包再往上调是收益递减、内存线性上升。 */
export const DEFAULT_IMPORT_CONCURRENCY = 2

/** 允许的并发度上限。再往上调，峰值内存（`limit` 份在飞字节）在旧手机上先出事。 */
export const MAX_IMPORT_CONCURRENCY = 8

/**
 * 并发度解析：非整数 / < 1 / > 上限一律夹到闭区间内。
 *
 * 为什么不抛错：并发度是**性能旋钮**，不是数据口径。一个写错的旋钮不应该让用户的迁移失败，
 * 但也不能悄悄跑出比现场预期更大的内存峰值 —— 夹紧是唯一两头都不吃亏的处理。
 */
export const resolveConcurrency = (value: number | undefined, fallback: number): number => {
  const wanted = value === undefined ? fallback : value
  if (!Number.isFinite(wanted)) {
    return fallback
  }
  const floored = Math.floor(wanted)
  if (floored < 1) {
    return 1
  }
  return floored > MAX_IMPORT_CONCURRENCY ? MAX_IMPORT_CONCURRENCY : floored
}

/**
 * 按输入顺序产出 `worker` 的结果，同时在飞的任务数不超过 `limit`。
 *
 * 消费端 `for await` 拿到第 `i` 个值时，第 `i+1 … i+limit-1` 个已经在跑 —— 这就是重叠。
 * 提前 `break` / 抛错时，窗口内剩下的任务不会再被等待（但也不会被取消，见文件头第 3 条）。
 */
export async function* prefetchOrdered<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): AsyncGenerator<R, void, undefined> {
  if (!Number.isInteger(limit) || limit < 1) {
    throw new Error(`prefetchOrdered: limit 必须是正整数，收到 ${String(limit)}`)
  }
  const inFlight: Promise<R>[] = []
  let next = 0
  const start = (): void => {
    const index = next
    next += 1
    const task = worker(items[index], index)
    // 先挂一个空拒绝处理器：窗口内的任务不会在自己本位之外变成 unhandledRejection。
    // 真正的失败仍在本位 `await inFlight.shift()` 处抛出（顺序语义不变）。
    task.then(undefined, () => undefined)
    inFlight.push(task)
  }
  /**
   * 补位只在消费端**吃下一个值之后**发生（调用点在 `yield` 后面），这是「`limit: 1` = 全串行」
   * 能成立的前提：若在 `yield` 之前补位，消费端还在处理第 `i` 个值时第 `i+1` 个已经在飞，
   * 峰值就成了 `limit + 1` 份负载，内存上界当场失效。
   */
  const refill = (): void => {
    while (next < items.length && inFlight.length < limit) {
      start()
    }
  }
  try {
    refill()
    while (inFlight.length > 0) {
      const head = inFlight.shift() as Promise<R>
      const value = await head
      yield value
      refill()
    }
  } finally {
    /**
     * 异常 / 提前 `break` / 消费端 `return()` 时把窗口里的引用放掉。
     *
     * 任务本身取消不了（见文件头第 3 条：端口层没有 AbortSignal），但**指向它们的 promise 数组
     * 必须清空** —— 否则消费端已经退出，这个生成器对象还攥着每一份在飞结果（大包里是 Blob 字节
     * 或整张旧表）直到 GC。挂过的空拒绝处理器保证清空不会变成 unhandledRejection。
     */
    inFlight.length = 0
  }
}

/** `prefetchOrdered` 的收集形态：顺序与输入一致，窗口语义完全相同。 */
export const mapOrdered = async <T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> => {
  const out: R[] = []
  for await (const value of prefetchOrdered(items, limit, worker)) {
    out.push(value)
  }
  return out
}