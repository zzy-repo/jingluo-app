// D 线用例共用环境：**真库文件**（`jingluo-main.db`）+ **真 SQLite 端口**。
//
// 与 `native-migration-env.mjs` 的关键区别（那一份是 C 线的「内存 staging + 手写 probe 替身」）：
//
//   · 主库是**磁盘上的一个真文件**（`node:sqlite` 的 `DatabaseSync(path)`，不是 `:memory:`），
//     所以「重启进程再打开同一个库」这件事可以被真的验证（`restart()` 关连接再开一个新连接）；
//   · staging / journal / 墓碑 / 租约 / 读路径**全部是 D 线新写的那几个真实现的端口**
//     （`bridge.createSqliteBridgeHostPorts`），一个替身都没有 —— 用例要证明的正是「真库上成立」；
//   · 旧数据仍以一份 `LegacyExport` 注入（原生宿主拿不到 IDB，见 `nativeRuntime.ts` 文件头）。
//
// 旧库原件按线上形态写成 `attachment-<sha256>`（内容寻址）：迁移后必须出现在主库 `file_objects`，
// 且读回按 sha256 对得上 —— 这是 D 线第 6 条要求（附件）的落点。
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { installTsResolve, loadTsModule } from './dom-env.mjs'
import { createNodeSqliteDriver } from './node-sqlite-driver.mjs'

export const T0 = 1700000000000
export const SCOPE_ID = 'account-1'
export const sha256Hex = (bytes) => createHash('sha256').update(bytes).digest('hex')
const utf8 = (text) => new TextEncoder().encode(text)

// ───────────────────────── 旧库（v15 提取结果） ─────────────────────────

/** 旧库原件的真实字节与内容寻址 id（线上形态：`attachment-<sha256>`）。 */
export const ATT_BYTES = utf8('legacy original bytes (content addressed attachment)')
export const ATT_SHA = sha256Hex(ATT_BYTES)
export const ATT_ID = `attachment-${ATT_SHA}`

/** 只在旧壳里存在的会话（迁移后必须整份出现在主库）。 */
export const OLD_A = {
  id: 'old-a',
  title: '旧壳里的会话 A',
  createdAt: T0,
  updatedAt: T0 + 5000,
  pinnedAt: T0 + 9000,
  rootMessageId: 'a-m1',
  futureSessionField: { keep: [1, 2], nested: { x: null } },
  messages: [
    {
      id: 'a-m1',
      role: 'user',
      content: '旧壳里的第一句',
      createdAt: T0 + 1,
      selectedChildId: 'a-m2',
      files: [
        {
          id: ATT_ID,
          name: 'legacy.txt',
          size: ATT_BYTES.byteLength,
          isImage: false,
          mimeType: 'text/plain',
          futureAttField: 'keep-me',
        },
      ],
    },
    {
      id: 'a-m2',
      role: 'assistant',
      status: 'done',
      createdAt: T0 + 2,
      parentId: 'a-m1',
      usage: { promptTokens: 3, completionTokens: 5 },
      blocks: [
        { type: 'text', text: '旧壳里的回答' },
        { type: 'opaque-future-block', data: { y: 2 } },
      ],
    },
  ],
}

/** 旧壳里与 2.0.3 **同 id、不同内容**的会话（冲突 → 必须落确定性副本）。 */
export const LEGACY_B = {
  id: 'shared-b',
  title: '旧壳里的同名会话',
  createdAt: T0,
  updatedAt: T0 + 5,
  messages: [{ id: 'b-legacy-1', role: 'user', content: '旧壳里写的', createdAt: T0 + 1, files: [] }],
}

/** 2.0.3 期间用户在主库新建的会话（迁移**不得**覆盖它）。 */
export const NEW_B = {
  id: 'shared-b',
  title: '2.0.3 里新建的会话（内容与旧壳不同）',
  createdAt: T0 + 10,
  updatedAt: T0 + 20,
  messages: [{ id: 'b-new-1', role: 'user', content: '新壳里写的', createdAt: T0 + 11, files: [] }],
}

/** 只在 2.0.3 主库里存在、旧库完全没有的会话（迁移不许碰）。 */
export const NEW_C = {
  id: 'new-c',
  title: '只在 2.0.3 里存在',
  createdAt: T0 + 30,
  updatedAt: T0 + 40,
  messages: [],
}

const LEGACY_STORES = [
  { name: 'sessions', keyPath: 'id' },
  { name: 'sessionSummaries', keyPath: 'id' },
  { name: 'files', keyPath: 'id' },
  { name: 'attachments', keyPath: 'id' },
  { name: 'attachmentTexts', keyPath: 'key' },
  { name: 'sessionMemory', keyPath: 'id' },
  { name: 'appAssets', keyPath: 'key' },
  { name: 'sessionsStaging', keyPath: 'id' },
  { name: 'filesStaging', keyPath: 'id' },
]

/** 旧库提取结果（`LegacyExport`）。 */
export const legacyExport = (overrides = {}) => ({
  version: 15,
  dbName: 'chat-demo',
  storeNames: LEGACY_STORES.map((store) => store.name),
  stores: [
    { name: 'sessions', keyPath: 'id', rows: overrides.sessions ?? [OLD_A, LEGACY_B] },
    {
      name: 'sessionSummaries',
      keyPath: 'id',
      rows: overrides.sessionSummaries ?? [
        { id: OLD_A.id, title: OLD_A.title, createdAt: OLD_A.createdAt, updatedAt: OLD_A.updatedAt, pinnedAt: OLD_A.pinnedAt },
        { id: LEGACY_B.id, title: LEGACY_B.title, createdAt: LEGACY_B.createdAt, updatedAt: LEGACY_B.updatedAt },
      ],
    },
    { name: 'files', keyPath: 'id', rows: overrides.files ?? [{ id: ATT_ID }] },
    {
      name: 'attachments',
      keyPath: 'id',
      rows: overrides.attachments ?? [
        {
          id: ATT_ID,
          filename: 'legacy.txt',
          mimeType: 'text/plain',
          size: ATT_BYTES.byteLength,
          sha256: ATT_SHA,
          createdAt: T0 + 3,
        },
      ],
    },
    { name: 'attachmentTexts', keyPath: 'key', rows: overrides.attachmentTexts ?? [] },
    { name: 'sessionMemory', keyPath: 'id', rows: overrides.sessionMemory ?? [] },
    { name: 'appAssets', keyPath: 'key', rows: [] },
    { name: 'sessionsStaging', keyPath: 'id', rows: [] },
    { name: 'filesStaging', keyPath: 'id', rows: [] },
  ],
  blobs:
    overrides.blobs ??
    [
      {
        store: 'files',
        field: 'blob',
        key: ATT_ID,
        bytes: ATT_BYTES.byteLength,
        base64: Buffer.from(ATT_BYTES).toString('base64'),
      },
    ],
  settings: overrides.settings ?? { 'chat-demo:locale': 'zh-CN', 'chat-demo:theme-preference': 'dark' },
})

// ───────────────────────── 模块（懒加载） ─────────────────────────

let modules
const ensureModules = async () => {
  if (modules !== undefined) {
    return modules
  }
  installTsResolve()
  modules = {
    bridge: await loadTsModule('packages/infrastructure/src/migration/bridge/index.ts'),
    nativeRuntime: await loadTsModule('packages/infrastructure/src/migration/bridge/nativeRuntime.ts'),
    merge: await loadTsModule('packages/infrastructure/src/migration/bridge/merge.ts'),
    schema: await loadTsModule('packages/infrastructure/src/storage/sqlite/dbSchema.ts'),
    repository: await loadTsModule('packages/infrastructure/src/storage/sqlite/repository.ts'),
    tombstones: await loadTsModule('packages/infrastructure/src/storage/tombstone/sqliteTombstoneRepository.ts'),
  }
  return modules
}

// ───────────────────────── 环境 ─────────────────────────

const MAIN_TABLES = ['sessions', 'messages', 'message_blocks', 'attachment_meta', 'file_objects', 'session_memory']

/**
 * 在一个**真库文件**上开一套 D 线端口。
 *
 * @param dbPath        库文件路径（同一个路径可以反复开 = 「重启进程」）
 * @param seedMain      是否写入 2.0.3 期间已有的会话（只在首次建库时给 `true`）
 * @param tombstoned    该 scope 下已被删除的会话 id（真墓碑表，不是替身）
 * @param scopeErased   scope 是否已整体擦除（注销）
 * @param freeBytes     磁盘余量读数（给小值可造 `insufficient-space`）
 */
export const openBridgeEnv = async ({
  dbPath,
  seedMain = false,
  tombstoned = [],
  scopeErased = false,
  freeBytes = 1 << 30,
  now = () => T0,
  scopeId = SCOPE_ID,
  crossProcessLock = false,
} = {}) => {
  const loaded = await ensureModules()
  const driver = createNodeSqliteDriver(new DatabaseSync(dbPath))
  await loaded.schema.applySqliteSchema(driver, { now })

  const hasher = async (bytes) => sha256Hex(bytes)
  const checksum = { sha256: hasher }

  // 2.0.3 期间已有的会话：走**仓储写路径**（与生产写入同一条路，不是直接 INSERT）。
  const seedRepo = loaded.repository.createSqliteSessionRepository(driver, { now, hasher })
  if (seedMain) {
    await seedRepo.saveSession(NEW_B)
    await seedRepo.saveSession(NEW_C)
  }

  const ports = await loaded.bridge.createSqliteBridgeHostPorts({
    driver,
    now,
    hasher,
    checksum,
    freeBytes: async () => freeBytes,
  })

  if (tombstoned.length > 0 || scopeErased) {
    const tombstones = loaded.tombstones.createSqliteTombstoneRepository({ driver })
    await tombstones.ensureSchema()
    const rows = tombstoned.map((id) => ({
      scopeId,
      kind: 'object',
      objectId: `session:${id}`,
      objectType: 'session',
      deletedAt: T0 + 100,
      revision: 1,
    }))
    if (scopeErased) {
      rows.push({ scopeId, kind: 'scope', objectId: null, deletedAt: T0 + 200, revision: 1 })
    }
    await tombstones.append(rows)
  }

  const { source, settings } = loaded.bridge.legacyBridgePortsFromExport(legacyExport())

  let attemptCounter = 0
  const createRuntime = async (overrides = {}) =>
    loaded.nativeRuntime.createNativeBridgeRuntime({
      driver,
      source,
      settings,
      staging: ports.staging,
      journalStore: ports.journalStore,
      probe: ports.probe,
      readBack: ports.readBack,
      disk: ports.disk,
      scopeId,
      checksum,
      now,
      nextId: () => {
        attemptCounter += 1
        return `attempt-d-${attemptCounter}`
      },
      ...overrides,
    })

  const countOf = async (table) => {
    const row = await (await driver.prepare(`SELECT COUNT(*) AS n FROM ${table}`)).get()
    return Number(row.n)
  }
  const counts = async () => {
    const out = {}
    for (const table of MAIN_TABLES) {
      out[table] = await countOf(table)
    }
    return out
  }
  /** staging / journal 的落盘现状（断点续跑要看的就是这几张表）。 */
  const bridgeCounts = async () => ({
    stagedRows: await countOf('bridge_stg_rows'),
    stagedOriginals: await countOf('bridge_stg_originals'),
    stagedMeta: await countOf('bridge_stg_meta'),
    journalRows: await countOf('bridge_journal'),
    lockRows: await countOf('bridge_lock'),
  })

  const migrate = async (overrides = {}) => {
    const runtime = await createRuntime(overrides)
    return await loaded.nativeRuntime.migrateLegacySourceToMain(runtime)
  }

  const journalOf = async () => {
    const read = await loaded.bridge.readBridgeJournal(ports.journalStore)
    if (read.kind !== 'ok') {
      return { read, journal: loaded.bridge.emptyBridgeJournal(), status: { migrated: false, reason: read.kind } }
    }
    return {
      read,
      journal: read.journal,
      status: loaded.bridge.bridgeCompletionStatus(read.journal),
    }
  }

  /** 模拟「进程被杀后重启」：关掉这条连接，在**同一个库文件**上开一套新的端口。 */
  const restart = async (options = {}) => {
    await driver.close()
    return await openBridgeEnv({ dbPath, now, scopeId, freeBytes, ...options })
  }

  const close = async () => {
    await driver.close()
  }

  return {
    modules: loaded,
    driver,
    dbPath,
    ports,
    checksum,
    counts,
    countOf,
    bridgeCounts,
    createRuntime,
    migrate,
    journalOf,
    restart,
    close,
    scopeId,
  }
}

/**
 * 比较用的规范化：用户消息的 `files` 缺省成 `[]`。
 *
 * 仓储的写路径要求用户消息带 `files` 数组，而读路径在「没有附件」时可能不给这个键；
 * 用例关心的是内容而不是这个键存在与否，所以两边统一补齐后再比。
 */
export const normalizeForCompare = (session) => {
  if (session === undefined || session === null) {
    return session
  }
  return {
    ...session,
    messages: Array.isArray(session.messages)
      ? session.messages.map((message) =>
          message !== null && typeof message === 'object' && !Array.isArray(message.files ?? [])
            ? { ...message, files: message.files ?? [] }
            : message,
        )
      : session.messages,
  }
}

/** 轮询到终态（**不靠固定 sleep 断言**，见 docs/TESTING-POLICY.md §11.5）。 */
export const until = async (predicate, { timeoutMs = 3000, intervalMs = 20 } = {}) => {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await predicate()) {
      return true
    }
    if (Date.now() > deadline) {
      return false
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
}

/** 轮询到「抢到锁」（跨进程租约的释放是 fire-and-forget，抢不到就再试）。 */
export const untilAcquire = async (lock, { timeoutMs = 3000, intervalMs = 20 } = {}) => {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      return await lock.acquire()
    } catch (error) {
      if (Date.now() > deadline) {
        throw error
      }
      await new Promise((resolve) => setTimeout(resolve, intervalMs))
    }
  }
}

/** 建一个临时目录里的 `jingluo-main.db`（真文件），返回环境与该目录的清理函数。 */
export const createBridgeEnv = async (options = {}) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'jingluo-d-main-'))
  const dbPath = path.join(dir, 'jingluo-main.db')
  const env = await openBridgeEnv({ dbPath, ...options })
  return {
    ...env,
    dbPath,
    remove: async () => {
      try {
        await env.close()
      } catch {
        // 已经关过就忽略：清理失败不该把用例判红成「迁移坏了」。
      }
      rmSync(dir, { recursive: true, force: true })
    },
  }
}
