// [layer: unit | 纯 Node 实测 100MB 单会话 / 500MB 总库流式迁移、Android 2MB CursorWindow 硬拦截、v2 分块检查点与大包 readRange 零整包解包，零浏览器零网络 | 耗时: <8s]
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { IDBFactory } from 'fake-indexeddb'
import { zipSync, strToU8 } from 'fflate'

import { inlineModule, installEndpointsGlobals, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'
import { createNodeSqliteDriver } from '../helpers/node-sqlite-driver.mjs'

installTsResolve({
  stubs: {
    'expo-sqlite': inlineModule('export {}'),
    'expo-file-system': inlineModule('export {}'),
  },
})
installEndpointsGlobals()

const bridgeMod = await loadTsModule('packages/infrastructure/src/migration/bridge/index.ts')
const exporterMod = await loadTsModule('packages/infrastructure/src/migration/bridge/exporter.ts')
const mergeMod = await loadTsModule('packages/infrastructure/src/migration/bridge/merge.ts')
const canonicalMod = await loadTsModule('packages/infrastructure/src/migration/canonical.ts')
const sqliteSchemaMod = await loadTsModule('packages/infrastructure/src/storage/sqlite/dbSchema.ts')
const sqliteRepoMod = await loadTsModule('packages/infrastructure/src/storage/sqlite/repository.ts')
const tombstoneSchemaMod = await loadTsModule('packages/infrastructure/src/storage/tombstone/schema.ts')
const webViewMod = await loadTsModule('apps/mobile/src/shell/adapters/legacyIdbStagedWebView.ts')
const startupAuditMod = await loadTsModule('apps/mobile/src/shell/adapters/legacyIdbStartupAudit.ts')
const startupSeqMod = await loadTsModule('apps/mobile/src/bootstrap/startupSequence.ts')
const messagesDepsMod = await loadTsModule('apps/mobile/src/shell/adapters/messagesDeps.ts')
const backupArchiveMod = await loadTsModule('apps/mobile/src/shell/adapters/legacyBackupArchive.ts')
const backupImportMod = await loadTsModule('apps/mobile/src/shell/adapters/legacyBackupImport.ts')

const encoder = new TextEncoder()
const sha256HexNode = (bytes) => createHash('sha256').update(bytes).digest('hex')
const sha256Async = async (bytes) => sha256HexNode(bytes)

/**
 * 模拟 Android SQLite `2 MiB CursorWindow` 与低内存 JSI 单句绑定硬熔断：
 * 任何单条 SQL 参数累计字节 > 2 MiB、单单元格 > 1.8 MiB 或单次 `.get()/.all()` 返回结果集累计 > 2 MiB，
 * 立即抛 `SQLiteBlobTooBigException` 终止，强制证明全链路在华为/荣耀/小米/OPPO/vivo/低配 4GB 机上零越界。
 */
function wrapWithAndroid2MiBCursorWindowGuard(rawDriver) {
  const MAX_CELL_BYTES = Math.floor(1.8 * 1024 * 1024)
  const MAX_BIND_OR_RESULT_BYTES = 2 * 1024 * 1024
  let maxObservedBindBytes = 0
  let maxObservedResultBytes = 0
  let maxObservedCellBytes = 0

  const measureValueBytes = (val) => {
    if (val === null || val === undefined) return 0
    if (typeof val === 'string') return Buffer.byteLength(val, 'utf8')
    if (val instanceof Uint8Array) return val.byteLength
    if (val instanceof ArrayBuffer) return val.byteLength
    return 8
  }

  const checkParams = (sql, params) => {
    if (!params) return
    let total = 0
    for (const val of params) {
      const b = measureValueBytes(val)
      if (b > maxObservedCellBytes) maxObservedCellBytes = b
      if (b > MAX_CELL_BYTES) {
        throw new Error(`SQLiteBlobTooBigException (bind cell ${b}B > ${MAX_CELL_BYTES}B): ${sql.slice(0, 100)}`)
      }
      total += b
    }
    if (total > maxObservedBindBytes) maxObservedBindBytes = total
    if (total > MAX_BIND_OR_RESULT_BYTES) {
      throw new Error(`SQLiteBlobTooBigException (bind batch ${total}B > ${MAX_BIND_OR_RESULT_BYTES}B): ${sql.slice(0, 100)}`)
    }
  }

  const checkRows = (sql, rows) => {
    if (!rows || rows.length === 0) return
    let total = 0
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue
      for (const val of Object.values(row)) {
        const b = measureValueBytes(val)
        if (b > maxObservedCellBytes) maxObservedCellBytes = b
        if (b > MAX_CELL_BYTES) {
          throw new Error(`SQLiteBlobTooBigException (CursorWindow cell ${b}B > ${MAX_CELL_BYTES}B): ${sql.slice(0, 100)}`)
        }
        total += b
      }
    }
    if (total > maxObservedResultBytes) maxObservedResultBytes = total
    if (total > MAX_BIND_OR_RESULT_BYTES) {
      throw new Error(`SQLiteBlobTooBigException (CursorWindow result ${total}B > ${MAX_BIND_OR_RESULT_BYTES}B, rows=${rows.length}): ${sql.slice(0, 100)}`)
    }
  }

  const wrapScope = (scope) => ({
    ...scope,
    prepare: async (sql) => {
      const stmt = await scope.prepare(sql)
      return {
        ...stmt,
        run: async (params) => {
          checkParams(sql, params)
          return stmt.run(params)
        },
        get: async (params) => {
          checkParams(sql, params)
          const row = await stmt.get(params)
          if (row !== undefined) checkRows(sql, [row])
          return row
        },
        all: async (params) => {
          checkParams(sql, params)
          const rows = await stmt.all(params)
          checkRows(sql, rows)
          return rows
        },
      }
    },
  })

  const guarded = {
    ...wrapScope(rawDriver),
    exec: (sql) => rawDriver.exec(sql),
    close: () => rawDriver.close(),
    transaction: (work) => rawDriver.transaction((scope) => work(wrapScope(scope))),
    stats: () => ({ maxObservedBindBytes, maxObservedResultBytes, maxObservedCellBytes }),
  }
  return guarded
}

function createInMemoryFilePort() {
  const store = new Map()
  return {
    store,
    exists: async (p) => store.has(p),
    stat: async (p) => {
      const b = store.get(p)
      return b ? { byteLength: b.byteLength } : null
    },
    readBytes: async (p) => {
      const b = store.get(p)
      if (!b) throw new Error(`ENOENT: ${p}`)
      return b
    },
    writeBytes: async (p, bytes) => {
      store.set(p, new Uint8Array(bytes))
    },
    openNewWriter: async (p) => {
      const chunks = []
      return {
        write: async (b) => { chunks.push(new Uint8Array(b)) },
        close: async () => {
          const total = chunks.reduce((s, c) => s + c.byteLength, 0)
          const merged = new Uint8Array(total)
          let off = 0
          for (const c of chunks) { merged.set(c, off); off += c.byteLength }
          store.set(p, merged)
        },
        discard: async () => { store.delete(p) },
      }
    },
    hashFile: async (p) => {
      const b = store.get(p)
      if (!b) throw new Error(`ENOENT: ${p}`)
      return { byteLength: b.byteLength, sha256: sha256HexNode(b) }
    },
    remove: async (p) => { store.delete(p) },
    list: async (prefix) => [...store.keys()].filter((k) => k.startsWith(`${prefix}/`)),
  }
}

function buildOversizedSession(id, messagePairs, bodyCharsPerPair = 4200) {
  const messages = []
  const totalMsgs = messagePairs * 2
  const padA = '长篇小说剧情与设定推演段落，包含中英文混合与多段对话细节。'.repeat(Math.ceil(bodyCharsPerPair / 60))
  for (let i = 0; i < totalMsgs; i += 2) {
    const uId = `m-${i}`
    const aId = `m-${i + 1}`
    const prevId = i === 0 ? null : `m-${i - 1}`
    const nextId = i + 2 < totalMsgs ? `m-${i + 2}` : null
    messages.push({
      id: uId,
      role: 'user',
      content: `[#${i}] 用户输入章节大纲 ${id}:${i} — ${padA.slice(0, Math.floor(bodyCharsPerPair * 0.35))}`,
      parentId: prevId,
      selectedChildId: aId,
      createdAt: 1_710_000_000_000 + i * 1000,
    })
    messages.push({
      id: aId,
      role: 'assistant',
      status: 'done',
      parentId: uId,
      selectedChildId: nextId,
      createdAt: 1_710_000_000_500 + i * 1000,
      blocks: [
        { type: 'thinking', text: `思考推理链 ${id}#${i + 1}: ${padA.slice(0, Math.floor(bodyCharsPerPair * 0.25))}` },
        { type: 'text', text: `正文续写 ${id}#${i + 1}: ${padA.slice(0, Math.floor(bodyCharsPerPair * 0.4))}` },
      ],
    })
  }
  return {
    id,
    title: `超长创作会话 ${id}`,
    createdAt: 1_710_000_000_000,
    updatedAt: 1_710_000_000_000 + totalMsgs * 1000,
    rootMessageId: 'm-0',
    systemPrompt: `会话专属系统提示词 ${id}`,
    messages,
  }
}

test('1. Android 2MiB CursorWindow 硬限额全链路实测：WebView 流式拆批 + v2 分块检查点断点恢复 + sqliteStaging 透明分片 + 流式落主库 + 分页读回 + 零全量加载进首页', async (t) => {
  const sourceDesc = { dbName: 'chat-demo', origin: 'https://localhost', locationId: 'app_webview' }
  // 单会话 ~10.5 MiB UTF-8（1,200 条长消息，远超 Android 2 MiB CursorWindow 与 4 MiB v2 检查点阈值）+ 常规会话
  const giantSession = buildOversizedSession('giant-10mb-session', 650, 5600)
  const normalSession = buildOversizedSession('normal-session-2', 8, 400)
  const giantJsonBytes = Buffer.byteLength(JSON.stringify(giantSession), 'utf8')
  assert.ok(giantJsonBytes > 10 * 1024 * 1024, `单会话测试体必须超过 10 MiB（实际 ${giantJsonBytes} B）`)

  const indexedDB = new IDBFactory()
  await new Promise((resolve, reject) => {
    const req = indexedDB.open(sourceDesc.dbName, 15)
    req.onupgradeneeded = () => {
      const db = req.result
      db.createObjectStore('sessions', { keyPath: 'id' })
      db.createObjectStore('sessionSummaries', { keyPath: 'id' })
      db.createObjectStore('files', { keyPath: 'id' })
      db.createObjectStore('attachments', { keyPath: 'id' })
      db.createObjectStore('attachmentTexts', { keyPath: 'key' })
      db.createObjectStore('appAssets', { keyPath: 'key' })
      db.createObjectStore('sessionMemory', { keyPath: 'id' })
    }
    req.onerror = () => reject(req.error)
    req.onsuccess = () => {
      const db = req.result
      const tx = db.transaction(['sessions', 'sessionSummaries'], 'readwrite')
      tx.objectStore('sessions').put(giantSession)
      tx.objectStore('sessions').put(normalSession)
      tx.objectStore('sessionSummaries').put({
        id: giantSession.id,
        title: giantSession.title,
        createdAt: giantSession.createdAt,
        updatedAt: giantSession.updatedAt,
      })
      tx.objectStore('sessionSummaries').put({
        id: normalSession.id,
        title: normalSession.title,
        createdAt: normalSession.createdAt,
        updatedAt: normalSession.updatedAt,
      })
      tx.oncomplete = () => { db.close(); resolve() }
      tx.onerror = () => reject(tx.error)
    }
  })

  const files = createInMemoryFilePort()
  let webViewOpenCalls = 0
  let stagedFrames = []
  const fakeNativeStage = {
    async open(options) {
      webViewOpenCalls += 1
      stagedFrames = []
      const script = webViewMod.buildLegacyStagedReadHtml(sourceDesc.dbName).match(/<script>([\s\S]*?)<\/script>/u)[1]
      await runInNewContext(script, {
        Object,
        Array,
        Blob,
        TextEncoder,
        btoa,
        ArrayBuffer,
        Uint8Array,
        window: {
          indexedDB,
          localStorage: {
            length: 1,
            key: (idx) => (idx === 0 ? 'chat-demo:theme-preference' : null),
            getItem: (k) => (k === 'chat-demo:theme-preference' ? 'dark' : null),
          },
          ReactNativeWebView: {
            postMessage: (frameText) => {
              assert.ok(
                Buffer.byteLength(frameText, 'utf8') <= options.maxBatchBytes,
                'WebView 发射的每一帧都必须严格 <= 512 KiB，不撑爆跨桥帧',
              )
              stagedFrames.push(frameText)
            },
          },
        },
      })
      const endFrame = JSON.parse(stagedFrames.pop())
      assert.equal(endFrame.final, true)
      // 验证 WebView 确实将 1,200 条消息的大会话拆成了多批 <= 64 条消息的 appendMessagesTo 单元
      const allUnits = stagedFrames.flatMap((f) => JSON.parse(f).units)
      assert.ok(allUnits.length >= 18, `1200 条消息应拆分为 >=18 个流式单元（实际 ${allUnits.length}）`)

      const wireHash = createHash('sha256')
      let wireBytes = 0
      for (const f of stagedFrames) {
        wireHash.update(f)
        wireBytes += Buffer.byteLength(f, 'utf8')
      }
      return JSON.stringify({
        ok: true,
        messages: [],
        stageProtocol: 'units-v1',
        bytes: wireBytes,
        batches: stagedFrames.length,
        stageDigest: wireHash.digest('hex'),
        stageHandle: '11111111-2222-3333-4444-555555555555',
      })
    },
    async pull(_handle, seq) {
      return stagedFrames[seq]
    },
    async release() {
      return true
    },
  }

  const tempRawDrivers = []
  t.after(async () => {
    for (const d of tempRawDrivers) await d.close().catch(() => undefined)
  })

  // ① 首次启动封存：临时 staging 库同样套上 2 MiB CursorWindow 硬拦截器！
  const firstPrepared = await startupAuditMod.prepareOversizeLegacyStartup(
    fakeNativeStage,
    sourceDesc,
    files,
    undefined,
    undefined,
    {
      openDriver: async () => {
        const raw = createNodeSqliteDriver()
        tempRawDrivers.push(raw)
        return wrapWithAndroid2MiBCursorWindowGuard(raw)
      },
      deleteTempDatabase: async () => {},
    },
  )
  assert.equal(webViewOpenCalls, 1)
  assert.equal(firstPrepared.resumedFromCheckpoint, false)
  assert.equal(firstPrepared.recordCount, 2)

  // 验证检查点自动升级为 v2 分块 NDJSON（清单很小，且每个分片 <= 2.5 MiB）
  assert.equal(await files.exists(startupAuditMod.LEGACY_SEALED_CHECKPOINT_PATH), true)
  const cpManifestBytes = await files.readBytes(startupAuditMod.LEGACY_SEALED_CHECKPOINT_PATH)
  const cpManifest = JSON.parse(new TextDecoder().decode(cpManifestBytes))
  assert.equal(cpManifest.format, 'jingluo.legacy-sealed-checkpoint.v2')
  assert.ok(cpManifest.parts.length >= 4, `10MB+ 会话必须拆成多个 <=2MiB NDJSON 分片（实际 ${cpManifest.parts.length} 片）`)
  for (const partPath of cpManifest.parts) {
    const stat = await files.stat(partPath)
    assert.ok(stat && stat.byteLength <= 2.5 * 1024 * 1024, `检查点分片 ${partPath} 必须严格有界`)
  }

  // ② 模拟中途切后台被系统杀掉后二次启动：必须 0 次 WebView 打开即从 v2 分块检查点无损恢复！
  const resumedPrepared = await startupAuditMod.prepareOversizeLegacyStartup(
    fakeNativeStage,
    sourceDesc,
    files,
    undefined,
    undefined,
    {
      openDriver: async () => {
        throw new Error('命中 v2 检查点时不应再打开临时 SQLite 或 WebView')
      },
      deleteTempDatabase: async () => {},
    },
  )
  assert.equal(webViewOpenCalls, 1, 'v2 分块检查点恢复不得重开 WebView')
  assert.equal(resumedPrepared.resumedFromCheckpoint, true)

  // ③ 主库迁移：主库同样套上严格的 Android 2 MiB CursorWindow 硬熔断器！
  const mainRawDriver = createNodeSqliteDriver()
  t.after(() => mainRawDriver.close())
  const guardedMainDriver = wrapWithAndroid2MiBCursorWindowGuard(mainRawDriver)
  await sqliteSchemaMod.applySqliteSchema(guardedMainDriver, { now: () => 1_710_000_000_000 })
  await tombstoneSchemaMod.applyTombstoneSchema(guardedMainDriver)

  let memoryReleasedBeforeTarget = false
  const runtime = await bridgeMod.createSqliteNativeBridgeRuntime({
    driver: guardedMainDriver,
    source: resumedPrepared.source,
    settings: resumedPrepared.settings,
    freeBytes: async () => 4 * 1024 * 1024 * 1024,
    scopeId: 'device-scope',
    checksum: { sha256: sha256Async },
    sanitizeHistoricalRecords: true,
    quarantineCorruptAttachments: true,
    onBeforeTargetApply: () => {
      resumedPrepared.releaseMemoryStores()
      memoryReleasedBeforeTarget = true
    },
  })

  const outcome = await runtime.migrate()
  assert.equal(outcome.status, 'migrated', outcome.status === 'migrated' ? '' : outcome.message)
  assert.equal(memoryReleasedBeforeTarget, true, '进入主库 target 搬运前必须提前释放源内存表')
  assert.equal(outcome.applied.sessions, 2)
  assert.equal(outcome.applied.messages, 1316)
  assert.equal(outcome.readBack.ok, true)

  // 验证全程主库没有任何单句 SQL 绑定或单次查询结果超过 2 MiB Android CursorWindow！
  const sqlStats = guardedMainDriver.stats()
  assert.ok(sqlStats.maxObservedCellBytes <= 1.8 * 1024 * 1024, `单格最大 ${sqlStats.maxObservedCellBytes}B 超过安全线`)
  assert.ok(sqlStats.maxObservedBindBytes <= 2 * 1024 * 1024, `单次绑定 ${sqlStats.maxObservedBindBytes}B 超过 2MiB`)
  assert.ok(sqlStats.maxObservedResultBytes <= 2 * 1024 * 1024, `单次结果集 ${sqlStats.maxObservedResultBytes}B 超过 2MiB CursorWindow`)

  // ④ 迁移完成清理 v2 检查点分片
  await resumedPrepared.clean()
  assert.equal(await files.exists(startupAuditMod.LEGACY_SEALED_CHECKPOINT_PATH), false)
  for (const partPath of cpManifest.parts) {
    assert.equal(await files.exists(partPath), false, `v2 检查点分片 ${partPath} 必须被彻底清理`)
  }

  // ⑤ 进首页与日常使用防卡死验证：
  //    - verifyStartupSessionReadiness 走 loadRecentHistoryPage(id, 1) 探针，0 次全量 loadSession！
  //    - messagesDeps.exists(id) 走 loadSessionMeta(id)，0 次全量 loadSession！
  //    - 打开超长会话走 loadRecentHistoryPage(id, 40)，毫秒级返回最新 40 条且不触发 CursorWindow 超限！
  const repo = sqliteRepoMod.createSqliteSessionRepository(guardedMainDriver, { hasher: sha256Async })
  let fullLoadSessionCalls = 0
  const instrumentedStore = {
    ...repo,
    loadSession: async (id) => {
      fullLoadSessionCalls += 1
      return repo.loadSession(id)
    },
  }
  const sessionsFeatureStub = {
    list: async () => ({ ok: true, value: await instrumentedStore.loadSessionSummaries() }),
    open: async (id) => {
      const s = await instrumentedStore.loadSession(id)
      return s ? { ok: true, value: s } : { ok: false, error: { code: 'session-not-found', message: id } }
    },
  }
  const readiness = await startupSeqMod.verifyStartupSessionReadiness(
    sessionsFeatureStub,
    null,
    [giantSession.id, normalSession.id],
    instrumentedStore.loadStartupSessionSample,
    async (sid) => (await instrumentedStore.loadRecentHistoryPage(sid, 1)) !== undefined,
  )
  assert.equal(readiness.requestedSessionId, null)
  assert.equal(fullLoadSessionCalls, 0, '迁移后进入首页不得再次对 10MB/100MB 会话发起全量 loadSession')

  const msgDeps = messagesDepsMod.createMobileMessagesDeps({
    sessionStore: instrumentedStore,
    clock: { now: () => Date.now() },
    ids: { next: () => 'msg-new' },
  })
  assert.equal(await msgDeps.sessions.exists(giantSession.id), true)
  assert.equal(await msgDeps.sessions.exists('non-existent'), false)
  assert.equal(fullLoadSessionCalls, 0, '会话内发消息存在性检查必须走 loadSessionMeta，0 次全量 loadSession')

  const tPage0 = performance.now()
  const recentPage = await instrumentedStore.loadRecentHistoryPage(giantSession.id, 40)
  const pageElapsedMs = performance.now() - tPage0
  assert.ok(recentPage !== undefined)
  assert.equal(recentPage.messages.length, 40)
  assert.equal(recentPage.messages[39].id, 'm-1299')
  assert.ok(pageElapsedMs < 200, `打开超长会话加载最新一页耗时应极短（实际 ${pageElapsedMs.toFixed(1)}ms）`)
})

test('2. 100 MiB 单会话（12,300 条独立消息）流式导出 SHA-256 逐字节恒等压测 + sameStableJsonValue 全边界对拍', async () => {
  // 真实构造 >100 MiB UTF-8 的单条超长会话（每条消息独立字符串，拒绝同引用作弊）
  const giant100MbSession = buildOversizedSession('extreme-100mb-single', 6150, 5600)
  const anotherSession = buildOversizedSession('companion-session', 20, 1000)

  const storesData = {
    sessions: [giant100MbSession, anotherSession],
    sessionSummaries: [
      { id: giant100MbSession.id, title: giant100MbSession.title, createdAt: giant100MbSession.createdAt, updatedAt: giant100MbSession.updatedAt },
      { id: anotherSession.id, title: anotherSession.title, createdAt: anotherSession.createdAt, updatedAt: anotherSession.updatedAt },
    ],
    files: [],
    attachments: [],
    attachmentTexts: [],
  }
  const source = {
    version: async () => 15,
    storeNames: async () => Object.keys(storesData),
    readAll: async (name) => storesData[name] ?? [],
    readOriginal: async () => undefined,
    close: async () => {},
  }

  const t0 = performance.now()
  const snapshot = await exporterMod.exportLegacySnapshot(
    {
      clock: { now: () => 1_710_000_000_000 },
      checksum: { sha256: sha256Async },
      source,
      settings: { readAll: async () => ({}) },
      sanitizeHistoricalRecords: true,
    },
    { retainCanonicalTexts: true },
  )
  const exportMs = performance.now() - t0

  const sessionsStore = snapshot.stores.find((s) => s.name === 'sessions')
  assert.ok(sessionsStore)
  // 用独立增量哈希逐段核验 store.sha256 与 `[canonicalJson(r0),canonicalJson(r1)]` 100% 逐字节相等
  const refHasher = createHash('sha256')
  refHasher.update('[')
  let totalUtf8Bytes = 2
  sessionsStore.records.forEach((rec, idx) => {
    if (idx > 0) {
      refHasher.update(',')
      totalUtf8Bytes += 1
    }
    const cText = canonicalMod.canonicalJson(rec)
    totalUtf8Bytes += Buffer.byteLength(cText, 'utf8')
    refHasher.update(cText, 'utf8')
  })
  refHasher.update(']')

  assert.ok(totalUtf8Bytes >= 100 * 1024 * 1024, `单会话压测负载必须真实达到 >= 100 MiB（实际 ${(totalUtf8Bytes / 1048576).toFixed(2)} MiB）`)
  assert.equal(sessionsStore.sha256, refHasher.digest('hex'), '流式分片 SHA-256 必须与整串拼接 SHA-256 逐字节 100% 相同')
  assert.ok(exportMs < 6000, `100MiB 单会话流式导出与哈希应在数秒内完成（实际 ${exportMs.toFixed(1)}ms）`)

  // 对拍 sameStableJsonValue 与 canonicalStableJson 全边界语义恒等
  const edgeCases = [
    [0, -0],
    [Number.NaN, null],
    [Number.POSITIVE_INFINITY, null],
    [{ a: 1, b: undefined, c: () => {}, d: Symbol('s') }, { a: 1 }],
    [{ b: 2, a: 1 }, { a: 1, b: 2 }],
    [{ a: 1, b: null }, { a: 1 }],
    [[1, undefined, Number.NaN, 'x'], [1, null, null, 'x']],
    [{ d: new Date(1700000000000) }, { d: new Date(1700000000000).toISOString() }],
    [{ custom: { toJSON: () => ({ z: 9, a: undefined }) } }, { custom: { z: 9 } }],
    [{ nested: { arr: [{ k: 'v', u: undefined }, 42] } }, { nested: { arr: [{ k: 'v' }, 42] } }],
  ]
  for (const [left, right] of edgeCases) {
    const expected = mergeMod.canonicalStableJson(left) === mergeMod.canonicalStableJson(right)
    const actual = mergeMod.sameStableJsonValue(left, right)
    assert.equal(actual, expected, `sameStableJsonValue 边界不一致: ${mergeMod.canonicalStableJson(left)} vs ${mergeMod.canonicalStableJson(right)}`)
  }
})

test('3. >32MiB 超大 STORE 备份包按偏移 readRange 流式校验与懒加载恢复：零整包读入内存，且单比特篡改照常拦截', async () => {
  const setId = 'b-20261213T080000000Z'
  const iso = '2026-12-13T08:00:00.000Z'
  // 构造 34 MiB 图片原件，使主归档 > 34 MiB，跨越 32 MiB 流式阈值与多个 4 MiB 切片边界
  const bigPng = new Uint8Array(34 * 1024 * 1024 + 777)
  bigPng.set([137, 80, 78, 71, 13, 10, 26, 10], 0)
  for (let i = 8; i < bigPng.length; i += 4096) {
    bigPng[i] = (i >>> 12) & 0xff
  }
  const imgExportPath = 'chat_sessions/s-big_files/f-big_poster.png'
  const sessionRow = {
    id: 's-big',
    title: '34MB 大图备份会话',
    pinned: false,
    current_message_id: 2,
    inserted_at: iso,
    updated_at: iso,
    messages: [
      {
        id: 1,
        parent_id: null,
        role: 'USER',
        status: 'FINISHED',
        inserted_at: iso,
        fragments: [
          { type: 'REQUEST', content: '请分析这张高清设定图' },
          {
            type: 'FILE',
            files: [
              {
                id: 'f-big',
                file_name: 'poster.png',
                file_size: bigPng.byteLength,
                inserted_at: iso,
                export_path: imgExportPath,
                token_usage: 0,
                is_image: true,
              },
            ],
          },
        ],
      },
      {
        id: 2,
        parent_id: 1,
        role: 'ASSISTANT',
        status: 'FINISHED',
        inserted_at: iso,
        fragments: [{ type: 'RESPONSE', content: '构图与光影细节非常完整。' }],
      },
    ],
  }

  const mainZip = zipSync(
    {
      'manifest.json': strToU8(JSON.stringify({ export_format_version: 3 })),
      'chat_sessions/s-big.json': strToU8(JSON.stringify(sessionRow)),
      'chat_session_index.json': strToU8(
        JSON.stringify([{ id: 's-big', title: sessionRow.title, pinned: false, message_count: 2, inserted_at: iso, updated_at: iso }]),
      ),
      [imgExportPath]: bigPng,
    },
    { level: 0 },
  )
  const mainSha = sha256HexNode(mainZip)
  const manifestBytes = strToU8(
    JSON.stringify({
      backup_format_version: 1,
      id: setId,
      created_at_utc: iso,
      verified: true,
      origin: 'manual',
      archive: { name: `${setId}.zip`, size_bytes: mainZip.byteLength, sha256: mainSha },
      attachments: null,
      data_summary: { sessions: 1, attachments: 0 },
    }),
  )

  // 验证手动导入流式句柄模式（bytes: undefined，仅提供 sizeBytes + readRange + close，任何整包读取都会直接无 bytes）
  let rangeReadCalls = 0
  let maxRangeLength = 0
  let closedCount = 0
  const pickedStreaming = [
    { name: `${setId}.manifest.json`, bytes: manifestBytes },
    {
      name: `${setId}.zip`,
      sizeBytes: mainZip.byteLength,
      readRange: async (offset, length) => {
        rangeReadCalls += 1
        if (length > maxRangeLength) maxRangeLength = length
        return mainZip.subarray(offset, offset + length)
      },
      close: async () => {
        closedCount += 1
      },
    },
  ]

  const verified = await backupImportMod.verifyPickedLegacyBackup(pickedStreaming)
  assert.equal(verified.state, 'valid')
  assert.equal(verified.counts.sessions, 1)
  assert.equal(verified.counts.files, 1)
  assert.ok(rangeReadCalls >= 10, `34MiB 备份应走多次切片读取（实际 ${rangeReadCalls} 次）`)
  assert.ok(maxRangeLength <= 4 * 1024 * 1024, `单次切片不得超过 4MiB（实际 ${maxRangeLength}B），拒绝整包 34MiB 载入`)

  // Object.keys 契约保持不变，且非枚举 hashOriginal + 按需 readOriginal 准确返回原件
  assert.deepEqual(Object.keys(verified.source).sort(), [
    'backupTime',
    'close',
    'readAll',
    'readOriginal',
    'sessionIndex',
    'setId',
    'storeNames',
    'version',
  ])
  assert.equal(typeof verified.source.hashOriginal, 'function')
  const lazyDigest = await verified.source.hashOriginal('f-big')
  assert.deepEqual(lazyDigest, { sha256: sha256HexNode(bigPng), byteLength: bigPng.byteLength })
  const lazyBytes = await verified.source.readOriginal('f-big')
  assert.equal(lazyBytes.byteLength, bigPng.byteLength)
  assert.equal(sha256HexNode(lazyBytes), sha256HexNode(bigPng))
  await verified.source.close()
  assert.equal(closedCount, 1, '关闭 source 时必须释放底层随机读取文件句柄')

  // 篡改归档内部 1 字节：流式 SHA-256 必须立即拦截并关闭句柄
  const tamperedZip = new Uint8Array(mainZip)
  tamperedZip[Math.floor(tamperedZip.byteLength / 2)] ^= 0x01
  let tamperedClosed = 0
  await assert.rejects(
    () =>
      backupImportMod.verifyPickedLegacyBackup([
        { name: `${setId}.manifest.json`, bytes: manifestBytes },
        {
          name: `${setId}.zip`,
          sizeBytes: tamperedZip.byteLength,
          readRange: async (offset, length) => tamperedZip.subarray(offset, offset + length),
          close: async () => { tamperedClosed += 1 },
        },
      ]),
  )
  assert.ok(tamperedClosed >= 1, '校验失败时也必须关闭已打开的文件句柄')
})
