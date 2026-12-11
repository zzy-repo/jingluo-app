/** 账号状态三态（signedIn / signedOut / tokenExpired）与资料页纯 ViewModel。 */
import type { SessionSnapshot } from '@jingluo/account'

/** 三态。名字就是事实，别再加「加载中」——那是另一维度（数据读取），不是账号状态 */
export type AccountViewerState = 'signedIn' | 'signedOut' | 'tokenExpired'

/**
 * 快照 + 当前时刻 → 三态。
 * `nowMs` 必须由调用方传入：这个函数是纯的，读时钟会让「三态」在测试里变成碰运气。
 */
export const selectViewerState = (snapshot: SessionSnapshot, nowMs: number): AccountViewerState => {
  if (snapshot.identity === null || snapshot.token === null) {
    return 'signedOut'
  }
  if (snapshot.token.expiresAtMs <= nowMs) {
    return 'tokenExpired'
  }
  return 'signedIn'
}

export interface AccountStatusView {
  readonly state: AccountViewerState
  readonly titleKey: string
  readonly detailKey: string
  /** 主按钮文案键；`null` = 这一态没有主按钮 */
  readonly actionKey: string | null
  /** 是否允许继续操作（过期与未登录都必须先把用户挡在登录页） */
  readonly allowsAccountActions: boolean
}

/** 三态各自的界面表现（文案键来自 `src/i18n/fragments/w14-02.ts`） */
export const selectAccountStatusView = (snapshot: SessionSnapshot, nowMs: number): AccountStatusView => {
  const state = selectViewerState(snapshot, nowMs)
  switch (state) {
    case 'signedIn':
      return {
        state,
        titleKey: 'auth.status.signedIn',
        detailKey: 'auth.status.signedIn',
        actionKey: null,
        allowsAccountActions: true,
      }
    case 'tokenExpired':
      return {
        state,
        titleKey: 'auth.status.tokenExpired',
        detailKey: 'auth.status.tokenExpiredDetail',
        actionKey: 'auth.status.relogin',
        allowsAccountActions: false,
      }
    case 'signedOut':
    default:
      return {
        state: 'signedOut',
        titleKey: 'auth.status.signedOut',
        detailKey: 'auth.status.signedOutDetail',
        actionKey: 'auth.status.relogin',
        allowsAccountActions: false,
      }
  }
}

/** 余额格式化：保留数值原值、两位小数千分位并固定加 `¥` 前缀（非有限值返回 null）。 */
export const formatYuanBalance = (balance: number): string | null => {
  if (!Number.isFinite(balance)) {
    return null
  }
  const rounded = Math.round(balance * 100) / 100
  const negative = rounded < 0
  const fixed = Math.abs(rounded).toFixed(2)
  const dot = fixed.indexOf('.')
  const whole = fixed.slice(0, dot)
  const fraction = fixed.slice(dot + 1)
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  return `${negative ? '-' : ''}¥${grouped}.${fraction}`
}

/** @deprecated 历史名，输出与 `formatYuanBalance` 完全相同（`¥` 口径）；新代码请用 `formatYuanBalance` */
export const formatUsd = formatYuanBalance

/**
 * 历史额度格式化：**元 + 一位小数**（仅保留给 `legacyQuotaClaimNotice.ts` 等人民币口径调用方）。
 * 非有限值（NaN / Infinity）不假装是 0 —— 返回 `null`。
 */
export const formatYuan = (yuan: number): string | null => {
  if (!Number.isFinite(yuan)) {
    return null
  }
  return `${(Math.round(yuan * 10) / 10).toFixed(1)} 元`
}

/** 资料页的数据来源（`GET /api/v1/user/profile` 的归一化结果，口径见 `@jingluo/account` `UserProfileUsd`） */
export interface AccountProfileSource {
  readonly email: string | null
  /** 邮箱是否已验证（绑定状态的一种）；`null` = 服务端没给 */
  readonly emailVerified: boolean | null
  /** 余额（**USD**，服务端原样；`null` = 读不到，绝不以 `0` 冒充） */
  readonly balanceUsd: number | null
}

export type ProfileRowId = 'email' | 'binding' | 'balance'

export interface ProfileRow {
  readonly id: ProfileRowId
  readonly labelKey: string
  /** 文案键（`valueKey` 与 `value` 二选一：能给原文就直接给，能渲染的文案才走键） */
  readonly valueKey: string | null
  readonly value: string | null
  readonly tone: 'primary' | 'secondary' | 'warning'
}

export interface ProfileView {
  readonly state: AccountViewerState
  readonly titleKey: string
  readonly rows: readonly ProfileRow[]
  /** 头像位/标题行的账号标识；未登录为 null */
  readonly email: string | null
  /** 余额原文（`¥12.50`，与钱包屏同一个 `¥` 口径）；读不到为 null */
  readonly balanceText: string | null
  /**
   * 绑定动作。**永远不可用**：W13-02 明确 `bind()` 在白名单里没有端点、会显式失败。
   * 与其留一个点了没反应的按钮，不如把按钮置灰并把原因写出来（`disabledReasonKey`）。
   */
  readonly bindingAction: {
    readonly enabled: boolean
    readonly labelKey: string
    readonly disabledReasonKey: string
  }
}

/** 资料页视图（bindingSupported 缺省为 false 失败关闭）。 */
export const selectProfileView = (
  snapshot: SessionSnapshot,
  profile: AccountProfileSource | null,
  nowMs: number,
  options: { readonly bindingSupported?: boolean } = {},
): ProfileView => {
  const state = selectViewerState(snapshot, nowMs)
  const bindingSupported = options.bindingSupported === true
  const email = profile?.email ?? (snapshot.identity === null ? null : snapshot.identity.email)
  const balanceText = profile === null || profile.balanceUsd === null ? null : formatYuanBalance(profile.balanceUsd)

  const bindingRow: ProfileRow = !bindingSupported
    ? {
        id: 'binding',
        labelKey: 'auth.profile.binding',
        valueKey: 'auth.profile.bindingUnsupported',
        value: null,
        tone: 'warning',
      }
    : profile === null || profile.emailVerified === null
      ? {
          id: 'binding',
          labelKey: 'auth.profile.binding',
          valueKey: 'auth.profile.bindingUnknown',
          value: null,
          tone: 'secondary',
        }
      : {
          id: 'binding',
          labelKey: 'auth.profile.binding',
          valueKey: profile.emailVerified ? 'auth.profile.bindingBound' : 'auth.profile.bindingUnbound',
          value: null,
          tone: profile.emailVerified ? 'primary' : 'secondary',
        }

  const emailRow: ProfileRow =
    email === null
      ? { id: 'email', labelKey: 'auth.profile.email', valueKey: 'auth.profile.guest', value: null, tone: 'secondary' }
      : { id: 'email', labelKey: 'auth.profile.email', valueKey: null, value: email, tone: 'primary' }

  const balanceRow: ProfileRow =
    balanceText === null
      ? { id: 'balance', labelKey: 'auth.profile.balance', valueKey: 'auth.profile.balanceUnknown', value: null, tone: 'secondary' }
      : { id: 'balance', labelKey: 'auth.profile.balance', valueKey: null, value: balanceText, tone: 'primary' }

  return {
    state,
    titleKey: 'auth.profile.title',
    rows: [emailRow, bindingRow, balanceRow],
    email,
    balanceText,
    bindingAction: {
      enabled: bindingSupported && state === 'signedIn',
      labelKey: 'auth.profile.binding',
      disabledReasonKey: 'auth.profile.bindingUnsupportedDetail',
    },
  }
}

/** 退出登录的两个入口（本机 / 全设备），文案与「会不会吊销服务端会话」分开说清楚 */
export interface LogoutOptions {
  readonly localLabelKey: string
  readonly allDevicesLabelKey: string
  readonly allDevicesHintKey: string
}

export const LOGOUT_OPTIONS: LogoutOptions = {
  localLabelKey: 'auth.profile.logout',
  allDevicesLabelKey: 'auth.profile.logoutAll',
  allDevicesHintKey: 'auth.profile.logoutAllHint',
}
