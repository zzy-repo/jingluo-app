/**
 * 输入区（`ChatComposer`）的**纯视觉**局部状态。
 *
 * 架构规则（`tests/unit/w11-06`「渲染层没有自己的状态」）：`apps/mobile/src/presentation/chat/ChatComposer.tsx`
 * 只许渲染，不许自己 `useState`。这两个值不是消息状态机的一部分，也不该进 `WorkbenchView`，
 * 所以放进 ui-native 的小 hook（同 `useChatPreferences` 的做法），组件只调用它：
 *   · `focused`     —— 输入框是否聚焦（旧版 `.wrapper:focus-within` 底色过渡，`ChatInput.module.css:20-22`）；
 *   · `labelHidden` —— 两颗胶囊溢出时是否只留图标（旧版 `.collapsedToggles`，`ChatInput.module.css:299-301`）；
 *   · 动态高度与测量 —— 随行数展开与收缩、8行/45%上限计算、滚动控制。
 */
import { useCallback, useState, useMemo, useRef, useEffect } from "react"
import {
  calculateComposerMinHeight,
  calculateComposerMaxHeight,
  calculateEffectiveComposerHeight,
  isComposerContentOverMax,
  type ComposerHeightOptions,
} from "./composerHeight.js"

export interface ComposerVisualState {
  readonly focused: boolean
  readonly setFocused: (focused: boolean) => void
  readonly labelHidden: boolean
  readonly setLabelHidden: (hidden: boolean) => void
  readonly minHeight: number
  readonly maxHeight: number
  readonly contentHeight: number
  readonly effectiveHeight: number
  readonly isOverMax: boolean
  readonly onContentSizeChange: (e: { nativeEvent: { contentSize: { width: number; height: number } } }) => void
  readonly resetContentHeight: () => void
}

export interface UseComposerVisualStateOptions extends ComposerHeightOptions {
  draft?: string
  onHeightChange?: (height: number) => void
}

export const useComposerVisualState = (options?: UseComposerVisualStateOptions): ComposerVisualState => {
  const [focused, setFocusedState] = useState(false)
  const [labelHidden, setLabelHiddenState] = useState(false)

  const minHeight = useMemo(
    () => calculateComposerMinHeight(options),
    [options?.isNarrow, options?.lineHeight, options?.paddingVertical, options?.minLines]
  )

  const maxHeight = useMemo(
    () => calculateComposerMaxHeight(options),
    [options?.availableChatHeight, options?.lineHeight, options?.paddingVertical, options?.maxLines, options?.chatAreaMaxRatio]
  )

  const [contentHeight, setContentHeight] = useState<number>(minHeight)

  const draft = options?.draft
  // 仅在草稿完全为空串时恢复单行初始高度（不用 trim，避免用户输入前置换行时被强行压扁，U4）
  useEffect(() => {
    if (!draft || draft.length === 0) {
      setContentHeight(minHeight)
    }
  }, [draft, minHeight])

  const effectiveHeight = useMemo(() => {
    if (!draft || draft.length === 0) {
      return minHeight
    }
    return calculateEffectiveComposerHeight(contentHeight, options)
  }, [contentHeight, draft, minHeight, options])

  const isOverMax = useMemo(() => {
    if (!draft || draft.length === 0) {
      return false
    }
    return isComposerContentOverMax(contentHeight, options)
  }, [contentHeight, draft, options])

  // 记录上一次派发给外部的高度，仅在实际高度变化时通知
  const lastReportedHeightRef = useRef<number>(effectiveHeight)
  const onHeightChange = options?.onHeightChange

  useEffect(() => {
    if (onHeightChange && lastReportedHeightRef.current !== effectiveHeight) {
      lastReportedHeightRef.current = effectiveHeight
      onHeightChange(effectiveHeight)
    }
  }, [effectiveHeight, onHeightChange])

  const onContentSizeChange = useCallback(
    (e: { nativeEvent: { contentSize: { width: number; height: number } } }) => {
      const newHeight = Math.round(e.nativeEvent.contentSize.height)
      if (newHeight > 0) {
        setContentHeight((prev) => {
          if (Math.abs(prev - newHeight) < 1) {
            return prev
          }
          return newHeight
        })
      }
    },
    []
  )

  const resetContentHeight = useCallback(() => {
    setContentHeight(minHeight)
  }, [minHeight])

  const setFocused = useCallback((next: boolean) => {
    setFocusedState(next)
  }, [])
  const setLabelHidden = useCallback((next: boolean) => {
    setLabelHiddenState(next)
  }, [])

  return {
    focused,
    setFocused,
    labelHidden,
    setLabelHidden,
    minHeight,
    maxHeight,
    contentHeight,
    effectiveHeight,
    isOverMax,
    onContentSizeChange,
    resetContentHeight,
  }
}
