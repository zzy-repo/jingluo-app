export const uncoveredBottomInset = (keyboardVisible: boolean, safeAreaBottom: number): number =>
  keyboardVisible ? 0 : Math.max(safeAreaBottom, 0)

export const caveatBottomPadding = (keyboardVisible: boolean, safeAreaBottom: number): number =>
  keyboardVisible ? 0 : Math.max(uncoveredBottomInset(false, safeAreaBottom), 8)