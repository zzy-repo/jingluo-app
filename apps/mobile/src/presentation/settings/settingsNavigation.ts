/** Pure UI navigation policy. No persistence, timers or router dependency. */
export type SettingsPage =
  | 'home'
  | 'general'
  | 'account'
  | 'profile'
  /**
   * 未登录的「账号」页 = 登录 / 注册卡（基准 `AccountConsumePage.tsx:881-943` 的 `page === 'account'`
   * 未登录分支：`subBack(null)` + `SettingsAuthCard`，标题 `accountConsumeTabAccount`「账号」）。
   * 以前它是 `account` 页里的页内状态，内容区自己画一行「返回」，与弹层顶部返回重复（#168），
   * 也没法被深链直达（#161：未登录点内置服务要直接落到登录表单）。
   */
  | 'auth'
  | 'appearance'
  | 'voice'
  | 'data'
  | 'announce'
  /** 「关于」组的「应用更新」页（#142）；帮助与反馈是**弹层**，不是页，所以没有它的 id */
  | 'update'

export function parentSettingsPage(page: SettingsPage): SettingsPage {
  return page === 'profile' || page === 'auth' ? 'account' : 'home'
}

export function settingsPageDirection(from: SettingsPage, to: SettingsPage): -1 | 1 {
  return to === 'home' || ((from === 'profile' || from === 'auth') && to === 'account') ? -1 : 1
}

/** Synchronous lock: two taps before React commits must not push two screens. */
export function createNavigationGate() {
  let locked = false
  return {
    acquire(): boolean {
      if (locked) return false
      locked = true
      return true
    },
    release(): void { locked = false },
  }
}
