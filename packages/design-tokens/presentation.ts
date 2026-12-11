/** WhaleFall visual language. Platform-independent, no business or native dependencies. */
export const presentation = Object.freeze({
  pageGutter: 16,
  sectionGap: 24,
  cardPadding: 16,
  cardRadius: 14,
  fieldRadius: 12,
  fieldHeight: 48,
  sheetRadius: 24,
  sheetBackHeight: 36,
  sheetContentGap: 6,
  sheetCloseSize: 30,
  sheetListGutter: 16,
  sheetModelGutter: 8,
  sheetWalletGutter: 16,
  sheetTopRatio: 0.20,
  sheetTopMin: 32,
  sheetTopMax: 200,
  sheetHeaderHeight: 58,
  touchTarget: 44,
  settingsRowHeight: 56,
  /** 窄屏消息列左右行内 padding 20（Legacy 390×844 / 360×800 实测：消息行 x=20） */
  compactMessageGutter: 20,
  wideMessageGutter: 44,
  contentMaxWidth: 720,
  authMaxWidth: 320,
})

export const presentationColors = Object.freeze({
  light: Object.freeze({ surface: '#f9fafb', field: '#f5f5f5', fieldFocused: '#eef0f3', selected: '#e8edff', groupLabel: '#81858c', close: '#edeef0', muted: '#696e76' }),
  dark: Object.freeze({ surface: '#1b1b1c', field: '#2c2c2e', fieldFocused: '#353638', selected: '#283142', groupLabel: '#adb2b8', close: '#353638', muted: '#adb2b8' }),
})

/** Top gap adapts to compact/landscape/keyboard-resized windows. Never exceed available height. */
export function sheetTopGap(height: number, bottomInset = 0): number {
  const available = Math.max(0, height - Math.max(0, bottomInset))
  return Math.min(Math.max(0, available - 280), presentation.sheetTopMax,
    Math.max(presentation.sheetTopMin, Math.round(available * presentation.sheetTopRatio)))
}
