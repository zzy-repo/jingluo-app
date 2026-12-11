// [layer: unit | 依赖: 无（纯 Node，零浏览器、零网络、零设备） | 耗时: <5s]
//
// Issue #194 · 账号域的「密码规则」与「登录失败文案」
//
//   node tests/run-layer.mjs unit --case tests/unit/auth-194-password-rules-and-error-copy.test.mjs --no-record
//
// [1] 登录：短密码**不因长度**被本地拦，能拿到提交载荷（走得到网络层）
// [2] 注册 6 / 重置 6：边界值钉住，且「8 位」不得再出现在任何注册相关文案里
// [3] 登录失败三类（凭据 / 账号不存在 / 服务端暂不可用）落到**各自**文案，不再一律「内容不符合要求」
// [4] 文案一致性：登录页不提位数，注册 / 重置都是 6 位口径
//
// 规则来源（原产品仓库 `zzy-repo/jingluo-app`，sha `92b87a24`）：
//   - 注册 6：**产品决定**（#194）—— 与基准的 8 位有意差异，原因：兼容存量用户 + 对齐 sub2api 契约 min=6
//     基准值出处：`src/components/auth/authForm.ts:20` `MIN_PASSWORD_LENGTH = 8`，判定处 `:92`
//   - 重置 6：`src/services/auth/passwordReset.ts:64` `MIN_RESET_PASSWORD_LENGTH = 6`，判定处 `:358`
//   - 登录无下限：`authForm.ts:70-82`（`validateLogin` 只判非空）
//   - 服务端注册 min=6：`docs/consume-676-contract-audit.md:34`、`tools/mock-sub2api/README.md:158`
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'

import { installTsResolve, loadTsModule, ROOT } from '../helpers/dom-env.mjs'

installTsResolve()

const ACCOUNTS_SRC = 'apps/mobile/src/presentation/accounts'
const load = (relative) => loadTsModule(`${ACCOUNTS_SRC}/${relative}`)

const validation = await load('authValidation.ts')
const errors = await load('authErrors.ts')
const loginModule = await load('loginViewModel.ts')
const fragment = await loadTsModule('src/i18n/fragments/w14-02.ts')

const {
  MIN_PASSWORD_LENGTH,
  MIN_RESET_PASSWORD_LENGTH,
  validateLoginPassword,
  validateNewPassword,
  validateResetPassword,
  validatePasswordChange,
  validateLoginForm,
  validateRegisterForm,
} = validation
const { classifyAuthError, errorCopyKey } = errors
const { createLoginState, loginSubmission, canSubmitLogin, loginErrorCopyKey } = loginModule

const errBody = (kind, i18nKey, status) => ({ kind, i18nKey, status })

// ── [1] 登录只判非空：短密码必须走得到网络层 ──────────────────────────────
test('登录：6 位密码不因长度被拦，提交载荷真的产得出来', () => {
  assert.equal(validateLoginPassword('123456'), null, '（#194 ①）登录不判长度')
  // 负向对照：空密码仍然要拦（证明校验器没被架空）
  assert.equal(validateLoginPassword(''), 'auth.validation.passwordRequired')

  const state = createLoginState({ email: 'veteran@example.com', password: '123456' })
  assert.equal(canSubmitLogin(state), true, '短密码账号必须能点提交')
  assert.deepEqual(
    loginSubmission(state),
    { email: 'veteran@example.com', password: '123456' },
    '载荷存在 = 屏幕层会把请求发出去（本地没有长度拦截）',
  )
  // 对照：空密码拿不到载荷
  assert.equal(loginSubmission(createLoginState({ email: 'a@b.com', password: '' })), null)
})

test('登录：1 位密码也不拦（下限在服务端），但邮箱格式仍然本地拦', () => {
  assert.equal(validateLoginPassword('x'), null)
  assert.equal(canSubmitLogin(createLoginState({ email: 'a@b.com', password: 'x' })), true)
  assert.equal(canSubmitLogin(createLoginState({ email: 'not-an-email', password: 'x' })), false)
  assert.equal(validateLoginForm({ email: 'a@b.com', password: 'x' }).ok, true)
})

// ── [2] 注册 6 / 重置 6：边界值（产品决定：与基准 8 位有意差异，兼容存量 + 对齐契约 min=6） ──
test('注册下限 = 6（含 5 / 6 边界）', () => {
  assert.equal(MIN_PASSWORD_LENGTH, 6, '注册下限取 sub2api 契约 min=6（基准产品是 8，属有意差异）')
  assert.equal(validateNewPassword(''), 'auth.validation.passwordRequired')
  assert.equal(validateNewPassword('12345'), 'auth.validation.passwordTooShort', '5 位必须被拦')
  assert.equal(validateNewPassword('123456'), null, '6 位（边界）放行')
  assert.equal(validateNewPassword('12345678'), null)
  assert.equal(
    validateRegisterForm({ email: 'a@b.com', password: '12345', verifyCode: '123456' }).ok,
    false,
    '注册表单整体校验也要拦住 5 位',
  )
  assert.equal(
    validateRegisterForm({ email: 'a@b.com', password: '123456', verifyCode: '123456' }).ok,
    true,
    '6 位必须能提交（存量用户兼容）',
  )
})

test('重置下限 = 6（含 5 / 6 边界），且与注册常量数值相同（语义不同）', () => {
  assert.equal(MIN_RESET_PASSWORD_LENGTH, 6, '重置下限来自 passwordReset.ts:64（原产品 sha 92b87a24）')
  // #194 裁决：注册与重置都取 6。断言从「必须不同」翻转为「必须相等」（方向翻转，不是放宽）
  assert.equal(MIN_RESET_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH, '两条流下限现在是同一个数（6），但仍留两个常量')
  assert.equal(MIN_PASSWORD_LENGTH, 6)
  assert.equal(validateResetPassword(''), 'auth.validation.passwordRequired')
  assert.equal(validateResetPassword('12345'), 'auth.validation.resetPasswordTooShort', '5 位必须被拦')
  assert.equal(validateResetPassword('123456'), null, '6 位（边界）放行')
  assert.equal(validatePasswordChange('123456', null), null)
  assert.equal(validatePasswordChange('12345', null), 'auth.validation.resetPasswordTooShort')
  assert.equal(validatePasswordChange('123456', '123456'), 'auth.validation.newPasswordSame')
  // 两档提示句说的都是 6
  assert.match(fragment.zh['auth.validation.resetPasswordTooShort'], /6/)
  assert.match(fragment.zh['auth.validation.passwordTooShort'], /6/)
})

// ── [3] 登录失败三类各自一句，不再一律 badInput ────────────────────────
test('凭据错误 / 账号不存在 / 服务端暂不可用 三类落到三个不同文案键', () => {
  const credentials = classifyAuthError(errBody('invalidCredentials', 'consumeErrUnauthorized', 401))
  // ACC-02（`e7bc70b1`）：「账号不存在」的**唯一**入口是服务端在 envelope 里明确给出的
  // `kind: 'accountNotFound'`（网关把 `USER_NOT_FOUND` 一类语义归一成它），状态码本身不作数。
  // 这里故意仍用 HTTP 404 构造，和下面那条负向对照配成一对：同一个 404，只有 kind 明说了才允许
  // 说「这个邮箱没注册过」。
  const notFound = classifyAuthError(errBody('accountNotFound', 'consumeErrForbidden', 404))
  const maintenance = classifyAuthError(errBody('server', 'consumeErrServerUnavailable', 503))

  assert.equal(credentials, 'credentials')
  assert.equal(notFound, 'accountNotFound')
  assert.equal(maintenance, 'maintenance')

  // ── ACC-02 回归保护（`authErrors.ts:147-170`）────────────────────────────────
  // 实测（`curl /api/v1/auth/nope`）未知路径回的是**纯文本** `404 page not found`，不是 envelope；
  // 反代 / 前缀错配 / 网关灰度都会走到这里。把它当「账号没注册」会把老用户骗去重注册一个
  // 已存在的账号，所以 404 必须归「服务不可用」，且 `server` / `badResponse` 两条支路都要守。
  for (const kind of ['badResponse', 'server']) {
    const category = classifyAuthError(errBody(kind, 'consumeErrUnknown', 404))
    assert.equal(category, 'maintenance', `HTTP 404（kind=${kind}）必须归「服务不可用」`)
    assert.notEqual(category, 'accountNotFound', `ACC-02：404 不是账号枚举信号（kind=${kind}）`)
    assert.equal(errorCopyKey(category), 'auth.error.maintenance', `404 的文案必须是服务不可用（kind=${kind}）`)
  }

  const keys = [errorCopyKey(credentials), errorCopyKey(notFound), errorCopyKey(maintenance)]
  assert.deepEqual(keys, ['auth.error.credentials', 'auth.error.accountNotFound', 'auth.error.maintenance'])
  assert.equal(new Set(keys).size, 3, '三种失败必须三个不同文案')
  for (const key of keys) {
    assert.notEqual(key, 'auth.error.badInput', '（#194 ④）不许再复用「提交的内容不符合要求」那句')
  }
})

test('400 但正文自己说了认证失败 → 凭据错误（不猜；靠 i18nKey 判）', () => {
  // 真实 sub2api 的登录失败是 401（mock 注释：真实实例回 401），这里守的是「400 口径的实例」
  assert.equal(classifyAuthError(errBody('badResponse', 'consumeErrUnauthorized', 400)), 'credentials')
  assert.equal(errorCopyKey(classifyAuthError(errBody('badResponse', 'consumeErrUnauthorized', 400))), 'auth.error.credentials')
})

test('400 + 参数不合法正文 → 仍是 badInput（真字段校验失败）；无正文 → unrecognized', () => {
  assert.equal(classifyAuthError(errBody('badResponse', 'consumeErrBadRequest', 400)), 'badInput')
  assert.equal(classifyAuthError(errBody('badResponse', 'consumeErrBadRequest', 422)), 'badInput')
  assert.equal(classifyAuthError(errBody('badResponse', 'consumeErrUnknown', 400)), 'unrecognized')
  assert.equal(errorCopyKey('unrecognized'), 'auth.error.unrecognized')
  assert.notEqual(errorCopyKey('unrecognized'), errorCopyKey('badInput'), '分不清的那一档要有自己的措辞')
})

test('本机存不下凭据（payloadTooLarge）不再说成「内容不符合要求」', () => {
  const category = classifyAuthError(errBody('payloadTooLarge', 'consumeErrBadRequest', 413))
  assert.equal(category, 'sessionTooLarge')
  assert.equal(errorCopyKey(category), 'auth.error.sessionTooLarge')
  assert.notEqual(errorCopyKey(category), 'auth.error.badInput')
})

test('登录页把 429 的秒数、静默换代等既有口径原样保住（不回归）', () => {
  assert.equal(loginErrorCopyKey(createLoginState({ errorCategory: 'rateLimited', rateLimitSeconds: 30 })), 'auth.error.rateLimitedIn')
  assert.equal(loginErrorCopyKey(createLoginState({ errorCategory: 'superseded' })), '')
  assert.equal(loginErrorCopyKey(createLoginState({ errorCategory: 'credentials' })), 'auth.error.credentials')
})

// ── [4] 文案一致性：登录页不许提位数，注册/重置都必须是 6 位口径 ──────────
test('登录页占位符独立成 key：不含位数、不含「至少」；zh/en 都有', () => {
  const loginPlaceholder = fragment.zh['auth.field.passwordPlaceholderLogin']
  assert.equal(typeof loginPlaceholder, 'string')
  assert.equal(loginPlaceholder.includes('8'), false, `登录占位符不许提 8 位（现在是「${loginPlaceholder}」）`)
  assert.equal(loginPlaceholder.includes('6'), false, '登录占位符也不许提 6 位（登录只看非空）')
  assert.equal(loginPlaceholder.includes('至少'), false)
  assert.equal(typeof fragment.en['auth.field.passwordPlaceholderLogin'], 'string')
  assert.equal(fragment.en['auth.field.passwordPlaceholderLogin'].includes('8'), false)
  // 注册 / 重置都改成 6 位口径
  assert.match(fragment.zh['auth.field.passwordPlaceholder'], /6/)
  assert.match(fragment.zh['auth.field.newPasswordPlaceholder'], /6/)
  assert.equal(fragment.zh['auth.field.newPasswordPlaceholder'].includes('8'), false)
})

test('「8 位」不得再出现在任何注册 / 重置相关文案里（zh + en 全量扫）', () => {
  const registerCopyKeys = [
    'auth.field.password',
    'auth.field.passwordPlaceholder',
    'auth.field.newPassword',
    'auth.field.newPasswordPlaceholder',
    'auth.validation.passwordRequired',
    'auth.validation.passwordTooShort',
    'auth.validation.resetPasswordTooShort',
    'auth.validation.passwordMismatch',
    'auth.field.confirmPasswordPlaceholder',
  ]
  for (const key of registerCopyKeys) {
    const zh = fragment.zh[key]
    const en = fragment.en[key]
    assert.equal(typeof zh, 'string', `zh 缺 key：${key}`)
    assert.equal(typeof en, 'string', `en 缺 key：${key}`)
    assert.equal(/8\s*位/.test(zh), false, `${key} 的 zh 文案还残留「8 位」：${zh}`)
    assert.equal(/(^|\D)8(\D|$)/.test(zh), false, `${key} 的 zh 文案还残留数字 8：${zh}`)
    assert.equal(/\b8\b/.test(en), false, `${key} 的 en 文案还残留数字 8：${en}`)
  }
  // 6 位口径确实落在了两处提示句上（负向对照：扫的不是空气）
  assert.match(fragment.zh['auth.validation.passwordTooShort'], /6\s*位/)
  assert.match(fragment.zh['auth.validation.resetPasswordTooShort'], /6\s*位/)
  assert.match(fragment.zh['auth.field.passwordPlaceholder'], /6\s*位/)
})

test('接线：LoginScreen 用登录专用 key；设置卡按 registering 切 key；RegisterScreen 仍用注册 key', () => {
  const read = (rel) => readFileSync(path.join(ROOT, ACCOUNTS_SRC, rel), 'utf8')
  const login = read('LoginScreen.tsx')
  assert.match(login, /t\('auth\.field\.passwordPlaceholderLogin'\)/, '登录页必须改用登录专用占位符')
  assert.equal(login.includes("t('auth.field.passwordPlaceholder')"), false, '登录页不许再用注册那个 key')

  // 设置卡的注册分段仍用注册 key
  const card = read('AccountAuthCard.tsx')
  assert.match(card, /t\('auth\.field\.passwordPlaceholder'\)/, 'AccountAuthCard 的注册分段要保持注册用的占位符')
  // 但登录分段（registering === false）必须切到登录专用 key：
  // 登录态没有长度规则，继续显示「至少 8 位」就是文案与判定不一致（#194 验收退回项）。
  assert.match(
    card,
    /registering\s*\?\s*t\('auth\.field\.passwordPlaceholder'\)\s*:\s*t\('auth\.field\.passwordPlaceholderLogin'\)/,
    '设置卡的占位符必须随 registering 切，登录分段用 passwordPlaceholderLogin',
  )

  const register = read('RegisterScreen.tsx')
  assert.match(register, /t\('auth\.field\.passwordPlaceholder'\)/, 'RegisterScreen 必须保持注册用的占位符')
  assert.equal(register.includes('auth.field.passwordPlaceholderLogin'), false, '注册页不该用登录专用占位符')

  const reset = read('PasswordResetScreen.tsx')
  assert.match(reset, /t\('auth\.field\.newPasswordPlaceholder'\)/, '重置屏用「新密码」占位符（文案已是 6 位口径）')
})
