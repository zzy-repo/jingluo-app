import type { ReactNode } from 'react'
import { StyleSheet, Text, View, type TextStyle } from 'react-native'
import { StreamCursor } from '@jingluo/ui-native'

const DOT_SIZE = 8
const DOT_GAP = 4

export function StreamingParagraph(props: {
  readonly children: ReactNode
  readonly style: TextStyle
  readonly spacing: TextStyle
  readonly label?: string
}) {
  return (
    <View style={props.spacing}>
      <Text selectable style={props.style}>
        {props.children}
        {props.label === undefined ? null : (
          <View pointerEvents="none" style={styles.cursorAnchor}>
            <View style={styles.cursorOffset}>
              <StreamCursor size={DOT_SIZE} accessibilityLabel={props.label} />
            </View>
          </View>
        )}
      </Text>
    </View>
  )
}

const styles = StyleSheet.create({
  cursorAnchor: {
    width: 0,
    height: DOT_SIZE,
    overflow: 'visible',
  },
  cursorOffset: {
    position: 'absolute',
    left: DOT_GAP,
    top: 0,
  },
})
