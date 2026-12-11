// 用真 IndexedDB（fake-indexeddb 的 IDBFactory）建一个「旧库」并灌数据 —— bridge 迁移用例（w13-01 / w14-08 / …）共用。
// 原先 w14-08 抄了 w13-01 的整段建库/灌数据（check:test-duplication R1：基线外 ≥20 行逐字重复），抽到这里。
// 结构由调用方决定：`stores`（每项 { name, keyPath, indexes? }）、`indexes`（建完 store 之后补建的 { store, name, keyPath }，
// 例如 v15 才有的 `branchOf.sessionId` 索引）。没有对应数据的 store 保持为空（v13 以前的旧库就是这样）。

/**
 * @param {{ factory: IDBFactory, dbName: string, version: number, stores: Array<{name: string, keyPath: string, indexes?: Array<{name: string, keyPath: string, multiEntry?: boolean}>}>,
 *   indexes?: Array<{store: string, name: string, keyPath: string}>, data?: Record<string, unknown[]> }} options
 */
export const seedLegacyIdb = async ({ factory, dbName, version, stores, indexes = [], data }) => {
  const db = await new Promise((resolve, reject) => {
    const request = factory.open(dbName, version)
    request.onupgradeneeded = () => {
      for (const store of stores) {
        const handle = request.result.objectStoreNames.contains(store.name)
          ? request.transaction.objectStore(store.name)
          : request.result.createObjectStore(store.name, { keyPath: store.keyPath })
        for (const index of store.indexes ?? []) {
          if (!handle.indexNames.contains(index.name)) {
            handle.createIndex(index.name, index.keyPath, index.multiEntry ? { multiEntry: true } : undefined)
          }
        }
      }
      for (const index of indexes) {
        const handle = request.transaction.objectStore(index.store)
        if (!handle.indexNames.contains(index.name)) {
          handle.createIndex(index.name, index.keyPath)
        }
      }
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
  for (const store of stores) {
    const rows = (data ?? {})[store.name] ?? []
    if (rows.length === 0) {
      continue
    }
    await new Promise((resolve, reject) => {
      const tx = db.transaction(store.name, 'readwrite')
      for (const row of rows) {
        tx.objectStore(store.name).put(row)
      }
      tx.oncomplete = () => resolve(undefined)
      tx.onerror = () => reject(tx.error)
    })
  }
  db.close()
}
