export type ImeState = {
  readonly composing: boolean

  readonly suppressed: number
}

export const IDLE_IME: ImeState = Object.freeze({ composing: false, suppressed: 0 })

export type ImeEvent =
  | { readonly type: 'compositionStart' }
  | { readonly type: 'compositionEnd' }
  /** 回车 / 发送键：**意图**，能否发送由组合态决定 */
  | { readonly type: 'enter' }

export type ImeStep = {
  readonly state: ImeState

  readonly send: boolean
}

export const stepIme = (state: ImeState, event: ImeEvent): ImeStep => {
  switch (event.type) {
    case 'compositionStart':
      return { state: { ...state, composing: true }, send: false }
    case 'compositionEnd':
      return { state: { ...state, composing: false }, send: false }
    case 'enter':
      return state.composing
        ? { state: { ...state, suppressed: state.suppressed + 1 }, send: false }
        : { state, send: true }
    default:
      // 失败关闭：不认识的事件一律不构成发送意图（宁可少发一条，也不发半截拼音）
      return { state, send: false }
  }
}

export const IME_SUBMIT_KEYS: readonly string[] = Object.freeze(['Enter', 'NumpadEnter'])

export const isSubmitKey = (key: string): boolean => IME_SUBMIT_KEYS.includes(key)

export const shouldSubmitWebEnter = (
  mode: import('../settings/usePreferenceSettings.js').EnterKeyMode,
  event: {
    readonly key: string
    readonly keyCode: number
    readonly isComposing: boolean
    readonly shiftKey: boolean
    readonly altKey: boolean
    readonly ctrlKey: boolean
    readonly metaKey: boolean
    readonly defaultPrevented: boolean
  },
  composing: boolean,
): boolean => {
  if (!isSubmitKey(event.key) || event.defaultPrevented || composing || event.isComposing || event.keyCode === 229) return false
  if (event.shiftKey || event.altKey) return false
  const modifier = event.ctrlKey === true || event.metaKey === true
  return mode === 'enter-send' ? !modifier : mode === 'modifier-send' && modifier
}
