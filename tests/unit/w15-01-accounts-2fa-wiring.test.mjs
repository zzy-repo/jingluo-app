// [layer: unit | 依赖: 无（纯 Node，零浏览器、零真实网络） | 耗时: <3s]
//
// W15-01 · 账号 2FA 挑战票据（challenge_token）端到端链路 + 网关扩展面（AuthExtras）与资料页 USD 接线
//
// 运行：
//   node --import ./tests/helpers/injected.mjs --test tests/unit/w15-01-accounts-2fa-wiring.test.mjs
//
// 覆盖：
//   [A1] Sub2ApiAuthGateway.login() 遇到 { two_factor_required: true, challenge_token: 'chal_abc123' }
//        （含 HTTP 200 / 202 / requires_2fa / temp_token / 仅含 challenge_token 无 access_token）
//        时，返回带 challengeToken: 'chal_abc123'、twoFactorRequired: true 与 i18nKey（不含后端 message）的结果。
//   [A2] loginViewModel 收到该结果后 awaitingTwoFactor(state) === true 且能取出 challengeToken，
//        传给 twoFactorViewModel 后提交 /api/v1/auth/login/2fa 请求体里真正带上 temp_token: 'chal_abc123'。
//   [A3] 路由与控制器跳转参数：login.tsx 与 authScreenControllers.ts 在触发 2FA 时把 email 与 challengeToken 一并带去 /two-factor。
//   [B1] createAccountScreenDeps 在容器带有 Sub2ApiAuthGateway（features.accounts.gateway 或 ports.features.accounts.gateway）时，
//        authExtrasMissing(deps) === false，且 extras.sendVerifyCode、extras.loginWithTwoFactor、extras.forgotPassword、
//        extras.resetPassword(token, password, email)、extras.revokeAllSessions、session.signOutAllDevices 全部真实跑通。
//   [B2] 容器仅通过 ports.features.accounts.gateway 提供网关时自动识别；fetchProfile 接入 ProfileScreen / selectProfileView
//        展示邮箱与 balanceUsd（USD 两位小数）。
//   [B3] 负向对照：容器未提供扩展网关或为 null 时 authExtrasMissing(deps) === true，signOutAllDevices 如实返回 remoteRevoked === false。
//   [B4] loginWithTwoFactor 失败时抛出 AccountErrorBody（含 kind、status、i18nKey，不含 message）。

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'

import { inlineModule, installTsResolve, loadTsModule, ROOT } from '../helpers/dom-env.mjs'

installTsResolve({
  stubs: {
    'expo-secure-store': inlineModule(`
      const kv = new Map()
      export const getItemAsync = async (k) => kv.get(k) ?? null
      export const setItemAsync = async (k, v) => { kv.set(k, v) }
      export const deleteItemAsync = async (k) => { kv.delete(k) }
    `),
  },
})

const {
  createAccountsService,
  createAuthenticatedTransport,
  createCancelScope,
  createSub2ApiAuthGateway,
} = await loadTsModule('packages/account/src/index.ts')

const loginVmModule = await loadTsModule('apps/mobile/src/presentation/accounts/loginViewModel.ts')
const twoFactorVmModule = await loadTsModule('apps/mobile/src/presentation/accounts/twoFactorViewModel.ts')
const authErrorsModule = await loadTsModule('apps/mobile/src/presentation/accounts/authErrors.ts')
const runtimeModule = await loadTsModule('apps/mobile/src/presentation/accounts/accountsRuntime.ts')
const statusVmModule = await loadTsModule('apps/mobile/src/presentation/accounts/accountStatusViewModel.ts')
const { createSecureSessionStore } = await loadTsModule('packages/account/src/index.ts')

const {
  awaitingTwoFactor,
  createLoginState,
  loginChallengeToken,
  loginErrorCopyKey,
  loginSubmission,
  reduceLogin,
} = loginVmModule
const { createTwoFactorState, reduceTwoFactor, twoFactorSubmission } = twoFactorVmModule
const { isTwoFactorChallenge, readTwoFactorChallengeToken } = authErrorsModule
const { authExtrasMissing, createAccountScreenDeps } = runtimeModule
const { selectAccountStatusView, selectProfileView } = statusVmModule

const BASE = 'https://consume.test.invalid'
const ACCESS_TOKEN = 'access-token-fixture-not-a-real-jwt'
const TWO_FA_TOKEN = 'access-token-after-2fa-not-a-real-jwt'
const EMAIL = 'test@example.com'
const PASSWORD = 'Example123!'
const CHALLENGE = 'chal_abc123'
const NOW = 1_700_000_000_000

const createFakeHttp = (handlers) => {
  const calls = []
  const list = Array.isArray(handlers) ? handlers : [handlers]
  const http = {
    async requestJson(request) {
      const index = calls.length
      calls.push({
        url: request.url,
        method: request.method,
        headers: { ...(request.headers ?? {}) },
        body: request.body === undefined ? null : request.body,
      })
      const handler = list[Math.min(index, list.length - 1)]
      const res = await handler(request, index)
      return {
        kind: 'response',
        response: {
          status: res.status ?? 200,
          headers: res.headers ?? {},
          body: res.body ?? res.data ?? null,
        },
      }
    },
  }
  return { http, calls }
}

const createMemoryKv = () => {
  const map = new Map()
  return {
    map,
    get: async (key) => (map.has(key) ? map.get(key) : null),
    set: async (key, value) => {
      map.set(key, value)
    },
    remove: async (key) => {
      map.delete(key)
    },
  }
}

const buildHarness = (handlers) => {
  const clearedAccounts = []
  const { http, calls } = createFakeHttp(handlers)
  const clock = { nowMs: () => NOW }
  const cache = {
    clearAccount: async (accountId) => {
      clearedAccounts.push(accountId)
      return 1
    },
    clearAll: async () => 0,
  }
  let serviceRef = null
  const lazySessionProvider = {
    getAccountId: () => serviceRef?.sessionProvider.getAccountId() ?? null,
    getAccessToken: () => serviceRef?.sessionProvider.getAccessToken() ?? null,
    getRefreshToken: () => serviceRef?.sessionProvider.getRefreshToken() ?? null,
    getModelApiKey: () =>
      serviceRef === null ? Promise.resolve(null) : serviceRef.sessionProvider.getModelApiKey(),
    refreshOnce: () =>
      serviceRef === null
        ? Promise.resolve({ status: 'rejected' })
        : serviceRef.sessionProvider.refreshOnce(),
    onSessionChanged: (listener) => {
      if (serviceRef === null) {
        throw new Error('AccountsService has not been initialized yet')
      }
      return serviceRef.sessionProvider.onSessionChanged(listener)
    },
  }
  const transport = createAuthenticatedTransport({
    http,
    session: lazySessionProvider,
    baseUrl: BASE,
    timeouts: { read: 10_000, write: 20_000, redeem: 30_000 },
    onSessionLost: () => {
      void serviceRef?.handleSessionLost()
    },
  })
  const gateway = createSub2ApiAuthGateway({
    transport,
    clock,
  })
  const kv = createMemoryKv()
  const store = createSecureSessionStore(kv)
  const service = createAccountsService({
    gateway,
    store,
    cache,
  })
  serviceRef = service
  return { gateway, transport, service, store, cache, kv, calls, clearedAccounts }
}

// ───────────────────────── 子项 A：2FA 挑战票据端到端链路 ─────────────────────────

test('[A1] Sub2ApiAuthGateway.login() 遇到 2FA 挑战响应时返回 challengeToken、twoFactorRequired 与 i18nKey（不含后端 message）', async () => {
  const challengeShapes = [
    // HTTP 200 + 面板信封 + snake_case
    () => ({
      status: 200,
      data: { code: 0, message: 'ok', data: { two_factor_required: true, challenge_token: CHALLENGE } },
    }),
    // HTTP 202 + 面板信封 + camelCase
    () => ({
      status: 202,
      data: { code: 0, message: 'ok', data: { requires_2fa: true, challengeToken: CHALLENGE } },
    }),
    // HTTP 200 + temp_token
    () => ({
      status: 200,
      data: { code: 0, message: 'ok', data: { requires_2fa: true, temp_token: CHALLENGE } },
    }),
    // 仅含 challenge_token 而无 access_token
    () => ({
      status: 200,
      data: { challenge_token: CHALLENGE },
    }),
  ]

  for (const handler of challengeShapes) {
    const { gateway } = buildHarness(handler)
    const outcome = await gateway.login({ email: EMAIL, password: PASSWORD }, createCancelScope())
    assert.equal(outcome.kind, 'failed')
    assert.equal(outcome.error.twoFactorRequired, true, '必须显式标记 twoFactorRequired: true')
    assert.equal(outcome.error.challengeToken, CHALLENGE, '必须透出 challengeToken')
    assert.equal(outcome.error.i18nKey, 'consumeErrTwoFactorRequired')
    assert.equal('message' in outcome.error, false, 'AccountErrorBody 不得透传后端英文 message')
    assert.equal(isTwoFactorChallenge(outcome.error), true)
    assert.equal(readTwoFactorChallengeToken(outcome.error), CHALLENGE)
  }

  // 负向对照：真正既没有 access_token 也没有任何 2FA 标记的损坏响应，落 badResponse
  const broken = buildHarness(() => ({ status: 200, data: { unexpected: 'payload' } }))
  const brokenOutcome = await broken.gateway.login({ email: EMAIL, password: PASSWORD }, createCancelScope())
  assert.equal(brokenOutcome.kind, 'failed')
  assert.equal(brokenOutcome.error.kind, 'badResponse')
  assert.equal(brokenOutcome.error.twoFactorRequired, undefined)
  assert.equal(brokenOutcome.error.challengeToken, undefined)
  assert.equal(isTwoFactorChallenge(brokenOutcome.error), false)
})

test('[A2] login → loginViewModel → twoFactorViewModel → /api/v1/auth/login/2fa 端到端携带 temp_token', async () => {
  const { gateway, service, calls } = buildHarness([
    // 第 1 步：/api/v1/auth/login 返回 2FA 挑战票据
    () => ({
      status: 200,
      data: { code: 0, message: 'ok', data: { two_factor_required: true, challenge_token: CHALLENGE } },
    }),
    // 第 2 步：/api/v1/auth/login/2fa 校验票据与 6 位码，签发正式 token
    () => ({
      status: 200,
      data: {
        code: 0,
        message: 'ok',
        data: {
          access_token: TWO_FA_TOKEN,
          refresh_token: 'refresh-after-2fa',
          expires_in: 3600,
          user: { id: 'acc-2fa', email: EMAIL, display_name: 'TwoFA User' },
        },
      },
    }),
  ])

  let loginState = createLoginState({ email: EMAIL, password: PASSWORD })
  const payload = loginSubmission(loginState)
  assert.deepEqual(payload, { email: EMAIL, password: PASSWORD })
  loginState = reduceLogin(loginState, { type: 'submit' })

  const loginResult = await service.login(payload)
  assert.equal(loginResult.ok, false)
  assert.equal(loginResult.error.twoFactorRequired, true)
  assert.equal(loginResult.error.challengeToken, CHALLENGE)

  // loginViewModel 无论是收到 submitFailed(error) 还是 twoFactorRequested，都能保存 challengeToken 并进入 awaitingTwoFactor
  loginState = reduceLogin(loginState, { type: 'submitFailed', error: loginResult.error })
  assert.equal(awaitingTwoFactor(loginState), true, '收到 2FA 挑战后 awaitingTwoFactor(state) 必须为 true')
  assert.equal(loginState.challengeToken, CHALLENGE, 'state.challengeToken 必须保存挑战票据')
  assert.equal(loginState.twoFactorChallenge, CHALLENGE, 'state.twoFactorChallenge 保持一致')
  assert.equal(loginChallengeToken(loginState), CHALLENGE)
  assert.equal(loginErrorCopyKey(loginState), '', '进入 2FA 挑战不是报错，登录页不得弹出错误条')

  // 把 email 与 challengeToken 传入 twoFactorViewModel
  let tfState = createTwoFactorState({
    email: loginState.email,
    challengeToken: loginChallengeToken(loginState) ?? '',
  })
  tfState = reduceTwoFactor(tfState, { type: 'codeChanged', value: '654321' })
  const tfPayload = twoFactorSubmission(tfState)
  assert.deepEqual(tfPayload, {
    email: EMAIL,
    code: '654321',
    challengeToken: CHALLENGE,
  })

  const twoFactorOutcome = await gateway.loginTwoFactor(
    { challengeToken: tfPayload.challengeToken, code: tfPayload.code },
    createCancelScope(),
  )
  assert.equal(twoFactorOutcome.kind, 'ok')
  assert.equal(twoFactorOutcome.value.accessToken, TWO_FA_TOKEN)

  assert.equal(calls.length, 2)
  assert.equal(calls[0].url, `${BASE}/api/v1/auth/login`)
  assert.equal(calls[1].url, `${BASE}/api/v1/auth/login/2fa`)
  assert.deepEqual(calls[1].body, {
    temp_token: CHALLENGE,
    code: '654321',
  })
})

test('[A3] login.tsx / authScreenControllers.ts / two-factor.tsx 跳转接线携带 email 与 challengeToken', () => {
  const loginRouteSource = readFileSync(path.join(ROOT, 'apps/mobile/app/(auth)/login.tsx'), 'utf8')
  const twoFactorRouteSource = readFileSync(path.join(ROOT, 'apps/mobile/app/(auth)/two-factor.tsx'), 'utf8')
  const controllerSource = readFileSync(
    path.join(ROOT, 'apps/mobile/src/presentation/accounts/authScreenControllers.ts'),
    'utf8',
  )

  assert.match(loginRouteSource, /challengeToken/, 'login.tsx 必须在跳转 /two-factor 时传递 challengeToken')
  assert.match(twoFactorRouteSource, /challengeToken/, 'two-factor.tsx 必须读取 challengeToken 参数')
  assert.match(
    controllerSource,
    /onRequireTwoFactor\(\{\s*email:\s*payload\.email,\s*challengeToken\s*\}\)/,
    'useLoginController 必须在检测到 2FA 挑战时调用 nav.onRequireTwoFactor({ email, challengeToken })',
  )
})

// ───────────────────────── 子项 B：accountsRuntime 网关扩展面、资料读取与认领接线 ─────────────────────────

test('[B1] createAccountScreenDeps 在容器带有 Sub2ApiAuthGateway 时 authExtrasMissing === false 且五大扩展方法与 signOutAllDevices 全部跑通', async () => {
  const { gateway, service, store, calls, clearedAccounts } = buildHarness([
    // 1. sendVerifyCode
    () => ({ status: 200, data: { code: 0, message: 'ok', data: { ok: true } } }),
    // 2. loginWithTwoFactor
    () => ({
      status: 200,
      data: {
        code: 0,
        message: 'ok',
        data: {
          access_token: TWO_FA_TOKEN,
          refresh_token: 'refresh-2fa',
          expires_in: 3600,
          user: { id: 'acc-100', email: EMAIL, display_name: 'Alice' },
        },
      },
    }),
    // 3. forgotPassword
    () => ({ status: 200, data: { code: 0, message: 'ok', data: {} } }),
    // 4. resetPassword
    () => ({ status: 200, data: { code: 0, message: 'ok', data: {} } }),
    // 5. revokeAllSessions (via session.signOutAllDevices)
    () => ({ status: 200, data: { code: 0, message: 'ok', data: {} } }),
  ])

  const container = {
    features: {
      accounts: {
        service,
        gateway,
      },
    },
    ports: {
      features: {
        accounts: {
          gateway,
        },
      },
    },
  }

  const deps = createAccountScreenDeps(container)
  assert.notEqual(deps, null)
  assert.equal(authExtrasMissing(deps), false, '注入网关后 authExtrasMissing(deps) 必须为 false')
  assert.notEqual(deps.extras, null)

  // 1. sendVerifyCode
  const sendRes = await deps.extras.sendVerifyCode(EMAIL)
  assert.equal(sendRes.ok, true)
  assert.equal(calls[0].url, `${BASE}/api/v1/auth/send-verify-code`)
  assert.deepEqual(calls[0].body, { email: EMAIL })

  // 2. loginWithTwoFactor（成功后写 store 并更新会话快照）
  const twoFaRes = await deps.extras.loginWithTwoFactor({
    email: EMAIL,
    code: '123456',
    challengeToken: CHALLENGE,
  })
  assert.equal(twoFaRes.ok, true)
  assert.equal(calls[1].url, `${BASE}/api/v1/auth/login/2fa`)
  assert.deepEqual(calls[1].body, {
    temp_token: CHALLENGE,
    code: '123456',
  })
  const storedAfter2fa = await store.readSession('acc-100')
  assert.notEqual(storedAfter2fa, null, '2FA 登录成功后必须把会话写入容器同一个 store')
  assert.equal(storedAfter2fa.token.accessToken, TWO_FA_TOKEN)
  assert.equal(deps.session.getSnapshot().phase, 'signedIn')
  assert.equal(deps.session.getSnapshot().identity?.accountId, 'acc-100')

  // 3. forgotPassword
  const forgotRes = await deps.extras.forgotPassword(EMAIL)
  assert.equal(forgotRes.ok, true)
  assert.equal(calls[2].url, `${BASE}/api/v1/auth/forgot-password`)
  assert.deepEqual(calls[2].body, { email: EMAIL })

  // 4. resetPassword(token, password, email)
  const resetRes = await deps.extras.resetPassword('654321', PASSWORD, EMAIL)
  assert.equal(resetRes.ok, true)
  assert.equal(calls[3].url, `${BASE}/api/v1/auth/reset-password`)
  assert.deepEqual(calls[3].body, { email: EMAIL, code: '654321', new_password: PASSWORD })

  // 5. session.signOutAllDevices 走真实网关吊销 + 清理本地 store 与跨模块缓存回调
  const signOutAll = await deps.session.signOutAllDevices()
  assert.equal(signOutAll.ok, true)
  assert.equal(signOutAll.remoteRevoked, true, '退出所有设备必须真正调网关并返回 remoteRevoked=true')
  assert.equal(signOutAll.i18nKey, null)
  assert.equal(calls[4].url, `${BASE}/api/v1/auth/revoke-all-sessions`)
  assert.equal(await store.readSession('acc-100'), null, '退出所有设备后 store 中的 token 必须清空')
  assert.deepEqual(clearedAccounts, ['acc-100'], '退出所有设备后必须触发跨模块缓存清理')
  assert.equal(deps.session.getSnapshot().phase, 'signedOut')
})

test('[B2] 容器仅通过 ports.features.accounts.gateway 提供网关时自动识别，且 fetchProfile USD 资料读取打通', async () => {
  const { gateway, service, calls } = buildHarness([
    // 1. login
    () => ({
      status: 200,
      data: {
        code: 0,
        message: 'ok',
        data: {
          access_token: ACCESS_TOKEN,
          refresh_token: 'ref-1',
          expires_in: 3600,
          user: { id: 'acc-200', email: EMAIL, display_name: 'Bob' },
        },
      },
    }),
    // 2. fetchProfile
    () => ({
      status: 200,
      data: {
        code: 0,
        message: 'ok',
        data: {
          id: 'acc-200',
          email: EMAIL,
          display_name: 'Bob',
          balance: 26.84,
        },
      },
    }),
  ])

  const container = {
    features: {
      accounts: {
        service,
      },
    },
    ports: {
      features: {
        accounts: {
          gateway,
        },
      },
    },
  }

  const deps = createAccountScreenDeps(container)
  assert.notEqual(deps, null)
  assert.equal(authExtrasMissing(deps), false)

  // 登录不再触发旧历史额度认领
  const signInOutcome = await deps.session.signIn({ email: EMAIL, password: PASSWORD })
  assert.equal(signInOutcome.result.ok, true)
  assert.equal(deps.session.getQuotaNotice().visible, false)

  // fetchProfile 读取 USD 资料并喂给资料页视图选择器
  assert.equal(typeof deps.fetchProfile, 'function')
  const profileSource = await deps.fetchProfile()
  assert.deepEqual(profileSource, {
    email: EMAIL,
    emailVerified: null,
    balanceUsd: 26.84,
  })
  assert.equal(calls[1].url, `${BASE}/api/v1/user/profile`)

  const snapshot = deps.session.getSnapshot()
  const statusView = selectAccountStatusView(snapshot, NOW)
  const profileView = selectProfileView(snapshot, profileSource, NOW, { bindingSupported: true })
  assert.equal(statusView.state, 'signedIn')
  assert.equal(profileView.email, EMAIL)
  assert.equal(profileView.balanceText, '¥26.84', '余额必须按 USD 两位小数格式化')
  const balanceRow = profileView.rows.find((row) => row.id === 'balance')
  assert.equal(balanceRow?.value, '¥26.84')
})

test('[B3] 负向对照：容器只有基础网关（无扩展方法）或为 null 时保持失败关闭', async () => {
  assert.equal(createAccountScreenDeps(null), null)

  const minimalGateway = {
    login: async () => ({ kind: 'failed', error: { kind: 'server', i18nKey: 'consumeErrServerUnavailable' } }),
    loginTwoFactor: async () => ({ kind: 'failed', error: { kind: 'server', i18nKey: 'consumeErrServerUnavailable' } }),
    register: async () => ({ kind: 'failed', error: { kind: 'server', i18nKey: 'consumeErrServerUnavailable' } }),
    refresh: async () => ({ kind: 'failed', error: { kind: 'server', i18nKey: 'consumeErrServerUnavailable' } }),
    revokeAllSessions: async () => ({ kind: 'failed', error: { kind: 'server', i18nKey: 'consumeErrServerUnavailable' } }),
  }
  const kv = createMemoryKv()
  const store = createSecureSessionStore(kv)
  const cache = {
    clearAccount: async () => 0,
    clearAll: async () => 0,
  }
  const service = createAccountsService({
    gateway: minimalGateway,
    store,
    cache,
  })

  const deps = createAccountScreenDeps({
    features: { accounts: { service } },
    ports: { features: { accounts: { gateway: minimalGateway } } },
  })
  assert.notEqual(deps, null)
  assert.equal(authExtrasMissing(deps), true, '不具备扩展方法的网关不得伪造 AuthExtras')
  assert.equal(deps.extras, null)
  const signOutAll = await deps.session.signOutAllDevices()
  assert.equal(signOutAll.remoteRevoked, false)
  assert.equal(typeof signOutAll.i18nKey, 'string')
})

test('[B4] loginWithTwoFactor 失败时抛出 AccountErrorBody，携带准确的分类、状态码与 i18nKey（不含 message）', async () => {
  const { gateway, service } = buildHarness(() => ({
    status: 401,
    data: { code: 'UNAUTHORIZED', message: 'invalid verification code' },
  }))
  const deps = createAccountScreenDeps({
    features: { accounts: { service, gateway } },
    ports: { features: { accounts: { gateway } } },
  })
  await assert.rejects(
    () => deps.extras.loginWithTwoFactor({ email: EMAIL, code: '000000', challengeToken: CHALLENGE }),
    (err) =>
      err !== null &&
      typeof err === 'object' &&
      err.kind === 'invalidCredentials' &&
      err.status === 401 &&
      typeof err.i18nKey === 'string' &&
      !('message' in err),
  )
})
