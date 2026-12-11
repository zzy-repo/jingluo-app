// [layer: unit | 依赖: 无（纯 Node；替身原生句柄，不架真 WebView） | 耗时: <2s]
//
// B 线：把「真的去读旧 IndexedDB」那段接上 —— 原生 `legacyIdbRead`（Kotlin 自建系统 WebView）
// → 装配层的 `exchange` → 三态读取器。
//
// 这份用例钉的是**能在这里钉的那一半**，不是「真机读到了」：
//
//   W. 桥的名字两侧一致：页面脚本用的 `window.ReactNativeWebView.postMessage` 与 Kotlin 注入的
//      JS 接口名（`BRIDGE_NAME`）必须逐字相同，否则页面永远发不出消息（表现为超时 = unknown）；
//   H. 页面模板的只读口径：先 `indexedDB.databases()`、`onupgradeneeded` 里当场 abort、
//      事务只有 readonly、没有任何写操作（put/delete/clear/open 高版本）；
//   O. origin：页面模板**不含**任何主机字面量（origin 只能由宿主给），Kotlin 侧 `loadDataWithBaseURL`
//      用的就是入参 origin，且带路径/尾斜杠的 origin 会被判 `bad-options`（错一个字符 = 另一个空库）；
//   K. Kotlin 静态只读：没有建目录 / 写文件 / 打开 leveldb；有 `destroy()` 收场；有网络关闭三项；
//   X. exchange 契约：把 html / origin / 上限逐字传给原生；原生 ok:false 与坏回执都 reject
//      （上层折 unknown）；消息条数与累计字节第二道核对；
//   F. 端到端（替身原生）：位置 checked-found + 身份确认 ⇒ `found`，且 `found` 里带出库版本、
//      store 清单、会话行、附件元数据与每个附件的字节；origin 注不进去 ⇒ `unknown`（不是 absent）。
//
// **不在这份用例里的**（真机/编译才能验，见 B 线报告）：Kotlin 是否编译得过、`https://localhost`
// 是不是旧壳真 origin、真机上 `app_webview` 里到底有没有那个库。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'

import { ROOT, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const core = await loadTsModule('apps/mobile/src/shell/adapters/legacyIdbReadOnly.ts')
const wiring = await loadTsModule('apps/mobile/src/shell/adapters/legacyIdbReadOnlyWiring.ts')
const handles = await loadTsModule('apps/mobile/modules/jingluo-native/src/JingluoNativeHandles.ts')

const DB = 'chat-demo'
const KIND = 'legacy-idb-readonly'
const ORIGIN = 'https://localhost'

const READER_PATH = 'apps/mobile/modules/jingluo-native/android/src/main/java/expo/modules/jingluonative/LegacyIdbWebViewReader.kt'
const MODULE_PATH = 'apps/mobile/modules/jingluo-native/android/src/main/java/expo/modules/jingluonative/JingluoNativeModule.kt'

const readRepoFile = (relativePath) => readFileSync(path.join(ROOT, relativePath), 'utf8')

/* ── 替身：超时端口（永不触发；正常路径用） ─────────────────────────────────── */

const neverTimeout = () => ({ after: () => ({ cancel() {} }) })

/* ── 替身：旧库快照消息（头消息 + N 批附件） ────────────────────────────────── */

const STORES = [
  { name: 'sessions', keyPath: 'id' },
  { name: 'sessionSummaries', keyPath: 'id' },
  { name: 'files', keyPath: 'id' },
  { name: 'sessionsStaging', keyPath: 'id' },
  { name: 'filesStaging', keyPath: 'id' },
  { name: 'appAssets', keyPath: 'key' },
]

const base64Of = (text) => Buffer.from(text, 'utf8').toString('base64')

/** 一整串页面消息：头消息 seq 0 + 附件分批 seq 1..N（与页面脚本的发出顺序一致）。 */
const snapshotMessages = (overrides = {}) => {
  const blobs = overrides.blobs ?? [
    { store: 'files', field: 'blob', key: 'attachment-aaa', bytes: 3, base64: base64Of('abc') },
    { store: 'files', field: 'blob', key: 'attachment-bbb', bytes: 2, base64: base64Of('de') },
  ]
  const perBatch = overrides.blobsPerBatch ?? 1
  const batches = []
  for (let index = 0; index < blobs.length; index += perBatch) {
    batches.push(blobs.slice(index, index + perBatch))
  }
  const total = batches.length + 1
  const header = {
    kind: KIND,
    ok: true,
    seq: 0,
    total,
    dbName: overrides.dbName ?? DB,
    version: overrides.version ?? 15,
    storeNames: overrides.storeNames ?? STORES.map((store) => store.name),
    stores:
      overrides.stores ??
      STORES.map((store) => ({ name: store.name, keyPath: store.keyPath, rows: [{ [store.keyPath]: 'r1' }] })),
    settings: overrides.settings ?? { 'app.theme': 'dark' },
    blobCount: overrides.blobCount ?? blobs.length,
    blobs: [],
  }
  const messages = [JSON.stringify(header)]
  batches.forEach((batch, index) => {
    messages.push(JSON.stringify({ kind: KIND, ok: true, seq: index + 1, total, blobs: batch }))
  })
  return messages
}

/* ── 替身：原生证据（与 `LegacyIdbEvidence.kt` 的返回形状一致） ──────────────── */

const nativeEvidence = (overrides = {}) => ({
  available: true,
  packageName: 'com.example.candidate',
  certSha256: 'A'.repeat(64),
  // 真实时间序列：首装 2000 → 旧版写数据（目录 mtime 2500）→ 覆盖升级 3000。
  // 老判据要求「目录 mtime <= 首次安装时间」，这个合法场景必然为 false，
  // 于是老用户升级上来身份恒 `uncertain`、旧库永远读不成 `found`（vc52 的假阴性）。
  // 更新时刻与目录 mtime 一起证明此目录早于本次覆盖升级。
  firstInstallTimeMs: 2000,
  lastUpdateTimeMs: 3000,
  appWebviewLastModifiedMs: 2500,
  locations: core.LEGACY_IDB_KNOWN_LOCATION_IDS.map((locationId) => ({
    locationId,
    insideOwnDataDir: true,
    exists: true,
    isDirectory: true,
    readable: true,
    // 只有 app-webview-default 里真有旧 origin 的 leveldb 文件 ⇒ 那里 checked-found。
    // 目录名是 WebView 对 origin 的编码（`https_localhost_0`），**不是** URL。
    idbDirs:
      locationId === 'app-webview-default'
        ? [{ name: 'https_localhost_0.indexeddb.leveldb', leveldbFiles: 7 }]
        : [],
  })),
  ...overrides,
})

const EXPECTED = {
  packageName: 'com.example.candidate',
  signingCertSha256: 'a'.repeat(64),
  // **与生产装配逐字相同的形态**：`_layout.tsx` 传的是完整 origin `https://localhost`，
  // 不是手写的目录片段。盘上叫 `https_localhost_0.indexeddb.leveldb`，两者的翻译必须由
  // `originDirFragments` 完成。以前这里传的是 `localhost_0` 这种片段，
  // 于是单测全绿、真机永远匹配不上 —— vc52 正是这样漏过去的。
  origins: ['https://localhost'],
}

/** 造一个「原生句柄」：`evidence` + `read`（`read` 记下收到了什么，按脚本回执）。 */
const makeNative = (respond) => {
  const calls = { read: 0, requests: [] }
  return {
    calls,
    handle: {
      evidence: async () => nativeEvidence(),
      read: async (request) => {
        calls.read += 1
        calls.requests.push(request)
        return respond(request)
      },
    },
  }
}

const okResponse = (messages) => ({
  ok: true,
  messages,
  detail: 'stub-delivered',
  batches: messages.length,
  bytes: messages.reduce((sum, message) => sum + message.length, 0),
  attached: true,
  durationMs: 12,
})

/* ── W. 桥的名字两侧逐字一致 ──────────────────────────────────────────────── */

test('W1. 页面里的 postMessage 桥与 Kotlin 注入的 JS 接口名逐字相同', () => {
  const html = core.buildLegacyReadOnlyHtml({ dbName: DB, maxBatchBytes: 1024 })
  const kotlin = readRepoFile(READER_PATH)

  const bridgeMatch = /const val BRIDGE_NAME = "([^"]+)"/.exec(kotlin)
  assert.ok(bridgeMatch !== null, 'LegacyIdbWebViewReader.kt 里必须有 `const val BRIDGE_NAME = "…"`')
  const bridgeName = bridgeMatch[1]

  assert.match(
    html,
    new RegExp(`window\\.${bridgeName}\\b`),
    '页面必须从 Kotlin 注入的那个接口名取桥，否则消息永远到不了宿主（表现为超时 = unknown）',
  )
  assert.match(html, /bridge\.postMessage\(/, '页面必须真的调用桥的 postMessage')
  // 负向对照：页面**不能**依赖 react-native-webview 这个名字的其它通道（本仓没装该依赖）
  assert.ok(
    !html.includes('ReactNativeWebViewStatic') && !html.includes('webkit.messageHandlers'),
    '页面不该出现别的宿主桥（iOS 的 messageHandlers / RN WebView 的静态注入）',
  )
})

/* ── H. 页面模板的只读口径 ───────────────────────────────────────────────── */

test('H1. 页面先查 databases()，再 open()；onupgradeneeded 当场 abort；事务只有 readonly', () => {
  const html = core.buildLegacyReadOnlyHtml({ dbName: DB, maxBatchBytes: 4096 })

  const databasesAt = html.indexOf('indexedDB.databases')
  const openAt = html.indexOf('indexedDB.open(')
  assert.ok(databasesAt >= 0, '页面必须查 indexedDB.databases()（否则 open() 会建空库）')
  assert.ok(openAt > databasesAt, 'open() 必须在 databases() 之后（先确认存在，再打开）')

  // 进 onupgradeneeded = 库其实不存在：必须 abort，而不是让它把空库建出来
  const upgradeAt = html.indexOf('onupgradeneeded')
  assert.ok(upgradeAt > 0, '页面必须有 onupgradeneeded 处理')
  const upgradeBody = html.slice(upgradeAt, upgradeAt + 400)
  assert.match(upgradeBody, /\.abort\(\)/, 'onupgradeneeded 里必须 abort()')
  assert.match(upgradeBody, /db-would-be-created/, 'onupgradeneeded 里必须报 db-would-be-created')

  // 只读：事务只允许 'readonly'
  const transactionModes = [...html.matchAll(/\.transaction\([^)]*'([a-z]+)'/g)].map((match) => match[1])
  assert.deepEqual(transactionModes, ['readonly'], `事务模式只允许 readonly，实际：${transactionModes.join(',')}`)

  // 没有任何写操作 / 升级 open
  for (const forbidden of ['.put(', '.delete(', '.clear(', '.add(', '.count(']) {
    assert.ok(!html.includes(forbidden), `页面脚本不许出现 ${forbidden}（只读读取，不许写回）`)
  }
  assert.ok(
    !/indexedDB\.open\(\s*[^,)]+,\s*[0-9]/.test(html),
    'open() 不许带版本号：带版本 = 可能触发升级（升级就是写库）',
  )
})

test('H2. 页面模板不含任何主机字面量（origin 只能由宿主给）', () => {
  const html = core.buildLegacyReadOnlyHtml({ dbName: DB, maxBatchBytes: 4096 })
  assert.ok(!html.includes('https://'), '页面模板里不许出现 https:// 主机：origin 由宿主 loadDataWithBaseURL 给')
  assert.ok(!html.includes('localhost'), '页面模板里不许出现 localhost：换 origin 就是另一个库，这个决定不能写在页面里')
  assert.ok(!html.includes('capacitor'), '页面模板里不许出现 capacitor 字样（旧壳协议细节留在装配层）')
})

/* ── O. origin 怎么进 WebView ─────────────────────────────────────────────── */

test('O1. Kotlin 把入参 origin 逐字交给 loadDataWithBaseURL，并校验 origin 形状', () => {
  const kotlin = readRepoFile(READER_PATH)
  assert.match(
    kotlin,
    /loadDataWithBaseURL\(\s*origin\s*,\s*html\s*,/,
    'loadDataWithBaseURL 的第一个参数必须就是入参 origin（不许拼接、不许写死主机）',
  )
  assert.match(kotlin, /ORIGIN_PATTERN/, 'Kotlin 侧必须有 origin 形状校验')
  const patternMatch = /ORIGIN_PATTERN = Regex\("([^"]+)"\)/.exec(kotlin)
  assert.ok(patternMatch !== null, '必须能读到 ORIGIN_PATTERN 的正则')
  const pattern = new RegExp(patternMatch[1].replace(/\\\\/g, '\\'))
  assert.equal(pattern.test(ORIGIN), true, 'ORIGIN_PATTERN 必须接受 https://localhost')
  assert.equal(pattern.test(`${ORIGIN}/`), false, '带尾斜杠的 origin 必须被拒（不是逐字同一个 origin）')
  assert.equal(pattern.test(`${ORIGIN}/app`), false, '带路径的 origin 必须被拒')
  assert.equal(pattern.test('http://localhost'), false, '非 https 必须被拒')
  assert.equal(pattern.test('capacitor://localhost'), false, 'capacitor scheme 必须被拒')
})

test('O2. exchange 把 origin 原样传给原生；不是 origin 的字符串一律 reject，绝不发请求', async () => {
  const seen = []
  const exchange = wiring.createLegacyIdbWebViewExchange({
    read: async (request) => {
      seen.push(request)
      return okResponse([JSON.stringify({ kind: KIND, ok: true, seq: 0, total: 1 })])
    },
    origin: ORIGIN,
    dbName: DB,
    limits: core.LEGACY_IDB_DEFAULT_LIMITS,
  })
  const html = core.buildLegacyReadOnlyHtml({ dbName: DB, maxBatchBytes: core.LEGACY_IDB_DEFAULT_LIMITS.maxBatchBytes })
  const messages = await exchange({ html, timeoutMs: 20000, locationId: 'app-webview-default' })
  assert.equal(messages.length, 1)
  assert.equal(seen.length, 1, '合法 origin 必须真的发一次请求')
  assert.equal(seen[0].origin, ORIGIN, 'origin 必须逐字传下去（多一个斜杠就是另一个库）')
  assert.equal(seen[0].html, html, 'html 必须逐字传下去（原生不许改脚本）')
  assert.equal(seen[0].dbName, DB)
  assert.equal(seen[0].locationId, 'app-webview-default')
  // 原生自终止比上层早 2s（见装配层注释：上层超时不能替原生拆 WebView）
  assert.equal(seen[0].timeoutMs, 18000)
  assert.equal(
    seen[0].maxBatchBytes,
    core.LEGACY_IDB_DEFAULT_LIMITS.maxBatchBytes + 4096,
    '单条批消息上限 = 页面 base64 上限 + JSON 外壳余量',
  )
  assert.equal(seen[0].maxHeaderBytes, core.LEGACY_IDB_DEFAULT_LIMITS.maxAccumulatedBytes)
  assert.equal(seen[0].maxAccumulatedBytes, core.LEGACY_IDB_DEFAULT_LIMITS.maxAccumulatedBytes)
  assert.equal(seen[0].maxBatchCount, core.LEGACY_IDB_DEFAULT_LIMITS.maxBatchCount)

  // 本层唯一的 origin 判断是「这串东西到底是不是一个 origin」：连 `://` 都没有的（目录名片段）
  // 一律不发请求 —— 把它当 origin 塞进 WebView 会打开另一个空库。
  for (const fragment of ['localhost_0', 'legacy_shell_0', '', 'https_localhost_0.indexeddb.leveldb']) {
    const badExchange = wiring.createLegacyIdbWebViewExchange({
      read: async () => {
        throw new Error('不该被调用')
      },
      origin: fragment,
      dbName: DB,
      limits: core.LEGACY_IDB_DEFAULT_LIMITS,
    })
    await assert.rejects(
      () => badExchange({ html, timeoutMs: 20000, locationId: 'app-webview-default' }),
      /legacy-idb-origin-invalid/,
      `「${fragment}」不是 origin，必须被拒：开在错的 origin 上只会读到另一个空库`,
    )
  }

  // 协议与形状的判定在原生一侧（O1 已用 ORIGIN_PATTERN 逐条验过）：本层**不改写**，
  // 逐字交下去，由原生判 bad-options ⇒ 上层仍是 unknown（失败关闭）。
  const forwarded = []
  const passthrough = wiring.createLegacyIdbWebViewExchange({
    read: async (request) => {
      forwarded.push(request.origin)
      return okResponse([JSON.stringify({ kind: KIND, ok: true, seq: 0, total: 1 })])
    },
    origin: `${ORIGIN}/`,
    dbName: DB,
    limits: core.LEGACY_IDB_DEFAULT_LIMITS,
  })
  await passthrough({ html, timeoutMs: 20000, locationId: 'app-webview-default' })
  assert.deepEqual(forwarded, [`${ORIGIN}/`], '尾斜杠不许被本层悄悄去掉：改写 origin 就是把「读错地方」藏起来')
})

/* ── K. Kotlin 静态只读 + 收场 + 断网 ────────────────────────────────────── */

test('K1. 原生读取器：断网三项齐、必销毁 WebView、不写任何文件/不开 leveldb', () => {
  const kotlin = readRepoFile(READER_PATH)

  assert.match(kotlin, /blockNetworkLoads = true/, '必须关掉网络装载')
  assert.match(kotlin, /cacheMode = WebSettings\.LOAD_NO_CACHE/, '必须禁用缓存')
  assert.match(kotlin, /loadDataWithBaseURL\(/, '必须用 loadDataWithBaseURL 在旧 origin 下装页面')
  assert.match(kotlin, /javaScriptEnabled = true/, '必须开 JS（读库脚本要跑）')
  assert.match(kotlin, /domStorageEnabled = true/, '必须开 DomStorage（IndexedDB / localStorage 的前提）')
  assert.match(kotlin, /addJavascriptInterface\(/, '必须注入 JS 接口把结果按批交回来')
  assert.match(kotlin, /\.destroy\(\)/, '用完必须 destroy()')
  assert.match(kotlin, /Looper\.getMainLooper\(\)/, 'WebView 的一切必须在主线程')

  // 只读纪律：本文件不许有落盘/建库/开 leveldb 的调用
  for (const forbidden of ['FileOutputStream', 'createNewFile', 'mkdirs()', 'mkdir()', 'RandomAccessFile', 'SQLiteDatabase']) {
    assert.ok(!kotlin.includes(forbidden), `原生读取器不许出现 ${forbidden}（只读读取，绝不写回）`)
  }
  assert.ok(!/leveldb/i.test(kotlin), '不许自己打开 leveldb（那是绕过 origin 分账去读别人的目录）')
})

test('K2. 模块注册了 legacyIdbRead，且用 Promise 异步回传（不阻塞主线程同步等）', () => {
  const module = readRepoFile(MODULE_PATH)
  assert.match(module, /AsyncFunction\("legacyIdbRead"\)/, '必须注册 legacyIdbRead')
  assert.match(module, /LegacyIdbWebViewReader\.read\(/, 'legacyIdbRead 必须调读取器')
  assert.match(module, /promise\.resolve\(/, 'legacyIdbRead 必须用 Promise 回传（读取是异步的）')
  // 选项键名两侧逐字对应（改一处漏另一处就红）
  for (const key of [
    'html',
    'origin',
    'dbName',
    'locationId',
    'timeoutMs',
    'maxBatchBytes',
    'maxHeaderBytes',
    'maxAccumulatedBytes',
    'maxBatchCount',
  ]) {
    assert.match(
      readRepoFile(READER_PATH),
      new RegExp(`const val OPTION_[A-Z_]+ = "${key}"`),
      `Kotlin 侧缺少选项键 ${key}`,
    )
  }
})

/* ── X. exchange 契约：原生失败一律 reject（上层折 unknown） ───────────────── */

test('X1. 原生 ok:false（超时/装载失败）⇒ exchange reject，read 落 unknown 而不是空库', async () => {
  const native = makeNative(() => ({
    ok: false,
    code: 'timeout',
    detail: '旧库没有在 17000ms 内交付完所有批次',
    attached: true,
    durationMs: 18000,
  }))
  const access = wiring.createLegacyIdbReadOnlyAccessFromNative({
    native: native.handle,
    expected: EXPECTED,
    exchange: null,
    webViewOrigin: ORIGIN,
    timeout: neverTimeout(),
  })
  const result = await access.read()
  assert.equal(native.calls.read, 1, '位置 checked-found 时必须真的去读一次')
  assert.equal(result.state, 'unknown', `原生失败不许变成 absent / found：${JSON.stringify(result)}`)
  assert.equal(result.reason, 'webview-load-failed')
  assert.match(result.detail, /timeout/, '失败原因必须把原生的码带出来（否则真机上没法定位）')
})

test('X2. 原生交付空消息 / 坏回执 ⇒ 都是 unknown（不是「空库」）', async () => {
  const empty = makeNative(() => okResponse([]))
  const emptyAccess = wiring.createLegacyIdbReadOnlyAccessFromNative({
    native: empty.handle,
    expected: EXPECTED,
    exchange: null,
    webViewOrigin: ORIGIN,
    timeout: neverTimeout(),
  })
  const emptyResult = await emptyAccess.read()
  assert.equal(emptyResult.state, 'unknown')
  assert.equal(emptyResult.reason, 'webview-load-failed')

  // 句柄层：原生回的不是 JSON 字符串 ⇒ host-malformed-payload（不猜）
  const runtime = {
    legacyIdbEvidence: async () => nativeEvidence(),
    legacyIdbRead: async () => 'not-json{',
  }
  const loaded = handles.loadJingluoNativeHandles(runtime)
  const response = await loaded.legacyIdb.read({
    html: '<html></html>',
    origin: ORIGIN,
    dbName: DB,
    locationId: 'app-webview-default',
    timeoutMs: 1000,
    maxBatchBytes: 1024,
    maxHeaderBytes: 1024,
    maxAccumulatedBytes: 4096,
    maxBatchCount: 8,
  })
  assert.equal(response.ok, false)
  assert.equal(response.code, 'host-malformed-payload')
})

test('X3. 句柄层解析原生 JSON 回执；原生抛异常 ⇒ native-threw（不吞）', async () => {
  const messages = snapshotMessages()
  const runtime = {
    legacyIdbEvidence: async () => nativeEvidence(),
    legacyIdbRead: async () =>
      JSON.stringify({
        ok: true,
        code: 'ok',
        messages,
        batches: messages.length,
        bytes: 100,
        attached: true,
        durationMs: 5,
        detail: 'stub',
      }),
  }
  const loaded = handles.loadJingluoNativeHandles(runtime)
  const response = await loaded.legacyIdb.read({
    html: '<html></html>',
    origin: ORIGIN,
    dbName: DB,
    locationId: 'app-webview-default',
    timeoutMs: 1000,
    maxBatchBytes: 1024,
    maxHeaderBytes: 1024,
    maxAccumulatedBytes: 4096,
    maxBatchCount: 8,
  })
  assert.equal(response.ok, true)
  assert.deepEqual(response.messages, messages)

  const throwing = handles.loadJingluoNativeHandles({
    legacyIdbEvidence: async () => nativeEvidence(),
    legacyIdbRead: async () => {
      throw new Error('bridge exploded')
    },
  })
  const failed = await throwing.legacyIdb.read({
    html: '<html></html>',
    origin: ORIGIN,
    dbName: DB,
    locationId: 'app-webview-default',
    timeoutMs: 1000,
    maxBatchBytes: 1024,
    maxHeaderBytes: 1024,
    maxAccumulatedBytes: 4096,
    maxBatchCount: 8,
  })
  assert.equal(failed.ok, false)
  assert.equal(failed.code, 'native-threw')
  assert.match(failed.detail, /bridge exploded/, '「为什么没读到」的原文不许被归约成一个码名')
})

/* ── F. 端到端（替身原生）：真机那条路能出 found ─────────────────────────── */

test('F1. 位置 checked-found + 身份确认 + origin 可解析 ⇒ found，且带出 D 线要的全部字段', async () => {
  const messages = snapshotMessages()
  const native = makeNative(() => okResponse(messages))
  const access = wiring.createLegacyIdbReadOnlyAccessFromNative({
    native: native.handle,
    expected: EXPECTED,
    exchange: null,
    webViewOrigin: ORIGIN,
    timeout: neverTimeout(),
  })
  const result = await access.read()
  assert.equal(result.state, 'found', `期望 found，实际 ${JSON.stringify(result)}`)
  assert.equal(result.reason, 'legacy-idb-present')
  assert.equal(result.source.dbName, DB)
  assert.equal(result.source.schemaVersion, 15)
  assert.equal(result.source.locationId, 'app-webview-default')
  assert.deepEqual([...result.source.storeNames].sort(), [...STORES.map((store) => store.name)].sort())
  assert.equal(result.source.stores.length, STORES.length)
  assert.deepEqual(
    result.source.stores.find((store) => store.name === 'sessions').rows,
    [{ id: 'r1' }],
    '会话行必须原样带出',
  )
  assert.equal(result.source.attachments.length, 2, '每个附件的字节都要带出来（分批收齐）')
  assert.deepEqual(
    result.source.attachments.map((entry) => [entry.store, entry.field, entry.key, entry.bytes]),
    [
      ['files', 'blob', 'attachment-aaa', 3],
      ['files', 'blob', 'attachment-bbb', 2],
    ],
  )
  assert.equal(
    Buffer.from(result.source.attachments[0].base64, 'base64').toString('utf8'),
    'abc',
    'base64 必须解回原始字节（内容寻址键 attachment-<sha256> 的那个原件）',
  )
  assert.deepEqual(result.source.settings, { 'app.theme': 'dark' })
  // 传给原生的上限必须与本层 limits 一致（两处口径不许漂）
  assert.equal(native.calls.requests[0].maxBatchCount, core.LEGACY_IDB_DEFAULT_LIMITS.maxBatchCount)
})

test('startup stages only explicit native oversize and preserves the original refusal', async () => {
  for (const code of ['header-too-large', 'batch-too-large', 'accumulated-cap', 'batch-count-cap', 'native-threw', 'protocol']) {
    const signals = []
    const native = makeNative(() => ({ ok: false, code, messages: [] }))
    const access = wiring.createLegacyIdbReadOnlyAccessFromNative({ native: native.handle, expected: EXPECTED,
      exchange: null, webViewOrigin: ORIGIN, timeout: neverTimeout(), onOversize: (source) => signals.push(source),
    })
    const result = await access.read()
    assert.equal(result.state, 'unknown')
    assert.equal(result.nativeBridgeCode, code)
    assert.equal(signals.length, ['native-threw', 'protocol'].includes(code) ? 0 : 1)
    if (signals.length) assert.deepEqual(signals[0], { dbName: DB, origin: ORIGIN, locationId: native.calls.requests[0].locationId })
  }
})

test('explicit oversize can open the first-run probe only after sealing; failure stays blocked', async () => {
  const { createLegacyReadProbePort, withSealedOversizeProbe } = await loadTsModule('apps/mobile/src/shell/adapters/legacyReadBootProbe.ts')
  for (const [code, fail, expected] of [['header-too-large', false, 'ok'], ['header-too-large', true, 'probe-failed'],
    ['attachment-too-large', false, 'ok'], ['attachment-memory-cap', false, 'ok'], ['attachment-memory-cap', true, 'unreadable'],
    ['read-failed', false, 'probe-failed'], ['protocol', false, 'probe-failed']]) {
    let source
    const pageFailure = code.startsWith('attachment-') || code === 'read-failed'
    const native = makeNative(() => pageFailure
      ? okResponse([JSON.stringify({ kind: KIND, ok: false, code })]) : { ok: false, code, messages: [] })
    const access = wiring.createLegacyIdbReadOnlyAccessFromNative({ native: native.handle, expected: EXPECTED,
      exchange: null, webViewOrigin: ORIGIN, timeout: neverTimeout(), onOversize: (next) => { source = next },
    })
    const old = createLegacyReadProbePort(access)
    const probe = withSealedOversizeProbe(old, async () => {
      if (!source) return undefined
      if (fail) throw new Error('unsealed')
      return { version: 15, recordCount: 2 }
    })
    assert.equal((await probe.probe()).status, expected)
    assert.equal(old.outcome().state, 'unknown')
  }
})

test('an intact default-profile legacy database is not probed with the wrong expected signing certificate', async () => {
  for (const matches of [false, true]) {
    const native = makeNative(() => okResponse(snapshotMessages()))
    const evidence = []
    const access = wiring.createLegacyIdbReadOnlyAccessFromNative({ native: native.handle,
      expected: matches ? EXPECTED : { ...EXPECTED, signingCertSha256: '0'.repeat(64) },
      exchange: null, webViewOrigin: ORIGIN, timeout: neverTimeout(),
      onIdentityEvidence: (identity) => evidence.push(identity),
    })
    const result = await access.read()
    assert.equal(evidence[0].signingCertMatchesLegacy, matches)
    assert.equal(evidence[0].legacyResidue, 'present')
    assert.equal(native.calls.requests.length, matches ? 1 : 0)
    assert.equal(result.state, matches ? 'found' : 'unknown')
    if (!matches) assert.equal(result.reason, 'identity-uncertain')
  }
})

test('F2. 页面报 db-not-found ⇒ unknown(db-not-observed)（不是 absent：这是「看不到」不是「没有」）', async () => {
  const pageFailure = [JSON.stringify({ kind: KIND, ok: false, code: 'db-not-found', detail: 'legacy-db-not-found:chat-demo' })]
  const native = makeNative(() => okResponse(pageFailure))
  const access = wiring.createLegacyIdbReadOnlyAccessFromNative({
    native: native.handle,
    expected: EXPECTED,
    exchange: null,
    webViewOrigin: ORIGIN,
    timeout: neverTimeout(),
  })
  const result = await access.read()
  assert.equal(result.state, 'unknown')
  assert.equal(result.reason, 'db-not-observed')
})

test('F3. 没有可解析的 origin ⇒ 不造 exchange、不读原生，落 unknown（失败关闭）', async () => {
  const native = makeNative(() => okResponse(snapshotMessages()))
  const access = wiring.createLegacyIdbReadOnlyAccessFromNative({
    native: native.handle,
    // 这一档钉的是「origin 认不出来 ⇒ 不造通道、失败关闭」，所以**故意**只给目录名片段
    // （不含 `://`）。生产装配给的是完整 origin（见 EXPECTED），两者不能共用同一个常量：
    // 共用会让这条用例在 EXPECTED 变成真 origin 之后悄悄失效。
    expected: { ...EXPECTED, origins: ['https_localhost_0'] },
    exchange: null,
    timeout: neverTimeout(),
  })
  const result = await access.read()
  assert.equal(result.state, 'unknown')
  assert.equal(result.reason, 'webview-load-failed')
  assert.equal(native.calls.read, 0, 'origin 认不出来时根本不该开 WebView（空 WebView 只能得出 unknown）')
})

test('F5. 目录身份按整个 LevelDB 目录名比较；相似主机、端口和备份不得打开 WebView', async () => {
  for (const name of ['https_localhost_8443.indexeddb.leveldb', 'https_localhost-other_0.indexeddb.leveldb',
    'https_localhost_0.indexeddb.leveldb.bak', 'old-https_localhost_0.indexeddb.leveldb',
    'https_localhost_0.indexeddb.blob', 'http_localhost_0.indexeddb.leveldb']) {
    const native = makeNative(() => okResponse(snapshotMessages()))
    const raw = nativeEvidence()
    raw.locations[0].idbDirs[0].name = name
    native.handle.evidence = async () => raw
    const access = wiring.createLegacyIdbReadOnlyAccessFromNative({ native: native.handle, expected: EXPECTED,
      exchange: null, webViewOrigin: ORIGIN, timeout: neverTimeout() })
    assert.equal((await access.read()).state, 'absent', name)
    assert.equal(native.calls.read, 0, name)
  }
})

test('F6. 已发现的目录必须对应打开的 origin 与 profile；不能用另一处的证据开默认 WebView', async () => {
  for (const mode of ['wrong-origin', 'second-origin-only', 'process-only', 'wrong-cert']) {
    const native = makeNative(() => okResponse(snapshotMessages()))
    const raw = nativeEvidence()
    if (mode === 'process-only') {
      raw.locations[2].idbDirs = raw.locations[0].idbDirs
      raw.locations[0].idbDirs = []
    }
    if (mode === 'wrong-cert') raw.certSha256 = 'b'.repeat(64)
    native.handle.evidence = async () => raw
    const other = 'https://other.test'
    const expected = mode === 'second-origin-only' ? { ...EXPECTED, origins: [other, ORIGIN] } : EXPECTED
    const access = wiring.createLegacyIdbReadOnlyAccessFromNative({ native: native.handle, expected,
      exchange: null, webViewOrigin: ['wrong-origin', 'second-origin-only'].includes(mode) ? other : ORIGIN,
      timeout: neverTimeout() })
    assert.equal((await access.read()).state, 'unknown', mode)
    assert.equal(native.calls.read, 0, mode)
  }
})

test('F7. 升级后碰过目录仍可核验实际旧库；若页面没看到具名库则 unknown 而非 absent', async () => {
  for (const present of [true, false]) {
    const messages = present ? snapshotMessages() : [JSON.stringify({ kind: KIND, ok: false, code: 'db-not-found', detail: DB })]
    const native = makeNative(() => okResponse(messages))
    native.handle.evidence = async () => nativeEvidence({ appWebviewExists: true, appWebviewLastModifiedMs: 4000 })
    const access = wiring.createLegacyIdbReadOnlyAccessFromNative({ native: native.handle, expected: EXPECTED,
      exchange: null, webViewOrigin: ORIGIN, timeout: neverTimeout() })
    const result = await access.read()
    assert.equal(result.state, present ? 'found' : 'unknown')
    assert.equal(result.reason, present ? 'legacy-idb-present' : 'db-not-observed')
    assert.equal(native.calls.read, 1)
  }
})

test('F4. 显式注入的 exchange 优先于原生自动装配（集成方可覆盖）', async () => {
  let injected = 0
  const native = makeNative(() => okResponse(snapshotMessages()))
  const access = wiring.createLegacyIdbReadOnlyAccessFromNative({
    native: native.handle,
    expected: EXPECTED,
    exchange: async () => {
      injected += 1
      return snapshotMessages()
    },
    webViewOrigin: ORIGIN,
    timeout: neverTimeout(),
  })
  const result = await access.read()
  assert.equal(result.state, 'found')
  assert.equal(injected, 1)
  assert.equal(native.calls.read, 0, '显式 exchange 在场时，原生读取不该被调用')
})
