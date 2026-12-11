/**
 * 组件层获取 token 的唯一入口。
 *
 * 为什么要有 hook 而不是让组件直接 import tokens：主题要同时跟「用户的外观偏好」和系统深色模式走。
 *   · 偏好（跟随系统 / 浅色 / 深色）来自 `themePreference.ts` 的外部 store（App 层的设置 store 写入）；
 *   · 系统方案只有 RN 的 `useColorScheme()` 拿得到。
 * 选色/回落的判断在 `resolveScheme` / `pickTokens` / `normalizeScheme`（纯函数），所以逻辑仍然可测，
 * hook 里只剩两次读取。偏好是 `system`（缺省）时行为与改动前完全一致。
 *
 * 消息区阅读设置（字号 / 字重 / 行高）同一条路子：值在 `readingPreference.ts` 的外部 store 里，
 * 由 App 层的设置页写入，这里用 `useSyncExternalStore` 读，读到的档位交给
 * `pickTokens(scheme, selection)` 组合出消息区那几档字号 —— 所以改完设置，正文**下一次渲染就变**，
 * 不需要重启、也不需要把主题与会话状态搬来搬去。没读过设置（缺省档）时 `pickTokens` 返回原对象，
 * 与改动前的 token 完全同一份引用。
 */
import { useSyncExternalStore } from 'react'
import { useColorScheme } from 'react-native'

import { getReadingSelection, subscribeReadingSelection } from './readingPreference.js'
import { getThemePreference, resolveScheme, subscribeThemePreference } from './themePreference.js'
import { normalizeScheme, pickTokens, type ColorScheme, type Tokens } from './tokens.js'

export function useTokens(): Tokens {
  const system = useColorScheme()
  const preference = useSyncExternalStore(subscribeThemePreference, getThemePreference, getThemePreference)
  const reading = useSyncExternalStore(subscribeReadingSelection, getReadingSelection, getReadingSelection)
  return pickTokens(
    resolveScheme(preference, system === 'dark' || system === 'light' ? system : null),
    reading,
  )
}

export { pickTokens, normalizeScheme }
export type { ColorScheme, Tokens }
