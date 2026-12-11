/** 账号表单本地校验纯函数（登录只判非空；注册与重置下限均为 6 位）。 */

/** 故意的宽松规则：只要求「本地部分@域名.后缀」。真正的合法性由服务端判定 */
export const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/** 注册密码下限 = 6（与重置常量独立演进，不合并）。 */
export const MIN_PASSWORD_LENGTH = 6

/** 密码重置 / 修改的下限 = 6。 */
export const MIN_RESET_PASSWORD_LENGTH = 6
export const VERIFY_CODE_LENGTH = 6

/** 提交前归一化：去掉首尾空白并小写（`trim` 之后为空串说明用户只打了空格） */
export const normalizeEmail = (value: string): string => value.trim().toLowerCase()

/** 验证码只保留数字，并截到 6 位（粘贴整段邮件正文时也只取前 6 个数字） */
export const filterVerifyCode = (value: string): string => value.replace(/\D/g, '').slice(0, VERIFY_CODE_LENGTH)

/** 邮箱校验：返回 i18n 键，`null` 表示通过 */
export const validateEmail = (value: string): string | null => {
  const trimmed = value.trim()
  if (trimmed === '') {
    return 'auth.validation.emailRequired'
  }
  if (!EMAIL_PATTERN.test(trimmed)) {
    return 'auth.validation.emailFormat'
  }
  return null
}

/**
 * 登录用密码校验：**只判非空**（原因见文件头第 1 条）。
 * 对应的占位符是 `auth.field.passwordPlaceholderLogin`（只说「请输入密码」，不提位数）。
 */
export const validateLoginPassword = (value: string): string | null => (value === '' ? 'auth.validation.passwordRequired' : null)

/** **注册**用密码校验：非空 + 长度下界 8（重置走 `validateResetPassword`，下限 6） */
export const validateNewPassword = (value: string): string | null => {
  if (value === '') {
    return 'auth.validation.passwordRequired'
  }
  if (value.length < MIN_PASSWORD_LENGTH) {
    return 'auth.validation.passwordTooShort'
  }
  return null
}

/** 确认密码：与密码完全一致（不 trim；仅在 requireConfirmPassword 为 true 时启用）。 */
export const validateConfirmPassword = (value: string, password: string): string | null =>
  value === password ? null : 'auth.validation.passwordMismatch'

/** 重置密码用密码校验：非空 + 长度下界 6（专用 key）。 */
export const validateResetPassword = (value: string): string | null => {
  if (value === '') {
    return 'auth.validation.passwordRequired'
  }
  if (value.length < MIN_RESET_PASSWORD_LENGTH) {
    return 'auth.validation.resetPasswordTooShort'
  }
  return null
}

/** 重置密码时额外要求「新旧不同」：相同的话用户会以为重置成功了其实什么都没变 */
export const validatePasswordChange = (next: string, previous: string | null): string | null => {
  const base = validateResetPassword(next)
  if (base !== null) {
    return base
  }
  if (previous !== null && previous !== '' && next === previous) {
    return 'auth.validation.newPasswordSame'
  }
  return null
}

/** 验证码校验：非空 + 必须是 6 位数字 */
export const validateVerifyCode = (value: string): string | null => {
  const digits = filterVerifyCode(value)
  if (digits === '') {
    return 'auth.validation.codeRequired'
  }
  if (digits.length !== VERIFY_CODE_LENGTH) {
    return 'auth.validation.codeFormat'
  }
  return null
}

export interface LoginFormIssues {
  readonly email: string | null
  readonly password: string | null
  readonly ok: boolean
}

/** 登录表单整体校验（`ok` 为真才允许提交） */
export const validateLoginForm = (form: { readonly email: string; readonly password: string }): LoginFormIssues => {
  const email = validateEmail(form.email)
  const password = validateLoginPassword(form.password)
  return { email, password, ok: email === null && password === null }
}

/** 确认密码错误判据（输入/失焦/提交前共用；`null` = 不显示）。 */
export const confirmErrorKeyOf = (form: {
  readonly password: string
  readonly confirmPassword: string
  readonly touched: boolean
  readonly attempted: boolean
}): string | null => {
  if (!form.touched && !form.attempted) {
    return null
  }
  if (form.confirmPassword === '' && !form.attempted) {
    return null
  }
  return form.password === form.confirmPassword ? null : 'auth.validation.passwordMismatch'
}

/** 确认密码这一栏是否已经填对：主按钮的 disabled 用它（原产品 `authCardCanSubmit` 的同一条） */
export const confirmSatisfied = (password: string, confirmPassword: string): boolean =>
  confirmPassword !== '' && password === confirmPassword

export interface RegisterFormIssues {
  readonly email: string | null
  readonly password: string | null
  readonly verifyCode: string | null
  /** 确认密码与密码不一致时的提示键（`requireConfirmPassword !== true` 时恒为 null） */
  readonly confirmPassword: string | null
  readonly ok: boolean
}

/** 注册表单的入参：确认密码只有注册屏渲染那一行时才带 */
export interface RegisterFormValues {
  readonly email: string
  readonly password: string
  readonly verifyCode: string
  readonly confirmPassword?: string
}

export interface RegisterFormOptions {
  /** 服务端要不要邮箱验证码（`emailVerifyEnabled`）：false 时验证码留空也算通过 */
  readonly requireCode: boolean
  /** 是否校验确认密码（仅渲染确认密码栏时开启）。 */
  readonly requireConfirmPassword?: boolean
}

/**
 * 注册表单整体校验。验证码**只在服务端要求时**才参与：
 * `requireCode === false` 时（服务端没开邮箱验证）验证码留空也算通过，
 * 否则用户会在一个不要求验证码的实例上被本地拦住。
 */
export const validateRegisterForm = (
  form: RegisterFormValues,
  options: RegisterFormOptions = { requireCode: true },
): RegisterFormIssues => {
  const email = validateEmail(form.email)
  const password = validateNewPassword(form.password)
  const verifyCode = options.requireCode ? validateVerifyCode(form.verifyCode) : null
  const confirmPassword =
    options.requireConfirmPassword === true ? validateConfirmPassword(form.confirmPassword ?? '', form.password) : null
  return {
    email,
    password,
    verifyCode,
    confirmPassword,
    ok: email === null && password === null && verifyCode === null && confirmPassword === null,
  }
}
