/** 功能开关纯判定函数（只有明确为 false 才关闭，缺省或异常一律 conservative unknown）。 */
export type RegistrationGate = 'unknown' | 'enabled' | 'disabled'

/** 注册邮箱验证码三态：only explicit false => notRequired；unknown 按保守 required 处理。 */
export type EmailVerifyGate = 'unknown' | 'required' | 'notRequired'

export interface AuthFlagsState {
  readonly registration: RegistrationGate
  /** 注册要不要邮箱验证码的三态；**判断要不要渲染验证码栏请看 `emailVerifyEnabled`** */
  readonly emailVerify: EmailVerifyGate
  /** 是否渲染验证码栏并参与校验（`unknown` 视为 `true`）。 */
  readonly emailVerifyEnabled: boolean
  /** 邀请码开关（注册表单「邀请码（可选）」行是否渲染） */
  readonly invitationCodeEnabled: boolean
  /**
   * 服务端**明确写了** `affiliate_enabled: false`（基准 `src/services/auth/flags.ts` `affiliateDisabled`，#860）。
   * 只决定「填写邀请人」入口显不显示；**只认明确的 false**：没读到 / 字段缺失 / 非布尔一律 `false`
   * （= 不关闭，表单照常，后端才是权威）。
   */
  readonly affiliateDisabled: boolean
  readonly status: 'idle' | 'loading' | 'loaded' | 'failed'
}

export const IDLE_AUTH_FLAGS: AuthFlagsState = Object.freeze({
  registration: 'unknown',
  emailVerify: 'unknown',
  // 保守展示：首帧就按「要验证码」渲染，等异步结果回来再按需收掉（ACC-01）
  emailVerifyEnabled: true,
  invitationCodeEnabled: false,
  affiliateDisabled: false,
  status: 'idle',
})

/** 网关里用到的那一小块（本层不为一个只读开关绑死网关实现类型） */
export type PublicSettingsOutcome =
  | {
      readonly kind: 'ok'
      readonly value: {
        readonly registrationOpen: boolean | null
        readonly emailVerificationRequired: boolean | null
        readonly raw?: unknown
      }
    }
  | { readonly kind: 'failed' }
  | { readonly kind: 'cancelled' }

/** 从原始载荷里读布尔；只认真正的布尔，`'false'` / `0` 这些不算（不算就是不知道） */
export const readRawBoolean = (raw: unknown, keys: readonly string[]): boolean | null => {
  if (typeof raw !== 'object' || raw === null) {
    return null
  }
  const holder = raw as Record<string, unknown>
  const scoped =
    typeof holder.data === 'object' && holder.data !== null ? (holder.data as Record<string, unknown>) : holder
  for (const key of keys) {
    const value = scoped[key]
    if (typeof value === 'boolean') {
      return value
    }
  }
  return null
}

export const registrationGateOf = (outcome: PublicSettingsOutcome | null): RegistrationGate => {
  if (outcome === null || outcome.kind !== 'ok') {
    return 'unknown'
  }
  const open = outcome.value.registrationOpen
  if (open === true) {
    return 'enabled'
  }
  if (open === false) {
    return 'disabled'
  }
  const rawOpen = readRawBoolean(outcome.value.raw, ['registration_enabled', 'registrationEnabled', 'register_open'])
  if (rawOpen === true) {
    return 'enabled'
  }
  if (rawOpen === false) {
    return 'disabled'
  }
  return 'unknown'
}

/**
 * 「要不要验证码」的三态判定。**只认服务端明确的布尔**，其余一律 `unknown`
 * （`unknown` 在界面上按「要验证码」处理，见 `EmailVerifyGate`）。
 */
export const emailVerifyGateOf = (outcome: PublicSettingsOutcome | null): EmailVerifyGate => {
  if (outcome === null || outcome.kind !== 'ok') {
    return 'unknown'
  }
  const explicit = outcome.value.emailVerificationRequired
  const raw = readRawBoolean(outcome.value.raw, ['email_verify_enabled', 'require_email_verify'])
  // 「要」优先判：两个来源只要有一个明确说要，就按要处理（多要一栏不会让人注册不了）
  if (explicit === true || raw === true) {
    return 'required'
  }
  if (explicit === false || raw === false) {
    return 'notRequired'
  }
  return 'unknown'
}

export const flagsOf = (outcome: PublicSettingsOutcome | null): AuthFlagsState => {
  if (outcome === null || outcome.kind !== 'ok') {
    // 失败态刻意**不**返回可用的 `false`：`IDLE_AUTH_FLAGS` 里 `emailVerify` 是 `unknown`、
    // `emailVerifyEnabled` 是 `true`（保守展示），否则就是 ACC-01 那个「注册 100% 失败」的形状。
    return { ...IDLE_AUTH_FLAGS, status: 'failed' }
  }
  const emailVerify = emailVerifyGateOf(outcome)
  return {
    registration: registrationGateOf(outcome),
    emailVerify,
    // 只有明确 `notRequired` 才收掉验证码栏
    emailVerifyEnabled: emailVerify !== 'notRequired',
    invitationCodeEnabled:
      readRawBoolean(outcome.value.raw, ['invitation_code_enabled', 'invite_code_required']) === true,
    affiliateDisabled: readRawBoolean(outcome.value.raw, ['affiliate_enabled']) === false,
    status: 'loaded',
  }
}
