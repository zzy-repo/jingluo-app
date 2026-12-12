/**
 * 右侧「搜索结果」面板。
 *
 * 旧 Web 版只读真源：`src/components/search/SearchPanel.tsx`（34 行）+ `SearchPanel.module.css`（66 行）。
 * 逐属性搬运，每个样式块注明「对应旧版 <文件>:<行号> <选择器>」。
 *
 * 文案是**入参**不是内置中文：旧版用 i18n（`t('searchResult')` / `t('close')`，
 * `SearchPanel.tsx:20` / `:24`），i18n key 不许改名，所以这里把它们作为 `title` / `closeLabel`
 * 两个 props 交给调用方（与 `Modal` 的 `title`、`ChatBubble` 的 `labels` 同一套做法）。
 *
 * 旧版 `if (!entry) return null`（`SearchPanel.tsx:13-15`）→ 本组件用 `visible` 表达同一件事。
 */
import { ScrollView, StyleSheet, Text, useWindowDimensions, View, type StyleProp, type ViewStyle } from 'react-native'

import { IconCloseOutline16 } from '../icons/index.js'
import { IconButton } from '../components/IconButton.js'
import { SourceCard, type SourceCardSource } from './SourceCard.js'
import { itemTestId, testId } from '../testIDs.js'
import { isDomHost } from '../theme/elevation.js'
import { useTokens, useUiTheme } from '../theme/useTokens.js'

/** 旧版 `.panel { max-width: 390px }`（`SearchPanel.module.css:7`） */
const PANEL_MAX_WIDTH = 390
/** 旧版 `.panel { width: calc(50vw - 4rem) }`（`:6`）：4rem = 64px（root 16px） */
const PANEL_HALF_OFFSET = 64
/** 旧版 `.header { height: 60px }`（`:19`）—— 不在 `--ds-control-height-*` 阶梯上，是面板自己的档 */
const HEADER_HEIGHT = 60
/** 旧版 `.header { padding: 0 14px 0 20px }`（`:20`） */
const HEADER_PADDING_LEFT = 20
const HEADER_PADDING_RIGHT = 14
/** 旧版 `.content { padding: 8px }`（`:42`） */
const CONTENT_PADDING = 8
/** 旧版 `@media not all and (min-width: 768px)`（`:57`）：< 768 时铺满整屏 */
const COMPACT_MAX_WIDTH = 768

export interface SearchPanelProps {
  /** 结果列表（旧版 `useSearchPanel` 的 `sources`，`SearchPanel.tsx:12`） */
  readonly sources: readonly SourceCardSource[]
  /** 面板标题：旧版 `t('searchResult')`（`SearchPanel.tsx:20`） */
  readonly title: string
  /** 关闭钮无障碍名：旧版 `aria-label={t('close')}`（`SearchPanel.tsx:24`） */
  readonly closeLabel: string
  readonly onClose: () => void
  /** 旧版 `if (!entry) return null`（`:13-15`）：false 时整块不渲染 */
  readonly visible?: boolean
  readonly style?: StyleProp<ViewStyle>
  readonly testID?: string
}

export function SearchPanel(props: SearchPanelProps) {
  const tokens = useTokens()
  const isLiquidGlass = useUiTheme() === 'liquid-glass'
  const isDark = tokens.scheme === 'dark'
  const { width: windowWidth } = useWindowDimensions()
  if (props.visible === false) {
    return null
  }
  const compact = windowWidth < COMPACT_MAX_WIDTH
  // `calc(50vw - 4rem)` + `max-width: 390px`（`:6-7`）：RN 里先算好再给，没有 calc
  const panelWidth = compact ? undefined : Math.min(windowWidth / 2 - PANEL_HALF_OFFSET, PANEL_MAX_WIDTH)

  return (
    <View
      testID={props.testID ?? testId('search', 'panel')}
      style={[
        // 对应旧版 `SearchPanel.module.css:1-12` `.panel`：
        // display: flex / flex-direction: column / flex-shrink: 0 / box-sizing: border-box /
        // width: calc(50vw - 4rem) / max-width: 390px / height: 100% /
        // border-left: 1px solid --dsw-alias-border-l2 / color: --dsw-alias-label-primary /
        // background: --dsw-alias-bg-base
        styles.panel,
        {
          width: panelWidth ?? '100%',
          maxWidth: compact ? undefined : PANEL_MAX_WIDTH,
          // `@media not all and (min-width: 768px) .panel { border-left: none }`（`:64`）
          borderLeftWidth: compact ? 0 : (isLiquidGlass ? StyleSheet.hairlineWidth : 1),
          borderLeftColor: isLiquidGlass ? (isDark ? 'rgba(220, 236, 255, 0.18)' : 'rgba(15, 23, 42, 0.08)') : tokens.color.border,
          backgroundColor: isLiquidGlass ? (isDark ? 'rgba(20, 24, 34, 0.80)' : 'rgba(246, 248, 253, 0.82)') : tokens.color.bg,
          ...(isLiquidGlass && isDomHost() ? ({ backdropFilter: 'blur(24px) saturate(165%)', WebkitBackdropFilter: 'blur(24px) saturate(165%)' } as unknown as ViewStyle) : {}),
        },
        props.style,
      ]}
    >
      {/* 对应旧版 `.header`（`SearchPanel.module.css:14-22`）：
          display: flex / align-items: center / flex-shrink: 0 / box-sizing: border-box /
          height: 60px / padding: 0 14px 0 20px / border-bottom: 1px solid --dsw-alias-border-l2 */}
      <View
        testID={testId('search', 'panelHeader')}
        style={[
          styles.header,
          {
            height: HEADER_HEIGHT,
            paddingLeft: HEADER_PADDING_LEFT,
            paddingRight: HEADER_PADDING_RIGHT,
            borderBottomWidth: isLiquidGlass ? StyleSheet.hairlineWidth : 1,
            borderBottomColor: isLiquidGlass ? (isDark ? 'rgba(220, 236, 255, 0.14)' : 'rgba(15, 23, 42, 0.07)') : tokens.color.border,
          },
        ]}
      >
        {/* 对应旧版 `.title`（`:24-32`）：flex: 1 / overflow hidden + ellipsis + nowrap /
            font-size: 14px / line-height: 22px / font-weight: 500（= `tokens.type.uiStrong`）
            旧版是 `role="heading"`（`SearchPanel.tsx:19`）→ RN `accessibilityRole="header"` */}
        <Text
          testID={testId('search', 'panelTitle')}
          accessibilityRole="header"
          numberOfLines={1}
          ellipsizeMode="tail"
          style={[tokens.type.uiStrong, styles.title, { color: tokens.color.text }]}
        >
          {props.title}
        </Text>
        {/* 旧版 `IconButton`（`SearchPanel.tsx:22-26`）：`IconCloseOutline16` + `aria-label=t('close')` */}
        <IconButton
          testID={testId('search', 'panelClose')}
          accessibilityLabel={props.closeLabel}
          onPress={props.onClose}
        >
          <IconCloseOutline16 size={16} color={tokens.color.textMuted} />
        </IconButton>
      </View>

      {/*
        对应旧版 `.content`（`SearchPanel.module.css:34-44`）：
        flex: 1 / min-height: 0 / overflow-y: auto / padding: 8px /
        scrollbar-color: var(--scroll-color) transparent
        + 四条卡片变量覆写（`:35-38`）：meta 13px/20px、meta padding-top 2px、
        次级色 tertiary、标题 500 14px/22px —— 前两条与后两条已落进 `SourceCard` 的
        `variant='panelItem'`（见 SourceCard.tsx 文件头）。
        旧版这里是普通 `div` 滚动容器（全部条目一次性渲染），所以 RN 侧用 ScrollView 而不是虚拟列表。
        **gap**：`scrollbar-color` 在 RN 无对应属性（滚动条样式不可控）。
      */}
      <ScrollView
        testID={testId('search', 'panelContent')}
        style={styles.content}
        contentContainerStyle={{ padding: CONTENT_PADDING }}
        showsVerticalScrollIndicator
      >
        {props.sources.map((source) => (
          <SourceCard
            key={source.url}
            source={source}
            variant="panelItem"
            testID={itemTestId('search', 'sourceCard', source.url)}
          />
        ))}
      </ScrollView>
    </View>
  )
}

const styles = StyleSheet.create({
  // 对应旧版 `SearchPanel.module.css:1-12` `.panel`（几何部分，颜色在运行期铺）
  panel: {
    flexDirection: 'column',
    // `flex-shrink: 0`：面板不许被同一行里的主内容压窄
    flexShrink: 0,
    height: '100%',
  },
  // 对应旧版 `SearchPanel.module.css:14-22` `.header`
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    flexShrink: 0,
  },
  // 对应旧版 `SearchPanel.module.css:24-32` `.title` 的 `flex: 1`
  title: {
    flex: 1,
  },
  // 对应旧版 `SearchPanel.module.css:34-44` `.content` 的 `flex: 1; min-height: 0`
  content: {
    flex: 1,
    minHeight: 0,
  },
})
