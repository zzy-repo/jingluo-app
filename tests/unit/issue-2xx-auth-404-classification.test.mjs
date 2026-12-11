// [layer: unit | 依赖: 无（纯函数，不装 RN） | 耗时: <5s]
//
// ACC-02（P2）：`badResponse + 404 → accountNotFound` 让「接口路径不存在」被说成
// 「该邮箱还没有注册账号，请先注册」。nginx 对未知路径回的是**纯文本** `404 page not found`
// （不是 JSON envelope），真实登录失败走 401 `INVALID_CREDENTIALS` —— 于是这条规则在实际环境里
// 只在「反代/前缀错配」时命中，把排查方向引到用户身上（`audit/domains/01-accounts.md` ACC-02）。
//
// 收紧后的判据：**只有服务端明确表态（归一成 `kind: 'accountNotFound'`，即 `USER_NOT_FOUND` 一类
// 语义）才算「账号不存在」**；HTTP 404 / 纯文本响应一律归「接口不可用」（maintenance）。
//
// SET-1（P2）：登录成功落点写死 `/settings/account`。这里钉住「登录后去哪」的纯函数：
// 传 origin 就去 origin，不传（或 origin 非法）就回缺省，且不接受站外地址。
//
//   node tests/run-layer.mjs unit --case tests/unit/issue-2xx-auth-404-classification.test.mjs --no-record
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const authErrors = await loadTsModule('apps/mobile/src/presentation/accounts/authErrors.ts')
const controllers = await loadTsModule('apps/mobile/src/presentation/accounts/authScreenControllers.ts')

test('[1] 纯文本 404（未知路径）→ 不是 accountNotFound，归「接口不可用」', () => {
  // nginx 对未知路径的真实响应：`404 page not found`（不是 envelope），网关归一成 badResponse
  const plainText404 = { kind: 'badResponse', i18nKey: 'consumeErrBadRequest', status: 404 }
  assert.notEqual(authErrors.classifyAuthError(plainText404), 'accountNotFound')
  assert.equal(authErrors.classifyAuthError(plainText404), 'maintenance')
  assert.notEqual(authErrors.groupLoginError(authErrors.classifyAuthError(plainText404)), 'accountNotFound')
})

test('[2] server + 404 → 同样不是 accountNotFound', () => {
  const server404 = { kind: 'server', i18nKey: 'consumeErrServerUnavailable', status: 404 }
  assert.notEqual(authErrors.classifyAuthError(server404), 'accountNotFound')
  assert.equal(authErrors.classifyAuthError(server404), 'maintenance')
})

test('[3] 401 INVALID_CREDENTIALS → 仍是「凭据错误」，绝不拆成「账号不存在」', () => {
  const wrongPassword = { kind: 'invalidCredentials', i18nKey: 'consumeErrUnauthorized', status: 401 }
  assert.equal(authErrors.classifyAuthError(wrongPassword), 'credentials')
  assert.equal(authErrors.groupLoginError('credentials'), 'credentials')
  // 负向对照：严格 401 也不许因为「可能是没注册」而改口
  assert.notEqual(authErrors.classifyAuthError(wrongPassword), 'accountNotFound')
})

test('[4] 服务端明确表态（USER_NOT_FOUND 归一成 kind: accountNotFound）→ 才是不存在', () => {
  const explicit = { kind: 'accountNotFound', i18nKey: 'consumeErrUserNotFound', status: 404 }
  assert.equal(authErrors.classifyAuthError(explicit), 'accountNotFound')
  assert.equal(authErrors.groupLoginError('accountNotFound'), 'accountNotFound')
  assert.equal(authErrors.errorCopyKey('accountNotFound'), 'auth.error.accountNotFound')
})

test('[5] 验证码步骤上的 404 也不弹「账号不存在」（那时邮箱早已存在）', () => {
  const plainText404 = { kind: 'badResponse', i18nKey: 'consumeErrBadRequest', status: 404 }
  // 修之前：404 → accountNotFound → 被折成 'verification'（「验证码不对」），教用户去注册一个存在的账号；
  // 现在 404 先归「接口不可用」，验证码步骤原样上抛 maintenance，不再被翻译成用户输入问题。
  assert.notEqual(authErrors.classifyVerifyCodeError(plainText404), 'accountNotFound')
  assert.equal(authErrors.classifyVerifyCodeError(plainText404), 'maintenance')
})

test('[6] SET-1：登录后落点由调用方给 origin；不传 / 非法 → 缺省 /settings/account', () => {
  assert.equal(controllers.DEFAULT_SIGNED_IN_HREF, '/settings/account')
  assert.equal(controllers.signedInHrefOf(), '/settings/account', '不传 = 缺省（现有账户页入口零回归）')
  assert.equal(controllers.signedInHrefOf({}), '/settings/account')
  assert.equal(controllers.signedInHrefOf({ origin: null }), '/settings/account')
  assert.equal(controllers.signedInHrefOf({ origin: '' }), '/settings/account')
  assert.equal(controllers.signedInHrefOf({ origin: '/wallet' }), '/wallet', '从钱包发起 → 回钱包')
  assert.equal(controllers.signedInHrefOf({ origin: '/' }), '/', '从聊天横幅发起 → 回聊天')
  // 站外地址一律不收（origin 来自 URL，直接 dismissTo 就等于开放重定向）
  assert.equal(controllers.signedInHrefOf({ origin: 'https://evil.example/x' }), '/settings/account')
  assert.equal(controllers.signedInHrefOf({ origin: '//evil.example' }), '/settings/account')
})
