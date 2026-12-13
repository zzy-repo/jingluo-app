/**
 * 设置页的**偏好读写入口**（语言 / 朗读音色 / 思考过程 / 回车键 / 阅读设置）。
 *
 * 为什么直接用共享内核的 `src/services/settings.ts` 而不是在 `settingsStore.ts` 里再造一份：
 *   1. 那七个字段**早就存在**（`locale` / `ttsVoice` / `thinkingDisplay` / `enterKeyMode` /
 *      `readingFontSize` / `readingFontWeight` / `readingLineHeight`），缺的只是界面入口 ——
 *      再复制一份状态，就会出现「设置页写 A、i18n 读 B」这种谁都不算错的错；
 *   2. `root src/i18n` 的 `translateUntrusted()` 读的就是这份 store 的 `locale`
 *      （`src/i18n/index.ts:157` `currentLocale()`），所以只有写这一份，「切 English 界面真的变英文」
 *      才成立；
 *   3. Web 落盘走 `localStorage`，原生宿主（Android / iOS）由 `settingsStore.ts` 的
 *      `attachSettingsPersistence` 统一订阅落入 SQLite `settings` 表并在冷启动读回同步至 UI Kit。
 *
 * 注意：这里**不缓存** store 快照。`useSettings()` 返回的就是 store 里那个稳定对象，
 * 包成新对象会破坏 zustand 的快照相等性，反而导致多余重渲染。
 */
import {
  setEnterKeyMode,
  setLocale,
  setReadingFontSize,
  setReadingFontWeight,
  setReadingLineHeight,
  setThinkingDisplay,
  setTtsVoice,
  useSettings,
  type EnterKeyMode,
  type Locale,
  type ReadingFontSize,
  type ReadingFontWeight,
  type ReadingLineHeight,
  type ThinkingDisplay,
  type UiTheme,
} from '../../../../../src/services/settings.js'
import { dispatchSettings, useSettingsStore } from './settingsStore.js'
import type { TtsVoice } from '../../../../../src/services/ttsVoice.js'

import { setReadingSelection } from '@jingluo/ui-native/theme/readingPreference'

export type { EnterKeyMode, Locale, ReadingFontSize, ReadingFontWeight, ReadingLineHeight, ThinkingDisplay, TtsVoice, UiTheme }

/**
 * 阅读设置 → 消息区字号表的桥（与 `settingsStore.ts` 保持同口径幂等同步，确保单页独立挂载测试也生效）。
 */
const syncReadingSelection = (state: {
  readonly readingFontSize: ReadingFontSize
  readonly readingFontWeight: ReadingFontWeight
  readonly readingLineHeight: ReadingLineHeight
}): void => {
  setReadingSelection({
    size: state.readingFontSize,
    weight: state.readingFontWeight,
    line: state.readingLineHeight,
  })
}

syncReadingSelection(useSettings.getState())
useSettings.subscribe((state) => syncReadingSelection(state))

export interface PreferenceSettings {
  readonly locale: Locale
  readonly uiTheme: UiTheme
  readonly ttsVoice: TtsVoice
  readonly thinkingDisplay: ThinkingDisplay
  readonly enterKeyMode: EnterKeyMode
  readonly readingFontSize: ReadingFontSize
  readonly readingFontWeight: ReadingFontWeight
  readonly readingLineHeight: ReadingLineHeight
  readonly setLocale: (locale: Locale) => void
  readonly setUiTheme: (uiTheme: UiTheme) => void
  readonly setTtsVoice: (voice: TtsVoice) => void
  readonly setThinkingDisplay: (display: ThinkingDisplay) => void
  readonly setEnterKeyMode: (mode: EnterKeyMode) => void
  readonly setReadingFontSize: (size: ReadingFontSize) => void
  readonly setReadingFontWeight: (weight: ReadingFontWeight) => void
  readonly setReadingLineHeight: (line: ReadingLineHeight) => void
}

/** 订阅整份偏好（含 `locale`）：语言一变，所有调用方重渲染，`props.t` 再取就是新语种的文案 */
const setUiThemePref = (uiTheme: UiTheme): void => {
  dispatchSettings({ type: 'setUiTheme', uiTheme })
}

export const usePreferenceSettings = (): PreferenceSettings => {
  const state = useSettings()
  const uiTheme = useSettingsStore((s) => s.state.uiTheme)
  return {
    locale: state.locale,
    uiTheme,
    ttsVoice: state.ttsVoice,
    thinkingDisplay: state.thinkingDisplay,
    enterKeyMode: state.enterKeyMode,
    readingFontSize: state.readingFontSize,
    readingFontWeight: state.readingFontWeight,
    readingLineHeight: state.readingLineHeight,
    setLocale,
    setUiTheme: setUiThemePref,
    setTtsVoice,
    setThinkingDisplay,
    setEnterKeyMode,
    setReadingFontSize,
    setReadingFontWeight,
    setReadingLineHeight,
  }
}
