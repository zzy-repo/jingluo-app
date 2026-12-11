import type { ReactNode } from 'react'
import { StyleSheet, View } from 'react-native'

import { AppText, CONTEXT_TRIM_IDS } from '@jingluo/ui-native'

import { V1_UI_COPY, contextTrimLine } from './v1UiCopy.js'

export interface ContextTrimNoticeProps {
  readonly droppedRounds: number

  readonly reason: 'none' | 'tokens' | 'rounds' | 'both'
}

export { CONTEXT_TRIM_IDS }

export function ContextTrimNotice(props: ContextTrimNoticeProps): ReactNode {
  // 没裁就什么都不渲染：这是「零额外元素」的那一支，必须在任何计算之前返回
  if (props.droppedRounds <= 0) {
    return null
  }
  const line = contextTrimLine(props.droppedRounds)
  return (
    <View
      testID={CONTEXT_TRIM_IDS.notice}
      accessibilityRole="text"
      accessibilityLabel={`${line}${V1_UI_COPY.a11y.trimReason[props.reason]}`}
      style={styles.row}
    >
      <AppText variant="caption" tone="muted" align="center" numberOfLines={2}>
        {line}
      </AppText>
    </View>
  )
}

const styles = StyleSheet.create({
  // 与消息列同一水平留白；上下各留一点距离，让它像一条分隔性的旁注
  row: {
    marginHorizontal: 16,
    marginTop: 8,
    marginBottom: 4,
    alignItems: 'center',
  },
  text: {
    textAlign: 'center',
  },
})
