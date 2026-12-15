import type { ReactNode } from 'react'
import { Pressable, StyleSheet, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import Svg, { Circle, Path, Rect } from 'react-native-svg'

import { AppText, CHAT_TOOL_IDS, liquidGlassRimStyle, useGlassControlSheen, useTokens, useUiTheme } from '@jingluo/ui-native'
import { IconDocumentOutline16 } from '@jingluo/ui-native/icons'
import { useAttachmentPanelKeepOpenProps } from './attachmentPanelOutsideDismiss.js'
import { useTranslate } from './chatI18n.js'
import { renderWebDirectFileInputOverlay, type DocumentPickFilter } from './chatPlatformAdapter.js'

export interface AttachmentPanelProps {
  readonly visible: boolean

  readonly onPickFromLibrary?: (() => void) | undefined

  readonly onPickFile: () => void

  readonly onClose: () => void

  readonly busy?: boolean

  readonly notice?: string | null

  readonly suppressBottomInset?: boolean

  /** Web 端真实透明 `<input type="file" multiple>` 直达回调，绕过 iOS WebKit 对 `Pressable` `touchend` 异步弹窗的拦截 */
  readonly onWebDirectFilesPicked?: ((files: readonly File[], filter: DocumentPickFilter) => void) | undefined

  /** 当已知当前模型不支持图片输入时禁用「相册」透明 input，保留点击弹出“当前模型不支持图片”提示框 */
  readonly disableWebDirectLibraryInput?: boolean | undefined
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
  readonly webOverlay?: ReactNode
}): ReactNode {
  const tokens = useTokens()
  const isLiquidGlass = useUiTheme() === 'liquid-glass'
  const isDark = tokens.scheme === 'dark'
  const entrySheen = useGlassControlSheen(isDark, 'clear')
  return (
    <View style={styles.entryWrap}>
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
                  overflow: 'hidden' as const,
                  backgroundColor: pressed && !props.disabled
                    ? (isDark ? 'rgba(255, 255, 255, 0.14)' : 'rgba(0, 0, 0, 0.082)')
                    : (isDark ? 'rgba(255, 255, 255, 0.068)' : 'rgba(0, 0, 0, 0.042)'),
                  ...liquidGlassRimStyle(isDark, 'control'),
                }
              : {
                  backgroundColor: pressed && !props.disabled ? tokens.color.interactiveHover : 'transparent',
                }),
            opacity: props.disabled ? MUTED_OPACITY : 1,
          },
        ]}
      >
        {isLiquidGlass ? entrySheen : null}
        {props.icon(props.disabled ? tokens.color.textMuted : tokens.color.text)}
        {/* 一行截断：大字号档入口会变矮，文字换行会把两颗按钮挤成不同高度 */}
        <AppText variant="caption" tone={props.disabled ? 'muted' : 'secondary'} numberOfLines={1}>
          {props.label}
        </AppText>
      </Pressable>
      {props.webOverlay}
    </View>
  )
}

export function AttachmentPanel(props: AttachmentPanelProps): ReactNode {
  const tokens = useTokens()
  const t = useTranslate()
  // 底部安全区：面板是输入卡里最靠下的一块，展开时由它把「手势条 / home indicator」让开
  // （`ChatComposer` 在面板展开时不再自己叠 `insetsBottom`，否则同一段安全区会算两遍；列表内原地编辑态无需叠加安全区）
  const insets = useSafeAreaInsets()
  const keepOpenProps = useAttachmentPanelKeepOpenProps(props.visible)

  if (!props.visible) {
    return null
  }
  const busy = props.busy === true
  const notice = props.notice ?? null
  const bottomSafeInset = props.suppressBottomInset === true ? 0 : insets.bottom
  const libraryLabel = t('chat.attachment.panel.library')
  const fileLabel = t('chat.attachment.panel.file')
  const directCallback = props.onWebDirectFilesPicked

  return (
    <View
      ref={keepOpenProps.ref}
      onTouchStart={keepOpenProps.onTouchStart}
      collapsable={false}
      testID={CHAT_TOOL_IDS.attachmentPanel}
      style={{
        paddingTop: tokens.space.md,
        paddingRight: tokens.space.md,
        paddingBottom: tokens.space.md + bottomSafeInset,
        paddingLeft: tokens.space.md,
        gap: tokens.space.md,
        borderTopWidth: tokens.control.hairlineFallback,
        borderTopColor: tokens.color.borderSoft,
      }}
    >
      {notice === null ? null : (
        <AppText variant="caption" tone="secondary">
          {notice}
        </AppText>
      )}
      <View style={styles.entryRow}>
        {props.onPickFromLibrary === undefined ? null : (
          <PanelEntry
            testID={CHAT_TOOL_IDS.attachmentPanelLibrary}
            label={libraryLabel}
            icon={(color) => <IconImageOutline16 size={20} color={color} />}
            disabled={busy}
            onPress={props.onPickFromLibrary}
            webOverlay={
              directCallback === undefined
                ? null
                : renderWebDirectFileInputOverlay({
                    enabled: !busy && props.disableWebDirectLibraryInput !== true,
                    filter: 'image/*',
                    label: libraryLabel,
                    onFiles: directCallback,
                  })
            }
          />
        )}
        <PanelEntry
          testID={CHAT_TOOL_IDS.attachmentPanelFile}
          label={fileLabel}
          icon={(color) => <IconDocumentOutline16 size={20} color={color} />}
          disabled={busy}
          onPress={props.onPickFile}
          webOverlay={
            directCallback === undefined
              ? null
              : renderWebDirectFileInputOverlay({
                  enabled: !busy,
                  filter: '*/*',
                  label: fileLabel,
                  onFiles: directCallback,
                })
          }
        />
      </View>
    </View>
  )
}

const styles = StyleSheet.create({
  entryRow: { flexDirection: 'row', alignItems: 'stretch', gap: 8 },
  entryWrap: { flex: 1, position: 'relative' },
  entry: { flex: 1, flexDirection: 'column', alignItems: 'center', justifyContent: 'center' },
})
