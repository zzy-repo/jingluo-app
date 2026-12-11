/**
 * 跨路由带到「设置」弹层的一次性轻提示（#161）。
 *
 * 为什么要带过去而不是在来源页自己弹：未登录点「内置服务」时来源页（`/models`）会被
 * 「账户与消费 → 账号」弹层（`/settings?page=account`）整个盖住，toast 挂在来源页上用户看不见。
 * 基准 `92b87a24:src/components/consume/AccountConsumePage.tsx:368-375` 是同一个组件里
 * `showToast(...)` + `onNavigate('account')`，提示与账号页同屏出现 —— 这里用 `notice` 查询参数还原这一点。
 *
 * 只认白名单：参数来自 URL，不能让 URL 直接决定取哪条文案。
 */
export type SettingsNoticeId = 'builtinClaimNeedLogin'

export interface SettingsNotice {
  /** 正文 i18n 键 */
  readonly messageKey: string
  /** 动作 i18n 键（基准 toast 的 `action.key`）；没有就是纯文字提示 */
  readonly actionKey: string | null
  /** 自动消失时长：基准 `toastState.ts:22` 带动作的提示 `ACTION_DURATION = 8000` */
  readonly durationMs: number
}

const NOTICES: Readonly<Record<SettingsNoticeId, SettingsNotice>> = {
  builtinClaimNeedLogin: {
    messageKey: 'settingsSourceClaimNeedLogin',
    actionKey: 'settingsSourceClaimNeedLoginAction',
    durationMs: 8000,
  },
}

/** `?notice=` → 提示；非白名单值一律当没传 */
export const settingsNoticeOf = (raw: string | undefined): SettingsNotice | null =>
  raw !== undefined && Object.hasOwn(NOTICES, raw) ? NOTICES[raw as SettingsNoticeId] : null

/**
 * #161 未登录点内置行的落点：「账户与消费 → 账号」页（未登录 = 登录表单，`?page=auth`）+ 那条带「去登录」的提示。
 * 以前落在 `?page=account`（三行列表），表单要再点一次「账号」才出来，用户看到的是「没跳到登录」。
 */
export const BUILTIN_CLAIM_NEED_LOGIN_HREF = '/settings?page=auth&notice=builtinClaimNeedLogin' as const
