// [layer: unit | 依赖: 无（纯 Node，零浏览器、零网络、零设备） | 耗时: <5s]
//
// #130 · 注册是否落会话：`signUp(input, { autoSignIn:false })`（#133 仲裁口径）
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/w14-06-register-commit.test.mjs
//
// 这条口径的**生产实现**是 `apps/mobile/src/presentation/accounts/accountSession.ts` 的 `signUp`
// （注册成功 → 立刻 `logout()`），底下的服务是 `@jingluo/account` 的 `createAccountsService`。
// 旧版本测的是已退役的 `src/features/accounts` 里内置的 `register(…, {autoSignIn:false})`，
// 那份实现已随老 Web 壳删除；本用例改测生产真正走的这条路径。
//
//   [1] `{ autoSignIn:false }` → 注册成功，**最终**没有会话：快照停未登录、store 里没有留下该账号
//   [2] **对照组**：只把开关拿掉 → **必须**留下会话（证明 [1] 不是恒真断言，也证明默认值是「建会话」）
//   [3] 负向：网关失败 → `ok:false`，从头到尾不写会话
//
// 与旧实现的**一处真实差异**（不掩盖）：旧实现「一次都不写 store」；新实现是「先落一次再立刻丢掉」。
// 所以 [1] 断言的是**终态**（identity 为空、store 里已无该账号），不再断言「写入次数为 0」。
import test from 'node:test'
import assert from 'node:assert/strict'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const { createAccountsService } = await loadTsModule('packages/account/src/index.ts')
const { createAccountSession } = await loadTsModule('apps/mobile/src/presentation/accounts/accountSession.ts')

const IDENTITY = { accountId: 'acc-1', email: 'new@example.com' }
const TOKENS = {
  accessToken: 'access-token',
  refreshToken: 'refresh-token',
  expiresAt: 1_900_000_000_000,
  token: 'access-token',
  identity: IDENTITY,
}

const makeDeps = (registerOutcome) => {
  const writes = []
  const drops = []
  const persisted = new Map()
  return {
    writes,
    drops,
    persisted,
    store: {
      readSession: async (id) => persisted.get(id) ?? null,
      writeSession: async (session) => {
        writes.push(session)
        persisted.set(session.identity.accountId, session)
      },
      dropSession: async (id) => {
        drops.push(id)
        persisted.delete(id)
      },
      readModelKey: async () => null,
      writeModelKey: async () => undefined,
      listAccountIds: async () => [...persisted.keys()],
    },
    cache: { clearAccount: async () => 0, clearAll: async () => 0 },
    gateway: {
      login: async () => ({ kind: 'ok', value: TOKENS }),
      loginTwoFactor: async () => ({ kind: 'ok', value: TOKENS }),
      register: async () => registerOutcome,
      refresh: async () => ({ kind: 'ok', value: TOKENS }),
      revokeAllSessions: async () => ({ kind: 'ok', value: undefined }),
    },
  }
}

const build = (registerOutcome) => {
  const deps = makeDeps(registerOutcome)
  const accounts = createAccountsService({ gateway: deps.gateway, store: deps.store, cache: deps.cache })
  const session = createAccountSession({ accounts, nowMs: () => 0 })
  return { deps, accounts, session }
}

const INPUT = { email: 'new@example.com', password: 'secret-123', verifyCode: '654321' }

test('[1] signUp({autoSignIn:false})：成功但终态没有会话', async () => {
  const { deps, accounts, session } = build({ kind: 'ok', value: TOKENS })
  const outcome = await session.signUp(INPUT, { autoSignIn: false })

  assert.equal(outcome.result.ok, true, '注册本身要成功')
  assert.equal(accounts.getSnapshot().identity, null, '快照里不许有身份（注册不建会话）')
  assert.equal(accounts.getSnapshot().phase, 'signedOut', '状态机停在未登录')
  assert.equal(deps.persisted.size, 0, 'store 里终态不许留下该账号的会话')
})

test('[2] 默认 signUp() 必须建会话（对照组）', async () => {
  const { deps, accounts, session } = build({ kind: 'ok', value: TOKENS })
  const outcome = await session.signUp(INPUT)

  assert.equal(outcome.result.ok, true, '注册成功')
  assert.equal(deps.writes.length, 1, '不传 autoSignIn:false 就必须写一次会话（默认值不许被改）')
  assert.equal(deps.persisted.has(IDENTITY.accountId), true, '默认路径终态要留下会话')
  assert.deepEqual(accounts.getSnapshot().identity, IDENTITY, '默认路径要进登录态')
})

test('[3] 网关失败：ok:false 且从头到尾不写会话', async () => {
  const { deps, session } = build({ kind: 'failed', error: { kind: 'badResponse', i18nKey: 'consumeErrBadRequest' } })
  const outcome = await session.signUp(INPUT, { autoSignIn: false })

  assert.equal(outcome.result.ok, false, '失败就是失败')
  assert.deepEqual(deps.writes, [], '失败更不许写会话')
})
