/**
 * 同步键值存储（`StorageLike`）的**最小实现**。
 *
 * 为什么在壳里自己写一份而不是直接用 `localStorage`：本包不许 import 宿主全局，
 * 而「公告已读 id」「更新渠道」这两处只需要 getItem / setItem / removeItem 三个动作。
 * 于是这里给一个纯内存实现（可选初值），由装配入口决定背后接什么
 * （真机：SecureStore 之外的普通键值文件；Web：localStorage）。
 *
 * 口径：**存不进去要抛**（不静默），读不到返回 `null`（= 没有这个键，不等于空串）。
 */
export type StorageLike = {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

export const createMemoryStorage = (seed: Readonly<Record<string, string>> = {}): StorageLike => {
  const entries = new Map<string, string>(Object.entries(seed))
  return {
    getItem: (key) => {
      const value = entries.get(key)
      return value === undefined ? null : value
    },
    setItem: (key, value) => {
      if (typeof value !== 'string') {
        throw new TypeError(`StorageLike.setItem：${key} 只接受字符串`)
      }
      entries.set(key, value)
    },
    removeItem: (key) => {
      entries.delete(key)
    },
  }
}

/** 持久层最小面：`SettingsStorePort`（`settings` 表）结构上满足它。 */
export type AsyncKvLike = {
  read(key: string): Promise<string | null>
  write(key: string, value: string): Promise<void>
  erase(key: string): Promise<void>
}

export type WriteThroughStorage = StorageLike & {
  /** 等所有已排队的落盘完成（测试 / 退出前用）。落盘失败会在这里抛出。 */
  flush(): Promise<void>
}

/** 宿主 Web Storage 的形状（由调用方注入，本文件不取全局）。 */
export type HostStorageArea = {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

/**
 * 直接落在宿主 Web Storage（浏览器 = `localStorage`）上的 `StorageLike`。
 *
 * 为什么需要这一条（Issue #116 第 3 项）：Web 构建的 SQLite 驱动是**内存实现**
 * （`app/_layout.tsx` 的 `createWebHostPorts()`：expo-sqlite 的 web 实现在浏览器里打不开库），
 * 而公告已读账 / 门禁账缺省走 `settings` 表 —— 于是「关闭公告 → 刷新 → 弹窗原样回来」，
 * 已读状态在浏览器里**永远落不了盘**。真机（Android/iOS）继续走 `settings` 表，不受影响。
 *
 * 口径与 `createMemoryStorage` 一致：`setItem` 非字符串要抛（不静默）；读不到返回 `null`。
 * `storage` 为 `null`（宿主没有 Web Storage）时返回 `null`，由调用方回落到 `settings` 表。
 */
export const createHostStorage = (storage: HostStorageArea | null | undefined): StorageLike | null => {
  if (!storage || typeof storage.getItem !== 'function' || typeof storage.setItem !== 'function') {
    return null
  }
  return {
    getItem: (key) => storage.getItem(key),
    setItem: (key, value) => {
      if (typeof value !== 'string') {
        throw new TypeError(`StorageLike.setItem：${key} 只接受字符串`)
      }
      storage.setItem(key, value)
    },
    removeItem: (key) => {
      storage.removeItem(key)
    },
  }
}

/**
 * 同步 `StorageLike` ← 异步持久层：**启动时把 `keys` 预读进内存**，之后读走内存、写同步进内存并串行落盘。
 *
 * 为什么这样：公告已读账的端口合同是同步的（`AnnouncementReadStore.read/write`），
 * 而 SQLite / SecureStore 都是异步的。冷启动先 `await` 预读一次，运行期读写就不再有异步缝。
 *
 * 口径：
 *   · 预读失败直接抛（装配失败比「悄悄当没读过」好：后者会让已读红点全部复活）；
 *   · 落盘失败不吞：记下错误，**下一次 `setItem` / `removeItem` / `flush` 抛出**（存不进去要抛）；
 *   · 只认预读时声明的 `keys`，别的键读写都落内存但**不持久**（防止这层变成第二个任意键值库）。
 */
export const createWriteThroughStorage = async (
  kv: AsyncKvLike,
  keys: readonly string[],
): Promise<WriteThroughStorage> => {
  const allowed = new Set(keys)
  const entries = new Map<string, string>()
  for (const key of keys) {
    const value = await kv.read(key)
    if (value !== null) {
      entries.set(key, value)
    }
  }
  let chain: Promise<void> = Promise.resolve()
  let pendingError: unknown = null
  const enqueue = (job: () => Promise<void>): void => {
    chain = chain.then(job).catch((error: unknown) => {
      pendingError = error
    })
  }
  const throwPending = (): void => {
    if (pendingError !== null) {
      const error = pendingError
      pendingError = null
      throw error instanceof Error ? error : new Error('StorageLike：上一次落盘失败')
    }
  }
  return {
    getItem: (key) => {
      const value = entries.get(key)
      return value === undefined ? null : value
    },
    setItem: (key, value) => {
      throwPending()
      if (typeof value !== 'string') {
        throw new TypeError(`StorageLike.setItem：${key} 只接受字符串`)
      }
      entries.set(key, value)
      if (allowed.has(key)) {
        enqueue(() => kv.write(key, value))
      }
    },
    removeItem: (key) => {
      throwPending()
      entries.delete(key)
      if (allowed.has(key)) {
        enqueue(() => kv.erase(key))
      }
    },
    flush: async () => {
      await chain
      throwPending()
    },
  }
}
