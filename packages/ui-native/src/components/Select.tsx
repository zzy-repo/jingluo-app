import { useUiTheme } from '../theme/useTokens.js'
import { ClassicSelect } from './SelectClassic.js'
/**
 * 单选下拉框（锚定浮层）：
 *   - 默认主题走 `ClassicSelect`；
 *   - 液态玻璃主题走 `LiquidGlassSelect`：扁平折射边缘胶囊触发器 + 中性液态玻璃浮层（Android `elevation: 0` 无阴影内渗）+ 边缘折射选中胶囊。
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import {
  Modal as RNModal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
  type LayoutChangeEvent,
  type StyleProp,
  type ViewInstance,
  type ViewStyle,
} from 'react-native'
import Animated, {
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withSpring,
  withTiming,
} from 'react-native-reanimated'

import { IconCheckOutline16, IconChevronDownOutline14 } from '../icons/index.js'
import { elevationStyle, isDomHost } from '../theme/elevation.js'
import { pickTokens } from '../theme/tokens.js'
import { useTokens } from '../theme/useTokens.js'
import { liquidGlassInsetRimShadow, liquidGlassRimBorderColor, liquidGlassRimStyle, useGlassAmbientBackdrop, useGlassControlSheen } from './GlassSurface.js'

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

export interface SelectAnchorRect {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

export interface SelectPlacementInput {
  readonly anchor: SelectAnchorRect
  readonly root?: SelectAnchorRect | null
  readonly windowWidth: number
  readonly windowHeight: number
  readonly panel?: { readonly width: number; readonly height: number } | null
  readonly anchorOffset?: number
  readonly minWidth?: number
}

export interface SelectPlacementResult {
  readonly side: 'top' | 'bottom'
  readonly top?: number
  readonly bottom?: number
  readonly right: number
  readonly maxHeight: number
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

/**
 * 计算下拉菜单在 Modal 根容器坐标系中的锚定位置：
 * 1) 归一化触发器窗口坐标到 Modal 根节点（消除 Android 状态栏/分屏偏移）；
 * 2) 向上展开（`side === 'top'`）时以 `bottom` 直接贴合触发器上缘，杜绝短列表因减去 `MENU_MAX_HEIGHT(320)` 向上悬空漂移。
 */
export const computeSelectPlacement = (input: SelectPlacementInput): SelectPlacementResult => {
  const offset = input.anchorOffset ?? ANCHOR_OFFSET
  const minW = input.minWidth ?? MENU_MIN_WIDTH
  const rootX = input.root?.x ?? 0
  const rootY = input.root?.y ?? 0
  const viewportW = input.root !== undefined && input.root !== null && input.root.width > 0 ? input.root.width : input.windowWidth
  const viewportH = input.root !== undefined && input.root !== null && input.root.height > 0 ? input.root.height : input.windowHeight
  const relX = input.anchor.x - rootX
  const relY = input.anchor.y - rootY

  const spaceAbove = relY - offset - VIEWPORT_PADDING
  const spaceBelow = viewportH - (relY + input.anchor.height) - offset - VIEWPORT_PADDING
  const side = resolveSide(spaceAbove, spaceBelow, 'bottom', MENU_MIN_SPACE)
  const available = Math.max(0, side === 'top' ? spaceAbove : spaceBelow)
  const maxHeight = Math.max(MENU_MIN_HEIGHT, Math.min(MENU_MAX_HEIGHT, available))
  const width = input.panel?.width ?? minW
  const right = Math.max(
    VIEWPORT_PADDING,
    Math.min(
      viewportW - (relX + input.anchor.width),
      Math.max(0, viewportW - VIEWPORT_PADDING - width),
    ),
  )

  if (side === 'top') {
    const rawBottom = viewportH - relY + offset
    const cappedBottom =
      input.panel !== undefined && input.panel !== null && input.panel.height > 0
        ? Math.min(rawBottom, Math.max(VIEWPORT_PADDING, viewportH - VIEWPORT_PADDING - input.panel.height))
        : rawBottom
    return {
      side: 'top',
      bottom: Math.max(VIEWPORT_PADDING, cappedBottom),
      right,
      maxHeight,
    }
  }

  return {
    side: 'bottom',
    top: Math.max(VIEWPORT_PADDING, relY + input.anchor.height + offset),
    right,
    maxHeight,
  }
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
  const [anchor, setAnchor] = useState<SelectAnchorRect | null>(null)
  const [modalRootRect, setModalRootRect] = useState<SelectAnchorRect | null>(null)
  const [panel, setPanel] = useState<{ readonly width: number; readonly height: number } | null>(null)
  const anchorRef = useRef<ViewInstance>(null)
  const modalRootRef = useRef<ViewInstance>(null)

  const triggerScale = useSharedValue(1)
  const menuEnter = useSharedValue(1)
  const menuSideDir = useSharedValue(1)

  const triggerAnimStyle = useAnimatedStyle(() => {
    'worklet'
    return {
      transform: [{ scale: triggerScale.value }],
    }
  }, [triggerScale])

  const menuAnimStyle = useAnimatedStyle(() => {
    'worklet'
    const p = menuEnter.value
    return {
      opacity: p,
      transform: [
        { translateY: (1 - p) * 6 * menuSideDir.value },
        { scale: 0.96 + 0.04 * p },
      ],
    }
  }, [menuEnter, menuSideDir])

  const close = useCallback(() => {
    setOpen(false)
    setPanel(null)
    setModalRootRect(null)
  }, [])

  const syncModalCoordinates = useCallback(() => {
    const rootNode = modalRootRef.current
    const buttonNode = anchorRef.current
    if (rootNode === null || buttonNode === null) {
      return
    }
    rootNode.measureInWindow((rx, ry, rw, rh) => {
      buttonNode.measureInWindow((ax, ay, aw, ah) => {
        if (modalRootRef.current !== rootNode || anchorRef.current !== buttonNode) {
          return
        }
        setModalRootRect((prev) =>
          prev !== null && prev.x === rx && prev.y === ry && prev.width === rw && prev.height === rh
            ? prev
            : { x: rx, y: ry, width: rw, height: rh },
        )
        setAnchor((prev) =>
          prev !== null && prev.x === ax && prev.y === ay && prev.width === aw && prev.height === ah
            ? prev
            : { x: ax, y: ay, width: aw, height: ah },
        )
      })
    })
  }, [])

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
      const nextAnchor = { x, y, width, height }
      const preview = computeSelectPlacement({
        anchor: nextAnchor,
        root: null,
        windowWidth,
        windowHeight,
        panel: null,
      })
      menuSideDir.value = preview.side === 'top' ? 1 : -1
      menuEnter.value = reducedMotion ? 1 : 0
      setAnchor(nextAnchor)
      setOpen(true)
      if (!reducedMotion) {
        menuEnter.value = withSpring(1, { damping: 22, stiffness: 340, mass: 0.8 })
      }
    })
  }

  useEffect(() => {
    if (open) {
      syncModalCoordinates()
    }
  }, [open, windowWidth, windowHeight, syncModalCoordinates])

  const placed = anchor === null
    ? null
    : computeSelectPlacement({
        anchor,
        root: modalRootRect,
        windowWidth,
        windowHeight,
        panel,
      })

  const placedStyle: ViewStyle =
    placed === null
      ? { top: 0, left: 0, opacity: 0 }
      : placed.side === 'top'
        ? { bottom: placed.bottom, right: placed.right }
        : { top: placed.top, right: placed.right }

  useEffect(() => {
    if (placed !== null) {
      menuSideDir.value = placed.side === 'top' ? 1 : -1
    }
  }, [placed, menuSideDir])

  const labelColor = disabled
    ? tokens.color.labelCaption
    : tokens.color.text
  const valueColor = current === undefined ? tokens.color.textMuted : labelColor

  const webMenuBackdrop: ViewStyle | null = domHost
    ? ({
        backdropFilter: 'blur(28px) saturate(135%)',
        WebkitBackdropFilter: 'blur(28px) saturate(135%)',
        boxShadow: isDark
          ? `0 14px 36px rgba(0, 0, 0, 0.50), ${liquidGlassInsetRimShadow(true, 'card')}`
          : `0 12px 32px rgba(0, 0, 0, 0.10), ${liquidGlassInsetRimShadow(false, 'card')}`,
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
              ? (isDark ? 'rgba(255, 255, 255, 0.135)' : 'rgba(0, 0, 0, 0.082)')
              : (isDark ? 'rgba(255, 255, 255, 0.075)' : 'rgba(0, 0, 0, 0.045)'),
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: liquidGlassRimBorderColor(isDark, open ? 'active' : 'control', focused),
            boxShadow: liquidGlassInsetRimShadow(isDark, open ? 'active' : 'control', focused),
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
        <View
          ref={modalRootRef}
          collapsable={false}
          onLayout={syncModalCoordinates}
          style={StyleSheet.absoluteFill}
        >
          <Pressable
            style={StyleSheet.absoluteFill}
            accessibilityRole="button"
            accessibilityLabel="关闭选项面板"
            onPress={close}
          />
          <Animated.View
            onLayout={(event: LayoutChangeEvent) => {
              const { width, height } = event.nativeEvent.layout
              setPanel((prev) =>
                prev !== null && prev.width === width && prev.height === height
                  ? prev
                  : { width, height },
              )
            }}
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
                borderColor: liquidGlassRimBorderColor(isDark, 'card'),
                backgroundColor: isDark ? 'rgba(38, 38, 38, 0.94)' : 'rgba(250, 250, 250, 0.94)',
                ...(domHost ? {} : { boxShadow: liquidGlassInsetRimShadow(isDark, 'card') }),
                ...elevationStyle({
                  color: isDark ? 'rgba(0, 0, 0, 0.56)' : 'rgba(15, 23, 42, 0.16)',
                  offsetHeight: 10,
                  radius: 28,
                  opacity: isDark ? 0.4 : 0.12,
                  elevation: 0,
                }),
              },
              placed === null ? placedStyle : [placedStyle, menuAnimStyle],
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
                    if (!reducedMotion) {
                      menuEnter.value = withTiming(0, { duration: 90 })
                    }
                    close()
                    props.onChange(option.value)
                  }}
                />
              ))}
            </ScrollView>
          </Animated.View>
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
            ? (isDark ? 'rgba(255, 255, 255, 0.12)' : 'rgba(0, 0, 0, 0.065)')
            : hovered || state.pressed
              ? (isDark ? 'rgba(255, 255, 255, 0.06)' : 'rgba(0, 0, 0, 0.035)')
              : 'transparent',
          ...(props.selected ? liquidGlassRimStyle(isDark, 'control') : {}),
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
