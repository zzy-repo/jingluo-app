// [layer: unit | 依赖: 无（纯 Node + 内存 NetworkPort / 假账号服务，无 RN 渲染、无真实网络） | 耗时: <3s]
//
// Issue #200：登录之后进「模型来源」，内置渠道不会自己变成可用 —— 用户必须手动点一下
// 「领取 key / 内置服务」行，否则一直显示「未配置」。基准（`92b87a24:AccountConsumePage.tsx:393-428`）
// 是登录后**自动领取并选中**内置渠道，一个按钮都不用点。
//
// 断点（本用例逐段证明）：
//   · 段①（启动对齐）没断：`planAlign({trigger:'startup', signedIn, hasLocalKey:false, …})` 就是 `issue`，
//     它会把托管 Key 取回来 —— 但它**只落 Key，从不写「当前来源」**（那件事在 `selectBuiltinRow` 里）；
//   · 段②（行即动作 `onBuiltinRow`）是把「选中」绑在**用户点开内置行**上的 —— 这正是与基准的偏差；
//   · 段③（登录后自动继续）只覆盖「未登录点过内置行」的那条 #161 路径，冷启动已登录不经过它。
// 缺的那一步就是：Key 对齐好了之后**自动把内置设成当前来源**（`runModelsAutoSelectBuiltin`，零网络），
// 以及冷启动时账号快照晚一步才变 `signedIn` 时补一次 `login-success` 对齐。
//
// 四个场景的验收口径（与 issue 一致）：
//   1. 已登录冷启动 → 自动领完并选中，只有一次 `GET /api/v1/keys`；
//   2. 未登录进页 → 点内置行（不发请求）→ 登录 → 自动接着领（#161 不回退）；
//   3. 本地已有 Key → 不重复领取、零请求，但仍然自动选中；
//   4. 未登录且无动作 → 一次请求都不发。
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const modelsVm = await loadTsModule('apps/mobile/src/presentation/models/modelsViewModel.ts')
const modelsRuntime = await loadTsModule('apps/mobile/src/presentation/models/modelsRuntime.ts')
const models = { ...modelsVm, ...modelsRuntime }

const ACCESS_TOKEN = 'access-token-200'
const MANAGED_SECRET = 'sk-managed-0123456789abcdef'
const LOCAL_SECRET = 'sk-local-existing-0123456789'

/**
 * 生产容器形状（照 `productionAssembly.ts:2478-2492`）：`ports.features.accounts` 逐成员转发五项
 * （`service` / `gateway` / `transport` / `sessionProvider` / `store`，没有 `readAccessToken`），
 * `ports.network` 是完整 `NetworkPort`。`service.getSnapshot()` 的登录态可随时改，
 * 用来演「冷启动那一拍还没恢复会话」。
 */
const makeHarness = ({ signedIn = false, modelKey = null, savedSelection = null } = {}) => {
  const calls = []
  const saved = []
  let snapshot = {
    phase: signedIn ? 'signedIn' : 'signedOut',
    identity: signedIn ? { accountId: 'acc-200', email: 'a@b.c', displayName: 'a' } : null,
    modelKey: { ownerAccountId: signedIn ? 'acc-200' : null, key: modelKey },
    token: null,
    epoch: 1,
    lastError: null,
  }
  const service = {
    getSnapshot: () => snapshot,
    setModelKey: async () => ({ ok: true }),
  }
  const network = {
    fetchStream: async () => {
      throw new Error('INVARIANT: 托管 Key 链路不应走流式传输')
    },
    fetchJson: async (request) => {
      calls.push(request)
      return { status: 200, headers: {}, data: { key: MANAGED_SECRET } }
    },
  }
  const container = {
    features: { accounts: { service } },
    ports: {
      network,
      features: {
        accounts: {
          service,
          gateway: {},
          transport: {},
          sessionProvider: { getAccessToken: () => ACCESS_TOKEN },
          store: { writeModelKey: async () => {} },
        },
      },
    },
  }
  const deps = models.createModelsRuntimeDeps(container, {
    saveSource: async (input) => {
      saved.push(input)
      return { ok: true }
    },
    readSelection: async () => savedSelection,
  })

  let state = models.createModelsState()
  const dispatch = (event) => {
    state = models.reduceModels(state, event)
  }
  return {
    calls,
    saved,
    deps,
    dispatch,
    get state() {
      return state
    },
    /** 模拟账号服务恢复会话：快照翻成 signedIn（冷启动晚一步的那一拍） */
    signIn() {
      snapshot = {
        ...snapshot,
        phase: 'signedIn',
        identity: { accountId: 'acc-200', email: 'a@b.c', displayName: 'a' },
      }
    },
  }
}

/** 路由层的等效调用顺序：先读已保存的选择，再启动对齐 */
const bootRoute = async (h) => {
  await models.runModelsHydrate(h.dispatch, h.deps)
  return models.runModelsAlign(h.state, h.dispatch, h.deps, 'startup')
}

const autoSelect = (h, signedIn) =>
  models.runModelsAutoSelectBuiltin(h.state, h.dispatch, h.deps, {
    signedIn,
    hydrated: h.state.hydrated,
  })

test('#200-1 已登录冷启动：自动领完并选中内置，只发一次 GET /api/v1/keys', async () => {
  models.resetPendingBuiltinClaim()
  const h = makeHarness({ signedIn: true })

  const align = await bootRoute(h)
  assert.equal(align.plan.kind, 'issue', '启动对齐的计划必须是「远程下发」，不能是 skip/aligned')
  assert.equal(align.aligned, true)
  assert.equal(h.calls.length, 1, '领取只发一次请求')

  const auto = await autoSelect(h, true)
  assert.equal(auto.kind, 'selected')
  assert.equal(h.state.accordion.activeRow, 'builtin', '内置服务成为当前来源（行上打 ✓，不显示「未配置」）')
  assert.equal(h.saved.length, 1)
  assert.equal(h.saved[0].sourceId, 'builtin')
  assert.equal(h.calls.length, 1, '「选中」不发请求：不会为了选中再领一次')
  assert.equal(
    JSON.stringify(h.state).includes(MANAGED_SECRET),
    false,
    '明文 Key 不得进入 ViewModel state',
  )
})

test('#200-2 未登录进页 → 点内置行不发请求 → 登录后自动接着领（#161 不回退）', async () => {
  models.resetPendingBuiltinClaim()
  const h = makeHarness({ signedIn: false })

  const align = await bootRoute(h)
  assert.equal(align.plan.kind, 'skip')
  assert.equal(h.calls.length, 0, '未登录：一次请求都不发')

  const skipped = await autoSelect(h, false)
  assert.equal(skipped.kind, 'skipped')
  assert.equal(skipped.reason, 'signed-out')
  assert.equal(h.state.accordion.activeRow, null, '未登录不得把内置设成当前来源')

  // 用户点了内置行（未登录 → 只记待办 + need-login，零请求）
  const first = await models.runBuiltinClaim(h.dispatch, h.deps, { signedIn: false })
  assert.equal(first.kind, 'need-login')
  assert.equal(h.calls.length, 0)
  assert.equal(models.hasPendingBuiltinClaim(), true)

  // 登录成功、回到本页：#161 的「自动继续」那条路接着领
  h.signIn()
  assert.equal(models.takePendingBuiltinClaim(), true)
  const second = await models.runBuiltinClaim(h.dispatch, h.deps, { signedIn: true })
  assert.equal(second.kind, 'claimed')
  assert.equal(h.state.accordion.activeRow, 'builtin')
  assert.equal(h.calls.length, 1, '整条路径只领一次')

  // 自动选中这一步此时无事可做（已经选中），但绝不能因此再写一次选择
  const after = await autoSelect(h, true)
  assert.equal(after.kind, 'skipped')
  assert.equal(after.reason, 'already-selected')
  assert.equal(h.saved.length, 1)
  assert.equal(h.calls.length, 1)
})

test('#200-3 本地已有 Key：不重复领取、零请求，但仍然自动选中内置', async () => {
  models.resetPendingBuiltinClaim()
  const h = makeHarness({ signedIn: true, modelKey: LOCAL_SECRET })

  const align = await bootRoute(h)
  assert.equal(align.plan.kind, 'aligned', '本地已有 Key + 下发标记 → 不重复领取')
  assert.equal(align.attempts, 0)
  assert.equal(h.calls.length, 0, '不重复发请求')

  const auto = await autoSelect(h, true)
  assert.equal(auto.kind, 'selected')
  assert.equal(h.state.accordion.activeRow, 'builtin')
  assert.equal(h.saved.length, 1)
  assert.equal(h.calls.length, 0)
})

test('#200-4 未登录且无动作：一次请求都不发，也不改当前来源', async () => {
  models.resetPendingBuiltinClaim()
  const h = makeHarness({ signedIn: false })

  await bootRoute(h)
  const auto = await autoSelect(h, false)

  assert.equal(auto.kind, 'skipped')
  assert.equal(auto.reason, 'signed-out')
  assert.equal(h.calls.length, 0)
  assert.equal(h.saved.length, 0)
  assert.equal(h.state.accordion.activeRow, null)
})

test('#200-5 用户已保存过第三方来源：自动选中必须让开，不覆盖', async () => {
  models.resetPendingBuiltinClaim()
  const h = makeHarness({
    signedIn: true,
    savedSelection: { sourceId: 'thirdparty', baseUrl: 'https://api.example.com/v1', model: 'gpt-4o' },
  })

  await bootRoute(h)
  assert.equal(h.state.accordion.activeRow, 'thirdparty', 'hydrate 把已保存的选择读了回来')

  const auto = await autoSelect(h, true)
  assert.equal(auto.kind, 'skipped')
  assert.equal(auto.reason, 'already-selected')
  assert.equal(h.saved.length, 0, '绝不覆盖用户自己存的来源')
  assert.equal(h.state.accordion.activeRow, 'thirdparty')
})

test('#200-6 选择还没读回来之前不许自动选中（防覆盖）', async () => {
  models.resetPendingBuiltinClaim()
  const h = makeHarness({ signedIn: true })

  // 故意不跑 hydrate：`hydrated` 还是 false，`activeRow` 还是 null
  const align = await models.runModelsAlign(h.state, h.dispatch, h.deps, 'startup')
  assert.equal(align.aligned, true)

  const auto = await autoSelect(h, true)
  assert.equal(auto.kind, 'skipped')
  assert.equal(auto.reason, 'not-hydrated')
  assert.equal(h.state.accordion.activeRow, null)
  assert.equal(h.saved.length, 0)
})

test('#200-7 登录态翻正：没有 #161 待办才补对齐，有待办让给那条路（不重复领取）', async () => {
  models.resetPendingBuiltinClaim()

  // a) 挂载即登录 → 不重复对齐（启动对齐已经跑过）
  assert.deepEqual(
    models.planLoginAlign({ signedIn: true, wasSignedIn: true, claimPhase: 'idle', claimPending: false }),
    { kind: 'skip', reason: 'already-signed-in' },
  )
  // b) 未登录 → 不对齐
  assert.deepEqual(
    models.planLoginAlign({ signedIn: false, wasSignedIn: false, claimPhase: 'idle', claimPending: false }),
    { kind: 'skip', reason: 'signed-out' },
  )
  // c) #161 待办还在（用户点过内置行才被送去登录）→ 让给 claim 那条路，别打第二次
  assert.deepEqual(
    models.planLoginAlign({ signedIn: true, wasSignedIn: false, claimPhase: 'need-login', claimPending: false }),
    { kind: 'skip', reason: 'claim-pending' },
  )
  assert.deepEqual(
    models.planLoginAlign({ signedIn: true, wasSignedIn: false, claimPhase: 'idle', claimPending: true }),
    { kind: 'skip', reason: 'claim-pending' },
  )
  // d) 冷启动会话晚一步恢复（false → true，且没有待办）→ 补一次对齐，内置随即自动可用
  assert.deepEqual(
    models.planLoginAlign({ signedIn: true, wasSignedIn: false, claimPhase: 'idle', claimPending: false }),
    { kind: 'align' },
  )
})
