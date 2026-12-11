/**
 * 聊天输入框动态高度计算与配置
 */

export const COMPOSER_LINE_HEIGHT = 24
export const COMPOSER_INPUT_PADDING_VERTICAL = 12
export const COMPOSER_MIN_LINES = 1
export const COMPOSER_MAX_LINES = 8
export const COMPOSER_CHAT_AREA_MAX_RATIO = 0.45

export interface ComposerHeightOptions {
  availableChatHeight?: number
  lineHeight?: number
  paddingVertical?: number
  minLines?: number
  maxLines?: number
  chatAreaMaxRatio?: number
  isNarrow?: boolean
}

/**
 * 计算单行最小高度（恢复单行 / 初始单行）
 */
export function calculateComposerMinHeight(options?: ComposerHeightOptions | boolean): number {
  const isNarrow = typeof options === "boolean" ? options : options?.isNarrow ?? false
  const opts = typeof options === "object" && options !== null ? options : {}
  const lineHeight = opts.lineHeight ?? COMPOSER_LINE_HEIGHT
  const paddingVertical = opts.paddingVertical ?? COMPOSER_INPUT_PADDING_VERTICAL
  const minLines = opts.minLines ?? COMPOSER_MIN_LINES

  if (isNarrow) {
    return Math.max(42, minLines * lineHeight + paddingVertical)
  }
  return Math.max(60, minLines * lineHeight + paddingVertical)
}

/**
 * 计算动态高度展开上限：
 * 取 8 行高度 与 键盘上方可用聊天区域的 45% 中的较小值
 */
export function calculateComposerMaxHeight(options?: ComposerHeightOptions): number {
  const lineHeight = options?.lineHeight ?? COMPOSER_LINE_HEIGHT
  const paddingVertical = options?.paddingVertical ?? COMPOSER_INPUT_PADDING_VERTICAL
  const maxLines = options?.maxLines ?? COMPOSER_MAX_LINES
  const chatAreaRatio = options?.chatAreaMaxRatio ?? COMPOSER_CHAT_AREA_MAX_RATIO

  const maxLinesHeight = maxLines * lineHeight + paddingVertical

  if (options?.availableChatHeight && options.availableChatHeight > 0) {
    const chatAreaCap = Math.floor(options.availableChatHeight * chatAreaRatio)
    if (chatAreaCap > 0) {
      return Math.max(calculateComposerMinHeight(options), Math.min(maxLinesHeight, chatAreaCap))
    }
  }

  return maxLinesHeight
}

/**
 * 根据内容测得的高度与配置计算实际生效高度（介于 minHeight 与 maxHeight 之间）
 */
export function calculateEffectiveComposerHeight(
  measuredHeight: number | undefined,
  options?: ComposerHeightOptions
): number {
  const minH = calculateComposerMinHeight(options)
  const maxH = calculateComposerMaxHeight(options)

  if (measuredHeight === undefined || measuredHeight <= 0) {
    return minH
  }

  return Math.min(Math.max(measuredHeight, minH), maxH)
}

/**
 * 判断内容高度是否超过上限（达到上限后内部滚动）
 */
export function isComposerContentOverMax(
  measuredHeight: number | undefined,
  options?: ComposerHeightOptions
): boolean {
  if (measuredHeight === undefined || measuredHeight <= 0) {
    return false
  }
  const maxH = calculateComposerMaxHeight(options)
  return measuredHeight >= maxH
}
