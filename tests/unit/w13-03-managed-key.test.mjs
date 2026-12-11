// [layer: unit | 依赖: 无（node:test + 内存 NetworkPort 桩，无网络 / 无 DOM） | 耗时: <3s]
// W13-03 子项 1+2 的领域用例：内置服务托管 Key 对齐 / 三行手风琴 / 第三方协议自动适配。
//
// 证据等级 **L0**：网关、网络、时钟、安全存储全是本文件里的内存桩。
// **这不等于真实消费服务已验证**（真实联调见 W13-03-REPORT.md 的「未覆盖项」）。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/w13-03-managed-key.test.mjs
//
// 覆盖：
//   [1] 托管 Key 下发成功 → 已对齐，只回显尾号，Key 区结构上不存在
//   [2] 取回已存在 Key 即生效（source = existing）
//   [3] 首次失败自动重试一次，仍失败 → 可重试的可见失败态（不是静默）
//   [4] 旧状态「Key 对得上但缺下发标记」→ adopt-local 零网络解开
//   [5] 未登录不对齐；启动已对齐不重复领取
//   [6] 发送被拦打开设置 → 再对齐一次并清掉提示
//   [7] 协议判定五档优先级穷举（含「路径带 anthropic 不算」的负向）
//   [8] 探测策略：发送链路零网络、进子页只探一次、失败不改配置不落缓存
//   [9] 切源不丢数据 + 内置服务没有 Key 区 + 协议变化搬槽位
//   [10] 网关 /api/v1/keys：60s 预算、Bearer 令牌、未登录不发请求、401/超时分类
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const models = await loadTsModule('src/features/models/index.ts')
const net = await loadTsModule('src/services/net/port.ts')
const gatewayMod = await loadTsModule('src/infrastructure/providers/consumeCommercialGateway.ts')

/** 一把假 Key：只用来断言「状态里永远不出现它」 */
const SECRET = 'sk-managed-live-000000000000abcd'

/** 内存 NetworkPort：按 handler 回放 JSON 响应，并记录收到的请求 */
const makeNetwork = (handler) => {
  const requests = []
  const port = {
    async fetchStream() {
      throw new Error('fetchStream 不该被消费服务网关调用')
    },
    async fetchJson(request) {
      requests.push(request)
      return handler(request)
    },
  }
  return { port, requests }
}

const makeGateway = (handler, { token = 'tok-test' } = {}) => {
  const { port, requests } = makeNetwork(handler)
  const gateway = gatewayMod.createConsumeCommercialGateway({
    network: port,
    baseUrl: 'https://consume.example.com/',
    accessToken: () => token,
  })
  return { gateway, requests }
}

// ───────────────────────── [1] 下发成功 ─────────────────────────
test('托管 Key：[1] 下发成功 → 已对齐，状态里只有尾号', () => {
  const initial = models.initialManagedKeyState()
  assert.equal(initial.phase, 'idle')
  assert.equal(initial.keyTail, null)

  const plan = models.planAlign({
    trigger: 'startup',
    signedIn: true,
    hasLocalKey: false,
    hasIssuedMarker: false,
    phase: initial.phase,
  })
  assert.equal(plan.kind, 'issue')
  assert.equal(plan.reason, 'startup')

  let state = models.managedKeyReducer(initial, { type: 'align', plan })
  assert.equal(state.phase, 'issuing')

  state = models.managedKeyReducer(state, {
    type: 'issue-succeeded',
    keyTail: models.maskKeyTail(SECRET),
    source: 'issued',
    nowMs: 1_700_000_000_000,
  })
  assert.equal(state.phase, 'aligned')
  assert.equal(state.keyTail, 'abcd')
  assert.equal(state.issuedAtMs, 1_700_000_000_000)
  assert.equal(state.notice, null)

  const view = models.managedKeyView(state)
  assert.equal(view.status, 'ready')
  assert.equal(view.tailText, '••••abcd')
  // 零明文回显：界面投影与状态里都没有 Key 本体
  assert.equal(view.showKeyField, false)
  assert.equal(JSON.stringify(state).includes(SECRET), false)
  assert.equal(JSON.stringify(view).includes('sk-managed'), false)
  assert.equal(view.canRetry, false)
})

// ───────────────────────── [2] 取回已存在 ─────────────────────────
test('托管 Key：[2] 取回已存在的 Key 即生效（不需要用户填）', () => {
  let state = models.initialManagedKeyState()
  const plan = models.planAlign({
    trigger: 'login-success',
    signedIn: true,
    hasLocalKey: false,
    hasIssuedMarker: false,
    phase: state.phase,
  })
  assert.equal(plan.kind, 'issue')
  assert.equal(plan.reason, 'login-success')

  state = models.managedKeyReducer(state, { type: 'align', plan })
  state = models.managedKeyReducer(state, {
    type: 'issue-succeeded',
    keyTail: 'wxyz',
    source: 'existing',
    nowMs: 1_700_000_001_000,
  })
  assert.equal(state.phase, 'aligned')
  assert.equal(state.keyTail, 'wxyz')
  assert.match(state.reason, /取回即生效/)
  assert.equal(models.managedKeyView(state).status, 'ready')
})

// ───────────────────────── [3] 重试一次后仍失败 ─────────────────────────
test('托管 Key：[3] 首次失败自动重试一次，仍失败给可重试态', () => {
  let state = models.initialManagedKeyState()
  const plan = models.planAlign({
    trigger: 'startup',
    signedIn: true,
    hasLocalKey: false,
    hasIssuedMarker: false,
    phase: state.phase,
  })
  state = models.managedKeyReducer(state, { type: 'align', plan })

  assert.equal(models.MANAGED_KEY_MAX_ISSUE_ATTEMPTS, 2)

  state = models.managedKeyReducer(state, { type: 'issue-failed', reason: 'network', nowMs: 1 })
  assert.equal(state.phase, 'retrying')
  assert.equal(state.attempts, 1)
  assert.equal(models.selectIsAligning(state), true)
  assert.equal(models.selectCanRetryManagedKey(state), false, '重试中不该再给一个重试按钮')

  state = models.managedKeyReducer(state, { type: 'issue-failed', reason: 'network', nowMs: 2 })
  assert.equal(state.phase, 'retryable-failed')
  assert.equal(state.attempts, 2)
  assert.equal(models.selectCanRetryManagedKey(state), true)

  const view = models.managedKeyView(state)
  assert.equal(view.status, 'needs-retry')
  assert.equal(view.canRetry, true)
  assert.match(state.reason, /已自动重试一次/)
})

// ───────────────────────── [4] 旧状态解得开 ─────────────────────────
test('托管 Key：[4] 旧状态（有 Key 缺下发标记）零网络解开', () => {
  const plan = models.planAlign({
    trigger: 'startup',
    signedIn: true,
    hasLocalKey: true,
    hasIssuedMarker: false,
    phase: 'idle',
  })
  assert.equal(plan.kind, 'adopt-local')

  const state = models.managedKeyReducer(models.initialManagedKeyState(), {
    type: 'align',
    plan,
    localKeyTail: 'q1q1',
  })
  assert.equal(state.phase, 'aligned')
  assert.equal(state.keyTail, 'q1q1')
  assert.match(state.reason, /缺下发标记/)
})

// ───────────────────────── [5] 未登录 / 已对齐 ─────────────────────────
test('托管 Key：[5] 未登录不对齐；启动时已对齐不重复领取', () => {
  const skip = models.planAlign({
    trigger: 'startup',
    signedIn: false,
    hasLocalKey: false,
    hasIssuedMarker: false,
    phase: 'aligned',
  })
  assert.equal(skip.kind, 'skip')

  const skipped = models.managedKeyReducer(models.initialManagedKeyState(), {
    type: 'align',
    plan: skip,
  })
  assert.equal(skipped.phase, 'skipped')
  assert.equal(skipped.notice, null)

  const aligned = models.planAlign({
    trigger: 'startup',
    signedIn: true,
    hasLocalKey: true,
    hasIssuedMarker: true,
    phase: 'aligned',
  })
  assert.equal(aligned.kind, 'aligned')
})

// ───────────────────────── [6] 发送被拦后打开设置 ─────────────────────────
test('托管 Key：[6] 发送被拦打开设置 → 再对齐一次并清掉提示', () => {
  let state = models.initialManagedKeyState()
  state = models.managedKeyReducer(state, {
    type: 'align',
    plan: models.planAlign({
      trigger: 'startup',
      signedIn: true,
      hasLocalKey: false,
      hasIssuedMarker: false,
      phase: state.phase,
    }),
  })
  state = models.managedKeyReducer(state, { type: 'issue-succeeded', keyTail: 'abcd', source: 'issued', nowMs: 1 })
  state = models.managedKeyReducer(state, { type: 'notice', notice: '该内置服务的 Key 已失效' })
  assert.equal(state.notice, '该内置服务的 Key 已失效')

  // 即便 phase 已经是 aligned，这条触发也要真的再对齐一次
  const plan = models.planAlign({
    trigger: 'settings-open-after-block',
    signedIn: true,
    hasLocalKey: true,
    hasIssuedMarker: true,
    phase: state.phase,
  })
  assert.equal(plan.kind, 'issue')
  assert.equal(plan.reason, 'settings-open-after-block')

  state = models.managedKeyReducer(state, { type: 'align', plan })
  assert.equal(state.phase, 'issuing')
  assert.equal(state.notice, null, '再对齐时必须清掉上一次的拦截提示')
})

// ───────────────────────── [7] 协议判定五档穷举 ─────────────────────────
test('协议判定：[7] 五档优先级穷举（顺序不可换）', () => {
  const cases = [
    // 1 主机含 anthropic —— 压过模型名与缓存
    {
      input: {
        baseUrl: 'https://anthropic-proxy.example.com/v1',
        model: 'gpt-4o',
        cached: 'openai-compatible',
        existing: 'openai-compatible',
      },
      protocol: 'anthropic',
      tier: 'host-marker',
    },
    // 2 模型名 claude* —— 压过缓存与既有配置
    {
      input: {
        baseUrl: 'https://relay.example.com/v1',
        model: 'Claude-3-7-Sonnet',
        cached: 'openai-compatible',
        existing: 'openai-compatible',
      },
      protocol: 'anthropic',
      tier: 'model-prefix',
    },
    // 3 上次判定缓存
    {
      input: { baseUrl: 'https://relay.example.com/v1', model: 'gpt-4o', cached: 'anthropic', existing: 'openai-compatible' },
      protocol: 'anthropic',
      tier: 'cached',
    },
    // 4 既有配置
    {
      input: { baseUrl: 'https://relay.example.com/v1', model: 'gpt-4o', cached: null, existing: 'anthropic' },
      protocol: 'anthropic',
      tier: 'existing',
    },
    // 5 兜底
    {
      input: { baseUrl: 'https://relay.example.com/v1', model: 'gpt-4o', cached: null, existing: null },
      protocol: 'openai-compatible',
      tier: 'fallback',
    },
    // 负向：路径里带 anthropic 不算（只看主机）
    {
      input: { baseUrl: 'https://relay.example.com/anthropic/v1', model: 'gpt-4o' },
      protocol: 'openai-compatible',
      tier: 'fallback',
    },
    // 负向：什么都没给
    { input: {}, protocol: 'openai-compatible', tier: 'fallback' },
  ]

  for (const entry of cases) {
    const result = models.detectProtocolWithReason(entry.input)
    assert.equal(result.protocol, entry.protocol, JSON.stringify(entry.input))
    assert.equal(result.tier, entry.tier, JSON.stringify(entry.input))
    assert.equal(models.detectProtocol(entry.input), entry.protocol)
  }

  // 主机判定不受端口 / userinfo / 大写影响
  assert.equal(models.hostOfBaseUrl('HTTPS://user:pw@Anthropic.Relay.example.com:8443/v1'), 'anthropic.relay.example.com')
  assert.equal(models.hostOfBaseUrl(''), '')
})

// ───────────────────────── [8] 探测策略 ─────────────────────────
test('探测策略：[8] 发送链路零网络、只探一次、失败不改配置', () => {
  // 发送链路：永不探测（同步判定，零网络零等待）
  assert.deepEqual(models.probePolicy({ surface: 'send-path', baseUrl: 'https://relay.example.com/v1' }), {
    kind: 'skip',
    reason: 'send-path-never-probes',
  })

  // 进第三方子页：第一次探，预算 ≤3s
  const first = models.probePolicy({
    surface: 'settings-thirdparty-subpage',
    baseUrl: 'https://relay.example.com/v1',
    probedBaseUrls: [],
  })
  assert.equal(first.kind, 'probe')
  assert.equal(first.timeoutMs, 3000)

  // 同一地址只探一次（末尾斜杠 / 大小写归一后仍是同一地址）
  const again = models.probePolicy({
    surface: 'settings-thirdparty-subpage',
    baseUrl: 'https://relay.example.com/v1/',
    probedBaseUrls: ['https://relay.example.com/v1'],
  })
  assert.equal(again.kind, 'skip')
  assert.equal(again.reason, 'already-probed')

  // 空地址不探
  assert.deepEqual(models.probePolicy({ surface: 'settings-thirdparty-subpage', baseUrl: '  ' }), {
    kind: 'skip',
    reason: 'no-base-url',
  })
  // 其他场景也不探
  assert.equal(models.probePolicy({ surface: 'other', baseUrl: 'https://x.example.com' }).kind, 'skip')

  // 失败：不改配置、不落缓存
  assert.deepEqual(models.commitProbeResult({ current: 'openai-compatible', probed: null }), {
    protocol: 'openai-compatible',
    cacheWrite: null,
    configChanged: false,
    keepPrevious: true,
  })
  // 成功且变了：改配置 + 可落缓存
  assert.deepEqual(models.commitProbeResult({ current: 'openai-compatible', probed: 'anthropic' }), {
    protocol: 'anthropic',
    cacheWrite: 'anthropic',
    configChanged: true,
    keepPrevious: false,
  })
})

// ───────────────────────── [9] 手风琴 / 切源 / 搬槽位 ─────────────────────────
test('手风琴：[9] 三行顺序固定、内置服务没有 Key 区、切源不丢数据', () => {
  assert.deepEqual([...models.SOURCE_ROW_ORDER], ['builtin', 'thirdparty', 'deepseek-official'])
  assert.equal(models.showKeySection('builtin'), false)
  assert.equal(models.showKeySection('thirdparty'), true)
  assert.equal(models.showKeySection('deepseek-official'), true)

  let state = models.initialAccordionState()
  assert.equal(models.subPageOf(state).visible, false, '手风琴要先停在列表')

  // 内置服务子页：填地址/模型，Key 字段写不进去（结构上不存在）
  state = models.accordionReducer(state, { type: 'open-row', row: 'builtin' })
  const builtinPage = models.subPageOf(state)
  assert.equal(builtinPage.visible, true)
  assert.equal(builtinPage.row, 'builtin')
  assert.equal(builtinPage.showKeySection, false)
  assert.equal(builtinPage.usesManagedKey, true)

  state = models.accordionReducer(state, {
    type: 'edit-draft',
    row: 'builtin',
    patch: { baseUrl: 'https://builtin.example.com/v1', model: 'ds-managed', apiKey: 'must-not-be-stored' },
  })
  assert.equal(models.draftOf(state, 'builtin').baseUrl, 'https://builtin.example.com/v1')
  assert.equal(models.draftOf(state, 'builtin').model, 'ds-managed')
  assert.equal(models.draftOf(state, 'builtin').apiKey, '', '内置服务行不该存下任何 Key 字段')

  // 切到第三方：填满
  state = models.accordionReducer(state, { type: 'back' })
  assert.equal(models.subPageOf(state).visible, false)
  state = models.accordionReducer(state, { type: 'open-row', row: 'thirdparty' })
  state = models.accordionReducer(state, {
    type: 'edit-draft',
    row: 'thirdparty',
    patch: { baseUrl: 'https://relay.example.com/v1', model: 'gpt-4o', apiKey: 'sk-third-00112233' },
  })
  assert.equal(models.draftOf(state, 'thirdparty').apiKey, 'sk-third-00112233')

  // 切回内置：数据还在（切源不丢数据）
  state = models.accordionReducer(state, { type: 'back' })
  state = models.accordionReducer(state, { type: 'open-row', row: 'builtin' })
  assert.equal(models.draftOf(state, 'builtin').baseUrl, 'https://builtin.example.com/v1')
  assert.equal(models.draftOf(state, 'builtin').model, 'ds-managed')
  // 第三方那份也没被覆盖
  assert.equal(models.draftOf(state, 'thirdparty').apiKey, 'sk-third-00112233')

  const rows = models.rowsView(state)
  assert.equal(rows.length, 3)
  assert.deepEqual(
    rows.map((row) => row.id),
    ['builtin', 'thirdparty', 'deepseek-official']
  )
  assert.equal(rows[0].isOpen, true)
  // 展开 ≠ 生效（#145，527c6f3；基准铁律）：open-row 只动 openRow，三行都没确认过 → 没有「✓ 当前使用」
  assert.equal(rows[0].isActive, false)
  assert.equal(rows.every((row) => row.isActive === false), true)
  assert.equal(rows[0].hasDraft, true)
  // 生效的唯一入口是 select-row（「确认使用」保存成功后发）
  const selected = models.rowsView(models.accordionReducer(state, { type: 'select-row', row: 'builtin' }))
  assert.deepEqual(selected.map((row) => row.isActive), [true, false, false])
})

test('手风琴：[9b] 协议变化把地址/模型搬到对应槽位，不凭空消失', () => {
  let draft = models.initialProtocolDraft('openai-compatible')
  draft = models.editSlot(draft, { baseUrl: 'https://relay.example.com/v1', model: 'gpt-4o' })
  assert.equal(models.slotOf(draft).model, 'gpt-4o')

  const changed = models.applyProtocolChange(draft, 'anthropic')
  assert.equal(changed.active, 'anthropic')
  assert.equal(models.slotOf(changed).baseUrl, 'https://relay.example.com/v1')
  assert.equal(models.slotOf(changed).model, 'gpt-4o')
  // 老槽保留：来回切还能切回来
  assert.equal(changed.slots['openai-compatible'].model, 'gpt-4o')

  // 目标槽已有值时不动它
  const filled = models.editSlot(changed, { baseUrl: 'https://anthropic.example.com', model: 'claude-3' })
  const back = models.applyProtocolChange(filled, 'openai-compatible')
  assert.equal(models.slotOf(back).baseUrl, 'https://relay.example.com/v1')
  assert.equal(models.slotOf(back).model, 'gpt-4o')
})

// ───────────────────────── [10] 网关 /api/v1/keys ─────────────────────────
test('网关：[10] 托管 Key 领取/查询 —— 60s 预算、Bearer、未登录不发请求', async () => {
  const { gateway, requests } = makeGateway((request) => {
    if (request.method === 'POST') {
      return { status: 200, headers: {}, data: { key: 'sk-live-999988887777zzzz', tail: 'zzzz', issuedAtMs: 1_700_000_002_000 } }
    }
    return { status: 200, headers: {}, data: { key: 'sk-live-999988887777zzzz' } }
  })

  const claimed = await gateway.claimManagedKey()
  assert.equal(claimed.ok, true)
  assert.equal(claimed.value.tail, 'zzzz')
  assert.equal(claimed.value.source, 'issued')
  assert.equal(claimed.value.issuedAtMs, 1_700_000_002_000)

  assert.equal(requests[0].url, 'https://consume.example.com/api/v1/keys')
  assert.equal(requests[0].method, 'POST')
  assert.equal(requests[0].timeoutMs, 60000, '每次调用都必须带 60 秒预算')
  assert.equal(requests[0].headers.Authorization, 'Bearer tok-test')

  const existing = await gateway.fetchManagedKey()
  assert.equal(existing.ok, true)
  assert.equal(existing.value.source, 'existing')
  assert.equal(existing.value.tail, 'zzzz', '没给 tail 字段时从 Key 尾部派生，绝不回显整把 Key')

  // 未登录：不发请求，直接 unauthorized
  const anonymous = makeGateway(() => ({ status: 200, headers: {}, data: {} }), { token: null })
  const denied = await anonymous.gateway.fetchManagedKey()
  assert.equal(denied.ok, false)
  assert.equal(denied.error.kind, 'unauthorized')
  assert.equal(anonymous.requests.length, 0)
})

test('网关：[10b] 错误分类 —— 401 不可重试、超时是结果未知（不可重试）', async () => {
  const unauthorized = makeGateway(() => {
    throw new net.NetworkError('http-status', 'denied', { status: 401 })
  })
  const one = await unauthorized.gateway.claimManagedKey()
  assert.equal(one.ok, false)
  assert.equal(one.error.kind, 'unauthorized')
  assert.equal(one.error.status, 401)
  assert.equal(one.error.retryable, false)

  const timedOut = makeGateway(() => {
    throw new net.NetworkError('timeout', 'too slow')
  })
  const two = await timedOut.gateway.claimManagedKey()
  assert.equal(two.ok, false)
  assert.equal(two.error.kind, 'timeout')
  assert.equal(two.error.retryable, false, '超时 = 结果未知，不能直接重试')

  const serverDown = makeGateway(() => {
    throw new net.NetworkError('http-status', 'boom', { status: 503, bodyText: 'sk-should-never-be-logged' })
  })
  const three = await serverDown.gateway.claimManagedKey()
  assert.equal(three.error.kind, 'server')
  assert.equal(three.error.retryable, true)
  assert.equal(three.error.message.includes('sk-should-never-be-logged'), false, '错误 message 不带响应正文')
})
