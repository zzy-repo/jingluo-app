/**
 * W14-02 · 账号界面（登录 / 注册 / 两步验证 / 找回密码 / 资料页）的 i18n 片段。
 *
 * 为什么是一个「片段」而不是直接写进 `zh.ts` / `en.ts`：本次工作包的写集只允许新增这一个文件，
 * 汇总入口（`src/i18n/index.ts` 的 `TranslationKey` 联合、`zh.ts` / `en.ts` 的合并）由 lead 在
 * 合并步统一接线。这样并行的 W14-0x 之间不会互相改同一个大文件、也不会互相覆盖。
 *
 * 三条口径：
 *   1. **键名统一带 `auth.` 前缀**：合并时按前缀合并到主表，不需要人工逐个挑。
 *   2. **zh / en 键集合必须完全一致**：`w14-02-accounts-vm.test.mjs` 有一条断言守着
 *      （缺一个键就会出现「英文界面里冒出中文」或 `⟦missing:…⟧`）。
 *   3. **占位符用 `{name}`**：与 `src/i18n/index.ts` 的 `replace(/\{(\w+)\}/g, …)` 同一套语法。
 *
 * 文案纪律（都是「不误导用户」的具体要求，不是措辞偏好）：
 *   - 凭据错误只说「密码不正确」，**不**在同一句里混进「可能是账号不存在」；
 *   - 账号不存在单独一句（`auth.error.accountNotFound`）：#119 验收要求「密码错误 / 账号不存在 /
 *     网络故障 / 服务不可用」四者**可区分**，所以这里按验收做。代价必须写明：这一句等于给了
 *     撞库者一个**账号枚举**的确认信号。因此它只在服务端**主动**给出「用户不存在」信号
 *     （`kind: 'accountNotFound'` / HTTP 404）时出现；上游把两者合并成 401 时这一句永远不出现，
 *     用户看到的仍然是「密码不正确」。
 *   - 服务端故障只说「服务不可用」，**绝不**说成密码错 —— 服务端挂了还怪用户密码是最恶劣的误导；
 *     同理，「本机有网但服务端连不上」归「服务不可用」，只有设备真的没有网络才说「网络故障」。
 *   - 限流单独一句话，不能显示成「验证码错误」（否则用户会一直重发、一直被限）；
 *   - 余额一律「元」+ 一位小数，不出现「额度」这种含义模糊的词。
 */

/** 中文文案（键名 → 文案）。占位符：`{seconds}` / `{amount}` / `{email}` */
export const zh = {
  // ── 通用字段 / 动作 ─────────────────────────────────────────────
  'auth.field.email': '邮箱',
  // 原产品 `settingsAuthEmailPlaceholder` / `settingsAuthPasswordPlaceholder`（`src/i18n/zh.ts`）
  'auth.field.emailPlaceholder': '请输入邮箱',
  'auth.field.password': '密码',
  // 注册 / 设置卡注册分段用（注册下限 6 位，见 `authValidation.ts` 的 `MIN_PASSWORD_LENGTH`；
  // 与基准产品的 8 位是有意差异，原因：兼容存量用户 + 对齐 sub2api 契约 min=6）
  'auth.field.passwordPlaceholder': '请输入密码（至少 6 位）',
  // Issue #194 ①：登录页**只说「请输入密码」**。登录只校验非空（`validateLoginPassword`），
  // 历史短密码的账号本来就该能登进来 —— 占位符写「至少 8 位」是把注册规则贴到登录页上。
  'auth.field.passwordPlaceholderLogin': '请输入密码',
  // 确认密码行：标签 / placeholder 都照抄基准 `src/i18n/zh.ts:1147`（`sub2authConfirmPassword`）
  // 与 `:1085`（`settingsAuthConfirmPlaceholder`），不自己造词
  'auth.field.confirmPassword': '确认密码',
  'auth.field.confirmPasswordPlaceholder': '请再次输入密码',
  // 邀请码行：基准 `src/i18n/zh.ts:1293`（`inviteCode`）与 `:1302`（`inviteCodeAtRegister`）
  'auth.field.invitationCode': '邀请码',
  'auth.field.invitationCodeHint': '注册时填写邀请码（可选）',
  'auth.field.newPassword': '新密码',
  // 只有「重置密码」那一屏渲染「新密码」输入框，而服务端重置下限是 **6**（`MIN_RESET_PASSWORD_LENGTH`，
  // 见 `authValidation.ts`；原产品 `passwordReset.ts:64`）。所以这里的位数写 6 —— Issue #194 ③ 把判定
  // 从 8 改回 6 之后，占位符必须跟着改，否则又是「文案说 8、判定收 6」。
  'auth.field.newPasswordPlaceholder': '至少 6 位，建议字母加数字',
  'auth.field.verifyCode': '验证码',
  'auth.field.verifyCodePlaceholder': '请输入验证码',
  // 原产品 `settingsAuthConfirmPlaceholder`（`zh.ts:1085`）—— 注册态的第四栏
  'auth.field.showPassword': '显示密码',
  'auth.field.hidePassword': '隐藏密码',
  'auth.field.autofillEmail': '邮箱地址',
  'auth.field.autofillCurrentPassword': '当前密码',
  'auth.field.autofillNewPassword': '新密码',
  'auth.field.autofillOneTimeCode': '一次性验证码',

  // ── 本地校验（行内提示） ────────────────────────────────────────
  'auth.validation.emailRequired': '请填写邮箱',
  'auth.validation.emailFormat': '邮箱格式不正确，例如 you@example.com',
  'auth.validation.passwordRequired': '请填写密码',
  'auth.validation.passwordTooShort': '密码至少 6 位',
  // 重置密码的下限是 6（不是 8）：两条流的下限不同，提示句也必须各说各的数
  'auth.validation.resetPasswordTooShort': '密码至少 6 位',
  // 基准 `src/i18n/zh.ts:1089`（`settingsAuthPasswordMismatch`），照抄
  'auth.validation.passwordMismatch': '两次输入的密码不一致',
  'auth.validation.newPasswordSame': '新密码不能和原密码相同',
  'auth.validation.codeRequired': '请填写验证码',
  'auth.validation.codeFormat': '验证码是 6 位数字',
  // 原产品 `settingsAuthPasswordMismatch`（`zh.ts:1089`）：确认密码唯一的判据
  'auth.validation.fixBeforeSubmit': '请先修正上面的填写问题',

  // ── 错误分类（五类 + 细分） ─────────────────────────────────────
  // 凭据错误只说「密码」，理由见文件头：把「账号不存在」混进来等于告诉撞库者「这个邮箱没注册」
  'auth.error.credentials': '密码不正确，请重新输入（或点「忘记密码」重置）',
  // 只有服务端明确表态（404 / kind:'accountNotFound'）才出现，见 `authErrors.ts`
  'auth.error.accountNotFound': '该邮箱还没有注册账号，请先注册',
  'auth.error.network': '网络故障：设备当前没有可用网络，请检查网络后重试',
  'auth.error.maintenance': '服务不可用：服务端暂时连不上或正在维护，请稍后再试（这不是你的密码问题）',
  'auth.error.unknown': '登录没有完成，请稍后重试',
  'auth.error.rateLimited': '操作太频繁，请稍后再试',
  // Issue #129：429 的等待秒数来自服务端 `Retry-After`（没有就回退 60 秒），必须把秒数说出来
  'auth.error.rateLimitedIn': '操作太频繁，请 {seconds} 秒后再试',
  'auth.error.verification': '验证码不正确或已过期',
  'auth.error.emailTaken': '该邮箱已注册，请直接登录',
  'auth.error.registerClosed': '注册通道已关闭，暂不开放新账号注册',
  'auth.error.suspended': '该账号已被停用，请联系客服处理',
  'auth.error.sessionExpired': '登录状态已过期，请重新登录',
  'auth.error.badInput': '提交的内容不符合要求，请检查后重试',
  // Issue #194 ④：这一档**不是**用户的错 —— 本机存不下这次登录的凭据（安全存储有大小上限）。
  // 说成「提交的内容不符合要求」会让用户去改密码，改一辈子也没用。
  'auth.error.sessionTooLarge': '这次登录的凭据太大，本机存不下。请清理后重试，或联系客服',
  // Issue #194 ④：分不清的 4xx（没有可识别的错误正文）。**不猜**是密码错，也不再说「内容不符合要求」——
  // 那是「服务端没认出来」这件事的准确措辞。
  'auth.error.unrecognized': '服务端未能识别该请求，请稍后重试；若反复出现请联系客服',
  'auth.error.unsupported': '当前版本暂不支持该操作',

  // ── 登录 ────────────────────────────────────────────────────────
  'auth.login.title': '登录鲸落',
  'auth.sheet.title': '账号',
  'auth.tab.login': '登录',
  'auth.tab.register': '注册',
  // 原产品登录卡底部两行（`settingsAuthSkip` / `settingsAuthSendCode` / `settingsAuthCountdown`）
  'auth.card.skip': '暂不登录',
  'auth.card.sendCode': '发送验证码',
  'auth.card.countdown': '{seconds}s',
  'auth.login.submit': '登录',
  'auth.login.submitting': '正在登录…',
  'auth.login.forgotPassword': '忘记密码？',
  'auth.login.toRegister': '还没有账号？注册',
  'auth.login.noEntryWired': '（本页路由 /login 已就绪；入口链接由合并步接进根布局）',

  // ── 注册 ────────────────────────────────────────────────────────
  'auth.register.title': '注册新账号',
  'auth.register.submit': '注册',
  'auth.register.submitting': '正在注册…',
  'auth.register.toLogin': '已有账号？登录',
  'auth.register.sendCode': '发送验证码',
  'auth.register.resendIn': '{seconds} 秒后可重发',
  'auth.register.sendingCode': '正在发送…',
  'auth.register.codeSentHint': '验证码已发送到 {email}，有效期以邮件为准',
  // 原产品 `authRegisterDonePleaseLogin`（`wt-rel/src/i18n/zh.ts:1122`，逐字）：注册成功后
  // `back-to-login` 带回来的那一句回执（注册**不**建会话，登录要用户自己点一次）
  'auth.register.donePleaseLogin': '注册成功，请登录',

  // ── 两步验证 ────────────────────────────────────────────────────
  'auth.twoFactor.title': '两步验证',
  'auth.twoFactor.submit': '验证',
  // Issue #129：429 倒计时期间按钮禁用，剩余秒数（服务端 `Retry-After`，没有就 60）写在这里
  'auth.twoFactor.retryIn': '{seconds} 秒后可重试',
  'auth.twoFactor.submitting': '正在验证…',
  'auth.twoFactor.back': '返回上一步',

  // ── 忘记密码 / 重置密码 ─────────────────────────────────────────
  'auth.forgot.title': '找回密码',
  'auth.forgot.submit': '发送验证码',
  'auth.forgot.toLogin': '返回登录',
  'auth.reset.title': '重置密码',
  'auth.reset.submit': '重置密码',
  'auth.reset.submitting': '正在重置…',
  'auth.reset.back': '返回登录',
  'auth.reset.done': '密码已重置，请用新密码登录',

  // ── 账号状态三态 ────────────────────────────────────────────────
  'auth.status.signedIn': '已登录',
  'auth.status.signedOut': '未登录',
  'auth.status.signedOutDetail': '登录后可以同步余额与消费记录',
  'auth.status.tokenExpired': '登录已过期',
  'auth.status.tokenExpiredDetail': '为保证安全，token 到期必须重新登录；本机缓存已失效',
  'auth.status.relogin': '重新登录',

  // ── 资料页 ──────────────────────────────────────────────────────
  'auth.profile.title': '账号资料',
  'auth.profile.email': '邮箱',
  'auth.profile.binding': '绑定状态',
  'auth.profile.bindingBound': '已绑定',
  'auth.profile.bindingUnbound': '未绑定',
  'auth.profile.bindingUnknown': '绑定状态未知',
  'auth.profile.bindingUnsupported': '当前版本暂不支持绑定',
  'auth.profile.bindingUnsupportedDetail': '服务端还没有开放绑定接口，这一版点了也不会有任何效果，所以按钮直接置灰',
  'auth.profile.balance': '余额',
  'auth.profile.balanceValue': '{amount}',
  'auth.profile.balanceUnknown': '暂时读不到余额',
  'auth.profile.guest': '登录后才能查看资料与余额',
  'auth.profile.logout': '退出登录',
  'auth.profile.logoutAll': '退出所有设备',
  'auth.profile.logoutAllHint': '会在服务端吊销全部会话，其它设备需要重新登录',
  'auth.profile.logoutAllFailed': '本机已退出，但服务端吊销没成功，请到其它设备上手动退出',
  // 退出登录本身失败（本机会话没清掉、仍显示登录态）：以前这条异常被 `.catch(() => undefined)` 吞了，
  // 用户点「退出登录」什么都没发生；现在与 `logoutAllFailed` 走同一条 `noticeKey` 通道如实报出来。
  'auth.profile.logoutFailed': '退出登录失败，请重试',

  // ── 历史额度认领提示（0 元不提示） ──────────────────────────────
  'auth.quota.claimed': '已为你认领历史额度 {amount}',
  'auth.quota.dismiss': '知道了',

  // ── 切号 ────────────────────────────────────────────────────────
  'auth.switch.title': '切换账号',
  'auth.switch.clearedCache': '已清理上一个账号的余额与消费记录缓存',
} as const

/** 英文文案。键集合必须与 `zh` 完全一致（用例守着）。 */
export const en: Record<keyof typeof zh, string> = {
  'auth.field.email': 'Email',
  'auth.field.emailPlaceholder': 'Enter your email',
  'auth.field.password': 'Password',
  'auth.field.passwordPlaceholder': 'Enter your password (6+ characters)',
  'auth.field.passwordPlaceholderLogin': 'Enter your password',
  'auth.field.confirmPassword': 'Confirm password',
  'auth.field.confirmPasswordPlaceholder': 'Enter the password again',
  'auth.field.invitationCode': 'Invitation code',
  'auth.field.invitationCodeHint': 'Invitation code, if you have one (optional)',
  'auth.field.newPassword': 'New password',
  'auth.field.newPasswordPlaceholder': 'At least 6 characters, letters and digits',
  'auth.field.verifyCode': 'Verification code',
  'auth.field.verifyCodePlaceholder': 'Enter the verification code',
  'auth.field.showPassword': 'Show password',
  'auth.field.hidePassword': 'Hide password',
  'auth.field.autofillEmail': 'Email address',
  'auth.field.autofillCurrentPassword': 'Current password',
  'auth.field.autofillNewPassword': 'New password',
  'auth.field.autofillOneTimeCode': 'One-time code',

  'auth.validation.emailRequired': 'Enter your email',
  'auth.validation.emailFormat': 'That email address is not valid (e.g. you@example.com)',
  'auth.validation.passwordRequired': 'Enter your password',
  'auth.validation.passwordTooShort': 'Use at least 6 characters',
  'auth.validation.resetPasswordTooShort': 'Use at least 6 characters',
  'auth.validation.passwordMismatch': 'The two passwords do not match',
  'auth.validation.newPasswordSame': 'The new password must differ from the old one',
  'auth.validation.codeRequired': 'Enter the verification code',
  'auth.validation.codeFormat': 'The verification code is 6 digits',
  'auth.validation.fixBeforeSubmit': 'Fix the highlighted fields first',

  'auth.error.credentials': 'Wrong password. Re-enter it, or use "Forgot password" to reset',
  'auth.error.accountNotFound': 'No account uses that email yet — register first',
  'auth.error.network': 'Network problem: this device has no working connection. Check your network and retry',
  'auth.error.maintenance':
    'Service unavailable: the server is unreachable or under maintenance. Try again shortly (this is not your password)',
  'auth.error.unknown': 'Sign-in did not complete. Please try again',
  'auth.error.rateLimited': 'Too many attempts. Wait a moment and try again',
  'auth.error.rateLimitedIn': 'Too many attempts. Try again in {seconds}s',
  'auth.error.verification': 'That verification code is wrong or expired',
  'auth.error.emailTaken': 'This email is already registered — sign in instead',
  'auth.error.registerClosed': 'Registration is closed right now',
  'auth.error.suspended': 'This account is suspended. Contact support',
  'auth.error.sessionExpired': 'Your session expired. Sign in again',
  'auth.error.badInput': 'Some submitted values are not acceptable. Check them and retry',
  'auth.error.sessionTooLarge':
    'This sign-in credential is too large to store on this device. Clean up and retry, or contact support',
  'auth.error.unrecognized': 'The server did not recognise this request. Retry shortly; contact support if it persists',
  'auth.error.unsupported': 'This build does not support that operation',

  'auth.login.title': 'Sign in to Jingluo',
  'auth.sheet.title': 'Account',
  'auth.tab.login': 'Sign in',
  'auth.tab.register': 'Register',
  'auth.card.skip': 'Skip for now',
  'auth.card.sendCode': 'Get code',
  'auth.card.countdown': '{seconds}s',
  'auth.login.submit': 'Sign in',
  'auth.login.submitting': 'Signing in…',
  'auth.login.forgotPassword': 'Forgot password?',
  'auth.login.toRegister': 'No account yet? Register',
  'auth.login.noEntryWired': '(Route /login is ready; the entry link is wired up in the merge step)',

  'auth.register.title': 'Create an account',
  'auth.register.submit': 'Register',
  'auth.register.submitting': 'Registering…',
  'auth.register.toLogin': 'Already have an account? Sign in',
  'auth.register.sendCode': 'Send code',
  'auth.register.resendIn': 'Resend in {seconds}s',
  'auth.register.sendingCode': 'Sending…',
  'auth.register.codeSentHint': 'Code sent to {email}; validity follows the email',
  'auth.register.donePleaseLogin': 'Account created — please sign in',

  'auth.twoFactor.title': 'Two-factor verification',
  'auth.twoFactor.submit': 'Verify',
  'auth.twoFactor.retryIn': 'Retry in {seconds}s',
  'auth.twoFactor.submitting': 'Verifying…',
  'auth.twoFactor.back': 'Back',

  'auth.forgot.title': 'Reset your password',
  'auth.forgot.submit': 'Send code',
  'auth.forgot.toLogin': 'Back to sign in',
  'auth.reset.title': 'Set a new password',
  'auth.reset.submit': 'Reset password',
  'auth.reset.submitting': 'Resetting…',
  'auth.reset.back': 'Back to sign in',
  'auth.reset.done': 'Password reset. Sign in with the new password',

  'auth.status.signedIn': 'Signed in',
  'auth.status.signedOut': 'Signed out',
  'auth.status.signedOutDetail': 'Sign in to sync your balance and purchase history',
  'auth.status.tokenExpired': 'Session expired',
  'auth.status.tokenExpiredDetail': 'For safety, an expired token always requires signing in again; local cache is stale',
  'auth.status.relogin': 'Sign in again',

  'auth.profile.title': 'Account',
  'auth.profile.email': 'Email',
  'auth.profile.binding': 'Binding',
  'auth.profile.bindingBound': 'Bound',
  'auth.profile.bindingUnbound': 'Not bound',
  'auth.profile.bindingUnknown': 'Binding status unknown',
  'auth.profile.bindingUnsupported': 'Binding is not supported in this build',
  'auth.profile.bindingUnsupportedDetail':
    'The server has not exposed the binding endpoint yet, so the button is disabled instead of doing nothing',
  'auth.profile.balance': 'Balance',
  'auth.profile.balanceValue': '{amount}',
  'auth.profile.balanceUnknown': 'Balance is not readable right now',
  'auth.profile.guest': 'Sign in to see your account and balance',
  'auth.profile.logout': 'Sign out',
  'auth.profile.logoutAll': 'Sign out of all devices',
  'auth.profile.logoutAllHint': 'Revokes every session on the server; other devices must sign in again',
  'auth.profile.logoutAllFailed': 'Signed out locally, but the server revoke failed — sign out on your other devices manually',
  'auth.profile.logoutFailed': 'Sign out failed. Please try again.',

  'auth.quota.claimed': 'Claimed {amount} of historical credit for you',
  'auth.quota.dismiss': 'Got it',

  'auth.switch.title': 'Switch account',
  'auth.switch.clearedCache': 'Cleared the previous account balance and purchase cache',
}

/** 本片段导出的全部文案键（合并步与用例都用它枚举，避免手抄键名）。 */
export type W14AuthKey = keyof typeof zh

export const W14_AUTH_ZH_KEYS: readonly W14AuthKey[] = Object.keys(zh) as W14AuthKey[]
