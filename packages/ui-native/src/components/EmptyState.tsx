/**
 * 空状态。**只渲染**，不判断"该不该显示" —— 那是 ViewModel 的事（`selectXxxView` 给出 empty 结构）。
 *
 * 为什么强调这一点：空状态最容易写成「数据为空就显示『暂无』」，于是"加载失败"和"确实没数据"
 * 长得一模一样，用户以为数据丢了。失败态一律走 ErrorState（红色 + 可重试），不许复用本组件。
 */
import { StyleSheet, View } from 'react-native'

import { TEST_IDS } from '../testIDs.js'
import { useTokens } from '../theme/useTokens.js'
import { Button } from './Button.js'
import { AppText } from './Text.js'

export interface EmptyStateProps {
  readonly title: string
  readonly description?: string
  readonly actionLabel?: string
  readonly onAction?: () => void
  readonly testID?: string
}

export function EmptyState(props: EmptyStateProps) {
  const tokens = useTokens()
  return (
    <View
      testID={props.testID ?? TEST_IDS.common.emptyState}
      style={[styles.wrap, { padding: tokens.space.xl, gap: tokens.space.sm }]}
    >
      <AppText variant="title" align="center" accessibilityRole="header">
        {props.title}
      </AppText>
      {props.description !== undefined ? (
        <AppText variant="body" tone="secondary" align="center">
          {props.description}
        </AppText>
      ) : null}
      {props.actionLabel !== undefined && props.onAction !== undefined ? (
        <Button
          testID={TEST_IDS.common.emptyStateAction}
          label={props.actionLabel}
          variant="secondary"
          onPress={props.onAction}
        />
      ) : null}
    </View>
  )
}

const styles = StyleSheet.create({
  wrap: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
})
