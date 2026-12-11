import { FilePortError, type ByteStore } from '@jingluo/contracts/files'

export type IdbByteStoreOptions = {
  /** 由调用方注入的 IDBFactory；null/undefined 表示宿主没有 IDB：所有操作报 unavailable */
  factory: IDBFactory | null | undefined
  /** 库名，默认 `chat-demo-files` */
  dbName?: string
}

const STORE = 'files'

/**
 * 基于 IDB 的字节后端：一个对象存储，键是逻辑路径，值是 Uint8Array。
 * 每次操作单独打开/关闭连接（简单且故障可见；代价是每次多一次 open，大文件下可忽略）。
 * 写操作在事务 complete 后才算完成。QuotaExceededError 等归为 unavailable（由 FilePort 适配器分类）。
 */
export const createIdbByteStore = (options: IdbByteStoreOptions): ByteStore => {
  const { factory } = options
  const dbName = options.dbName ?? 'chat-demo-files'
  const open = (target: IDBFactory): Promise<IDBDatabase> =>
    new Promise((resolve, reject) => {
      const request = target.open(dbName, 1)
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains(STORE)) {
          request.result.createObjectStore(STORE)
        }
      }
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
  const withStore = async <T>(
    mode: IDBTransactionMode,
    action: (store: IDBObjectStore) => IDBRequest<T>
  ): Promise<T> => {
    if (!factory) {
      throw new FilePortError('unavailable', 'no IDB available')
    }
    const db = await open(factory)
    try {
      return await new Promise<T>((resolve, reject) => {
        const tx = db.transaction(STORE, mode)
        const request = action(tx.objectStore(STORE))
        tx.oncomplete = () => resolve(request.result)
        tx.onerror = () => reject(tx.error ?? request.error)
        tx.onabort = () => reject(tx.error)
      })
    } finally {
      db.close()
    }
  }
  return {
    get: (path) => withStore<unknown>('readonly', (store) => store.get(path)),
    put: async (path, bytes) => void (await withStore('readwrite', (store) => store.put(bytes, path))),
    delete: async (path) => void (await withStore('readwrite', (store) => store.delete(path))),
    has: async (path) => (await withStore('readonly', (store) => store.count(path))) > 0,
    keys: async () =>
      (await withStore('readonly', (store) => store.getAllKeys())).filter(
        (key): key is string => typeof key === 'string'
      ),
  }
}
