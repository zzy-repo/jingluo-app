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
 *   3. 落盘（localStorage）、脏值回落默认档、默认档 = 改造前现状，三条都在那份 store 里已经写好，
 *      重写一遍等于把「旧版手感不变」这条口径抄错一次。
 *
 * 本文件只做两件事：把 store 包成一个 hook（订阅语言变化 → 页面重渲染 → `props.t` 立刻换语种），
 * 以及把**阅读设置**镜像进 `@jingluo/ui-native` 的 `readingPreference` 外部 store ——
 * `useTokens()` 靠它把字号 / 字重 / 行高真正铺到消息区（见 `theme/useTokens.ts`）。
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

import { setReadingSelection } from '@jingluo/ui-native'

export type { EnterKeyMode, Locale, ReadingFontSize, ReadingFontWeight, ReadingLineHeight, ThinkingDisplay, TtsVoice, UiTheme }

/**
 * 阅读设置 → 消息区字号表的桥。
 *
 * 模块级订阅（与 `settingsStore.ts` 里 `theme` → `setThemePreference` 的做法同一套理由）：
 * 用户点一次「特大」，store 变、`readingPreference` 跟着变、`useTokens()` 的订阅者下次渲染就用新字号。
 * 先立即同步一次当前值，冷启动读回的历史设置也能正确生效。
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
