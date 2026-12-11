/**
 * Web 侧 B 类派生存储：`session_compactions` 的 IndexedDB 实现（与 SQLite 版**同端口同语义**）。
 *
 * 为什么不 import `'idb'`：`scripts/check-mono-boundaries.mjs` 的 `PLATFORM_ISOLATION` 把 `idb`
 * 逐文件钉在 `storage/idb/idbSessionRepository.ts` 与 `filesystem/idb.ts` 两处（同一文件里同时
 * 做「建库 + 连接 + 仓储」，就是为了不出现第二处 import）。本切片不改门禁，所以这里只用
 * **原生 IndexedDB API**（`IDBFactory` 可注入），零第三方依赖；`fake-indexeddb` 能在 Node 单测里
 * 直接跑同一份实现。
 *
 * 语义与 SQLite 版一致的三件事（合同用例 `c2-compaction-store-contract.test.mjs` 三端同一套断言）：
 *   · 每行强制 `scope_id`，实例与账号作用域一对一绑定，入参 scope 不一致抛 `cross-scope`；
 *   · 同一 `sessionId` 名下出现别的 scope 的行 → 抛 `cross-scope`（**抛错而不是过滤**）；
 *   · `listBySession` 只回 `status='ready'` 的纪元；`markSuperseded` 只改状态不删行；
 *     `dropBySession` 只删本作用域这一会话的行并返回实际条数；`deleteEpochs` 只删给定 epoch
 *     并返回**真的删掉的**条数（IDB 的 `delete` 对不存在的键不报错也不回条数，所以先从索引取行）。
 *
 * 与 SQLite 版的差异（都是「没有外键」的直接后果，装配层必须知道）：
 *   · IndexedDB 没有 `ON DELETE CASCADE`：删会话的清理由装配层在删除链路里显式调 `dropBySession`
 *     （SQLite 侧由 `session_id` 外键自动完成）；
 *   · 没有 CHECK 约束：行合法性由 `epochOfRow` 的严格校验兜住（写路径 `compactionRowOf` 已校验）。
 *
 * 行形状完全复用 `storage/compaction/shared.ts`：JSON 列依旧是字符串，键名与 SQLite 的列名逐字相同，
 * 所以「同一份数据在两端读出来的对象」是同一个形状。
 */
import type { CompactionEpoch } from '@jingluo/contracts/context'

import {
  CompactionStoreError,
  assertBoundScope,
  assertEpochsInScope,
  compactionRowOf,
  epochOfRow,
  readyEpochs,
  requireScopeId,
  selectEvictableEpochIds,
  type CompactionRow,
  type CompactionStore,
} from '../compaction/shared.js'

/** 库名（与聊天主库 `chat-demo` 分开：派生缓存可以整库丢弃重算，不该跟原文同生共死）。 */
export const IDB_COMPACTION_DB_NAME = 'jingluo-compaction'

/** 对象存储名（与 SQLite 表名逐字相同，便于两边对照排错）。 */
export const IDB_COMPACTION_STORE_NAME = 'session_compactions'

/** 库结构版本：新增/调整 store 与索引时 +1（`onupgradeneeded` 里只建结构、不搬数据）。 */
export const IDB_COMPACTION_DB_VERSION = 1

/**
 * 索引名 → keyPath。与 SQLite 侧的四条索引一一对应：
 *   · `by_scope` ← `idx_session_compactions_scope`；
 *   · `by_session` ← `idx_session_compactions_session`（复合，装配时按 (scope, session) 取整批）；
 *   · `by_session_id` ← `idx_session_compactions_session_only`（**单列**）：跨作用域串号检测要按
 *     sessionId 单独把同名的行全取回来再做作用域断言，复合索引的前缀用不上，两端都必须单开一条；
 *   · `by_branch_path_hash` ← `idx_session_compactions_branch`。
 */
export const IDB_COMPACTION_INDEXES = {
  scope: 'by_scope',
  session: 'by_session',
  sessionId: 'by_session_id',
  branchPathHash: 'by_branch_path_hash',
} as const

/** 主键：三段复合，与 SQLite 的 `PRIMARY KEY (scope_id, session_id, epoch_id)` 同口径。 */
const KEY_PATH: readonly string[] = ['scope_id', 'session_id', 'epoch_id']

/**
 * 「这一行的 epoch_id 在目标清单里吗」。
 * 行上的落盘值是 `CompactionRowValue`（string | number），而 epoch id 恒为 string —— 先判类型再查集合，
 * 既让类型收窄成立，也不会把「一个数字 5」错当成 id `'5'` 命中。
 */
const isWantedEpochId = (row: CompactionRow, wanted: ReadonlySet<string>): boolean =>
  typeof row.epoch_id === 'string' && wanted.has(row.epoch_id)

export type IdbCompactionStoreOptions = {
  /** 当前账号作用域。空串/缺省直接抛 `scope-required`。 */
  readonly scopeId: string
  /** 库名（默认 `jingluo-compaction`）；用例传独立库名以隔离。 */
  readonly dbName?: string
  /** 对象存储名（默认 `session_compactions`）。 */
  readonly storeName?: string
  /** 注入点：默认取全局 `indexedDB`（Web / fake-indexeddb）。 */
  readonly factory?: IDBFactory
}

export type IdbCompactionStore = CompactionStore & {
  readonly scopeId: string
  /** 关连接（账号切换/登出时调用；再调用任何方法会重新打开）。 */
  close(): Promise<void>
}

const failure = (detail: string): CompactionStoreError =>
  new CompactionStoreError('indexeddb-unavailable', detail)

const ask = <T>(request: IDBRequest<T>): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    request.onsuccess = () => {
      resolve(request.result)
    }
    request.onerror = () => {
      reject(failure(`IndexedDB 请求失败：${String(request.error?.message ?? 'unknown')}`))
    }
  })

const finish = (transaction: IDBTransaction): Promise<void> =>
  new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => {
      resolve()
    }
    transaction.onerror = () => {
      reject(failure(`IndexedDB 事务失败：${String(transaction.error?.message ?? 'unknown')}`))
    }
    transaction.onabort = () => {
      reject(failure(`IndexedDB 事务被中止：${String(transaction.error?.message ?? 'unknown')}`))
    }
  })

const resolveFactory = (factory: IDBFactory | undefined): IDBFactory => {
  if (factory !== undefined) {
    return factory
  }
  const global = globalThis as unknown as { readonly indexedDB?: IDBFactory }
  if (global.indexedDB === undefined) {
    throw failure('当前环境没有 indexedDB（Web 之外的宿主必须注入 factory 或改用 SQLite 实现）')
  }
  return global.indexedDB
}

const upgradeIfNeeded = (database: IDBDatabase, storeName: string): void => {
  if (database.objectStoreNames.contains(storeName)) {
    return
  }
  const store = database.createObjectStore(storeName, { keyPath: KEY_PATH as string[] })
  store.createIndex(IDB_COMPACTION_INDEXES.scope, 'scope_id')
  store.createIndex(IDB_COMPACTION_INDEXES.sessionId, 'session_id')
  store.createIndex(IDB_COMPACTION_INDEXES.session, ['scope_id', 'session_id'])
  store.createIndex(IDB_COMPACTION_INDEXES.branchPathHash, 'branch_path_hash')
}

const openDatabase = (
  factory: IDBFactory,
  dbName: string,
  storeName: string,
): Promise<IDBDatabase> =>
  new Promise<IDBDatabase>((resolve, reject) => {
    const request = factory.open(dbName, IDB_COMPACTION_DB_VERSION)
    request.onupgradeneeded = () => {
      upgradeIfNeeded(request.result, storeName)
    }
    request.onsuccess = () => {
      resolve(request.result)
    }
    request.onerror = () => {
      reject(failure(`打不开 IndexedDB 库 ${dbName}：${String(request.error?.message ?? 'unknown')}`))
    }
    request.onblocked = () => {
      reject(failure(`IndexedDB 库 ${dbName} 被其它连接阻塞（未升级）`))
    }
  })

/**
 * 建一个绑定到某个账号作用域的 IDB 存储实例。
 * 同一个 `dbName` 上的多个实例（不同 scope）**共享同一份数据** —— 这正是「账号切换后
 * 旧作用域的派生行还在库里」的真实形态，跨作用域断言靠的就是它。
 */
export const createIdbCompactionStore = (options: IdbCompactionStoreOptions): IdbCompactionStore => {
  const scopeId = requireScopeId(options.scopeId, 'createIdbCompactionStore')
  const dbName = options.dbName ?? IDB_COMPACTION_DB_NAME
  const storeName = options.storeName ?? IDB_COMPACTION_STORE_NAME
  let pending: Promise<IDBDatabase> | null = null

  const database = (): Promise<IDBDatabase> => {
    if (pending === null) {
      pending = openDatabase(resolveFactory(options.factory), dbName, storeName)
    }
    return pending
  }

  /** 同名的**全部**行（不分 scope）：只有看见别的 scope 的行才能抛 `cross-scope`。 */
  const rawRowsForSession = async (sessionId: string): Promise<readonly CompactionRow[]> => {
    const db = await database()
    const transaction = db.transaction(storeName, 'readonly')
    const rows = await ask(
      transaction.objectStore(storeName).index(IDB_COMPACTION_INDEXES.sessionId).getAll(sessionId),
    )
    await finish(transaction)
    return rows as readonly CompactionRow[]
  }

  const ownedEpochsForSession = async (sessionId: string): Promise<readonly CompactionEpoch[]> => {
    const rows = await rawRowsForSession(sessionId)
    const epochs = rows.map((row) => epochOfRow(row))
    assertEpochsInScope(scopeId, epochs, sessionId)
    return epochs
  }

  const listBySession = async (
    requestedScopeId: string,
    sessionId: string,
  ): Promise<readonly CompactionEpoch[]> => {
    assertBoundScope(scopeId, requestedScopeId, 'listBySession')
    return readyEpochs(await ownedEpochsForSession(sessionId))
  }

  const saveEpoch = async (epoch: CompactionEpoch): Promise<void> => {
    assertBoundScope(scopeId, epoch.scopeId, 'saveEpoch')
    await ownedEpochsForSession(epoch.sessionId)
    const row = compactionRowOf(epoch)
    const db = await database()
    const transaction = db.transaction(storeName, 'readwrite')
    await ask(transaction.objectStore(storeName).put(row))
    await finish(transaction)
  }

  const markSuperseded = async (
    requestedScopeId: string,
    sessionId: string,
    epochIds: readonly string[],
  ): Promise<void> => {
    assertBoundScope(scopeId, requestedScopeId, 'markSuperseded')
    await ownedEpochsForSession(sessionId)
    if (epochIds.length === 0) {
      return
    }
    const wanted = new Set(epochIds)
    const db = await database()
    const transaction = db.transaction(storeName, 'readwrite')
    const store = transaction.objectStore(storeName)
    // 同一个事务里读-改-写：要么整代都标成 superseded，要么一条都不改。
    const rows = (await ask(
      store.index(IDB_COMPACTION_INDEXES.sessionId).getAll(sessionId),
    )) as readonly CompactionRow[]
    for (const row of rows) {
      if (row.scope_id !== scopeId || !isWantedEpochId(row, wanted) || row.status === 'superseded') {
        continue
      }
      await ask(store.put({ ...row, status: 'superseded' }))
    }
    await finish(transaction)
  }

  const dropBySession = async (requestedScopeId: string, sessionId: string): Promise<number> => {
    assertBoundScope(scopeId, requestedScopeId, 'dropBySession')
    await ownedEpochsForSession(sessionId)
    const db = await database()
    const transaction = db.transaction(storeName, 'readwrite')
    const store = transaction.objectStore(storeName)
    const rows = (await ask(
      store.index(IDB_COMPACTION_INDEXES.sessionId).getAll(sessionId),
    )) as readonly CompactionRow[]
    const owned = rows.filter((row) => row.scope_id === scopeId)
    for (const row of owned) {
      await ask(store.delete([row.scope_id, row.session_id, row.epoch_id]))
    }
    await finish(transaction)
    return owned.length
  }

  /**
   * 按 epoch 删（`deleteEpochs`）：S08 低空间回收拿到 `listEvictable` 的 id 之后，只有这一个口子能删。
   *
   * 与 SQLite 版的差异都来自「IDB 没有外键、也没有 changes 计数」：
   *   · IDB 的 `delete(key)` 对**不存在的键**既不报错也不回条数 —— 所以先在同一个事务里按
   *     `by_session_id` 索引取出本会话的行，再按三段复合主键 `[scope_id, session_id, epoch_id]` 逐条删；
   *   · 返回的是「真的删掉的条数」（`targets.length`），空转一律不计入 —— 否则 S08 的回收账目会对不上；
   *   · 空清单与 SQLite 同口径：直接返回 0，连事务都不开（读写事务是有代价的，空手而来不该付它）。
   */
  const deleteEpochs = async (
    requestedScopeId: string,
    sessionId: string,
    epochIds: readonly string[],
  ): Promise<number> => {
    assertBoundScope(scopeId, requestedScopeId, 'deleteEpochs')
    if (epochIds.length === 0) {
      return 0
    }
    // 行级跨作用域断言先做：本会话在别的 scope 下有行时必须抛错，而不是删掉自己那半批。
    await ownedEpochsForSession(sessionId)
    const wanted = new Set(epochIds)
    const db = await database()
    const transaction = db.transaction(storeName, 'readwrite')
    const store = transaction.objectStore(storeName)
    const rows = (await ask(
      store.index(IDB_COMPACTION_INDEXES.sessionId).getAll(sessionId),
    )) as readonly CompactionRow[]
    const targets = rows.filter((row) => row.scope_id === scopeId && isWantedEpochId(row, wanted))
    for (const row of targets) {
      await ask(store.delete([row.scope_id, row.session_id, row.epoch_id]))
    }
    await finish(transaction)
    return targets.length
  }

  const listEvictable = async (
    requestedScopeId: string,
    activeSessionIds: readonly string[],
  ): Promise<readonly string[]> => {
    assertBoundScope(scopeId, requestedScopeId, 'listEvictable')
    const db = await database()
    const transaction = db.transaction(storeName, 'readonly')
    const rows = (await ask(
      transaction.objectStore(storeName).index(IDB_COMPACTION_INDEXES.scope).getAll(scopeId),
    )) as readonly CompactionRow[]
    await finish(transaction)
    return selectEvictableEpochIds(rows.map((row) => epochOfRow(row)), activeSessionIds)
  }

  const close = async (): Promise<void> => {
    if (pending === null) {
      return
    }
    const opening = pending
    pending = null
    const db = await opening
    db.close()
  }

  return {
    scopeId,
    listBySession,
    saveEpoch,
    markSuperseded,
    dropBySession,
    deleteEpochs,
    listEvictable,
    close,
  }
}
