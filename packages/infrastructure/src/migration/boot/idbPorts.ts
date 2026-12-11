/**
 * P3-b：IndexedDB 版的源/目标端口实现（`IDBFactory` 注入，不直接碰全局 `indexedDB`）。
 *
 * 为什么注入：03 架构 D02 要求时间/存储等环境能力经端口；同时这让我们能在单测里用
 * `fake-indexeddb` 提供的 factory 跑**真 IDB 语义**（事务、keyPath、版本升级）的升级演练，
 * 而不需要在 src 里 import fake-indexeddb，也不需要真机。
 *
 * 边界：fake-indexeddb 不是真机 IDB —— 强杀进程 / 掉电 / 磁盘满在它上面**不可**证明，
 * 这三类在本 WP 的演练矩阵里只能记 EMU（模拟）或 NOT_RUN，不能记 PASS。
 *
 * 注意本文件同样没有 clear/deleteStore：迁移失败不允许靠清空目标库重来。
 */
import type { SourcePort, StorageWitness, TargetPort } from './ports.js'

/** v15 目标 schema（本 WP 只声明确实会用到的 store；与 v12 的差别是多了结果见证 `meta`）。 */
export const DEFAULT_V15_STORES: readonly { name: string; keyPath: string }[] = [
  { name: 'sessions', keyPath: 'id' },
  { name: 'sessionSummaries', keyPath: 'id' },
  { name: 'files', keyPath: 'id' },
  { name: 'appAssets', keyPath: 'key' },
  { name: 'meta', keyPath: 'key' },
]

const request = <T>(req: IDBRequest<T>): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    req.onsuccess = () => {
      resolve(req.result)
    }
    req.onerror = () => {
      reject(req.error ?? new Error('IndexedDB 请求失败'))
    }
  })

const openDatabase = (
  factory: IDBFactory,
  name: string,
  version?: number,
  onUpgrade?: (db: IDBDatabase, tx: IDBTransaction | null) => void,
): Promise<IDBDatabase> =>
  new Promise<IDBDatabase>((resolve, reject) => {
    const req = version === undefined ? factory.open(name) : factory.open(name, version)
    req.onupgradeneeded = () => {
      onUpgrade?.(req.result, req.transaction)
    }
    req.onsuccess = () => {
      resolve(req.result)
    }
    req.onerror = () => {
      reject(req.error ?? new Error(`打不开 IndexedDB：${name}`))
    }
    req.onblocked = () => {
      reject(new Error(`IndexedDB 被其它连接阻塞：${name}`))
    }
  })

const transaction = (db: IDBDatabase, store: string, mode: IDBTransactionMode): IDBObjectStore =>
  db.transaction(store, mode).objectStore(store)

/** 库是否存在。`IDBFactory.databases()` 不可用时返回 `undefined`（未知），由调用方决定怎么处理。 */
export const databaseExists = async (factory: IDBFactory, name: string): Promise<boolean | undefined> => {
  if (typeof factory.databases !== 'function') {
    return undefined
  }
  const list = await factory.databases()
  return list.some((entry) => entry.name === name)
}

/** 源端口：只读打开旧库（v12–v15）。库不在就直接失败，绝不顺手创建一个空库。 */
export const createIdbSourcePort = (options: { factory: IDBFactory; dbName: string }): SourcePort => {
  let db: IDBDatabase | undefined
  const open = async (): Promise<IDBDatabase> => {
    if (db) {
      return db
    }
    const exists = await databaseExists(options.factory, options.dbName)
    if (exists === false) {
      throw new Error(`旧库不存在：${options.dbName}`)
    }
    db = await openDatabase(options.factory, options.dbName)
    return db
  }
  return {
    version: async () => (await open()).version,
    storeNames: async () => [...(await open()).objectStoreNames],
    count: async (store) => request(transaction(await open(), store, 'readonly').count()),
    readAll: async (store) => (await request(transaction(await open(), store, 'readonly').getAll())) as Record<string, unknown>[],
    close: async () => {
      db?.close()
      db = undefined
    },
  }
}

/**
 * 目标端口：以固定版本打开 v15 库，缺 store 就建（只在建库/升版时），
 * 之后 `ensureStore` 只做**存在性断言** —— 源里多出一个 v15 没有的 store 应当失败，而不是现场造一个。
 */
export const createIdbTargetPort = (options: {
  factory: IDBFactory
  dbName: string
  version: number
  stores?: readonly { name: string; keyPath: string }[]
}): TargetPort => {
  const stores = options.stores ?? DEFAULT_V15_STORES
  let db: IDBDatabase | undefined
  const open = async (): Promise<IDBDatabase> => {
    if (db) {
      return db
    }
    db = await openDatabase(options.factory, options.dbName, options.version, (upgrading) => {
      for (const store of stores) {
        if (!upgrading.objectStoreNames.contains(store.name)) {
          upgrading.createObjectStore(store.name, { keyPath: store.keyPath })
        }
      }
    })
    return db
  }
  const readMetaValue = async (key: string): Promise<string | undefined> => {
    const handle = await open()
    if (!handle.objectStoreNames.contains('meta')) {
      return undefined
    }
    const row = (await request(transaction(handle, 'meta', 'readonly').get(key))) as { value?: unknown } | undefined
    return row === undefined || row.value === undefined ? undefined : String(row.value)
  }
  return {
    ensureStore: async (name) => {
      const handle = await open()
      if (!handle.objectStoreNames.contains(name)) {
        throw new Error(`目标库 v${options.version} 没有 store：${name}（迁移不得现场造 schema）`)
      }
    },
    writeAll: async (name, rows) => {
      const handle = await open()
      const tx = handle.transaction(name, 'readwrite')
      const store = tx.objectStore(name)
      for (const row of rows) {
        store.put(row)
      }
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => {
          resolve()
        }
        tx.onerror = () => {
          reject(tx.error ?? new Error(`写 ${name} 失败`))
        }
        tx.onabort = () => {
          reject(tx.error ?? new Error(`写 ${name} 被中止`))
        }
      })
    },
    count: async (name) => request(transaction(await open(), name, 'readonly').count()),
    readIds: async (name) => {
      const rows = (await request(transaction(await open(), name, 'readonly').getAll())) as Record<string, unknown>[]
      return rows.map((row) => String(row.id ?? row.key ?? ''))
    },
    witness: async (): Promise<StorageWitness> => {
      const exists = await databaseExists(options.factory, options.dbName)
      if (exists === false) {
        return { absent: true }
      }
      try {
        const committedAt = await readMetaValue('committed_at')
        const migratedFrom = await readMetaValue('migrated_from')
        const handle = await open()
        const hasData = handle.objectStoreNames.contains('sessions')
          ? (await request(transaction(handle, 'sessions', 'readonly').count())) > 0
          : false
        return {
          ...(committedAt === undefined ? {} : { committedAt }),
          ...(migratedFrom === undefined ? {} : { migratedFrom }),
          hasData,
        }
      } catch (error) {
        // 库在但打不开/读不了 ≠ 没有 committed：如实上报 unavailable，由状态机拒启动。
        return {
          unavailable: true,
          unavailableReason: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
        }
      }
    },
    markCommitted: async (input) => {
      const handle = await open()
      const tx = handle.transaction('meta', 'readwrite')
      const store = tx.objectStore('meta')
      store.put({ key: 'committed_at', value: String(input.at) })
      store.put({ key: 'migrated_from', value: String(input.fromVersion) })
      store.put({ key: 'schema_version', value: String(input.toVersion) })
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => {
          resolve()
        }
        tx.onerror = () => {
          reject(tx.error ?? new Error('写 meta 失败'))
        }
        tx.onabort = () => {
          reject(tx.error ?? new Error('写 meta 被中止'))
        }
      })
    },
    close: async () => {
      db?.close()
      db = undefined
    },
  }
}
