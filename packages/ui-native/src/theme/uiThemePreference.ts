/**
 * 用户的界面视觉主题风格偏好（纯外部 Store，零 React 依赖以便纯 Node 用例直接加载）：
 *   · `classic`（默认）—— `main` 分支经典扁平材质样式；
 *   · `liquid-glass`   —— 液态玻璃（Liquid Glass）高透光学折射样式。
 */
export type UiTheme = 'classic' | 'liquid-glass'

export const DEFAULT_UI_THEME: UiTheme = 'classic'

export const isUiTheme = (value: unknown): value is UiTheme =>
  value === 'classic' || value === 'liquid-glass'

let current: UiTheme = DEFAULT_UI_THEME
const listeners = new Set<() => void>()

export const getUiTheme = (): UiTheme => current

export const setUiTheme = (next: UiTheme): void => {
  if (!isUiTheme(next) || next === current) {
    return
  }
  current = next
  for (const listener of [...listeners]) {
    listener()
  }
}

export const subscribeUiTheme = (listener: () => void): (() => void) => {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
