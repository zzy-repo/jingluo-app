// C 线（原生宿主装配）用例共用的环境。
//
// 与 w17-lane1 的 harness 的**关键区别**：这里**没有 IDBFactory**。
// 旧数据以一份 `LegacyExport`（= A 线提取器在真机上交付的那份结果）注入，
// 经 `legacyBridgePortsFromExport` 折成 `LegacySourcePort` / `LegacySettingsPort` ——
// 也就是原生宿主真实的接线方式：拿不到 IDB，只有「按 store 读行 + 读原件字节」。
// 这样 `createNativeBridgeRuntime` 就没有任何地方能看到 `IDBFactory` 或 `localStorage`。
import { createHash } from 'node:crypto'

import { installTsResolve, loadTsModule } from './dom-env.mjs'
import { memoryStaging } from './bridge-staging.mjs'
import { createNodeSqliteDriver } from './node-sqlite-driver.mjs'

export const T0 = 1700000000000
export const NATIVE_FILE_BYTES = new Uint8Array([4, 5, 6])

export const sha256Hex = (bytes) => createHash('sha256').update(bytes).digest('hex')
export const NATIVE_FILE_SHA256 = sha256Hex(NATIVE_FILE_BYTES)

const base64Of = (bytes) => Buffer.from(bytes).toString('base64')

/** 旧库 v15 的 9 个 store（两张 staging 表在旧库里天然是空的）。 */
export const LEGACY_STORES = [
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

/** 旧库里的一份会话 / 附件（形状按线上 2.0.2 的真实落盘来写）。 */
export const ATT1 = {
  id: 'att1',
  name: 'a.png',
  size: 3,
  isImage: true,
  mimeType: 'image/png',
  serverId: 'srv1',
  futureAttField: 'x',
}

export const M1 = {
  id: 'm1',
  role: 'user',
  content: '你好',
  createdAt: T0 + 1,
  selectedChildId: 'm2',
  futureMsgField: 'keep-me',
  files: [ATT1],
}

export const M2 = {
  id: 'm2',
  role: 'assistant',
  status: 'done',
  createdAt: T0 + 2,
  parentId: 'm1',
  usage: { promptTokens: 3, completionTokens: 5 },
  futureNull: null,
  blocks: [
    { type: 'text', text: '回答' },
    { type: 'opaque-future-block', data: { x: 1 } },
  ],
}

export const S1 = {
  id: 's1',
  title: '旧会话一',
  createdAt: T0,
  updatedAt: T0 + 5000,
  pinnedAt: T0 + 9000,
  rootMessageId: 'm1',
  futureSessionField: { a: 1, b: [1, 2], c: null },
  messages: [M1, M2],
}

export const S2 = {
  id: 's2',
  title: '分支会话',
  createdAt: T0 + 100,
  updatedAt: T0 + 200,
  branchOf: { sessionId: 's1', messageId: 'm1' },
  messages: [],
}

/** 默认旧库数据（原生用例用得到的最小完整集：2 会话 / 2 消息 / 1 附件原件 / 2 条记忆）。 */
export const legacyData = (overrides = {}) => ({
  version: 15,
  dbName: 'chat-demo',
  storeNames: LEGACY_STORES.map((store) => store.name),
  stores: [
    { name: 'sessions', keyPath: 'id', rows: overrides.sessions ?? [S1, S2] },
    {
      name: 'sessionSummaries',
      keyPath: 'id',
      rows: overrides.sessionSummaries ?? [
        { id: 's1', title: '旧会话一', createdAt: T0, updatedAt: T0 + 5000, pinnedAt: T0 + 9000 },
        { id: 's2', title: '分支会话', createdAt: T0 + 100, updatedAt: T0 + 200 },
      ],
    },
    { name: 'files', keyPath: 'id', rows: overrides.files ?? [{ id: 'att1' }] },
    {
      name: 'attachments',
      keyPath: 'id',
      rows: overrides.attachments ?? [
        { id: 'att1', filename: 'a.png', mimeType: 'image/png', size: 3, sha256: NATIVE_FILE_SHA256, createdAt: T0 + 3 },
      ],
    },
    {
      name: 'attachmentTexts',
      keyPath: 'key',
      rows: overrides.attachmentTexts ?? [
        { key: `${NATIVE_FILE_SHA256}:pdf-v1`, content: '解析出来的文本', status: 'ok', charCount: 7, updatedAt: T0 + 4 },
      ],
    },
    {
      name: 'sessionMemory',
      keyPath: 'id',
      rows: overrides.sessionMemory ?? [
        { id: 's1:derived:v1', sessionId: 's1', key: 'derived:v1', content: '[{"id":"d1"}]', updatedAtMs: T0 + 12 },
      ],
    },
    { name: 'appAssets', keyPath: 'key', rows: overrides.appAssets ?? [] },
    { name: 'sessionsStaging', keyPath: 'id', rows: [] },
    { name: 'filesStaging', keyPath: 'id', rows: [] },
  ],
  blobs: overrides.blobs ?? [
    { store: 'files', field: 'blob', key: 'att1', bytes: NATIVE_FILE_BYTES.byteLength, base64: base64Of(NATIVE_FILE_BYTES) },
  ],
  settings: overrides.settings ?? {
    'chat-demo:locale': 'zh-CN',
    'chat-demo:theme-preference': 'dark',
    'chat-demo:announcement-read-v1': '1',
    'chat-demo:api-key': 'sk-should-never-land-in-settings-table',
    'chat-demo:location': '{"latitude":31.2,"longitude":121.5}',
  },
})

const memoryJournal = () => {
  const map = new Map()
  return {
    map,
    read: async (key) => map.get(key),
    write: async (key, text) => {
      map.set(key, text)
    },
  }
}

/** 懒加载：调用方必须先 `installTsResolve()`（静态 import 早于它执行，所以不能放在模块顶层）。 */
let modules
const ensureModules = async () => {
  if (modules !== undefined) {
    return modules
  }
  installTsResolve()
  modules = {
    bridge: await loadTsModule('packages/infrastructure/src/migration/bridge/index.ts'),
    nativeRuntime: await loadTsModule('packages/infrastructure/src/migration/bridge/nativeRuntime.ts'),
    mergedApply: await loadTsModule('packages/infrastructure/src/migration/bridge/mergedApply.ts'),
    merge: await loadTsModule('packages/infrastructure/src/migration/bridge/merge.ts'),
    readBack: await loadTsModule('packages/infrastructure/src/migration/bridge/readBack.ts'),
    settingsMapping: await loadTsModule('packages/infrastructure/src/migration/bridge/settingsMapping.ts'),
    schema: await loadTsModule('packages/infrastructure/src/storage/sqlite/dbSchema.ts'),
    repository: await loadTsModule('packages/infrastructure/src/storage/sqlite/repository.ts'),
  }
  return modules
}

/**
 * 建一个「旧数据（提取结果）+ 主库（真 SQLite）」的环境。
 *
 * @param legacy       `legacyData()` 的产物
 * @param preexisting  迁移前主库里**已经有的**会话（模拟用户已经用过 2.0.3）
 * @param tombstoned   该 scope 下已被删除的会话 id
 * @param scopeErased  scope 是否已整体擦除（注销）
 * @param freeBytes    磁盘余量（给小值可造 `insufficient-space`）
 */
export const createNativeEnv = async ({
  legacy = legacyData(),
  preexisting = [],
  tombstoned = [],
  scopeErased = false,
  freeBytes = 1 << 30,
  now = () => T0,
  scopeId = 'account-1',
} = {}) => {
  const loaded = await ensureModules()
  const driver = createNodeSqliteDriver()
  await loaded.schema.applySqliteSchema(driver, { now })
  const repo = loaded.repository.createSqliteSessionRepository(driver, { now, hasher: async (bytes) => sha256Hex(bytes) })
  for (const session of preexisting) {
    await repo.saveSession(session.session ?? session, session.files ?? [])
  }

  const staging = memoryStaging()
  const journal = memoryJournal()
  const settingsWrites = { settings: new Map(), kv: new Map(), secrets: new Map() }
  const settingsPort = {
    writeSetting: async (key, value, options) => {
      settingsWrites.settings.set(key, { value, isDefault: options?.isDefault === true })
    },
    writeKeyValue: async (key, value) => {
      settingsWrites.kv.set(key, value)
    },
    writeSecret: async (key, value) => {
      settingsWrites.secrets.set(key, value)
    },
  }

  const readBack = loaded.readBack.createRepositoryReadBackPort(repo)
  const { source, settings } = loaded.bridge.legacyBridgePortsFromExport(legacy)
  const checksum = { sha256: async (bytes) => sha256Hex(bytes) }

  const probeCalls = { existingSessions: 0, existingFileDigests: 0, tombstoned: 0 }
  const probe = {
    // 返回**内容**（读路径读回来的会话对象），摘要由合并逻辑按统一口径自己算。
    existingSessions: async (ids) => {
      probeCalls.existingSessions += 1
      const out = {}
      for (const id of ids) {
        const session = await repo.loadSession(id)
        if (session !== undefined && session !== null) {
          out[id] = session
        }
      }
      return out
    },
    existingFileDigests: async (ids) => {
      probeCalls.existingFileDigests += 1
      const out = {}
      for (const id of ids) {
        const bytes = await readBack.loadFileBytes(id)
        if (bytes !== undefined) {
          out[id] = sha256Hex(bytes)
        }
      }
      return out
    },
    tombstonedSessions: async () => {
      probeCalls.tombstoned += 1
      return tombstoned
    },
    ...(scopeErased ? { scopeErased: async () => true } : {}),
  }

  let attemptCounter = 0
  const createRuntime = async (overrides = {}) =>
    loaded.nativeRuntime.createNativeBridgeRuntime({
      driver,
      source,
      settings,
      staging: staging.port,
      journalStore: journal,
      probe,
      readBack,
      disk: { freeBytes: async () => freeBytes },
      settingsTarget: settingsPort,
      scopeId,
      checksum,
      now,
      nextId: () => {
        attemptCounter += 1
        return `attempt-c-${attemptCounter}`
      },
      ...overrides,
    })

  const countOf = async (table) => {
    const row = await (await driver.prepare(`SELECT COUNT(*) AS n FROM ${table}`)).get()
    return Number(row.n)
  }
  const counts = async () => ({
    sessions: await countOf('sessions'),
    messages: await countOf('messages'),
    blocks: await countOf('message_blocks'),
    attachmentMeta: await countOf('attachment_meta'),
    fileObjects: await countOf('file_objects'),
    memory: await countOf('session_memory'),
  })

  return {
    modules: loaded,
    driver,
    repo,
    staging,
    journal,
    settingsWrites,
    settingsPort,
    readBack,
    probe,
    probeCalls,
    source,
    settings,
    checksum,
    legacy,
    countOf,
    counts,
    createRuntime,
  }
}
