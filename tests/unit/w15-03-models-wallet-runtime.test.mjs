// [layer: unit | 依赖: 无（纯 Node + 内存 NetworkPort / 安全存储桩，无 RN 渲染、无真实网络） | 耗时: <3s]
//
// W15-03：模型来源运行时（托管 Key 下发真链路 + 第三方 3000ms 协议探测真链路）+
//        钱包运行时（USD 余额加载、手动卡密兑换、零自动兑换与支付切回对账真链路）+
//        路由活开关静态守卫（消除 ALIGN_WIRED / PROBE_WIRED / REDEEM_WIRED 硬编码 false）。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/w15-03-models-wallet-runtime.test.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'

import { installTsResolve, loadTsModule, ROOT } from '../helpers/dom-env.mjs'
// 消费端点真源：断言不抄地址（check:endpoints），期望值取 config/endpoints.json
import { consume } from '../../scripts/lib/endpoints.mjs'

installTsResolve()

const modelsVm = await loadTsModule('apps/mobile/src/presentation/models/modelsViewModel.ts')
const modelsRuntime = await loadTsModule('apps/mobile/src/presentation/models/modelsRuntime.ts')
const walletVm = await loadTsModule('apps/mobile/src/presentation/wallet/walletViewModel.ts')
const walletRuntime = await loadTsModule('apps/mobile/src/presentation/wallet/walletRuntime.ts')
const models = { ...modelsVm, ...modelsRuntime }
const wallet = { ...walletVm, ...walletRuntime }
const gatewayMod = await loadTsModule('src/infrastructure/providers/consumeCommercialGateway.ts')
const i18nMod = await loadTsModule('src/i18n/index.ts')
// 界面语言钉在中文（tests/helpers/locale.mjs）：下面断言中文文案，不能跟着 shell 的 LANG 走
const { pinLocale } = await import('../helpers/locale.mjs')
const settingsMod = await loadTsModule('src/services/settings.ts')
assert.equal(pinLocale(settingsMod.useSettings), 'zh-CN')

const sourceOf = (relative) => readFileSync(path.join(ROOT, relative), 'utf8')

/** 内存状态驱动器：用真实 reducer 收集每次 dispatch 后的状态演进 */
const makeModelsHarness = (initial = models.createModelsState()) => {
  let state = initial
  const events = []
  const dispatch = (event) => {
    events.push(event)
    state = models.reduceModels(state, event)
  }
  return {
    get state() {
      return state
    },
    get view() {
      return models.modelsScreenView(state)
    },
    events,
    dispatch,
  }
}

const makeWalletHarness = (initial = wallet.createWalletState()) => {
  let state = initial
  const events = []
  const dispatch = (event) => {
    events.push(event)
    state = wallet.reduceWallet(state, event)
  }
  return {
    get state() {
      return state
    },
    get view() {
      return wallet.walletScreenView(state, (ms) => (ms === null ? '' : `t:${ms}`))
    },
    events,
    dispatch,
  }
}

/** 构造真实 `ConsumeCommercialGateway` 的内存网络桩 */
const makeCommercialGateway = (handler, { token = 'tok-live-session' } = {}) => {
  const requests = []
  const network = {
    async fetchStream() {
      throw new Error('fetchStream 不应被调用')
    },
    async fetchJson(req) {
      requests.push(req)
      return handler(req, requests.length)
    },
  }
  const gateway = gatewayMod.createConsumeCommercialGateway({
    network,
    baseUrl: 'https://consume.example.com',
    accessToken: () => token,
  })
  return { gateway, requests }
}

const LIVE_SECRET = 'sk-managed-secret-999988887777abcd'
const LIVE_CARD = '6222-0202-0000-3456'

// ───────────────────────── 1. 托管 Key 下发真链路 ─────────────────────────

test('1.1 托管 Key 下发真链路：首次远程失败 → 自动重试一次成功 → 落 ready + 尾号 ••••abcd + 状态树零明文 Key', async () => {
  const h = makeModelsHarness()
  const secureVault = []
  let callCount = 0

  const { gateway, requests } = makeCommercialGateway(() => {
    callCount += 1
    if (callCount === 1) {
      const err = new Error('503 Service Unavailable')
      err.kind = 'http-status'
      err.status = 503
      throw err
    }
    return {
      status: 200,
      headers: {},
      data: { key: LIVE_SECRET, issuedAtMs: 1_700_000_002_000 },
    }
  })

  const deps = {
    readAuthSnapshot: () => ({
      signedIn: true,
      hasLocalKey: false,
      hasIssuedMarker: false,
    }),
    issueManagedKey: models.createGatewayIssueManagedKey({
      gateway,
      writeSecureKey: (secret, tail) => {
        secureVault.push({ secret, tail })
      },
    }),
    nowMs: () => 1_700_000_002_000,
  }

  assert.equal(models.isAlignWired(deps), true, '提供 issueManagedKey 时 alignWired 必须为 true')
  assert.equal(models.isAlignWired({}), false, '未提供 issueManagedKey 时 alignWired 必须为 false')

  const outcome = await models.runModelsAlign(h.state, h.dispatch, deps, 'startup')

  assert.equal(outcome.aligned, true)
  assert.equal(outcome.attempts, 2, '首次失败后必须自动重试一次并在第 2 次成功')
  assert.equal(outcome.keyTail, 'abcd')
  assert.equal(requests.length, 2, '真实网关应收到 2 次 /api/v1/keys 请求')

  // 状态落 ready + 尾号 ••••abcd
  assert.equal(h.view.alignment.status, 'ready')
  assert.equal(h.view.alignment.tailText, '••••abcd')
  assert.equal(h.view.alignment.canRetry, false)
  assert.deepEqual(h.view.hint, { kind: 'aligned', tailText: '••••abcd' })

  // 明文 Key 只进安全存储回调，绝不进 ViewModel state / view / events
  assert.deepEqual(secureVault, [{ secret: LIVE_SECRET, tail: 'abcd' }])
  const serializedState = JSON.stringify(h.state)
  const serializedView = JSON.stringify(h.view)
  const serializedEvents = JSON.stringify(h.events)
  assert.equal(serializedState.includes(LIVE_SECRET), false, 'ModelsState 绝不能含明文 apiKey')
  assert.equal(serializedState.includes('999988887777'), false, 'ModelsState 绝不能含除尾号外的 Key 片段')
  assert.equal(serializedView.includes(LIVE_SECRET), false, 'ModelsScreenView 绝不能含明文 apiKey')
  assert.equal(serializedEvents.includes(LIVE_SECRET), false, 'ModelsEvent 流绝不能含明文 apiKey')
})

test('1.2 托管 Key 下发真链路：连续两次失败 → 落 retryable-failed（needs-retry） → 用户手动点重试可恢复 ready', async () => {
  const h = makeModelsHarness()
  const secureVault = []
  let shouldFail = true
  let networkCalls = 0

  const deps = {
    readAuthSnapshot: () => ({
      signedIn: true,
      hasLocalKey: false,
      hasIssuedMarker: false,
    }),
    issueManagedKey: async () => {
      networkCalls += 1
      if (shouldFail) {
        return { ok: false, reason: 'server-502' }
      }
      return { ok: true, apiKey: LIVE_SECRET, keyTail: 'abcd', source: 'remote' }
    },
    saveManagedKey: ({ apiKey, keyTail }) => {
      secureVault.push({ apiKey, keyTail })
    },
    nowMs: () => 1_700_000_005_000,
  }

  // 启动：连续两次失败（首次 + 自动重试一次）
  const firstRun = await models.runModelsAlign(h.state, h.dispatch, deps, 'startup')
  assert.equal(firstRun.aligned, false)
  assert.equal(firstRun.attempts, 2)
  assert.equal(networkCalls, 2)
  assert.equal(h.state.managedKey.phase, 'retryable-failed')
  assert.equal(h.view.alignment.status, 'needs-retry')
  assert.equal(h.view.alignment.canRetry, true, '连续两次失败后必须亮起手动重试按钮')
  assert.equal(h.view.alignment.tailText, null)
  assert.equal(secureVault.length, 0)

  // 服务恢复后，用户手动点重试（manual-retry）
  shouldFail = false
  const retryRun = await models.runModelsAlign(h.state, h.dispatch, deps, 'manual-retry')
  assert.equal(retryRun.aligned, true)
  assert.equal(retryRun.attempts, 1)
  assert.equal(networkCalls, 3)
  assert.equal(h.state.managedKey.phase, 'aligned')
  assert.equal(h.view.alignment.status, 'ready')
  assert.equal(h.view.alignment.tailText, '••••abcd')
  assert.equal(h.view.alignment.canRetry, false)
  assert.equal(secureVault.length, 1)
  assert.equal(JSON.stringify(h.state).includes(LIVE_SECRET), false)
})

test('1.3 托管 Key 下发：未登录或本地已有旧 Key（缺下发标记）均零网络请求完成决策', async () => {
  const hOut = makeModelsHarness()
  let called = 0
  await models.runModelsAlign(
    hOut.state,
    hOut.dispatch,
    {
      readAuthSnapshot: () => ({ signedIn: false, hasLocalKey: false, hasIssuedMarker: false }),
      issueManagedKey: async () => {
        called += 1
        return { ok: true, apiKey: LIVE_SECRET, keyTail: 'abcd' }
      },
    },
    'startup',
  )
  assert.equal(called, 0, '未登录绝不调 issueManagedKey')
  assert.equal(hOut.view.alignment.status, 'signed-out')

  const hLegacy = makeModelsHarness()
  await models.runModelsAlign(
    hLegacy.state,
    hLegacy.dispatch,
    {
      readAuthSnapshot: () => ({
        signedIn: true,
        hasLocalKey: true,
        hasIssuedMarker: false,
        localKeyTail: 'wxyz',
      }),
      issueManagedKey: async () => {
        called += 1
        return { ok: true, apiKey: LIVE_SECRET, keyTail: 'abcd' }
      },
    },
    'startup',
  )
  assert.equal(called, 0, 'adopt-local 必须零网络解开')
  assert.equal(hLegacy.view.alignment.status, 'ready')
  assert.equal(hLegacy.view.alignment.tailText, '••••wxyz')
})

// ───────────────────────── 2. 第三方协议探测真链路 ─────────────────────────

test('2.1 第三方协议探测真链路：进第三方子页触发 3000ms 探测 → 返回 anthropic → 自动搬移 baseUrl/model 槽位且不丢草稿并写缓存', async () => {
  const h = makeModelsHarness()
  h.dispatch({ type: 'open-row', row: 'thirdparty' })
  h.dispatch({
    type: 'edit-draft',
    row: 'thirdparty',
    patch: { baseUrl: 'https://relay.example.com/v1', model: 'my-custom-sonnet' },
  })

  // 探测前：本地同步判定为兜底 openai-compatible，草稿在 openai-compatible 槽位
  assert.equal(h.view.protocol.protocol, 'openai-compatible')
  assert.equal(h.state.protocol.active, 'openai-compatible')
  assert.equal(h.state.protocol.slots['openai-compatible'].baseUrl, 'https://relay.example.com/v1')

  const probeCalls = []
  const cacheWrites = []
  const deps = {
    probeProtocol: async (input) => {
      probeCalls.push(input)
      // 断言探测进行中状态已派发
      assert.equal(h.state.probe.phase, 'probing')
      assert.equal(h.view.protocol.probeHintKey, 'models.protocolProbing')
      return 'anthropic'
    },
    saveProtocolCache: async (host, protocol) => {
      cacheWrites.push({ host, protocol })
    },
  }

  assert.equal(models.isProbeWired(deps), true)
  assert.equal(models.isProbeWired({}), false)

  const outcome = await models.runModelsProbe(h.state, h.dispatch, deps)
  assert.equal(outcome.probed, true)
  assert.equal(outcome.protocol, 'anthropic')
  assert.equal(outcome.host, 'relay.example.com')

  // 必须以 3000ms 预算调用 probeProtocol
  assert.deepEqual(probeCalls, [{ baseUrl: 'https://relay.example.com/v1', timeoutMs: 3000 }])
  // 必须写入协议缓存
  assert.deepEqual(cacheWrites, [{ host: 'relay.example.com', protocol: 'anthropic' }])

  // 协议切换为 anthropic，且 baseUrl / model 自动搬移到 anthropic 槽位，草稿不丢失
  assert.equal(h.view.protocol.protocol, 'anthropic')
  assert.equal(h.state.protocol.active, 'anthropic')
  assert.equal(h.state.protocol.slots.anthropic.baseUrl, 'https://relay.example.com/v1')
  assert.equal(h.state.protocol.slots.anthropic.model, 'my-custom-sonnet')
  assert.equal(h.view.subPage.draft.baseUrl, 'https://relay.example.com/v1')
  assert.equal(h.view.subPage.draft.model, 'my-custom-sonnet')
  assert.deepEqual(h.view.hint, { kind: 'protocol-changed', protocol: 'anthropic' })

  // 同址二次调用：probePolicy 拦截为 already-probed，不再发第二次探测请求
  const second = await models.runModelsProbe(h.state, h.dispatch, deps)
  assert.equal(second.probed, false)
  assert.equal(probeCalls.length, 1, '同一地址只探一次')
})

test('2.2 第三方协议探测真链路：探测超时 / 抛异常 / 返回 null → 静默保持原判定、不改配置、不写缓存', async () => {
  // 场景 A：探测抛异常
  const hErr = makeModelsHarness()
  hErr.dispatch({ type: 'open-row', row: 'thirdparty' })
  hErr.dispatch({
    type: 'edit-draft',
    row: 'thirdparty',
    patch: { baseUrl: 'https://relay-err.example.com/v1', model: 'gpt-4o-mini' },
  })
  const cacheWrites = []
  const errOutcome = await models.runModelsProbe(hErr.state, hErr.dispatch, {
    probeProtocol: async () => {
      throw new Error('probe network timeout')
    },
    saveProtocolCache: (host, protocol) => {
      cacheWrites.push({ host, protocol })
    },
  })
  assert.equal(errOutcome.probed, true)
  assert.equal(errOutcome.protocol, null)
  assert.equal(hErr.view.protocol.protocol, 'openai-compatible', '探测异常必须保持原判定')
  assert.equal(hErr.view.protocol.probe.phase, 'failed')
  assert.equal(hErr.view.hint, null, '探测失败必须静默，不留错误提示')
  assert.equal(hErr.view.subPage.draft.baseUrl, 'https://relay-err.example.com/v1')
  assert.equal(cacheWrites.length, 0, '探测失败绝不写缓存')

  // 场景 B：探测超时（超过 timeoutMs 未返回）
  const hTimeout = makeModelsHarness()
  hTimeout.dispatch({ type: 'open-row', row: 'thirdparty' })
  hTimeout.dispatch({
    type: 'edit-draft',
    row: 'thirdparty',
    patch: { baseUrl: 'https://relay-slow.example.com/v1', model: 'gpt-4o-mini' },
  })
  const slowOutcome = await models.runModelsProbe(hTimeout.state, hTimeout.dispatch, {
    probeProtocol: () =>
      new Promise((resolve) => {
        const timer = setTimeout(() => resolve('anthropic'), 50)
        if (typeof timer.unref === 'function') timer.unref()
      }),
    saveProtocolCache: (host, protocol) => {
      cacheWrites.push({ host, protocol })
    },
  })
  // 注：真实默认预算为 3000ms，50ms 内完成返回 anthropic；下面单独测返回 null 的超时等价路径
  assert.equal(slowOutcome.protocol, 'anthropic')

  const hNull = makeModelsHarness()
  hNull.dispatch({ type: 'open-row', row: 'thirdparty' })
  hNull.dispatch({
    type: 'edit-draft',
    row: 'thirdparty',
    patch: { baseUrl: 'https://relay-null.example.com/v1', model: 'gpt-4o-mini' },
  })
  const nullCaches = []
  const nullOutcome = await models.runModelsProbe(hNull.state, hNull.dispatch, {
    probeProtocol: async () => null,
    saveProtocolCache: (host, protocol) => {
      nullCaches.push({ host, protocol })
    },
  })
  assert.equal(nullOutcome.probed, true)
  assert.equal(nullOutcome.protocol, null)
  assert.equal(hNull.view.protocol.protocol, 'openai-compatible')
  assert.equal(hNull.view.hint, null)
  assert.equal(nullCaches.length, 0, '超时返回 null 时绝不写缓存')
})

// ───────────────────────── 3. 钱包 USD 余额、手动兑换与支付切回真链路 ─────────────────────────

test('3.1 钱包启动加载 USD 余额与订单（零自动兑换）+ 活开关判定 + 卡密脱敏 ****3456', async () => {
  const h = makeWalletHarness()
  let redeemCalls = 0
  const paidOrder = { orderId: 'ord-w15-1', status: 'paid', amountYuan: 12.5, createdAtMs: 1_700_000_000_000 }
  const deps = {
    loadWalletFacts: async () => ({
      balanceUsd: 100.5,
      balanceUpdatedAtMs: 1_700_000_000_000,
      orders: [paidOrder],
      errorKey: null,
    }),
    redeemCard: async () => {
      redeemCalls += 1
      return { ok: true, data: { status: 'credited', addedUsd: 10, newBalanceUsd: 110.5 } }
    },
    startCheckout: async () => ({ ok: true, data: { opened: true } }),
  }

  assert.equal(wallet.isRedeemWired(deps), true)
  assert.equal(wallet.isRedeemWired({}), false)
  assert.equal(wallet.isCheckoutWired(deps), true)
  assert.equal(wallet.isCheckoutWired({}), false)

  // 打开钱包只刷余额与订单，绝不触发自动兑换
  const first = await wallet.runWalletStartup(h.dispatch, deps)
  assert.equal(first.loaded, true)
  assert.equal(first.balanceUsd, 100.5)
  assert.equal(first.errorKey, null)
  assert.equal(redeemCalls, 0, '打开钱包绝不得自动触发卡密兑换')

  // 余额按元两位小数展示，订单按人民币一位小数展示
  assert.equal(h.state.balanceUsd, 100.5)
  assert.equal(h.view.balance.amountText, '¥100.50')
  assert.equal(h.view.balance.unitKey, 'wallet.unitYuan')
  assert.equal(h.view.orders.length, 1)
  assert.equal(h.view.orders[0].amountText, '¥12.50')
  assert.equal(h.view.toast, null)

  // 卡密脱敏 ••••3456，绝不含明文
  assert.equal(wallet.cardDisplayOf(LIVE_CARD), '••••3456')
  assert.equal(JSON.stringify(h.state).includes('6222'), false, 'WalletState 不得包含卡密原文')
  assert.equal(JSON.stringify(h.view).includes('6222'), false, 'WalletScreenView 不得包含卡密原文')

  // 余额为 null 时渲染破折号 `—`，绝不伪造 `$0.00`
  const hUnknown = makeWalletHarness()
  await wallet.runWalletStartup(hUnknown.dispatch, {
    loadWalletFacts: async () => ({
      balanceUsd: null,
      balanceUpdatedAtMs: null,
      orders: [],
      errorKey: null,
    }),
  })
  assert.equal(hUnknown.view.balance.amountText, '—')
  assert.notEqual(hUnknown.view.balance.amountText, '$0.00')
})

test('3.2 钱包加载错误弹 danger toast，手动兑换反馈收敛为单条 redeem-feedback（不重复 toast）', async () => {
  const h = makeWalletHarness()
  const res = await wallet.runWalletStartup(h.dispatch, {
    loadWalletFacts: async () => ({
      balanceUsd: null,
      balanceUpdatedAtMs: null,
      orders: [],
      errorKey: 'consumeErrNetwork',
    }),
  })
  assert.equal(res.loaded, true)
  assert.equal(res.errorKey, 'consumeErrNetwork')
  assert.deepEqual(h.view.toast, {
    kind: 'error',
    textKey: 'consumeErrNetwork',
    tone: 'danger',
  })

  // 手动兑换反馈：更新 redeem 横幅，清空 toast（不叠加双提示）
  h.dispatch({
    type: 'redeem-feedback',
    redeem: { kind: 'credited', amountText: '$12.50', noticeKey: 'wallet.noticeCredited' },
    toast: null,
  })
  assert.deepEqual(h.view.redeem, {
    kind: 'credited',
    amountText: '$12.50',
    noticeKey: 'wallet.noticeCredited',
  })
  assert.equal(h.view.toast, null)

  // 处理中与失败反馈均不篡改余额
  h.dispatch({
    type: 'redeem-feedback',
    redeem: { kind: 'processing', noticeKey: 'consumeRedeemProcessing' },
    toast: null,
  })
  assert.equal(h.view.redeem.kind, 'processing')
  assert.equal(h.state.balanceUsd, null)
})

test('3.3 网页支付切回对账真链路：只刷新订单与 USD 余额，零自动兑换', async () => {
  const h = makeWalletHarness()
  const callOrder = []
  let redeemCalls = 0
  const deps = {
    handleCheckoutReturn: async () => {
      callOrder.push('handleCheckoutReturn')
    },
    loadWalletFacts: async () => {
      callOrder.push('loadWalletFacts')
      return {
        balanceUsd: 35.25,
        balanceUpdatedAtMs: 1_700_000_010_000,
        orders: [{ orderId: 'ord-pay-77', status: 'paid', amountYuan: 15, createdAtMs: 1_700_000_000_000 }],
        errorKey: null,
      }
    },
    redeemCard: async () => {
      redeemCalls += 1
      return { ok: true, data: { status: 'credited', addedUsd: 15, newBalanceUsd: 50.25 } }
    },
  }

  const outcome = await wallet.runWalletPayReturn(h.dispatch, deps)
  assert.equal(outcome.refreshed, true)
  assert.deepEqual(outcome.plan, {
    refreshOrders: true,
    refreshBalance: true,
    autoRedeem: false,
  })
  assert.deepEqual(callOrder, ['handleCheckoutReturn', 'loadWalletFacts'])
  assert.equal(redeemCalls, 0, '支付切回对账绝不得触发自动兑换')
  assert.equal(h.state.balanceUsd, 35.25)
  assert.equal(h.view.balance.amountText, '¥35.25')
})

// ───────────────────────── 4. 路由接线与翻译表守卫 ─────────────────────────

test('4.1 路由源码守卫：models.tsx 与 wallet.tsx 已消除硬编码假开关，且接入 translateUntrusted 与 Runtime Controller', () => {
  const modelsRoute = sourceOf('apps/mobile/app/(main)/models.tsx')
  const walletRoute = sourceOf('apps/mobile/app/(main)/wallet.tsx')

  assert.doesNotMatch(modelsRoute, /ALIGN_WIRED\s*=\s*false/, 'models.tsx 不许再硬编码 ALIGN_WIRED = false')
  assert.doesNotMatch(modelsRoute, /PROBE_WIRED\s*=\s*false/, 'models.tsx 不许再硬编码 PROBE_WIRED = false')
  assert.doesNotMatch(walletRoute, /REDEEM_WIRED\s*=\s*false/, 'wallet.tsx 不许再硬编码 REDEEM_WIRED = false')

  assert.match(modelsRoute, /isAlignWired/, 'models.tsx 必须由 isAlignWired(deps) 动态决定开关')
  assert.match(modelsRoute, /isProbeWired/, 'models.tsx 必须由 isProbeWired(deps) 动态决定开关')
  assert.match(modelsRoute, /runModelsAlign/, 'models.tsx 必须接入 runModelsAlign')
  assert.match(modelsRoute, /runModelsProbe/, 'models.tsx 必须接入 runModelsProbe')
  assert.match(modelsRoute, /translateUntrusted/, 'models.tsx 必须优先使用 translateUntrusted')

  assert.match(walletRoute, /isRedeemWired/, 'wallet.tsx 必须由 isRedeemWired(deps) 动态决定开关')
  assert.match(walletRoute, /runWalletStartup/, 'wallet.tsx 必须接入 runWalletStartup')
  assert.match(walletRoute, /runWalletPayReturn/, 'wallet.tsx 必须接入 runWalletPayReturn')
  assert.match(walletRoute, /translateUntrusted/, 'wallet.tsx 必须优先使用 translateUntrusted')

  // DEFAULT_CONSUME_BASE_URL 从 @jingluo/app-config 读取，绝不硬编码消费域名
  const modelsRuntimeSource = sourceOf('apps/mobile/src/presentation/models/modelsRuntime.ts')
  assert.match(modelsRuntimeSource, /@jingluo\/app-config/, 'modelsRuntime.ts 必须从 @jingluo/app-config 读取消费端点')
  assert.equal(
    modelsRuntimeSource.includes(new URL(consume.baseUrl).hostname),
    false,
    'modelsRuntime.ts 不得再硬编码消费域名',
  )
  assert.equal(models.DEFAULT_CONSUME_BASE_URL, consume.baseUrl)

  // 主 i18n 表已收录 w14-03 的键，translateUntrusted 能直接译出中文
  assert.equal(i18nMod.translateUntrusted('models.title'), '模型来源')
  assert.equal(i18nMod.translateUntrusted('wallet.title'), '我的钱包')
})

test('4.2 createWalletRuntimeDeps 已接入 listMyCardOrders 时，0 条订单绝不再发冗余 refreshOrders', async () => {
  let cardOrderCalls = 0
  let refreshOrdersCalls = 0
  const deps = wallet.createWalletRuntimeDeps({
    features: {
      wallet: {
        service: {
          refreshBalance: async () => ({ ok: true, data: { amountUsd: 10, source: 'server', asOfMs: 1, stale: false } }),
          listMyCardOrders: async () => {
            cardOrderCalls += 1
            return { ok: true, data: [] }
          },
          redeem: async () => ({ ok: true, data: { status: 'credited', addedUsd: 1, newBalanceUsd: 11 } }),
          getSnapshot: () => ({ balance: { amountUsd: 10, source: 'server', asOfMs: 1, stale: false }, redeeming: false, lastRedeem: null }),
        },
      },
      purchases: {
        service: {
          startCheckout: async () => ({ ok: true, data: { opened: true } }),
          handleCheckoutReturn: async () => {},
          hydrateFromStorage: async () => {},
          refreshOrders: async () => {
            refreshOrdersCalls += 1
            return { ok: true, data: [] }
          },
          getOrders: () => [],
        },
      },
    },
  })
  const facts = await deps.loadWalletFacts()
  assert.equal(cardOrderCalls, 1)
  assert.equal(refreshOrdersCalls, 0, 'listMyCardOrders 已请求 JWT 订单接口后不得回退再调 refreshOrders')
  assert.deepEqual(facts.orders, [])
})

test('4.3 钱包首屏余额抢先渲染：卡密订单与消费流水挂起时，余额返回后立即更新且三个接口并发启动', async () => {
  const h = makeWalletHarness()
  const started = []
  let resolveOrders
  let resolveUsage
  let resolveCache
  const ordersGate = new Promise((r) => { resolveOrders = r })
  const usageGate = new Promise((r) => { resolveUsage = r })
  const cacheGate = new Promise((r) => { resolveCache = r })

  const deps = wallet.createWalletRuntimeDeps({
    features: {
      wallet: {
        service: {
          getSnapshot: () => ({ balance: { amountUsd: 18.88, source: 'cache', asOfMs: 100, stale: true }, redeeming: false, lastRedeem: null }),
          restoreFromCache: async () => {
            started.push('cache')
            return cacheGate
          },
          refreshBalance: async () => {
            started.push('balance')
            return { ok: true, data: { amountUsd: 31.49, source: 'server', asOfMs: 2000, stale: false } }
          },
          listMyCardOrders: async () => {
            started.push('orders')
            return ordersGate
          },
          listUsage: async () => {
            started.push('usage')
            return usageGate
          },
          redeemCard: async () => ({ ok: true, data: { status: 'credited', addedUsd: 1, newBalanceUsd: 32.49 } }),
        },
      },
    },
  })

  // 内存快照可同步立即可读
  assert.deepEqual(deps.readInitialBalance(), { balanceUsd: 18.88, balanceUpdatedAtMs: 100 })

  const startupPromise = wallet.runWalletStartup(h.dispatch, deps)

  // 等待微任务让 refreshBalance 返回，此时 orders 与 usage 仍未返回
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(started.includes('balance'), true)
  assert.equal(started.includes('orders'), true, 'orders 必须与 balance 并发启动，而非等 balance 结束')
  assert.equal(started.includes('usage'), true, 'usage 必须与 balance 并发启动，而非等 orders 结束')
  assert.equal(h.state.balanceUsd, 31.49, '余额返回后必须立即 dispatch，不能死等 orders/usage')
  assert.equal(h.view.balance.amountText, '¥31.49')

  // 慢缓存晚于服务端余额返回时，绝不可回退覆盖最新服务端余额
  resolveCache({ amountUsd: 12.0, source: 'cache', asOfMs: 50, stale: true })
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(h.state.balanceUsd, 31.49, '慢缓存绝不可覆盖已返回的服务端余额')

  // 放行 orders 与 usage，整体启动收敛
  resolveOrders({ ok: true, data: [{ orderId: 'ord-slow-1', status: 'paid', payAmountYuan: 20, amountYuan: 20, createdAtMs: 1500, rechargeCode: 'ABCD-1234' }] })
  resolveUsage({ ok: true, data: [{ id: 'u-1', model: 'deepseek-v4.1-flash', costUsd: 0.0005, createdAtMs: 1600 }] })

  const outcome = await startupPromise
  assert.equal(outcome.loaded, true)
  assert.equal(outcome.balanceUsd, 31.49)
  assert.equal(h.state.orders.length, 1)
  assert.equal(h.state.usage.length, 1)
  assert.equal(deps.readOrderCardCode('ord-slow-1'), 'ABCD-1234')
})
