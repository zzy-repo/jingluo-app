// [layer: unit | 依赖: fake-indexeddb / idb（仓库已装，零浏览器零网络） | 耗时: <5s]
//
// W15-07：三项基础设施与功能闭环收口验证
//   子项 A：`tests/helpers/merged-entry.mjs` 的 IDB 全局保留与批内隔离 + `tests/run-layer.mjs` 批内红重跑判定
//   子项 B：`src/services/updateManifest.ts` 的 `parseManifest` 补齐 `updateTier` 解析并打通 `decideStartupGate`
//   子项 C：`src/services/diagnostics/fields.ts` 的 `endpointKeyFromUrl` 支持同域名多路径前缀最长匹配
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/w15-07-infra-closings.test.mjs
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const MERGED_ENTRY = path.join(ROOT, 'tests/helpers/merged-entry.mjs')
const PRELOAD = path.join(ROOT, 'tests/helpers/injected.mjs')

const updateManifest = await loadTsModule('src/services/updateManifest.ts')
const updates = await loadTsModule('src/features/updates/index.ts')
const fields = await loadTsModule('src/services/diagnostics/fields.ts')

const { parseManifest, saveManifestSnapshot, readManifestSnapshot, PRIMARY_RELEASE_BASE } = updateManifest
const { decideStartupGate, enterReadOnlyMode } = updates
const { endpointKeyFromUrl } = fields

const CLEAN_ENV = (() => {
  const env = { ...process.env }
  delete env.NODE_TEST_CONTEXT
  return env
})()

const runBatch = (files) =>
  spawnSync(
    process.execPath,
    ['--experimental-transform-types', '--import', pathToFileURL(PRELOAD).href, MERGED_ENTRY, ...files],
    { cwd: ROOT, encoding: 'utf8', env: CLEAN_ENV, timeout: 60_000 }
  )

// ───────────────────────────────────────────── 1. 子项 A：IDB 全局保留与批内库隔离

/**
 * 夹具目录必须能让 Node 的模块解析走到仓库的 node_modules（#160）：以前放在 `os.tmpdir()`（/tmp），
 * 夹具里 `await import('fake-indexeddb/auto')` 从 /tmp 往上找不到仓库依赖 → 「加载失败」，三档共红。
 * 放进仓库自己的 `node_modules/.cache/`（已被 gitignore，向上正好能解析到 `<repo>/node_modules/fake-indexeddb`），
 * 并在 t.after 里清理。
 */
const makeFixtureDir = (prefix) => {
  const base = path.join(ROOT, 'node_modules', '.cache')
  mkdirSync(base, { recursive: true })
  return mkdtempSync(path.join(base, prefix))
}

/** 夹具能解析到仓库依赖的自检：解析不到就在这里红，而不是在嵌套子进程里变成一条难懂的「加载失败」 */
const assertResolvesRepoDeps = (dir) => {
  const probe = spawnSync(process.execPath, ['--input-type=module', '-e', "await import('fake-indexeddb/auto')"], {
    cwd: dir,
    encoding: 'utf8',
    env: CLEAN_ENV,
  })
  assert.equal(probe.status, 0, `夹具目录 ${dir} 解析不到 fake-indexeddb（夹具位置选错了？）：\n${probe.stderr}`)
}

const IDB_SECOND_ISOLATED_ASSERT = "  assert.deepEqual(rows, [], '新文件打开同名 chat-demo 库必须为空')"
/** 负向对照：把「必须为空」改成「必须读到上一个文件写的脏数据」——隔离是真的，这条断言就必红 */
const IDB_SECOND_LEAK_ASSERT = "  assert.deepEqual(rows.map((row) => row.id), ['polluted-session'], '（负向对照）故意断言读到了前一个文件的数据')"

test('子项 A-1：同一合并批次先后运行两个依赖 fake-indexeddb/auto 的测试文件，后一个文件不报 indexedDB is not defined 且 chat-demo 库完全隔离', (t) => {
  const dir = makeFixtureDir('w15-07-idb-batch-')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  assertResolvesRepoDeps(dir)

  const fileA = path.join(dir, 'idb-first.test.mjs')
  const fileB = path.join(dir, 'idb-second.test.mjs')

  // 第一个测试：import('fake-indexeddb/auto')，打开 chat-demo 库并写入一条污染记录，同时挂一个普通全局属性
  writeFileSync(
    fileA,
    [
      "import test from 'node:test'",
      "import assert from 'node:assert/strict'",
      "await import('fake-indexeddb/auto')",
      "globalThis.__LEAKED_FLAG__ = 'from-first'",
      "test('第一个测试写入 chat-demo', async () => {",
      "  assert.equal(typeof globalThis.indexedDB, 'object')",
      "  assert.equal(typeof globalThis.IDBKeyRange, 'function')",
      "  const db = await new Promise((resolve, reject) => {",
      "    const req = indexedDB.open('chat-demo', 1)",
      "    req.onupgradeneeded = () => req.result.createObjectStore('sessions', { keyPath: 'id' })",
      "    req.onsuccess = () => resolve(req.result)",
      "    req.onerror = () => reject(req.error)",
      "  })",
      "  await new Promise((resolve, reject) => {",
      "    const tx = db.transaction('sessions', 'readwrite')",
      "    tx.objectStore('sessions').put({ id: 'polluted-session', title: '脏数据' })",
      "    tx.oncomplete = () => resolve()",
      "    tx.onerror = () => reject(tx.error)",
      "  })",
      "  db.close()",
      "  const dbs = await indexedDB.databases()",
      "  assert.equal(dbs.some((entry) => entry.name === 'chat-demo'), true)",
      "})",
      "",
    ].join('\n'),
    'utf8'
  )

  // 第二个测试：再次 import('fake-indexeddb/auto')（命中 ESM 缓存），验证 IDB 构造器都在、普通全局被清理、且 chat-demo 是全新干净库
  writeFileSync(
    fileB,
    [
      "import test from 'node:test'",
      "import assert from 'node:assert/strict'",
      "await import('fake-indexeddb/auto')",
      "test('第二个测试：IDB 全局仍在，且前一个文件的 chat-demo 库未泄漏', async () => {",
      "  assert.equal(globalThis.__LEAKED_FLAG__, undefined, '普通全局属性必须被 restoreGlobals 清除')",
      "  for (const name of ['indexedDB', 'IDBFactory', 'IDBDatabase', 'IDBTransaction', 'IDBObjectStore', 'IDBIndex', 'IDBCursor', 'IDBCursorWithValue', 'IDBRequest', 'IDBOpenDBRequest', 'IDBKeyRange', 'IDBVersionChangeEvent']) {",
      "    assert.notEqual(globalThis[name], undefined, `全局 ${name} 不得被误删`)",
      "  }",
      "  const dbsBefore = await indexedDB.databases()",
      "  assert.deepEqual(dbsBefore, [], '切换文件后应重置为全新的 IDBFactory，旧 chat-demo 不得残留')",
      "  const db = await new Promise((resolve, reject) => {",
      "    const req = indexedDB.open('chat-demo', 1)",
      "    req.onupgradeneeded = () => req.result.createObjectStore('sessions', { keyPath: 'id' })",
      "    req.onsuccess = () => resolve(req.result)",
      "    req.onerror = () => reject(req.error)",
      "  })",
      "  const rows = await new Promise((resolve, reject) => {",
      "    const req = db.transaction('sessions', 'readonly').objectStore('sessions').getAll()",
      "    req.onsuccess = () => resolve(req.result)",
      "    req.onerror = () => reject(req.error)",
      "  })",
      "  assert.deepEqual(rows, [], '新文件打开同名 chat-demo 库必须为空')",
      "  db.close()",
      "})",
      "",
    ].join('\n'),
    'utf8'
  )

  const res = runBatch([fileA, fileB])
  assert.equal(res.status, 0, `合并批次运行失败：\n${res.stdout}\n${res.stderr}`)
  assert.match(res.stdout, /<< FILE [^\n]*idb-first\.test\.mjs PASS tests=1 pass=1 fail=0/)
  assert.match(res.stdout, /<< FILE [^\n]*idb-second\.test\.mjs PASS tests=1 pass=1 fail=0/)

  // 负向对照（#160 关闭条件 3）：同一批夹具，第二个文件改成「必须读到第一个文件的脏数据」→ 批必须红。
  // 证明上面的「库完全隔离」断言不是恒真（隔离若失效，这条才会变绿，而上面那条会变红）。
  const secondSource = readFileSync(fileB, 'utf8')
  assert.ok(secondSource.includes(IDB_SECOND_ISOLATED_ASSERT), '夹具文案变了：负向对照找不到要替换的隔离断言')
  writeFileSync(fileB, secondSource.replace(IDB_SECOND_ISOLATED_ASSERT, IDB_SECOND_LEAK_ASSERT), 'utf8')
  const leaky = runBatch([fileA, fileB])
  assert.equal(leaky.status, 1, `故意断言泄漏的批次必须红：\n${leaky.stdout}\n${leaky.stderr}`)
  assert.match(leaky.stdout, /<< FILE [^\n]*idb-second\.test\.mjs FAIL/)
})

test('子项 A-2：批内红且单文件重跑仍红时，run-layer 必须铁面无私判 FAIL（绝不盖成 PASS）', () => {
  const runLayerSource = readFileSync(path.join(ROOT, 'tests/run-layer.mjs'), 'utf8')
  assert.match(runLayerSource, /批内红 \+ 单跑仍红 → 真红 FAIL/)
  assert.match(runLayerSource, /failed:\s*unitResults\.some\(\(entry\)\s*=>\s*!entry\.ok\s*&&\s*!entry\.skipped\)/)

  // 实跑一次合并批次包含必红文件（顶层断言失败 / process.exit(1)），验证 merged-entry 退出码为 1 且标记 FAIL
  const dir = mkdtempSync(path.join(tmpdir(), 'w15-07-red-batch-'))
  try {
    const passFile = path.join(dir, 'pass.test.mjs')
    const failFile = path.join(dir, 'true-red.test.mjs')
    writeFileSync(passFile, "import test from 'node:test'; test('ok', () => {});\n", 'utf8')
    writeFileSync(
      failFile,
      "import assert from 'node:assert/strict'; assert.equal(1, 2, '必红断言');\n",
      'utf8'
    )
    const batch = runBatch([passFile, failFile])
    assert.equal(batch.status, 1, '存在失败文件的合并批次退出码必须为 1')
    assert.match(batch.stdout, /<< FILE [^\n]*true-red\.test\.mjs FAIL tests=0 pass=0 fail=1/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ───────────────────────────────────────────── 2. 子项 B：parseManifest 解析 updateTier 并闭合启动强更闸门

const SHA = 'a'.repeat(64)
const T = 1_760_000_000_000

const rawRelease = (overrides = {}) => ({
  version: '1.5.0',
  versionCode: 200,
  size: 8 * 1024 * 1024,
  file: 'apk/deepseek-chat-1.5.0.apk',
  changes: ['安全修复與强更策略'],
  buildType: 'stable',
  artifactVariant: 'standard',
  sha256: SHA,
  ...overrides,
})

test('子项 B-1：parseManifest 解析 updateTier（兼容 updateTier / update_tier / tier），且原样打通 decideStartupGate 触发 Android 强更只读闸门', () => {
  // 1) 三种合法档位 + 三种兼容字段名
  const parsed = parseManifest({
    latest: '1.5.2',
    releases: [
      rawRelease({ version: '1.5.2', versionCode: 202, updateTier: 'forced' }),
      rawRelease({ version: '1.5.1', versionCode: 201, update_tier: 'soft' }),
      rawRelease({ version: '1.5.0', versionCode: 200, tier: 'normal' }),
    ],
  })

  assert.equal(parsed[0].updateTier, 'forced')
  assert.equal(parsed[1].updateTier, 'soft')
  assert.equal(parsed[2].updateTier, 'normal')

  // 2) 直接把 parseManifest 的产物交给 decideStartupGate：Android 下 forced 必须命中并激活只读闸门（不再空转成 normal）
  const forcedGate = decideStartupGate({
    versionCode: 100,
    variant: 'standard',
    channel: 'stable',
    platform: 'android',
    now: T,
    lastCheckedAt: null,
    snapshot: null,
    fetchOutcome: { ok: true, rows: [parsed[0]], base: PRIMARY_RELEASE_BASE },
  })
  assert.equal(forcedGate.decision.tier, 'forced', 'parseManifest 解析出的 forced 必须让 decideStartupGate 判出 forced')
  assert.equal(forcedGate.decision.reason, 'forced')
  assert.equal(forcedGate.decision.release?.versionCode, 202)

  const readOnly = enterReadOnlyMode({ gate: forcedGate.decision, now: T })
  assert.equal(readOnly.active, true, 'Android 强更命中后必须进入只读模式')
  assert.equal(readOnly.requiredVersionCode, 202)

  // 3) soft 档位经过 parseManifest → decideStartupGate 判出 soft
  const softGate = decideStartupGate({
    versionCode: 100,
    variant: 'standard',
    channel: 'stable',
    platform: 'android',
    now: T,
    lastCheckedAt: null,
    snapshot: null,
    fetchOutcome: { ok: true, rows: [parsed[1]], base: PRIMARY_RELEASE_BASE },
  })
  assert.equal(softGate.decision.tier, 'soft')
  assert.equal(softGate.decision.reason, 'soft')

  // 4) normal 档位经过 parseManifest → decideStartupGate 判出 none (tier-normal)
  const normalGate = decideStartupGate({
    versionCode: 100,
    variant: 'standard',
    channel: 'stable',
    platform: 'android',
    now: T,
    lastCheckedAt: null,
    snapshot: null,
    fetchOutcome: { ok: true, rows: [parsed[2]], base: PRIMARY_RELEASE_BASE },
  })
  assert.equal(normalGate.decision.tier, 'none')
  assert.equal(normalGate.decision.reason, 'tier-normal')
})

test('子项 B-2：parseManifest 对缺省或非法 updateTier 保持向后兼容（置为 undefined，不误杀合法清单，且快照缓存往返保留合法 updateTier）', () => {
  const parsed = parseManifest({
    latest: '1.5.4',
    releases: [
      rawRelease({ version: '1.5.4', versionCode: 204 }), // 未提供 updateTier
      rawRelease({ version: '1.5.3', versionCode: 203, updateTier: 'urgent' }), // 未知字符串
      rawRelease({ version: '1.5.2', versionCode: 202, updateTier: 123 }), // 数字
      rawRelease({ version: '1.5.1', versionCode: 201, updateTier: null }), // null
      rawRelease({ version: '1.5.0', versionCode: 200, updateTier: 'forced' }), // 合法
    ],
  })

  assert.equal(parsed[0].updateTier, undefined, '缺省时不带 updateTier')
  assert.equal('updateTier' in parsed[0], false)
  assert.equal(parsed[1].updateTier, undefined, '未知档位字符串不落脏值')
  assert.equal(parsed[2].updateTier, undefined, '非字符串档位不落脏值')
  assert.equal(parsed[3].updateTier, undefined, 'null 档位不落脏值')
  assert.equal(parsed[4].updateTier, 'forced')

  // 快照缓存落库与读回也走 parseManifest，验证 updateTier 经过快照缓存不丢失
  const map = new Map()
  const storage = {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  }
  assert.equal(saveManifestSnapshot({ rows: [parsed[4]], base: PRIMARY_RELEASE_BASE, savedAt: T }, storage), true)
  const restored = readManifestSnapshot(T + 1000, storage)
  assert.equal(restored?.rows[0]?.updateTier, 'forced', '快照缓存读回后 updateTier 必须保留')
})

// ───────────────────────────────────────────── 3. 子项 C：endpointKeyFromUrl 同域名多路径最长前缀匹配

test('子项 C-1：endpointKeyFromUrl 在同域名不同路径网关下按 origin + pathname 前缀最长匹配，不塌缩成 chatBaseUrl', () => {
  const saved = globalThis.__ENDPOINTS__
  try {
    // 场景 1：三个端点同处 https://api.example.test 网关下的不同子路径
    globalThis.__ENDPOINTS__ = {
      chatBaseUrl: 'https://api.example.test/v1/chat',
      inviteBaseUrl: 'https://api.example.test/v1/invite',
      feedbackUrl: 'https://api.example.test/v1/feedback',
    }

    assert.equal(endpointKeyFromUrl('https://api.example.test/v1/chat/completions'), 'chatBaseUrl')
    assert.equal(endpointKeyFromUrl('https://api.example.test/v1/chat'), 'chatBaseUrl')
    assert.equal(endpointKeyFromUrl('https://api.example.test/v1/invite/redeem?code=1'), 'inviteBaseUrl')
    assert.equal(endpointKeyFromUrl('https://api.example.test/v1/invite'), 'inviteBaseUrl')
    assert.equal(endpointKeyFromUrl('https://api.example.test/v1/feedback?from=app'), 'feedbackUrl')
    assert.equal(endpointKeyFromUrl('https://api.example.test/v1/feedback/upload'), 'feedbackUrl')

    // 路径段边界保护：/v1/chat-extra 不能误命中 /v1/chat
    // 当同域名下存在根路径端点时回退到根路径端点；无根路径端点时回退到同 origin 兜底
    globalThis.__ENDPOINTS__ = {
      chatBaseUrl: 'https://api.example.test',
      inviteBaseUrl: 'https://api.example.test/api/v1/invite',
      feedbackUrl: 'https://api.example.test/api/v1/feedback',
    }
    assert.equal(endpointKeyFromUrl('https://api.example.test/v1/messages'), 'chatBaseUrl', '根路径 chatBaseUrl 承接同域名的 /v1/messages')
    assert.equal(endpointKeyFromUrl('https://api.example.test/api/v1/invite/balance'), 'inviteBaseUrl', '更长前缀优先命中 inviteBaseUrl')
    assert.equal(endpointKeyFromUrl('https://api.example.test/api/v1/feedback'), 'feedbackUrl', '更长前缀优先命中 feedbackUrl')
    assert.equal(endpointKeyFromUrl('https://api.example.test/api/v1/feedback-other'), 'chatBaseUrl', '不满足路径段边界时不误判为 feedbackUrl')

    // 场景 2：嵌套前缀最长匹配（/v1 vs /v1/invite）
    globalThis.__ENDPOINTS__ = {
      chatBaseUrl: 'https://api.example.test/v1',
      inviteBaseUrl: 'https://api.example.test/v1/invite',
      feedbackUrl: 'https://api.example.test/v1/invite/feedback',
    }
    assert.equal(endpointKeyFromUrl('https://api.example.test/v1/chat/completions'), 'chatBaseUrl')
    assert.equal(endpointKeyFromUrl('https://api.example.test/v1/invite/orders'), 'inviteBaseUrl')
    assert.equal(endpointKeyFromUrl('https://api.example.test/v1/invite/feedback/submit'), 'feedbackUrl')
  } finally {
    globalThis.__ENDPOINTS__ = saved
  }
})

test('子项 C-2：endpointKeyFromUrl 100% 兼容传统不同端口配置与非法/相对/第三方 URL 兜底', () => {
  const saved = globalThis.__ENDPOINTS__
  try {
    // 传统配置 = 三个端点在同一主机的**不同端口**上：本用例验的就是这条兼容路径，
    // 与线上当前配置（同主机同源）无关，所以显式给夹具，不读 ambient 的 __ENDPOINTS__
    // （线上三个端点一旦同源，「不同端口」这个前提就没了，断言会退化成互相打架）
    globalThis.__ENDPOINTS__ = {
      chatBaseUrl: 'https://api.example.test:60010',
      inviteBaseUrl: 'https://api.example.test:60013',
      feedbackUrl: 'https://api.example.test:60013/api/v1/feedback',
    }
    const { chatBaseUrl, inviteBaseUrl, feedbackUrl } = globalThis.__ENDPOINTS__
    assert.equal(endpointKeyFromUrl(`${chatBaseUrl}/v1/chat/completions`), 'chatBaseUrl')
    assert.equal(endpointKeyFromUrl(`${inviteBaseUrl}/api/orders`), 'inviteBaseUrl')
    assert.equal(endpointKeyFromUrl(`${feedbackUrl}?x=1`), 'feedbackUrl')
    assert.equal(endpointKeyFromUrl('https://api.deepseek.com/v1/chat/completions'), 'other')
    assert.equal(endpointKeyFromUrl('/v1/messages'), 'other')
    assert.equal(endpointKeyFromUrl(''), 'other')
  } finally {
    globalThis.__ENDPOINTS__ = saved
  }
})
