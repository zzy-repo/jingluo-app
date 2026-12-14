import { create } from 'zustand'
/**
 * 思考过程（reasoning / think 内容）的显示方式，与「深度思考」开关是两件事：
 * 那个开关决定要不要思考，这里决定思考内容怎么呈现。
 * - collapsed：只留一行「已思考（用时 N 秒）」，点开才渲染正文（默认）
 * - expanded：默认展开（旧的观感）
 * - hidden：思考内容完全不渲染，也不占位
 *
 * 档位类型的定义在 `src/services/chat/pure/thinkingDisplay.ts`（布局判定的纯函数真源，
 * 两套壳共用）：类型跟着逻辑走，`pure/` 才不必反向 import 本 store —— ARCH-PURE-CLOSURE
 * 要求 pure 文件的传递闭包里不许出现 localStorage/navigator，而本文件恰好有。
 * 这里 import 进来自己用 + 原样再导出，调用方的 `from '…/services/settings.js'` 路径不变。
 */
import type { ThinkingDisplay } from './chat/pure/thinkingDisplay.js'
import type { TtsVoice } from './ttsVoice.js'
import { normalizeLocation, type UserLocation } from './location.js'

export type { ThinkingDisplay }

export type Locale = 'zh-CN' | 'en-US'

/** 主题偏好；默认跟随系统 */
export type ThemePreference = 'light' | 'dark' | 'system'

/** 界面视觉主题；默认 classic（main 分支经典扁平样式），可选 liquid-glass（液态玻璃样式） */
export type UiTheme = 'classic' | 'liquid-glass'

/**
 * 消息区阅读设置（issue #102）：字号 / 字重 / 行高各三到四档。
 * 档位值只是「选了什么」，具体像素落在 src/styles/reading.css 的 token 上；
 * 默认档（standard / regular / standard）等于仓库改造前的固定字号字重行高。
 */
export type ReadingFontSize = 'xsmall' | 'small' | 'standard' | 'large' | 'xlarge' | 'xxlarge'
export type ReadingFontWeight = 'regular' | 'medium' | 'bold'
export type ReadingLineHeight = 'compact' | 'standard' | 'relaxed'

/**
 * 回车键行为（issue #108）。默认 enter-send = 改造前写死的行为，老用户升级后手感不变：
 * - enter-send：回车发送，Shift+回车换行
 * - modifier-send：回车换行，Ctrl/Cmd+回车发送
 * - button-only：回车只换行，必须点发送按钮
 * 判定逻辑在 components/chatInput/enterKey.ts（纯函数），这里只负责「选了哪一档」。
 */
export type EnterKeyMode = 'enter-send' | 'modifier-send' | 'button-only'

/**
 * 本机设置，存 localStorage：语言、主题、位置、朗读音色、深度思考开关、
 * 思考过程显示方式、智能搜索开关、侧边栏收起状态。
 * API Key 不再单独存放，改由 providers.ts 的模型服务配置管理（旧 chat-demo:api-key 仅用于迁移）。
 */
type Settings = {
  locale: Locale
  themePreference: ThemePreference
  uiTheme: UiTheme
  location: UserLocation | null
  ttsVoice: TtsVoice
  /** 深度思考开关（默认开启，由输入栏「深度思考」独立控制） */
  thinking: boolean
  thinkingDisplay: ThinkingDisplay
  readingFontSize: ReadingFontSize
  readingFontWeight: ReadingFontWeight
  readingLineHeight: ReadingLineHeight
  enterKeyMode: EnterKeyMode
  search: boolean
  siderCollapsed: boolean
}

const KEYS = {
  locale: 'chat-demo:locale',
  location: 'chat-demo:location',
  themePreference: 'chat-demo:theme-preference',
  uiTheme: 'chat-demo:ui-theme',
  ttsVoice: 'chat-demo:tts-voice',
  thinking: 'chat-demo:thinking',
  thinkingDisplay: 'chat-demo:thinking-display',
  readingFontSize: 'chat-demo:reading-font-size',
  readingFontWeight: 'chat-demo:reading-font-weight',
  readingLineHeight: 'chat-demo:reading-line-height',
  enterKeyMode: 'chat-demo:enter-key-mode',
  search: 'chat-demo:search',
  siderCollapsed: 'chat-demo:sider-collapsed',
} as const

const read = (key: string) => {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

const write = (key: string, value: string | null) => {
  try {
    if (value === null) {
      localStorage.removeItem(key)
    } else {
      localStorage.setItem(key, value)
    }
  } catch {
    // 存储不可用时只在内存中生效
  }
}

/** 位置选择模式跟随浏览器语言，与应用内选择的界面语言无关。 */
export const isChineseBrowser = (): boolean =>
  (typeof navigator !== 'undefined' && typeof navigator.language === 'string' ? navigator.language : 'zh')
    .toLowerCase()
    .startsWith('zh')

const initialLocale = (): Locale => {
  const saved = read(KEYS.locale)
  if (saved === 'zh-CN' || saved === 'en-US') {
    return saved
  }
  return isChineseBrowser() ? 'zh-CN' : 'en-US'
}

const initialLocation = (): UserLocation | null => {
  try {
    const location = normalizeLocation(JSON.parse(read(KEYS.location) ?? 'null'))
    if (!location) {
      return null
    }
    return isChineseBrowser()
      ? location.region === 'CN' && location.province
        ? location
        : null
      : { region: location.region }
  } catch {
    return null
  }
}

/** 未保存过时跟随系统 */
const initialThemePreference = (): ThemePreference => {
  const saved = read(KEYS.themePreference)
  return saved === 'light' || saved === 'dark' ? saved : 'system'
}

const initialUiTheme = (): UiTheme => {
  const saved = read(KEYS.uiTheme)
  return saved === 'classic' ? 'classic' : 'liquid-glass'
}

/** 思考过程默认折叠；脏值回落折叠，不把非法值渲染出去 */
const initialThinkingDisplay = (): ThinkingDisplay => {
  const saved = read(KEYS.thinkingDisplay)
  return saved === 'expanded' || saved === 'hidden' || saved === 'collapsed' ? saved : 'collapsed'
}

/** 阅读设置默认档 = 改造前的现状（16px / 常规 / 标准行距）；脏值回落默认档 */
const initialReadingFontSize = (): ReadingFontSize => {
  const saved = read(KEYS.readingFontSize)
  const all: readonly string[] = ['xsmall', 'small', 'standard', 'large', 'xlarge', 'xxlarge']
  return saved !== null && all.includes(saved) ? (saved as ReadingFontSize) : 'standard'
}

const initialReadingFontWeight = (): ReadingFontWeight => {
  const saved = read(KEYS.readingFontWeight)
  return saved === 'medium' || saved === 'bold' || saved === 'regular' ? saved : 'regular'
}

const initialReadingLineHeight = (): ReadingLineHeight => {
  const saved = read(KEYS.readingLineHeight)
  return saved === 'compact' || saved === 'relaxed' || saved === 'standard' ? saved : 'standard'
}

/** 移动端原生默认「仅换行、点按钮发送」（避免软键盘误发），Web 桌面保持「回车发送」；脏值回落默认档 */
const isReactNativeRuntime = (): boolean =>
  typeof navigator !== 'undefined' && navigator.product === 'ReactNative'

const initialEnterKeyMode = (): EnterKeyMode => {
  const saved = read(KEYS.enterKeyMode)
  return saved === 'enter-send' || saved === 'modifier-send' || saved === 'button-only'
    ? saved
    : isReactNativeRuntime()
      ? 'button-only'
      : 'enter-send'
}

/** 未保存过时使用服务端默认音色 stella（海星） */
const initialTtsVoice = (): TtsVoice => (read(KEYS.ttsVoice) === 'tide' ? 'tide' : 'stella')

/**
 * 深度思考开关默认值 = 开启（true）。
 * 仅在老设备尚未写过 `chat-demo:thinking` 且旧键明确为 `'fast'` 时做一次性兼容迁移。
 */
const initialThinking = (): boolean => {
  const saved = read(KEYS.thinking)
  if (saved === 'true' || saved === 'false') {
    return saved === 'true'
  }
  return read('chat-demo:chat-mode') !== 'fast'
}

export const useSettings = create<Settings>(() => {
  return {
    locale: initialLocale(),
    location: initialLocation(),
    themePreference: initialThemePreference(),
    uiTheme: initialUiTheme(),
    ttsVoice: initialTtsVoice(),
    thinking: initialThinking(),
    thinkingDisplay: initialThinkingDisplay(),
    readingFontSize: initialReadingFontSize(),
    readingFontWeight: initialReadingFontWeight(),
    readingLineHeight: initialReadingLineHeight(),
    enterKeyMode: initialEnterKeyMode(),
    search: read(KEYS.search) === 'true',
    siderCollapsed: read(KEYS.siderCollapsed) === 'true',
  }
})

export const setLocale = (locale: Locale) => {
  write(KEYS.locale, locale)
  useSettings.setState({ locale })
}

export const setThemePreference = (themePreference: ThemePreference) => {
  write(KEYS.themePreference, themePreference)
  useSettings.setState({ themePreference })
}

export const setUiTheme = (uiTheme: UiTheme) => {
  write(KEYS.uiTheme, uiTheme)
  useSettings.setState({ uiTheme })
}

export const setTtsVoice = (ttsVoice: TtsVoice) => {
  write(KEYS.ttsVoice, ttsVoice)
  useSettings.setState({ ttsVoice })
}

/** 切换输入栏的「深度思考」开关（直接落盘，不再关联已移除的快速/专家模式）。 */
export const setThinking = (thinking: boolean) => {
  write(KEYS.thinking, String(thinking))
  useSettings.setState({ thinking })
}

export const setThinkingDisplay = (thinkingDisplay: ThinkingDisplay) => {
  write(KEYS.thinkingDisplay, thinkingDisplay)
  useSettings.setState({ thinkingDisplay })
}

export const setReadingFontSize = (readingFontSize: ReadingFontSize) => {
  write(KEYS.readingFontSize, readingFontSize)
  useSettings.setState({ readingFontSize })
}

export const setReadingFontWeight = (readingFontWeight: ReadingFontWeight) => {
  write(KEYS.readingFontWeight, readingFontWeight)
  useSettings.setState({ readingFontWeight })
}

export const setReadingLineHeight = (readingLineHeight: ReadingLineHeight) => {
  write(KEYS.readingLineHeight, readingLineHeight)
  useSettings.setState({ readingLineHeight })
}

/** 回车键行为的唯一写入口：切换后立即生效（输入框订阅同一个 store），并落 localStorage */
export const setEnterKeyMode = (enterKeyMode: EnterKeyMode) => {
  write(KEYS.enterKeyMode, enterKeyMode)
  useSettings.setState({ enterKeyMode })
}

export const setSearch = (search: boolean) => {
  write(KEYS.search, String(search))
  useSettings.setState({ search })
}

export const setSiderCollapsed = (siderCollapsed: boolean) => {
  write(KEYS.siderCollapsed, String(siderCollapsed))
  useSettings.setState({ siderCollapsed })
}
