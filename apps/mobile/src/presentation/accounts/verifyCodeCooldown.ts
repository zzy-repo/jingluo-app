/** 发送验证码倒计时纯状态机（时间由事件注入 `nowMs`）。 */

/** 与后端 5/min 对齐：本地倒计时取 60 秒（**只用于「发码成功后」锁 60 秒**） */
export const VERIFY_CODE_COOLDOWN_MS = 60_000
export const VERIFY_CODE_COOLDOWN_SECONDS = VERIFY_CODE_COOLDOWN_MS / 1000

export interface CooldownState {
  /** 本次倒计时起点（毫秒）；`null` = 还没发过码，可以立即发 */
  readonly startedAtMs: number | null
  /** 当前时刻（由事件带进来，本模块从不自己读时钟） */
  readonly nowMs: number
  /** 本轮倒计时时长（毫秒），429 限流时按服务端 Retry-After 覆盖。 */
  readonly durationMs?: number
}

export const idleCooldown = (nowMs: number): CooldownState => ({ startedAtMs: null, nowMs })

/** 本轮总时长（毫秒）：缺省 60 秒；非法值也按 60 秒（不让 NaN 把倒计时变成永不结束） */
const durationOf = (state: CooldownState): number => {
  const duration = state.durationMs
  return typeof duration === 'number' && Number.isFinite(duration) && duration > 0
    ? duration
    : VERIFY_CODE_COOLDOWN_MS
}

/** 剩余秒数：向上取整，且夹到 [0, 本轮总秒数]。0 表示「可以再发」 */
export const cooldownRemainingSeconds = (state: CooldownState): number => {
  if (state.startedAtMs === null) {
    return 0
  }
  const durationMs = durationOf(state)
  const remainingMs = state.startedAtMs + durationMs - state.nowMs
  if (!Number.isFinite(remainingMs) || remainingMs <= 0) {
    return 0
  }
  return Math.min(Math.ceil(durationMs / 1000), Math.ceil(remainingMs / 1000))
}

/** 倒计时是否还在走（等价于「发送按钮此刻必须禁用」） */
export const isCooldownActive = (state: CooldownState): boolean => cooldownRemainingSeconds(state) > 0

/** 发码请求**成功**之后才起跳 60 秒（内容类失败不起跳，别让写错邮箱的人被锁 60 秒） */
export const startCooldown = (nowMs: number): CooldownState => ({ startedAtMs: nowMs, nowMs })

/** 起一轮指定秒数的限流倒计时（夹到 [1, 86400]）。 */
export const startCooldownFor = (nowMs: number, seconds: number): CooldownState => {
  const safe = Number.isFinite(seconds) && seconds > 0 ? Math.min(86_400, Math.ceil(seconds)) : VERIFY_CODE_COOLDOWN_SECONDS
  return { startedAtMs: nowMs, nowMs, durationMs: safe * 1000 }
}

/** 时间推进（屏幕层的每秒 tick） */
export const tickCooldown = (state: CooldownState, nowMs: number): CooldownState => ({ ...state, nowMs })

/** 发码后的可点击文案键：倒计时中给「N 秒后可重发」，否则给「发送验证码」 */
export const sendCodeLabelKey = (state: CooldownState): string =>
  isCooldownActive(state) ? 'auth.register.resendIn' : 'auth.register.sendCode'
