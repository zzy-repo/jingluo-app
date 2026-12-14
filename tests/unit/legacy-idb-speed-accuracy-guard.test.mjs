// [layer: unit | 依赖: node:sqlite + node:vm | 耗时: <3s]
//
// 旧版会话继承 —— 提速与防内存溢出（m-speed-1..3）+ 数据保准与防误拒（m-acc-1..3）完整回归验证：
//   1. m-speed-1：Android 默认启用流式游标发布（!== '0'），解析 idbDirs.totalBytes，>4 MiB 直接跳过首轮 getAll() WebView；
//   2. m-speed-2：prepareOversizeLegacyStartup 弃用 :memory:，改用有界缓存私有落盘临时库并在成功/异常后自动清理；
//   3. m-speed-3：原生加密宿主前置注册 C++ SHA-256 流式工厂；空目标库跳过全会话预哈希与逐会话冗余探测 SQL；
//   4. m-acc-1：双提取脚本与迁移引擎隔离损坏的外挂 files.blob，100% 保留聊天正文、完好附件与已解析全文；
//   5. m-acc-2：自愈历史悬空 parentId / 父链环路 / 坏 selectedChildId / 悬空 rootMessageId / 旧版异构 branchOf / 孤儿记忆；
//   6. m-acc-3：Kotlin filesDir.usableSpace 兜底防磁盘余量误拒 + StartupProgress 会话级细粒度写入/读回进度展示。
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'

import { IDBFactory } from 'fake-indexeddb'

import { transformJsx } from '../fixtures/domain06-07/jsx-transform.mjs'
import { installEndpointsGlobals, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'
import { createMemoryDurablePort } from '../helpers/memory-durable-port.mjs'
import { createNodeSqliteDriver } from '../helpers/node-sqlite-driver.mjs'

installTsResolve()
installEndpointsGlobals()

const readRepo = (rel) => readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8')
const sha256HexNode = (bytes) => createHash('sha256').update(bytes).digest('hex')

const wiring = await loadTsModule('apps/mobile/src/shell/adapters/legacyIdbReadOnlyWiring.ts')
const readOnly = await loadTsModule('apps/mobile/src/shell/adapters/legacyIdbReadOnly.ts')
const stagedWebView = await loadTsModule('apps/mobile/src/shell/adapters/legacyIdbStagedWebView.ts')
const bootProbe = await loadTsModule('apps/mobile/src/shell/adapters/legacyReadBootProbe.ts')
const startupAudit = await loadTsModule('apps/mobile/src/shell/adapters/legacyIdbStartupAudit.ts')
const expoDriverModule = await loadTsModule('packages/infrastructure/src/storage/sqlite/expoSqliteDriver.ts')
const sha256Module = await loadTsModule('packages/infrastructure/src/crypto/sha256.ts')
const productionAssembly = await loadTsModule('apps/mobile/src/shell/adapters/productionAssembly.ts')
const bridge = await loadTsModule('packages/infrastructure/src/migration/bridge/index.ts')
const schema = await loadTsModule('packages/infrastructure/src/storage/sqlite/dbSchema.ts')
const repository = await loadTsModule('packages/infrastructure/src/storage/sqlite/repository.ts')
const migrationSqlite = await loadTsModule('apps/mobile/src/shell/adapters/migrationBridgeSqlite.ts')
const nativeHandlesModule = await loadTsModule('apps/mobile/modules/jingluo-native/src/JingluoNativeHandles.ts')
const startupProgress = await loadTsModule('apps/mobile/src/bootstrap/startupProgress.ts')

const CERT = 'a'.repeat(64)
const PKG = 'com.example.deepseekchat'
const ORIGIN = 'https://localhost'

const makeEvidenceWithBytes = (totalBytes) => ({
  available: true,
  reportsScanLimits: true,
  packageName: PKG,
  certSha256: CERT,
  firstInstallTimeMs: 1_700_000_000_000,
  lastUpdateTimeMs: 1_700_100_000_000,
  appWebviewExists: true,
  appWebviewLastModifiedMs: 1_700_050_000_000,
  locations: [
    {
      locationId: 'app-webview-default',
      insideOwnDataDir: true,
      inspected: true,
      truncated: false,
      exists: true,
      isDirectory: true,
      readable: true,
      idbDirs: [{ name: 'https_localhost_0.indexeddb.leveldb', leveldbFiles: 9, totalBytes }],
    },
    {
      locationId: 'app-webview-root',
      insideOwnDataDir: true,
      inspected: true,
      truncated: false,
      exists: false,
      isDirectory: false,
      readable: false,
      idbDirs: [],
    },
    {
      locationId: 'app-webview-process-suffixed',
      insideOwnDataDir: true,
      inspected: true,
      truncated: false,
      exists: false,
      isDirectory: false,
      readable: false,
      idbDirs: [],
    },
  ],
})

test('m-speed-1：Android 默认开启流式发布，且 LevelDB > 4 MiB 时直接路由至流式通道而免开首轮 getAll() WebView', async () => {
  const layout = readRepo('apps/mobile/app/_layout.tsx')
  assert.match(
    layout,
    /const publishStaged = Platform\.OS === 'android' && process\.env\.EXPO_PUBLIC_LEGACY_STAGED_STARTUP_PUBLISH !== '0'/,
    'Android 默认开启流式传输并保留 !== 0 的应急回退开关',
  )
  assert.match(layout, /preferStagedAboveBytes:\s*LEGACY_IDB_PREFER_STAGED_BYTES/)

  // 1) 6 MiB (> 4 MiB)：跳过首轮 getAll() WebView（readCalls === 0），直接触发 onOversize 并由 withSealedOversizeProbe 接管
  let readCalls = 0
  let oversizeTarget = null
  const oversizeAccess = wiring.createLegacyIdbReadOnlyAccessFromNative({
    native: {
      evidence: async () => makeEvidenceWithBytes(6 * 1024 * 1024),
      read: async () => {
        readCalls += 1
        throw new Error('不应启动注定超限的首轮全量 WebView')
      },
    },
    expected: { packageName: PKG, signingCertSha256: CERT, origins: [ORIGIN] },
    exchange: null,
    webViewOrigin: ORIGIN,
    preferStagedAboveBytes: wiring.LEGACY_IDB_PREFER_STAGED_BYTES,
    onOversize: (src) => {
      oversizeTarget = src
    },
    timeout: { after: () => ({ cancel: () => {} }) },
  })
  const wrappedProbe = bootProbe.withSealedOversizeProbe(
    bootProbe.createLegacyReadProbePort(oversizeAccess),
    async () => (oversizeTarget ? { version: 15, recordCount: 42 } : undefined),
  )
  const probed = await wrappedProbe.probe()
  assert.equal(readCalls, 0, '超过 4 MiB 时必须跳过首轮全量 WebView')
  assert.deepEqual(oversizeTarget, { dbName: 'chat-demo', origin: ORIGIN, locationId: 'app-webview-default' })
  assert.deepEqual(probed, { status: 'ok', version: 15, recordCount: 42, reason: 'sealed-staged-source' })

  // 2) 1 MiB (<= 4 MiB)：正常走单页快读通道（readCalls === 1）
  let smallReadCalls = 0
  const smallAccess = wiring.createLegacyIdbReadOnlyAccessFromNative({
    native: {
      evidence: async () => makeEvidenceWithBytes(1 * 1024 * 1024),
      read: async () => {
        smallReadCalls += 1
        return {
          ok: true,
          messages: [
            JSON.stringify({
              kind: 'legacy-idb-readonly',
              ok: true,
              seq: 0,
              total: 1,
              dbName: 'chat-demo',
              version: 15,
              storeNames: ['sessions', 'sessionSummaries', 'files', 'sessionsStaging', 'filesStaging', 'appAssets'],
              stores: ['sessions', 'sessionSummaries', 'files', 'sessionsStaging', 'filesStaging', 'appAssets'].map(
                (name) => ({ name, keyPath: name === 'appAssets' ? 'key' : 'id', rows: [] }),
              ),
              settings: {},
              blobCount: 0,
              blobs: [],
            }),
          ],
          detail: 'ok',
          batches: 1,
          bytes: 128,
          attached: false,
          durationMs: 5,
        }
      },
    },
    expected: { packageName: PKG, signingCertSha256: CERT, origins: [ORIGIN] },
    exchange: null,
    webViewOrigin: ORIGIN,
    preferStagedAboveBytes: wiring.LEGACY_IDB_PREFER_STAGED_BYTES,
    onOversize: () => assert.fail('小体积库不应误触发 oversize'),
    timeout: { after: () => ({ cancel: () => {} }) },
  })
  const smallOutcome = await smallAccess.read()
  assert.equal(smallReadCalls, 1)
  assert.equal(smallOutcome.state, 'found')
})

test('m-speed-2：prepareOversizeLegacyStartup 使用有界缓存落盘临时库并在完成与失败时自动删库清理（严禁误删主库）', async () => {
  // 安全护栏：拒绝删除主库或任意非临时暂存库名
  await assert.rejects(
    () => expoDriverModule.deleteTemporaryExpoSqliteDatabase('jingluo-main.db', { deleteDatabase: async () => {} }),
    /拒绝删除非临时暂存 SQLite 库/,
  )

  const auditSrc = readRepo('apps/mobile/src/shell/adapters/legacyIdbStartupAudit.ts')
  assert.equal(auditSrc.includes("databaseName: ':memory:'"), false, '不得再使用无界内存的 :memory: 暂存库')

  const openedDbs = []
  const deletedDbs = []
  const executedSql = []
  const makeHookedDriver = () => {
    const base = createNodeSqliteDriver()
    return {
      ...base,
      exec: async (sql) => {
        executedSql.push(sql)
        return base.exec(sql)
      },
    }
  }

  const files = createMemoryDurablePort().port
  const packet = (unit, data) => [
    {
      unit,
      part: 0,
      end: true,
      data: Buffer.from(JSON.stringify(data)).toString('base64'),
    },
  ]
  const units = [
    packet('database', { dbName: 'chat-demo', version: 15, storeNames: ['sessions', 'sessionSummaries', 'files', 'appAssets'] }),
    packet('store', { name: 'sessions', keyPath: 'id' }),
    packet('row', { name: 'sessions', row: { id: 's1', title: '大库会话', createdAt: 1, updatedAt: 2, messages: [] } }),
    packet('store', { name: 'sessionSummaries', keyPath: 'id' }),
    packet('row', { name: 'sessionSummaries', row: { id: 's1', title: '大库会话', createdAt: 1, updatedAt: 2 } }),
    packet('store', { name: 'files', keyPath: 'id' }),
    packet('store', { name: 'appAssets', keyPath: 'key' }),
  ]
  const frames = units.flat().map((u, seq) => JSON.stringify({ kind: 'legacy-idb-stage-v1', ok: true, seq, units: [u] }))
  const wire = frames.join('')
  const stageHandle = '11111111-2222-3333-4444-555555555555'

  const prepared = await startupAudit.prepareOversizeLegacyStartup(
    {
      open: async () =>
        JSON.stringify({
          ok: true,
          stageHandle,
          stageDigest: sha256HexNode(Buffer.from(wire)),
          batches: frames.length,
          bytes: Buffer.byteLength(wire),
          stageProtocol: 'units-v1',
          messages: [],
        }),
      pull: async (_h, seq) => frames[seq],
      release: async () => true,
    },
    { dbName: 'chat-demo', origin: ORIGIN, locationId: 'app-webview-default' },
    {
      ...files,
      openNewWriter: async (p) => ({
        write: async (b) => files.writeBytes(p, b),
        close: async () => {},
        discard: async () => files.remove(p),
      }),
      hashFile: async (p) => {
        const b = await files.readBytes(p)
        return { byteLength: b.byteLength, sha256: sha256HexNode(b) }
      },
    },
    undefined,
    undefined,
    {
      openDriver: async (opts) => {
        openedDbs.push(opts.databaseName)
        return makeHookedDriver()
      },
      deleteTempDatabase: async (name) => {
        deletedDbs.push(name)
      },
    },
  )

  assert.deepEqual(openedDbs, ['legacy-staged-startup.db'])
  assert.ok(executedSql.includes('PRAGMA temp_store = FILE'))
  assert.ok(executedSql.includes('PRAGMA cache_size = -2048'))
  assert.ok(deletedDbs.filter((n) => n === 'legacy-staged-startup.db').length >= 2, '打开前清理残骸 + 关闭后立即删除临时库')
  assert.equal(prepared.recordCount, 1)

  // 真实落盘 SQLite 文件回归：严禁在临时库打开期间触发 deleteTempDatabase（否则 POSIX unlink 会直接引发 SQLITE_IOERR_FSTAT / disk I/O error）
  const tempDir = mkdtempSync(path.join(tmpdir(), 'jingluo-startup-tempdb-'))
  const tempDbPath = path.join(tempDir, 'legacy-staged-startup.db')
  let isTempDbOpen = false
  let deletedWhileOpen = 0
  const diskFiles = createMemoryDurablePort().port
  try {
    const diskPrepared = await startupAudit.prepareOversizeLegacyStartup(
      {
        open: async () =>
          JSON.stringify({
            ok: true,
            stageHandle,
            stageDigest: sha256HexNode(Buffer.from(wire)),
            batches: frames.length,
            bytes: Buffer.byteLength(wire),
            stageProtocol: 'units-v1',
            messages: [],
          }),
        pull: async (_h, seq) => frames[seq],
        release: async () => true,
      },
      { dbName: 'chat-demo', origin: ORIGIN, locationId: 'app-webview-default' },
      {
        ...diskFiles,
        openNewWriter: async (p) => ({
          write: async (b) => diskFiles.writeBytes(p, b),
          close: async () => {},
          discard: async () => diskFiles.remove(p),
        }),
        hashFile: async (p) => {
          const b = await diskFiles.readBytes(p)
          return { byteLength: b.byteLength, sha256: sha256HexNode(b) }
        },
      },
      undefined,
      undefined,
      {
        openDriver: async () => {
          isTempDbOpen = true
          const d = createNodeSqliteDriver(new DatabaseSync(tempDbPath))
          return {
            ...d,
            close: async () => {
              await d.close()
              isTempDbOpen = false
            },
          }
        },
        deleteTempDatabase: async () => {
          if (isTempDbOpen) deletedWhileOpen += 1
          rmSync(tempDbPath, { force: true })
        },
      },
    )
    assert.equal(deletedWhileOpen, 0, '严禁在临时 SQLite 库仍处于打开状态时调用 deleteTempDatabase')
    assert.equal(isTempDbOpen, false, '退出前必须先关闭临时库句柄')
    assert.equal(existsSync(tempDbPath), false, '关库后磁盘临时库文件应已被彻底清理')
    assert.equal(diskPrepared.recordCount, 1)
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
})

test('m-speed-3：原生 C++ SHA-256 在迁移前即激活，且空目标库跳过全会话预哈希与冗余存在性 SELECT/DELETE', async (t) => {
  t.after(() => sha256Module.registerNativeSha256StreamFactory(null))

  const layout = readRepo('apps/mobile/app/_layout.tsx')
  const nativeBody = layout.slice(layout.indexOf('const assembleNativeEnvironment'))
  const cryptoPos = nativeBody.indexOf('activateNativeCryptoSha256(nativeCryptoHost)')
  const stagePos = nativeBody.indexOf('prepareOversizeLegacyStartup(')
  const migratePos = nativeBody.indexOf('migrateLegacySourceToMainOnNative(')
  assert.ok(cryptoPos > 0 && cryptoPos < stagePos && cryptoPos < migratePos, '原生 C++ SHA-256 必须在暂存与迁移之前激活')

  let nativeHashCalls = 0
  const activated = productionAssembly.activateNativeCryptoSha256({
    id: 'react-native-quick-crypto',
    api: {
      createHash: (alg) => {
        nativeHashCalls += 1
        return createHash(alg)
      },
    },
  })
  assert.equal(activated, true)
  const digest = sha256Module.sha256Hex(new TextEncoder().encode('jingluo-fast-migration'))
  assert.equal(digest, sha256HexNode(Buffer.from('jingluo-fast-migration')))
  assert.ok(nativeHashCalls >= 4, '官方三组自检向量 + 实际调用均走原生 C++ createHash')

  // 验证 planSessionMerge 在空目标库时零次调用会话内容哈希
  let mergeHashCalls = 0
  const mergePlan = await bridge.planSessionMerge({
    sessions: [
      { id: 's1', title: '会话1', createdAt: 10, updatedAt: 20, messages: [{ id: 'm1', role: 'user', content: 'hi', createdAt: 11 }] },
      { id: 's2', title: '会话2', createdAt: 30, updatedAt: 40, messages: [{ id: 'm2', role: 'user', content: 'yo', createdAt: 31 }] },
    ],
    existingSessions: async () => ({}),
    checksum: {
      sha256: async (bytes) => {
        mergeHashCalls += 1
        return sha256HexNode(bytes)
      },
    },
  })
  assert.equal(mergeHashCalls, 0, '目标库为空时合并规划无需对全部会话预先做整对象 JSON 规范化与 SHA-256')
  assert.equal(mergePlan.decisions.every((d) => d.kind === 'insert'), true)

  // 验证 applyStagedToTarget 空目标库快速通道省掉逐会话存在性查询与派生表空删
  const baseDriver = createNodeSqliteDriver()
  t.after(() => baseDriver.close())
  await schema.applySqliteSchema(baseDriver, { now: () => 100 })
  const staging = await bridge.createSqliteStaging(baseDriver)
  await staging.transaction(async (tx) => {
    await tx.putRows('sessions', [
      {
        id: 's1',
        title: '首启空库快写',
        createdAt: 100,
        updatedAt: 200,
        messages: [
          { id: 'm1', role: 'user', content: '问题', createdAt: 101 },
          { id: 'm2', role: 'assistant', status: 'done', createdAt: 102, parentId: 'm1', blocks: [{ type: 'text', text: '回答' }] },
        ],
      },
    ])
    await tx.putRows('attachments', [])
    await tx.putRows('settings', [])
  })

  const observedSql = []
  const recordingDriver = {
    ...baseDriver,
    transaction: (work, sched) =>
      baseDriver.transaction(
        (scope) =>
          work({
            exec: (sql) => {
              observedSql.push(sql)
              return scope.exec(sql)
            },
            prepare: async (sql) => {
              observedSql.push(sql)
              return scope.prepare(sql)
            },
          }),
        sched,
      ),
  }
  const applied = await bridge.applyStagedToTarget({
    driver: recordingDriver,
    staging,
    checksum: { sha256: async (b) => sha256HexNode(b) },
    now: () => 100,
  })
  assert.equal(applied.sessions, 1)
  assert.equal(applied.messages, 2)
  assert.equal(
    observedSql.some((sql) => sql.includes('SELECT message_key, ordinal FROM messages WHERE session_id')),
    false,
    '空目标库快速通道不得再逐会话查询旧消息序号',
  )
  assert.equal(
    observedSql.some((sql) => sql.includes('DELETE FROM message_blocks WHERE message_key IN')),
    false,
    '空目标库快速通道不得再下发空的派生行批删',
  )
})

test('m-acc-1：双提取脚本与原生迁移隔离损坏的外挂 files.blob，完整保留会话正文、完好附件与已解析全文', async (t) => {
  // 1) 双提取脚本验证：模拟 Chromium 外挂 LevelDB .blob 被手机清理导致读取抛 NotFoundError（fake-indexeddb 写入时会深拷贝擦除自定义方法，故在读取返回处注入损坏 Blob）
  const rawIdb = new IDBFactory()
  const intactBytes = Uint8Array.of(9, 8, 7, 6)
  const makeCorruptBlob = () => {
    const b = new Blob([Uint8Array.of(1, 2, 3)], { type: 'image/png' })
    const rejectNotFound = () => Promise.reject(Object.assign(new Error('missing external blob'), { name: 'NotFoundError' }))
    Object.defineProperty(b, 'arrayBuffer', { value: rejectNotFound })
    Object.defineProperty(b, 'slice', {
      value: () => {
        const s = new Blob([], { type: 'image/png' })
        Object.defineProperty(s, 'arrayBuffer', { value: rejectNotFound })
        return s
      },
    })
    return b
  }
  await new Promise((resolve, reject) => {
    const req = rawIdb.open('chat-demo', 15)
    req.onupgradeneeded = () => {
      req.result.createObjectStore('sessions', { keyPath: 'id' }).add({ id: 's1', title: '保留会话' })
      req.result.createObjectStore('sessionSummaries', { keyPath: 'id' })
      req.result.createObjectStore('sessionsStaging', { keyPath: 'id' })
      req.result.createObjectStore('filesStaging', { keyPath: 'id' })
      req.result.createObjectStore('appAssets', { keyPath: 'key' })
      const filesStore = req.result.createObjectStore('files', { keyPath: 'id' })
      filesStore.add({ id: 'att-ok', blob: new Blob([intactBytes], { type: 'image/png' }) })
      filesStore.add({ id: 'att-broken', blob: new Blob([Uint8Array.of(1, 2, 3)], { type: 'image/png' }) })
    }
    req.onerror = () => reject(req.error)
    req.onsuccess = () => {
      req.result.close()
      resolve()
    }
  })
  const injectCorruptFileRow = (row) => (row && row.id === 'att-broken' ? { ...row, blob: makeCorruptBlob() } : row)
  const indexedDB = {
    databases: () => rawIdb.databases(),
    open: (name, ver) => {
      const openReq = ver === undefined ? rawIdb.open(name) : rawIdb.open(name, ver)
      const proxyReq = {
        onupgradeneeded: null,
        onerror: null,
        onblocked: null,
        onsuccess: null,
        get error() { return openReq.error },
        get transaction() { return openReq.transaction },
        result: null,
      }
      openReq.onupgradeneeded = (ev) => proxyReq.onupgradeneeded?.(ev)
      openReq.onerror = (ev) => proxyReq.onerror?.(ev)
      openReq.onblocked = (ev) => proxyReq.onblocked?.(ev)
      openReq.onsuccess = (ev) => {
        const db = openReq.result
        proxyReq.result = {
          version: db.version,
          objectStoreNames: db.objectStoreNames,
          close: () => db.close(),
          transaction: (names, mode) => {
            const tx = db.transaction(names, mode)
            return {
              set oncomplete(fn) { tx.oncomplete = fn },
              set onerror(fn) { tx.onerror = fn },
              set onabort(fn) { tx.onabort = fn },
              objectStore: (storeName) => {
                const st = tx.objectStore(storeName)
                if (storeName !== 'files') return st
                return {
                  keyPath: st.keyPath,
                  getKey: (k) => st.getKey(k),
                  getAll: () => {
                    const r = st.getAll()
                    const pr = { onsuccess: null, onerror: null, result: null }
                    r.onerror = (e) => pr.onerror?.(e)
                    r.onsuccess = (e) => {
                      pr.result = (r.result ?? []).map(injectCorruptFileRow)
                      pr.onsuccess?.(e)
                    }
                    return pr
                  },
                  openCursor: () => {
                    const r = st.openCursor()
                    const pr = { onsuccess: null, onerror: null, result: null }
                    r.onerror = (e) => pr.onerror?.(e)
                    r.onsuccess = (e) => {
                      const c = r.result
                      pr.result = c
                        ? { primaryKey: c.primaryKey, value: injectCorruptFileRow(c.value), continue: () => c.continue() }
                        : null
                      pr.onsuccess?.(e)
                    }
                    return pr
                  },
                }
              },
            }
          },
        }
        proxyReq.onsuccess?.(ev)
      }
      return proxyReq
    },
  }

  const stagedFrames = []
  await runInNewContext(stagedWebView.buildLegacyStagedReadHtml('chat-demo').match(/<script>([\s\S]*?)<\/script>/u)[1], {
    Blob,
    TextEncoder,
    btoa,
    ArrayBuffer,
    Uint8Array,
    window: {
      indexedDB,
      localStorage: { length: 0 },
      ReactNativeWebView: { postMessage: (txt) => stagedFrames.push(JSON.parse(txt)) },
    },
  })
  assert.equal(stagedFrames.at(-1).ok, true)
  assert.equal(stagedFrames.at(-1).final, true, '单个损坏的 files.blob 不得中断整库流式提取')
  const stagedUnits = stagedFrames.slice(0, -1).flatMap((f) => f.units)
  const blobMetaKeys = stagedUnits
    .filter((u) => u.unit === 'blob-meta')
    .map((u) => JSON.parse(Buffer.from(u.data, 'base64').toString('utf8')).key)
  assert.deepEqual(blobMetaKeys, ['att-ok'], '流式提取应仅输出完好附件字节，跳过损坏的 att-broken 字节')

  // 1b) 单页只读 WebView 脚本：files.blob 损坏抛 NotFoundError 时同样隔离该坏 blob，完整返回其余附件与全部会话
  const singleShotFrames = []
  const singleHtml = readOnly.buildLegacyReadOnlyHtml({
    dbName: 'chat-demo',
    maxBatchBytes: 256 * 1024,
    maxAccumulatedBytes: 8 * 1024 * 1024,
    maxBatchCount: 64,
    maxSingleAttachmentBytes: 2 * 1024 * 1024,
  })
  await runInNewContext(singleHtml.match(/<script>([\s\S]*?)<\/script>/u)[1], {
    Blob,
    TextEncoder,
    btoa,
    ArrayBuffer,
    Uint8Array,
    Promise,
    Object,
    window: {
      indexedDB,
      localStorage: { length: 0 },
      ReactNativeWebView: { postMessage: (txtMsg) => singleShotFrames.push(txtMsg) },
    },
  })
  for (let tick = 0; tick < 100; tick += 1) {
    if (singleShotFrames.length > 0 && singleShotFrames.length === JSON.parse(singleShotFrames[0]).total) break
    await new Promise((r) => setImmediate(r))
  }
  const parsedSingle = readOnly.parseLegacyReadOnlyMessages(singleShotFrames, {
    dbName: 'chat-demo',
    locationId: 'app-webview-default',
    limits: readOnly.LEGACY_IDB_DEFAULT_LIMITS,
  })
  assert.equal(parsedSingle.kind, 'snapshot', JSON.stringify(parsedSingle))
  assert.equal(parsedSingle.source.attachments.length, 1)
  assert.equal(parsedSingle.source.attachments[0].key, 'att-ok')

  // 2) 原生迁移端到端：含损坏附件（blob 缺失）+ 完好附件 + 已解析全文 → 100% 聊天与解析全文落库，损坏附件记入 quarantinedAttachments
  const driver = createNodeSqliteDriver()
  t.after(() => driver.close())
  await schema.applySqliteSchema(driver, { now: () => 1_700_000_000_000 })

  const goodBytes = Uint8Array.of(0x89, 0x50, 0x4e, 0x47)
  const goodSha = sha256HexNode(goodBytes)
  const brokenSha = 'b'.repeat(64)

  const legacyStores = {
    sessions: [
      {
        id: 's-keep',
        title: '三年老会话',
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_005_000,
        rootMessageId: 'u1',
        messages: [
          {
            id: 'u1',
            role: 'user',
            content: '帮我总结这两份资料',
            createdAt: 1_700_000_001_000,
            selectedChildId: 'a1',
            files: [
              { id: 'att-good', name: 'good.png', size: 4, isImage: true, mimeType: 'image/png' },
              { id: 'att-corrupt', name: 'cleaned.pdf', size: 1024, isImage: false, mimeType: 'application/pdf' },
            ],
          },
          {
            id: 'a1',
            role: 'assistant',
            status: 'done',
            createdAt: 1_700_000_002_000,
            parentId: 'u1',
            blocks: [{ type: 'text', text: '这是为您总结的核心结论。' }],
          },
        ],
      },
    ],
    sessionSummaries: [{ id: 's-keep', title: '三年老会话', createdAt: 1_700_000_000_000, updatedAt: 1_700_000_005_000 }],
    files: [
      { id: 'att-good', blob: goodBytes },
      // 外挂 blob 被手机管家清理，只剩记录没有字节
      { id: 'att-corrupt' },
    ],
    appAssets: [],
    attachments: [
      { id: 'att-good', filename: 'good.png', mimeType: 'image/png', size: 4, sha256: goodSha, createdAt: 1_700_000_001_000 },
      { id: 'att-corrupt', filename: 'cleaned.pdf', mimeType: 'application/pdf', size: 1024, sha256: brokenSha, createdAt: 1_700_000_001_000 },
    ],
    attachmentTexts: [
      { key: `${brokenSha}:pdf-v1`, content: '即使原件被清理，历史解析文本依然完好保留', status: 'ok', charCount: 20, updatedAt: 1_700_000_001_500 },
    ],
    sessionMemory: [],
  }

  const sourcePort = {
    version: async () => 15,
    storeNames: async () => Object.keys(legacyStores),
    readAll: async (name) => legacyStores[name] ?? [],
    readOriginal: async (id) => (id === 'att-good' ? goodBytes : undefined),
    close: async () => {},
  }

  // 负向对照：显式关闭隔离时仍严格按 attachment-corrupt 拒绝
  const strictOutcome = await migrationSqlite.migrateLegacySourceToMainOnNative({
    driver,
    source: sourcePort,
    settings: { readAll: async () => ({}) },
    freeBytes: async () => 64 * 1024 * 1024,
    quarantineCorruptAttachments: false,
    checksum: { sha256: async (b) => sha256HexNode(b) },
  })
  assert.equal(strictOutcome.status, 'refused')
  assert.equal(strictOutcome.code, 'attachment-corrupt')

  // 默认生产行为：自动隔离损坏附件并 100% 迁移会话、完好附件与解析全文
  const outcome = await migrationSqlite.migrateLegacySourceToMainOnNative({
    driver,
    source: sourcePort,
    settings: { readAll: async () => ({}) },
    freeBytes: async () => 64 * 1024 * 1024,
    checksum: { sha256: async (b) => sha256HexNode(b) },
  })
  assert.equal(outcome.status, 'migrated', JSON.stringify(outcome))
  assert.deepEqual(outcome.quarantinedAttachments, [{ fileId: 'att-corrupt', reason: 'blob-missing' }])

  const repo = repository.createSqliteSessionRepository(driver, { now: () => 1_700_000_000_000 })
  const migratedSession = await repo.loadSession('s-keep')
  assert.equal(migratedSession.messages.length, 2)
  assert.equal(migratedSession.messages[1].blocks[0].text, '这是为您总结的核心结论。')
  assert.deepEqual(
    migratedSession.messages[0].files.map((f) => [f.id, f.name]),
    [
      ['att-good', 'good.png'],
      ['att-corrupt', 'cleaned.pdf'],
    ],
  )
  const goodFile = await repo.loadFile('att-good')
  assert.deepEqual(new Uint8Array(await goodFile.arrayBuffer()), goodBytes)
  assert.equal(await repo.loadFile('att-corrupt'), undefined, '隔离附件不写伪造的空字节原件')

  const keptText = await (
    await driver.prepare('SELECT content FROM attachment_texts WHERE attachment_id = ?')
  ).get(['att-corrupt'])
  assert.equal(keptText.content, '即使原件被清理，历史解析文本依然完好保留')
})

test('m-acc-2：历史悬空消息树、父链环路、异构 branchOf（#185）与孤儿记忆确定性自愈并通过全量对账与读回校验', async (t) => {
  const driver = createNodeSqliteDriver()
  t.after(() => driver.close())
  await schema.applySqliteSchema(driver, { now: () => 1_700_000_000_000 })

  const dirtyStores = {
    sessions: [
      {
        id: 's-parent',
        title: '父会话',
        createdAt: 1000,
        updatedAt: 2000,
        // rootMessageId 指向历史上已删除的消息 ghost-root
        rootMessageId: 'ghost-root',
        // 旧版空字符串 branchOf
        branchOf: '   ',
        messages: [
          {
            id: 'm1',
            role: 'user',
            content: '历史问题 1',
            createdAt: 1001,
            // parentId 指向不存在的历史已删节点
            parentId: 'deleted-msg-0',
            // selectedChildId 指向并非其子节点的 ghost-child
            selectedChildId: 'ghost-child',
          },
          {
            id: 'm2',
            role: 'assistant',
            status: 'done',
            createdAt: 1002,
            parentId: 'm1',
            blocks: [{ type: 'text', text: '历史回答 1' }],
          },
        ],
      },
      {
        id: 's-child',
        title: '旧版字符串分支会话',
        createdAt: 3000,
        updatedAt: 4000,
        // 旧版字符串形态 branchOf（#185）
        branchOf: 's-parent',
        messages: [
          // 历史脏环路：c1 <-> c2 互指 parentId
          { id: 'c1', role: 'user', content: '环路消息1', createdAt: 3001, parentId: 'c2' },
          { id: 'c2', role: 'assistant', status: 'done', createdAt: 3002, parentId: 'c1', blocks: [{ type: 'text', text: '环路消息2' }] },
        ],
      },
    ],
    sessionSummaries: [
      { id: 's-parent', title: '父会话', createdAt: 1000, updatedAt: 2000, branchOf: {} },
      // sessionSummaries 与 sessions 的 branchOf 历史漂移
      { id: 's-child', title: '旧版字符串分支会话', createdAt: 3000, updatedAt: 4000 },
    ],
    files: [],
    appAssets: [],
    sessionMemory: [
      { id: 's-parent:pinned:k1', sessionId: 's-parent', key: 'pinned:k1', content: '有效记忆', updatedAtMs: 2500 },
      // 指向早已删除会话 s-deleted 的孤儿记忆
      { id: 's-deleted:derived:v1', sessionId: 's-deleted', key: 'derived:v1', content: '孤儿记忆', updatedAtMs: 1500 },
    ],
  }

  const sourcePort = {
    version: async () => 15,
    storeNames: async () => Object.keys(dirtyStores),
    readAll: async (name) => dirtyStores[name] ?? [],
    readOriginal: async () => undefined,
    close: async () => {},
  }

  const progressEvents = []
  const outcome = await migrationSqlite.migrateLegacySourceToMainOnNative({
    driver,
    source: sourcePort,
    settings: { readAll: async () => ({}) },
    freeBytes: async () => 64 * 1024 * 1024,
    onTargetProgress: (p) => progressEvents.push(p),
    checksum: { sha256: async (b) => sha256HexNode(b) },
  })

  assert.equal(outcome.status, 'migrated', JSON.stringify(outcome))
  assert.equal(outcome.readBack.ok, true)
  const anomalyKinds = new Set((outcome.healedAnomalies ?? []).map((a) => a.kind))
  for (const expectedKind of [
    'branch-normalized',
    'branch-summary-aligned',
    'dangling-parent',
    'dangling-selected-child',
    'dangling-root',
    'parent-cycle',
    'orphan-session-memory',
  ]) {
    assert.ok(anomalyKinds.has(expectedKind), `应当记录自愈类别 ${expectedKind}`)
  }

  const repo = repository.createSqliteSessionRepository(driver, { now: () => 1_700_000_000_000 })
  const healedParent = await repo.loadSession('s-parent')
  assert.equal(healedParent.rootMessageId, 'm1', '悬空 rootMessageId 应自愈至首个有效根消息')
  assert.equal(healedParent.messages[0].parentId, null, '悬空 parentId 应提升为根节点保留消息')
  assert.equal(healedParent.messages[0].selectedChildId, 'm2', '损坏 selectedChildId 应修复至真实子节点 m2')

  const healedChild = await repo.loadSession('s-child')
  assert.deepEqual(healedChild.branchOf, { sessionId: 's-parent', messageId: null })
  const branchCols = await (
    await driver.prepare('SELECT branch_of_session_id, branch_of_message_id FROM sessions WHERE id = ?')
  ).get(['s-child'])
  assert.equal(branchCols.branch_of_session_id, 's-parent')
  assert.equal(branchCols.branch_of_message_id, null)

  // 验证进度回调同时覆盖 applying 与 readback 阶段会话计数
  assert.ok(progressEvents.some((e) => e.phase === 'applying' && e.processedItems === 2 && e.totalItems === 2))
  assert.ok(progressEvents.some((e) => e.phase === 'readback' && e.processedItems === 2 && e.totalItems === 2))
})

test('m-acc-3：Kotlin legacyUsableSpaceBytes 磁盘空间兜底防误拒 + StartupProgress 会话级进度条与文案渲染', async () => {
  const kt = readRepo('apps/mobile/modules/jingluo-native/android/src/main/java/expo/modules/jingluonative/JingluoNativeModule.kt')
  assert.match(kt, /AsyncFunction\("legacyUsableSpaceBytes"\)/)
  assert.match(kt, /\.usableSpace/)

  const handles = nativeHandlesModule.loadJingluoNativeHandles({
    legacyUsableSpaceBytes: async () => (128 * 1024 * 1024) + 0.9,
  })
  assert.equal(await handles.legacyUsableSpaceBytes(), 128 * 1024 * 1024)

  // expo-file-system 返回 null 时，自动回落至 Kotlin filesDir.usableSpace，不再误判磁盘空间不可用而拒迁
  const probeWithFallback = migrationSqlite.nativeAvailableDiskSpace(() => null, handles.legacyUsableSpaceBytes)
  assert.equal(await probeWithFallback(), 128 * 1024 * 1024)

  // 两者都读不到时依然严格失败关闭（绝不伪造空间读数）
  const probeBothMissing = migrationSqlite.nativeAvailableDiskSpace(() => null, async () => null)
  await assert.rejects(() => probeBothMissing(), /原生宿主没有报告剩余空间/)

  // StartupProgress 细粒度会话进度插值与文案核验
  const step1 = startupProgress.advanceStartupProgress(startupProgress.initialStartupProgress, {
    phase: 'applying',
    processedItems: 15,
    totalItems: 30,
  })
  const step2 = startupProgress.advanceStartupProgress(step1, {
    phase: 'readback',
    processedItems: 30,
    totalItems: 30,
  })
  assert.ok(step1.position > 0.66 && step1.position < 0.82, `applying 半程位置应在区间内插值：${step1.position}`)
  assert.ok(step2.position > 0.82 && step2.position <= 0.90, `readback 完成位置应推进至校验前：${step2.position}`)

  const source = readRepo('apps/mobile/src/presentation/rescue/StartupProgress.tsx')
  const compiled = stripTypeScriptTypes(
    transformJsx(source.replace(/^import [^\r\n]+\r?\n/gm, '').replace('export const StartupProgress', 'const StartupProgress')).replace(/^.*\n/, ''),
  )
  const jsx = (type, props) => ({ type, props })
  const render = new Function(
    'scope',
    `with (scope) { ${compiled}; return StartupProgress }`,
  )({
    __jsx: jsx,
    __jsxs: jsx,
    View: 'View',
    Text: 'Text',
    StyleSheet: { create: (s) => s },
    startupProgressRatio: startupProgress.startupProgressRatio,
  })
  const [, applyingLabel] = render({ snapshot: step1, reducedMotion: true }).props.children
  const [, readbackLabel] = render({ snapshot: step2, reducedMotion: true }).props.children
  assert.equal(applyingLabel.props.children, '正在写入旧版记录（已处理 15 / 30 条会话）')
  assert.equal(readbackLabel.props.children, '正在核对已迁移的数据（已核对 30 / 30 条会话）')
})
