/**
 * 用户的外观偏好（跟随系统 / 浅色 / 深色）与「最终用哪套色板」的判定。
 *
 * 为什么放在 ui-native：`useTokens()` 要读它，而 ui-native 不能反向依赖 `apps/mobile`
 * 里的设置 store。所以这里只放一个**极小的外部 store**（一个值 + 订阅），
 * 由 App 层（`settingsStore.ts`）在偏好变化时写进来，`useTokens` 用 `useSyncExternalStore` 读。
 *
 * 判定是纯函数 `resolveScheme(preference, system)`：
 *   · `light` / `dark` 显式选择 → 就是它，不看系统；
 *   · `system`（缺省）→ 跟系统；系统给不出（null）按浅色，与 `normalizeScheme` 一致。
 */
import type { ColorScheme } from './tokens.js'

export type ThemePreference = 'system' | 'light' | 'dark'

export const resolveScheme = (
  preference: ThemePreference,
  system: ColorScheme | null | undefined,
): ColorScheme => {
  if (preference === 'light' || preference === 'dark') {
    return preference
  }
  return system === 'dark' ? 'dark' : 'light'
}

let current: ThemePreference = 'system'
const listeners = new Set<() => void>()

export const getThemePreference = (): ThemePreference => current

export const setThemePreference = (next: ThemePreference): void => {
  if (next !== 'system' && next !== 'light' && next !== 'dark') {
    return
  }
  if (next === current) {
    return
  }
  current = next
  for (const listener of [...listeners]) {
    listener()
  }
}

export const subscribeThemePreference = (listener: () => void): (() => void) => {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
