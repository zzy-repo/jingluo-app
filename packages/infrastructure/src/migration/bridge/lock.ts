/**
 * C 线：迁移入口的**互斥**。
 *
 * ## 为什么必须串行化，而不是「先查标记、再决定跑不跑」
 *
 * 迁移会往主库里插入/更新成千上万行。两条任务是同一个入口、同一个 staging 时，
 * 判重（`merge`）在两个进程里各读到「目标库还没有这条」，然后两份写入**都**执行：
 * 结果不是「重复插入」那么温和 —— 其中一份会在另一份写完之后按主键 upsert，
 * 把对方刚写好的行覆盖成自己那一版（`created_at`、`updated_at`、附件 `file_objects` 的行全部错位）。
 * 判重读的是「写之前的现状」，所以**只有把「读现状 + 写入」整体放进同一把锁里才成立**。
 *
 * ## 为什么是队列而不是「拿不到就返回 busy」
 *
 * 「启动时迁一次」「用户点重试」「后台补迁」是这个入口的三个调用方。
 * 后到的调用方如果直接失败，就要由上层负责重试，而上层（启动流程）没有重试的位置 ——
 * 于是表现成「用户点了重试，什么也没发生」。所以这里排队：第二个调用等第一个做完，
 * 然后**重新走一遍判定**，此时目标库已提交，它会得到 `already-migrated`（幂等，不重复导入）。
 *
 * ## 为什么锁在进程内
 *
 * 真机上迁移入口只在一个进程里（宿主自身）；跨进程的文件锁需要平台能力，
 * 属于宿主装配的事（`MigrationLockPort` 可以换成基于文件的实现）。
 * 这里给出的是**默认实现**，并且明确它只能护住单进程内的并发。
 */

/** 互斥端口：`acquire` 返回释放函数；释放必须幂等（`finally` 里调用）。 */
export type MigrationLockPort = {
  readonly acquire: () => Promise<() => void>
}

export type SerialMigrationLock = MigrationLockPort & {
  /** 当前排队（含持有者）的数量，排障与用例用。 */
  readonly pending: () => number
  /** 是否有人正持有。 */
  readonly held: () => boolean
}

/**
 * 公平队列（先到先得）。
 *
 * 实现要点：每个申请者挂在上一个申请者的 Promise 尾巴上，`acquire` 等自己的前一位交棒。
 * 不看 `held` 布尔量再决定跑不跑 —— 那是「检查后使用」的竞态：两个调用同时读到 `held === false`，
 * 两个都往下走。这里没有那个分支，交棒顺序由 Promise 链本身保证。
 */
export const createSerialMigrationLock = (): SerialMigrationLock => {
  let tail: Promise<void> = Promise.resolve()
  let queue = 0
  let holders = 0

  return {
    pending: () => queue,
    held: () => holders > 0,
    acquire: async () => {
      queue += 1
      let handOver: () => void = () => {}
      const mine = new Promise<void>((resolve) => {
        handOver = resolve
      })
      const previous = tail
      tail = previous.then(() => mine)
      try {
        await previous
      } finally {
        queue -= 1
      }
      holders += 1
      let released = false
      return () => {
        if (released) {
          return
        }
        released = true
        holders -= 1
        handOver()
      }
    },
  }
}

/** 在锁里跑一段活；**出任何错都必须交棒**，否则后续迁移会永久卡住。 */
export const runExclusive = async <T>(lock: MigrationLockPort, work: () => Promise<T>): Promise<T> => {
  const release = await lock.acquire()
  try {
    return await work()
  } finally {
    release()
  }
}
