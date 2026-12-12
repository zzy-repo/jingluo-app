import { useUiTheme } from '@jingluo/ui-native'
import { ClassicChatHeader } from './ChatHeaderClassic.js'
/**
 * Liquid Glass iOS-26 对齐悬浮顶栏（1:1 还原参考图顶部自然融合布局）：
 *   · 顶栏内嵌状态栏安全区 `topInset`，使底层 `ChatGlassViewport`、聊天内容与渐进雾化模糊层直通屏幕最顶端（y = 0），彻底消除状态栏死白切块与硬分界线；
 *   · 会话态：左侧独立 40×40 高透水晶圆形菜单球 `[ ☰ ]`，紧邻无框通透会话标题（保留双击回首条消息与无障碍动作），右侧双键一体水晶胶囊 `[ ⊕  ⚙ ]`；
 *   · 空欢迎页：左侧 40×40 水晶圆形菜单球 + 右侧 40×40 水晶圆形设置球，中间完全通透留白；
 *   · 全程零 `useState(`，按压触发 UI 线程 Reanimated 凝胶微膨胀回弹。
 */
import type { ReactNode } from 'react'
import { useEffect, useMemo } from 'react'
import { Pressable, StyleSheet, Text, View, type ViewStyle } from 'react-native'
import Animated, {
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withSpring,
} from 'react-native-reanimated'

import {
  GlassSurface,
  testId,
  useTokens,
} from '@jingluo/ui-native'
import {
  IconMenuOutline20,
  IconNewChatOutline20,
  IconSlidersOutline20,
} from '@jingluo/ui-native/icons'
import { CHAT_SETTINGS_IDS } from '@jingluo/ui-native/testIDs'

import { translateUntrusted } from './chatI18n.js'

const HEADER_MENU_ID = testId('chat', 'headerMenu')
const HEADER_NEW_CHAT_ID = testId('chat', 'headerNewChat')

const DOUBLE_TAP_WINDOW_MS = 380
const ORB_SIZE = 40
const ORB_RADIUS = ORB_SIZE / 2

const LIGHT_HEADER_CAPSULE_SHADOW: ViewStyle = {
  shadowColor: 'rgba(15, 23, 42, 0.14)',
  shadowOffset: { width: 0, height: 3 },
  shadowOpacity: 0.06,
  shadowRadius: 10,
  elevation: 0,
}

export const createDoubleTapDetector = (windowMs = DOUBLE_TAP_WINDOW_MS) => {
  let lastTapMs = -Infinity
  return (nowMs: number): boolean => {
    const hit = nowMs - lastTapMs <= windowMs
    lastTapMs = hit ? -Infinity : nowMs
    return hit
  }
}

function HeaderOrbLensButton(props: {
  readonly label: string
  readonly testID: string
  readonly onPress: () => void
  readonly children: ReactNode
}): ReactNode {
  const tokens = useTokens()
  const isDark = tokens.scheme === 'dark'
  const reducedMotion = useReducedMotion() === true
  const scale = useSharedValue(1)

  const animatedScale = useAnimatedStyle(() => ({
    transform: [{ scale: scale.value }],
  }))

  return (
    <Animated.View
      style={[
        styles.orbShadow,
        isDark ? null : LIGHT_HEADER_CAPSULE_SHADOW,
        animatedScale,
      ]}
    >
      <Pressable
        testID={props.testID}
        accessibilityRole="button"
        accessibilityLabel={props.label}
        hitSlop={6}
        onPress={props.onPress}
        onPressIn={() => {
          scale.value = reducedMotion
            ? tokens.motion.pressScale
            : withSpring(1.07, tokens.motion.springPress)
        }}
        onPressOut={() => {
          scale.value = reducedMotion ? 1 : withSpring(1, tokens.motion.springPress)
        }}
        style={styles.orbTouch}
      >
        {({ pressed }) => (
          <GlassSurface
            variant="control"
            material="clear"
            interactive
            pressed={pressed}
            radius={ORB_RADIUS}
            style={styles.orbSurface}
          >
            <View pointerEvents="none" style={styles.foregroundCenter}>
              {props.children}
            </View>
          </GlassSurface>
        )}
      </Pressable>
    </Animated.View>
  )
}

function GroupCapsuleSegment(props: {
  readonly label: string
  readonly testID: string
  readonly onPress: () => void
  readonly children: ReactNode
}): ReactNode {
  const tokens = useTokens()
  const reducedMotion = useReducedMotion() === true
  const scale = useSharedValue(1)
  const animatedScale = useAnimatedStyle(() => ({
    transform: [{ scale: scale.value }],
  }))

  return (
    <Pressable
      testID={props.testID}
      accessibilityRole="button"
      accessibilityLabel={props.label}
      hitSlop={4}
      onPress={props.onPress}
      onPressIn={() => {
        scale.value = reducedMotion
          ? tokens.motion.pressScale
          : withSpring(1.07, tokens.motion.springPress)
      }}
      onPressOut={() => {
        scale.value = reducedMotion ? 1 : withSpring(1, tokens.motion.springPress)
      }}
      style={styles.groupSegmentTouch}
    >
      {({ pressed }) => (
        <Animated.View
          style={[
            styles.groupSegmentInner,
            pressed ? { backgroundColor: tokens.glass.surface.recessedTrackBg } : null,
            animatedScale,
          ]}
        >
          {props.children}
        </Animated.View>
      )}
    </Pressable>
  )
}

export interface ChatHeaderProps {
  readonly title: string
  readonly topInset?: number
  readonly onOpenMenu?: () => void
  readonly onOpenSettings: () => void
  readonly onStartNewChat: () => void
  readonly onTitleDoubleTap: () => void
}

export function ChatHeader(props: ChatHeaderProps): ReactNode {
  return useUiTheme() === 'liquid-glass' ? <LiquidGlassChatHeader {...props} /> : <ClassicChatHeader {...props} />
}

function LiquidGlassChatHeader(props: ChatHeaderProps): ReactNode {
  const tokens = useTokens()
  const isDark = tokens.scheme === 'dark'
  const reducedMotion = useReducedMotion() === true
  const detectDoubleTap = useMemo(() => createDoubleTapDetector(), [])
  const hasTitle = props.title !== ''
  const scrollFirstMessageLabel = translateUntrusted('scrollToFirstMessage')
  const scrollFirstMessageHint = translateUntrusted('scrollToFirstMessageHint')

  const titleScale = useSharedValue(1)
  const titleOpacity = useSharedValue(hasTitle ? 1 : 0)

  useEffect(() => {
    titleOpacity.value = reducedMotion
      ? (hasTitle ? 1 : 0)
      : withSpring(hasTitle ? 1 : 0, tokens.motion.springLiquid)
  }, [hasTitle, reducedMotion, titleOpacity, tokens.motion.springLiquid])

  const titleAnimatedStyle = useAnimatedStyle(() => ({
    opacity: titleOpacity.value,
    transform: [{ scale: titleScale.value }],
  }))

  const resolvedTopPadding = Math.max(0, props.topInset ?? 0) + 6

  return (
    <View
      pointerEvents="box-none"
      style={[
        styles.headerRow,
        {
          paddingTop: resolvedTopPadding,
          minHeight: resolvedTopPadding + ORB_SIZE + 6,
        },
      ]}
    >
      {props.onOpenMenu !== undefined ? (
        <HeaderOrbLensButton
          testID={HEADER_MENU_ID}
          label={translateUntrusted('expandSiderbarButton')}
          onPress={props.onOpenMenu}
        >
          <IconMenuOutline20 size={20} color={tokens.color.text} />
        </HeaderOrbLensButton>
      ) : null}

      {hasTitle ? (
        <Animated.View style={[styles.floatingTitleWrap, titleAnimatedStyle]}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={props.title}
            accessibilityHint={`${scrollFirstMessageLabel}（${scrollFirstMessageHint}）`}
            accessibilityActions={[{ name: 'activate', label: scrollFirstMessageLabel }]}
            onAccessibilityAction={({ nativeEvent }) => {
              if (nativeEvent.actionName === 'activate') props.onTitleDoubleTap()
            }}
            onPressIn={() => {
              titleScale.value = reducedMotion
                ? tokens.motion.pressScale
                : withSpring(0.985, tokens.motion.springPress)
            }}
            onPressOut={() => {
              titleScale.value = reducedMotion ? 1 : withSpring(1, tokens.motion.springPress)
            }}
            onPress={() => {
              if (detectDoubleTap(Date.now())) props.onTitleDoubleTap()
            }}
            style={[
              styles.floatingTitleTrigger,
              props.onOpenMenu === undefined ? styles.floatingTitleNoMenu : null,
            ]}
          >
            <Text
              style={[tokens.type.uiStrong, styles.title, { color: tokens.color.text }]}
              numberOfLines={1}
            >
              {props.title}
            </Text>
          </Pressable>
        </Animated.View>
      ) : (
        <View pointerEvents="none" style={styles.flexSpacer} />
      )}

      {hasTitle ? (
        <View style={[styles.buttonGroupShadow, isDark ? null : LIGHT_HEADER_CAPSULE_SHADOW]}>
          <GlassSurface
            variant="control"
            material="clear"
            interactive
            radius={ORB_RADIUS}
            style={styles.buttonGroupSurface}
          >
            <View style={styles.buttonGroupContent}>
              <GroupCapsuleSegment
                testID={HEADER_NEW_CHAT_ID}
                label={translateUntrusted('newChat')}
                onPress={props.onStartNewChat}
              >
                <IconNewChatOutline20 size={19} color={tokens.color.text} />
              </GroupCapsuleSegment>
              <GroupCapsuleSegment
                testID={CHAT_SETTINGS_IDS.open}
                label={translateUntrusted('settings')}
                onPress={props.onOpenSettings}
              >
                <IconSlidersOutline20 size={19} color={tokens.color.text} />
              </GroupCapsuleSegment>
            </View>
          </GlassSurface>
        </View>
      ) : (
        <HeaderOrbLensButton
          testID={CHAT_SETTINGS_IDS.open}
          label={translateUntrusted('settings')}
          onPress={props.onOpenSettings}
        >
          <IconSlidersOutline20 size={20} color={tokens.color.text} />
        </HeaderOrbLensButton>
      )}
    </View>
  )
}

const styles = StyleSheet.create({
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    flexShrink: 0,
    paddingBottom: 6,
    paddingHorizontal: 14,
    gap: 10,
  },
  flexSpacer: {
    flex: 1,
    minWidth: 8,
  },
  foregroundCenter: {
    zIndex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  orbShadow: {
    width: ORB_SIZE,
    height: ORB_SIZE,
    borderRadius: ORB_RADIUS,
    flexShrink: 0,
  },
  orbTouch: {
    width: ORB_SIZE,
    height: ORB_SIZE,
    borderRadius: ORB_RADIUS,
  },
  orbSurface: {
    width: ORB_SIZE,
    height: ORB_SIZE,
    borderRadius: ORB_RADIUS,
    alignItems: 'center',
    justifyContent: 'center',
  },
  floatingTitleWrap: {
    flex: 1,
    minWidth: 0,
    justifyContent: 'center',
  },
  floatingTitleTrigger: {
    minHeight: ORB_SIZE,
    justifyContent: 'center',
    paddingLeft: 4,
    paddingRight: 8,
    alignSelf: 'flex-start',
    maxWidth: '100%',
  },
  floatingTitleNoMenu: {
    paddingLeft: 4,
  },
  title: {
    flexShrink: 1,
    minWidth: 0,
    fontSize: 16,
    lineHeight: 22,
    fontWeight: '600',
    letterSpacing: -0.15,
  },
  buttonGroupShadow: {
    height: ORB_SIZE,
    borderRadius: ORB_RADIUS,
    flexShrink: 0,
  },
  buttonGroupSurface: {
    height: ORB_SIZE,
    borderRadius: ORB_RADIUS,
    justifyContent: 'center',
    paddingHorizontal: 4,
  },
  buttonGroupContent: {
    zIndex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
  },
  groupSegmentTouch: {
    width: 38,
    height: 36,
    alignItems: 'center',
    justifyContent: 'center',
  },
  groupSegmentInner: {
    width: 34,
    height: 34,
    borderRadius: 17,
    alignItems: 'center',
    justifyContent: 'center',
  },
})
