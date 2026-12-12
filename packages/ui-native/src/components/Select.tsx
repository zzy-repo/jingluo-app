import { useUiTheme } from '../theme/useTokens.js'
import { ClassicSelect } from './SelectClassic.js'
/**
 * 单选下拉框（锚定浮层）：
 *   - 默认主题走 `ClassicSelect`；
 *   - 液态玻璃主题走 `LiquidGlassSelect`：立体冰晶胶囊触发器 + 冷调冰霜玻璃浮层（Android `elevation: 0` 无阴影内渗）+ 悬浮水晶水滴选中透镜。
 */
import { useRef, useState, type ReactNode } from 'react'
import {
  Modal as RNModal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
  type StyleProp,
  type ViewInstance,
  type ViewStyle,
} from 'react-native'
import Animated, {
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withSpring,
} from 'react-native-reanimated'

import { IconCheckOutline16, IconChevronDownOutline14 } from '../icons/index.js'
import { elevationStyle, isDomHost } from '../theme/elevation.js'
import { pickTokens } from '../theme/tokens.js'
import { useTokens } from '../theme/useTokens.js'
import { useGlassAmbientBackdrop, useGlassControlSheen } from './GlassSurface.js'

const AnimatedPressable = Animated.createAnimatedComponent(Pressable)

/** 静态度量（间距 / 字号阶梯与配色无关，深浅两套同值）：模块级 StyleSheet 只能读静态值 */
const metrics = pickTokens('light')

export interface SelectOption<T extends string> {
  readonly value: T
  readonly label: string
  readonly lang?: string
}

export interface SelectProps<T extends string> {
  readonly value: T
  readonly options: readonly SelectOption<T>[]
  readonly onChange: (value: T) => void
  readonly disabled?: boolean
  readonly accessibilityLabel?: string
  readonly style?: StyleProp<ViewStyle>
  readonly placeholder?: string
  readonly testID?: string
}

const TRIGGER_HEIGHT = 38
const TRIGGER_MIN_WIDTH = 96
const TRIGGER_PADDING_LEFT = 14
const TRIGGER_PADDING_RIGHT = 40
const ARROW_RIGHT = 13
const MENU_MIN_WIDTH = 136
const MENU_MAX_WIDTH = 292
const MENU_MAX_HEIGHT = 320
const MENU_MIN_SPACE = 160
const MENU_MIN_HEIGHT = 40
const VIEWPORT_PADDING = 8
const ANCHOR_OFFSET = 6
const MENU_Z_INDEX = 1050
const OPTION_MIN_HEIGHT = 42

interface Rect {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

const resolveSide = (
  spaceAbove: number,
  spaceBelow: number,
  preferred: 'top' | 'bottom',
  needed: number
): 'top' | 'bottom' => {
  const fitsAbove = spaceAbove >= needed
  const fitsBelow = spaceBelow >= needed
  if (fitsAbove && !fitsBelow) {
    return 'top'
  }
  if (fitsBelow && !fitsAbove) {
    return 'bottom'
  }
  if (fitsAbove) {
    return preferred
  }
  return spaceAbove > spaceBelow ? 'top' : 'bottom'
}

export function Select<T extends string>(props: SelectProps<T>) {
  const uiTheme = useUiTheme()
  return uiTheme === 'liquid-glass' ? <LiquidGlassSelect {...props} /> : <ClassicSelect {...props} />
}

function LiquidGlassSelect<T extends string>(props: SelectProps<T>) {
  const tokens = useTokens()
  const isDark = tokens.scheme === 'dark'
  const domHost = isDomHost()
  const reducedMotion = useReducedMotion() === true
  const ambientWash = useGlassAmbientBackdrop(isDark)
  const { width: windowWidth, height: windowHeight } = useWindowDimensions()
  const disabled = props.disabled === true
  const current = props.options.find((option) => option.value === props.value)

  const [open, setOpen] = useState(false)
  const triggerSheen = useGlassControlSheen(isDark, open ? 'tinted' : 'clear')
  const [hovered, setHovered] = useState(false)
  const [focused, setFocused] = useState(false)
  const [anchor, setAnchor] = useState<Rect | null>(null)
  const [panel, setPanel] = useState<{ readonly width: number; readonly height: number } | null>(null)
  const anchorRef = useRef<ViewInstance>(null)

  const triggerScale = useSharedValue(1)
  const triggerAnimStyle = useAnimatedStyle(() => {
    'worklet'
    return {
      transform: [{ scale: triggerScale.value }],
    }
  }, [triggerScale])

  const close = () => {
    setOpen(false)
    setPanel(null)
  }

  const toggle = () => {
    if (disabled) {
      return
    }
    if (open) {
      close()
      return
    }
    const node = anchorRef.current
    if (node === null) {
      setOpen(true)
      return
    }
    node.measureInWindow((x, y, width, height) => {
      setAnchor({ x, y, width, height })
      setOpen(true)
    })
  }

  const placed = (() => {
    if (anchor === null) {
      return null
    }
    const spaceAbove = anchor.y - ANCHOR_OFFSET - VIEWPORT_PADDING
    const spaceBelow = windowHeight - (anchor.y + anchor.height) - ANCHOR_OFFSET - VIEWPORT_PADDING
    const side = resolveSide(spaceAbove, spaceBelow, 'bottom', MENU_MIN_SPACE)
    const available = Math.max(0, side === 'top' ? spaceAbove : spaceBelow)
    const maxHeight = Math.max(MENU_MIN_HEIGHT, Math.min(MENU_MAX_HEIGHT, available))
    const width = panel?.width ?? MENU_MIN_WIDTH
    const right = Math.min(
      windowWidth - (anchor.x + anchor.width),
      Math.max(0, windowWidth - VIEWPORT_PADDING - width)
    )
    const top =
      side === 'top'
        ? Math.max(VIEWPORT_PADDING, anchor.y - ANCHOR_OFFSET - maxHeight)
        : anchor.y + anchor.height + ANCHOR_OFFSET
    return { top, right: Math.max(VIEWPORT_PADDING, right), maxHeight }
  })()

  const labelColor = disabled
    ? tokens.color.labelCaption
    : tokens.color.text
  const valueColor = current === undefined ? tokens.color.textMuted : labelColor

  const webMenuBackdrop: ViewStyle | null = domHost
    ? ({
        backdropFilter: 'blur(28px) saturate(135%)',
        WebkitBackdropFilter: 'blur(28px) saturate(135%)',
        boxShadow: isDark
          ? '0 14px 36px rgba(0, 0, 0, 0.50)'
          : '0 12px 32px rgba(0, 0, 0, 0.10)',
      } as unknown as ViewStyle)
    : null

  return (
    <>
      <AnimatedPressable
        ref={anchorRef}
        testID={props.testID}
        disabled={disabled}
        onPress={toggle}
        onPressIn={() => {
          if (!disabled) {
            triggerScale.value = reducedMotion ? 0.97 : withSpring(0.97, tokens.motion.springPress)
          }
        }}
        onPressOut={() => {
          triggerScale.value = reducedMotion ? 1 : withSpring(1, tokens.motion.springPress)
        }}
        onHoverIn={() => setHovered(true)}
        onHoverOut={() => setHovered(false)}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        accessibilityRole="button"
        accessibilityLabel={props.accessibilityLabel ?? current?.label ?? props.placeholder}
        accessibilityState={{ expanded: open, disabled }}
        style={[
          styles.trigger,
          props.style,
          {
            height: TRIGGER_HEIGHT,
            minWidth: TRIGGER_MIN_WIDTH,
            maxWidth: '100%',
            paddingLeft: TRIGGER_PADDING_LEFT,
            paddingRight: TRIGGER_PADDING_RIGHT,
            borderRadius: tokens.radius.pill,
            backgroundColor: open || (hovered && !disabled)
              ? (isDark ? 'rgba(255, 255, 255, 0.13)' : 'rgba(0, 0, 0, 0.075)')
              : (isDark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(0, 0, 0, 0.045)'),
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: isDark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(0, 0, 0, 0.04)',
            boxShadow: focused ? `inset 0 0 0 2px ${tokens.color.accent}` : undefined,
          },
          triggerAnimStyle,
        ]}
      >
        {triggerSheen}
        <Text
          numberOfLines={1}
          ellipsizeMode="tail"
          style={[styles.label, { color: valueColor }]}
        >
          {current ? current.label : (props.placeholder ?? '')}
        </Text>
        <View
          pointerEvents="none"
          style={[
            styles.arrow,
            {
              right: ARROW_RIGHT,
              transform: [{ translateY: -7 }, { rotate: open ? '180deg' : '0deg' }],
            },
          ]}
        >
          <IconChevronDownOutline14 color={tokens.color.textSecondary} />
        </View>
      </AnimatedPressable>
      {open && !disabled ? (
      <RNModal
        visible
        transparent
        statusBarTranslucent
        animationType="none"
        onRequestClose={close}
      >
        <Pressable
          style={StyleSheet.absoluteFill}
          accessibilityRole="button"
          accessibilityLabel="关闭选项面板"
          onPress={close}
        />
        <View
          onLayout={(event) =>
            setPanel({
              width: event.nativeEvent.layout.width,
              height: event.nativeEvent.layout.height,
            })
          }
          style={[
            styles.menu,
            webMenuBackdrop,
            {
              zIndex: MENU_Z_INDEX,
              minWidth: MENU_MIN_WIDTH,
              maxWidth: MENU_MAX_WIDTH,
              borderRadius: 22,
              overflow: 'hidden',
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: isDark ? 'rgba(255, 255, 255, 0.12)' : 'rgba(0, 0, 0, 0.07)',
              backgroundColor: isDark ? 'rgba(38, 38, 38, 0.94)' : 'rgba(250, 250, 250, 0.94)',
              ...elevationStyle({
                color: isDark ? 'rgba(0, 0, 0, 0.56)' : 'rgba(15, 23, 42, 0.16)',
                offsetHeight: 10,
                radius: 28,
                opacity: isDark ? 0.4 : 0.12,
                elevation: 0,
              }),
            },
            placed ?? { top: 0, left: 0, opacity: 0 },
          ]}
          accessibilityRole="menu"
        >
          <View pointerEvents="none" style={StyleSheet.absoluteFill}>
            {ambientWash}
          </View>
          <ScrollView
            style={[placed === null ? undefined : { maxHeight: placed.maxHeight }, styles.menuScroll]}
            contentContainerStyle={styles.menuScrollContent}
            overScrollMode="never"
            bounces={false}
            showsVerticalScrollIndicator={false}
          >
            {props.options.map((option) => (
              <SelectOptionRow
                key={option.value}
                option={option}
                selected={option.value === props.value}
                onSelect={() => {
                  close()
                  props.onChange(option.value)
                }}
              />
            ))}
          </ScrollView>
        </View>
      </RNModal>
      ) : null}
    </>
  )
}

/** 单个选项行：选中项呈现悬浮水晶水滴透镜质感 */
function SelectOptionRow<T extends string>(props: {
  readonly option: SelectOption<T>
  readonly selected: boolean
  readonly onSelect: () => void
}): ReactNode {
  const tokens = useTokens()
  const isDark = tokens.scheme === 'dark'
  const optionSheen = useGlassControlSheen(isDark, 'clear')
  const [hovered, setHovered] = useState(false)
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.option.label}
      accessibilityState={{ selected: props.selected }}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      onPress={props.onSelect}
      style={(state) => [
        styles.option,
        {
          gap: tokens.space.sm,
          minHeight: OPTION_MIN_HEIGHT,
          paddingVertical: 7,
          paddingHorizontal: 13,
          borderRadius: 14,
          backgroundColor: props.selected
            ? (isDark ? 'rgba(255, 255, 255, 0.10)' : 'rgba(0, 0, 0, 0.055)')
            : hovered || state.pressed
              ? (isDark ? 'rgba(255, 255, 255, 0.06)' : 'rgba(0, 0, 0, 0.035)')
              : 'transparent',
          transform: [{ scale: state.pressed ? 0.985 : 1 }],
        },
      ]}
    >
      {props.selected ? optionSheen : null}
      <Text
        numberOfLines={1}
        ellipsizeMode="tail"
        {...(props.option.lang === undefined ? {} : { accessibilityLanguage: props.option.lang })}
        style={[
          styles.optionLabel,
          {
            color: tokens.color.text,
            fontWeight: props.selected ? '600' : '400',
          },
        ]}
      >
        {props.option.label}
      </Text>
      {props.selected ? (
        <View style={styles.check}>
          <IconCheckOutline16 size={15} color={tokens.color.text} />
        </View>
      ) : null}
    </Pressable>
  )
}

const styles = StyleSheet.create({
  trigger: {
    position: 'relative',
    overflow: 'hidden',
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-start',
  },

  label: {
    fontSize: metrics.type.small.fontSize,
    lineHeight: 22,
    fontWeight: '500',
  },
  arrow: {
    position: 'absolute',
    top: '50%',
    alignItems: 'center',
    justifyContent: 'center',
  },
  menu: {
    position: 'absolute',
  },

  menuScroll: {
    backgroundColor: 'transparent',
  },
  menuScrollContent: {
    padding: 7,
    gap: 2,
  },
  option: {
    position: 'relative',
    overflow: 'hidden',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },

  optionLabel: {
    flexShrink: 1,
    fontSize: metrics.type.small.fontSize,
    lineHeight: 22,
  },
  check: {
    flexShrink: 0,
    alignItems: 'center',
    justifyContent: 'center',
  },
})
