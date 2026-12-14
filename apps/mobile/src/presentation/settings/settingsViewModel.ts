/**
 * SettingsScreen 的 ViewModel：纯函数 `(state, event) -> state`。
 *
 * 只收「本包需要守住的那几条设置」：外观主题、以及数据保护入口的跳转意图。
 * 其它设置项（模型、Key、诊断）属各自 feature 包，不在这里造第二份。
 *
 * #96：原来这里还有一条「流式刷新节奏 30–60ms」的夹取管道（`streamFlushMs` / `clampedFrom` /
 * `clampFlushMs` / `setStreamFlushMs`）。基准 `92b87a24` 没有这个控件（设置页也没有这一行），
 * 用户可见的入口根本不存在，底下却留着一条完整的「改值 → 夹取 → 留痕 → 落盘」死管道，
 * 所以整条删掉。聊天页真正的流式合并节奏是 `chatViewModel` 的 `STREAM_FLUSH_MIN_MS`（30ms，
 * 定值、不可配），那条是活代码，与本次无关、未动。
 */

export type ThemePreference = 'system' | 'light' | 'dark'
export type UiTheme = 'classic' | 'liquid-glass'

export interface SettingsState {
  readonly theme: ThemePreference
  readonly uiTheme: UiTheme
  readonly sections: readonly SettingsSectionId[]
  /** 数据保护入口的跳转意图（由 shell 消费；VM 不执行导航） */
  readonly navigationIntent: 'dataProtection' | null
}

export type SettingsSectionId = 'chat' | 'appearance' | 'dataProtection'

export type SettingsEvent =
  | { readonly type: 'setTheme'; readonly theme: ThemePreference }
  | { readonly type: 'setUiTheme'; readonly uiTheme: UiTheme }
  | { readonly type: 'openDataProtection' }
  | { readonly type: 'navigationHandled' }
  | { readonly type: 'reset' }

export const createSettingsState = (overrides: Partial<SettingsState> = {}): SettingsState => ({
  theme: 'system',
  uiTheme: 'liquid-glass',
  sections: ['chat', 'appearance', 'dataProtection'],
  navigationIntent: null,
  ...overrides,
})

export const reduceSettings = (state: SettingsState, event: SettingsEvent): SettingsState => {
  switch (event.type) {
    case 'setTheme': {
      return { ...state, theme: event.theme }
    }

    case 'setUiTheme': {
      return { ...state, uiTheme: event.uiTheme }
    }

    case 'openDataProtection': {
      return { ...state, navigationIntent: 'dataProtection' }
    }

    case 'navigationHandled': {
      return { ...state, navigationIntent: null }
    }

    case 'reset': {
      return createSettingsState()
    }

    default:
      return state
  }
}

export interface SettingsRowView {
  readonly id: string
  readonly labelKey: string
  readonly valueKey: string
  readonly tone: 'danger' | 'warning' | 'ok'
}

export interface SettingsScreenView {
  readonly theme: ThemePreference
  readonly rows: readonly SettingsRowView[]
}

export const selectSettingsScreen = (state: SettingsState): SettingsScreenView => ({
  theme: state.theme,
  rows: [
    { id: 'theme', labelKey: 'settings.row.theme', valueKey: `settings.theme.${state.theme}`, tone: 'ok' },
    { id: 'dataProtection', labelKey: 'settings.row.dataProtection', valueKey: 'settings.row.dataProtectionHint', tone: 'warning' },
  ],
})
