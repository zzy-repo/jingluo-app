/**
 * 「设置」弹层的内部切页导航 —— 一个容器 + 内部换内容，取代「8 个独立路由」。
 *
 * 为什么把弹层导航收进 context，而不是继续用 8 个路由：
 * 旧版 Android App 的「设置」是**一个** `android.app.Dialog`，6 个子页共用同一个外框，
 * 切页只是换内容。迁到 Expo Router 后一度做成 7 个独立路由，每点一个子页就推一个新的
 * 透明原生 Screen，于是：
 *   ① 「聊天页 + 设置主页 + 设置子页」三层同时活着做 alpha 合成 —— 切页肉眼可见卡顿；
 *   ② 每个子页都重新跑一次 `useSettingsRouteModel()` —— 重读端口、重算区块、重读存储。
 * 现在退化回「一个容器 + 内部切页」：容器（`app/(main)/settings.tsx`）只调一次装配 hook，
 * 用这里的 context 把「当前是哪一页」和「怎么切」交给外壳与各级行；子页只是同一棵树里
 * 被换掉的一块内容，没有任何新 Screen 入栈，装配也只跑一次。
 * 子页路由文件仍然保留（深链与旧链接要能用），但它们只做重定向，不再自己画外壳。
 *
 * 没有 Provider 时 `useSettingsNav()` 返回 `null`：调用方各自回落到旧的 `router.push` / 路由动作，
 * 所以仍在用旧路由的调用点（独立路由页、测试、将来的其它入口）不会因为缺 context 硬崩。
 */
import type { ReactNode } from 'react'
import { createContext, useContext } from 'react'

/** 弹层内部的 8 个「页」：主页 + 7 个子页（与旧版 Dialog 的主页 / 子页一一对应） */
import type { SettingsPage } from './settingsNavigation.js'
export type { SettingsPage } from './settingsNavigation.js'
// Issue #199：`'/data-protection'` 已从这条联合里移除 —— 那一页整页删除（基准 92b87a24 没有它），
// 「数据管理」走弹层内部的 `openPage('data')`，不再是「跳到外部整屏页」。
export type SettingsExternalRoute = '/models' | '/wallet' | '/login' | '/ours-services'

/** 容器交给内部组件的切页能力：`page` 只读，`openPage` / `back` / `close` 各一个动作 */
export interface SettingsNav {
  readonly page: SettingsPage
  readonly openPage: (page: SettingsPage) => void
  readonly openRoute: (route: SettingsExternalRoute) => void
  readonly back: () => void
  readonly close: () => void
  /**
   * 弹层级轻提示（基准全局 `showToast`，`toastState.ts:15` 纯文字 3000ms）。
   * 设置弹层只有一个 Toast 宿主（容器里那一颗），子页不各画一份。可选：旧路由 / 测试里没有宿主。
   */
  readonly toast?: (message: { readonly key: string; readonly error?: boolean }) => void
}

const SettingsNavContext = createContext<SettingsNav | null>(null)

export interface SettingsNavProviderProps {
  readonly value: SettingsNav
  readonly children: ReactNode
}

/** 只做一层薄封装：context 的缺省值（null）与类型都收在本文件，调用方不必知道内部实现 */
export function SettingsNavProvider({ value, children }: SettingsNavProviderProps): ReactNode {
  return <SettingsNavContext.Provider value={value}>{children}</SettingsNavContext.Provider>
}

/** 取当前弹层的切页能力；**不在弹层里**时返回 null，由调用方回落到 `router.push` */
export function useSettingsNav(): SettingsNav | null {
  return useContext(SettingsNavContext)
}
