import type { ReactNode } from 'react'
import { Pressable, StyleSheet, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import Svg, { Circle, Path, Rect } from 'react-native-svg'

import { AppText, CHAT_TOOL_IDS, useTokens, useUiTheme } from '@jingluo/ui-native'
import { IconDocumentOutline16 } from '@jingluo/ui-native/icons'
import { useTranslate } from './chatI18n.js'

export interface AttachmentPanelProps {
  readonly visible: boolean

  readonly onPickFromLibrary?: (() => void) | undefined

  readonly onPickFile: () => void

  readonly onClose: () => void

  readonly busy?: boolean

  readonly notice?: string | null
}

const MIN_TOUCH_TARGET_DP = 48

const MUTED_OPACITY = 0.4

interface LocalIconProps {
  readonly size?: number
  readonly color?: string
}

function IconImageOutline16(props: LocalIconProps): ReactNode {
  const size = props.size ?? 16
  const color = props.color ?? '#000000'
  return (
    <Svg width={size} height={size} viewBox="0 0 16 16" fill="none">
      <Rect x="1.85" y="2.6" width="12.3" height="10.8" rx="2.1" stroke={color} strokeWidth={1.3} />
      <Path
        d="M2.7 11.7 6.3 8.1l2.4 2.4 1.7-1.7 2.9 2.9"
        stroke={color}
        strokeWidth={1.3}
        strokeLinejoin="round"
      />
      <Circle cx="10.3" cy="5.9" r="1.05" stroke={color} strokeWidth={1.3} />
    </Svg>
  )
}

export function IconPlusOutline16(props: LocalIconProps): ReactNode {
  const size = props.size ?? 16
  const color = props.color ?? '#000000'
  return (
    <Svg width={size} height={size} viewBox="0 0 16 16" fill="none">
      <Path d="M7.35 2.4h1.3v4.95h4.95v1.3H8.65v4.95h-1.3V8.65H2.4v-1.3h4.95V2.4Z" fill={color} />
    </Svg>
  )
}

function PanelEntry(props: {
  readonly testID: string
  readonly label: string
  readonly icon: (color: string) => ReactNode
  readonly disabled: boolean
  readonly onPress: () => void
}): ReactNode {
  const tokens = useTokens()
  const isLiquidGlass = useUiTheme() === 'liquid-glass'
  return (
    <Pressable
      testID={props.testID}
      accessibilityRole="button"
      accessibilityLabel={props.label}
      accessibilityState={{ disabled: props.disabled }}
      // busy 期间真的 `disabled`（不只是看起来暗）：系统选择器连开两次会各拿一份结果回来
      disabled={props.disabled}
      onPress={props.onPress}
      style={({ pressed }) => [
        styles.entry,
        {
          gap: tokens.space.xs,
          paddingVertical: tokens.space.sm,
          borderRadius: isLiquidGlass ? 16 : tokens.radius.item,
          minHeight: Math.max(tokens.control.minTouchTarget, MIN_TOUCH_TARGET_DP),
          ...(isLiquidGlass
            ? {
                borderWidth: StyleSheet.hairlineWidth,
                borderColor: tokens.scheme === 'dark' ? 'rgba(216, 230, 255, 0.14)' : 'rgba(15, 23, 42, 0.08)',
                backgroundColor: pressed && !props.disabled
                  ? (tokens.scheme === 'dark' ? 'rgba(86, 134, 254, 0.18)' : 'rgba(57, 100, 254, 0.08)')
                  : (tokens.scheme === 'dark' ? 'rgba(255, 255, 255, 0.055)' : 'rgba(255, 255, 255, 0.52)'),
              }
            : {
                backgroundColor: pressed && !props.disabled ? tokens.color.interactiveHover : 'transparent',
              }),
          opacity: props.disabled ? MUTED_OPACITY : 1,
        },
      ]}
    >
      {props.icon(props.disabled ? tokens.color.textMuted : tokens.color.text)}
      {/* 一行截断：大字号档入口会变矮，文字换行会把两颗按钮挤成不同高度 */}
      <AppText variant="caption" tone={props.disabled ? 'muted' : 'secondary'} numberOfLines={1}>
        {props.label}
      </AppText>
    </Pressable>
  )
}

export function AttachmentPanel(props: AttachmentPanelProps): ReactNode {
  const tokens = useTokens()
  const t = useTranslate()
  // 底部安全区：面板是输入卡里最靠下的一块，展开时由它把「手势条 / home indicator」让开
  // （`ChatComposer` 在面板展开时不再自己叠 `insetsBottom`，否则同一段安全区会算两遍）
  const insets = useSafeAreaInsets()

  if (!props.visible) {
    return null
  }
  const busy = props.busy === true
  const notice = props.notice ?? null
  return (
    <View
      testID={CHAT_TOOL_IDS.attachmentPanel}
      style={{
        paddingTop: tokens.space.md,
        paddingRight: tokens.space.md,
        paddingBottom: tokens.space.md + insets.bottom,
        paddingLeft: tokens.space.md,
        // 只在「有降级说明」时生效：说明与入口之间留一档呼吸；没有说明时只有一个子节点，
        // gap 不产生任何空隙（照片条删掉之后这里不会再留出空槽）
        gap: tokens.space.md,

        // 只留「必须留线的地方」，`borderSoft` 就是那一档）
        borderTopWidth: tokens.control.hairlineFallback,
        borderTopColor: tokens.color.borderSoft,
      }}
    >
      {/* 降级说明（「相册不可用」这类）：放在入口**上方**，先说清为什么再让用户点 */}
      {notice === null ? null : (
        <AppText variant="caption" tone="secondary">
          {notice}
        </AppText>
      )}
      {/*
       * 两颗等宽入口：`flex: 1` 平分整行。这里**不留 gap** —— 每颗按钮自带 `paddingVertical`
       * 与 48dp 最小高度，中间再垫一条缝会让两半看起来像两块独立色块（旧三入口同口径）。
       */}
      <View style={styles.entryRow}>
        {props.onPickFromLibrary === undefined ? null : (
          <PanelEntry
            testID={CHAT_TOOL_IDS.attachmentPanelLibrary}
            label={t('chat.attachment.panel.library')}
            icon={(color) => <IconImageOutline16 size={20} color={color} />}
            disabled={busy}
            onPress={props.onPickFromLibrary}
          />
        )}
        <PanelEntry
          testID={CHAT_TOOL_IDS.attachmentPanelFile}
          label={t('chat.attachment.panel.file')}
          // 文件这一档图标集里有，直接复用，不再自绘第二个
          icon={(color) => <IconDocumentOutline16 size={20} color={color} />}
          disabled={busy}
          onPress={props.onPickFile}
        />
      </View>
    </View>
  )
}

const styles = StyleSheet.create({
  // 两个入口等宽：`flex: 1` 平分，`stretch` 让两颗高度一致（大字号档文字变高也不参差）
  entryRow: { flexDirection: 'row', alignItems: 'stretch', gap: 8 },
  entry: { flex: 1, flexDirection: 'column', alignItems: 'center', justifyContent: 'center' },
})
