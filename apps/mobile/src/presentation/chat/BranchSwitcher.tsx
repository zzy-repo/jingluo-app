import type { ReactNode } from 'react'
import { StyleSheet, Text, View } from 'react-native'

import { IconButton, IconChevronRightOutline14, useTokens } from '@jingluo/ui-native'

import type { BranchChip } from './chatScreenModel.js'
import { CHAT_WORKBENCH_IDS, chatVersionLabelId } from '@jingluo/ui-native/testIDs'

import { pickTokens } from '@jingluo/ui-native'

const metrics = pickTokens('light')

const COUNT_TYPE = {
  fontSize: metrics.type.table.fontSize,
  lineHeight: 18,
  fontWeight: '500',
  fontVariant: ['tabular-nums'],
} as const

const CHEVRON_ICON_SIZE = 14

export interface BranchSwitcherProps {
  readonly chip: BranchChip
  readonly previousLabel: string
  readonly nextLabel: string
  readonly disabled: boolean
  readonly onSelect: (messageId: string) => void
}

export function BranchSwitcher(props: BranchSwitcherProps): ReactNode {
  const tokens = useTokens()
  const at = props.chip.siblingIds.indexOf(props.chip.messageId)
  const previous = at > 0 ? props.chip.siblingIds[at - 1] : undefined
  const next = at >= 0 && at < props.chip.siblingIds.length - 1 ? props.chip.siblingIds[at + 1] : undefined
  const jump = (target: string | undefined): void => {
    if (target !== undefined && !props.disabled) {
      props.onSelect(target)
    }
  }

  if (props.chip.total <= 1) {
    return null
  }
  const previousDisabled = previous === undefined || props.disabled
  const nextDisabled = next === undefined || props.disabled
  return (

    <View
      testID={CHAT_WORKBENCH_IDS.branchSwitcher}
      style={[styles.row, { gap: tokens.space.xxs, height: tokens.control.height.xs }]}
    >
      {/* `BranchSwitcher.tsx:38-44` 左按钮：`IconButton` + `styles.previous`（svg 转 180°） */}
      <View style={styles.previous}>
        <IconButton
          testID={CHAT_WORKBENCH_IDS.branchPrev}
          size="xs"
          tone="tertiary"
          onPress={() => jump(previous)}
          disabled={previousDisabled}
          accessibilityLabel={props.previousLabel}
        >
          <IconChevronRightOutline14 size={CHEVRON_ICON_SIZE} />
        </IconButton>
      </View>
      {/*
        `BranchSwitcher.tsx:45-47` 的计数：旧版 JSX 是 `{index + 1} / {ids.length}`，
        渲染出来**带两侧空格**（`2 / 5`），这里照抄同一份文案，不做紧凑化。
        颜色 `--dsw-alias-label-tertiary`（`BranchSwitcher.module.css:13`）→ `tokens.color.textMuted`
        （浅色 bluish-600 / 暗色 bluish-400，与 `label-tertiary` 同档）。
      */}
      <Text
        style={[COUNT_TYPE, { color: tokens.color.textMuted }]}
        numberOfLines={1}
        testID={chatVersionLabelId(props.chip.messageId)}
      >
        {`${props.chip.index} / ${props.chip.total}`}
      </Text>
      {/* `BranchSwitcher.tsx:48-53` 右按钮：同一颗 14px 雪佛龙，不转 */}
      <IconButton
        testID={CHAT_WORKBENCH_IDS.branchNext}
        size="xs"
        tone="tertiary"
        onPress={() => jump(next)}
        disabled={nextDisabled}
        accessibilityLabel={props.nextLabel}
      >
        <IconChevronRightOutline14 size={CHEVRON_ICON_SIZE} />
      </IconButton>
    </View>
  )
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center' },

  previous: { transform: [{ rotate: '180deg' }] },
})
