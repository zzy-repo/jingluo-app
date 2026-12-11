/**
 * 用户的**消息区阅读设置**（字号 / 字重 / 行高）与「最终组合出哪套字号表」的判定。
 *
 * 与 `themePreference.ts` 同一套做法、同一个理由：`useTokens()` 要读它，而 ui-native 不能反向依赖
 * `apps/mobile` 里的设置 store。所以这里只放一个**极小的外部 store**（一个值 + 订阅），
 * 由 App 层（`presentation/settings` 的偏好接线）在偏好变化时写进来，
 * `useTokens` 用 `useSyncExternalStore` 读，读到就交给 `pickTokens(scheme, selection)`。
 *
 * 档位真源在 `tokens.ts` 的 `reading`（`reading.css` 的六档字号 / 三档字重 / 三档行高倍率），
 * 本文件**只保存「选了哪一档」**，不复制任何像素值 —— 复制就会与 `reading.css` 对不上。
 */
import type { ReadingLineName, ReadingSelection, ReadingSizeName, ReadingWeightName } from './tokens.js'

/** 旧版无设置时的落点（`reading.css:20-49`）：standard / regular / standard = 改造前的固定字号字重行高 */
export const DEFAULT_READING_SELECTION: ReadingSelection = Object.freeze({
  size: 'standard',
  weight: 'regular',
  line: 'standard',
})

/**
 * 设置页可选的档位：字号**六档**，与旧版滑块一一对应
 * （`D:/all_project/wt-rel/src/services/settings.ts` 的 `readingFontSizes` =
 * `xsmall / small / standard / large / xlarge / xxlarge`，`reading.css` 每档一块 token）。
 * 这里原先写着「旧版界面只给四档」——那是迁移时丢了两档之后补的错注释，已按基准改正。
 */
const SIZE_NAMES: readonly ReadingSizeName[] = ['xsmall', 'small', 'standard', 'large', 'xlarge', 'xxlarge']
const WEIGHT_NAMES: readonly ReadingWeightName[] = ['regular', 'medium', 'bold']
const LINE_NAMES: readonly ReadingLineName[] = ['compact', 'standard', 'relaxed']

const isSize = (value: unknown): value is ReadingSizeName =>
  typeof value === 'string' && (SIZE_NAMES as readonly string[]).includes(value)
const isWeight = (value: unknown): value is ReadingWeightName =>
  typeof value === 'string' && (WEIGHT_NAMES as readonly string[]).includes(value)
const isLine = (value: unknown): value is ReadingLineName =>
  typeof value === 'string' && (LINE_NAMES as readonly string[]).includes(value)

let current: ReadingSelection = DEFAULT_READING_SELECTION
const listeners = new Set<() => void>()

/** 当前选择（`useSyncExternalStore` 的 getSnapshot：引用稳定，值不变就返回同一个对象） */
export const getReadingSelection = (): ReadingSelection => current

/**
 * 写入一次选择。
 *
 * 脏值（旧版本存的档位名、手改存储、`undefined`）**逐字段回落默认档**而不是整体丢弃：
 * 一个字段坏了不该把用户另外两个字段的选择一起清掉。值没变则不通知，
 * 避免 `useTokens` 订阅者被无意义的写入触发整棵树重渲染。
 */
export const setReadingSelection = (next: Partial<ReadingSelection>): void => {
  const size = isSize(next.size) ? next.size : current.size
  const weight = isWeight(next.weight) ? next.weight : current.weight
  const line = isLine(next.line) ? next.line : current.line
  if (size === current.size && weight === current.weight && line === current.line) {
    return
  }
  current = Object.freeze({ size, weight, line })
  for (const listener of [...listeners]) {
    listener()
  }
}

/** 恢复默认档（「恢复默认」入口用；不写存储，存储侧由调用方删键） */
export const resetReadingSelection = (): void => setReadingSelection(DEFAULT_READING_SELECTION)

export const subscribeReadingSelection = (listener: () => void): (() => void) => {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
