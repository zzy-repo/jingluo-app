// [layer: unit | 依赖: 无（纯函数 + 注入端口，不发网络请求、不装 RN） | 耗时: <5s]
//
// #72「我的邀请」（`GET /api/v1/user/aff`，JWT，用户维度）的数据链路守卫。
//
// 为什么用 Fake 端口而不是真后端：`apia.ecsafe.cn` 是 NXDOMAIN、8095 dev server 的 `entry.bundle`
// 恒 500 —— 端到端跑不通。所以这里只验「端口给什么 → 面板是哪一态」这条纯映射，以及 Web 实现
// 对响应体 / 传输错误的归一分档（用假 NetworkPort 回放）。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/invite-aff-panel-state.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const port = await loadTsModule('apps/mobile/src/presentation/wallet/InviteAffPort.ts')
const web = await loadTsModule('apps/mobile/src/shell/adapters/inviteAff.ts')
const net = await loadTsModule('src/services/net/port.ts')

/** 词表替身：只把 key 回显，断言因此能直接看出用了哪个 key（真词表里这几个 key 确实存在） */
const t = (key) => key

const DETAIL = {
  affCode: 'G7TA7UR3',
  affCount: 2,
  affQuota: 12.5,
  affFrozenQuota: 0,
  affHistoryQuota: 30,
}

const mapWith = (load, signedIn = true, extra = {}) =>
  port.toInvitePanelState({ signedIn, load, t, ...extra })

// ── [1] 五态：hidden / loading / ready / failed(+guide 不可达)
test('[1] 未登录 → hidden（整块不渲染），一次请求都不发', () => {
  const fake = port.createFakeInviteAffPort({ status: 'available', detail: DETAIL })
  assert.deepEqual(mapWith({ kind: 'idle' }, false), { kind: 'hidden' })
  assert.deepEqual(mapWith({ kind: 'loading' }, false), { kind: 'hidden' })
  assert.deepEqual(
    mapWith({ kind: 'done', result: { status: 'available', detail: DETAIL } }, false),
    { kind: 'hidden' },
  )
  // 登录态读不到（null）也不许当成「已登录」去发请求
  assert.deepEqual(mapWith({ kind: 'loading' }, null), { kind: 'hidden' })
  assert.equal(fake.calls(), 0)
})

test('[1] 初始 idle → hidden（第一帧不许出现空壳面板，基准 initialInviteState 同一条）', () => {
  assert.deepEqual(mapWith({ kind: 'idle' }, true), { kind: 'hidden' })
})

test('[1] 请求中 → loading', () => {
  assert.deepEqual(mapWith({ kind: 'loading' }, true), { kind: 'loading' })
})

test('[1] 成功且带邀请码 → ready：码 + 两格统计（人数 / 返利余额，元）', () => {
  const state = mapWith({ kind: 'done', result: { status: 'available', detail: DETAIL } })
  assert.equal(state.kind, 'ready')
  assert.equal(state.code, 'G7TA7UR3')
  assert.deepEqual(
    state.stats.map((stat) => stat.label),
    ['inviteCount', 'inviteRebateBalance'],
  )
  assert.equal(state.stats[0].value, '2')
  // 金额走钱包同一份格式化（两位小数 + 千分位 + 币种符号，基准 src/utils/money.ts formatMoneyValue），不新造第二套
  assert.equal(state.stats[1].value, '¥12.50')
  // 划转区块（#860）本轮没做：ready 里不该冒出 transfer
  assert.equal(state.transfer, undefined)
})

test('[1] 成功但邀请码是空串 / 只有空白 → hidden（不摆「—」空壳；基准 invitePanelModel.ts:214）', () => {
  for (const affCode of ['', '   ']) {
    assert.deepEqual(
      mapWith({ kind: 'done', result: { status: 'available', detail: { ...DETAIL, affCode } } }),
      { kind: 'hidden' },
    )
  }
  assert.equal(port.hasInviteCode(''), false)
  assert.equal(port.hasInviteCode(' G7T '), true)
})

test('[1] 失败 → failed：可重试的档给重试按钮，401 / 取消不给', () => {
  const retry = () => undefined
  const network = mapWith({ kind: 'done', result: { status: 'degraded', reason: 'network' } }, true, { onRetry: retry })
  assert.equal(network.kind, 'failed')
  assert.equal(network.error.text, 'consumeErrNetwork')
  assert.equal(network.error.retry.testID, 'account-consume-invite-retry')
  assert.equal(network.error.retry.onPress, retry)

  const unauthorized = mapWith(
    { kind: 'done', result: { status: 'degraded', reason: 'unauthorized' } },
    true,
    { onRetry: retry },
  )
  assert.equal(unauthorized.error.text, 'consumeErrUnauthorized')
  assert.equal(unauthorized.error.retry, undefined)

  // 没有重试回调时也不画按钮（调用方没给出口，不能画一个点不动的按钮）
  const noCb = mapWith({ kind: 'done', result: { status: 'degraded', reason: 'timeout' } })
  assert.equal(noCb.error.text, 'consumeErrTimeout')
  assert.equal(noCb.error.retry, undefined)
})

test('[1] 没通道 → failed，且**不给**重试（blocked 不是「服务端说没有邀请码」）', () => {
  const blocked = mapWith({ kind: 'done', result: { status: 'blocked', reason: 'unwired' } }, true, {
    onRetry: () => undefined,
  })
  assert.equal(blocked.kind, 'failed')
  assert.equal(blocked.error.text, '邀请数据读取失败')
  assert.match(blocked.error.detail, /未接线/)
  assert.equal(blocked.error.retry, undefined)
})

test('[1] guide 态**不可达**：基准的引导块是「未登录」，不是「还没有邀请资格」', () => {
  const cases = [
    mapWith({ kind: 'idle' }, true),
    mapWith({ kind: 'loading' }, true),
    mapWith({ kind: 'done', result: { status: 'available', detail: DETAIL } }, true),
    mapWith({ kind: 'done', result: { status: 'available', detail: { ...DETAIL, affCode: '' } } }, true),
    mapWith({ kind: 'done', result: { status: 'degraded', reason: 'network' } }, true),
    mapWith({ kind: 'done', result: { status: 'blocked', reason: 'unwired' } }, true),
    mapWith({ kind: 'loading' }, false),
  ]
  assert.equal(
    cases.some((state) => state.kind === 'guide'),
    false,
  )
})

// ── [2] 端口解析：容器 = accounts.inviteAff，缺了就是 null（不许塞默认实现）
test('[2] resolveInviteAffPort：认 container.features.accounts.inviteAff，其余一律 null', () => {
  const fake = port.createFakeInviteAffPort({ status: 'blocked', reason: 'unwired' })
  assert.equal(port.resolveInviteAffPort({ features: { accounts: { inviteAff: fake } } }), fake)
  assert.equal(port.resolveInviteAffPort({ features: { accounts: { service: {} } } }), null)
  assert.equal(port.resolveInviteAffPort({ features: { wallet: { service: {} } } }), null)
  assert.equal(port.resolveInviteAffPort(null), null)
  assert.equal(port.resolveInviteAffPort(undefined), null)
  assert.equal(port.resolveInviteAffPort({}), null)
})

test('[2] Fake 端口：喂什么回什么，并记账调用次数', async () => {
  const fake = port.createFakeInviteAffPort((call) =>
    call === 0 ? { status: 'degraded', reason: 'network' } : { status: 'available', detail: DETAIL },
  )
  assert.deepEqual(await fake.fetchDetail(), { status: 'degraded', reason: 'network' })
  assert.deepEqual(await fake.fetchDetail(), { status: 'available', detail: DETAIL })
  assert.equal(fake.calls(), 2)
})

// ── [3] Web 实现：响应体归一 + 传输错误分档（假 NetworkPort 回放，不发真请求）
const DETAIL_BODY = {
  data: {
    aff_code: 'G7TA7UR3',
    aff_count: 3,
    aff_quota: 8.5,
    aff_frozen_quota: 1,
    aff_history_quota: 40,
    inviter_id: 1001,
    effective_rebate_rate_percent: 10,
    invite_remaining: 0,
  },
}

test('[3] 2xx + 信封 { code, data } → available（字段归一，缺的不编）', () => {
  const detail = web.toInviteAffDetail(DETAIL_BODY)
  assert.deepEqual(detail, {
    affCode: 'G7TA7UR3',
    affCount: 3,
    affQuota: 8.5,
    affFrozenQuota: 1,
    affHistoryQuota: 40,
    inviterId: 1001,
    effectiveRebateRatePercent: 10,
    inviteRemaining: 0,
  })
  // 平铺（无信封）也认；缺字段按基准 toAffiliate 的缺省口径（0 / ''），不猜
  assert.equal(web.toInviteAffDetail({ aff_code: 'A1' }).affCount, 0)
  assert.equal(web.toInviteAffDetail({ aff_code: 'A1' }).inviteRemaining, undefined)
  assert.equal(web.toInviteAffDetail(null), null)
  assert.equal(web.toInviteAffDetail('not-json'), null)
})

test('[3] 没有 access token → blocked/signed-out，且**不发请求**', async () => {
  let sent = 0
  const webPort = web.createInviteAffWebPort({
    baseUrl: 'https://example.invalid',
    readAccessToken: () => null,
    network: {
      fetchStream: async () => {
        throw new Error('不该被调用')
      },
      fetchJson: async () => {
        sent += 1
        return { status: 200, headers: {}, data: DETAIL_BODY }
      },
    },
  })
  const result = await webPort.fetchDetail()
  assert.equal(result.status, 'blocked')
  assert.equal(result.reason, 'signed-out')
  assert.equal(sent, 0)
})

test('[3] 真发一次 GET，JWT 只进 header，成功 → available', async () => {
  const seen = []
  const webPort = web.createInviteAffWebPort({
    baseUrl: 'https://example.invalid/',
    readAccessToken: () => 'jwt-abc',
    network: {
      fetchStream: async () => {
        throw new Error('不该被调用')
      },
      fetchJson: async (request) => {
        seen.push(request)
        return { status: 200, headers: {}, data: DETAIL_BODY }
      },
    },
  })
  const result = await webPort.fetchDetail()
  assert.equal(result.status, 'available')
  assert.equal(result.detail.affCode, 'G7TA7UR3')
  assert.equal(seen.length, 1)
  assert.equal(seen[0].url, 'https://example.invalid/api/v1/user/aff')
  assert.equal(seen[0].method, 'GET')
  assert.equal(seen[0].headers.Authorization, 'Bearer jwt-abc')
  assert.equal(seen[0].url.includes('jwt-abc'), false)
})

test('[3] 传输失败分档：401 → unauthorized、5xx → http-status、断网 → network、正文不是对象 → protocol', async () => {
  const portWith = (fetchJson) =>
    web.createInviteAffWebPort({
      baseUrl: 'https://example.invalid',
      readAccessToken: () => 'jwt-abc',
      network: { fetchStream: async () => ({ status: 200, headers: {}, body: null, hadBody: false }), fetchJson },
    })

  const unauthorized = await portWith(async () => {
    throw new net.NetworkError('http-status', 'http', { status: 401 })
  }).fetchDetail()
  assert.equal(unauthorized.status, 'degraded')
  assert.equal(unauthorized.reason, 'unauthorized')

  const server = await portWith(async () => {
    throw new net.NetworkError('http-status', 'http', { status: 503 })
  }).fetchDetail()
  assert.equal(server.reason, 'http-status')

  const offline = await portWith(async () => {
    throw new net.NetworkError('network', 'offline')
  }).fetchDetail()
  assert.equal(offline.reason, 'network')

  const garbage = await portWith(async () => ({ status: 200, headers: {}, data: null })).fetchDetail()
  assert.equal(garbage.status, 'degraded')
  assert.equal(garbage.reason, 'protocol')
})

// ── [4] 挂载点：账号 L2 页的 `AccountInviteSection`（`/ours-services` 整屏已随 #122 退役，原对它的断言删除）
test('[4] 账号页区块把真端口 + 登录态交给容器钩子，testID 用基准字面量', async () => {
  const { readFileSync } = await import('node:fs')
  const path = await import('node:path')
  const { ROOT } = await import('../helpers/dom-env.mjs')
  const section = readFileSync(path.join(ROOT, 'apps/mobile/src/presentation/wallet/InviteAffSection.tsx'), 'utf8')
  assert.match(section, /useInviteAffPanelState\(\{ port, signedIn: props\.signedIn/)
  // 基准字面量，不是 w8.* 命名
  assert.equal(port.ACCOUNT_CONSUME_INVITE_TEST_ID, 'account-consume-invite')
  assert.match(section, /ACCOUNT_CONSUME_INVITE_TEST_ID/)
  assert.doesNotMatch(section, /w8\./)
})

// ── [5] #122：`/ours-services` 整屏退役 —— 路由回落 /wallet，没有「未接线 / 未发请求」之类工程话术的屏
test('[5] /ours-services 只剩一个重定向到 /wallet；OursServicesScreen 文件与导出已删', async () => {
  const { existsSync, readFileSync } = await import('node:fs')
  const path = await import('node:path')
  const { ROOT } = await import('../helpers/dom-env.mjs')
  const route = readFileSync(path.join(ROOT, 'apps/mobile/app/(screen)/ours-services.tsx'), 'utf8')
  assert.match(route, /<Redirect href="\/wallet" \/>/)
  assert.equal(existsSync(path.join(ROOT, 'apps/mobile/src/presentation/wallet/OursServicesScreen.tsx')), false)
  const index = readFileSync(path.join(ROOT, 'apps/mobile/src/presentation/wallet/index.ts'), 'utf8')
  assert.doesNotMatch(index, /OursServicesScreen/)
})
