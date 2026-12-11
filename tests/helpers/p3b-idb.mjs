// P3-b 用例的公共装配：确定性端口替身 + v12 合成数据 + 升级演练场地。
//
// 这里只放「多个用例共用的样板」，不放断言；断言留在 tests/unit/p3b-*.test.mjs。
// 全部替身都是**注入式**的：时钟、id、校验和、键值存储、快照、源/目标库都从外面给，
// 因此「进程在某一阶段被杀」可以用「让某个端口在特定调用上抛错 + 让 journal 写不进去」来重现。
import { createHash } from 'node:crypto'

// 被测真源是 `packages/infrastructure/src/migration/boot/`（Phase 4 迁移切片唯一的实现处）。
//
// 这里曾经写 `../../src/services/chat/storage/migration/` —— 那是过渡期门面目录。`030b9149`
// （退役老 Web 壳，删 193 个 src 文件）把门面里的 `launch.ts` / `migrator.ts` 一并删了
// （`git show --stat 030b9149 -- src/services/chat/storage/migration/` = 「2 files changed, 20 deletions」），
// 门面只留下 `boot.ts` / `index.ts` / `journal.ts` / `state.ts` / `ports.ts` / `idbPorts.ts` / `types.ts`。
// 能力本身**没有退役**：`classifyLaunch` / `createMigrator` 原样活在 `packages/infrastructure/src/migration/boot/`
// 下，`fixD-boot-states` / `fixA-legacy-unknown` / `s01-legacy-probe-and-v15` 都直接从那里取。
// 所以 helper 跟着真源走，而不是把已删的门面文件复活。
const MIG = '../../packages/infrastructure/src/migration/boot/'

/** 懒加载被测模块（必须在测试文件里先 installTsResolve()）。 */
export const loadMigration = async () => ({
  journal: await import(`${MIG}journal.ts`),
  state: await import(`${MIG}state.ts`),
  launch: await import(`${MIG}launch.ts`),
  migrator: await import(`${MIG}migrator.ts`),
  idbPorts: await import(`${MIG}idbPorts.ts`),
  types: await import(`${MIG}types.ts`),
})

/** 校验和端口：Node 的 sha256（只在测试侧用，src 里只有 Checksum 端口合同）。 */
export const sha256Checksum = () => ({
  sha256: async (text) => createHash('sha256').update(text, 'utf8').digest('hex'),
})

/** 时钟端口：每次读都前进固定步长，保证起止时间可预测且严格递增。 */
export const stepClock = (start = 1_700_000_000_000, step = 1000) => {
  let current = start - step
  return {
    now: () => {
      current += step
      return current
    },
    peek: () => current,
  }
}

/** id 端口：确定性序列（替代 crypto.randomUUID，测试里可断言）。 */
export const seqIds = (prefix = 'attempt') => {
  let n = 0
  return {
    next: () => {
      n += 1
      return `${prefix}-${n}`
    },
  }
}

/**
 * 键值文本存储替身。
 * `freeze(n)` = 再允许 n 次写入，之后所有写入抛错 —— 用来模拟「进程在写 journal 时被杀，
 * 后面的补记根本没写进磁盘」。
 */
export const memoryTextStore = () => {
  const map = new Map()
  let writesLeft = Number.POSITIVE_INFINITY
  return {
    read: async (key) => map.get(key),
    write: async (key, text) => {
      if (writesLeft <= 0) {
        throw new Error('TEXT-STORE-FROZEN：写入被拒（模拟进程已死）')
      }
      writesLeft -= 1
      map.set(key, text)
    },
    raw: (key) => map.get(key),
    poke: (key, text) => map.set(key, text),
    keys: () => [...map.keys()],
    freeze: (after = 0) => {
      writesLeft = after
    },
    thaw: () => {
      writesLeft = Number.POSITIVE_INFINITY
    },
  }
}

/** 已验证的操作前快照替身。 */
export const verifiedSnapshot = (snapshotId = 'snap-1') => ({
  capture: async () => ({ snapshotId, verified: true }),
})

/** 未通过验证的快照（DS02：不得继续做破坏性操作）。 */
export const unverifiedSnapshot = () => ({
  capture: async () => ({ snapshotId: 'snap-broken', verified: false }),
})

/** v12 的 store 清单（与 src/services/chat/db.ts 的 DB_VERSION=12 结构一致，含导入暂存区）。 */
export const V12_STORES = [
  { name: 'sessions', keyPath: 'id' },
  { name: 'sessionSummaries', keyPath: 'id' },
  { name: 'files', keyPath: 'id' },
  { name: 'sessionsStaging', keyPath: 'id' },
  { name: 'filesStaging', keyPath: 'id' },
  { name: 'appAssets', keyPath: 'key' },
]

/** 合成数据：3 个会话（含同父分支）、2 个附件原件、1 个背景素材、2 条导入暂存。 */
export const FIXTURE = {
  sessions: [
    {
      id: 's1',
      title: '第一章',
      createdAt: 100,
      updatedAt: 300,
      messages: [
        { id: 'm1', role: 'user', content: '开头', parentId: null, selectedChildId: 'm2' },
        { id: 'm2', role: 'assistant', content: '分支 A', parentId: 'm1' },
        { id: 'm3', role: 'assistant', content: '分支 B', parentId: 'm1' },
      ],
    },
    { id: 's2', title: '第二章', createdAt: 101, updatedAt: 301, messages: [{ id: 'm4', role: 'user', content: '继续', parentId: null }] },
    { id: 's3', title: '第三章', createdAt: 102, updatedAt: 302, messages: [] },
  ],
  sessionSummaries: [
    { id: 's1', title: '第一章', updatedAt: 300, fileIds: ['f1'] },
    { id: 's2', title: '第二章', updatedAt: 301, fileIds: [] },
    { id: 's3', title: '第三章', updatedAt: 302, fileIds: ['f2'] },
  ],
  files: [
    { id: 'f1', name: 'a.txt', text: '附件一' },
    { id: 'f2', name: 'b.txt', text: '附件二' },
  ],
  appAssets: [{ key: 'chat-background', value: 'bg-1', updatedAt: 500 }],
  sessionsStaging: [{ id: 'staging-1', title: '未完成的导入' }],
  filesStaging: [{ id: 'staging-file-1', name: 'half.txt' }],
}

/** 每个用例一个独立 factory，避免 fake-indexeddb 的全局库互相污染。 */
export const freshFactory = async () => {
  const { IDBFactory } = await import('fake-indexeddb')
  return new IDBFactory()
}

const openForWrite = (factory, dbName, version, onUpgrade) =>
  new Promise((resolve, reject) => {
    const req = version === undefined ? factory.open(dbName) : factory.open(dbName, version)
    // 第二个参数是 versionchange 事务：建索引只能走它（IDBDatabase 上没有 transaction.objectStore 的等价物）。
    req.onupgradeneeded = () => onUpgrade(req.result, req.transaction)
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })

/** 建一个真实的 v12 库并灌入合成数据（等价于「用户装过旧版本、写过数据」）。 */
export const seedV12 = async (factory, dbName = 'chat-demo', rows = FIXTURE) => {
  const db = await openForWrite(factory, dbName, 12, (upgrading, tx) => {
    for (const store of V12_STORES) {
      upgrading.createObjectStore(store.name, { keyPath: store.keyPath })
    }
    tx.objectStore('sessionSummaries').createIndex('fileIds', 'fileIds', { multiEntry: true })
  })
  for (const [store, list] of Object.entries(rows)) {
    const tx = db.transaction(store, 'readwrite')
    for (const row of list) {
      tx.objectStore(store).put(row)
    }
    await new Promise((resolve, reject) => {
      tx.oncomplete = resolve
      tx.onerror = () => reject(tx.error)
    })
  }
  db.close()
  return db
}

/** 建一个空的 v12 库（只建 store 不写数据）：用于「装过但没创作过」的场景。 */
export const seedEmptyV12 = async (factory, dbName = 'chat-demo') =>
  seedV12(factory, dbName, { sessions: [], sessionSummaries: [], files: [], appAssets: [], sessionsStaging: [], filesStaging: [] })

/** 直接读一个库的某个 store（断言「数据到底有没有被搬过去」用，不经被测端口）。 */
export const readStore = async (factory, dbName, store) => {
  const db = await openForWrite(factory, dbName, undefined, () => {})
  try {
    const tx = db.transaction(store, 'readonly')
    const rows = await new Promise((resolve, reject) => {
      const req = tx.objectStore(store).getAll()
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => reject(req.error)
    })
    return rows
  } finally {
    db.close()
  }
}

/** 库里的 store 名清单。 */
export const objectStores = async (factory, dbName) => {
  const db = await openForWrite(factory, dbName, undefined, () => {})
  try {
    return [...db.objectStoreNames]
  } finally {
    db.close()
  }
}

/** 演练场地：源 v12 + 目标 v15 + journal/状态文件替身 + 全部端口。 */
export const createDrill = async ({ factory, srcName = 'chat-demo', dstName = 'chat-demo-v15' } = {}) => {
  const m = await loadMigration()
  const journalStore = memoryTextStore()
  const stateStore = memoryTextStore()
  const clock = stepClock()
  const checksum = sha256Checksum()
  const source = m.idbPorts.createIdbSourcePort({ factory, dbName: srcName })
  const target = m.idbPorts.createIdbTargetPort({ factory, dbName: dstName, version: 15 })
  const deps = {
    clock,
    ids: seqIds(),
    checksum,
    journalStore,
    stateStore,
    snapshot: verifiedSnapshot(),
    source,
    target,
  }
  return {
    m,
    deps,
    journalStore,
    stateStore,
    clock,
    checksum,
    source,
    target,
    withDeps: (patch) => ({ ...deps, ...patch }),
    close: async () => {
      await source.close()
      await target.close()
    },
  }
}

/** 收集启动判定的四个事实（真实接线时由 store/main 干这活）。 */
export const gatherLaunch = async ({ journalStore, stateStore, checksum, target, source, verifiedSnapshots }) => {
  const m = await loadMigration()
  const journal = await m.journal.readJournal(journalStore)
  const state = await m.state.readStateFile(stateStore, checksum)
  const witness = await target.witness()
  return { journal, state, witness, source: await describeSource(source), verifiedSnapshots }
}

/** 旧库概况：读不了就如实报 available:false（不能当成「没有旧数据」）。 */
export const describeSource = async (source) => {
  try {
    const version = await source.version()
    const stores = await source.storeNames()
    let recordCount = 0
    for (const store of stores) {
      recordCount += await source.count(store)
    }
    return { available: true, version, recordCount }
  } catch (error) {
    return { available: false, recordCount: 0, unavailableReason: String(error?.message ?? error) }
  }
}

/** 让目标的某个写入点失败（模拟「复制到一半被杀」）。 */
export const killOnWriteAll = (target, storeName) => ({
  ...target,
  writeAll: async (name, rows) => {
    if (name === storeName) {
      throw new Error(`PROCESS-KILLED：写 ${storeName} 时进程被杀`)
    }
    return target.writeAll(name, rows)
  },
})

/** 让提交那一步失败（模拟「meta 没写进去」）。 */
export const killOnCommit = (target) => ({
  ...target,
  markCommitted: async () => {
    throw new Error('PROCESS-KILLED：写 meta 时进程被杀')
  },
})
