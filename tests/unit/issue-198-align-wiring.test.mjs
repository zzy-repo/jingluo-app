// [layer: unit | 依赖: 无（纯 Node + 内存 NetworkPort / 假账号服务，无 RN 渲染、无真实网络） | 耗时: <3s]
//
// Issue #198：登录后在「模型来源」里，内置服务的托管 Key 永远领不到，行内恒报
// `领取失败：align-unwired`。
//
// 根因（候选 C 的一个变体，**不是时序**）：`createModelsRuntimeDeps` 取令牌读口时读的是
// `container.ports.features.accounts.readAccessToken`，但生产装配的端口面上**没有这一格** ——
// `apps/mobile/src/shell/adapters/productionAssembly.ts:2478-2492` 逐成员转发五项
// （`service` / `gateway` / `transport` / `sessionProvider` / `store`），刻意不铺整个适配器对象
// （见 `apps/mobile/src/shell/featurePorts.ts:73-100` 的 `FeaturePorts.accounts` 头注）；
// `readAccessToken` 只挂在适配器对象上（`apps/mobile/src/shell/adapters/accounts.ts:374`），
// 而它自己也只是 `sessionProvider.getAccessToken()` 的转发。于是三元判定恒落在 `undefined`
// 那一支，`issueManagedKey` 从来不会被装配出来。
//
// 本用例按**生产装配的真实形状**造容器（`features.accounts` 只给那五项，**故意不给**
// `readAccessToken`），三种形态分别断言 wired / unwired，并要求接线后真的把令牌带进
// `Authorization` 头、明文只进安全存储。它能挡住「为了让界面好看去放宽 `isAlignWired`」这类改法：
// 缺端口的那两种形态必须仍然判未接线、且一次请求都不发。
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const modelsVm = await loadTsModule('apps/mobile/src/presentation/models/modelsViewModel.ts')
const modelsRuntime = await loadTsModule('apps/mobile/src/presentation/models/modelsRuntime.ts')
const models = { ...modelsVm, ...modelsRuntime }

const ACCESS_TOKEN = 'access-token-198'
const MANAGED_SECRET = 'sk-managed-0123456789abcdef'

/** 内存 `NetworkPort`：记下每次请求；`GET /api/v1/keys` 回一把现成的托管 Key */
const makeNetwork = (calls) => ({
  fetchStream: async () => {
    throw new Error('INVARIANT: 托管 Key 对齐链路不应走流式传输')
  },
  fetchJson: async (request) => {
    calls.push(request)
    return { status: 200, headers: {}, data: { key: MANAGED_SECRET } }
  },
})

/**
 * 生产容器形状（照 `productionAssembly.ts:2478-2492` + `composeRoot.ts:134-182`）：
 *   · `ports.features.accounts` = `{ service, gateway, transport, sessionProvider, store }`
 *     —— **没有** `readAccessToken`（这正是 #198 的根因）
 *   · `ports.network` 是完整 `NetworkPort`（`fetchStream` + `fetchJson`）
 *   · `features.accounts.service` 是账号服务（登录快照 + 托管 Key 写口）
 *
 * 三个用例只在这三处做增删：整份 / 去掉 network / 去掉令牌读口。
 */
const makeContainer = ({ network = true, token = true } = {}) => {
  const calls = []
  const written = []
  const service = {
    getSnapshot: () => ({
      phase: 'signedIn',
      identity: { accountId: 'acc-198' },
      modelKey: { key: null },
    }),
    setModelKey: async (key) => {
      written.push(key)
    },
  }
  const accountsPort = {
    service,
    gateway: {},
    transport: {},
    ...(token ? { sessionProvider: { getAccessToken: () => ACCESS_TOKEN } } : {}),
    store: { writeModelKey: async () => {} },
  }
  return {
    calls,
    written,
    container: {
      features: { accounts: { service } },
      ports: {
        ...(network ? { network: makeNetwork(calls) } : {}),
        features: { accounts: accountsPort },
      },
    },
  }
}

/** 真实 reducer 驱动器：收集 dispatch 后的状态演进（与 `w15-03` 同一口径） */
const makeHarness = () => {
  let state = models.createModelsState()
  const events = []
  return {
    get state() {
      return state
    },
    events,
    dispatch: (event) => {
      events.push(event)
      state = models.reduceModels(state, event)
    },
  }
}

test('#198-A 生产装配形状（ports.features.accounts 五项、无 readAccessToken）必须判「已接线」', () => {
  const { container } = makeContainer()
  const deps = models.createModelsRuntimeDeps(container)
  assert.equal(models.isAlignWired(deps), true, '令牌读口应从 sessionProvider.getAccessToken 取到')
})

test('#198-B 缺 network.fetchJson → 判「未接线」', () => {
  const { container } = makeContainer({ network: false })
  const deps = models.createModelsRuntimeDeps(container)
  assert.equal(models.isAlignWired(deps), false)
})

test('#198-C 缺令牌读口（无 sessionProvider.getAccessToken、无 readAccessToken）→ 判「未接线」', () => {
  const { container } = makeContainer({ token: false })
  const deps = models.createModelsRuntimeDeps(container)
  assert.equal(models.isAlignWired(deps), false)
})

test('#198-D 接线后：真发一次 GET /api/v1/keys，带 Authorization: Bearer <令牌>，明文只进安全存储', async () => {
  const { container, calls, written } = makeContainer()
  const deps = models.createModelsRuntimeDeps(container)
  const harness = makeHarness()

  const outcome = await models.runModelsAlign(harness.state, harness.dispatch, deps, 'startup')

  assert.notEqual(outcome.reason, 'align-unwired')
  assert.equal(outcome.aligned, true)
  assert.equal(outcome.attempts, 1)

  // 真发了一次请求，且令牌**从端口面**取到并进了鉴权头（这是 #198 的核心断言）
  assert.equal(calls.length, 1)
  assert.equal(calls[0].method, 'GET')
  assert.match(calls[0].url, /\/api\/v1\/keys$/)
  assert.equal(calls[0].headers.Authorization, `Bearer ${ACCESS_TOKEN}`)

  // 明文 Key 只经 writeSecureKey → 账号服务 setModelKey；ViewModel state 里只有 4 位尾巴
  assert.deepEqual(written, [MANAGED_SECRET])
  assert.equal(
    JSON.stringify(harness.state).includes(MANAGED_SECRET),
    false,
    '明文 Key 不得进入 ViewModel state',
  )
  assert.equal(harness.state.hint.kind, 'aligned', 'ViewModel 落到「已对齐」而不是失败态')
})

test('#198-E align-unwired 只在真缺端口时出现，且此时一次请求都不发', async () => {
  for (const shape of [{ network: false }, { token: false }]) {
    const { container, calls } = makeContainer(shape)
    const deps = models.createModelsRuntimeDeps(container)
    const harness = makeHarness()

    const outcome = await models.runModelsAlign(harness.state, harness.dispatch, deps, 'startup')

    assert.equal(outcome.plan.kind, 'issue', `形态 ${JSON.stringify(shape)} 的计划仍是「要远程下发」`)
    assert.equal(outcome.aligned, false)
    assert.equal(outcome.attempts, 0)
    assert.equal(outcome.reason, 'align-unwired')
    assert.equal(calls.length, 0, '未接线时不许发请求')
  }
})
