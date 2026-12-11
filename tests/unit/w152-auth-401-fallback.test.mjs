// [layer: unit | 依赖: 无（纯 Node，零浏览器） | 耗时: <1s]
//
// Issue #152：**会话索引存在、但 token 服务端不认** 时必须回落未登录，而不是把坏会话当成已登录。
//
// 用例分两组，缺一不可：
//   负向（坏的必须降级）：格式合法 + `expiresAtMs` 未到 + 服务端 401 → `expired`，本地会话被清掉；
//   控制组（好的不许被误降）：服务端 200 → `restored` 且**不**清会话；断网（transient）→ 也不清。
// 只验前者的话，把降级写成「永远降级」也能过 —— 那等于一次断网清掉所有登录态。
//
//   node tests/unit/w152-auth-401-fallback.test.mjs
import { installTsResolve } from '../helpers/dom-env.mjs'

// 与打包器一致：源码内部用 .js 说明符指向 .ts 文件（installTsResolve 里的第 4 步）。
// `@jingluo/contracts/<名字>` 直接指向 packages/contracts/src/<名字>.ts —— 目标随名字变，
// 静态 stubs 表达不了，用 onResolve；返回 undefined 表示不管，放行给后面的 .js→.ts 与 Node。
installTsResolve({
  onResolve: (specifier) => {
    const contracts = /^@jingluo\/contracts\/([A-Za-z0-9_-]+)$/.exec(specifier)
    if (!contracts) return undefined
    return {
      url: new URL(`../../packages/contracts/src/${contracts[1]}.ts`, import.meta.url).href,
      shortCircuit: true,
    }
  },
})

const { restoreAccountSession } = await import(
  '../../apps/mobile/src/presentation/accounts/sessionRestore.ts'
)
// 被测服务的**真源**：`7027bd2e refactor(mobile)` 起 `sessionRestore.ts` 的 `SessionRestoreService`
// 面要求 `restoreLastSession()` + `sessionProvider.refreshOnce()`，这两样只存在于 `@jingluo/account`
// （`packages/account/src/service.ts:413` / `:322`），生产装配也是它
// （`apps/mobile/src/shell/adapters/accounts.ts:9-24` 从 `@jingluo/account` 取 `createAccountsService`）。
// 本用例原先从旧 F05 副本 `src/features/accounts/index.ts` 造服务 —— 那份没有 `restoreLastSession`
// 也没有 `sessionProvider`，`restoreAccountSession` 一调就抛、被自己的 try/catch 兜成 `{status:'none'}`，
// 于是 8 个场景全都被当成「没有可恢复会话」。这里换成生产真源（相对路径，避开 node_modules 软链）。
const { createAccountsService } = await import('../../packages/account/src/index.ts')

const failures = []
let checks = 0

const eq = (actual, expected, label) => {
  checks += 1
  if (actual !== expected) {
    failures.push(`${label}\n  实际: ${JSON.stringify(actual)}\n  期望: ${JSON.stringify(expected)}`)
  }
}

const ok = (condition, label, detail = '') => {
  checks += 1
  if (!condition) {
    failures.push(`${label}${detail === '' ? '' : `\n  ${detail}`}`)
  }
}

const NOW = 1_800_000_000_000

/** 内存会话存储：记录 drop 调用，便于断言「坏会话真的被清掉了」 */
const createMemoryStore = (initial) => {
  const sessions = new Map(Object.entries(initial ?? {}))
  const dropped = []
  return {
    sessions,
    dropped,
    listAccountIds: async () => [...sessions.keys()],
    readSession: async (accountId) => sessions.get(accountId) ?? null,
    writeSession: async (session) => {
      sessions.set(session.identity.accountId, session)
    },
    dropSession: async (accountId) => {
      dropped.push(accountId)
      sessions.delete(accountId)
    },
    readModelKey: async () => null,
    writeModelKey: async () => undefined,
  }
}

const session = (accountId, { accessToken = 'token-a', refreshToken = null, expiresAtMs = NOW + 86_400_000 } = {}) => ({
  identity: { accountId, email: `${accountId}@qq.com`, displayName: 'Tester' },
  token: { accessToken, refreshToken, expiresAtMs },
})

/** 网关：只实现恢复流程会碰到的 refresh；其余方法不该被调用，调到就抛错 */
const createGateway = (refresh) => ({
  login: async () => {
    throw new Error('恢复流程不该调 login')
  },
  register: async () => {
    throw new Error('恢复流程不该调 register')
  },
  refresh: async (...args) => refresh(...args),
  bind: async () => {
    throw new Error('恢复流程不该调 bind')
  },
})

const makeService = (store, gateway) =>
  createAccountsService({
    gateway,
    store,
    cache: { clearAccount: async () => 0, clearAll: async () => 0 },
  })

const refreshRejected = async () => ({
  kind: 'failed',
  error: { kind: 'noSession', message: '登录状态已失效，请重新登录', status: 401 },
})
const refreshTransient = async () => ({ kind: 'failed', error: { kind: 'network', message: '断网' } })
const refreshOk = async () => ({
  kind: 'ok',
  value: {
    identity: { accountId: 't1', email: 't1@qq.com', displayName: 'Tester' },
    accessToken: 'token-fresh',
    refreshToken: 'refresh-2',
    expiresAtMs: NOW + 3_600_000,
  },
})

// ── 场景 1（负向）：格式合法但服务端拒绝 ───────────────────────────────────────
{
  const store = createMemoryStore({ t1: session('t1') })
  const service = makeService(store, createGateway(refreshRejected))
  let verifyCalls = 0
  const outcome = await restoreAccountSession({
    service,
    store,
    nowMs: () => NOW,
    verify: async () => {
      verifyCalls += 1
      return { kind: 'rejected' }
    },
  })
  eq(outcome.status, 'expired', '场景 1：服务端拒绝 → expired（未登录），不是「restored」')
  eq(outcome.reason, 'server-rejected', '场景 1：expired 的来路是服务端拒绝')
  eq(verifyCalls, 1, '场景 1：只问服务端一次')
  eq(service.getSnapshot().phase, 'signedOut', '场景 1：状态机转未登录')
  eq(service.getSnapshot().identity, null, '场景 1：快照里不留任何身份')
  eq(store.sessions.has('t1'), false, '场景 1：本地会话槽被清掉（jingluo.auth.session.t1）')
  ok(store.dropped.includes('t1'), '场景 1：dropSession 被调用过（索引项随之剔除）')
}

// ── 场景 2（控制组）：服务端认可 → 一切照常，不许被误降级 ────────────────────
{
  const store = createMemoryStore({ t1: session('t1') })
  const service = makeService(store, createGateway(refreshRejected))
  const outcome = await restoreAccountSession({
    service,
    store,
    nowMs: () => NOW,
    verify: async () => ({ kind: 'accepted' }),
  })
  eq(outcome.status, 'restored', '场景 2（控制组）：服务端认可 → 保持登录')
  eq(outcome.verified, true, '场景 2（控制组）：明确标记「验过」')
  eq(service.getSnapshot().identity?.accountId, 't1', '场景 2（控制组）：身份还在')
  eq(store.sessions.has('t1'), true, '场景 2（控制组）：会话槽没被清')
  eq(store.dropped.length, 0, '场景 2（控制组）：一次 dropSession 都没发生')
}

// ── 场景 3（控制组）：断网 / 5xx → 不降级 ───────────────────────────────────
{
  const store = createMemoryStore({ t1: session('t1') })
  const service = makeService(store, createGateway(refreshRejected))
  const outcome = await restoreAccountSession({
    service,
    store,
    nowMs: () => NOW,
    verify: async () => ({ kind: 'transient' }),
  })
  eq(outcome.status, 'restored', '场景 3（控制组）：没问到服务端 → 不掉登录')
  eq(outcome.verified, false, '场景 3（控制组）：如实标记「没验过」')
  eq(store.sessions.has('t1'), true, '场景 3（控制组）：断网不清会话')
}

// ── 场景 3b：验证端口自己抛错 → 按「没问到」处理，不许清算 ──────────────────
{
  const store = createMemoryStore({ t1: session('t1') })
  const service = makeService(store, createGateway(refreshRejected))
  const outcome = await restoreAccountSession({
    service,
    store,
    nowMs: () => NOW,
    verify: async () => {
      throw new Error('读取用户资料时异常')
    },
  })
  eq(outcome.status, 'restored', '场景 3b：验证抛错 → 仍按「没问到」处理（不降级）')
  eq(store.sessions.has('t1'), true, '场景 3b：抛错不清会话（异常不是拒绝）')
}

// ── 场景 4：本地已过期 → 既有行为不得回归 ───────────────────────────────────
{
  const store = createMemoryStore({ t1: session('t1', { expiresAtMs: NOW - 60_000 }) })
  const service = makeService(store, createGateway(refreshOk))
  let verifyCalls = 0
  const outcome = await restoreAccountSession({
    service,
    store,
    nowMs: () => NOW,
    verify: async () => {
      verifyCalls += 1
      return { kind: 'accepted' }
    },
  })
  eq(outcome.status, 'expired', '场景 4：本地过期且没有 refresh token → expired')
  eq(outcome.reason, 'local-expired', '场景 4：来路是本地时间')
  eq(verifyCalls, 0, '场景 4：本地就判定过期时不必再问服务端')
  eq(store.sessions.has('t1'), false, '场景 4：会话被清（既有行为）')
}

// ── 场景 5：刷新成功但服务端仍拒（刷新令牌有效、访问令牌被吊销）────────────
{
  const store = createMemoryStore({
    t1: session('t1', { expiresAtMs: NOW - 60_000, refreshToken: 'refresh-1' }),
  })
  const service = makeService(store, createGateway(refreshOk))
  const outcome = await restoreAccountSession({
    service,
    store,
    nowMs: () => NOW,
    verify: async () => ({ kind: 'rejected' }),
  })
  eq(outcome.status, 'expired', '场景 5：刷新后仍被服务端拒 → expired')
  eq(outcome.reason, 'server-rejected', '场景 5：来路是服务端拒绝')
  eq(store.sessions.has('t1'), false, '场景 5：会话被清')
}

// ── 场景 6：刷新暂时性失败 → 带旧 token 进应用（既有行为不得回归）───────────
{
  const store = createMemoryStore({
    t1: session('t1', { expiresAtMs: NOW - 60_000, refreshToken: 'refresh-1' }),
  })
  const service = makeService(store, createGateway(refreshTransient))
  const outcome = await restoreAccountSession({ service, store, nowMs: () => NOW })
  eq(outcome.status, 'restored', '场景 6：刷新断网 → 仍算 restored')
  eq(outcome.stale, true, '场景 6：如实标 stale')
  eq(store.sessions.has('t1'), true, '场景 6：断网不清会话')
}

// ── 场景 7：没接验证端口 = 既有行为（只做本地判定）───────────────────────────
{
  const store = createMemoryStore({ t1: session('t1') })
  const service = makeService(store, createGateway(refreshRejected))
  const outcome = await restoreAccountSession({ service, store, nowMs: () => NOW })
  eq(outcome.status, 'restored', '场景 7：未接验证端口 → 保持既有行为')
  eq(outcome.verified, false, '场景 7：没验过就不许自称验过')
}

// ── 场景 8：索引里是悬挂项（会话槽已空）→ 未登录，不抛异常 ─────────────────
{
  const store = createMemoryStore({})
  store.listAccountIds = async () => ['gone']
  const service = makeService(store, createGateway(refreshRejected))
  const outcome = await restoreAccountSession({
    service,
    store,
    nowMs: () => NOW,
    verify: async () => ({ kind: 'rejected' }),
  })
  eq(outcome.status, 'none', '场景 8：悬挂索引 → none（未登录）')
  eq(service.getSnapshot().phase, 'signedOut', '场景 8：状态机未登录')
}

if (failures.length > 0) {
  console.error(`\n✗ w152-auth-401-fallback：${failures.length}/${checks} 项不符\n`)
  for (const failure of failures) {
    console.error(`- ${failure}`)
  }
  process.exit(1)
}

console.log(`✓ w152-auth-401-fallback：${checks} 项全部通过`)
