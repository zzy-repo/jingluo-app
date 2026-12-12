import type { ReactNode } from 'react'
import { useMemo } from 'react'
import { Pressable, StyleSheet, Text, View } from 'react-native'
import { IconMenuOutline20, IconNewChatOutline20, IconSlidersOutline20, testId, useTokens } from '@jingluo/ui-native'
import { translateUntrusted } from './chatI18n.js'
import { createDoubleTapDetector } from './chatDrawerViewModel.js'
import { CHAT_SETTINGS_IDS } from '@jingluo/ui-native/testIDs'

const HEADER_MENU_ID = testId('chat', 'headerMenu')
const HEADER_NEW_CHAT_ID = testId('chat', 'headerNewChat')

function HeaderIconButton(props: {
  readonly label: string
  readonly testID: string
  readonly onPress: () => void
  readonly children: ReactNode
}) {
  const tokens = useTokens()
  return (
    <Pressable
      testID={props.testID}
      accessibilityRole="button"
      accessibilityLabel={props.label}
      onPress={props.onPress}
      hitSlop={8}
      style={({ pressed }) => [
        styles.iconButton,
        pressed ? { backgroundColor: tokens.color.interactiveHover, transform: [{ scale: 0.92 }] } : null,
      ]}
    >
      {props.children}
    </Pressable>
  )
}

export interface ChatHeaderProps {
  readonly topInset?: number
  readonly title: string
  readonly onOpenMenu?: () => void
  readonly onOpenSettings: () => void
  readonly onStartNewChat: () => void
  readonly onTitleDoubleTap: () => void
}

export function ClassicChatHeader(props: ChatHeaderProps): ReactNode {
  const tokens = useTokens()
  const detectDoubleTap = useMemo(() => createDoubleTapDetector(), [])
  const hasTitle = props.title !== ''
  const scrollFirstMessageLabel = translateUntrusted('scrollToFirstMessage')

  return (
    <View style={styles.header}>
      {props.onOpenMenu && (
        <HeaderIconButton testID={HEADER_MENU_ID} label={translateUntrusted('expandSiderbarButton')} onPress={props.onOpenMenu}>
          <IconMenuOutline20 size={20} color={tokens.color.text} />
        </HeaderIconButton>
      )}
      {hasTitle ? (
        <>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={props.title}
            accessibilityHint={scrollFirstMessageLabel}
            accessibilityActions={[{ name: 'activate', label: scrollFirstMessageLabel }]}
            onAccessibilityAction={({ nativeEvent }) => {
              if (nativeEvent.actionName === 'activate') props.onTitleDoubleTap()
            }}
            onPress={() => {
              if (detectDoubleTap(Date.now())) props.onTitleDoubleTap()
            }}
            style={styles.titleButton}
          >
            <Text style={[tokens.type.uiStrong, styles.title, { color: tokens.color.text }]} numberOfLines={1}>
              {props.title}
            </Text>
            <Text style={[tokens.type.chip, styles.titleHint, { color: tokens.color.textMuted }]} numberOfLines={1} accessible={false}>
              {translateUntrusted('scrollToFirstMessageHint')}
            </Text>
          </Pressable>
          <HeaderIconButton testID={HEADER_NEW_CHAT_ID} label={translateUntrusted('newChat')} onPress={props.onStartNewChat}>
            <IconNewChatOutline20 size={20} color={tokens.color.text} />
          </HeaderIconButton>
        </>
      ) : (
        <View style={styles.titleButton} />
      )}
      <HeaderIconButton testID={CHAT_SETTINGS_IDS.open} label={translateUntrusted('settings')} onPress={props.onOpenSettings}>
        <IconSlidersOutline20 size={20} color={tokens.color.text} />
      </HeaderIconButton>
    </View>
  )
}

const styles = StyleSheet.create({
  header: { flexDirection: 'row', alignItems: 'center', flexShrink: 0, minHeight: 60, paddingTop: 12, paddingBottom: 4, paddingHorizontal: 10 },
  titleButton: { flex: 1, minWidth: 0, minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: 6, marginHorizontal: 12, paddingHorizontal: 6, borderRadius: 10 },
  title: { flex: 1, minWidth: 0 },
  titleHint: { flexShrink: 0 },
  iconButton: { width: 44, height: 44, borderRadius: 22, flexShrink: 0, alignItems: 'center', justifyContent: 'center' },
})
