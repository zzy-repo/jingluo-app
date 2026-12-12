// [layer: unit | Node VM + fake-indexeddb + Kotlin 静态契约 | 耗时: <2s]
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { IDBFactory } from 'fake-indexeddb'
import { ROOT, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const readOnly = await loadTsModule('apps/mobile/src/shell/adapters/legacyIdbReadOnly.ts')
const wiring = await loadTsModule('apps/mobile/src/shell/adapters/legacyIdbReadOnlyWiring.ts')
const stagedWebView = await loadTsModule('apps/mobile/src/shell/adapters/legacyIdbStagedWebView.ts')
const firstRun = await loadTsModule('apps/mobile/src/shell/firstRunChoice.ts')

const EVIDENCE_KT = path.join(
  ROOT,
  'apps/mobile/modules/jingluo-native/android/src/main/java/expo/modules/jingluonative/LegacyIdbEvidence.kt',
)
const READER_KT = path.join(
  ROOT,
  'apps/mobile/modules/jingluo-native/android/src/main/java/expo/modules/jingluonative/LegacyIdbWebViewReader.kt',
)
const MODULE_KT = path.join(
  ROOT,
  'apps/mobile/modules/jingluo-native/android/src/main/java/expo/modules/jingluonative/JingluoNativeModule.kt',
)

const nativeBlobArrayBuffer = Blob.prototype.arrayBuffer

const seedV15Db = async (factory, dbName, extraFileFields = {}) => {
  await new Promise((resolve, reject) => {
    const req = factory.open(dbName, 15)
    req.onupgradeneeded = () => {
      for (const storeName of readOnly.LEGACY_IDB_REQUIRED_STORES) {
        const keyPath = storeName === 'appAssets' ? 'key' : 'id'
        req.result.createObjectStore(storeName, { keyPath })
      }
      req.transaction.objectStore('sessions').add({ id: 'sess-huawei-1', title: '华为旧版会话' })
      req.transaction.objectStore('files').add({
        id: 'file-1',
        blob: new Blob([Uint8Array.of(10, 20, 30, 40)], { type: 'image/png' }),
        ...extraFileFields,
      })
    }
    req.onerror = () => reject(req.error)
    req.onsuccess = () => {
      req.result.close()
      resolve()
    }
  })
}

const stripDatabasesApi = (factory) =>
  new Proxy(factory, {
    get(target, prop, receiver) {
      if (prop === 'databases') return undefined
      const val = Reflect.get(target, prop, receiver)
      return typeof val === 'function' ? val.bind(target) : val
    },
  })

class MinimalFileReader {
  readAsDataURL(blob) {
    nativeBlobArrayBuffer.call(blob).then(
      (buf) => {
        this.result = `data:${blob.type || ''};base64,${Buffer.from(buf).toString('base64')}`
        if (this.onload) this.onload()
      },
      () => {
        if (this.onerror) this.onerror()
      },
    )
  }
  readAsArrayBuffer(blob) {
    nativeBlobArrayBuffer.call(blob).then(
      (buf) => {
        this.result = buf
        if (this.onload) this.onload()
      },
      () => {
        if (this.onerror) this.onerror()
      },
    )
  }
}

test('华为 app_hws_webview 多主根聚合与 app-webview-root 平铺目录均可由默认 WebView 读取，多进程目录仍失败关闭', async () => {
  const origin = 'https://localhost'
  const cert = 'c'.repeat(64)
  const validSnapshot = [
    JSON.stringify({
      kind: readOnly.LEGACY_IDB_MESSAGE_KIND,
      ok: true,
      seq: 0,
      total: 1,
      dbName: readOnly.LEGACY_IDB_DB_NAME,
      version: 15,
      storeNames: [...readOnly.LEGACY_IDB_REQUIRED_STORES],
      stores: readOnly.LEGACY_IDB_REQUIRED_STORES.map((name) => ({
        name,
        keyPath: name === 'appAssets' ? 'key' : 'id',
        rows: name === 'sessions' ? [{ id: 's-hws' }] : [],
      })),
      settings: {},
      blobCount: 0,
      blobs: [],
    }),
  ]

  for (const activeLayout of ['hws-default', 'flat-root', 'process-suffixed']) {
    let readCount = 0
    let requestedLocation = ''
    const locations = [
      // app_webview (standard root: missing on pure HMS device)
      { locationId: 'app-webview-default', insideOwnDataDir: true, exists: false, isDirectory: false, readable: false, idbDirs: [] },
      { locationId: 'app-webview-root', insideOwnDataDir: true, exists: false, isDirectory: false, readable: false, idbDirs: [] },
      // app_hws_webview (Huawei WebView root)
      {
        locationId: 'app-webview-default',
        insideOwnDataDir: true,
        exists: true,
        isDirectory: true,
        readable: true,
        idbDirs: activeLayout === 'hws-default' ? [{ name: 'https_localhost_0.indexeddb.leveldb', leveldbFiles: 6 }] : [],
      },
      {
        locationId: 'app-webview-root',
        insideOwnDataDir: true,
        exists: true,
        isDirectory: true,
        readable: true,
        idbDirs: activeLayout === 'flat-root' ? [{ name: 'https_localhost_0.indexeddb.leveldb', leveldbFiles: 4 }] : [],
      },
      {
        locationId: 'app-webview-process-suffixed',
        insideOwnDataDir: true,
        exists: activeLayout === 'process-suffixed',
        isDirectory: activeLayout === 'process-suffixed',
        readable: activeLayout === 'process-suffixed',
        idbDirs: activeLayout === 'process-suffixed' ? [{ name: 'https_localhost_0.indexeddb.leveldb', leveldbFiles: 3 }] : [],
      },
    ]

    const access = wiring.createLegacyIdbReadOnlyAccessFromNative({
      native: {
        evidence: async () => ({
          available: true,
          reportsScanLimits: true,
          packageName: 'com.example.hws',
          certSha256: cert.toUpperCase(),
          firstInstallTimeMs: 1000,
          lastUpdateTimeMs: 3000,
          appWebviewExists: true,
          appWebviewLastModifiedMs: 2000,
          locations,
        }),
        read: async (req) => {
          readCount += 1
          requestedLocation = req.locationId
          return { ok: true, messages: validSnapshot, detail: 'ok', batches: 1, bytes: validSnapshot[0].length, attached: true, durationMs: 8 }
        },
      },
      expected: { packageName: 'com.example.hws', signingCertSha256: cert, origins: [origin] },
      exchange: null,
      webViewOrigin: origin,
      timeout: { after: () => ({ cancel() {} }) },
    })

    const outcome = await access.read()
    if (activeLayout === 'process-suffixed') {
      assert.equal(outcome.state, 'unknown')
      assert.equal(outcome.reason, 'identity-uncertain')
      assert.equal(readCount, 0)
    } else {
      assert.equal(outcome.state, 'found', activeLayout)
      assert.equal(readCount, 1, activeLayout)
      assert.equal(requestedLocation, activeLayout === 'hws-default' ? 'app-webview-default' : 'app-webview-root')
    }
  }
})

test('LEGACY_IDB_PROBE_ADAPTER_VERSION 升至 v3：旧版 v2 误判写下的 absent 收据在升级后自动重查找回旧会话', async () => {
  assert.equal(firstRun.LEGACY_IDB_PROBE_ADAPTER_VERSION, 3)
  const storeMap = new Map()
  const markerStore = firstRun.createFreshInstallMarkerStore({
    read: async () => storeMap.get(firstRun.FRESH_INSTALL_MARKER_KEY) ?? null,
    write: async (v) => { storeMap.set(firstRun.FRESH_INSTALL_MARKER_KEY, v) },
    remove: async () => { storeMap.delete(firstRun.FRESH_INSTALL_MARKER_KEY) },
    now: () => 1_700_000_000_000,
  })
  const committed = await markerStore.commit({
    confirmedAt: 1_700_000_000_000,
    verification: {
      conclusion: 'absent',
      source: 'shell/adapters/legacyIdbProbe',
      sourceVersion: 2,
      legacyAppVersion: null,
      checkedAt: 1_700_000_000_000,
    },
  })
  assert.equal(committed.status, 'confirmed')

  let liveProbeCalls = 0
  const v3AdaptedProbe = firstRun.adaptLegacyIdbProbePort({
    capability: () => ({ status: 'available', reason: 'supported', detail: '' }),
    probe: async () => {
      liveProbeCalls += 1
      return { status: 'ok', version: 15, recordCount: 12 }
    },
  })
  const outcome = await firstRun.runFirstRunBootGated({
    legacyProbe: v3AdaptedProbe,
    target: { inspect: async () => ({ status: 'has-sessions', sessionCount: 1, detail: '已有新会话' }) },
    freshInstall: markerStore,
    io: { open: async () => ({ db: true }), initSchema: async () => {} },
    now: () => 1_700_000_100_000,
  })
  assert.equal(liveProbeCalls, 1, 'v2 收据不能跳过 v3 目录扩展后的复查')
  assert.equal(outcome.kind, 'opened')
  assert.equal(outcome.decision.action, 'merge-then-open')
})

test('buildLegacyReadOnlyHtml：无 indexedDB.databases() 时按磁盘证据安全回退、拦截空库创建，并支持顶层二进制与异常快报', async () => {
  const dbName = readOnly.LEGACY_IDB_DB_NAME
  const factory = new IDBFactory()
  const rawBuf = Uint8Array.of(9, 8, 7).buffer
  const subView = Uint8Array.of(99, 41, 42, 43, 100).subarray(1, 4)
  await seedV15Db(factory, dbName, { rawBuf, subView })
  const legacyWebView83Idb = stripDatabasesApi(factory)

  const runHtml = async (idb, htmlOpts, triggerGlobalError = false) => {
    const html = readOnly.buildLegacyReadOnlyHtml({ dbName, maxBatchBytes: 4096, ...htmlOpts })
    const script = html.match(/<script>([\s\S]*?)<\/script>/u)[1]
    const messages = []
    const statusEl = { textContent: '' }
    const listeners = new Map()
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('HTML 脚本超时未回传')), 3000)
      const postMessage = (payload) => {
        messages.push(payload)
        const parsed = JSON.parse(payload)
        if (!parsed.ok || messages.length === parsed.total) {
          clearTimeout(timer)
          resolve()
        }
      }
      runInNewContext(script, {
        Blob,
        FileReader: MinimalFileReader,
        TextEncoder,
        ArrayBuffer,
        Uint8Array,
        Date,
        document: { getElementById: () => statusEl },
        window: {
          indexedDB: idb,
          localStorage: { length: 1, key: () => 'app.theme', getItem: () => 'dark' },
          ReactNativeWebView: { postMessage },
          addEventListener: (type, fn) => listeners.set(type, fn),
        },
      })
      if (triggerGlobalError) {
        listeners.get('error')?.({ message: 'synthetic-webview83-runtime-err' })
      }
    })
    return { messages, statusText: statusEl.textContent }
  }

  // 1) 未确认磁盘证据时：缺 databases() 保持失败关闭 idb-databases-unavailable
  const unconfirmed = await runHtml(legacyWebView83Idb, { diskEvidenceConfirmed: false })
  assert.equal(JSON.parse(unconfirmed.messages[0]).code, 'idb-databases-unavailable')

  // 2) 磁盘证据已确认时：缺 databases() 安全无版本 open，且无损提取顶层 Blob / ArrayBuffer / 子视图 Uint8Array
  const confirmed = await runHtml(legacyWebView83Idb, { diskEvidenceConfirmed: true })
  const parsed = readOnly.parseLegacyReadOnlyMessages(confirmed.messages, {
    dbName,
    limits: readOnly.LEGACY_IDB_DEFAULT_LIMITS,
    locationId: 'app-webview-default',
  })
  assert.equal(parsed.kind, 'snapshot')
  assert.equal(parsed.source.stores.find((s) => s.name === 'sessions').rows[0].title, '华为旧版会话')
  const byField = new Map(parsed.source.attachments.map((a) => [a.field, Buffer.from(a.base64, 'base64')]))
  assert.deepEqual([...byField.get('blob')], [10, 20, 30, 40])
  assert.deepEqual([...byField.get('rawBuf')], [9, 8, 7])
  assert.deepEqual([...byField.get('subView')], [41, 42, 43])
  assert.equal(confirmed.statusText, 'done')

  // 3) 磁盘有残留但 WebView 内实际无该库：onupgradeneeded 立即 abort，只发 1 条 db-would-be-created，且绝不落盘空库
  const emptyFactory = new IDBFactory()
  const missingDbRun = await runHtml(stripDatabasesApi(emptyFactory), { diskEvidenceConfirmed: true })
  assert.equal(missingDbRun.messages.length, 1)
  assert.equal(JSON.parse(missingDbRun.messages[0]).code, 'db-would-be-created')
  assert.deepEqual(await emptyFactory.databases(), [])

  // 4) 嵌套二进制仍在客户端被拦截为 untransmittable-value，绝不静默序列化为 "{}"
  const nestedFactory = new IDBFactory()
  await seedV15Db(nestedFactory, dbName, { nestedObj: { buf: Uint8Array.of(1, 2) } })
  const nestedRun = await runHtml(stripDatabasesApi(nestedFactory), { diskEvidenceConfirmed: true })
  assert.equal(JSON.parse(nestedRun.messages[0]).code, 'untransmittable-value')

  // 5) 全局未捕获异常立刻走 fail('read-failed') 并刷新 #status，不等 20s 超时
  const hangingIdb = { open: () => ({}) }
  const errRun = await runHtml(hangingIdb, { diskEvidenceConfirmed: true }, true)
  assert.equal(JSON.parse(errRun.messages[0]).code, 'read-failed')
  assert.match(errRun.statusText, /^read-failed:/)
})

test('buildLegacyStagedReadHtml：无 Blob.arrayBuffer 与无 indexedDB.databases() 时降级到 FileReader 并保持空库拦截与状态同步', async () => {
  const dbName = 'staged-w83'
  const factory = new IDBFactory()
  const rawPayload = Buffer.from(Uint8Array.from({ length: 4096 }, (_, i) => (i * 31 + 7) % 256))

  await new Promise((resolve, reject) => {
    const req = factory.open(dbName, 15)
    req.onupgradeneeded = () => {
      req.result.createObjectStore('files', { keyPath: 'id' }).add({
        id: 'att-1',
        blob: new Blob([rawPayload], { type: 'application/octet-stream' }),
      })
    }
    req.onerror = () => reject(req.error)
    req.onsuccess = () => {
      req.result.close()
      resolve()
    }
  })

  const frames = []
  const statusEl = { textContent: '' }
  const script = stagedWebView.buildLegacyStagedReadHtml(dbName).match(/<script>([\s\S]*?)<\/script>/u)[1]
  delete Blob.prototype.arrayBuffer
  try {
    assert.equal(typeof new Blob(['x']).arrayBuffer, 'undefined')
    await runInNewContext(script, {
      Blob,
      FileReader: MinimalFileReader,
      TextEncoder,
      btoa,
      ArrayBuffer,
      Uint8Array,
      document: { getElementById: () => statusEl },
      window: {
        indexedDB: stripDatabasesApi(factory),
        localStorage: { length: 0 },
        ReactNativeWebView: { postMessage: (t) => frames.push(JSON.parse(t)) },
      },
    })
  } finally {
    Blob.prototype.arrayBuffer = nativeBlobArrayBuffer
  }

  assert.equal(frames.at(-1).final, true)
  assert.equal(statusEl.textContent, 'done')
  const blobUnits = frames
    .slice(0, -1)
    .flatMap((f) => f.units)
    .filter((u) => u.unit === 'blob')
    .map((u) => Buffer.from(u.data, 'base64'))
  assert.deepEqual(Buffer.concat(blobUnits), rawPayload)

  // 负向对照：库不存在时在无 databases() 环境下 onupgradeneeded 立即 abort，并把 #status 更新为原生探针可识别前缀
  const emptyFactory = new IDBFactory()
  const failFrames = []
  const failStatus = { textContent: '' }
  await runInNewContext(script, {
    Blob,
    FileReader: MinimalFileReader,
    TextEncoder,
    btoa,
    ArrayBuffer,
    Uint8Array,
    document: { getElementById: () => failStatus },
    window: {
      indexedDB: stripDatabasesApi(emptyFactory),
      localStorage: { length: 0 },
      ReactNativeWebView: { postMessage: (t) => failFrames.push(JSON.parse(t)) },
    },
  })
  assert.equal(failFrames.length, 1)
  assert.equal(failFrames[0].ok, false)
  assert.match(failStatus.textContent, /^db-would-be-created:/)
  assert.deepEqual(await emptyFactory.databases(), [])
})

test('Kotlin 原生静态契约：华为根目录探测、动态 Activity 获取、挂载后再起算超时及防息屏常亮闭环', () => {
  const evidenceKt = readFileSync(EVIDENCE_KT, 'utf8')
  const readerKt = readFileSync(READER_KT, 'utf8')
  const moduleKt = readFileSync(MODULE_KT, 'utf8')

  assert.match(evidenceKt, /PRIMARY_WEBVIEW_ROOTS\s*=\s*listOf\("app_webview",\s*"app_hws_webview"\)/)
  assert.match(evidenceKt, /app_hws_webview_/)
  assert.match(moduleKt, /LegacyIdbWebViewReader\.read\([^)]*\{\s*appContext\.currentActivity\s*\}/)

  assert.match(readerKt, /ACTIVITY_ATTACH_WAIT_MS\s*=\s*1500L/)
  assert.match(readerKt, /resolveAttachableActivity\(\)/)
  assert.match(readerKt, /webView\.resumeTimers\(\)/)
  assert.match(readerKt, /FLAG_KEEP_SCREEN_ON/)
  assert.match(readerKt, /clearFlags\(WindowManager\.LayoutParams\.FLAG_KEEP_SCREEN_ON\)/)
  assert.match(readerKt, /holder\?\.keepScreenOn\s*=\s*false/)
})
