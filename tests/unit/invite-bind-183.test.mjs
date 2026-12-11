// [layer: unit | 依赖: 无（纯函数 + 注入端口，不发网络请求、不装 RN） | 耗时: <5s]
//
// #183「我的邀请」缺「填写邀请人」：基准 `92b87a24` `inviteBindModel.ts` 的判定逐条钉住。
// 判「是否已绑定」只认 `GET /user/aff` 的 `inviter_id`；提交走 `POST /api/v1/user/aff/bind`，body `{aff_code}`。
// 后端对本单没有可用测试账号 → 全部用假 NetworkPort / Fake 端口回放（**mock**，不是真网关）。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/invite-bind-183.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const model = await loadTsModule('apps/mobile/src/presentation/wallet/inviteBindModel.ts')
const port = await loadTsModule('apps/mobile/src/presentation/wallet/InviteAffPort.ts')
const web = await loadTsModule('apps/mobile/src/shell/adapters/inviteAff.ts')
const net = await loadTsModule('src/services/net/port.ts')
const flags = await loadTsModule('apps/mobile/src/presentation/accounts/authFlagsModel.ts')

const DETAIL = { affCode: 'G7TA7UR3', affCount: 0, affQuota: 0, affFrozenQuota: 0, affHistoryQuota: 0 }

// ── [1] 是否已绑定：只认 inviter_id
test('[1] inviter_id 缺省 / 0 → form；有值（正整数）→ bound', () => {
  assert.equal(model.inviteBindMode({ detail: DETAIL, bound: false }), 'form')
  assert.equal(model.inviteBindMode({ detail: { ...DETAIL, inviterId: 0 }, bound: false }), 'form')
  assert.equal(model.inviteBindMode({ detail: { ...DETAIL, inviterId: 7 }, bound: false }), 'bound')
})

test('[1] 负向对照：基准里不存在的 bound_inviter 字段不影响判定（适配器不读它）', () => {
  const detail = web.toInviteAffDetail({ aff_code: 'G7TA7UR3', bound_inviter: true })
  assert.equal(detail.inviterId, undefined)
  assert.equal(model.inviteBindMode({ detail, bound: false }), 'form')
  const bound = web.toInviteAffDetail({ aff_code: 'G7TA7UR3', inviter_id: 7 })
  assert.equal(model.inviteBindMode({ detail: bound, bound: false }), 'bound')
})

test('[1] 没有数据态（未登录 / 加载中 / 失败）→ hidden；本地已确认绑定 → bound', () => {
  assert.equal(model.inviteBindMode({ detail: null, bound: false }), 'hidden')
  assert.equal(model.inviteBindMode({ detail: null, bound: true }), 'hidden')
  assert.equal(model.inviteBindMode({ detail: DETAIL, bound: true }), 'bound')
})

test('[1] affiliate_enabled 只有「明确 false」才藏填写区；已绑定的只读提示不受影响', () => {
  assert.equal(model.inviteBindMode({ detail: DETAIL, bound: false, affiliateClosed: true }), 'hidden')
  assert.equal(model.inviteBindMode({ detail: DETAIL, bound: false, affiliateClosed: false }), 'form')
  assert.equal(model.inviteBindMode({ detail: { ...DETAIL, inviterId: 7 }, bound: false, affiliateClosed: true }), 'bound')
  // 开关读取：缺字段 / 读取失败 / true → 不算关闭
  const of = (raw) => flags.flagsOf({ kind: 'ok', value: { registrationOpen: null, emailVerificationRequired: null, raw } })
  assert.equal(of({ data: { affiliate_enabled: false } }).affiliateDisabled, true)
  assert.equal(of({ data: { affiliate_enabled: true } }).affiliateDisabled, false)
  assert.equal(of({ data: {} }).affiliateDisabled, false)
  assert.equal(of({ data: { affiliate_enabled: 'false' } }).affiliateDisabled, false)
  assert.equal(flags.flagsOf({ kind: 'failed' }).affiliateDisabled, false)
})

// ── [2] 客户端校验
test('[2] normalizeInviteCode：trim + 转大写；4–32 位 A-Z0-9_-', () => {
  assert.deepEqual(model.normalizeInviteCode('  udl55b99585c '), { ok: true, code: 'UDL55B99585C' })
  assert.deepEqual(model.normalizeInviteCode('ab_-9'), { ok: true, code: 'AB_-9' })
  for (const bad of ['', '   ', 'abc', 'a'.repeat(33), 'ab cd', '邀请码邀请码', 'ab!cd']) {
    assert.equal(model.normalizeInviteCode(bad).ok, false, `应拒绝：${JSON.stringify(bad)}`)
  }
})

test('[2] 格式不合格 → 不发请求，落「格式」文案；合格才发，且发的是转大写后的码', async () => {
  const fake = port.createFakeInviteAffPort({ status: 'available', detail: DETAIL })
  assert.deepEqual(await model.runBindInviter(fake.bind, 'x'), { kind: 'invalid' })
  assert.deepEqual(fake.bindCalls(), [])
  assert.deepEqual(await model.runBindInviter(fake.bind, ' udl55b99585c '), { kind: 'bound', alreadyBound: false })
  assert.deepEqual(fake.bindCalls(), ['UDL55B99585C'])
})

// ── [3] 错误映射：只认 reason / code，不按状态码、不看 message
test('[3] classifyBindFailure：reason 分派；无 reason 认 code；429 / 401 才按状态码回落；其余一律失败', () => {
  const c = model.classifyBindFailure
  assert.equal(c({ status: 400, reason: 'AFFILIATE_CODE_INVALID' }), 'invalid')
  assert.equal(c({ status: 409, reason: 'AFFILIATE_ALREADY_BOUND' }), 'alreadyBound')
  assert.equal(c({ status: 400, reason: 'AFFILIATE_DISABLED' }), 'disabled')
  assert.equal(c({ status: 403, reason: 'AFFILIATE_DISABLED' }), 'disabled') // 不按状态码
  assert.equal(c({ status: 400, reason: 'AFFILIATE_INVITER_FULL' }), 'full')
  assert.equal(c({ status: 401, code: 'UNAUTHORIZED' }), 'unauthorized')
  assert.equal(c({ status: 429 }), 'rateLimited')
  assert.equal(c({ status: 401 }), 'unauthorized')
  // 负向：没有 reason 的 400 / 5xx、认不出的 reason → 通用失败，绝不当成「无效码」或「成功」
  assert.equal(c({ status: 400 }), 'failed')
  assert.equal(c({ status: 500 }), 'failed')
  assert.equal(c({ status: 409 }), 'failed')
  assert.equal(c({ status: 400, reason: 'SOMETHING_NEW' }), 'failed')
})

test('[3] reason → 文案 key 与基准一一对应；已绑定过走「已绑定」并切只读', async () => {
  assert.equal(model.bindReasonKey('invalid'), 'inviteBindErrInvalid')
  assert.equal(model.bindReasonKey('full'), 'inviteBindErrFull')
  assert.equal(model.bindReasonKey('disabled'), 'inviteBindErrDisabled')
  assert.equal(model.bindReasonKey('unauthorized'), 'inviteBindErrUnauthorized')
  assert.equal(model.bindReasonKey('rateLimited'), 'inviteBindErrRateLimited')
  assert.equal(model.bindReasonKey('failed'), 'inviteBindErrFailed')
  const dup = port.createFakeInviteAffPort({ status: 'available', detail: DETAIL }, { ok: false, reason: 'alreadyBound' })
  assert.deepEqual(await model.runBindInviter(dup.bind, 'ABCD1234'), { kind: 'bound', alreadyBound: true })
  const full = port.createFakeInviteAffPort({ status: 'available', detail: DETAIL }, { ok: false, reason: 'full' })
  assert.deepEqual(await model.runBindInviter(full.bind, 'ABCD1234'), { kind: 'failed', key: 'inviteBindErrFull' })
})

// ── [4] reducer
test('[4] reducer：输入清错、提交置忙、成功切只读并清草稿、失败回错误不切只读', () => {
  let s = model.initialInviteBindState()
  s = model.reduceInviteBind(s, { type: 'draft', value: 'abcd' })
  assert.equal(s.draft, 'abcd')
  s = model.reduceInviteBind(s, { type: 'submit' })
  assert.equal(s.busy, true)
  const failed = model.reduceInviteBind(s, { type: 'outcome', outcome: { kind: 'failed', key: 'inviteBindErrInvalid' } })
  assert.deepEqual([failed.busy, failed.bound, failed.errorKey], [false, false, 'inviteBindErrInvalid'])
  const invalid = model.reduceInviteBind(s, { type: 'outcome', outcome: { kind: 'invalid' } })
  assert.equal(invalid.errorKey, 'inviteBindErrFormat')
  const ok = model.reduceInviteBind(s, { type: 'outcome', outcome: { kind: 'bound', alreadyBound: false } })
  assert.deepEqual([ok.busy, ok.bound, ok.draft, ok.errorKey], [false, true, '', null])
})

// ── [5] 真适配器：POST /api/v1/user/aff/bind
const adapter = (fetchJson, token = 'jwt-abc') =>
  web.createInviteAffWebPort({
    baseUrl: 'https://example.invalid/',
    readAccessToken: () => token,
    network: { fetchStream: async () => { throw new Error('不该被调用') }, fetchJson },
  })

test('[5] 成功：POST /api/v1/user/aff/bind，body {aff_code}，JWT 只进 header；2xx 且 bound===true 才算成功', async () => {
  const seen = []
  const p = adapter(async (request) => {
    seen.push(request)
    return { status: 200, headers: {}, data: { code: 0, message: 'success', data: { bound: true } } }
  })
  assert.deepEqual(await p.bind('ABCD1234'), { ok: true })
  assert.equal(seen.length, 1)
  assert.equal(seen[0].url, 'https://example.invalid/api/v1/user/aff/bind')
  assert.equal(seen[0].method, 'POST')
  assert.deepEqual(JSON.parse(seen[0].body), { aff_code: 'ABCD1234' })
  assert.equal(seen[0].headers.Authorization, 'Bearer jwt-abc')
  assert.equal(seen[0].url.includes('jwt-abc'), false)
  assert.equal(String(seen[0].body).includes('jwt-abc'), false)
})

test('[5] 负向：2xx 但 bound 不是 true / 空体 → 失败，绝不当成功', async () => {
  for (const data of [{ code: 0, data: { bound: false } }, { code: 0, data: {} }, { bound: 'true' }, null]) {
    const r = await adapter(async () => ({ status: 200, headers: {}, data })).bind('ABCD1234')
    assert.deepEqual(r, { ok: false, reason: 'failed' }, JSON.stringify(data))
  }
  // 平铺 { bound: true } 也认（与读接口的信封口径一致）
  assert.deepEqual(await adapter(async () => ({ status: 200, headers: {}, data: { bound: true } })).bind('ABCD1234'), { ok: true })
})

test('[5] 失败：按响应 reason / code 分档（面板信封与中间件信封），message 原文不参与', async () => {
  const fail = (status, bodyText) => adapter(async () => { throw new net.NetworkError('http-status', 'http', { status, bodyText }) }).bind('ABCD1234')
  assert.deepEqual(await fail(400, '{"code":400,"message":"x","reason":"AFFILIATE_CODE_INVALID"}'), { ok: false, reason: 'invalid' })
  assert.deepEqual(await fail(409, '{"code":409,"message":"x","reason":"AFFILIATE_ALREADY_BOUND"}'), { ok: false, reason: 'alreadyBound' })
  assert.deepEqual(await fail(401, '{"code":"UNAUTHORIZED","message":"x"}'), { ok: false, reason: 'unauthorized' })
  assert.deepEqual(await fail(429, ''), { ok: false, reason: 'rateLimited' })
  // 负向：message 里写着「already bound」不能当判据；非 JSON 正文 / 无 reason 的 400 → 通用失败
  assert.deepEqual(await fail(400, '{"code":400,"message":"AFFILIATE_ALREADY_BOUND already bound"}'), { ok: false, reason: 'failed' })
  assert.deepEqual(await fail(500, '<html>boom</html>'), { ok: false, reason: 'failed' })
  // 传输层失败（断网 / 超时）→ 通用失败，不抛
  const offline = await adapter(async () => { throw new net.NetworkError('network', 'offline') }).bind('ABCD1234')
  assert.deepEqual(offline, { ok: false, reason: 'failed' })
})

test('[5] 没有 access token → 不发请求', async () => {
  let sent = 0
  const p = adapter(async () => { sent += 1; return { status: 200, headers: {}, data: { bound: true } } }, null)
  assert.deepEqual(await p.bind('ABCD1234'), { ok: false, reason: 'unauthorized' })
  assert.equal(sent, 0)
})

// ── [6] 接线：账号页区块真的把 bindSlot 交给 InvitePanel，且 testID 用基准字面量
test('[6] AccountInviteSection 挂 InviteBindView；view 用基准 testID；词条 zh/en 齐', async () => {
  const { readFileSync } = await import('node:fs')
  const section = readFileSync('apps/mobile/src/presentation/wallet/InviteAffSection.tsx', 'utf8')
  assert.match(section, /bindSlot=/)
  assert.match(section, /runBindInviter\(port\.bind/)
  const view = readFileSync('apps/mobile/src/presentation/wallet/InviteBindView.tsx', 'utf8')
  for (const id of ['invite-bind-form', 'invite-bind-done', 'invite-bind-input', 'invite-bind-submit', 'invite-bind-error']) {
    assert.ok(view.includes(`'${id}'`), id)
  }
  const keys = ['inviteBindLabel', 'inviteBindPlaceholder', 'inviteBindSubmit', 'inviteBindSubmitting', 'inviteBindHint', 'inviteBindDone',
    'inviteBindDoneHint', 'inviteBindErrFormat', 'inviteBindErrInvalid', 'inviteBindErrFull', 'inviteBindErrDisabled',
    'inviteBindErrUnauthorized', 'inviteBindErrRateLimited', 'inviteBindErrFailed']
  for (const file of ['src/i18n/zh.ts', 'src/i18n/en.ts']) {
    const text = readFileSync(file, 'utf8')
    for (const key of keys) assert.ok(new RegExp(`\\n\\s*${key}:`).test(text), `${file} 缺 ${key}`)
  }
})
