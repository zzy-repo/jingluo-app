// [layer: unit | 依赖: 无（纯 Node，零浏览器、零网络、零设备） | 耗时: <5s]
//
// W14-02 · 账号界面 ViewModel / 会话落地 / 认领提示（`apps/mobile/src/presentation/accounts/**`）
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/w14-02-accounts-vm.test.mjs
//
// 这一层**不测 RN 渲染**：所有断言都打在纯函数与注入端口上，用内存 fake 代替网关 / 安全存储，
// 一条真网络请求都不发。每组都尽量配负向对照（喂违规输入必须红），避免写出恒真的断言。
//
//   [1] 邮箱 / 密码校验：行内提示，登录只判非空（历史短密码不许被本地拦死）
//   [2] 四类错误映射：凭据 / 网络 / 服务端维护 / 未知 —— 5xx 绝不许落进「凭据错误」
//   [3] 提交中防重复：四种表单都拿不到第二次载荷
//   [4] 发码倒计时状态机：60s 递减、到 0 启用、**限流单独一格**
//   [5] 两步验证：6 位码、challenge_token、支持返回
//   [6] 找回密码：两步、发码限流同样单列
//   [7] 认领历史额度：①②③④ 顺序 + **0 元 / 失败不提示**
//   [8] 切号清缓存：清 A 的余额/卡密/消费记录，**不许动 B 的**
//   [9] 退出登录 / 退出所有设备：清 token、清缓存、吊销顺序
//   [10] 安全存储：token 只进 kv、错误对象不含 token、脱敏摘要不含 token
//   [11] i18n 片段：zh / en 键集合完全一致且全部带 `auth.` 前缀
//   [12] 静态：本域源码零 console、ViewModel 零时钟/定时器（含负向对照）
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'

import { installTsResolve, loadTsModule, ROOT } from '../helpers/dom-env.mjs'

installTsResolve()

const ACCOUNTS_SRC = 'apps/mobile/src/presentation/accounts'
const load = (relative) => loadTsModule(`${ACCOUNTS_SRC}/${relative}`)

const errorsModule = await load('authErrors.ts')
const validationModule = await load('authValidation.ts')
const cooldownModule = await load('verifyCodeCooldown.ts')
const loginModule = await load('loginViewModel.ts')
const registerModule = await load('registerViewModel.ts')
const twoFactorModule = await load('twoFactorViewModel.ts')
const resetModule = await load('passwordResetViewModel.ts')
const statusModule = await load('accountStatusViewModel.ts')
const claimModule = await load('legacyQuotaClaimNotice.ts')
const storeModule = await loadTsModule('packages/account/src/index.ts')
const sessionModule = await load('accountSession.ts')
const i18nFragment = await loadTsModule('src/i18n/fragments/w14-02.ts')

const { classifyAuthError, classifyVerifyCodeError, groupLoginError, errorCopyKey, isSilentError } = errorsModule
const { validateEmail, validateLoginPassword, validateNewPassword, validateVerifyCode, validateLoginForm, normalizeEmail, filterVerifyCode, MIN_PASSWORD_LENGTH } =
  validationModule
const { VERIFY_CODE_COOLDOWN_SECONDS, idleCooldown, cooldownRemainingSeconds, isCooldownActive, tickCooldown } = cooldownModule
const { createLoginState, reduceLogin, loginSubmission, canSubmitLogin, loginErrorCopyKey } = loginModule
const {
  createRegisterState,
  reduceRegister,
  registerSubmission,
  canSendCode,
  sendCodeButtonLabelKey,
  sendCodeErrorCopyKey,
  sendCodeErrorParams,
  registerErrorCopyKey,
  sendCodeRateLimited,
  cooldownSeconds,
} = registerModule
const { createTwoFactorState, reduceTwoFactor, twoFactorSubmission, canSubmitTwoFactor, twoFactorErrorCopyKey } = twoFactorModule
const {
  createPasswordResetState,
  reducePasswordReset,
  resetConfirmSubmission,
  resetRequestSubmission,
  sendResetCodeErrorCopyKey,
  sendResetCodeErrorParams,
  resetCooldownSeconds,
  canSubmitResetConfirm,
} = resetModule
const { selectViewerState, selectAccountStatusView, selectProfileView, formatUsd, formatYuan } = statusModule
const { HIDDEN_QUOTA_NOTICE, toQuotaNotice, dismissQuotaNotice, createPostLoginClaim } = claimModule
const { createSecureSessionStore, DEFAULT_MAX_SESSION_BYTES } = storeModule
const { createAccountSession, asAccountsServiceLike } = sessionModule

/** 固定时钟基准：用例里所有时刻都由它加偏移算出，不读真实时间 */
const T0 = 1_700_000_000_000
const EMAIL = 'test@example.com'
const PASSWORD = 'Example123!'

const errBody = (kind, i18nKey = 'consumeErrUnknown', status, retryAfterSeconds) => ({
  kind,
  i18nKey,
  ...(status === undefined ? {} : { status }),
  ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
})

const signedOutSnapshot = () => ({
  epoch: 0,
  phase: 'signedOut',
  identity: null,
  token: null,
  modelKey: { ownerAccountId: null, key: null },
  lastError: null,
})

const signedInSnapshot = ({ accountId = 'acc-A', email = EMAIL, expiresAtMs = T0 + 3_600_000, epoch = 1 } = {}) => ({
  epoch,
  phase: 'signedIn',
  identity: { accountId, email, displayName: 'Test' },
  token: { accessToken: `tok-${accountId}`, refreshToken: `ref-${accountId}`, expiresAtMs },
  modelKey: { ownerAccountId: accountId, key: null },
  lastError: null,
})

// ───────────────────────── [1] 邮箱 / 密码校验 ─────────────────────────

test('[1] 邮箱：必填 / 格式 / 归一化（trim + 小写）', () => {
  assert.equal(validateEmail(''), 'auth.validation.emailRequired')
  assert.equal(validateEmail('   '), 'auth.validation.emailRequired', '只打空格也是没填')
  assert.equal(validateEmail('test@example'), 'auth.validation.emailFormat', '缺后缀必须判格式错')
  assert.equal(validateEmail('test example.com'), 'auth.validation.emailFormat')
  assert.equal(validateEmail(EMAIL), null, `${EMAIL} 必须通过`)
  assert.equal(normalizeEmail('  Test@Example.COM '), 'test@example.com')
  // 负向对照：全空格不得被 trim 成合法邮箱
  assert.notEqual(validateEmail('@example.com'), null)
})

test('[1] 登录密码只判非空：历史短密码不许被本地拦死（注册/重置都要求 6 位，见 #194）', () => {
  assert.equal(validateLoginPassword(''), 'auth.validation.passwordRequired')
  assert.equal(validateLoginPassword('123456'), null, '登录页不得用长度规则拦人')
  // #194 裁决：注册下限从 8 改为 6（兼容存量用户 + 对齐 sub2api 契约 min=6）
  assert.equal(validateNewPassword('12345'), 'auth.validation.passwordTooShort')
  assert.equal(validateNewPassword('123456'), null)
  assert.equal(MIN_PASSWORD_LENGTH, 6)
  const form = validateLoginForm({ email: 'bad-email', password: '' })
  assert.equal(form.ok, false, '两个字段都错时 ok 必须 false')
  assert.equal(form.email, 'auth.validation.emailFormat')
  assert.equal(form.password, 'auth.validation.passwordRequired')
  assert.equal(validateLoginForm({ email: EMAIL, password: 'x' }).ok, true)
})

// ───────────────────────── [2] 四类错误映射 ─────────────────────────

test('[2] 四类错误：凭据 / 网络 / 服务端维护 / 未知，文案键互不相同', () => {
  assert.equal(classifyAuthError(errBody('invalidCredentials', 'consumeErrUnauthorized', 401)), 'credentials')
  assert.equal(classifyAuthError(errBody('network', 'consumeErrNetwork')), 'network')
  assert.equal(classifyAuthError(errBody('timeout', 'consumeErrTimeout')), 'network')
  assert.equal(classifyAuthError(errBody('server', 'consumeErrServerUnavailable', 500)), 'maintenance')
  assert.equal(classifyAuthError(errBody('server', 'consumeErrServerUnavailable', 503)), 'maintenance')
  assert.equal(classifyAuthError(null), 'unknown')
  // Issue #194 ④：没有可识别正文的 4xx 以前落 `badInput`（「提交的内容不符合要求」），
  // 现在单独成档 `unrecognized`（「服务端未能识别该请求」）—— 不把服务端的沉默算成用户填错。
  assert.equal(classifyAuthError(errBody('badResponse', 'consumeErrUnknown', 418)), 'unrecognized')

  const keys = new Set([
    errorCopyKey('credentials'),
    errorCopyKey('network'),
    errorCopyKey('maintenance'),
    errorCopyKey('unknown'),
  ])
  assert.equal(keys.size, 4, '四类必须四种文案，否则「分类」等于没做')
  for (const key of keys) {
    assert.match(key, /^auth\.error\./)
  }
  assert.deepEqual(
    ['credentials', 'network', 'maintenance', 'unknown', 'rateLimited', 'suspended'].map(groupLoginError),
    ['credentials', 'network', 'maintenance', 'unknown', 'unknown', 'unknown'],
    '登录页只把这四类当作主分类，其余归「未知」但文案各自独立',
  )
})

test('[2] 负向对照：5xx 绝不读后端原文 message，必须归服务端维护', () => {
  const body = { ...errBody('server', 'consumeErrServerUnavailable', 502), message: '邮箱或密码不正确' }
  assert.equal(classifyAuthError(body), 'maintenance', '服务端挂了还说密码错是最恶劣的误导')
  assert.equal(errorCopyKey(classifyAuthError(body)), 'auth.error.maintenance')
  // 反向自证：401 + invalidCredentials 必须归凭据错误
  assert.equal(classifyAuthError(errBody('invalidCredentials', 'consumeErrUnauthorized', 401)), 'credentials')
})

test('[2] @jingluo/account 错误枚举分流：403 分三种、429 单列、会话类错误不乱说成凭据错', () => {
  assert.equal(classifyAuthError(errBody('registerClosed', 'consumeErrForbidden', 403)), 'registerClosed')
  assert.equal(classifyAuthError(errBody('accountSuspended', 'consumeErrAccountDisabled', 403)), 'suspended')
  assert.equal(classifyAuthError(errBody('noPermission', 'consumeErrForbidden', 403)), 'unsupported')
  assert.equal(classifyAuthError(errBody('rateLimited', 'consumeErrRateLimited', 429)), 'rateLimited')
  assert.equal(classifyAuthError(errBody('emailTaken', 'consumeErrEmailTaken', 409)), 'emailTaken')
  // Issue #194 ④：本机存不下会话载荷，与用户输入无关 —— 以前落 `badInput`，现在单独成档。
  assert.equal(classifyAuthError(errBody('payloadTooLarge', 'consumeErrBadRequest', 413)), 'sessionTooLarge')
  assert.equal(classifyAuthError(errBody('noSession', 'consumeErrUnauthorized')), 'sessionExpired')
  assert.equal(classifyAuthError(errBody('notStored', 'consumeErrUnauthorized')), 'sessionExpired')
  assert.equal(classifyAuthError(errBody('staleResult', 'consumeErrCancelled')), 'superseded')
  assert.equal(isSilentError('superseded'), true, '换代丢弃的结果不许弹错')
  assert.equal(isSilentError('credentials'), false)
})

test('[2] 提交验证码这一步：码错归「验证码」，但限流/网络/维护原样保留', () => {
  assert.equal(classifyVerifyCodeError(errBody('invalidCredentials', 'consumeErrUnauthorized', 401)), 'verification')
  assert.equal(classifyVerifyCodeError(errBody('badResponse', 'consumeErrBadRequest', 400)), 'verification')
  assert.equal(classifyVerifyCodeError(errBody('rateLimited', 'consumeErrRateLimited', 429)), 'rateLimited')
  assert.equal(classifyVerifyCodeError(errBody('network', 'consumeErrNetwork')), 'network')
  assert.equal(classifyVerifyCodeError(errBody('server', 'consumeErrServerUnavailable', 503)), 'maintenance')
})

// ───────────────────────── [3] 提交中防重复 ─────────────────────────

test('[3] 登录：提交中拿不到第二次载荷，重复按下只留痕', () => {
  let state = createLoginState({ email: EMAIL, password: PASSWORD })
  assert.equal(canSubmitLogin(state), true)
  assert.deepEqual(loginSubmission(state), { email: EMAIL, password: PASSWORD })

  state = reduceLogin(state, { type: 'submit' })
  assert.equal(state.submitting, true)
  assert.equal(loginSubmission(state), null, '提交中必须发不出第二次请求')

  state = reduceLogin(state, { type: 'submit' })
  state = reduceLogin(state, { type: 'submit' })
  assert.equal(state.submitting, true, '重复按下不许把状态打回可提交')
  assert.equal(state.duplicateSubmits, 2, '重复按下要留痕（按钮 disabled 没接上时这里会涨）')
  assert.equal(loginSubmission(state), null)

  state = reduceLogin(state, { type: 'submitFailed', error: errBody('network', 'consumeErrNetwork') })
  assert.equal(state.submitting, false)
  assert.equal(loginErrorCopyKey(state), 'auth.error.network')
  assert.deepEqual(loginSubmission(state), { email: EMAIL, password: PASSWORD }, '失败之后必须能重试')
})

test('[3] 登录：本地校验不过时 submit 不进入提交态；密码不进错误对象', () => {
  let state = createLoginState({ email: 'bad', password: '' })
  state = reduceLogin(state, { type: 'submit' })
  assert.equal(state.submitting, false, '校验不过不许进入提交态')
  assert.equal(state.emailError, 'auth.validation.emailFormat')
  assert.equal(state.passwordError, 'auth.validation.passwordRequired')
  assert.equal(loginSubmission(state), null)

  // 成功之后密码必须被清掉：留在 state 里等于给下一次截屏/内存转储留一份明文
  state = createLoginState({ email: EMAIL, password: PASSWORD })
  state = reduceLogin(state, { type: 'submit' })
  state = reduceLogin(state, { type: 'submitSucceeded' })
  assert.equal(state.password, '')
  assert.equal(state.submitting, false)
  // 错误对象里不许出现密码原文
  const failed = reduceLogin(createLoginState({ email: EMAIL, password: PASSWORD }), {
    type: 'submitFailed',
    error: errBody('invalidCredentials', 'consumeErrUnauthorized', 401),
  })
  const withoutPasswordField = JSON.stringify({ ...failed, password: '' })
  assert.equal(withoutPasswordField.includes(PASSWORD), false, '错误路径不许把密码写进任何其它字段（如错误体/message）')
  assert.equal(failed.errorCategory, 'credentials', '状态里只留分类，不留服务端原文')
  assert.equal('error' in failed, false, '错误体不许挂在状态上（它可能回显请求内容）')
})

test('[3] 注册 / 2FA / 重置：三种表单同样只发一次', () => {
  let reg = createRegisterState({ email: EMAIL, password: PASSWORD, verifyCode: '123456' })
  assert.ok(registerSubmission(reg))
  reg = reduceRegister(reg, { type: 'submit' })
  assert.equal(registerSubmission(reg), null)
  reg = reduceRegister(reg, { type: 'submit' })
  assert.equal(reg.duplicateSubmits, 1)

  let tf = createTwoFactorState({ email: EMAIL, challengeToken: 'ch-1' })
  tf = reduceTwoFactor(tf, { type: 'codeChanged', value: '123456' })
  assert.deepEqual(twoFactorSubmission(tf), { email: EMAIL, code: '123456', challengeToken: 'ch-1' })
  tf = reduceTwoFactor(tf, { type: 'submit' })
  assert.equal(twoFactorSubmission(tf), null)
  tf = reduceTwoFactor(tf, { type: 'submit' })
  assert.equal(tf.duplicateSubmits, 1)

  let reset = createPasswordResetState({ email: EMAIL })
  reset = reducePasswordReset(reset, { type: 'submitRequest' })
  assert.equal(reset.submitting, true)
  assert.equal(resetRequestSubmission(reset), null)
})

// ───────────────────────── [4] 发码倒计时状态机 ─────────────────────────

test('[4] 倒计时：60s 递减、到 0 才启用、发起失败不起跳', () => {
  assert.equal(VERIFY_CODE_COOLDOWN_SECONDS, 60, '后端口径是 5/min，本地按 60s')
  let state = createRegisterState({ email: EMAIL, password: PASSWORD, cooldown: idleCooldown(T0) })
  assert.equal(cooldownSeconds(state), 0)
  assert.equal(isCooldownActive(state.cooldown), false)
  assert.equal(canSendCode(state), true)
  assert.equal(sendCodeButtonLabelKey(state), 'auth.register.sendCode')

  state = reduceRegister(state, { type: 'sendCodePressed', nowMs: T0 })
  assert.equal(state.sendingCode, true)
  assert.equal(canSendCode(state), false, '发送中不许再发')

  state = reduceRegister(state, { type: 'sendCodeSucceeded', nowMs: T0, email: EMAIL })
  assert.equal(state.sendingCode, false)
  assert.equal(cooldownSeconds(state), 60, '刚发起就是满 60 秒')
  assert.equal(sendCodeButtonLabelKey(state), 'auth.register.resendIn')
  assert.equal(state.codeSentTo, EMAIL)

  const ladder = [1, 30, 59].map((seconds) => cooldownRemainingSeconds(tickCooldown(state.cooldown, T0 + seconds * 1000)))
  assert.deepEqual(ladder, [59, 30, 1], '逐秒递减必须单调')
  assert.equal(cooldownRemainingSeconds(tickCooldown(state.cooldown, T0 + 60_000)), 0, '整 60 秒到 0')
  assert.equal(cooldownRemainingSeconds(tickCooldown(state.cooldown, T0 + 90_000)), 0, '过了也不能变负')

  state = reduceRegister(state, { type: 'tick', nowMs: T0 + 60_000 })
  assert.equal(canSendCode(state), true, '到 0 必须重新启用')
  assert.equal(sendCodeButtonLabelKey(state), 'auth.register.sendCode')

  // 倒计时中硬按：不产生第二次请求，只留痕
  state = reduceRegister(state, { type: 'tick', nowMs: T0 + 1000 })
  const before = state.blockedSendCodeRequests
  state = reduceRegister(state, { type: 'sendCodePressed', nowMs: T0 + 1000 })
  assert.equal(state.sendingCode, false, '倒计时中点了不许真的发')
  assert.equal(state.blockedSendCodeRequests, before + 1)
})

test('[4] 发码失败：限流单独一格，绝不显示成「验证码错误」', () => {
  let state = createRegisterState({ email: EMAIL, password: PASSWORD, cooldown: idleCooldown(T0) })
  state = reduceRegister(state, { type: 'sendCodePressed', nowMs: T0 })
  state = reduceRegister(state, {
    type: 'sendCodeFailed',
    error: errBody('rateLimited', 'consumeErrRateLimited', 429),
    nowMs: T0,
  })
  assert.equal(state.sendingCode, false)
  assert.equal(state.sendCodeErrorCategory, 'rateLimited')
  assert.equal(sendCodeRateLimited(state), true)
  assert.equal(sendCodeErrorCopyKey(state), 'auth.error.rateLimitedIn', '429 要把等待秒数说出来（#129）')
  assert.equal(sendCodeErrorParams(state).seconds, 60, '服务端没给 Retry-After → 回退 60 秒（基准同值）')
  assert.notEqual(sendCodeErrorCopyKey(state), 'auth.error.verification', '限流说成验证码错会让用户一直重发')
  assert.equal(registerErrorCopyKey(state), '', '发码失败不许污染「提交注册」那一格')
  assert.equal(cooldownRemainingSeconds(state.cooldown), 60, '429 起跳倒计时：按钮自己禁用，用户不再撞第二次')
  // 服务端给了 Retry-After 就按它倒计时，不按 60 秒拍脑袋
  let slow = createRegisterState({ email: EMAIL, password: PASSWORD, cooldown: idleCooldown(T0) })
  slow = reduceRegister(slow, { type: 'sendCodePressed', nowMs: T0 })
  slow = reduceRegister(slow, {
    type: 'sendCodeFailed',
    error: errBody('rateLimited', 'consumeErrRateLimited', 429, 120),
    nowMs: T0,
  })
  assert.equal(cooldownRemainingSeconds(slow.cooldown), 120, '服务端说 120 秒就锁 120 秒')
  assert.equal(sendCodeErrorParams(slow).seconds, 120)
  // 内容类失败不起跳（写错邮箱的人不该被锁 60 秒）
  let content = createRegisterState({ email: EMAIL, password: PASSWORD, cooldown: idleCooldown(T0) })
  content = reduceRegister(content, { type: 'sendCodePressed', nowMs: T0 })
  content = reduceRegister(content, {
    type: 'sendCodeFailed',
    error: errBody('badResponse', 'consumeErrBadRequest', 400),
    nowMs: T0,
  })
  assert.equal(cooldownRemainingSeconds(content.cooldown), 0, '内容类失败不起跳')
  // 负向对照：验证码提交步骤的 400 才走验证码文案
  assert.equal(classifyVerifyCodeError(errBody('badResponse', 'consumeErrBadRequest', 400)), 'verification')
})

test('[4] 验证码输入归一化：只留数字，最多 6 位', () => {
  assert.equal(filterVerifyCode(' 12a34-56 78 '), '123456')
  assert.equal(filterVerifyCode('邮件正文 验证码 654321 有效'), '654321')
  assert.equal(validateVerifyCode(''), 'auth.validation.codeRequired')
  assert.equal(validateVerifyCode('12345'), 'auth.validation.codeFormat')
  assert.equal(validateVerifyCode('123456'), null)
})

// ───────────────────────── [5] 两步验证 ─────────────────────────

test('[5] 2FA：6 位码必须填满才可提交，错误归「验证码」，支持返回且意图位要消费', () => {
  let state = createTwoFactorState({ email: EMAIL, challengeToken: 'ch-42' })
  assert.equal(canSubmitTwoFactor(state), false, '空码不许提交')
  state = reduceTwoFactor(state, { type: 'codeChanged', value: '12345' })
  assert.equal(canSubmitTwoFactor(state), false, '5 位不许提交')
  state = reduceTwoFactor(state, { type: 'codeChanged', value: '1234567' })
  assert.equal(state.code, '123456', '第 7 位必须被截掉')

  state = reduceTwoFactor(state, { type: 'submit' })
  assert.equal(state.submitting, true)
  state = reduceTwoFactor(state, { type: 'submitFailed', error: errBody('invalidCredentials', 'consumeErrUnauthorized', 401) })
  assert.equal(state.errorCategory, 'verification')
  assert.equal(twoFactorErrorCopyKey(state), 'auth.error.verification')

  // 服务端维护时必须说实话，不能变成「验证码错」
  state = reduceTwoFactor(state, { type: 'submitFailed', error: errBody('server', 'consumeErrServerUnavailable', 503) })
  assert.equal(twoFactorErrorCopyKey(state), 'auth.error.maintenance')

  state = reduceTwoFactor(state, { type: 'back' })
  assert.equal(state.backRequested, true, '返回是显式意图')
  assert.equal(state.submitting, false, '返回后不许留在「正在验证」')
  assert.equal(state.errorCategory, null)
  state = reduceTwoFactor(state, { type: 'backHandled' })
  assert.equal(state.backRequested, false, '意图位不消费会导致登录页与 2FA 页来回弹')
})

test('[5] 2FA 允许空 challenge_token（如实反映上游：W13 的 login 不透出票据）', () => {
  const state = createTwoFactorState({ email: EMAIL })
  const filled = reduceTwoFactor(state, { type: 'codeChanged', value: '123456' })
  assert.deepEqual(twoFactorSubmission(filled), { email: EMAIL, code: '123456', challengeToken: '' })
})

// ───────────────────────── [6] 找回密码 ─────────────────────────

test('[6] 找回密码：发码成功进入第二步；重置要码 + 新密码；发码错误同样单列', () => {
  let state = createPasswordResetState({ email: EMAIL, cooldown: idleCooldown(T0) })
  assert.equal(state.step, 'request')
  assert.deepEqual(resetRequestSubmission(state), { email: EMAIL })

  state = reducePasswordReset(state, { type: 'sendCodePressed', nowMs: T0 })
  state = reducePasswordReset(state, { type: 'sendCodeSucceeded', nowMs: T0, email: EMAIL })
  assert.equal(state.step, 'confirm', '发码成功直接进第二步')
  assert.equal(cooldownRemainingSeconds(state.cooldown), 60)

  state = reducePasswordReset(state, { type: 'codeChanged', value: '654321' })
  state = reducePasswordReset(state, { type: 'newPasswordChanged', value: 'short' })
  assert.equal(canSubmitResetConfirm(state), false, '密码太短不许提交')
  state = reducePasswordReset(state, { type: 'newPasswordChanged', value: 'Example456!' })
  assert.deepEqual(resetConfirmSubmission(state), { token: '654321', password: 'Example456!' })

  state = reducePasswordReset(state, { type: 'submitConfirm' })
  assert.equal(resetConfirmSubmission(state), null)
  state = reducePasswordReset(state, { type: 'resetSucceeded' })
  assert.equal(state.done, true)
  assert.equal(state.newPassword, '', '成功之后清掉新密码明文')

  let limited = createPasswordResetState({ email: EMAIL, cooldown: idleCooldown(T0) })
  limited = reducePasswordReset(limited, { type: 'sendCodeFailed', error: errBody('rateLimited', 'consumeErrRateLimited', 429, 30), nowMs: T0 })
  assert.equal(sendResetCodeErrorCopyKey(limited), 'auth.error.rateLimitedIn', '429 带秒数文案（#129）')
  assert.equal(sendResetCodeErrorParams(limited).seconds, 30, '服务端说 30 秒就按 30 秒')
  assert.equal(resetCooldownSeconds(limited), 30, '找回密码页 429 同样起倒计时')
})

test('[6] 两步验证页与找回密码页的「返回」都不执行导航（只有意图位）', () => {
  const tf = reduceTwoFactor(createTwoFactorState({ email: EMAIL }), { type: 'back' })
  assert.equal(typeof tf.backRequested, 'boolean')
  const reset = reducePasswordReset(
    createPasswordResetState({ email: EMAIL, step: 'confirm', code: '123456' }),
    { type: 'backToRequest' },
  )
  assert.equal(reset.step, 'request', '重置页的返回是回到「填邮箱」这一步')
  assert.equal(reset.code, '')
})

// ───────────────────────── [7] 认领历史额度 ─────────────────────────

const makeClaim = ({ enabled = true, quotaYuan = 12.5, ok = true, epochRef = { current: 1 }, onFingerprint = null } = {}) => {
  const log = []
  const claim = createPostLoginClaim({
    enabled,
    writeDeviceFingerprint: async () => {
      log.push('fingerprint')
      if (onFingerprint !== null) {
        onFingerprint(epochRef)
      }
      return 'fp-1'
    },
    claimRequest: async (deviceFp) => {
      log.push(`claim:${String(deviceFp)}`)
      return ok ? { ok: true, quotaYuan } : { ok: false, message: 'nope' }
    },
    getSessionEpoch: () => epochRef.current,
  })
  return { claim, log, epochRef }
}

test('[7] 认领顺序：@开关关→零痕迹 @先写指纹 @再发请求 @落状态', async () => {
  const disabled = makeClaim({ enabled: false })
  const skipped = await disabled.claim.run()
  assert.equal(skipped.status, 'disabled')
  assert.deepEqual(disabled.log, [], '开关关着必须零痕迹：不写指纹、不发请求')
  assert.deepEqual(skipped.steps, [])
  assert.equal(skipped.notice.visible, false)

  const enabled = makeClaim({ quotaYuan: 12.5 })
  const outcome = await enabled.claim.run()
  assert.deepEqual(enabled.log, ['fingerprint', 'claim:fp-1'], '先写指纹、再发认领（顺序反了服务端读不到 deviceFp）')
  assert.deepEqual(outcome.steps, ['fingerprint', 'claim', 'state'])
  assert.equal(outcome.deviceFpWritten, true)
  assert.equal(outcome.status, 'claimed')
})

test('[7] 认领提示：> 0 元才提示，0 元 / 失败 / 换代 都不提示', async () => {
  const positive = await makeClaim({ quotaYuan: 12.5 }).claim.run()
  assert.equal(positive.notice.visible, true)
  assert.equal(positive.notice.messageKey, 'auth.quota.claimed')
  assert.equal(positive.notice.params.amount, '12.5 元', '金额与资料页同一种写法：元 + 一位小数')

  for (const quotaYuan of [0, null]) {
    const quiet = await makeClaim({ quotaYuan }).claim.run()
    assert.equal(quiet.notice.visible, false, `${String(quotaYuan)} 元不许提示（制造噪音）`)
    assert.equal(quiet.status, 'empty')
  }

  const failed = await makeClaim({ ok: false }).claim.run()
  assert.equal(failed.status, 'failed')
  assert.equal(failed.notice.visible, false, '失败不许弹提示：认领是锦上添花，不该打断刚成功的登录')

  // 纯函数层再验一次（不经过编排）
  assert.equal(toQuotaNotice({ status: 'claimed', quotaYuan: 0, claimEpoch: 1, message: null }).visible, false)
  // 边界：0.04 元 > 0（确实认领到了东西），但显示成一位小数是「0.0 元」——
  // 这正是「金额用 > 0 判断、不用显示文本判断」的原因，否则 0.04 元会被误判为「没认领到」。
  const tiny = toQuotaNotice({ status: 'claimed', quotaYuan: 0.04, claimEpoch: 1, message: null })
  assert.equal(tiny.visible, true)
  assert.equal(tiny.params.amount, '0.0 元')
  assert.equal(toQuotaNotice(null).visible, false)
  assert.equal(HIDDEN_QUOTA_NOTICE.visible, false)
})

test('[7] 认领提示可关闭，且关闭是终局', async () => {
  const outcome = await makeClaim({ quotaYuan: 8 }).claim.run()
  const closed = dismissQuotaNotice(outcome.notice)
  assert.equal(closed.visible, false)
  assert.equal(closed.messageKey, '')
  assert.equal(closed.amountYuan, null)
})

test('[7] 认领中途切号：结果整体丢弃（A 的额度不许落到 B 的界面上）', async () => {
  const epochRef = { current: 1 }
  // 写指纹期间用户切号 → 认领请求根本不该发
  const switchedDuringFingerprint = makeClaim({
    quotaYuan: 99,
    epochRef,
    onFingerprint: (ref) => {
      ref.current = 2
    },
  })
  const first = await switchedDuringFingerprint.claim.run()
  assert.equal(first.status, 'superseded')
  assert.deepEqual(switchedDuringFingerprint.log, ['fingerprint'], '换代之后不许再发认领请求')
  assert.equal(first.notice.visible, false)
})

// ───────────────────────── [8] 切号与缓存隔离（委托 @jingluo/account AccountsService） ─────────────────────────

const createFakeAccounts = ({ onClearAccountCache = null, revokeResult = null } = {}) => {
  const calls = []
  let snapshot = signedOutSnapshot()
  const service = {
    calls,
    getSnapshot: () => snapshot,
    setSnapshot: (next) => {
      snapshot = next
    },
    login: async (input) => {
      calls.push(['login', typeof input.password === 'string'])
      snapshot = signedInSnapshot()
      return { ok: true, snapshot }
    },
    loginTwoFactor: async (input) => {
      calls.push(['loginTwoFactor', input.challengeToken])
      snapshot = signedInSnapshot()
      return { ok: true, snapshot }
    },
    register: async () => {
      calls.push(['register'])
      snapshot = signedInSnapshot()
      return { ok: true, snapshot }
    },
    logout: async () => {
      const prevId = snapshot.identity?.accountId ?? null
      calls.push(['logout', prevId])
      if (prevId !== null && onClearAccountCache !== null) {
        await onClearAccountCache(prevId)
      }
      snapshot = signedOutSnapshot()
      return snapshot
    },
    switchAccount: async (accountId) => {
      const prevId = snapshot.identity?.accountId ?? null
      calls.push(['switchAccount', prevId, accountId])
      if (prevId !== null && prevId !== accountId && onClearAccountCache !== null) {
        await onClearAccountCache(prevId)
      }
      snapshot = signedInSnapshot({ accountId, email: `${accountId}@example.com`, epoch: snapshot.epoch + 1 })
      return { ok: true, snapshot }
    },
    revokeAllSessions: async () => {
      calls.push(['revokeAllSessions'])
      if (revokeResult !== null) {
        return revokeResult
      }
      const prevId = snapshot.identity?.accountId ?? null
      if (prevId !== null && onClearAccountCache !== null) {
        await onClearAccountCache(prevId)
      }
      snapshot = signedOutSnapshot()
      return { ok: true, snapshot }
    },
  }
  return service
}

const createSimpleCache = () => {
  const entries = new Map()
  return {
    put: (key, accountId, value) => entries.set(key, { accountId, value }),
    read: (key) => entries.get(key)?.value ?? null,
    clearAccount: async (accountId) => {
      let cleared = 0
      for (const [key, item] of entries.entries()) {
        if (item.accountId === accountId) {
          entries.delete(key)
          cleared += 1
        }
      }
      return cleared
    },
    size: () => entries.size,
  }
}

test('[8] 切号必须委托 AccountsService 清掉上一个账号的余额 / 卡密 / 消费记录，且不许动别人的', async () => {
  const cache = createSimpleCache()
  cache.put('wallet.balance', 'acc-A', { balanceUsd: 120 })
  cache.put('purchase.cards', 'acc-A', [{ id: 'card-1' }])
  cache.put('consume.records', 'acc-A', [{ id: 'rec-1' }])
  cache.put('balance:acc-B', 'acc-B', { balanceUsd: 999 })

  const accounts = createFakeAccounts({
    onClearAccountCache: (id) => cache.clearAccount(id),
  })
  accounts.setSnapshot(signedInSnapshot({ accountId: 'acc-A' }))
  const session = createAccountSession({
    accounts: asAccountsServiceLike(accounts),
    nowMs: () => T0,
  })

  const outcome = await session.switchAccount('acc-B')
  assert.equal(outcome.result.ok, true)
  assert.equal(session.getSnapshot().identity?.accountId, 'acc-B')
  assert.equal(cache.read('wallet.balance'), null, 'A 的余额不许留着')
  assert.equal(cache.read('purchase.cards'), null, 'A 的卡密不许留着')
  assert.equal(cache.read('consume.records'), null, 'A 的消费记录不许留着')
  assert.notEqual(cache.read('balance:acc-B'), null, 'B 自己的缓存必须原样保留（不许 clearAll）')
})

// ───────────────────────── [9] 退出登录 / 退出所有设备 ─────────────────────────

test('[9] 退出登录：委托 AccountsService 清会话与缓存、提示归零', async () => {
  const cache = createSimpleCache()
  cache.put('wallet.balance', 'acc-A', { balanceUsd: 5 })
  const accounts = createFakeAccounts({
    onClearAccountCache: (id) => cache.clearAccount(id),
  })
  accounts.setSnapshot(signedInSnapshot({ accountId: 'acc-A' }))

  const session = createAccountSession({
    accounts: asAccountsServiceLike(accounts),
    nowMs: () => T0,
  })
  const outcome = await session.signOut()
  assert.equal(outcome.ok, true)
  assert.equal(cache.size(), 0, '缓存必须清空')
  assert.equal(session.getQuotaNotice().visible, false)
  assert.equal(session.getSnapshot().phase, 'signedOut', '退出后快照必须是未登录（界面据此回登录页）')
})

test('[9] 退出所有设备：先吊销再清本地；吊销失败也必须清本地并如实返回 i18nKey', async () => {
  const accounts = createFakeAccounts()
  accounts.setSnapshot(signedInSnapshot({ accountId: 'acc-A' }))
  const session = createAccountSession({
    accounts: asAccountsServiceLike(accounts),
    nowMs: () => T0,
  })
  const outcome = await session.signOutAllDevices()
  assert.equal(outcome.ok, true)
  assert.equal(outcome.remoteRevoked, true)
  assert.equal(outcome.i18nKey, null)
  assert.equal(accounts.calls[0][0], 'revokeAllSessions')

  // 吊销失败：仍调用本地 logout 清干净，但如实报告 remoteRevoked: false 与 i18nKey
  const failingAccounts = createFakeAccounts({
    revokeResult: { ok: false, error: errBody('server', 'consumeErrServerUnavailable', 503) },
  })
  failingAccounts.setSnapshot(signedInSnapshot({ accountId: 'acc-A' }))
  const failing = createAccountSession({
    accounts: asAccountsServiceLike(failingAccounts),
    nowMs: () => T0,
  })
  const failed = await failing.signOutAllDevices()
  assert.equal(failed.ok, true)
  assert.equal(failed.remoteRevoked, false)
  assert.equal(failed.i18nKey, 'consumeErrServerUnavailable')
  assert.deepEqual(
    failingAccounts.calls.map((c) => c[0]),
    ['revokeAllSessions', 'logout'],
    '远端吊销失败后仍必须执行本地 logout 清干净',
  )
  assert.equal(failing.getSnapshot().phase, 'signedOut')
})

test('[9] 登录不再触发旧历史额度认领（已移除 /api/v1/legacy/claim）', async () => {
  const accounts = createFakeAccounts()
  const session = createAccountSession({
    accounts: asAccountsServiceLike(accounts),
    nowMs: () => T0,
  })
  const outcome = await session.signIn({ email: EMAIL, password: PASSWORD })
  assert.equal(outcome.result.ok, true)
  assert.equal(session.getQuotaNotice().visible, false, '已移除旧额度认领，登录不弹认领提示')
  session.dismissQuotaNotice()
  assert.equal(session.getQuotaNotice().visible, false)
})

// ───────────────────────── [10] 安全存储 ─────────────────────────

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

const sampleSession = (accountId = 'acc-A') => ({
  identity: { accountId, email: EMAIL, displayName: 'Test' },
  token: { accessToken: `SECRET-token-${accountId}`, refreshToken: `SECRET-refresh-${accountId}`, expiresAtMs: T0 + 3_600_000 },
})

test('[10] token 只落进安全 KV：读写往返、索引维护、清账号不动别人', async () => {
  const kv = createMemoryKv()
  const store = createSecureSessionStore(kv)
  await store.writeSession(sampleSession('acc-A'))
  await store.writeSession(sampleSession('acc-B'))
  await store.writeModelKey('acc-A', 'sk-user-key')

  const back = await store.readSession('acc-A')
  assert.equal(back.token.accessToken, 'SECRET-token-acc-A')
  assert.deepEqual([...(await store.listAccountIds())].sort(), ['acc-A', 'acc-B'])
  assert.equal(await store.readModelKey('acc-A'), 'sk-user-key')
  assert.equal(await store.readModelKey('acc-B'), null, '模型 Key 槽必须按账号隔离')

  const keys = [...kv.map.keys()]
  assert.equal(keys.filter((key) => key.includes('session:')).length, 2)
  assert.equal(keys.filter((key) => key.includes('modelkey:')).length, 1)
  assert.ok(keys.includes('jingluo:acct:v1:index'))

  await store.dropSession('acc-A')
  await store.writeModelKey('acc-A', null)
  assert.equal(await store.readSession('acc-A'), null)
  assert.equal(await store.readModelKey('acc-A'), null)
  assert.deepEqual(await store.listAccountIds(), ['acc-B'], '索引必须同步剔除')
  assert.notEqual(await store.readSession('acc-B'), null, '清 A 不许影响 B')
})

test('[10] 超大会话写入前拒绝且错误不含 token', async () => {
  const kv = createMemoryKv()
  const store = createSecureSessionStore(kv)
  const session = sampleSession('acc-A')

  // 超大会话必须在写之前失败（SessionPayloadTooLargeError），且错误信息不含 token 原文
  const huge = { ...session, token: { ...session.token, accessToken: `SECRET-token-${'x'.repeat(DEFAULT_MAX_SESSION_BYTES)}` } }
  await assert.rejects(
    () => store.writeSession(huge),
    (error) => {
      assert.match(String(error.message), /exceeds|limit/)
      assert.equal(String(error.message).includes('SECRET-token'), false, '错误文案里不许出现 token')
      return true
    },
  )
  assert.equal(await store.readSession('acc-A'), null, '失败之后不许留下半条会话')
})

// ───────────────────────── [11] 账号状态 / 资料页 ─────────────────────────

test('[11] 三态：已登录 / 未登录 / token 过期（过期不许显示成未登录）', () => {
  assert.equal(selectViewerState(signedOutSnapshot(), T0), 'signedOut')
  assert.equal(selectViewerState(signedInSnapshot({ expiresAtMs: T0 + 1000 }), T0), 'signedIn')
  assert.equal(selectViewerState(signedInSnapshot({ expiresAtMs: T0 }), T0), 'tokenExpired')
  assert.equal(selectViewerState(signedInSnapshot({ expiresAtMs: T0 - 1 }), T0), 'tokenExpired')

  const expired = selectAccountStatusView(signedInSnapshot({ expiresAtMs: T0 - 1 }), T0)
  assert.equal(expired.state, 'tokenExpired')
  assert.equal(expired.allowsAccountActions, false, '过期必须挡住账号操作')
  assert.equal(expired.actionKey, 'auth.status.relogin')
  assert.notEqual(expired.titleKey, 'auth.status.signedOut', '过期不许写成「未登录」')
  assert.equal(selectAccountStatusView(signedInSnapshot(), T0).allowsAccountActions, true)
})

test('[11] 资料页：邮箱 / 绑定 / 余额（两位小数，符号 ¥，数值不换算），绑定按钮如实置灰', () => {
  assert.equal(formatUsd(12.34), '¥12.34')
  assert.equal(formatUsd(12.5), '¥12.50')
  assert.equal(formatUsd(0), '¥0.00')
  assert.equal(formatUsd(1234.56), '¥1,234.56')
  assert.equal(formatUsd(Number.NaN), null)
  assert.equal(formatUsd(Number.POSITIVE_INFINITY), null)
  assert.equal(formatYuan(12.34), '12.3 元')

  const view = selectProfileView(
    signedInSnapshot(),
    { email: EMAIL, emailVerified: true, balanceUsd: 12.34 },
    T0,
  )
  const byId = Object.fromEntries(view.rows.map((row) => [row.id, row]))
  assert.equal(byId.email.value, EMAIL)
  assert.equal(byId.balance.value, '¥12.34')
  assert.equal(byId.binding.valueKey, 'auth.profile.bindingUnsupported', '绑定不支持必须如实说，不许留个点了没反应的按钮')
  assert.equal(view.bindingAction.enabled, false)
  assert.match(view.bindingAction.disabledReasonKey, /^auth\.profile\./)

  // 读不到余额：不许显示 $0.00（那会让用户以为钱没了）
  const unknown = selectProfileView(signedInSnapshot(), { email: EMAIL, emailVerified: null, balanceUsd: null }, T0)
  const unknownBalance = unknown.rows.find((row) => row.id === 'balance')
  assert.equal(unknownBalance.valueKey, 'auth.profile.balanceUnknown')
  assert.equal(unknownBalance.value, null)
  assert.equal(unknown.balanceText, null)

  // 未登录：不许出现任何余额数字
  const guest = selectProfileView(signedOutSnapshot(), null, T0)
  assert.equal(guest.rows.find((row) => row.id === 'email').valueKey, 'auth.profile.guest')
  assert.equal(guest.balanceText, null)

  // 负向对照：绑定接口接线之后才允许变可用
  const supported = selectProfileView(signedInSnapshot(), { email: EMAIL, emailVerified: false, balanceUsd: 1 }, T0, {
    bindingSupported: true,
  })
  assert.equal(supported.bindingAction.enabled, true)
  assert.equal(supported.rows.find((row) => row.id === 'binding').valueKey, 'auth.profile.bindingUnbound')
})

// ───────────────────────── [12] i18n 片段 ─────────────────────────

test('[12] i18n 片段：zh / en 键集合完全一致，且全部带 auth. 前缀', () => {
  const zhKeys = Object.keys(i18nFragment.zh).sort()
  const enKeys = Object.keys(i18nFragment.en).sort()
  assert.deepEqual(zhKeys, enKeys, 'zh / en 键集合必须一致（缺一个就会冒出中文或 ⟦missing:…⟧）')
  assert.ok(zhKeys.length >= 60, `文案键太少（${zhKeys.length}）`)
  for (const key of zhKeys) {
    assert.match(key, /^auth\./, `键名必须以 auth. 开头：${key}`)
    assert.notEqual(String(i18nFragment.zh[key]).trim(), '')
    assert.notEqual(String(i18nFragment.en[key]).trim(), '')
  }
  // 四类错误文案必须在片段里真实存在（否则界面会退化成 ⟦missing:…⟧）
  for (const key of ['auth.error.credentials', 'auth.error.network', 'auth.error.maintenance', 'auth.error.unknown']) {
    assert.ok(zhKeys.includes(key), `缺少错误文案：${key}`)
  }
  // 文案里不许出现「额度」这种模糊词来指代余额
  assert.equal(String(i18nFragment.zh['auth.profile.balance']).includes('额度'), false)
})

test('[12] 本域所有文案键都能在片段里找到（防手滑打错键名）', () => {
  const known = new Set(Object.keys(i18nFragment.zh))
  const referenced = new Set()
  const collect = (value) => {
    if (typeof value === 'string' && value.startsWith('auth.')) {
      referenced.add(value)
    }
  }
  for (const state of [
    createLoginState({ email: EMAIL, password: PASSWORD, errorCategory: 'credentials' }),
    createRegisterState({ errorCategory: 'credentials', sendCodeErrorCategory: 'rateLimited' }),
    createTwoFactorState({ errorCategory: 'verification' }),
    createPasswordResetState({ errorCategory: 'verification', sendCodeErrorCategory: 'rateLimited' }),
  ]) {
    collect(loginErrorCopyKey(state))
    collect(registerErrorCopyKey(state))
    collect(sendCodeErrorCopyKey(state))
    collect(twoFactorErrorCopyKey(state))
    collect(sendResetCodeErrorCopyKey(state))
  }
  for (const category of ['credentials', 'network', 'maintenance', 'unknown', 'rateLimited', 'verification', 'emailTaken', 'registerClosed', 'suspended', 'sessionExpired', 'badInput', 'sessionTooLarge', 'unrecognized', 'unsupported']) {
    collect(errorCopyKey(category))
  }
  collect(selectAccountStatusView(signedOutSnapshot(), T0).detailKey)
  collect(selectAccountStatusView(signedInSnapshot({ expiresAtMs: T0 - 1 }), T0).actionKey)
  for (const row of selectProfileView(signedInSnapshot(), { email: EMAIL, emailVerified: null, balanceUsd: null }, T0).rows) {
    collect(row.valueKey)
  }
  collect(toQuotaNotice({ status: 'claimed', quotaYuan: 3, claimEpoch: 1, message: null }).messageKey)
  collect(sendCodeButtonLabelKey(createRegisterState()))

  const missing = [...referenced].filter((key) => !known.has(key))
  assert.deepEqual(missing, [], `这些键在片段里不存在：${missing.join(', ')}`)
  assert.ok(referenced.size >= 12, `只收集到 ${referenced.size} 个键，说明收集器没跑起来`)
})

// ───────────────────────── [13] 静态守卫 ─────────────────────────

/** 递归收集本域源码 */
const walkAccounts = () => {
  const out = []
  const walk = (dir) => {
    for (const entry of readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
      const childRel = `${dir}/${entry.name}`
      if (entry.isDirectory()) {
        walk(childRel)
      } else if (/\.tsx?$/.test(entry.name)) {
        out.push({ file: childRel, source: readFileSync(path.join(ROOT, childRel), 'utf8') })
      }
    }
  }
  walk(ACCOUNTS_SRC)
  return out
}

const blankCommentsAndStrings = (source) => {
  let out = ''
  let i = 0
  let quote = ''
  while (i < source.length) {
    const ch = source[i]
    const next = source[i + 1]
    if (quote) {
      if (ch === '\\') {
        out += '  '
        i += 2
        continue
      }
      if (ch === quote) {
        quote = ''
        out += ch
        i += 1
        continue
      }
      out += ch === '\n' ? '\n' : ' '
      i += 1
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch
      out += ch
      i += 1
      continue
    }
    if (ch === '/' && next === '/') {
      while (i < source.length && source[i] !== '\n') {
        out += ' '
        i += 1
      }
      continue
    }
    if (ch === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2)
      const stop = end === -1 ? source.length : end + 2
      out += source.slice(i, stop).replace(/[^\n]/g, ' ')
      i = stop
      continue
    }
    out += ch
    i += 1
  }
  return out
}

test('[13] 本域源码零 console（不把明文密码 / token 写进任何日志）', () => {
  const sources = walkAccounts()
  assert.ok(sources.length >= 10, `扫到的文件太少（${sources.length}），先确认目录没走错`)
  const offenders = sources.filter(({ source }) => /\bconsole\s*\./.test(blankCommentsAndStrings(source)))
  assert.deepEqual(offenders.map((entry) => entry.file), [], '账号界面源码里出现 console 就等于把凭据写进日志')
  // 负向对照：扫描器本身有效
  assert.equal(/\bconsole\s*\./.test(blankCommentsAndStrings('console.log(password)')), true)
  assert.equal(/\bconsole\s*\./.test(blankCommentsAndStrings('// console.log 只在注释里')), false)
})

test('[13] ViewModel 纯性：无 Date / 定时器 / 随机（时间只从事件来）', () => {
  const rules = [
    ['Date', /\bDate\b/],
    ['setTimeout', /\bsetTimeout\b/],
    ['setInterval', /\bsetInterval\b/],
    ['Math.random', /\bMath\s*\.\s*random\b/],
    ['performance', /\bperformance\s*\.\s*now\b/],
  ]
  const vmSources = walkAccounts().filter(({ file }) => file.endsWith('ViewModel.ts'))
  assert.ok(vmSources.length >= 5, `ViewModel 太少（${vmSources.length}）`)
  const findings = []
  for (const { file, source } of vmSources) {
    const code = blankCommentsAndStrings(source)
    for (const [name, pattern] of rules) {
      if (pattern.test(code)) {
        findings.push({ file, name })
      }
    }
  }
  assert.deepEqual(findings, [], 'ViewModel 里出现时钟或定时器，倒计时/过期就会变成碰运气')
  // 负向对照
  const sample = blankCommentsAndStrings('const at = Date.now()\nsetInterval(fn, 1000)\nMath.random()')
  assert.equal(rules.filter(([, pattern]) => pattern.test(sample)).length, 3)
})

test('[13] 安全口径静态检查：presentation 不碰 AsyncStorage / IndexedDB / localStorage', () => {
  const offenders = walkAccounts().filter(({ source }) => {
    const code = blankCommentsAndStrings(source)
    return /async[-\s]?storage/i.test(code) || /\bidb\b/.test(code) || /\blocalStorage\b/.test(code) || /\bindexedDB\b/.test(code)
  })
  assert.deepEqual(offenders.map((entry) => entry.file), [], 'token 只能进 SecureStore：出现 AsyncStorage / IDB / localStorage 即违规')
})

test('[13] 没有把真实账号密码写进本域源码或用例', () => {
  // 任务书点名的纪律：任何 fixture 只许用 test@example.com / Example123!
  // 片段拼串：用例自身不得出现真实账号特征，否则这条自检会命中自己
  const forbidden = [new RegExp('2067' + '922098'), new RegExp('@' + 'qq\.com')]
  for (const { file, source } of walkAccounts()) {
    for (const pattern of forbidden) {
      assert.equal(pattern.test(source), false, `${file} 里出现了真实账号痕迹：${String(pattern)}`)
    }
  }
  const self = readFileSync(new URL(import.meta.url), 'utf8')
  assert.equal(new RegExp('2067' + '922098').test(self), false, '用例里不许出现真实账号')
  assert.equal(new RegExp('@' + 'qq\.com').test(self), false)
})
