// [layer: unit | 依赖: node:sqlite（真 SQLite）+ fake-indexeddb（真 IDB 语义） | 耗时: <5s]
//
// W17-Lane1：**旧 IndexedDB（chat-demo v15）→ 主库**的端到端迁移。
//
// 这条链路以前只有合同和替身：`StagingPort` 没有真实现，也没有任何代码把 staging 行写进
// `sessions` / `messages` / `file_objects`。于是「把它接进启动流程」的后果是——应用报「迁移成功」，
// 用户进主界面看到**一片空白**。本文件用真 SQLite + 真 IDB 语义锁住四件事：
//
//   [1] 正常成功：v15 旧库（3 个会话、2 条消息、1 个附件原件、1 张背景图、解析全文、窗口记忆）
//       → 迁移 → **用读路径（repository）读回来**逐字段等于旧库里的那份（含未知字段、
//       拆表的 blocks/files、`message_key` 的分隔符）。附件字节逐字节相同。
//   [2] 幂等：再跑一次是 noop（`committed_at` + journal succeeded 挡住）；就算绕过见证人
//       直接再 apply 一遍，行数也不翻倍（按主键 upsert）。
//   [3] 中途失败：第 2 个会话的字段搬不动 → 整个事务回滚，主库一条都不留（不是「搬了一半」），
//       旧 IDB 原样可读，journal 里记下 `apply-failed`。
//   [4] 坏行 = 显式失败：字段形状对不上 / 附件字节缺失 → 抛 `BridgeApplyError` 指名道姓
//       （表 + 字段），**绝不跳过坏行报成功**；且失败时主库没有任何部分写入。
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'

import { installEndpointsGlobals, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'
import { seedLegacyIdb } from '../helpers/legacy-idb-seed.mjs'
import { EXPECT_S1, EXPECT_S2, EXPECT_S3, EXPECT_SUMMARIES } from '../helpers/legacy-storage-expect.mjs'
import { LEGACY_FILE_BYTES, LEGACY_FILE_SHA256 } from '../helpers/legacy-storage-seed.mjs'
import { createNodeSqliteDriver } from '../helpers/node-sqlite-driver.mjs'
import { createMemoryDurablePort } from '../helpers/memory-durable-port.mjs'

installTsResolve()
installEndpointsGlobals()

const SCHEMA = 'packages/infrastructure/src/storage/sqlite/dbSchema.ts'
const REPOSITORY = 'packages/infrastructure/src/storage/sqlite/repository.ts'
const BRIDGE = 'packages/infrastructure/src/migration/bridge/index.ts'
const RUNTIME = 'packages/infrastructure/src/migration/bridge/runtime.ts'

const schema = await loadTsModule(SCHEMA)
const repository = await loadTsModule(REPOSITORY)
const bridge = await loadTsModule(BRIDGE)
const runtimeModule = await loadTsModule(RUNTIME)

const { IDBFactory } = await import('fake-indexeddb')

// ───────────────────────── 旧库（v15）种子 ─────────────────────────
//
// 形状按线上 2.0.2 的真实落盘来写（`chat-demo` 一个 store 里塞整份会话对象，消息挂在
// `messages` 数组里）——不是「用新代码写一遍再读」，那会变成自证。

const T0 = 1700000000000
const LEGACY_DB = 'chat-demo'

const ATT1 = {
  id: 'att1',
  name: 'a.png',
  size: 3,
  isImage: true,
  mimeType: 'image/png',
  serverId: 'srv1',
  futureAttField: 'x',
}
const M1 = {
  id: 'm1',
  role: 'user',
  content: '你好',
  createdAt: T0 + 1,
  selectedChildId: 'm2',
  futureMsgField: 'keep-me',
  files: [ATT1],
}
const M2 = {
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
const S1 = {
  id: 's1',
  title: '旧会话一',
  createdAt: T0,
  updatedAt: T0 + 5000,
  pinnedAt: T0 + 9000,
  rootMessageId: 'm1',
  futureSessionField: { a: 1, b: [1, 2], c: null },
  messages: [M1, M2],
}
const S2 = { id: 's2', title: '分支会话', createdAt: T0 + 100, updatedAt: T0 + 200, branchOf: { sessionId: 's1', messageId: 'm1' }, messages: [] }
const S3 = { id: 's3', title: '空白分支', createdAt: T0 + 300, updatedAt: T0 + 400, branchOf: { sessionId: 's1', messageId: null }, messages: [] }

/** v15 的 9 个 store（两张 staging 表在旧库里天然是空的）。 */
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

const LEGACY_DATA = {
  sessions: [S1, S2, S3],
  sessionSummaries: [
    { id: 's1', title: '旧会话一', createdAt: T0, updatedAt: T0 + 5000, pinnedAt: T0 + 9000 },
    { id: 's2', title: '分支会话', createdAt: T0 + 100, updatedAt: T0 + 200 },
    { id: 's3', title: '空白分支', createdAt: T0 + 300, updatedAt: T0 + 400 },
  ],
  // 附件原件：旧库里就是 `files` store 里的 `blob` 字段
  files: [{ id: 'att1', blob: LEGACY_FILE_BYTES }],
  // v13 起的文档附件元数据（解析全文靠它把 sha256 对到附件 id）
  attachments: [
    { id: 'att1', filename: 'a.png', mimeType: 'image/png', size: 3, sha256: LEGACY_FILE_SHA256, createdAt: T0 + 3 },
  ],
  attachmentTexts: [{ key: `${LEGACY_FILE_SHA256}:pdf-v1`, content: '解析出来的文本', status: 'ok', charCount: 7, updatedAt: T0 + 4 }],
  // v14 起的窗口记忆：一条带显式 sessionId/key，一条只有复合主键（两条路径都要能落）
  sessionMemory: [
    { id: 's1:derived:v1', sessionId: 's1', key: 'derived:v1', content: '[{"id":"d1"}]', updatedAtMs: T0 + 12 },
    { id: 's1:pinned:u1', content: '记住这个', derivedSummary: '摘要S', vector: new Uint8Array([9, 8]), updatedAtMs: T0 + 13 },
  ],
  // 聊天背景图：`files` 之外的二进制（走 `asset:appAssets:<key>:blob` 通道）
  appAssets: [{ key: 'chat-background', blob: new Uint8Array([7, 7, 7, 7]), updatedAt: T0 + 20 }],
}

const sha256Hex = (bytes) => createHash('sha256').update(bytes).digest('hex')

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

const legacySettings = () => ({
  readAll: async () => ({ 'chat-demo:locale': 'zh', 'chat-demo:theme-preference': 'dark' }),
})

const freeDisk = () => ({ freeBytes: async () => 1 << 30 })

/**
 * 建一个「旧库 + 主库」的环境。
 *
 * `sessions` 可替换：坏行用例要造出「导出/落 staging 都过得去、搬到主库才炸」的行
 * （例如 role 不是 user/assistant）——这类行必须失败，而不是被静默跳过。
 */
const harness = async ({ sessions = LEGACY_DATA.sessions } = {}) => {
  const driver = createNodeSqliteDriver()
  await schema.applySqliteSchema(driver, { now: () => T0 })
  const factory = new IDBFactory()
  await seedLegacyIdb({
    factory,
    dbName: LEGACY_DB,
    version: 15,
    stores: LEGACY_STORES,
    data: { ...LEGACY_DATA, sessions },
  })
  const journal = memoryJournal()
  const repo = repository.createSqliteSessionRepository(driver, { now: () => T0 })
  const countOf = async (table) => {
    const row = await (await driver.prepare(`SELECT COUNT(*) AS n FROM ${table}`)).get()
    return Number(row.n)
  }
  return { driver, factory, journal, repo, countOf }
}

const depsOf = async (env) => {
  const staging = await bridge.createSqliteStaging(env.driver)
  const deps = {
    clock: { now: () => T0 },
    ids: { next: () => 'attempt-1' },
    checksum: { sha256: async (bytes) => sha256Hex(bytes) },
    source: { factory: env.factory },
    settings: legacySettings(),
    staging,
    disk: freeDisk(),
    journalStore: env.journal,
  }
  return { staging, deps }
}

// ───────────────────────── [1] 正常成功 ─────────────────────────

test('[1] 旧 v15 库 → 主库：读路径读回来的就是旧库里那份，附件字节逐字节相同', async () => {
  const env = await harness()
  const runtime = await runtimeModule.createBridgeRuntime({
    driver: env.driver,
    legacyFactory: env.factory,
    journalStore: env.journal,
    settings: legacySettings(),
    disk: freeDisk(),
    now: () => T0,
  })

  const outcome = await runtimeModule.migrateLegacyIdbToMain(runtime)
  assert.equal(outcome.status, 'migrated', `迁移结局必须是 migrated，实际 ${JSON.stringify(outcome)}`)
  assert.equal(outcome.applied.sessions, 3)
  assert.equal(outcome.applied.messages, 2)
  assert.equal(outcome.applied.blocks, 2)
  assert.equal(outcome.applied.messageAttachments, 1)
  assert.equal(outcome.applied.fileObjects, 1)
  assert.equal(outcome.applied.attachmentTexts, 1)
  assert.equal(outcome.applied.memoryRows, 2)
  assert.equal(outcome.applied.appAssets, 1)

  // ① 会话与消息：用**读路径**读回来，逐字段等于旧库里那份。
  //    这一条同时钉住了 `message_key` 的分隔符（拼错就读不到 blocks/files）。
  assert.deepEqual(await env.repo.loadSessionSummaries(), EXPECT_SUMMARIES)
  assert.deepEqual(await env.repo.loadSession('s1'), EXPECT_S1)
  assert.deepEqual(await env.repo.loadSession('s2'), EXPECT_S2)
  assert.deepEqual(await env.repo.loadSession('s3'), EXPECT_S3)

  // ② 附件原件：字节逐字节相同、MIME 与原路径标记照旧（兼容窗口的老读法）
  const blob = await env.repo.loadFile('att1')
  assert.ok(blob instanceof Blob, '附件原件必须能作为 Blob 读出来')
  assert.equal(blob.type, 'image/png')
  assert.deepEqual([...new Uint8Array(await blob.arrayBuffer())], [...LEGACY_FILE_BYTES])
  assert.equal(blob.originalSource, 'legacy-bytes')

  // ③ 背景图字节也搬过去了（`files` 之外的二进制通道）
  const asset = await (await env.driver.prepare('SELECT bytes, mime_type FROM app_assets WHERE key = ?')).get(['chat-background'])
  assert.deepEqual([...asset.bytes], [7, 7, 7, 7])

  // ④ 解析全文挂在正确的附件上（sha256 → 旧 attachments 记录的 id）
  const text = await (
    await env.driver.prepare('SELECT attachment_id, parser_version, status, char_count, content FROM attachment_texts')
  ).get()
  assert.deepEqual({ ...text }, {
    attachment_id: 'att1',
    parser_version: 'pdf-v1',
    status: 'ok',
    char_count: 7,
    content: '解析出来的文本',
  })

  // ⑤ 旧库一个字节都没动（迁移是只读的）
  const legacySessions = await new Promise((resolve, reject) => {
    const request = env.factory.open(LEGACY_DB)
    request.onsuccess = () => {
      const db = request.result
      const tx = db.transaction('sessions', 'readonly')
      const all = tx.objectStore('sessions').getAll()
      all.onsuccess = () => {
        db.close()
        resolve(all.result)
      }
      all.onerror = () => reject(all.error)
    }
    request.onerror = () => reject(request.error)
  })
  assert.equal(legacySessions.length, 3, '迁移不得改动 / 清空旧 IDB')

  // ⑥ staging 留在主库里（重放与排障的证据），且见证人 `committed_at` 已写
  assert.ok((await env.countOf('bridge_stg_rows')) > 0)
  assert.ok((await env.countOf('bridge_stg_meta')) >= 5)
  const staging = await bridge.createSqliteStaging(env.driver)
  assert.ok((await staging.readMeta('committed_at')) !== undefined, 'committed_at 见证人必须已写')
})

// ───────────────────────── [2] 幂等 ─────────────────────────

test('[2] 幂等：再跑一次是 noop；就算直接再 apply 一遍，行数也不翻倍', async () => {
  const env = await harness()
  const runtime = await runtimeModule.createBridgeRuntime({
    driver: env.driver,
    legacyFactory: env.factory,
    journalStore: env.journal,
    settings: legacySettings(),
    disk: freeDisk(),
    now: () => T0,
  })
  assert.equal((await runtimeModule.migrateLegacyIdbToMain(runtime)).status, 'migrated')

  const before = {
    sessions: await env.countOf('sessions'),
    messages: await env.countOf('messages'),
    blocks: await env.countOf('message_blocks'),
    attachments: await env.countOf('message_attachments'),
    meta: await env.countOf('attachment_meta'),
    files: await env.countOf('file_objects'),
    texts: await env.countOf('attachment_texts'),
    memory: await env.countOf('session_memory'),
    assets: await env.countOf('app_assets'),
  }

  // ① 第二次进入：见证人与 journal 都已在 ⇒ noop，一个字都不写
  const second = await runtimeModule.migrateLegacyIdbToMain(runtime)
  assert.equal(second.status, 'already-migrated', `第二次必须是 already-migrated，实际 ${JSON.stringify(second)}`)

  // ② 绕过见证人直接再搬一遍：按主键 upsert ⇒ 还是原来那些行
  const staging = await bridge.createSqliteStaging(env.driver)
  await bridge.applyStagedToTarget({
    driver: env.driver,
    staging: {
      ...staging,
      readAll(table) {
        assert.ok(['legacy_attachments', 'attachments', 'settings'].includes(table), `unexpected bulk read: ${table}`)
        return staging.readAll(table)
      },
    },
    checksum: { sha256: async (bytes) => sha256Hex(bytes) },
    now: () => T0,
  })
  const after = {
    sessions: await env.countOf('sessions'),
    messages: await env.countOf('messages'),
    blocks: await env.countOf('message_blocks'),
    attachments: await env.countOf('message_attachments'),
    meta: await env.countOf('attachment_meta'),
    files: await env.countOf('file_objects'),
    texts: await env.countOf('attachment_texts'),
    memory: await env.countOf('session_memory'),
    assets: await env.countOf('app_assets'),
  }
  assert.deepEqual(after, before, '重放不得产生重复行')
  assert.deepEqual(after, {
    sessions: 3,
    messages: 2,
    blocks: 2,
    attachments: 1,
    meta: 1,
    files: 1,
    texts: 1,
    memory: 2,
    assets: 1,
  })
})

// ───────────────────────── [3] 中途失败：不留半空库 ─────────────────────────

test('[3] 中途失败：主库整体回滚（不是搬了一半），旧数据仍可读，journal 记 apply-failed', async () => {
  // s2 的消息 role 是 'system'：导出与落 staging 都过得去（它们不改写业务字段），
  // 到「搬进主库」这一步才炸 —— 正是要验的顺序。
  const broken = [
    S1,
    { ...S2, messages: [{ id: 'm9', role: 'system', content: 'x', createdAt: T0 + 150 }] },
    S3,
  ]
  const env = await harness({ sessions: broken })
  const runtime = await runtimeModule.createBridgeRuntime({
    driver: env.driver,
    legacyFactory: env.factory,
    journalStore: env.journal,
    settings: legacySettings(),
    disk: freeDisk(),
    now: () => T0,
  })

  const outcome = await runtimeModule.migrateLegacyIdbToMain(runtime)
  assert.equal(outcome.status, 'failed')
  assert.equal(outcome.code, 'apply-failed')
  assert.match(outcome.message, /messages\.role/, '失败原因要指名道姓（表.字段）')

  // ① 主库一条都不留：s1 在事务里已经写过了，也必须被回滚掉
  assert.equal(await env.countOf('sessions'), 0)
  assert.equal(await env.countOf('messages'), 0)
  assert.equal(await env.countOf('message_blocks'), 0)
  assert.equal(await env.countOf('attachment_meta'), 0)
  assert.equal(await env.countOf('file_objects'), 0)
  assert.equal(await env.countOf('app_assets'), 0)
  assert.equal(await env.repo.loadSession('s1'), undefined)

  // ② 旧数据仍在旧库里，可读 —— 用户不是「数据没了」，而是「还没迁完」
  const legacyRows = await new Promise((resolve, reject) => {
    const request = env.factory.open(LEGACY_DB)
    request.onsuccess = () => {
      const db = request.result
      const tx = db.transaction('sessions', 'readonly')
      const all = tx.objectStore('sessions').getAll()
      all.onsuccess = () => {
        db.close()
        resolve(all.result)
      }
      all.onerror = () => reject(all.error)
    }
    request.onerror = () => reject(request.error)
  })
  assert.equal(legacyRows.length, 3)

  // ③ journal 里留下可排障的失败记录（不是「静默什么都没发生」）
  const journalText = env.journal.map.get(runtimeModule.BRIDGE_JOURNAL_KEY)
  assert.ok(typeof journalText === 'string' && journalText.length > 0, 'journal 必须落盘')
  // journal 是 JSONL：首行是头，之后每次尝试一行
  const lines = journalText.split('\n').filter((line) => line.trim().length > 0)
  const entries = lines.slice(1).map((line) => JSON.parse(line))
  assert.equal(entries.at(-1).failure.code, 'apply-failed')
  assert.equal(entries.at(-1).outcome, 'failed')
})

// ───────────────────────── [4] 坏行 = 显式失败 ─────────────────────────

test('[4] 坏行显式失败：字段形状不对 / 附件字节缺失都抛 BridgeApplyError，不静默跳过', async () => {
  // (a) 消息 role 不在 user/assistant 里 —— 主库 CHECK 只接受两者，猜就是改用户数据
  const broken = [S1, { ...S2, messages: [{ id: 'm9', role: 'system', content: 'x', createdAt: T0 + 150 }] }, S3]
  const env = await harness({ sessions: broken })
  const { staging, deps } = await depsOf(env)
  const source = bridge.createIdbLegacySource({ factory: env.factory, dbName: LEGACY_DB })
  const stageDeps = { ...deps, source }
  const snapshot = await bridge.exportLegacySnapshot(stageDeps)
  await bridge.stageSnapshot(stageDeps, snapshot)

  let roleError
  await assert.rejects(
    () =>
      bridge.applyStagedToTarget({
        driver: env.driver,
        staging,
        checksum: { sha256: async (bytes) => sha256Hex(bytes) },
        now: () => T0,
      }),
    (error) => {
      assert.ok(error instanceof bridge.BridgeApplyError, `必须抛 BridgeApplyError，实际 ${error?.constructor?.name}`)
      assert.equal(error.table, 'messages')
      assert.equal(error.field, 'role')
      assert.match(error.message, /无法无损映射/)
      roleError = error
      return true
    },
  )
  assert.equal(roleError.table, 'messages')
  assert.equal(await env.countOf('sessions'), 0, '失败时主库不得留下任何部分写入')

  // (b) 附件字节缺失（staging 里有账、没有字节） —— 宁可失败，也不写一条空附件
  const ok = await harness()
  const okDeps = await depsOf(ok)
  const okSource = bridge.createIdbLegacySource({ factory: ok.factory, dbName: LEGACY_DB })
  const okStageDeps = { ...okDeps.deps, source: okSource }
  const okSnapshot = await bridge.exportLegacySnapshot(okStageDeps)
  await bridge.stageSnapshot(okStageDeps, okSnapshot)

  const bytesMissing = {
    ...okDeps.staging,
    readOriginal: async (fileId) => (fileId === 'att1' ? undefined : okDeps.staging.readOriginal(fileId)),
  }
  let bytesError
  await assert.rejects(
    () =>
      bridge.applyStagedToTarget({
        driver: ok.driver,
        staging: bytesMissing,
        checksum: { sha256: async (bytes) => sha256Hex(bytes) },
        now: () => T0,
      }),
    (error) => {
      assert.ok(error instanceof bridge.BridgeApplyError)
      assert.equal(error.table, 'file_objects')
      assert.equal(error.field, 'bytes')
      bytesError = error
      return true
    },
  )
  assert.equal(bytesError.field, 'bytes')
  assert.equal(await ok.countOf('sessions'), 0, '字节缺失时主库不得留下任何部分写入')
  assert.equal(await ok.countOf('attachment_meta'), 0)
})


test('[#294] staged file paths are verified before SQLite publication and failure is retryable', async () => {
  const env = await harness()
  const { staging, deps } = await depsOf(env)
  const source = bridge.createIdbLegacySource({ factory: env.factory, dbName: LEGACY_DB })
  const stageDeps = { ...deps, source }
  const snapshot = await bridge.exportLegacySnapshot(stageDeps)
  await bridge.stageSnapshot(stageDeps, snapshot)
  let reject = true
  const stagedObjects = {
    scopeId: 'isolated-test',
    async logicalPathOf(id) { return `verified-stage/${id}` },
    store: {
      async putObject(scope, input, options) {
        assert.equal(scope, 'isolated-test')
        assert.deepEqual(input, { logicalPath: 'verified-stage/att1' })
        assert.equal(options.preserveExisting, true)
        return { sha256: LEGACY_FILE_SHA256, byteLength: LEGACY_FILE_BYTES.length, storagePath: 'objects/test', deduplicated: false }
      },
      async verifyObject() { if (reject) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); return 'ok' },
    },
  }
  const run = () => bridge.applyStagedToTarget({
    driver: env.driver,
    staging: { ...staging, async readOriginal(id) {
      if (id === 'att1') throw new Error('must not materialize staged attachment')
      return staging.readOriginal(id)
    } },
    checksum: { sha256: async (bytes) => sha256Hex(bytes) },
    now: () => T0,
    stagedObjects,
  })
  try {
    await assert.rejects(run(), { code: 'ENOSPC' })
    assert.equal(await env.countOf('sessions'), 0)
    assert.equal(await env.countOf('file_objects'), 0)
    reject = false
    const result = await run()
    assert.equal(result.fileObjects, 1)
    const row = await (await env.driver.prepare('SELECT storage_path, bytes FROM file_objects WHERE attachment_id = ?')).get(['att1'])
    assert.equal(row.storage_path, 'objects/test')
    assert.equal(row.bytes.byteLength, 0)
    const { reconcileAndPublishLegacyOriginals, sweepInterruptedLegacyOriginals } = await loadTsModule('apps/mobile/src/shell/adapters/legacyIdbOriginalPublish.ts')
    const { createContentAddressedStore } = await loadTsModule('packages/infrastructure/src/filesystem/content-store.ts')
    const files = createMemoryDurablePort().port
    const attempt = '00000000-0000-0000-0000-000000000001'
    const logicalPath = `legacy-import/${attempt}/6.blob`
    const orphan = 'legacy-import/00000000-0000-0000-0000-000000000002/6.blob'
    await files.writeBytes(logicalPath, LEGACY_FILE_BYTES)
    await files.writeBytes(orphan, LEGACY_FILE_BYTES)
    await staging.transaction((tx) => tx.putMeta('legacy_originals_sealed_v1', JSON.stringify({ attempt, originals: [{
      store: 'files', key: 'att1', field: 'blob', logicalPath, byteLength: LEGACY_FILE_BYTES.length, sha256: LEGACY_FILE_SHA256,
    }] })))
    await sweepInterruptedLegacyOriginals(files, staging)
    assert.equal(await files.exists(orphan), false)
    assert.equal(await files.exists(logicalPath), true)
    const hashFile = async (path) => {
      const bytes = await files.readBytes(path)
      return { sha256: sha256Hex(bytes), byteLength: bytes.byteLength }
    }
    const store = createContentAddressedStore({ files: { ...files, hashFile }, hash: async (bytes) => sha256Hex(bytes), now: () => T0 })
    const content = { store, scopeId: 'sealed-readback' }
    const publish = () => reconcileAndPublishLegacyOriginals({
      target: { driver: env.driver, staging, checksum: { sha256: async (bytes) => sha256Hex(bytes) }, now: () => T0 },
      snapshot, manifestStage: staging, files: { hashFile }, content,
    })
    await files.writeBytes(logicalPath, Uint8Array.from(LEGACY_FILE_BYTES, (x) => x ^ 255))
    await assert.rejects(publish(), /reconciliation/)
    await files.writeBytes(logicalPath, LEGACY_FILE_BYTES)
    await publish()
    const repo = repository.createSqliteSessionRepository(env.driver, { objects: content })
    assert.deepEqual(await repo.loadSession('s1'), EXPECT_S1)
    assert.deepEqual(new Uint8Array(await (await repo.loadFile('att1')).arrayBuffer()), LEGACY_FILE_BYTES)
  } finally {
    await source.close()
    await env.driver.close()
  }
})

test('[#294] decoder frames drive business staging, reconciliation and repository publication', async () => {
  const env = await harness()
  const { staging, deps } = await depsOf(env)
  const old = bridge.createIdbLegacySource({ factory: env.factory, dbName: LEGACY_DB })
  const { prepareSealedLegacyUnits } = await loadTsModule('apps/mobile/src/shell/adapters/legacyIdbBusinessStage.ts')
  const { createContentAddressedStore } = await loadTsModule('packages/infrastructure/src/filesystem/content-store.ts')
  const base = createMemoryDurablePort().port
  const files = { ...base,
    async hashFile(path) {
      const bytes = await base.readBytes(path)
      return { byteLength: bytes.byteLength, sha256: sha256Hex(bytes) }
    },
    async openNewWriter(path) {
      const parts = []
      return { async write(bytes) { parts.push(bytes) }, async close() { await base.writeBytes(path, Buffer.concat(parts)) },
        async discard() { await base.remove(path) } }
    },
  }
  const largeTitle = 's'.repeat(9 * 1024 * 1024)
  const packet = (unit, data) => {
    const encoded = Buffer.from(unit === 'blob' ? data : JSON.stringify(data))
    const parts = []
    const limit = 360 * 1024
    for (let offset = 0; offset < encoded.length || offset === 0; offset += limit) {
      parts.push({ unit, part: parts.length, end: offset + limit >= encoded.length,
        data: encoded.subarray(offset, offset + limit).toString('base64') })
    }
    return parts
  }
  try {
    const storeNames = await old.storeNames()
    const units = [packet('database', { dbName: LEGACY_DB, version: await old.version(), storeNames }),
      packet('setting', { key: 'chat-demo:theme-preference', value: 'dark' })]
    for (const name of storeNames) {
      const keyPath = bridge.legacyPrimaryKeyOf(name)
      units.push(packet('store', { name, keyPath }))
      for (const legacy of await old.readAll(name)) {
        const row = { ...legacy }
        const binaries = []
        for (const [field, value] of Object.entries(row)) {
          if (value && typeof value.arrayBuffer === 'function' && typeof value.size === 'number') {
            delete row[field]
            binaries.push([field, value])
          } else if (ArrayBuffer.isView(value)) {
            delete row[field]
            binaries.push([field, { size: value.byteLength, type: '', arrayBuffer: async () => value }])
          }
        }
        if (name === 'sessions' && row.id === 's2') row.title = largeTitle
        units.push(packet('row', { name, row }))
        for (const [field, blob] of binaries) {
          units.push(packet('blob-meta', { name, field, key: row[keyPath], mime: blob.type, bytes: blob.size }))
          units.push(packet('blob', await blob.arrayBuffer()))
        }
      }
    }
    const frames = units.flat().map((unit, seq) => JSON.stringify({ kind: 'legacy-idb-stage-v1', ok: true, seq, units: [unit] }))
    const payload = frames.join('')
    const attempt = '00000000-0000-0000-0000-000000000031'
    const wireHash = createHash('sha256')
    const store = createContentAddressedStore({ files, now: () => T0, hash: async (bytes) => sha256Hex(bytes) })
    const content = { store, scopeId: 'sealed-business-fixture' }
    const prepared = await prepareSealedLegacyUnits({ files, staging, attempt, source: { dbName: LEGACY_DB, origin: 'https://localhost', locationId: 'old' },
        digest: { update: (frame) => wireHash.update(frame), finish: () => wireHash.digest('hex') },
        native: {
          async open() { return JSON.stringify({ ok: true, stageHandle: attempt, stageDigest: sha256Hex(Buffer.from(payload)),
            batches: frames.length, bytes: Buffer.byteLength(payload), stageProtocol: 'units-v1', messages: [] }) },
          async pull(_, seq) { return frames[seq] },
          async release() { return true },
        },
    }, deps.checksum)
    const readBack = bridge.createSqliteTargetReadBackPort(env.driver, { objects: content })
    const probe = { ...bridge.createSqliteTargetProbePort(env.driver, { objects: content }),
      async tombstonedSessions() { return ['s3'] }, async scopeErased() { return false },
    }
    const writes = new Map()
    const durableJournal = await bridge.createSqliteBridgeJournalStore(env.driver)
    const { readVerifiedNativeBridgeCommit } = await loadTsModule('apps/mobile/src/shell/adapters/nativeMigrationReceipt.ts')
    const options = { ...prepared, driver: env.driver, staging,
      journalStore: durableJournal, disk: deps.disk, checksum: deps.checksum, probe, readBack,
      settingsTarget: { async writeSetting(key, value) { writes.set(key, value) } },
      scopeId: content.scopeId, stagedObjects: { ...content, logicalPathOf: prepared.logicalPathOf },
    }
    const runtime = await bridge.createNativeBridgeRuntime(options)
    const migrated = await runtime.migrate()
    assert.equal(migrated.status, 'migrated', JSON.stringify(migrated))
    assert.equal(writes.get('chat-demo:theme-preference'), 'dark')
    const journal = await bridge.readBridgeJournal(durableJournal)
    assert.equal(journal.kind, 'ok')
    const entry = journal.journal.entries.at(-1)
    await bridge.writeBridgeJournal(durableJournal, { ...bridge.emptyBridgeJournal(), entries: [{
      seq: 1, attemptId: entry.attemptId, sourceVersion: entry.sourceVersion, targetVersion: entry.targetVersion,
      startedAt: entry.startedAt, sourceFingerprint: entry.sourceFingerprint, outcome: 'running', phase: 'committing',
    }] })
    await assert.rejects(readVerifiedNativeBridgeCommit(env.driver, { sourceVersion: 15 }), /commit-unverified/)
    const changeVector = await env.driver.prepare('UPDATE session_memory SET vector = ? WHERE session_id = ? AND memory_key = ?')
    await changeVector.run([Uint8Array.of(0), 's1', 'pinned:u1'])
    const corrupt = await (await bridge.createNativeBridgeRuntime(options)).migrate()
    assert.equal(corrupt.status, 'failed')
    await assert.rejects(readVerifiedNativeBridgeCommit(env.driver, { sourceVersion: 15 }), /commit-unverified/)
    await changeVector.run([Uint8Array.of(9, 8), 's1', 'pinned:u1'])
    writes.clear()
    const restarted = await (await bridge.createNativeBridgeRuntime(options)).migrate()
    assert.equal(restarted.status, 'already-migrated', JSON.stringify(restarted))
    assert.equal(restarted.recovered, true)
    assert.equal(restarted.journalRepaired, true)
    const receiptEvidence = await readVerifiedNativeBridgeCommit(env.driver, { sourceVersion: 15 })
    assert.equal(receiptEvidence.last.attemptId, entry.attemptId)
    assert.equal(writes.get('chat-demo:theme-preference'), 'dark')
    const repo = repository.createSqliteSessionRepository(env.driver, { objects: content })
    assert.deepEqual(await repo.loadSession('s1'), EXPECT_S1)
    assert.deepEqual(await repo.loadSession('s2'), { ...EXPECT_S2, title: largeTitle })
    assert.equal(await repo.loadSession('s3'), undefined)
    assert.deepEqual(new Uint8Array(await (await repo.loadFile('att1')).arrayBuffer()), LEGACY_FILE_BYTES)
    const asset = await (await env.driver.prepare('SELECT bytes FROM app_assets WHERE key = ?')).get(['chat-background'])
    assert.deepEqual(asset.bytes, Uint8Array.of(7, 7, 7, 7))
    const memory = await (await env.driver.prepare('SELECT vector FROM session_memory WHERE session_id = ? AND memory_key = ?')).get(['s1', 'pinned:u1'])
    assert.deepEqual(memory.vector, Uint8Array.of(9, 8))
    const preference = await staging.findRow('settings', 'chat-demo:theme-preference')
    assert.equal(preference.value, 'dark')
    assert.equal(preference.explicit, true)
  } finally { await old.close(); await env.driver.close() }
})
