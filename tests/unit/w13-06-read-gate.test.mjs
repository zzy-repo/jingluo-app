// [layer: unit | 依赖: 无（纯 Node；网络是本地替身，不连网/不碰 IndexedDB） | 耗时: <5s]
//
// W13-06 子项 A：公告「强制阅读门禁 + 缓存刷新策略 + 远程适配器」。
//
// 钉住的六件事（每条都有「不满足就红」的断言）：
//   §1 5 秒门禁：4.9s 不可关 / 5.0s 可关；时钟回拨不能把 remainMs 抬回超过 5000；
//   §2 已强制读过的 id **永不再强制**（门禁账与「已读表」是两份账，互不顶替）；
//   §3 APP 切后台再回来：累计清零或计满都是错 —— 规则是「后台不计入、累计不清零」；
//   §4 断网保持上次未读数：拉取失败只记降级原因，`unread` 不许被抹成 0；
//   §5 缓存首帧：`hydrateFromCache` 一上来就有条目和未读数（红点不会先消失再出现）；
//   §6 1h TTL：59min 不刷 / 61min 刷；页面不可见不刷；
//   §7 远程适配器：主失败退备、单行坏不整份崩但被标出、全挂返回 null（不抛错）、域名只从注入的 baseUrls 取。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/w13-06-read-gate.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

// 顺序要求：hook 先装，再动态 import 源码（静态 import 会被提升，那时 .js→.ts 还不成立）。
installTsResolve()

const announcements = await loadTsModule('src/features/announcements/index.ts')
const adapter = await loadTsModule('src/infrastructure/announcements/remoteAdapter.ts')

const T = 1_760_000_000_000
const SEC = 1_000
const MIN = 60 * SEC
const HOUR = 60 * MIN

const readStore = (initial = []) => {
  const state = { ids: [...initial], writes: 0 }
  return {
    state,
    read() {
      return [...state.ids]
    },
    write(next) {
      state.writes += 1
      state.ids = [...next]
    },
  }
}

const item = (id, publishedAt, read = false) => ({
  id,
  title: `标题 ${id}`,
  body: `正文 ${id}`,
  level: 'info',
  publishedAt,
  read,
})

// ───────────────────────────────────────────── §1 5 秒门禁

test('§1 门禁：4.9 秒不可关、5.0 秒可关（时间全部由注入的 now 推进）', () => {
  const sessions = announcements.createGateSessions()
  announcements.startGate('a1', T, sessions)

  const at49 = announcements.tick('a1', T + 4_900, sessions)
  assert.equal(at49.remainMs, 100, '4.9 秒时应还剩 100ms')
  assert.equal(at49.canDismiss, false, '4.9 秒不许关')

  const at50 = announcements.tick('a1', T + 5_000, sessions)
  assert.equal(at50.remainMs, 0)
  assert.equal(at50.canDismiss, true, '整 5 秒必须能关')
  assert.equal(at50.elapsedMs, announcements.GATE_DURATION_MS)
})

test('§1 门禁：累计不会超过 5 秒（多推进几次也一样）', () => {
  const sessions = announcements.createGateSessions()
  announcements.startGate('a2', T, sessions)
  for (const dt of [1_000, 2_000, 3_000, 9_999]) {
    announcements.tick('a2', T + dt, sessions)
  }
  const frame = announcements.tick('a2', T + 60_000, sessions)
  assert.equal(frame.elapsedMs, announcements.GATE_DURATION_MS)
  assert.equal(frame.remainMs, 0)
})

test('§1 门禁：时钟回拨不会把 remainMs 抬到超过初始值（R2）', () => {
  const sessions = announcements.createGateSessions()
  announcements.startGate('a3', T, sessions)
  const before = announcements.tick('a3', T + 3_000, sessions)
  assert.equal(before.remainMs, 2_000)

  // 时钟往回跳一小时：remainMs 不许变成 3_600_000 + 2_000 那种天文数字
  const rolledBack = announcements.tick('a3', T - 1 * HOUR, sessions)
  assert.equal(rolledBack.remainMs, 2_000, '回拨既不退回也不膨胀')
  assert.ok(rolledBack.remainMs <= announcements.GATE_DURATION_MS, 'remainMs 不得超过初始值')
  assert.equal(rolledBack.canDismiss, false)

  // 回拨之后正常前进：只按「上次见过的时刻」继续算，不重复计时也不白送时间
  const after = announcements.tick('a3', T + 5_000, sessions)
  assert.equal(after.canDismiss, true)
})

test('§1 finish：未满 5 秒拒绝记账；满 5 秒记 finishedAt 且幂等保留第一次时间', () => {
  const sessions = announcements.createGateSessions()

  announcements.startGate('a4', T, sessions)
  const early = announcements.finish('a4', T + 1_000, {}, sessions)
  assert.equal(early.recorded, false, '读不满 5 秒不能把自己标成永久已读')
  assert.equal(early.reason, 'not-elapsed')
  assert.deepEqual(early.book, {})

  const fresh = announcements.createGateSessions()
  announcements.startGate('a4', T, fresh)
  const done = announcements.finish('a4', T + 5_000, early.book, fresh)
  assert.equal(done.recorded, true)
  assert.equal(done.book.a4, T + 5_000)

  // 第二次（模拟用户又点进来）：保留第一次的 finishedAt，不刷新时间
  const again = announcements.startGate('a4', T + 60_000, fresh)
  assert.equal(again.accumulatedMs, 0)
  const second = announcements.finish('a4', T + 65_000, done.book, fresh)
  assert.equal(second.recorded, false)
  assert.equal(second.reason, 'already-recorded')
  assert.equal(second.book.a4, T + 5_000)
})

// ───────────────────────────────────────────── §2 已强制读过的 id 永不再强制

test('§2 门禁账（按 id）：once 之后 needsGate 恒为 false，且与「已读表」互不顶替', () => {
  const book = Object.freeze({ 'ann-1': T + 5_000 })

  assert.equal(announcements.isPermanentlyRead('ann-1', book), true)
  assert.equal(announcements.needsGate('ann-1', book), false)
  assert.equal(announcements.needsGate('ann-2', book), true, '别的 id 照旧要读')
  assert.equal(announcements.needsGate('ann-1', null), true, '没有账本时一律要读')

  // 门禁账里没有 ann-3，但已读表里有 —— 仍然要强制读（两份账不是一回事）
  const store = readStore(['ann-3'])
  assert.deepEqual(store.read(), ['ann-3'])
  assert.equal(announcements.needsGate('ann-3', book), true, '「已读」不等于「强制读过 5 秒」')
})

test('§2 门禁账解析：脏值丢弃、空 id 丢弃、不改入参', () => {
  const raw = { a: T, ' ': T, b: 'nope', c: Number.NaN, d: Infinity, e: null }
  const book = announcements.parseGateBook(raw)
  assert.deepEqual({ ...book }, { a: T })
  assert.deepEqual(Object.keys(raw).length, 6, '入参不被修改')
  assert.deepEqual({ ...announcements.parseGateBook(null) }, {})
  assert.deepEqual({ ...announcements.parseGateBook([1, 2]) }, {})
})

// ───────────────────────────────────────────── §3 切后台再回来

test('§3 切后台：后台时间不计入、已累计时间不清零（R3）', () => {
  const sessions = announcements.createGateSessions()
  announcements.startGate('a5', T, sessions)
  announcements.tick('a5', T + 3_000, sessions) // 已读 3 秒

  const paused = announcements.pauseGate('a5', T + 3_000, sessions)
  assert.equal(paused.remainMs, 2_000)

  // 后台待 10 分钟：期间 tick 不来；回来时先 resume
  const stillPaused = announcements.tick('a5', T + 10 * MIN, sessions)
  assert.equal(stillPaused.remainMs, 2_000, '冻结期间不推进')
  assert.equal(stillPaused.canDismiss, false)

  const resumed = announcements.resumeGate('a5', T + 10 * MIN, sessions)
  assert.equal(resumed.remainMs, 2_000, '回到前台：已读的 3 秒还在，不重置')

  // 前台再读 2 秒 → 正好读满（后台那 10 分钟一秒都没算）
  const done = announcements.tick('a5', T + 10 * MIN + 2_000, sessions)
  assert.equal(done.canDismiss, true)
  assert.equal(done.elapsedMs, announcements.GATE_DURATION_MS)
})

test('§3 切后台：冻结期间连点也关不掉（不能靠切后台刷满）', () => {
  const sessions = announcements.createGateSessions()
  announcements.startGate('a6', T, sessions)
  announcements.pauseGate('a6', T, sessions)
  const frame = announcements.tick('a6', T + 1 * HOUR, sessions)
  assert.equal(frame.canDismiss, false)
  assert.equal(frame.remainMs, announcements.GATE_DURATION_MS)
})

// ───────────────────────────────────────────── §4 断网保持上次未读数

test('§4 断网：拉取失败只记降级原因，未读数保持上次值（不许抹成 0）', async () => {
  const cached = announcements.hydrateFromCache({
    items: [item('ann-1', T, false), item('ann-2', T - 1, false), item('ann-3', T - 2, true)],
    lastSuccessAt: T,
  })
  assert.equal(cached.unread, 2)

  const offlinePort = {
    async list() {
      throw new Error('offline')
    },
  }
  const result = await announcements.listAnnouncements({ port: offlinePort, store: readStore([]) })
  assert.equal(result.ok, false)
  assert.equal(result.unread, null, '未知 ≠ 0')

  const after = announcements.applyListResult(cached, result, T + 1 * MIN)
  assert.equal(after.unread, 2, '断网后红点仍是 3 条里的 2 条未读，不是 0')
  assert.deepEqual(after.items, cached.items, '列表原样保留')
  assert.equal(after.lastSuccessAt, T, '没成功就不更新 lastSuccessAt')
  assert.equal(after.degraded.reason, 'network')

  // 恢复在线：一次成功就整体替换并刷新 lastSuccessAt
  const onlinePort = {
    async list() {
      return [
        { id: 'ann-1', title: 't1', body: 'b1', level: 'info', publishedAt: T },
        { id: 'ann-2', title: 't2', body: 'b2', level: 'info', publishedAt: T - 1 },
      ]
    },
  }
  const ok = await announcements.listAnnouncements({ port: onlinePort, store: readStore(['ann-1']) })
  assert.equal(ok.ok, true)
  const afterOk = announcements.applyListResult(after, ok, T + 2 * MIN)
  assert.equal(afterOk.unread, 1)
  assert.equal(afterOk.degraded, null)
  assert.equal(afterOk.lastSuccessAt, T + 2 * MIN)
})

// ───────────────────────────────────────────── §5 缓存首帧 + §6 1h TTL

test('§5 缓存首帧：一上来就有条目与未读数（红点不会先消失再出现）', () => {
  const view = announcements.hydrateFromCache({
    items: [item('ann-1', T), item('ann-2', T - 1), item('ann-3', T - 2, true)],
    lastSuccessAt: T,
  })
  assert.equal(view.items.length, 3, '首帧就带数据')
  assert.equal(view.unread, 2, '未读数在领域层一次算完')
  assert.equal(view.degraded, null)

  const empty = announcements.hydrateFromCache({ items: [], lastSuccessAt: null })
  assert.equal(empty.unread, 0, '确实没有缓存时是 0 条未读')
  assert.equal(empty.lastSuccessAt, null)

  // 缓存新鲜 → 不发请求，首帧那份数据就是最终数据
  assert.equal(announcements.shouldRefresh({ lastSuccessAt: T, now: T + 30 * MIN, visible: true }), false)
})

test('§6 TTL 边界：59min 不刷、60min 不刷（超过才算）、61min 刷', () => {
  const base = { lastSuccessAt: T, visible: true }
  assert.equal(announcements.shouldRefresh({ ...base, now: T + 59 * MIN }), false)
  assert.equal(announcements.refreshReason({ ...base, now: T + 59 * MIN }), 'fresh')
  assert.equal(announcements.shouldRefresh({ ...base, now: T + 60 * MIN }), false, '正好 1 小时仍算新鲜')
  assert.equal(announcements.shouldRefresh({ ...base, now: T + 61 * MIN }), true)
  assert.equal(announcements.refreshReason({ ...base, now: T + 61 * MIN }), 'ttl-expired')
})

test('§6 页面重新可见：不可见时不刷；没成功过（无缓存）且可见才刷', () => {
  assert.equal(announcements.shouldRefresh({ lastSuccessAt: T, now: T + 5 * HOUR, visible: false }), false)
  assert.equal(
    announcements.refreshReason({ lastSuccessAt: T, now: T + 5 * HOUR, visible: false }),
    'hidden'
  )
  assert.equal(announcements.shouldRefresh({ lastSuccessAt: null, now: T, visible: true }), true)
  assert.equal(
    announcements.refreshReason({ lastSuccessAt: null, now: T, visible: true }),
    'never-succeeded'
  )
  // 时钟回拨：按新鲜处理，不因为时间倒退就狂刷
  assert.equal(announcements.shouldRefresh({ lastSuccessAt: T, now: T - 2 * HOUR, visible: true }), false)
})

// ───────────────────────────────────────────── §7 远程适配器

const PRIMARY = 'https://primary.announce.test'
const BACKUP = 'https://backup.announce.test'

const fakeNetwork = (handlers) => {
  const calls = []
  return {
    calls,
    async fetchJson(request) {
      calls.push(request.url)
      const handler = handlers[request.url]
      if (!handler) {
        throw new Error(`http-status: 404 ${request.url}`)
      }
      return await handler(request)
    },
    async fetchStream() {
      throw new Error('fetchStream 不该被公告适配器用到')
    },
  }
}

const row = (id, extra = {}) => ({
  id,
  title: `标题 ${id}`,
  body: `正文 ${id}`,
  level: 'info',
  publishedAt: T,
  ...extra,
})

test('§7 适配器：主站失败退备，并记下真正回数据的那个 base', async () => {
  const network = fakeNetwork({
    [`${PRIMARY}/announcements.json`]: () => {
      throw new Error('network: connect ECONNREFUSED')
    },
    [`${BACKUP}/announcements.json`]: () => ({ status: 200, headers: {}, data: { announcements: [row('n1'), row('n2')] } }),
  })
  const result = await adapter.fetchAnnouncements({ network, baseUrls: [PRIMARY, BACKUP] })

  assert.notEqual(result, null)
  assert.equal(result.baseUrl, BACKUP, '备用站命中要留痕')
  assert.deepEqual(
    result.rows.map((r) => r.id),
    ['n1', 'n2']
  )
  assert.deepEqual(
    result.attempts.map((a) => `${a.ok}:${a.reason ?? 'ok'}`),
    ['false:network', 'true:ok']
  )
  assert.deepEqual(network.calls, [`${PRIMARY}/announcements.json`, `${BACKUP}/announcements.json`])
})

test('§7 适配器：单行坏不整份崩，坏行带下标标出（宽松解析）', async () => {
  const network = fakeNetwork({
    [`${PRIMARY}/announcements.json`]: () => ({
      status: 200,
      headers: {},
      data: [
        row('ok-1'),
        { id: 'bad-1', body: 'b', level: 'info', publishedAt: T }, // 缺 title
        row('ok-2'),
        row('ok-3', { level: 'urgent' }), // 级别不认识
        row('ok-1'), // 同 id 重复
        'not-an-object',
      ],
    }),
  })
  const result = await adapter.fetchAnnouncements({ network, baseUrls: [PRIMARY] })
  assert.notEqual(result, null)
  assert.deepEqual(
    result.rows.map((r) => r.id),
    ['ok-1', 'ok-2'],
    '合法行照常给出'
  )
  assert.deepEqual(
    result.invalid.map((entry) => entry.index),
    [1, 3, 4, 5],
    '坏行按原始下标标出'
  )
  assert.match(result.invalid[0].problem, /title/)
  assert.match(result.invalid[1].problem, /level/)
  assert.match(result.invalid[2].problem, /重复/)
})

test('§7 适配器：全挂返回 null（不抛错），且不猜域名', async () => {
  const network = fakeNetwork({})
  const result = await adapter.fetchAnnouncements({ network, baseUrls: [PRIMARY, BACKUP] })
  assert.equal(result, null, '两个 base 都挂 → null')
  assert.equal(network.calls.length, 2)

  // 没配源：一次请求都不发，直接 null（域名只能来自注入的 baseUrls）
  const noCalls = fakeNetwork({})
  assert.equal(await adapter.fetchAnnouncements({ network: noCalls, baseUrls: [] }), null)
  assert.deepEqual(noCalls.calls, [])
})

test('§7 适配器：载荷整体不是条目数组时换下一个 base', async () => {
  const network = fakeNetwork({
    [`${PRIMARY}/announcements.json`]: () => ({ status: 200, headers: {}, data: { error: 'maintenance' } }),
    [`${BACKUP}/announcements.json`]: () => ({ status: 200, headers: {}, data: [row('n1')] }),
  })
  const result = await adapter.fetchAnnouncements({ network, baseUrls: [PRIMARY, BACKUP] })
  assert.equal(result.baseUrl, BACKUP)
  assert.equal(result.attempts[0].reason, 'payload')
})

test('§7 适配器：页面已切走（signal aborted）不再发新请求；timeout 有预算', async () => {
  const controller = new AbortController()
  controller.abort()
  const network = fakeNetwork({
    [`${PRIMARY}/announcements.json`]: () => ({ status: 200, headers: {}, data: [row('n1')] }),
  })
  const result = await adapter.fetchAnnouncements({ network, baseUrls: [PRIMARY], signal: controller.signal })
  assert.equal(result, null)
  assert.deepEqual(network.calls, [], 'aborted 之后一个请求都不发')

  // 预算透传给端口（不在这里自己算超时）
  const ok = fakeNetwork({
    [`${PRIMARY}/announcements.json`]: () => ({ status: 200, headers: {}, data: [row('n1')] }),
  })
  let seenTimeout
  const spy = {
    async fetchJson(request) {
      seenTimeout = request.timeoutMs
      return ok.fetchJson(request)
    },
  }
  await adapter.fetchAnnouncements({ network: spy, baseUrls: [PRIMARY], timeoutMs: 1_234 })
  assert.equal(seenTimeout, 1_234)
  assert.equal(adapter.ANNOUNCEMENT_FETCH_TIMEOUT_MS, 5_000)
})

test('§7 适配器：包成 AnnouncementPort 后，上层严格校验照常通过；全挂时抛错让上层降级', async () => {
  const network = fakeNetwork({
    [`${PRIMARY}/announcements.json`]: () => ({
      status: 200,
      headers: {},
      data: [row('n1'), { id: 'bad', level: 'info', publishedAt: T }],
    }),
  })
  const port = adapter.createAnnouncementPort({ network, baseUrls: [PRIMARY] })
  const result = await announcements.listAnnouncements({ port, store: readStore([]) })
  assert.equal(result.ok, true, '坏行已被适配器摘掉，上层拿到的是可信列表')
  assert.equal(result.items.length, 1)
  assert.equal(result.unread, 1)
  assert.equal(port.lastInvalid().length, 1, '坏行信息没丢')

  const deadPort = adapter.createAnnouncementPort({ network: fakeNetwork({}), baseUrls: [PRIMARY] })
  const degraded = await announcements.listAnnouncements({ port: deadPort, store: readStore([]) })
  assert.equal(degraded.ok, false)
  assert.equal(degraded.unread, null, '全挂 → 未知，不是 0 条未读')
})
