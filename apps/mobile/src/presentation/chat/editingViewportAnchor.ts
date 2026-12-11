export interface EditingViewportRect {
  readonly itemTop: number
  readonly itemHeight: number
  readonly scrollOffset: number
  readonly viewportHeight: number
  readonly margin?: number
}

const DEFAULT_EDITING_MARGIN = 16
const TALL_ITEM_TOP_THRESHOLD = 96

/** Keep the inline editor inside the shrunk viewport above the keyboard without jumping to bottom. */
export const computeEditingEnsureVisibleOffset = ({
  itemTop,
  itemHeight,
  scrollOffset,
  viewportHeight,
  margin = DEFAULT_EDITING_MARGIN,
}: EditingViewportRect): number | null => {
  if (viewportHeight <= 0 || itemHeight <= 0) return null
  const safeMargin = Math.min(margin, Math.max(0, Math.floor(viewportHeight / 6)))
  const visibleTop = scrollOffset + safeMargin
  const visibleBottom = scrollOffset + viewportHeight - safeMargin
  const itemBottom = itemTop + itemHeight
  const usableHeight = viewportHeight - safeMargin * 2

  if (itemBottom > visibleBottom) {
    const target = Math.max(0, itemBottom - (viewportHeight - safeMargin))
    return Math.abs(target - scrollOffset) > 1 ? target : null
  }
  if (itemTop < visibleTop && (itemHeight <= usableHeight || itemBottom < visibleTop + Math.min(itemHeight, TALL_ITEM_TOP_THRESHOLD))) {
    const target = Math.max(0, itemTop - safeMargin)
    return Math.abs(target - scrollOffset) > 1 ? target : null
  }
  return null
}
