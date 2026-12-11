// [layer: unit | 依赖: 无（纯函数 + 注入端口，不发网络请求、不装 RN） | 耗时: <5s]
//
// #72「我的邀请」基准有而当前缺的部分：冻结金额 / 名额已满两条说明行 + 「划转到余额」（`POST /api/v1/user/aff/transfer`）。
// 基准 `92b87a24` `invitePanelModel.ts:139-190, 276-318` + `aff.ts:114`。无真账号 → 假 NetworkPort / Fake 端口回放（**mock**）。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/invite-transfer-72.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const port = await loadTsModule('apps/mobile/src/presentation/wallet/InviteAffPort.ts')
const model = await loadTsModule('apps/mobile/src/presentation/wallet/inviteTransferModel.ts')
const web = await loadTsModule('apps/mobile/src/shell/adapters/inviteAff.ts')
const net = await loadTsModule('src/services/net/port.ts')

const T = { inviteCount: '人数', inviteRebateBalance: '返利', inviteRebateFrozen: '其中 {amount} 冻结中', inviteFull: '名额已满', inviteTransfer: '划转到余额', inviteTransferring: '划转中…', inviteTransferDone: '已划转', inviteTransferFailed: '划转失败', inviteBindErrUnauthorized: '登录失效' }
const t = (key) => T[key] ?? key
const DETAIL = { affCode: 'ABCD1234', affCount: 2, affQuota: 12.5, affFrozenQuota: 0, affHistoryQuota: 30 }
const ready = (detail, transfer) =>
  port.toInvitePanelState({ signedIn: true, load: { kind: 'done', result: { status: 'available', detail } }, t, ...(transfer ? { transfer } : {}) })
const idle = model.initialInviteTransferState()

test('[1] 说明行：冻结 > 0 才出现且金额已替换（无 {amount} 占位符）；invite_remaining===0 才出名额已满', () => {
  assert.deepEqual(ready(DETAIL).hints, [])
  const frozen = ready({ ...DETAIL, affFrozenQuota: 3 })
  assert.deepEqual(frozen.hints, ['其中 ¥3.00 冻结中'])
  assert.doesNotMatch(frozen.hints.join(''), /\{amount\}/)
  assert.deepEqual(ready({ ...DETAIL, inviteRemaining: 0 }).hints, ['名额已满'])
  // 负向：-1（不限）/ 缺省 / 正数都不算已满；不在客户端推算上限
  for (const remaining of [-1, 5, undefined]) assert.deepEqual(ready({ ...DETAIL, inviteRemaining: remaining }).hints, [])
  assert.deepEqual(ready({ ...DETAIL, affFrozenQuota: 3, inviteRemaining: 0 }).hints, ['其中 ¥3.00 冻结中', '名额已满'])
})

test('[2] 划转按钮：只在返利余额 > 0 出现；忙时文案「划转中…」且禁用；成功句 / 失败块', () => {
  const noop = () => undefined
  assert.equal(ready(DETAIL, { state: idle, onTransfer: noop }).transfer.action.label, '划转到余额')
  assert.equal(ready({ ...DETAIL, affQuota: 0 }, { state: idle, onTransfer: noop }).transfer.action, undefined, '余额 0 不画按钮')
  const busy = ready(DETAIL, { state: { busy: true, done: false, errorKey: null }, onTransfer: noop }).transfer.action
  assert.deepEqual([busy.label, busy.disabled], ['划转中…', true])
  assert.equal(ready(DETAIL, { state: { busy: false, done: true, errorKey: null }, onTransfer: noop }).transfer.doneText, '已划转')
  assert.equal(ready(DETAIL, { state: { busy: false, done: false, errorKey: 'inviteTransferFailed' }, onTransfer: noop }).transfer.error.text, '划转失败')
  // 不传 transfer → 不画划转区块
  assert.equal(ready(DETAIL).transfer, undefined)
  assert.equal(model.canShowTransfer(0.01), true)
  assert.equal(model.canShowTransfer(0), false)
})

test('[3] runTransfer / reducer：成功 = ok 且 balance 为数字；其余失败；401 → 登录失效，其余通用失败', async () => {
  assert.deepEqual(await model.runTransfer(async () => ({ ok: true, balance: 18.5 })), { kind: 'done', balance: 18.5 })
  assert.deepEqual(await model.runTransfer(async () => ({ ok: true, balance: Number.NaN })), { kind: 'failed', key: 'inviteTransferFailed' })
  assert.deepEqual(await model.runTransfer(async () => ({ ok: false, reason: 'unauthorized' })), { kind: 'failed', key: 'inviteBindErrUnauthorized' })
  assert.deepEqual(await model.runTransfer(async () => ({ ok: false, reason: 'failed' })), { kind: 'failed', key: 'inviteTransferFailed' })
  const s1 = model.reduceInviteTransfer(idle, { type: 'submit' })
  assert.deepEqual(s1, { busy: true, done: false, errorKey: null })
  assert.deepEqual(model.reduceInviteTransfer(s1, { type: 'outcome', outcome: { kind: 'done', balance: 1 } }), { busy: false, done: true, errorKey: null })
  assert.deepEqual(model.reduceInviteTransfer(s1, { type: 'outcome', outcome: { kind: 'failed', key: 'inviteTransferFailed' } }), { busy: false, done: false, errorKey: 'inviteTransferFailed' })
})

const adapter = (fetchJson, token = 'jwt-abc') =>
  web.createInviteAffWebPort({ baseUrl: 'https://example.invalid/', readAccessToken: () => token, network: { fetchStream: async () => { throw new Error('不该被调用') }, fetchJson } })

test('[4] 适配器：POST /api/v1/user/aff/transfer 无请求体，JWT 只进 header；balance 是数字才成功', async () => {
  const seen = []
  const p = adapter(async (request) => { seen.push(request); return { status: 200, headers: {}, data: { code: 0, data: { balance: 18.5, transferred_quota: 12.5 } } } })
  assert.deepEqual(await p.transfer(), { ok: true, balance: 18.5 })
  assert.equal(seen[0].url, 'https://example.invalid/api/v1/user/aff/transfer')
  assert.equal(seen[0].method, 'POST')
  assert.equal(seen[0].body, undefined)
  assert.equal(seen[0].headers.Authorization, 'Bearer jwt-abc')
  assert.equal(seen[0].url.includes('jwt-abc'), false)
})

test('[4] 负向对照：2xx 但没有数字 balance / 空体 → 失败；401 → unauthorized；5xx / 断网 → failed；无 token 不发请求', async () => {
  for (const data of [{ code: 0, data: {} }, { code: 0, data: { balance: '18' } }, { transferred_quota: 1 }, null]) {
    assert.deepEqual(await adapter(async () => ({ status: 200, headers: {}, data })).transfer(), { ok: false, reason: 'failed' }, JSON.stringify(data))
  }
  const fail = (status) => adapter(async () => { throw new net.NetworkError('http-status', 'http', { status, bodyText: '' }) }).transfer()
  assert.deepEqual(await fail(401), { ok: false, reason: 'unauthorized' })
  assert.deepEqual(await fail(500), { ok: false, reason: 'failed' })
  assert.deepEqual(await adapter(async () => { throw new net.NetworkError('network', 'offline') }).transfer(), { ok: false, reason: 'failed' })
  let sent = 0
  assert.deepEqual(await adapter(async () => { sent += 1; return { status: 200, headers: {}, data: { balance: 1 } } }, null).transfer(), { ok: false, reason: 'unauthorized' })
  assert.equal(sent, 0)
})

test('[5] Fake 端口记账划转次数', async () => {
  const fake = port.createFakeInviteAffPort({ status: 'available', detail: DETAIL }, { ok: true }, { ok: true, balance: 3 })
  assert.equal(fake.transferCalls(), 0)
  assert.deepEqual(await fake.transfer(), { ok: true, balance: 3 })
  assert.equal(fake.transferCalls(), 1)
})
