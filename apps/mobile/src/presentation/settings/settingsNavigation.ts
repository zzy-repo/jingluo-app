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
  | 'pricing'
  | 'appearance'
  | 'voice'
  | 'data'
  | 'announce'
  /** 「关于」组的「应用更新」页（#142）；帮助与反馈是**弹层**，不是页，所以没有它的 id */
  | 'update'

export function parentSettingsPage(page: SettingsPage): SettingsPage {
  return page === 'profile' || page === 'auth' || page === 'pricing' ? 'account' : 'home'
}

export function settingsPageDirection(from: SettingsPage, to: SettingsPage): -1 | 1 {
  return to === 'home' || ((from === 'profile' || from === 'auth' || from === 'pricing') && to === 'account') ? -1 : 1
}

export function isSettingsRoutePathname(pathname: string | null | undefined): boolean {
  return pathname === '/settings' || (typeof pathname === 'string' && pathname.startsWith('/settings/'))
}

/**
 * 仅当液态玻璃主题下 `/settings` 确实失焦**且**当前路由已切换到同栈或上层其它路由
 * （如 `/models`、`/wallet`、`/login`）时才隐藏底层 `/settings`；
 * 若当前 pathname 仍在 `/settings`（例如 Android 预测性返回取消、系统弹窗或焦点事件抖动），
 * 绝不置 `opacity: 0` + `pointerEvents="none"`，避免误锁死整个设置界面。
 */
export function shouldHideSettingsUnderStackedModal(input: {
  readonly isLiquidGlass: boolean
  readonly isFocused: boolean
  readonly pathname: string | null | undefined
}): boolean {
  if (!input.isLiquidGlass || input.isFocused) {
    return false
  }
  if (typeof input.pathname !== 'string' || input.pathname.trim() === '') {
    return true
  }
  return !isSettingsRoutePathname(input.pathname)
}

export interface SettingsUrlSyncDecision {
  readonly nextPage: SettingsPage | null
  readonly clearPendingLocal: boolean
  readonly shouldCleanInvalidParam: boolean
}

/**
 * 外部 `?page=` 参数变化时的纯判定函数：
 *  - 仅在外部 `urlPage` 相对上次观察到的 `lastUrlPage` 真正变化、且当前没有未回流的本地切页时才同步 `location`；
 *  - 若外部回流已追平 `pendingLocalPage`，则清除 `pendingLocalPage`；
 *  - 对非法非空 `pageParam` 的清理做单次幂等去重（空串 `''` 不反复清洗），杜绝 `setParams({ page: undefined })` 在
 *    Expo Router 序列化为空串时触发无限重渲染死循环。
 */
export function planSettingsUrlSync(input: {
  readonly pageParam: string | undefined
  readonly urlPage: SettingsPage
  readonly lastUrlPage: SettingsPage
  readonly pendingLocalPage: SettingsPage | null
  readonly lastCleanedParam: string | undefined
}): SettingsUrlSyncDecision {
  const urlChanged = input.urlPage !== input.lastUrlPage
  const clearPendingLocal = input.pendingLocalPage !== null && input.urlPage === input.pendingLocalPage
  const nextPage = urlChanged && input.pendingLocalPage === null ? input.urlPage : null
  const isInvalidNonEmptyParam =
    input.pageParam !== undefined && input.pageParam !== '' && input.pageParam !== input.urlPage
  const shouldCleanInvalidParam = isInvalidNonEmptyParam && input.lastCleanedParam !== input.pageParam
  return {
    nextPage,
    clearPendingLocal,
    shouldCleanInvalidParam,
  }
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

export interface ModalStackNavigatorLike {
  canGoBack?(): boolean
  goBack?(): void
  getParent?(): ModalStackNavigatorLike | undefined
}

export interface ModalStackRouterLike {
  canGoBack(): boolean
  back(): void
  replace(href: '/'): void
}

/**
 * Dismiss the enclosing modal group back to the underlying route (e.g. `/?sessionId=...`)
 * without replacing or clearing the root route's search params.
 *
 * Avoids `router.dismissTo('/')`, which dispatches `POP_TO '/'` with empty params and resets
 * an open chat conversation back to a blank new chat.
 */
export function dismissModalStack(
  navigation: ModalStackNavigatorLike | null | undefined,
  router: ModalStackRouterLike,
): void {
  const parent = navigation?.getParent?.()
  if (parent !== undefined && typeof parent.canGoBack === 'function' && parent.canGoBack() && typeof parent.goBack === 'function') {
    parent.goBack()
    return
  }
  if (navigation !== null && navigation !== undefined && typeof navigation.canGoBack === 'function' && navigation.canGoBack() && typeof navigation.goBack === 'function') {
    navigation.goBack()
    return
  }
  if (router.canGoBack()) {
    router.back()
    return
  }
  router.replace('/')
}
