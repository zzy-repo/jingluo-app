// [layer: unit | 依赖: 无（纯 Node 22.14+，零浏览器、零真实网络、零设备） | 耗时: <3s]
//
// Phase 4 移动端展示层契约回归测试（Node 22.14+ 可直接运行，不依赖 registerHooks）：
//   1. classifyAuthError：覆盖全部 @jingluo/account AccountErrorKind 枚举，绝不读取 body.message；
//   2. selectProfileView：balanceUsd 按 USD 两位小数（$12.50，非「元」），null 渲染 auth.profile.balanceUnknown（绝不伪造 $0.00）；
//   3. reduceWallet：loaded 失败弹 danger toast，redeem-feedback 收敛为单条反馈不重复 toast；
//   4. runWalletStartup / runWalletPayReturn：经 @jingluo/billing 服务加载 USD 余额与订单，0 次自动兑换；
//   5. DEFAULT_CONSUME_BASE_URL：从 @jingluo/app-config 读取（注入时为 https://consume.ecsafe.cn，绝非旧域名）。
import assert from 'node:assert/strict'
import { register } from 'node:module'
import { describe, it } from 'node:test'

import { REPO_ROOT_URL, workspaceMapSource, workspaceResolveBody } from '../helpers/workspace-loader.mjs'

const LOADER_SOURCE = `
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = ${JSON.stringify(REPO_ROOT_URL)}

${workspaceMapSource()}

export async function resolve(specifier, context, nextResolve) {
${workspaceResolveBody()}  return nextResolve(specifier, context)
}
`

register(`data:text/javascript,${encodeURIComponent(LOADER_SOURCE)}`)

// 在导入 modelsRuntime.ts 之前注入 @jingluo/app-config 构建期全局，验证 DEFAULT_CONSUME_BASE_URL 走单一配置真源
globalThis.__ENDPOINTS__ = Object.freeze({
  chatBaseUrl: 'https://chat.test.invalid',
  inviteBaseUrl: 'https://invite.test.invalid',
  feedbackUrl: 'https://feedback.test.invalid',
  legacyHosts: Object.freeze([]),
  allowedHosts: Object.freeze([]),
  dlPrimaryBase: '',
  dlFallbackBase: '',
  consume: Object.freeze({
    baseUrl: 'https://consume.test.invalid',
    apiV1Prefix: '/api/v1',
    gatewayPrefix: '/v1',
    timeoutMs: Object.freeze({ read: 10_000, write: 15_000, redeem: 30_000 }),
  }),
  pay: Object.freeze({
    baseUrl: 'https://pay.test.invalid',
    timeoutMs: Object.freeze({ read: 10_000, write: 15_000 }),
  }),
})

const { classifyAuthError, classifyVerifyCodeError, errorCopyKey } = await import(
  '../../apps/mobile/src/presentation/accounts/authErrors.ts'
)
const { selectProfileView, formatUsd } = await import(
  '../../apps/mobile/src/presentation/accounts/accountStatusViewModel.ts'
)
const { createWalletState, reduceWallet, walletScreenView } = await import(
  '../../apps/mobile/src/presentation/wallet/walletViewModel.ts'
)
const {
  createWalletRuntimeDeps,
  isCheckoutWired,
  isRedeemWired,
  runWalletPayReturn,
  runWalletStartup,
} = await import('../../apps/mobile/src/presentation/wallet/walletRuntime.ts')
const { DEFAULT_CONSUME_BASE_URL, getDefaultConsumeBaseUrl } = await import(
  '../../apps/mobile/src/presentation/models/modelsRuntime.ts'
)

const T0 = 1_700_000_000_000

const signedInSnapshot = () => ({
  epoch: 1,
  phase: 'signedIn',
  identity: { accountId: 'acc-1', email: 'test@example.com', displayName: 'Test' },
  token: { accessToken: 'tok-1', refreshToken: 'ref-1', expiresAtMs: T0 + 3_600_000 },
  modelKey: { ownerAccountId: 'acc-1', key: null },
  lastError: null,
})

describe('apps/mobile presentation contract (Phase 4)', () => {
  it('1. classifyAuthError maps all @jingluo/account error kinds cleanly without reading body.message', () => {
    const cases = [
      [{ kind: 'invalidCredentials', i18nKey: 'consumeErrUnauthorized', status: 401 }, 'credentials'],
      [{ kind: 'emailTaken', i18nKey: 'consumeErrEmailTaken', status: 409 }, 'emailTaken'],
      [{ kind: 'registerClosed', i18nKey: 'consumeErrForbidden', status: 403 }, 'registerClosed'],
      [{ kind: 'accountSuspended', i18nKey: 'consumeErrAccountDisabled', status: 403 }, 'suspended'],
      [{ kind: 'noPermission', i18nKey: 'consumeErrForbidden', status: 403 }, 'unsupported'],
      [{ kind: 'rateLimited', i18nKey: 'consumeErrRateLimited', status: 429 }, 'rateLimited'],
      [{ kind: 'timeout', i18nKey: 'consumeErrTimeout' }, 'network'],
      // Issue #194 ④：payloadTooLarge 是「本机存不下凭据」，不再说成「内容不符合要求」
      [{ kind: 'payloadTooLarge', i18nKey: 'consumeErrBadRequest', status: 413 }, 'sessionTooLarge'],
      [{ kind: 'network', i18nKey: 'consumeErrNetwork' }, 'network'],
      [{ kind: 'server', i18nKey: 'consumeErrServerUnavailable', status: 503 }, 'maintenance'],
      [{ kind: 'server', i18nKey: 'consumeErrServerUnavailable' }, 'maintenance'],
      [{ kind: 'noSession', i18nKey: 'consumeErrUnauthorized' }, 'sessionExpired'],
      [{ kind: 'notStored', i18nKey: 'consumeErrUnauthorized' }, 'sessionExpired'],
      [{ kind: 'staleResult', i18nKey: 'consumeErrCancelled' }, 'superseded'],
      [{ kind: 'badResponse', i18nKey: 'consumeErrBadRequest', status: 400 }, 'badInput'],
      [{ kind: 'badResponse', i18nKey: 'auth.error.unsupported' }, 'unsupported'],
      [null, 'unknown'],
      [undefined, 'unknown'],
    ]

    for (const [body, expected] of cases) {
      assert.equal(classifyAuthError(body), expected)
    }

    // 负向对照：即使人为塞入英文/中文 message 字段，classifyAuthError 也绝不读取它
    const serverWithMisleadingMessage = {
      kind: 'server',
      i18nKey: 'consumeErrServerUnavailable',
      status: 502,
      message: '邮箱或密码不正确 / invalid credentials',
    }
    assert.equal(classifyAuthError(serverWithMisleadingMessage), 'maintenance')
    assert.equal(errorCopyKey(classifyAuthError(serverWithMisleadingMessage)), 'auth.error.maintenance')
    assert.equal(classifyVerifyCodeError({ kind: 'invalidCredentials', i18nKey: 'consumeErrUnauthorized', status: 401 }), 'verification')
    assert.equal(classifyVerifyCodeError({ kind: 'rateLimited', i18nKey: 'consumeErrRateLimited', status: 429 }), 'rateLimited')
  })

  it('2. selectProfileView formats balanceUsd as $12.50 (NOT 元) and renders null as auth.profile.balanceUnknown (NEVER $0.00)', () => {
    assert.equal(formatUsd(12.5), '¥12.50')
    assert.equal(formatUsd(1234.5), '¥1,234.50')
    assert.equal(formatUsd(Number.NaN), null)

    const known = selectProfileView(
      signedInSnapshot(),
      { email: 'test@example.com', emailVerified: true, balanceUsd: 12.5 },
      T0,
    )
    assert.equal(known.balanceText, '¥12.50')
    assert.equal(known.balanceText.includes('元'), false)
    const knownRow = known.rows.find((r) => r.id === 'balance')
    assert.equal(knownRow?.value, '¥12.50')
    assert.equal(knownRow?.valueKey, null)

    const unknown = selectProfileView(
      signedInSnapshot(),
      { email: 'test@example.com', emailVerified: null, balanceUsd: null },
      T0,
    )
    assert.equal(unknown.balanceText, null)
    const unknownRow = unknown.rows.find((r) => r.id === 'balance')
    assert.equal(unknownRow?.value, null)
    assert.equal(unknownRow?.valueKey, 'auth.profile.balanceUnknown')
    assert.notEqual(unknownRow?.value, '¥0.00')
  })

  it('3. reduceWallet sets danger toast on loaded error and single redeem-feedback without duplicating toast', () => {
    let state = createWalletState()

    state = reduceWallet(state, {
      type: 'loaded',
      balanceUsd: null,
      balanceUpdatedAtMs: null,
      orders: [],
      errorKey: 'consumeErrNetwork',
    })
    assert.deepEqual(state.toast, {
      kind: 'error',
      textKey: 'consumeErrNetwork',
      tone: 'danger',
    })
    assert.notEqual(state.toast?.tone, 'ok')

    const viewAfterErr = walletScreenView(state, () => '')
    assert.equal(viewAfterErr.balance.amountText, '—')
    assert.deepEqual(viewAfterErr.toast, {
      kind: 'error',
      textKey: 'consumeErrNetwork',
      tone: 'danger',
    })

    // redeem-feedback 收敛到单条 redeem 横幅，清空 toast 防止双提示叠加
    state = reduceWallet(state, {
      type: 'redeem-feedback',
      redeem: { kind: 'credited', amountText: '¥12.50', noticeKey: 'wallet.noticeCredited' },
      toast: null,
    })
    assert.deepEqual(state.redeem, {
      kind: 'credited',
      amountText: '¥12.50',
      noticeKey: 'wallet.noticeCredited',
    })
    assert.equal(state.toast, null)
  })

  it('4. runWalletStartup & runWalletPayReturn project USD balance & orders from @jingluo/billing services with 0 auto-redeem calls', async () => {
    let redeemCalls = 0
    let checkoutReturnCalls = 0
    let balanceRefreshCalls = 0
    let ordersRefreshCalls = 0

    const mockContainer = {
      features: {
        wallet: {
          service: {
            refreshBalance: async () => {
              balanceRefreshCalls += 1
              return {
                ok: true,
                data: {
                  amountUsd: 42.75,
                  source: 'server',
                  asOfMs: T0,
                  stale: false,
                },
              }
            },
            restoreFromCache: async () => ({
              amountUsd: null,
              source: 'unknown',
              asOfMs: null,
              stale: true,
            }),
            redeemCard: async () => {
              redeemCalls += 1
              return { ok: true, data: { status: 'credited', addedUsd: 10, newBalanceUsd: 52.75 } }
            },
            getSnapshot: () => ({
              balance: { amountUsd: 42.75, source: 'server', asOfMs: T0, stale: false },
              redeeming: false,
              lastRedeem: null,
            }),
          },
        },
        purchases: {
          service: {
            startCheckout: async () => ({ ok: true, data: { opened: true } }),
            handleCheckoutReturn: async () => {
              checkoutReturnCalls += 1
            },
            hydrateFromStorage: async () => {},
            refreshOrders: async () => {
              ordersRefreshCalls += 1
              return { ok: true, data: [] }
            },
            getOrders: () => [
              {
                orderId: 'ord-101',
                planId: 'pro',
                status: 'paid',
                amountYuan: 29,
                payUrl: null,
                createdAtMs: T0,
                updatedAtMs: T0,
                revision: 1,
              },
            ],
          },
        },
      },
    }

    const deps = createWalletRuntimeDeps(mockContainer)
    assert.equal(isRedeemWired(deps), true)
    assert.equal(isCheckoutWired(deps), true)

    let state = createWalletState()
    const dispatch = (event) => {
      state = reduceWallet(state, event)
    }

    const startup = await runWalletStartup(dispatch, deps)
    assert.equal(startup.loaded, true)
    assert.equal(startup.balanceUsd, 42.75)
    assert.equal(startup.errorKey, null)
    assert.equal(balanceRefreshCalls, 1)
    assert.equal(ordersRefreshCalls, 1)
    assert.equal(redeemCalls, 0, 'runWalletStartup must make 0 auto-redeem calls')

    const view = walletScreenView(state, (ms) => (ms === null ? '' : `t:${ms}`))
    assert.equal(view.balance.amountText, '¥42.75')
    assert.equal(view.orders.length, 1)
    assert.equal(view.orders[0].orderId, 'ord-101')
    assert.equal(view.orders[0].amountText, '¥29.00')

    const payReturn = await runWalletPayReturn(dispatch, deps)
    assert.equal(payReturn.refreshed, true)
    assert.deepEqual(payReturn.plan, {
      refreshOrders: true,
      refreshBalance: true,
      autoRedeem: false,
    })
    assert.equal(checkoutReturnCalls, 1)
    assert.equal(redeemCalls, 0, 'runWalletPayReturn must make 0 auto-redeem calls')
  })

  it('5. DEFAULT_CONSUME_BASE_URL reads from @jingluo/app-config (https://consume.test.invalid)', () => {
    assert.equal(DEFAULT_CONSUME_BASE_URL, 'https://consume.test.invalid')
    assert.equal(getDefaultConsumeBaseUrl(), 'https://consume.test.invalid')
  })

  it('6. walletScreenView groups usage records by date with 4-decimal yuan cost formatting', () => {
    const state = createWalletState({
      usage: [
        { id: 'u-2', model: 'deepseek-v4.1-flash', costUsd: 0.0026, createdAtMs: Date.UTC(2026, 11, 1, 8, 22) },
        { id: 'u-1', model: 'deepseek-v4.1-flash', costUsd: 0.0002, createdAtMs: Date.UTC(2026, 11, 1, 8, 20) },
        { id: 'u-0', model: 'deepseek-v4.1-flash', costUsd: 0.0078, createdAtMs: Date.UTC(2026, 10, 26, 11, 11) },
      ],
    })
    const formatUtc = (ms) => {
      if (ms === null) return ''
      const d = new Date(ms)
      const p = (n) => String(n).padStart(2, '0')
      return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`
    }
    const view = walletScreenView(state, formatUtc)
    // emptyKey 只反映卡密订单为空，不受 usageGroups 影响（避免「我的卡密」出现空白白条）
    assert.equal(view.emptyKey, 'wallet.empty')
    assert.equal(view.usageGroups.length, 2)
    assert.equal(view.usageGroups[0].dateKey, '2026-12-01')
    assert.equal(view.usageGroups[0].rows.length, 2)
    assert.equal(view.usageGroups[0].rows[0].costText, '−¥0.0026')
    assert.equal(view.usageGroups[0].rows[0].timeText, '08:22')
    assert.equal(view.usageGroups[0].rows[1].costText, '−¥0.0002')
    assert.equal(view.usageGroups[1].dateKey, '2026-11-26')
    assert.equal(view.usageGroups[1].rows[0].costText, '−¥0.0078')
  })
})
