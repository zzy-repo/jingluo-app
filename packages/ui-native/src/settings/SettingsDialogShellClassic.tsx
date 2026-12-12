/** Adaptive settings sheet. Visual metrics come from the shared WhaleFall presentation system.
 * Keep the established return/close callbacks and scroll content; only the presentation changes.
 * Historical exported constants are retained for compatibility, not used as absolute coordinates.
 */
import { useCallback, useLayoutEffect, useMemo, useRef, type ComponentRef, type ReactNode } from 'react'
import { presentation, presentationColors, sheetTopGap } from '@jingluo/design-tokens/presentation'
import { Animated, Easing, Pressable, ScrollView, StyleSheet, Text, View, useWindowDimensions, type NativeScrollEvent, type NativeSyntheticEvent } from 'react-native'

import { useReducedMotion } from 'react-native-reanimated'

import { useKeyboardInset } from '../components/useKeyboardInset.js'
import { IconCloseOutline16, IconChevronLeftOutline14 } from '../icons/index.js'
import { testId } from '../testIDs.js'
import { isDomHost } from '../theme/elevation.js'
import { useTokens } from '../theme/useTokens.js'

import { pickTokens } from '../theme/tokens.js'
/** 静态度量（间距 / 字号阶梯与配色无关，深浅两套同值）：模块级 StyleSheet 只能读静态值 */
const metrics = pickTokens('light')

export const SETTINGS_DIALOG_TOP = 64
export const SETTINGS_DIALOG_RADIUS = presentation.sheetRadius
export const SETTINGS_TITLE_TOP = 17
export const SETTINGS_TITLE_LINE = 24
export const SETTINGS_CLOSE_SIZE = presentation.sheetCloseSize
export const SETTINGS_CLOSE_TOP = 14
export const SETTINGS_CLOSE_RIGHT = 12
export const SETTINGS_CLOSE_FILL = presentationColors.light.close
export const SETTINGS_BACK_WIDTH = 61
export const SETTINGS_BACK_HEIGHT = 32
export const SETTINGS_BACK_LEFT = 12
export const SETTINGS_BACK_TOP = 54
export const SETTINGS_CONTENT_PADDING_H = 16
export const SETTINGS_CONTENT_TOP_WITH_BACK = presentation.sheetContentGap
export const SETTINGS_CONTENT_TOP_NO_BACK = 14

export type SettingsBackVariant = 'link' | 'pill'

export interface SettingsDialogShellProps {
  readonly fitContent?: boolean | undefined
  readonly title: string
  readonly onClose: () => void
  readonly onBack?: (() => void) | null
  readonly backVariant?: SettingsBackVariant
  readonly backLabel?: string
  readonly backTestID?: string
  readonly closeLabel?: string
  readonly bottomInset?: number
  readonly testID?: string
  readonly children: ReactNode
  readonly scrollContent?: boolean
  readonly opaqueBackdrop?: boolean
  readonly topInset?: number
  readonly contentKey?: string
  readonly contentDirection?: -1 | 1
  readonly restoreContentScroll?: boolean
}

export function ClassicSettingsDialogShell(props: SettingsDialogShellProps) {
  const tokens = useTokens()
  const reducedMotion = useReducedMotion()
  const progress = useRef(new Animated.Value(1)).current
  const previousContentKey = useRef(props.contentKey)
  const direction = props.contentDirection ?? 1
  const pageOffsets = useRef(new Map<string, number>())
  const scrollKey = props.restoreContentScroll === true ? props.contentKey : undefined
  const initialOffset = useMemo(() => scrollKey === undefined ? undefined : {
    x: 0,
    y: pageOffsets.current.get(scrollKey) ?? 0,
  }, [scrollKey])
  const restoreWebScroll = useCallback((scrollView: ComponentRef<typeof ScrollView> | null) => {
    if (initialOffset && initialOffset.y > 0) scrollView?.scrollTo({ y: initialOffset.y, animated: false })
  }, [initialOffset])
  useLayoutEffect(() => {
    const changed = previousContentKey.current !== props.contentKey
    previousContentKey.current = props.contentKey
    if (reducedMotion) { progress.setValue(1); return }
    if (!changed) return
    progress.setValue(0)
    const animation = Animated.timing(progress, { toValue: 1, duration: 160, easing: Easing.out(Easing.cubic), useNativeDriver: true })
    animation.start()
    return () => animation.stop()
  }, [props.contentKey, progress, reducedMotion])
  const motionStyle = props.contentKey === undefined || reducedMotion ? null : {
    opacity: progress.interpolate({ inputRange: [0, 1], outputRange: [0.94, 1] }),
    transform: [{ translateX: progress.interpolate({ inputRange: [0, 1], outputRange: [6 * direction, 0] }) }],
  }
  const { height: windowHeight } = useWindowDimensions()
  const keyboardInset = useKeyboardInset()
  const restingWindowHeightRef = useRef(windowHeight)
  if (keyboardInset <= 0 || windowHeight > restingWindowHeightRef.current) {
    restingWindowHeightRef.current = windowHeight
  }
  const windowShrink = keyboardInset > 0 ? Math.max(0, restingWindowHeightRef.current - windowHeight) : 0
  const uncompensatedKeyboardInset = Math.max(0, keyboardInset - windowShrink)

  const bottomInset = props.bottomInset ?? 0
  const onBack = props.onBack ?? null
  const backVariant = props.backVariant ?? 'link'
  const topGap = Math.min(
    SETTINGS_DIALOG_TOP,
    Math.max(props.topInset ?? 0, sheetTopGap(windowHeight, bottomInset)),
  )
  const backColor = backVariant === 'pill' ? tokens.color.text : tokens.color.brandText

  return (
    <View style={[styles.root, props.opaqueBackdrop ? { backgroundColor: tokens.scheme === 'dark' ? '#101011' : '#a3a3a3' } : null]}>
      <Pressable testID={testId('settings', 'dialogBackdrop')} accessible={false} onPress={props.onClose} style={{ height: topGap }} />
      <View
        testID={props.testID ?? testId('settings', 'dialog')}
        style={[
          styles.dialog,
          {
            paddingBottom: uncompensatedKeyboardInset > 0 ? 0 : Math.max(0, bottomInset),
            backgroundColor: tokens.color.sidebarFill,
            borderTopLeftRadius: SETTINGS_DIALOG_RADIUS,
            borderTopRightRadius: SETTINGS_DIALOG_RADIUS,
          },
        ]}
      >
        <View style={styles.headerRow}>
          <View style={styles.headerSideSpacer} />
          <View style={styles.headerTitleSlot}>
            <Text accessibilityRole="header" numberOfLines={1} style={[tokens.type.title, styles.title, { color: tokens.color.text }]}>
              {props.title}
            </Text>
          </View>
          <Pressable
            testID={testId('settings', 'dialogClose')}
            accessibilityRole="button"
            accessibilityLabel={props.closeLabel ?? '关闭'}
            onPress={props.onClose}
            hitSlop={8}
            style={({ pressed }) => [
              styles.close,
              { opacity: pressed ? 0.7 : 1 },
            ]}
          >
            <View style={[styles.closeCircle, { backgroundColor: presentationColors[tokens.scheme].close }]}>
              <IconCloseOutline16 size={16} color={tokens.color.text} />
            </View>
          </Pressable>
        </View>

        {onBack === null ? null : (
          <Pressable
            testID={props.backTestID ?? testId('settings', 'dialogBack')}
            accessibilityRole="button"
            accessibilityLabel={props.backLabel ?? '返回'}
            onPress={onBack}
            hitSlop={4}
            style={({ pressed }) => [
              styles.back,
              backVariant === 'pill' ? { backgroundColor: tokens.color.selectorFill } : null,
              pressed ? { opacity: 0.6 } : null,
            ]}
          >
            <IconChevronLeftOutline14 size={14} color={backColor} />
            <Text style={[styles.backLabel, { color: backColor }]}>
              {props.backLabel ?? '返回'}
            </Text>
          </Pressable>
        )}

        <Animated.View style={[styles.scroll, motionStyle]}>
        {props.scrollContent === false ? <View style={styles.body}>{props.children}</View> : <ScrollView
          key={props.contentKey}
          automaticallyAdjustKeyboardInsets
          {...(scrollKey === undefined ? {} : {
            ...(isDomHost() ? { ref: restoreWebScroll } : { contentOffset: initialOffset }),
            scrollEventThrottle: 16,
            onScroll: (event: NativeSyntheticEvent<NativeScrollEvent>) => {
              pageOffsets.current.set(scrollKey, Math.max(0, event.nativeEvent.contentOffset.y))
            },
          })}
          testID={props.testID === undefined ? testId('settings', 'dialogContent') : undefined}
          style={styles.scroll}
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={[
            styles.content,
            {
              paddingTop: onBack === null ? SETTINGS_CONTENT_TOP_NO_BACK : SETTINGS_CONTENT_TOP_WITH_BACK,
              paddingBottom: metrics.space.xl + uncompensatedKeyboardInset,
            },
          ]}
        >
          {props.children}
        </ScrollView>}
        </Animated.View>
      </View>
    </View>
  )
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  dialog: {
    flex: 1,
    minHeight: 0,
    width: '100%',
    overflow: 'hidden',
  },
  headerRow: {
    flexShrink: 0,
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: presentation.sheetHeaderHeight,
    paddingHorizontal: 4,
  },
  headerSideSpacer: {
    width: presentation.touchTarget,
    height: presentation.touchTarget,
    flexShrink: 0,
  },
  headerTitleSlot: {
    flex: 1,
    minWidth: 0,
    alignItems: 'center',
    justifyContent: 'center',
  },
  title: {
    fontSize: 17,
    lineHeight: SETTINGS_TITLE_LINE,
    fontWeight: '600',
    textAlign: 'center',
  },
  close: {
    width: presentation.touchTarget,
    height: presentation.touchTarget,
    flexShrink: 0,
    alignItems: 'center',
    justifyContent: 'center',
  },
  closeCircle: { width: SETTINGS_CLOSE_SIZE, height: SETTINGS_CLOSE_SIZE, borderRadius: SETTINGS_CLOSE_SIZE / 2, alignItems: 'center', justifyContent: 'center' },
  back: {
    flexShrink: 0,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 0,
    marginLeft: metrics.space.sm,
    minWidth: SETTINGS_BACK_WIDTH,
    alignSelf: 'flex-start',
    paddingHorizontal: metrics.space.xxs,
    minHeight: presentation.sheetBackHeight,
    marginRight: metrics.space.sm,
    paddingVertical: metrics.space.xxs,
    gap: 2,
  },
  backLabel: {
    flexShrink: 1,
    fontSize: metrics.type.table.fontSize,
    lineHeight: 20,
  },
  body: { flex: 1, minHeight: 0, paddingTop: presentation.sheetContentGap },
  scroll: {
    flex: 1,
  },
  content: {
    paddingHorizontal: SETTINGS_CONTENT_PADDING_H,
    paddingBottom: metrics.space.xl,
    width: '100%',
    maxWidth: presentation.contentMaxWidth,
    alignSelf: 'center',
  },
})
