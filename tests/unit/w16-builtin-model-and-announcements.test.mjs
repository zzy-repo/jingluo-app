// [layer: unit | 依赖: 无（内存 SQLite + 内存宿主端口 + 记录请求的假网络） | 耗时: <3s]
//
// v16 真机问题的装配级回归：
//   A. 内置服务（builtin）保存不需要用户 Key：凭证槽为空也能保存，选择写成 {builtin, <consume>/v1, 目录默认模型}；
//   B. 聊天端点：builtin 只认托管 Key（不读凭证槽里别的来源残留的 Key），请求头 `Authorization: Bearer <托管 Key>`，
//      baseUrl 以 /v1 结尾，请求体按「ours」档；
//   C. 没有托管 Key 时失败关闭：**不**回落到登录 JWT（JWT 打 /v1/** 得 401 INVALID_API_KEY），根本不发请求；
//   D. 公告请求打在分发站（download.primaryBase），不再用消费网关主机；
//   E. 公告载荷按服务器**真实形状**（v17 真机实测：publishedAt 是 ISO 字符串、级别 important）能解析、排序、算未读、过强制阅读门禁；
//      乱字符串 / 缺失 / NaN 的 publishedAt 仍是坏行。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/w16-builtin-model-and-announcements.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installEndpointsGlobals, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
// 装配链会 import 到读 `__ENDPOINTS__` / `__API_ORIGIN__` / `__INTERNAL_BUILD__` 的模块，
// 构建期注入值在这里按仓内唯一事实来源摆好。
installEndpointsGlobals()

const { createMemorySqliteDriver } = await loadTsModule('packages/infrastructure/src/storage/sqlite/memoryDriver.ts')
const { applySqliteSchema } = await loadTsModule('packages/infrastructure/src/storage/sqlite/dbSchema.ts')
const { FilePortError } = await import('@jingluo/contracts/files')
const { assertSecureKey, assertSecureValue } = await loadTsModule('src/services/platform/secureStore.ts')
const { assembleFullMobileEnvironment, createAbsentLegacyIdbSlotPorts } = await loadTsModule(
  'apps/mobile/src/shell/adapters/productionAssembly.ts',
)
const runtime = await loadTsModule('apps/mobile/src/presentation/models/modelsRuntime.ts')

const { createNativeNetworkPort } = await loadTsModule('apps/mobile/src/infrastructure/platform/native/netSseNative.ts')
const { runStartupSequence } = await loadTsModule('apps/mobile/src/bootstrap/index.ts')
const adapterModule = await loadTsModule('src/infrastructure/announcements/remoteAdapter.ts')
const announcementsFeature = await loadTsModule('src/features/announcements/index.ts')
const gateModule = await loadTsModule('src/features/announcements/readGate.ts')
const uiTypes = await loadTsModule('packages/ui-native/src/announcements/types.ts')

/**
 * 服务器真实载荷的结构（jingluo.nekoai.com.cn/announcements.json，v17 真机实测）：
 * 顶层 version / updatedAt / announcements；publishedAt 是 ISO 8601 字符串；两条都是 important；新旧乱序（旧的在后）。
 * 标题与正文是占位文字（实测原文没有贴全），字段名、取值类型、id 形态、时间戳、级别与真实一致。
 */
const REAL_ANNOUNCEMENTS_JSON = {
  version: 1,
  updatedAt: '2026-11-27T11:58:29Z',
  announcements: [
    {
      id: '2026-11-27-backup-launch',
      title: '备份功能上线',
      body: '数据备份与恢复已上线。',
      publishedAt: '2026-11-27T11:58:29Z',
      level: 'important',
    },
    {
      id: '2026-11-24-announce-launch',
      title: '公告功能上线',
      body: '之后的更新说明会发在这里。',
      publishedAt: '2026-11-24T05:51:37Z',
      level: 'important',
    },
  ],
}

const CONSUME = 'https://consume.example.com'
const PRIMARY = 'https://dl-primary.example.com'
const FALLBACK = 'https://dl-fallback.example.com'

const secureStoreOf = () => {
  const map = new Map()
  return {
    get: async (k) => {
      assertSecureKey(k)
      return map.has(k) ? map.get(k) : null
    },
    set: async (k, v) => {
      assertSecureKey(k)
      assertSecureValue(v)
      map.set(k, v)
    },
    remove: async (k) => {
      assertSecureKey(k)
      map.delete(k)
    },
    keys: async () => [...map.keys()],
  }
}

const filesOf = () => ({
  readBytes: async (path) => {
    throw new FilePortError('not_found', `missing file: ${path}`)
  },
  writeBytes: async () => {},
  exists: async () => false,
  remove: async () => {},
  list: async () => [],
})

const platformOf = () => {
  const cap = () => ({ status: 'available', reason: 'supported', detail: '' })
  return {
    lifecycle: { capability: cap, snapshot: () => ({ foreground: true, networkOnline: true, updatedAt: 1 }), subscribe: () => () => {} },
    clipboardAudio: { capability: () => ({ clipboard: cap(), audio: cap() }), writeText: async () => {}, readText: async () => '', playCue: async () => {} },
    checkout: { capability: cap, openPayPage: async () => ({ status: 'opened' }), verifyPayment: async () => ({ status: 'verified' }) },
    deviceIdentity: { capability: cap, read: async () => ({ deviceId: 'd1', createdAt: 1 }), rotate: async () => ({ deviceId: 'd2', createdAt: 2 }) },
    appUpdate: {
      capability: cap,
      installed: async () => ({ version: '1.0.0', versionCode: 1 }),
      check: async () => ({ kind: 'up-to-date', installed: { version: '1.0.0', versionCode: 1 } }),
      apply: async () => ({ installed: true, versionCode: 2 }),
    },
  }
}

const assemble = async (networkOverride) => {
  const requests = []
  const encoder = new TextEncoder()
  const network = {
    fetchJson: async (req) => {
      requests.push({ kind: 'json', url: req.url, headers: req.headers ?? {} })
      // B 子用例的登录握手：形状照生产（`data.access_token` + `data.user.id`）。
      // 托管 Key 从 `f3c12bba` 起只按**已登录账号**读（`sessionProvider.getModelApiKey()`），
      // 未登录时读不到任何托管 Key，所以 B 必须先在账号上登录，才能有「托管 Key 生效」这件事。
      if (req.url.endsWith('/api/v1/auth/login')) {
        return {
          status: 200,
          headers: {},
          data: {
            code: 0,
            message: 'ok',
            data: {
              access_token: 'jwt-managed-session',
              refresh_token: 'rt-managed-session',
              expires_in: 3600,
              user: { id: MANAGED_ACCOUNT_ID, email: 'w16@example.com' },
            },
          },
        }
      }
      if (req.url.startsWith(PRIMARY) && req.url.endsWith('/announcements.json')) {
        return { status: 200, headers: {}, data: REAL_ANNOUNCEMENTS_JSON }
      }
      return { status: 200, headers: {}, data: { ok: true } }
    },
    fetchStream: async (req) => {
      requests.push({ kind: 'stream', url: req.url, headers: req.headers ?? {}, body: req.body })
      const frames = [
        { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'hi' },
        {
          type: 'response.completed',
          response: { id: 'resp_w16', object: 'response', status: 'completed', model: 'deepseek-v4.1-flash' },
        },
      ]
      const bytes = encoder.encode(frames.map((frame) => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join(''))
      return {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
        body: new ReadableStream({
          start(c) {
            c.enqueue(bytes)
            c.close()
          },
        }),
        hadBody: true,
      }
    },
  }
  const driver = createMemorySqliteDriver()
  let now = 1_700_000_000_000
  await applySqliteSchema(driver, { now: () => (now += 10) })
  let seq = 0
  let env = null
  const load = async () => {
    env = await buildEnvironment()
    return env
  }
  const buildEnvironment = () => assembleFullMobileEnvironment({
    platform: 'ios',
    // 旧库探测结论显式给出：没有探测桥时缺省是 unknown（安全模式 ⇒ 不是 ready），
    // 而本用例要跑到 ready。给的是「确认没有旧库」这个**正面结论**，不是伪造空库。
    legacySource: createAbsentLegacyIdbSlotPorts(12),
    driver,
    network: networkOverride ?? network,
    secureStore: secureStoreOf(),
    files: filesOf(),
    adapters: platformOf(),
    baseUrl: CONSUME,
    announcementBaseUrls: [PRIMARY, FALLBACK],
    clock: { now: () => (now += 10) },
    ids: { next: () => `id-${(seq += 1)}` },
    // 登录 JWT：用来证明聊天请求**没有**回落到它
    tokens: { readAccessToken: () => 'jwt-access-token', refreshOnce: async () => null, onSessionLost: () => {} },
  })
  const started = await runStartupSequence({ load, readPersistence: async () => ({ kind: 'ok' }) })
  assert.equal(started.state.kind, 'ready', started.state.reason)
  return { env, requests, container: started.container }
}

const askChat = async (env) => {
  const request = {
    context: { history: [], question: { content: 'hello' } },
    switches: { model: 'fallback-model', thinking: false, search: false },
  }
  const cancel = { cancelled: false, onCancel: () => () => {} }
  const events = []
  try {
    for await (const e of env.ports.features.chat.transport.stream(request, cancel)) {
      events.push(e)
    }
    return { events, error: null }
  } catch (error) {
    return { events, error }
  }
}

const featureOf = (env) => env.ports.features

/** B 子用例登录用的账号：登录响应的 `user.id`，也是托管 Key 的归属账号。 */
const MANAGED_ACCOUNT_ID = 'acct-w16-managed'

test('A 内置服务：凭证槽为空也能保存，选择写成 builtin + /v1 地址 + 目录默认模型', async () => {
  const { env } = await assemble()
  const ports = featureOf(env).models
  assert.equal(await ports.credentials.read('builtin'), null)
  // 与 container.features.models.select 同一个领域用例，直接绑在装配出的端口上
  const { select: selectUseCase } = await loadTsModule('src/features/models/index.ts')
  const select = async (input) => selectUseCase(ports, input)
  const deps = runtime.createModelsRuntimeDeps({
    features: { models: { select, current: async () => ports.selection.read() } },
    ports: { features: { models: ports } },
  })
  const result = await deps.saveSource({ sourceId: 'builtin' })
  assert.deepEqual(result, { ok: true })
  const saved = await ports.selection.read()
  assert.equal(saved.sourceId, 'builtin')
  assert.equal(saved.baseUrl.endsWith('/v1'), true)
  assert.notEqual(saved.model.trim(), '')
})

test('B 聊天：builtin 只认托管 Key，不读凭证槽里别的来源的 Key，Bearer + /v1 + ours 档', async () => {
  const { env, requests } = await assemble()
  const ports = featureOf(env).models
  // 先前选过官方并留了一把假 Key（真机上 401 的现场）
  await ports.credentials.write('deepseek-official', 'sk-stale-official')
  await ports.credentials.write('builtin', 'sk-stale-in-builtin-slot')
  await ports.selection.save({ sourceId: 'builtin', baseUrl: `${CONSUME}/v1`, model: 'deepseek-v4.1-flash', explicitModel: false })
  // 托管 Key 是**已登录账号**的属性，不是游客 scope 的：`f3c12bba`（移动端 shell 装配迁到 bundle 架构）
  // 把聊天侧的读口从 `store.readModelKey(readAccountId())`（未登录时读游客 scope `'default'` 槽）
  // 改成 `sessionProvider.getModelApiKey()`（只按 `snapshot.identity.accountId` 读，未登录返回 null）。
  // 所以这里先按生产路径登录，再经**端口**把托管 Key 写到该账号的槽里 —— 写侧的端口成员
  // `accounts.store.writeModelKey` 是同一个缺口补上的（在这之前它只存在于适配器对象上）。
  const signedIn = await featureOf(env).accounts.service.login({ email: 'w16@example.com', password: 'pw' })
  assert.equal(signedIn.ok, true, '托管 Key 只挂在已登录账号上：登录必须成功')
  const accountId = featureOf(env).accounts.sessionProvider.getAccountId()
  assert.equal(accountId, MANAGED_ACCOUNT_ID, '登录后聊天侧读到的托管 Key 归属这个账号')
  await featureOf(env).accounts.store.writeModelKey(accountId, 'managed-key-xyz')

  const { error } = await askChat(env)
  assert.equal(error, null)
  const sent = requests.find((r) => r.kind === 'stream')
  assert.ok(sent, '应发出一次聊天请求')
  assert.equal(new Headers(sent.headers).get('authorization'), 'Bearer managed-key-xyz')
  assert.equal(sent.url, `${CONSUME}/v1/responses`)
  assert.equal(JSON.parse(sent.body).model, 'deepseek-v4.1-flash')
  assert.equal(JSON.stringify(sent).includes('sk-stale'), false)
  assert.equal(JSON.stringify(sent).includes('jwt-access-token'), false)
  // 登录后本机确实有会话 JWT —— 它同样不许被拿去当模型 Key（不回落到登录 JWT 的正向证据）
  assert.equal(JSON.stringify(sent).includes('jwt-managed-session'), false, '不得把登录 JWT 当模型 Key 发出去')
})

test('C 没有托管 Key：失败关闭，不回落到登录 JWT，也不发请求', async () => {
  const { env, requests } = await assemble()
  const ports = featureOf(env).models
  await ports.selection.save({ sourceId: 'builtin', baseUrl: `${CONSUME}/v1`, model: 'deepseek-v4.1-flash', explicitModel: false })
  const { error } = await askChat(env)
  assert.notEqual(error, null, '没有 Key 应抛出可读错误')
  assert.equal(requests.some((r) => r.kind === 'stream'), false)
  assert.equal(JSON.stringify(requests).includes('jwt-access-token'), false)
})

test('C 没选过来源且没有托管 Key：同样失败关闭（不拿 JWT 撞网关）', async () => {
  const { env, requests } = await assemble()
  const { error } = await askChat(env)
  assert.notEqual(error, null)
  assert.equal(requests.some((r) => r.kind === 'stream'), false)
})

test('D 公告请求走分发站（primaryBase），不再用消费网关主机', async () => {
  const { env, requests } = await assemble()
  const rows = await featureOf(env).announcements.port.list()
  assert.equal(rows.length, 2)
  const announcementUrls = requests.filter((r) => r.url.includes('announcements')).map((r) => r.url)
  assert.equal(announcementUrls.length > 0, true)
  assert.equal(announcementUrls[0].startsWith(PRIMARY), true)
  assert.equal(announcementUrls.some((u) => u.startsWith(CONSUME)), false)
})

const fakeAnnouncementNetwork = (data) => ({
  fetchJson: async () => ({ status: 200, headers: {}, data }),
  fetchStream: async () => {
    throw new Error('unused')
  },
})
const memoryReadStore = () => {
  let ids = []
  return { read: () => ids, write: (next) => (ids = [...next]) }
}

test('E 真实载荷：适配器解析出 2 条、无坏行，publishedAt 归一成毫秒数', async () => {
  const result = await adapterModule.fetchAnnouncements({
    network: fakeAnnouncementNetwork(REAL_ANNOUNCEMENTS_JSON),
    baseUrls: [PRIMARY],
  })
  assert.notEqual(result, null)
  assert.equal(result.rows.length, 2)
  assert.deepEqual(result.invalid, [])
  assert.equal(result.rows[0].publishedAt, Date.parse('2026-11-27T11:58:29Z'))
  assert.equal(result.rows[1].publishedAt, Date.parse('2026-11-24T05:51:37Z'))
  for (const row of result.rows) {
    assert.equal(typeof row.publishedAt, 'number')
    assert.equal(row.level, 'important')
  }
})

test('E 真实载荷：领域层 list() 得到 2 条、新到旧、未读 2、首条是最新那条', async () => {
  // 故意把旧的放前面，证明排序在业务层，不依赖服务器顺序
  const shuffled = { ...REAL_ANNOUNCEMENTS_JSON, announcements: [...REAL_ANNOUNCEMENTS_JSON.announcements].reverse() }
  const port = adapterModule.createAnnouncementPort({ network: fakeAnnouncementNetwork(shuffled), baseUrls: [PRIMARY] })
  const result = await announcementsFeature.listAnnouncements({ port, store: memoryReadStore() })
  assert.equal(result.ok, true)
  assert.equal(result.degraded, null)
  assert.equal(result.items.length, 2)
  assert.equal(result.unread, 2)
  assert.deepEqual(result.items.map((i) => i.id), ['2026-11-27-backup-launch', '2026-11-24-announce-launch'])
  assert.equal(result.items.every((i) => typeof i.publishedAt === 'number'), true)
})

test('E 公告正文原样透传：客户端不再按 id 改写运营文案（CDN 原文那段照原样出来）', async () => {
  // CDN 原文（`jingluo.nekoai.com.cn/announcements.json` 实取）。这一段文字曾经被前端按 id
  // 整句替换成「聊天记录备份与恢复的入口在设置→数据管理…」—— 公告是运营内容，前端不得改写。
  // 这里断言领域层输出与端口给的正文**逐字相同**，把「文案校对补丁层」挡在回归之外。
  const cdnBody =
    '鲸落迎来新一轮版本更新！\n\n本次更新重点推出聊天记录自动备份与恢复功能，为您的历史对话提供额外保护。同时带来了自定义聊天背景、独立会话提示词、历史会话搜索、批量管理、跨应用文件分享等多项新功能，并全面优化设置界面与使用体验。'
  const payload = {
    version: 1,
    updatedAt: '2026-11-27T11:58:29Z',
    announcements: [
      {
        id: '2026-11-27-backup-launch',
        title: '全新聊天记录备份功能上线，让每一段对话更安心',
        body: cdnBody,
        publishedAt: '2026-11-27T11:58:29Z',
        level: 'important',
      },
    ],
  }
  const port = adapterModule.createAnnouncementPort({ network: fakeAnnouncementNetwork(payload), baseUrls: [PRIMARY] })
  const result = await announcementsFeature.listAnnouncements({ port, store: memoryReadStore() })
  assert.equal(result.ok, true)
  assert.equal(result.items.length, 1)
  assert.equal(result.items[0].body, cdnBody)
  assert.equal(result.items[0].body.includes('历史会话搜索'), true)
})

test('E 真实载荷：首次进入弹最新一条，强制阅读 5000ms 门禁，读满后永久已读；界面相对时间可算', async () => {
  const port = adapterModule.createAnnouncementPort({ network: fakeAnnouncementNetwork(REAL_ANNOUNCEMENTS_JSON), baseUrls: [PRIMARY] })
  const { items } = await announcementsFeature.listAnnouncements({ port, store: memoryReadStore() })
  const candidate = items[0]
  assert.equal(candidate.id, '2026-11-27-backup-launch')
  assert.equal(candidate.read, false)
  assert.equal(gateModule.needsGate(candidate.id, {}), true)
  assert.equal(gateModule.GATE_DURATION_MS, 5000)

  const t0 = 1_800_000_000_000
  const sessions = gateModule.createGateSessions()
  gateModule.startGate(candidate.id, t0, sessions)
  assert.equal(gateModule.tick(candidate.id, t0 + 4000, sessions).canDismiss, false)
  // 没读满就关：不记账，下次还得强制
  assert.equal(gateModule.finish(candidate.id, t0 + 4000, {}, sessions).recorded, false)
  assert.equal(gateModule.tick(candidate.id, t0 + 5000, sessions).canDismiss, true)
  const finished = gateModule.finish(candidate.id, t0 + 5000, {}, sessions)
  assert.equal(finished.recorded, true)
  assert.equal(gateModule.isPermanentlyRead(candidate.id, finished.book), true)

  const meta = uiTypes.formatAnnouncementTime(candidate.publishedAt, Date.parse('2026-11-29T00:00:00Z'))
  assert.notEqual(meta, uiTypes.ANNOUNCEMENT_LABELS_ZH.timeJustNow)
})

test('E publishedAt：数字（毫秒）保持原行为，合法 ISO 字符串转毫秒，乱字符串 / 缺失 / NaN / 纯数字串判坏行', async () => {
  const mk = (publishedAt, id = 'x') => ({ id, title: 't', body: 'b', level: 'info', ...(publishedAt === undefined ? {} : { publishedAt }) })
  const parse = (row) => adapterModule.parseAnnouncementRow(row, 0)
  assert.deepEqual(parse(mk(1_700_000_000_000)).row.publishedAt, 1_700_000_000_000)
  assert.equal(parse(mk('2026-11-27T11:58:29Z')).row.publishedAt, Date.parse('2026-11-27T11:58:29Z'))
  for (const bad of ['昨天', 'not-a-date', '', '1', '12345', Number.NaN, Number.POSITIVE_INFINITY, null, {}, undefined]) {
    const result = parse(mk(bad))
    assert.equal(result.ok, false, `应判坏行: ${String(bad)}`)
    assert.equal(result.problem, 'row[0].publishedAt')
  }
  // 整份载荷里混入一条坏行：好行照常给，坏行进 invalid（不整份崩）
  const payload = { announcements: [mk('2026-11-27T11:58:29Z', 'ok'), mk('乱写', 'bad')] }
  const parsed = adapterModule.parseAnnouncementPayload(payload)
  assert.equal(parsed.rows.length, 1)
  assert.deepEqual(parsed.invalid, [{ index: 1, problem: 'row[1].publishedAt' }])
})

// ── F 真机链路复现：真实 createNativeNetworkPort（RN 用的那个端口）+ 返回标准 Response 的 fetch 桩 ──
const nativeNetworkWith = (respond) => {
  const urls = []
  const port = createNativeNetworkPort({
    fetch: async (url, init) => {
      urls.push(url)
      return respond(url, init)
    },
  })
  return { port, urls }
}
const jsonResponse = (text, status = 200) =>
  new Response(text, { status, headers: { 'content-type': 'application/json' } })

const captureWarn = async (run) => {
  const original = console.warn
  const lines = []
  console.warn = (...args) => lines.push(args.map(String).join(' '))
  try {
    const value = await run()
    return { value, lines }
  } finally {
    console.warn = original
  }
}

test('F 真实原生网络端口 + 真实 JSON：装配后 features.announcements.list() 得到 2 条且无任何 [announce] 告警', async () => {
  const net = nativeNetworkWith((url) => jsonResponse(JSON.stringify(REAL_ANNOUNCEMENTS_JSON)))
  const { container } = await assemble(net.port)
  const { value, lines } = await captureWarn(() => container.features.announcements.list())
  assert.equal(value.ok, true)
  assert.equal(value.items.length, 2)
  assert.equal(value.unread, 2)
  assert.equal(net.urls[0], `${PRIMARY}/announcements.json`)
  assert.deepEqual(lines.filter((l) => l.includes('[announce]')), [])
})

test('F 带 UTF-8 BOM 的静态文件也能解析（部分宿主 TextDecoder 不剥 BOM）', async () => {
  const net = nativeNetworkWith(() => jsonResponse('\uFEFF' + JSON.stringify(REAL_ANNOUNCEMENTS_JSON)))
  const { container } = await assemble(net.port)
  const value = await container.features.announcements.list()
  assert.equal(value.items.length, 2)
})

test('F 主站 404、备用站 200：退到备用站拿到 2 条', async () => {
  const net = nativeNetworkWith((url) =>
    url.startsWith(PRIMARY) ? jsonResponse('<html>not found</html>', 404) : jsonResponse(JSON.stringify(REAL_ANNOUNCEMENTS_JSON)),
  )
  const { container } = await assemble(net.port)
  const { value, lines } = await captureWarn(() => container.features.announcements.list())
  assert.equal(value.items.length, 2)
  assert.deepEqual(net.urls, [`${PRIMARY}/announcements.json`, `${FALLBACK}/announcements.json`])
  assert.deepEqual(lines.filter((l) => l.includes('[announce]')), [])
})

test('F 两个站都失败：界面拿到降级（不是假装「没有公告」），日志含地址 / 原因 / 状态码，不含响应正文', async () => {
  const SECRET_BODY = 'SECRET-BODY-TEXT-DO-NOT-LOG'
  const net = nativeNetworkWith((url) =>
    url.startsWith(PRIMARY) ? jsonResponse(SECRET_BODY, 502) : (() => { throw new TypeError('Network request failed') })(),
  )
  const { container } = await assemble(net.port)
  const { value, lines } = await captureWarn(() => container.features.announcements.list())
  assert.equal(value.ok, false)
  assert.equal(value.items.length, 0)
  const announceLines = lines.filter((l) => l.includes('[announce]'))
  const joined = announceLines.join('\n')
  assert.match(joined, /\[announce\] unavailable/)
  assert.match(joined, /dl-primary\.example\.com\/announcements\.json => http-status\(HTTP 502\)/)
  assert.match(joined, /dl-fallback\.example\.com\/announcements\.json => network\(Network request failed\)/)
  assert.match(joined, /\[announce\] list degraded reason=/)
  assert.equal(joined.includes(SECRET_BODY), false, '日志不能带响应正文')
})

test('F 全部坏行：日志标出 invalid 数与字段名；合法行为空时界面是空列表且有 empty 告警', async () => {
  const broken = {
    announcements: [
      { id: 'a', title: 't', body: 'b', level: 'info', publishedAt: '昨天' },
      { id: 'b', title: 't', body: 'b', level: 'urgent', publishedAt: '2026-11-27T11:58:29Z' },
    ],
  }
  const net = nativeNetworkWith(() => jsonResponse(JSON.stringify(broken)))
  const { container } = await assemble(net.port)
  const { value, lines } = await captureWarn(() => container.features.announcements.list())
  assert.equal(value.items.length, 0)
  const joined = lines.filter((l) => l.includes('[announce]')).join('\n')
  assert.match(joined, /\[announce\] empty .*rows=0 invalid=2 problems=\[row\[0\]\.publishedAt,row\[1\]\.level\]/)
  assert.match(joined, /\[announce\] list ok but empty/)
})
