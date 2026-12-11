import { memo, useEffect, useRef, useState, type ComponentRef, type ReactElement } from 'react'
import { ScrollView, StyleSheet, Text } from 'react-native'
import { useTokens } from '@jingluo/ui-native'

const THINKING_LINE_HEIGHT = 22
const THINKING_PREVIEW_MAX_LINES = 4
const THINKING_PREVIEW_MAX_HEIGHT = THINKING_LINE_HEIGHT * THINKING_PREVIEW_MAX_LINES
const THINKING_LIVE_SLICE_CHARS = 600

export interface ThinkingPreviewProps {
  readonly text: string
  readonly active: boolean
}

export const ThinkingPreview = memo(function ThinkingPreview(props: ThinkingPreviewProps): ReactElement {
  const tokens = useTokens()
  const scrollRef = useRef<ComponentRef<typeof ScrollView> | null>(null)
  const pinnedToBottomRef = useRef(true)
  const [pinned, setPinned] = useState(true)
  const { active, text } = props

  useEffect(() => {
    if (!active) {
      pinnedToBottomRef.current = true
      setPinned((prev) => (prev ? prev : true))
    }
  }, [active])

  const textStyle = [styles.text, { color: tokens.color.textSecondary }]

  if (!active) {
    return <Text selectable style={textStyle}>{text}</Text>
  }

  const visibleText = pinned && text.length > THINKING_LIVE_SLICE_CHARS
    ? text.slice(-THINKING_LIVE_SLICE_CHARS)
    : text

  return (
    <ScrollView
      ref={scrollRef}
      style={styles.previewContainer}
      contentContainerStyle={styles.previewContent}
      showsVerticalScrollIndicator={false}
      nestedScrollEnabled
      scrollEventThrottle={16}
      onScroll={(event) => {
        const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent
        const nextPinned = contentSize.height - (contentOffset.y + layoutMeasurement.height) <= 16
        if (nextPinned !== pinnedToBottomRef.current) {
          pinnedToBottomRef.current = nextPinned
          setPinned(nextPinned)
        }
      }}
      onContentSizeChange={() => {
        if (active && pinnedToBottomRef.current) {
          scrollRef.current?.scrollToEnd({ animated: false })
        }
      }}
    >
      <Text selectable style={textStyle}>{visibleText}</Text>
    </ScrollView>
  )
})

const styles = StyleSheet.create({
  previewContainer: { maxHeight: THINKING_PREVIEW_MAX_HEIGHT },
  previewContent: { paddingVertical: 2 },
  text: { fontSize: 14, lineHeight: THINKING_LINE_HEIGHT },
})
