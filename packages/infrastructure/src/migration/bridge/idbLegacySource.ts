/**
 * W8-12：IndexedDB 版旧库读端（`IDBFactory` 注入，不碰全局 `indexedDB`）。
 *
 * 为什么注入 factory：08 §5.2 要求「在受控 WebView 里用原 origin 访问旧 IDB」——
 * 真实接线时由壳把 `window.indexedDB` 传进来；单测里传 `fake-indexeddb` 的 factory，
 * 于是同一份读端代码能跑「真 IDB 语义」（事务、keyPath、版本升级）。
 *
 * 三条安全口径：
 *  1. **不创建库**。打开前先查 `databases()`；查不到就说「不知道」，不猜、不打开 ——
 *     `factory.open(name)` 在不存在的库上会**建一个空库**，那正好会把「旧数据不见了」
 *     伪装成「旧数据是空的」。
 *  2. **只读**。本文件没有任何写/删请求（连 `readwrite` 事务都不建）。
 *  3. **打不开就是打不开**。被其它连接阻塞（`onblocked`）直接报错，不重试、不等待。
 */
import { originalBytes } from './bytes.js'
import { BridgeRefusedError } from './errors.js'
import type { LegacySourcePort } from './ports.js'
import type { LegacyRow } from './types.js'

const request = <T>(req: IDBRequest<T>): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    req.onsuccess = () => {
      resolve(req.result)
    }
    req.onerror = () => {
      reject(req.error ?? new Error('IndexedDB 请求失败'))
    }
  })

const openExisting = (factory: IDBFactory, dbName: string): Promise<IDBDatabase> =>
  new Promise<IDBDatabase>((resolve, reject) => {
    // 不传 version：读到的是壳里当前的 schema 版本（v12–v15 由导出器的白名单判定）。
    const req = factory.open(dbName)
    req.onupgradeneeded = () => {
      // 走到这里说明库其实不存在（onupgradeneeded 只在建库时触发）。
      req.transaction?.abort()
      reject(new BridgeRefusedError('legacy-unavailable', `旧库 ${dbName} 不存在：打开动作会新建空库，拒绝继续`))
    }
    req.onsuccess = () => {
      resolve(req.result)
    }
    req.onerror = () => {
      reject(req.error ?? new Error(`打不开旧库：${dbName}`))
    }
    req.onblocked = () => {
      reject(new Error(`旧库 ${dbName} 被其它连接阻塞（旧壳可能还在运行）`))
    }
  })

const existsOf = async (factory: IDBFactory, dbName: string): Promise<boolean> => {
  if (typeof factory.databases !== 'function') {
    throw new BridgeRefusedError(
      'legacy-unavailable',
      '当前环境不支持 IDBFactory.databases()：无法确认旧库是否存在，拒绝打开（避免新建空库冒充旧库）',
    )
  }
  const list = await factory.databases()
  return list.some((entry) => entry.name === dbName)
}

/**
 * 建立旧库读端。库不存在时**第一次调用就抛错**（而不是返回空快照）：
 * 空快照会让「迁移成功、数据为零」看起来像正常结果。
 */
export const createIdbLegacySource = (options: {
  readonly factory: IDBFactory
  readonly dbName: string
}): LegacySourcePort => {
  let db: IDBDatabase | undefined

  const open = async (): Promise<IDBDatabase> => {
    if (db !== undefined) {
      return db
    }
    if (!(await existsOf(options.factory, options.dbName))) {
      throw new BridgeRefusedError('legacy-unavailable', `旧库 ${options.dbName} 不存在（不会顺手建一个空库）`)
    }
    db = await openExisting(options.factory, options.dbName)
    return db
  }

  return {
    version: async () => (await open()).version,
    storeNames: async () => [...(await open()).objectStoreNames],
    readAll: async (store) => {
      const handle = await open()
      if (!handle.objectStoreNames.contains(store)) {
        throw new BridgeRefusedError('missing-required-store', `旧库没有 object store：${store}`)
      }
      const rows = await request<unknown[]>(handle.transaction(store, 'readonly').objectStore(store).getAll())
      return rows.filter((row): row is LegacyRow => typeof row === 'object' && row !== null) as LegacyRow[]
    },
    readOriginal: async (fileId) => {
      const handle = await open()
      if (!handle.objectStoreNames.contains('files')) {
        return undefined
      }
      const row = await request<unknown>(handle.transaction('files', 'readonly').objectStore('files').get(fileId))
      if (typeof row !== 'object' || row === null) {
        return undefined
      }
      return originalBytes((row as LegacyRow).blob)
    },
    close: async () => {
      db?.close()
      db = undefined
    },
  }
}
