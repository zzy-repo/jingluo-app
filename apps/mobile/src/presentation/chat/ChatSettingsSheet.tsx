import { useCallback, useEffect, useMemo, useRef, useState, type ComponentRef, type ReactNode } from 'react'
import { Gesture, GestureDetector } from 'react-native-gesture-handler'
import Reanimated, { runOnJS, useAnimatedStyle, useReducedMotion, useSharedValue, withSpring } from 'react-native-reanimated'
import {
  Animated,
  Easing,
  Image,
  PanResponder,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  useWindowDimensions,
  type LayoutChangeEvent,
} from 'react-native'
import {
  CHAT_SETTINGS_IDS,
  IconCheckOutline16,
  IconChevronLeftOutline14,
  IconChevronRightOutline14,
  IconCloseOutline16,
  IconUploadOutline14,
  chatBackgroundStyleTestId,
  elevationStyle,
  isDomHost,
  liquidGlassInsetRimShadow,
  pickTokens,
  useGlassAmbientBackdrop,
  useGlassRouteBackdropEffect,
  useTokens,
  liquidGlassRimStyle,
  useGlassControlSheen,
  useUiTheme,
} from '@jingluo/ui-native'
import { useSettings } from '../../../../../src/services/settings.js'
import { blurStyleOf, GradientArt, isPresetBackgroundStyle } from './ChatBackgroundLayer.js'
import { ChatKeyboardViewport, useChatKeyboardVisible } from './ChatKeyboardViewport.js'
import { bindWebEscapeClose, dismissKeyboard, subscribeToDrawerHardwareBack } from './chatPlatformAdapter.js'
import { uncoveredBottomInset } from './chatKeyboardInset.js'

const metrics = pickTokens('light')

const PROMPT_MAX_CHARS = 1000
const PROMPT_WARN_CHARS = 900
const PROMPT_MAX_UTF16_UNITS = PROMPT_MAX_CHARS * 2
const BACKGROUND_OPACITY_MIN = 0
const BACKGROUND_OPACITY_MAX = 100
export const DEFAULT_BACKGROUND_OPACITY = 20
const BACKGROUND_BLUR_MIN = 0
const BACKGROUND_BLUR_MAX = 20
export const DEFAULT_BACKGROUND_BLUR = 0

export const CHAT_BACKGROUND_STYLE_KEYS = ['default', 'mountain', 'sunset', 'forest', 'aurora'] as const
export type ChatBackgroundStyleKey = (typeof CHAT_BACKGROUND_STYLE_KEYS)[number] | 'custom'

const SHEET_PAGE = Object.freeze({ list: 'list', prompt: 'prompt', background: 'background' } as const)
type SheetPage = (typeof SHEET_PAGE)[keyof typeof SHEET_PAGE]

const PANEL_MAX_WIDTH = 560
const PANEL_TOP_GUTTER = 28

export interface ChatBackgroundGridPlan<T extends string> {
  readonly rows: ReadonlyArray<ReadonlyArray<T>>
  readonly gap: number
  readonly artHeight: number
}

/**
 * 响应式背景卡片网格排布（纯 Flex 等分行，彻底杜绝固定像素宽度 + flexWrap 在不同 DPI 下由边框/亚像素舍入引发的单列塌缩与右侧留白）：
 *  - 折叠屏展开 / 平板 / 横屏宽视口（contentWidth >= 456）：单行 5 等分并排铺满；
 *  - 主流直板手机全尺寸（296 <= contentWidth < 456，对应 324dp~495dp 屏宽）：3 + 2 对称 Bento 双行满宽排布，左右严丝合缝零空缺；
 *  - 超窄分屏小窗（contentWidth < 296）：2 + 2 + 1 满宽自适应排布，保障标签清晰不截断。
 */
export function planChatBackgroundGridRows<T extends string>(
  keys: readonly T[],
  contentWidth: number,
): ChatBackgroundGridPlan<T> {
  if (contentWidth >= 456) {
    return { rows: [keys], gap: 10, artHeight: 60 }
  }
  if (contentWidth < 296) {
    const rows: T[][] = []
    for (let i = 0; i < keys.length; i += 2) {
      rows.push(keys.slice(i, i + 2))
    }
    return { rows, gap: 8, artHeight: 52 }
  }
  const compact = contentWidth < 336
  return {
    rows: [keys.slice(0, 3), keys.slice(3)],
    gap: compact ? 8 : 10,
    artHeight: compact ? 54 : 58,
  }
}
const PANEL_BOTTOM_INSET_MIN = 12
const SLIDER_THUMB = 22
const SLIDER_TRACK = 4
const SLIDER_HEIGHT = 40

export { CHAT_SETTINGS_IDS, chatBackgroundStyleTestId }

const LABELS = {
  zh: {
    sheetTitle: '聊天设置',
    close: '关闭',
    back: '返回',
    chatSettingsPrompt: '自定义提示词',
    chatSettingsPromptSubtitle: '设置人物、世界观及创作规则',
    chatSettingsBackground: '聊天背景',
    chatSettingsBackgroundSubtitle: '自定义当前会话的背景样式',
    chatSettingsBackgroundNeedsSession: '发出第一条消息后可用',
    chatSettingsScope: '设置仅对当前聊天生效',
    promptTitle: '自定义提示词',
    promptDescription: '在这里设置人物、世界观、创作规则或其他要求。',
    promptPlaceholder: '请输入你的自定义提示词……',
    promptScope: '仅对当前聊天生效，AI 不会改动。',
    promptTooLong: '当前内容超过 {max} 字，请删减后保存。',
    promptSaved: '已保存',
    personaSave: '保存',
    personaDiscard: '不保存',
    personaSaveFailed: '保存失败，请重试。',
    chatBackgroundPageTitle: '聊天背景',
    chatBackgroundPreview: '背景预览',
    chatBackgroundPreviewEmpty: '未设置背景（跟随设置里的默认背景）',
    chatBackgroundChoose: '选择背景',
    chatBackgroundStyleDefault: '默认',
    chatBackgroundStyleMountain: '远山',
    chatBackgroundStyleSunset: '渐变',
    chatBackgroundStyleForest: '森林',
    chatBackgroundStyleAurora: '流光',
    chatBackgroundStyleCustom: '自定义',
    chatBackgroundUpload: '上传自定义图片',
    chatBackgroundUploadHint: '只保存在本机，最长边压缩到 1600px',
    chatBackgroundFade: '背景淡化',
    chatBackgroundBlur: '背景模糊',
    chatBackgroundReset: '恢复默认',
    chatBackgroundSave: '保存设置',
    contentCaveat: '内容由 AI 生成，请仔细甄别',
  },
  en: {
    sheetTitle: 'Chat settings',
    close: 'Close',
    back: 'Back',
    chatSettingsPrompt: 'Custom prompt',
    chatSettingsPromptSubtitle: 'Set the persona, world view and writing rules',
    chatSettingsBackground: 'Chat background',
    chatSettingsBackgroundSubtitle: 'Customise this conversation’s background',
    chatSettingsBackgroundNeedsSession: 'Available after the first message',
    chatSettingsScope: 'Settings apply to this chat only',
    promptTitle: 'Custom prompt',
    promptDescription: 'Set the persona, world view, writing rules or any other requirement here.',
    promptPlaceholder: 'Enter your custom prompt…',
    promptScope: 'Applies to this chat only; the AI never edits it.',
    promptTooLong: 'Content exceeds {max} characters. Trim it before saving.',
    promptSaved: 'Saved',
    personaSave: 'Save',
    personaDiscard: 'Discard',
    personaSaveFailed: 'Save failed. Please retry.',
    chatBackgroundPageTitle: 'Chat background',
    chatBackgroundPreview: 'Background preview',
    chatBackgroundPreviewEmpty: 'No background set (follows the default in settings)',
    chatBackgroundChoose: 'Choose a background',
    chatBackgroundStyleDefault: 'Default',
    chatBackgroundStyleMountain: 'Mountain',
    chatBackgroundStyleSunset: 'Gradient',
    chatBackgroundStyleForest: 'Forest',
    chatBackgroundStyleAurora: 'Aurora',
    chatBackgroundStyleCustom: 'Custom',
    chatBackgroundUpload: 'Upload a custom image',
    chatBackgroundUploadHint: 'Stored on this device only; longest edge compressed to 1600px',
    chatBackgroundFade: 'Background fade',
    chatBackgroundBlur: 'Background blur',
    chatBackgroundReset: 'Reset to default',
    chatBackgroundSave: 'Save settings',
    contentCaveat: 'AI-generated content. Please verify before relying on it.',
  },
} as const

type ChatSettingsLabels = { readonly [K in keyof typeof LABELS.zh]: string }

const useChatSettingsLabels = (): ChatSettingsLabels =>
  useSettings((state) => state.locale) === 'zh-CN' ? LABELS.zh : LABELS.en

const backgroundStyleLabel = (style: ChatBackgroundStyleKey, labels: ChatSettingsLabels): string => {
  switch (style) {
    case 'mountain': return labels.chatBackgroundStyleMountain
    case 'sunset': return labels.chatBackgroundStyleSunset
    case 'forest': return labels.chatBackgroundStyleForest
    case 'aurora': return labels.chatBackgroundStyleAurora
    case 'custom': return labels.chatBackgroundStyleCustom
    default: return labels.chatBackgroundStyleDefault
  }
}

export interface ChatSettingsPromptState {
  readonly draft: string
  readonly saved: string
  readonly busy?: boolean
  readonly failed?: boolean
  readonly onChange: (next: string) => void
  readonly onSave?: () => void
  readonly onCancel?: () => void
}

export interface ChatSettingsBackgroundState {
  readonly style: ChatBackgroundStyleKey
  readonly opacity: number
  readonly blur: number
  readonly imageUri: string | null
  readonly busy?: boolean
  readonly status?: string | null
  readonly statusError?: boolean
  readonly onSelectStyle: (style: ChatBackgroundStyleKey) => void
  readonly onOpacityChange: (value: number) => void
  readonly onBlurChange: (value: number) => void
  readonly onUpload?: () => void
  readonly onSave?: () => void | Promise<boolean>
  readonly onReset?: () => void | Promise<boolean>
  readonly onDiscard?: () => void
  readonly failed?: boolean
}

export interface ChatSettingsSheetProps {
  readonly visible: boolean
  readonly hasSession: boolean
  readonly onClose: () => void
  readonly bottomInset?: number
  readonly prompt: ChatSettingsPromptState
  readonly background: ChatSettingsBackgroundState
}

function SheetButton(props: {
  readonly testID: string
  readonly label: string
  readonly tone: 'cancel' | 'primary'
  readonly height: number
  readonly minWidth: number
  readonly disabled: boolean
  readonly onPress: () => void
}) {
  const tokens = useTokens()
  const isLiquidGlass = useUiTheme() === 'liquid-glass'
  const isDark = tokens.scheme === 'dark'
  const isPrimary = props.tone === 'primary'
  const sheen = useGlassControlSheen(isDark, isPrimary ? 'tinted' : 'clear')
  return (
    <Pressable
      testID={props.testID}
      accessibilityRole="button"
      accessibilityLabel={props.label}
      accessibilityState={{ disabled: props.disabled }}
      disabled={props.disabled}
      hitSlop={tokens.control.hitSlop}
      onPress={props.onPress}
      style={({ pressed }) => [
        styles.sheetButton,
        {
          height: props.height,
          minWidth: props.minWidth,
          paddingHorizontal: tokens.space.tight + 2,
          borderRadius: tokens.radius.pill,
          overflow: 'hidden',
          backgroundColor: isLiquidGlass
            ? isPrimary
              ? (pressed ? (isDark ? 'rgba(255, 255, 255, 0.22)' : 'rgba(0, 0, 0, 0.132)') : (isDark ? 'rgba(255, 255, 255, 0.155)' : 'rgba(0, 0, 0, 0.086)'))
              : (pressed ? (isDark ? 'rgba(255, 255, 255, 0.13)' : 'rgba(0, 0, 0, 0.082)') : (isDark ? 'rgba(255, 255, 255, 0.075)' : 'rgba(0, 0, 0, 0.045)'))
            : isPrimary
              ? (pressed ? tokens.color.primaryHover : tokens.color.accent)
              : (pressed ? tokens.color.interactiveHover : tokens.color.bgElevated),
          ...(isLiquidGlass
            ? liquidGlassRimStyle(isDark, isPrimary ? 'active' : 'control')
            : { borderColor: isPrimary ? 'transparent' : tokens.color.border }),
          opacity: props.disabled ? 0.45 : 1,
          transform: [{ scale: pressed && !props.disabled ? 0.96 : 1 }],
        },
      ]}
    >
      {isLiquidGlass ? sheen : null}
      <Text numberOfLines={1} style={[isPrimary ? tokens.type.uiStrong : tokens.type.ui, { color: isLiquidGlass ? tokens.color.text : (isPrimary ? tokens.color.onAccent : tokens.color.text) }]}>
        {props.label}
      </Text>
    </Pressable>
  )
}

/** 复刻 liquidglass.onemorethink.dev/docs/slider (RangeSlider.tsx + physics.ts: PRESS omega=16, zeta=0.6) */
const SHEET_TRACK_H = 10
const SHEET_LENS_W = 62
const SHEET_LENS_H = 34
const SHEET_REST_W = 36
const SHEET_REST_H = 21
const SHEET_REST_SX = SHEET_REST_W / SHEET_LENS_W
const SHEET_REST_SY = SHEET_REST_H / SHEET_LENS_H
const SHEET_PRESS_SPRING = { stiffness: 256, damping: 19.2, mass: 1 } as const
const SHEET_FOLLOW_SPRING = { stiffness: 460, damping: 32, mass: 0.7 } as const
const SHEET_SNAP_SPRING = { stiffness: 360, damping: 28, mass: 0.8 } as const

function SettingsSlider(props: {
  readonly testID: string
  readonly label: string
  readonly valueText: string
  readonly labelStyle: object
  readonly valueStyle: object
  readonly min: number
  readonly max: number
  readonly value: number
  readonly disabled: boolean
  readonly onChange: (value: number) => void
  readonly onTouchActiveChange?: (active: boolean) => void
}) {
  const tokens = useTokens()
  const isLiquidGlass = useUiTheme() === 'liquid-glass'
  const isDark = tokens.scheme === 'dark'
  const domHost = isDomHost()
  const reducedMotion = useReducedMotion() === true
  const ratio = props.max === props.min ? 0 : Math.min(1, Math.max(0, (props.value - props.min) / (props.max - props.min)))

  const trackRef = useRef<ComponentRef<typeof View> | null>(null)
  const isDraggingRef = useRef(false)
  const lastEmittedRef = useRef(props.value)
  const lastEmitAtMsRef = useRef(0)
  const propsRef = useRef(props)

  useEffect(() => {
    propsRef.current = props
    if (!isDraggingRef.current) {
      lastEmittedRef.current = props.value
    }
  }, [props])

  const trackWidthSV = useSharedValue(0)
  const ratioSV = useSharedValue(ratio)
  const pressSV = useSharedValue(0)
  const stretchSV = useSharedValue(0)
  const draggingSV = useSharedValue(0)
  const grabOffsetSV = useSharedValue(0)
  const reducedMotionSV = useSharedValue(reducedMotion ? 1 : 0)

  useEffect(() => {
    reducedMotionSV.value = reducedMotion ? 1 : 0
  }, [reducedMotion, reducedMotionSV])

  useEffect(() => {
    if (!isDraggingRef.current) {
      ratioSV.value = reducedMotion ? ratio : withSpring(ratio, SHEET_SNAP_SPRING)
    }
  }, [ratio, ratioSV, reducedMotion])

  const emitRatio = useCallback((nextRatio: number, immediateFlush = true) => {
    const { min, max, onChange } = propsRef.current
    const clamped = Math.min(1, Math.max(0, nextRatio))
    const nextVal = Math.round(min + clamped * (max - min))
    if (nextVal === lastEmittedRef.current) return
    if (!immediateFlush) {
      const now = Date.now()
      if (now - lastEmitAtMsRef.current < 24) return
      lastEmitAtMsRef.current = now
    } else {
      lastEmitAtMsRef.current = Date.now()
    }
    lastEmittedRef.current = nextVal
    onChange(nextVal)
  }, [])

  const notifyDragStart = useCallback(() => {
    isDraggingRef.current = true
    propsRef.current.onTouchActiveChange?.(true)
  }, [])

  const finishDragFromUI = useCallback(
    (finalRatio: number) => {
      isDraggingRef.current = false
      propsRef.current.onTouchActiveChange?.(false)
      emitRatio(finalRatio, true)
    },
    [emitRatio],
  )

  const commitTapFromUI = useCallback(
    (targetRatio: number) => {
      isDraggingRef.current = false
      propsRef.current.onTouchActiveChange?.(false)
      emitRatio(targetRatio, true)
    },
    [emitRatio],
  )

  const restHalfWidth = isLiquidGlass ? SHEET_REST_W / 2 : SLIDER_THUMB / 2

  const sliderGesture = useMemo(() => {
    const pan = Gesture.Pan()
      .enabled(!props.disabled)
      .minPointers(1)
      .maxPointers(1)
      .activeOffsetX([-3, 3])
      .failOffsetY([-10, 10])
      .onBegin((e) => {
        'worklet'
        const w = trackWidthSV.value
        if (w <= 0) return
        const span = Math.max(1, w - 2 * restHalfWidth)
        const cx = restHalfWidth + ratioSV.value * span
        if (Math.abs(e.x - cx) <= 28) {
          grabOffsetSV.value = e.x - cx
          pressSV.value = reducedMotionSV.value ? 1 : withSpring(1, SHEET_PRESS_SPRING)
        } else {
          grabOffsetSV.value = 0
        }
      })
      .onStart((e) => {
        'worklet'
        draggingSV.value = 1
        pressSV.value = reducedMotionSV.value ? 1 : withSpring(1, SHEET_PRESS_SPRING)
        runOnJS(notifyDragStart)()
        const w = trackWidthSV.value
        if (w <= 0) return
        const span = Math.max(1, w - 2 * restHalfWidth)
        const next = Math.min(1, Math.max(0, (e.x - grabOffsetSV.value - restHalfWidth) / span))
        ratioSV.value = next
        runOnJS(emitRatio)(next, false)
      })
      .onUpdate((e) => {
        'worklet'
        const w = trackWidthSV.value
        if (w <= 0) return
        const span = Math.max(1, w - 2 * restHalfWidth)
        const next = Math.min(1, Math.max(0, (e.x - grabOffsetSV.value - restHalfWidth) / span))
        ratioSV.value = next
        if (!reducedMotionSV.value) {
          stretchSV.value = Math.min(0.075, Math.abs(e.velocityX) * 0.000045)
        }
        runOnJS(emitRatio)(next, false)
      })
      .onFinalize(() => {
        'worklet'
        const wasDragging = draggingSV.value === 1
        draggingSV.value = 0
        grabOffsetSV.value = 0
        const immediate = reducedMotionSV.value === 1
        pressSV.value = immediate ? 0 : withSpring(0, SHEET_PRESS_SPRING)
        stretchSV.value = immediate ? 0 : withSpring(0, SHEET_PRESS_SPRING)
        if (wasDragging) {
          runOnJS(finishDragFromUI)(ratioSV.value)
        }
      })

    const tap = Gesture.Tap()
      .enabled(!props.disabled)
      .maxDuration(350)
      .maxDistance(10)
      .onEnd((e, success) => {
        'worklet'
        const immediate = reducedMotionSV.value === 1
        pressSV.value = immediate ? 0 : withSpring(0, SHEET_PRESS_SPRING)
        stretchSV.value = immediate ? 0 : withSpring(0, SHEET_PRESS_SPRING)
        if (!success) return
        const w = trackWidthSV.value
        if (w <= 0) return
        const span = Math.max(1, w - 2 * restHalfWidth)
        const target = Math.min(1, Math.max(0, (e.x - restHalfWidth) / span))
        ratioSV.value = immediate ? target : withSpring(target, SHEET_FOLLOW_SPRING)
        runOnJS(commitTapFromUI)(target)
      })

    return Gesture.Exclusive(pan, tap)
  }, [
    commitTapFromUI,
    draggingSV,
    emitRatio,
    finishDragFromUI,
    grabOffsetSV,
    notifyDragStart,
    pressSV,
    props.disabled,
    ratioSV,
    reducedMotionSV,
    restHalfWidth,
    stretchSV,
    trackWidthSV,
  ])

  const trackAnimStyle = useAnimatedStyle(() => {
    'worklet'
    return { transform: [{ scaleY: 1 + 0.14 * pressSV.value }] }
  }, [pressSV])

  const fillAnimStyle = useAnimatedStyle(() => {
    'worklet'
    const w = trackWidthSV.value
    const r = ratioSV.value
    if (w <= 0 || r <= 0.001) {
      return { opacity: 0, transform: [{ translateX: -9999 }] }
    }
    const pc = pressSV.value < 0 ? 0 : pressSV.value > 1 ? 1 : pressSV.value
    const restHalf = isLiquidGlass ? SHEET_REST_W / 2 : SLIDER_THUMB / 2
    const heldHalf = isLiquidGlass ? SHEET_LENS_W / 2 : SLIDER_THUMB / 2
    const lensHx = restHalf + (heldHalf - restHalf) * pc
    const inset = isLiquidGlass ? lensHx * (1 - 0.44 * pc) : restHalf
    const cx = inset + r * Math.max(0, w - 2 * inset)
    const minCap = isLiquidGlass ? SHEET_TRACK_H : SLIDER_TRACK
    const fillEnd = Math.min(w, Math.max(minCap, cx + r * r * (w - cx) * pc))
    return { opacity: 1, transform: [{ translateX: fillEnd - w }] }
  }, [isLiquidGlass, pressSV, ratioSV, trackWidthSV])

  const glassThumbStyle = useAnimatedStyle(() => {
    'worklet'
    const w = trackWidthSV.value
    const r = ratioSV.value
    const p = pressSV.value
    const pc = p < 0 ? 0 : p > 1 ? 1 : p
    const s = stretchSV.value
    const lensHx = SHEET_REST_W / 2 + (SHEET_LENS_W / 2 - SHEET_REST_W / 2) * pc
    const inset = lensHx * (1 - 0.44 * pc)
    const cx = w <= 0 ? 0 : inset + r * Math.max(0, w - 2 * inset)
    const sx = (SHEET_REST_SX + (1 - SHEET_REST_SX) * p) * (1 + s)
    const sy = (SHEET_REST_SY + (1 - SHEET_REST_SY) * p) * (1 - s * 0.45)
    return {
      opacity: w <= 0 ? 0 : 1,
      transform: [{ translateX: cx - SHEET_LENS_W / 2 }, { scaleX: sx }, { scaleY: sy }],
    }
  }, [pressSV, ratioSV, stretchSV, trackWidthSV])

  const frostStyle = useAnimatedStyle(() => {
    'worklet'
    // restFrost = 1: 常态平坦珍珠白胶囊，按住时褪去白霜化为清透折射玻璃透镜，直视下方轨道与进度条
    return { opacity: Math.max(0, 1 - 0.98 * pressSV.value) }
  }, [pressSV])

  const lensOpticsStyle = useAnimatedStyle(() => {
    'worklet'
    return { opacity: Math.min(1, Math.max(0, pressSV.value)) }
  }, [pressSV])

  const classicThumbStyle = useAnimatedStyle(() => {
    'worklet'
    const w = trackWidthSV.value
    const half = SLIDER_THUMB / 2
    const cx = w <= 0 ? 0 : half + ratioSV.value * Math.max(0, w - SLIDER_THUMB)
    return {
      opacity: w <= 0 ? 0 : 1,
      transform: [{ translateX: cx - half }],
    }
  }, [ratioSV, trackWidthSV])

  const onLayout = (event: LayoutChangeEvent): void => {
    const w = event.nativeEvent.layout.width
    if (w > 0) {
      trackWidthSV.value = w
    }
  }
  const step = (delta: number): void => props.onChange(Math.min(Math.max(props.value + delta, props.min), props.max))
  return (
    <View style={styles.slider}>
      <View style={styles.sliderHead}>
        <Text style={[props.labelStyle, { color: tokens.color.text }]} numberOfLines={1}>{props.label}</Text>
        <Text style={[props.valueStyle, { color: tokens.color.textMuted }]}>{props.valueText}</Text>
      </View>
      <GestureDetector gesture={sliderGesture}>
        <View
          ref={trackRef}
          collapsable={false}
          testID={props.testID}
          accessible
          accessibilityRole="adjustable"
          accessibilityLabel={props.label}
          accessibilityValue={{ min: props.min, max: props.max, now: props.value, text: props.valueText }}
          accessibilityActions={[{ name: 'increment' }, { name: 'decrement' }]}
          accessibilityState={{ disabled: props.disabled }}
          onAccessibilityAction={(event) => {
            if (event.nativeEvent.actionName === 'increment') step(1)
            else if (event.nativeEvent.actionName === 'decrement') step(-1)
          }}
          onLayout={onLayout}
          style={[styles.sliderTouch, props.disabled ? styles.disabled : null]}
        >
          <Reanimated.View
            pointerEvents="none"
            style={[
              styles.sliderTrack,
              {
                height: isLiquidGlass ? SHEET_TRACK_H : SLIDER_TRACK,
                borderRadius: isLiquidGlass ? SHEET_TRACK_H / 2 : 2,
                overflow: 'hidden',
                backgroundColor: isLiquidGlass
                  ? (isDark ? 'rgba(255, 255, 255, 0.13)' : 'rgba(0, 0, 0, 0.08)')
                  : tokens.glass.surface.recessedTrackBg,
              },
              isLiquidGlass ? trackAnimStyle : null,
            ]}
          >
            <Reanimated.View
              pointerEvents="none"
              style={[
                {
                  position: 'absolute',
                  left: 0,
                  right: 0,
                  top: 0,
                  bottom: 0,
                  borderRadius: 999,
                  backgroundColor: isLiquidGlass
                    ? (isDark ? 'rgba(255, 255, 255, 0.74)' : 'rgba(24, 24, 27, 0.62)')
                    : tokens.color.accent,
                },
                fillAnimStyle,
              ]}
            />
          </Reanimated.View>
          {isLiquidGlass ? (
            <Reanimated.View
              pointerEvents="none"
              style={[
                {
                  position: 'absolute',
                  left: 0,
                  top: (SLIDER_HEIGHT - SHEET_LENS_H) / 2,
                  width: SHEET_LENS_W,
                  height: SHEET_LENS_H,
                  borderRadius: SHEET_LENS_H / 2,
                  overflow: 'hidden',
                  backgroundColor: isDark ? 'rgba(255, 255, 255, 0.045)' : 'rgba(255, 255, 255, 0.16)',
                  borderWidth: 1.15,
                  borderColor: isDark ? 'rgba(255, 255, 255, 0.46)' : 'rgba(0, 0, 0, 0.10)',
                  boxShadow: domHost
                    ? (isDark
                        ? `0 6px 16px rgba(0, 0, 0, 0.36), ${liquidGlassInsetRimShadow(true, 'active')}`
                        : `0 4px 12px rgba(0, 0, 0, 0.12), ${liquidGlassInsetRimShadow(false, 'active')}`)
                    : liquidGlassInsetRimShadow(isDark, 'active'),
                },
                domHost
                  ? ({
                      backdropFilter: 'blur(1.5px) saturate(140%)',
                      WebkitBackdropFilter: 'blur(1.5px) saturate(140%)',
                    } as const)
                  : null,
                glassThumbStyle,
              ]}
            >
              {/* 按住展开时显现的透镜边缘高光弧与底部焦散反光（中心清透无遮挡，真实透出底层轨道与进度胶囊） */}
              <Reanimated.View pointerEvents="none" style={[StyleSheet.absoluteFill, lensOpticsStyle]}>
                <View
                  style={{
                    position: 'absolute',
                    top: 2,
                    left: 9,
                    right: 9,
                    height: 5,
                    borderRadius: 999,
                    backgroundColor: isDark ? 'rgba(255, 255, 255, 0.28)' : 'rgba(255, 255, 255, 0.78)',
                  }}
                />
                <View
                  style={{
                    position: 'absolute',
                    bottom: 2,
                    left: 11,
                    right: 11,
                    height: 3,
                    borderRadius: 999,
                    backgroundColor: isDark ? 'rgba(255, 255, 255, 0.16)' : 'rgba(255, 255, 255, 0.56)',
                  }}
                />
              </Reanimated.View>
              {/* 常态平坦珍珠白胶囊（RangeSlider restFrost = 1: 无多余内横带阴影，干净纯粹） */}
              <Reanimated.View
                pointerEvents="none"
                style={[
                  StyleSheet.absoluteFill,
                  {
                    borderRadius: SHEET_LENS_H / 2,
                    backgroundColor: isDark ? '#F4F5F7' : '#FFFFFF',
                  },
                  frostStyle,
                ]}
              />
            </Reanimated.View>
          ) : (
            <Reanimated.View
              pointerEvents="none"
              style={[
                styles.sliderThumb,
                {
                  left: 0,
                  backgroundColor: isDark ? '#eef4ff' : '#ffffff',
                  borderColor: isDark ? 'rgba(156, 192, 255, 0.7)' : 'rgba(57, 100, 254, 0.28)',
                  shadowColor: tokens.color.accent,
                },
                classicThumbStyle,
              ]}
            />
          )}
        </View>
      </GestureDetector>
    </View>
  )
}

function InfoDot(props: { readonly color: string }) {
  return (
    <View style={styles.infoDotBox}>
      <View style={[styles.infoDot, { borderColor: props.color }]}>
        <View style={[styles.infoDotBar, { backgroundColor: props.color }]} />
        <View style={[styles.infoDotTip, { backgroundColor: props.color }]} />
      </View>
    </View>
  )
}

function TileCheckBadge() {
  const tokens = useTokens()
  return (
    <View style={[styles.tileCheck, { backgroundColor: '#ffffff', shadowColor: tokens.palette.bluish1000 }]}>
      <IconCheckOutline16 size={14} color="#18181b" />
    </View>
  )
}

export function ChatSettingsSheet(props: ChatSettingsSheetProps): ReactNode {
  const I18N = useChatSettingsLabels()
  const tokens = useTokens()
  const isLiquidGlass = useUiTheme() === 'liquid-glass'
  const sheetAmbient = useGlassAmbientBackdrop(tokens.scheme === 'dark')
  const { width: windowWidth, height: windowHeight } = useWindowDimensions()
  const narrow = windowWidth <= 360
  const panelWidth = Math.min(windowWidth, PANEL_MAX_WIDTH)
  const bodyPadding = windowWidth < 340 ? 12 : windowWidth <= 384 ? tokens.space.md : tokens.space.lg
  const horizontalBorder = isLiquidGlass ? 2 : 0
  const estimatedContentWidth = Math.max(220, panelWidth - bodyPadding * 2 - horizontalBorder)
  const [measuredSectionWidth, setMeasuredSectionWidth] = useState(0)
  const effectiveContentWidth =
    measuredSectionWidth > 0 && Math.abs(measuredSectionWidth - estimatedContentWidth) <= 32
      ? measuredSectionWidth
      : estimatedContentWidth
  const gridPlan = useMemo(
    () => planChatBackgroundGridRows(CHAT_BACKGROUND_STYLE_KEYS, effectiveContentWidth),
    [effectiveContentWidth],
  )
  const previewHeight = windowHeight > 0 && windowHeight < 700 ? 108 : 124

  const keyboardOpen = useChatKeyboardVisible()
  const panelBottomPadding = PANEL_BOTTOM_INSET_MIN + uncoveredBottomInset(keyboardOpen, props.bottomInset ?? 0)

  const reducedMotion = useReducedMotion() === true
  const progress = useRef(new Animated.Value(0)).current
  const [mounted, setMounted] = useState(props.visible)
  useGlassRouteBackdropEffect(props.visible)
  const drawerMs = tokens.motion.drawerMs
  const dialogExitMs = tokens.motion.dialogExitMs
  const drawerEase = tokens.motion.easeDrawerBezier
  useEffect(() => {
    const easing = Easing.bezier(drawerEase[0], drawerEase[1], drawerEase[2], drawerEase[3])
    if (props.visible) {
      if (!mounted) { setMounted(true); return }
      const animation = Animated.timing(progress, {
        toValue: 1,
        duration: reducedMotion ? tokens.motion.reducedMs : drawerMs,
        easing,
        useNativeDriver: true,
        isInteraction: false,
      })
      animation.start()
      return () => animation.stop()
    }
    if (!mounted) return
    const animation = Animated.timing(progress, {
      toValue: 0,
      duration: reducedMotion ? tokens.motion.reducedMs : dialogExitMs,
      easing,
      useNativeDriver: true,
      isInteraction: false,
    })
    animation.start(({ finished }) => { if (finished) setMounted(false) })
    return () => animation.stop()
  }, [props.visible, mounted, progress, drawerMs, dialogExitMs, drawerEase, reducedMotion, tokens.motion.reducedMs])

  const dragY = useRef(new Animated.Value(0)).current
  const scrollOffsetYRef = useRef(0)
  const scrollViewportHRef = useRef(0)
  const scrollContentHRef = useRef(0)
  const scrollOverflowsRef = useRef(false)
  const startedInHeaderRef = useRef(false)
  const startedInInteractiveControlRef = useRef(false)
  const [promptInputTouching, setPromptInputTouching] = useState(false)
  useEffect(() => {
    if (props.visible) {
      dragY.setValue(0)
      scrollOffsetYRef.current = 0
      startedInHeaderRef.current = false
      startedInInteractiveControlRef.current = false
      setPromptInputTouching(false)
    }
  }, [dragY, props.visible])

  const panelMotion = {
    opacity: progress,
    transform: [
      { translateY: Animated.add(progress.interpolate({ inputRange: [0, 1], outputRange: [42, 0] }), dragY) },
      { scale: progress.interpolate({ inputRange: [0, 1], outputRange: [0.985, 1] }) },
    ],
  }

  const [page, setPage] = useState<SheetPage>(SHEET_PAGE.list)
  const pageRef = useRef<SheetPage>(page)
  pageRef.current = page
  useEffect(() => {
    startedInInteractiveControlRef.current = false
    setPromptInputTouching(false)
    scrollOffsetYRef.current = 0
    scrollViewportHRef.current = 0
    scrollContentHRef.current = 0
    scrollOverflowsRef.current = page === SHEET_PAGE.background
    if (!props.visible) setPage(SHEET_PAGE.list)
  }, [page, props.visible])

  const promptText = props.prompt.draft.trim()
  const promptCount = [...promptText].length
  const promptOversized = promptCount > PROMPT_MAX_CHARS
  const promptWarn = !promptOversized && promptCount >= PROMPT_WARN_CHARS
  const promptDirty = promptText !== props.prompt.saved.trim()
  const promptBusy = props.prompt.busy === true
  const promptCanSave = promptDirty && !promptBusy && !promptOversized && props.prompt.onSave !== undefined
  const [cardFocused, setCardFocused] = useState(false)

  const background = props.background
  const backgroundBusy = background.busy === true
  const backgroundEnabled = props.hasSession && !backgroundBusy
  const hasImage = background.imageUri !== null
  const previewPreset = isPresetBackgroundStyle(background.style)
  const previewHasLayer = (background.style === 'custom' && hasImage) || previewPreset
  const previewMaskOpacity = Math.round((1 - background.opacity / 100) * 1000) / 1000
  const previewCaption = previewHasLayer || background.style !== 'default'
    ? backgroundStyleLabel(background.style, I18N)
    : I18N.chatBackgroundPreviewEmpty

  const close = (): void => {
    if (promptBusy || backgroundBusy) return
    dismissKeyboard()
    if (page === SHEET_PAGE.background) background.onDiscard?.()
    props.onClose()
  }
  const closeRef = useRef(close)
  closeRef.current = close
  const busyRef = useRef(promptBusy || backgroundBusy)
  busyRef.current = promptBusy || backgroundBusy

  const sheetPanResponder = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => false,
        onMoveShouldSetPanResponderCapture: (_evt, gs) => {
          if (busyRef.current || startedInInteractiveControlRef.current) return false
          if (pageRef.current === SHEET_PAGE.prompt && !startedInHeaderRef.current) return false
          if (gs.dy <= 8 || gs.dy <= Math.abs(gs.dx) * 1.32) return false
          return startedInHeaderRef.current || !scrollOverflowsRef.current
        },
        onPanResponderGrant: () => {
          dragY.stopAnimation()
        },
        onPanResponderMove: (_evt, gs) => {
          dragY.setValue(gs.dy >= 0 ? gs.dy : -Math.min(12, Math.sqrt(-gs.dy) * 1.8))
        },
        onPanResponderRelease: (_evt, gs) => {
          if (gs.dy > 84 || (gs.dy > 26 && gs.vy > 0.65)) {
            Animated.timing(dragY, {
              toValue: 560,
              duration: 180,
              easing: Easing.bezier(0.32, 0, 0.67, 0),
              useNativeDriver: true,
            }).start(({ finished }) => {
              if (finished) closeRef.current()
            })
          } else {
            Animated.spring(dragY, {
              toValue: 0,
              damping: 26,
              stiffness: 290,
              mass: 0.82,
              useNativeDriver: true,
            }).start()
          }
        },
        onPanResponderTerminate: () => {
          Animated.spring(dragY, {
            toValue: 0,
            damping: 26,
            stiffness: 290,
            mass: 0.82,
            useNativeDriver: true,
          }).start()
        },
      }),
    [dragY],
  )

  const back = (): void => {
    if (promptBusy || backgroundBusy) return
    dismissKeyboard()
    if (page === SHEET_PAGE.background) background.onDiscard?.()
    setPage(SHEET_PAGE.list)
  }

  const hardwareBackRef = useRef<() => void>(() => {})
  hardwareBackRef.current = () => {
    if (pageRef.current === SHEET_PAGE.list) {
      close()
    } else {
      back()
    }
  }
  useEffect(() => {
    if (!props.visible) return
    const onBack = () => hardwareBackRef.current()
    const unsubNative = subscribeToDrawerHardwareBack(onBack)
    const unsubWeb = bindWebEscapeClose(true, onBack)
    return () => {
      unsubNative?.()
      unsubWeb?.()
    }
  }, [props.visible])

  const runBackgroundAction = (action: (() => void | Promise<boolean>) | undefined): void => {
    if (action === undefined) return
    void Promise.resolve(action()).then((ok) => {
      if (ok === true) setPage(SHEET_PAGE.list)
    })
  }

  const isDark = tokens.scheme === 'dark'
  const orbStyle = isLiquidGlass
    ? {
        width: 34,
        height: 34,
        borderRadius: 17,
        backgroundColor: isDark ? 'rgba(38, 38, 38, 0.94)' : 'rgba(255, 255, 255, 0.96)',
        borderWidth: isDark ? 1 : StyleSheet.hairlineWidth,
        borderColor: isDark ? 'rgba(255, 255, 255, 0.14)' : 'rgba(0, 0, 0, 0.04)',
      }
    : null
  if (!mounted && !props.visible) return null

  return (
    <View
      testID={CHAT_SETTINGS_IDS.sheet}
      accessibilityViewIsModal={props.visible}
      accessibilityElementsHidden={!props.visible}
      importantForAccessibility={props.visible ? 'yes' : 'no-hide-descendants'}
      aria-hidden={!props.visible}
      style={[StyleSheet.absoluteFill, styles.overlay, styles.inWindowHost]}
      pointerEvents={props.visible ? 'auto' : 'none'}
    >
      <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, { backgroundColor: tokens.color.overlay, opacity: progress }]} />
      <Pressable
        style={StyleSheet.absoluteFill}
        accessibilityRole="button"
        accessibilityLabel={I18N.close}
        accessibilityState={{ disabled: promptBusy || backgroundBusy }}
        onPress={close}
      />
        <ChatKeyboardViewport pointerEvents="box-none" style={styles.keyboardArea}>
          <Animated.View
            {...(page === SHEET_PAGE.list ? sheetPanResponder.panHandlers : {})}
            style={[
              styles.panel,
              {
                alignSelf: 'center',
                width: '100%',
                maxWidth: PANEL_MAX_WIDTH,
                flexShrink: 1,
                paddingBottom: panelBottomPadding,
                ...(isLiquidGlass
                  ? {
                      borderTopLeftRadius: 28,
                      borderTopRightRadius: 28,
                      backgroundColor: tokens.glass.surface.tier1SheetBg,
                      borderTopWidth: 1,
                      borderLeftWidth: 1,
                      borderRightWidth: 1,
                      borderTopColor: tokens.glass.surface.borderTopHighlight,
                      borderLeftColor: tokens.glass.surface.borderTopHighlight,
                      borderRightColor: tokens.glass.surface.borderSideMuted,
                      ...elevationStyle({ color: tokens.palette.bluish1000, offsetHeight: -8, radius: 16, opacity: 0.16, elevation: 0 }),
                    }
                  : {
                      borderTopLeftRadius: 20,
                      borderTopRightRadius: 20,
                      backgroundColor: tokens.color.bgElevated,
                      borderTopWidth: 1,
                      borderTopColor: tokens.color.borderSoft,
                      ...elevationStyle({ color: tokens.palette.bluish1000, offsetHeight: -8, radius: 16, opacity: 0.16, elevation: 16 }),
                    }),
              },
              panelMotion,
            ]}
          >
            {sheetAmbient}
            <View style={styles.panelContent}>
              <View
                {...(page !== SHEET_PAGE.list ? sheetPanResponder.panHandlers : {})}
              >
              <View
                onTouchStart={() => { startedInHeaderRef.current = true }}
                onTouchEnd={() => { startedInHeaderRef.current = false }}
                onTouchCancel={() => { startedInHeaderRef.current = false }}
                style={styles.grabberHitArea}
              >
                <View style={[styles.grabber, { backgroundColor: tokens.color.textMuted }]} />
              </View>
              <View
                onTouchStart={() => { startedInHeaderRef.current = true }}
                onTouchEnd={() => { startedInHeaderRef.current = false }}
                onTouchCancel={() => { startedInHeaderRef.current = false }}
                style={[
                  styles.head,
                  page === SHEET_PAGE.list ? null : styles.headWithBack,
                  page === SHEET_PAGE.background
                    ? [
                        styles.headPage,
                        isLiquidGlass
                          ? { borderBottomWidth: 0, paddingBottom: 8 }
                          : { borderBottomColor: tokens.color.borderSoft },
                      ]
                    : null,
                ]}
              >
                <View style={styles.headLeading}>
                  {page === SHEET_PAGE.list ? null : (
                    <Pressable
                      testID={CHAT_SETTINGS_IDS.back}
                      accessibilityRole="button"
                      accessibilityLabel={I18N.back}
                      onPress={back}
                      hitSlop={tokens.control.hitSlop}
                      style={({ pressed }) => [styles.headBack, orbStyle, pressed ? { opacity: 0.78 } : (!isLiquidGlass ? { backgroundColor: 'transparent' } : null)]}
                    >
                      <IconChevronLeftOutline14 size={14} color={tokens.color.text} />
                    </Pressable>
                  )}
                  <Text style={[styles.heading, { color: tokens.color.text }, page === SHEET_PAGE.background ? styles.headingPage : null]} numberOfLines={1}>
                    {page === SHEET_PAGE.list ? I18N.sheetTitle : page === SHEET_PAGE.prompt ? I18N.promptTitle : I18N.chatBackgroundPageTitle}
                  </Text>
                </View>
                <Pressable
                  testID={CHAT_SETTINGS_IDS.close}
                  accessibilityRole="button"
                  accessibilityLabel={I18N.close}
                  onPress={close}
                  hitSlop={tokens.control.hitSlop}
                  style={({ pressed }) => [styles.headClose, orbStyle, pressed ? { opacity: 0.78 } : (!isLiquidGlass ? { backgroundColor: 'transparent' } : null)]}
                >
                  <IconCloseOutline16 size={14} color={tokens.color.text} />
                </Pressable>
              </View>
              </View>

              <ScrollView
                key={page}
                style={styles.scroll}
                overScrollMode="never"
                bounces={false}
                nestedScrollEnabled
                scrollEnabled={!promptInputTouching}
                onLayout={(e) => {
                  scrollViewportHRef.current = e.nativeEvent.layout.height
                  if (scrollViewportHRef.current > 0 && scrollContentHRef.current > 0) {
                    scrollOverflowsRef.current = scrollContentHRef.current > scrollViewportHRef.current + 2
                  }
                }}
                onContentSizeChange={(_w, h) => {
                  scrollContentHRef.current = h
                  if (scrollViewportHRef.current > 0 && scrollContentHRef.current > 0) {
                    scrollOverflowsRef.current = scrollContentHRef.current > scrollViewportHRef.current + 2
                  }
                }}
                scrollEventThrottle={32}
                onScroll={(e) => { scrollOffsetYRef.current = Math.max(0, e.nativeEvent.contentOffset.y) }}
                onTouchStart={() => { startedInHeaderRef.current = false }}
                keyboardShouldPersistTaps="handled"
              >
                {page === SHEET_PAGE.list ? (
                  <View style={[styles.list, isLiquidGlass ? { marginHorizontal: tokens.space.md, paddingHorizontal: 0, borderRadius: 20, backgroundColor: isDark ? 'rgba(255, 255, 255, 0.055)' : 'rgba(255, 255, 255, 0.90)', overflow: 'hidden', ...liquidGlassRimStyle(isDark, 'card') } : null]}>
                    <Pressable
                      testID={CHAT_SETTINGS_IDS.promptRow}
                      accessibilityRole="button"
                      accessibilityLabel={`${I18N.chatSettingsPrompt}，${I18N.chatSettingsPromptSubtitle}`}
                      onPress={() => setPage(SHEET_PAGE.prompt)}
                      style={({ pressed }) => [styles.row, { backgroundColor: pressed ? tokens.color.interactiveHover : 'transparent' }]}
                    >
                      <View style={styles.rowText}>
                        <Text style={[styles.rowLabel, { color: tokens.color.text }]} numberOfLines={1}>{I18N.chatSettingsPrompt}</Text>
                        <Text style={[styles.rowSubtitle, { color: tokens.color.textMuted }]} numberOfLines={2}>{I18N.chatSettingsPromptSubtitle}</Text>
                      </View>
                      <View style={styles.rowChevron}>
                        <IconChevronRightOutline14 size={14} color={tokens.color.textMuted} />
                      </View>
                    </Pressable>
                    <Pressable
                      testID={CHAT_SETTINGS_IDS.backgroundRow}
                      accessibilityRole="button"
                      accessibilityState={{ disabled: !props.hasSession }}
                      accessibilityLabel={`${I18N.chatSettingsBackground}，${props.hasSession ? I18N.chatSettingsBackgroundSubtitle : I18N.chatSettingsBackgroundNeedsSession}`}
                      disabled={!props.hasSession}
                      onPress={() => setPage(SHEET_PAGE.background)}
                      style={({ pressed }) => [
                        styles.row,
                        styles.rowDivided,
                        { backgroundColor: pressed ? tokens.color.interactiveHover : 'transparent', borderTopColor: tokens.color.borderSoft, opacity: props.hasSession ? 1 : 0.45 },
                      ]}
                    >
                      <View style={styles.rowText}>
                        <Text style={[styles.rowLabel, { color: tokens.color.text }]} numberOfLines={1}>{I18N.chatSettingsBackground}</Text>
                        <Text style={[styles.rowSubtitle, { color: tokens.color.textMuted }]} numberOfLines={2}>
                          {props.hasSession ? I18N.chatSettingsBackgroundSubtitle : I18N.chatSettingsBackgroundNeedsSession}
                        </Text>
                      </View>
                      <Text style={[styles.rowValue, { color: tokens.color.textMuted }]} numberOfLines={1}>{backgroundStyleLabel(background.style, I18N)}</Text>
                      <View style={styles.rowChevron}>
                        <IconChevronRightOutline14 size={14} color={tokens.color.textMuted} />
                      </View>
                    </Pressable>
                  </View>
                ) : null}

                {page === SHEET_PAGE.prompt ? (
                  <View style={styles.personaSection}>
                    <Text style={[styles.personaSubtitle, { color: tokens.color.textSecondary, paddingHorizontal: bodyPadding }]} numberOfLines={3}>
                      {I18N.promptDescription}
                    </Text>
                    <View style={[styles.personaBody, { paddingHorizontal: bodyPadding }]}>
                      <View
                        onTouchStart={() => {
                          startedInHeaderRef.current = false
                          startedInInteractiveControlRef.current = true
                          setPromptInputTouching(true)
                        }}
                        onTouchEnd={() => {
                          startedInInteractiveControlRef.current = false
                          setPromptInputTouching(false)
                        }}
                        onTouchCancel={() => {
                          startedInInteractiveControlRef.current = false
                          setPromptInputTouching(false)
                        }}
                        style={[
                          styles.card,
                          keyboardOpen && windowHeight > 0
                            ? { height: Math.max(168, Math.min(252, Math.round(windowHeight * 0.27))) }
                            : null,
                          isLiquidGlass
                            ? {
                                borderRadius: 20,
                                backgroundColor: isDark ? 'rgba(255, 255, 255, 0.058)' : 'rgba(255, 255, 255, 0.90)',
                                ...liquidGlassRimStyle(isDark, 'field', { focused: cardFocused }),
                              }
                            : {
                                borderColor: cardFocused ? tokens.color.borderStrong : tokens.color.border,
                                backgroundColor: tokens.color.inputBg,
                              },
                        ]}
                      >
                        <TextInput
                          testID={CHAT_SETTINGS_IDS.promptInput}
                          value={props.prompt.draft}
                          onChangeText={props.prompt.onChange}
                          placeholder={I18N.promptPlaceholder}
                          placeholderTextColor={tokens.color.textMuted}
                          multiline
                          scrollEnabled
                          maxLength={PROMPT_MAX_UTF16_UNITS}
                          editable={!promptBusy}
                          onFocus={() => setCardFocused(true)}
                          onBlur={() => {
                            setCardFocused(false)
                            startedInInteractiveControlRef.current = false
                            setPromptInputTouching(false)
                          }}
                          accessibilityLabel={I18N.promptTitle}
                          style={[styles.input, { color: tokens.color.text }]}
                          textAlignVertical="top"
                        />
                        <View style={styles.cardFooter}>
                          <Text
                            testID={CHAT_SETTINGS_IDS.promptCount}
                            style={[styles.count, { color: promptOversized ? tokens.color.danger : promptWarn ? tokens.palette.amber500 : tokens.color.textMuted }]}
                          >
                            {`${promptCount} / ${PROMPT_MAX_CHARS}`}
                          </Text>
                          {promptOversized ? (
                            <Text testID={CHAT_SETTINGS_IDS.promptTooLong} accessibilityRole="alert" style={[styles.tooLong, { color: tokens.color.danger }]} numberOfLines={1}>
                              {I18N.promptTooLong.replace('{max}', String(PROMPT_MAX_CHARS))}
                            </Text>
                          ) : null}
                        </View>
                      </View>
                      {props.prompt.failed === true ? (
                        <Text testID={CHAT_SETTINGS_IDS.promptFailed} accessibilityRole="alert" style={[styles.failed, { color: tokens.color.danger }]}>
                          {I18N.personaSaveFailed}
                        </Text>
                      ) : null}
                      <View style={styles.actions}>
                        <Text style={[styles.promptScope, { color: tokens.color.textMuted }]}>{I18N.promptScope}</Text>
                        <View style={styles.buttons}>
                          <SheetButton
                            testID={CHAT_SETTINGS_IDS.promptCancel}
                            label={I18N.personaDiscard}
                            tone="cancel"
                            height={tokens.control.height.l}
                            minWidth={narrow ? 72 : 84}
                            disabled={promptBusy}
                            onPress={() => { if (props.prompt.onCancel !== undefined) props.prompt.onCancel(); else close() }}
                          />
                          <SheetButton
                            testID={CHAT_SETTINGS_IDS.promptSave}
                            label={promptDirty ? I18N.personaSave : I18N.promptSaved}
                            tone="primary"
                            height={tokens.control.height.l}
                            minWidth={narrow ? 72 : 84}
                            disabled={!promptCanSave}
                            onPress={() => props.prompt.onSave?.()}
                          />
                        </View>
                      </View>
                    </View>
                  </View>
                ) : null}

                {page === SHEET_PAGE.background ? (
                  <View style={[styles.backgroundSection, { paddingHorizontal: bodyPadding }]}>
                    <View
                      testID={CHAT_SETTINGS_IDS.preview}
                      accessible
                      accessibilityRole="image"
                      accessibilityLabel={I18N.chatBackgroundPreview}
                      style={[
                        styles.preview,
                        { height: previewHeight },
                        isLiquidGlass
                          ? {
                              borderRadius: 20,
                              backgroundColor: isDark ? 'rgba(255, 255, 255, 0.055)' : 'rgba(255, 255, 255, 0.90)',
                              ...liquidGlassRimStyle(isDark, 'card'),
                            }
                          : { borderColor: tokens.color.borderSoft, backgroundColor: tokens.color.bgElevated },
                      ]}
                    >
                      {previewHasLayer && background.imageUri !== null ? (
                        <Image source={{ uri: background.imageUri }} resizeMode="cover" blurRadius={background.blur} style={StyleSheet.absoluteFill} />
                      ) : previewPreset ? (
                        <View style={[StyleSheet.absoluteFill, blurStyleOf(background.blur)]}>
                          <GradientArt
                            style={background.style}
                            width={Math.max(1, Math.round(effectiveContentWidth))}
                            height={previewHeight}
                            radius={0}
                            fillContainer
                            defaultFrom={isDark ? '#2c2c31' : '#ffffff'}
                            defaultTo={isDark ? '#1c1c20' : '#eaedf3'}
                          />
                        </View>
                      ) : (
                        <View style={[StyleSheet.absoluteFill, { backgroundColor: isDark ? 'rgba(255, 255, 255, 0.04)' : 'rgba(0, 0, 0, 0.028)' }]} />
                      )}
                      {previewHasLayer ? (
                        <View pointerEvents="none" style={[StyleSheet.absoluteFill, { backgroundColor: tokens.palette.bluish00, opacity: previewMaskOpacity }]} />
                      ) : null}
                      <View style={styles.previewText}>
                        <View style={[styles.previewBubble, { backgroundColor: tokens.color.bgElevated, shadowColor: tokens.palette.bluish1000 }]}>
                          <Text style={[styles.previewBubbleText, { color: tokens.color.text }]}>{I18N.contentCaveat}</Text>
                        </View>
                        <Text style={[styles.previewCaption, { color: tokens.color.textMuted }]} numberOfLines={1}>{previewCaption}</Text>
                      </View>
                    </View>

                    <View
                      style={styles.section}
                      onLayout={(e) => {
                        const w = Math.floor(e.nativeEvent.layout.width)
                        if (w > 0) {
                          setMeasuredSectionWidth((prev) => (prev === w ? prev : w))
                        }
                      }}
                    >
                      <Text style={[styles.sectionTitle, { color: tokens.color.text }]}>{I18N.chatBackgroundChoose}</Text>
                      <View style={[styles.grid, { gap: gridPlan.gap }]}>
                        {gridPlan.rows.map((rowKeys, rowIdx) => {
                          const approxColWidth = Math.max(
                            64,
                            Math.floor((effectiveContentWidth - gridPlan.gap * (rowKeys.length - 1)) / rowKeys.length),
                          )
                          return (
                            <View key={`bg-row-${rowIdx}`} style={[styles.gridRow, { gap: gridPlan.gap }]}>
                              {rowKeys.map((style) => {
                                const active = background.style === style
                                return (
                                  <Pressable
                                    key={style}
                                    testID={chatBackgroundStyleTestId(style)}
                                    accessibilityRole="button"
                                    unstable_pressDelay={55}
                                    accessibilityState={{ selected: active, disabled: !backgroundEnabled }}
                                    accessibilityLabel={backgroundStyleLabel(style, I18N)}
                                    disabled={!backgroundEnabled}
                                    onPress={() => background.onSelectStyle(style)}
                                    style={({ pressed }) => [
                                      styles.tile,
                                      {
                                        borderRadius: isLiquidGlass ? 16 : 12,
                                        ...(isLiquidGlass
                                          ? liquidGlassRimStyle(isDark, active ? 'active' : 'control')
                                          : { borderColor: active ? tokens.color.accent : tokens.color.borderSoft }),
                                        backgroundColor: isLiquidGlass
                                          ? active
                                            ? (isDark ? 'rgba(255, 255, 255, 0.155)' : 'rgba(255, 255, 255, 0.96)')
                                            : (isDark ? 'rgba(255, 255, 255, 0.055)' : 'rgba(255, 255, 255, 0.72)')
                                          : tokens.color.bgElevated,
                                        opacity: pressed && backgroundEnabled ? 0.88 : 1,
                                      },
                                    ]}
                                  >
                                    <View
                                      style={[
                                        styles.tileArt,
                                        {
                                          height: gridPlan.artHeight,
                                          borderRadius: isLiquidGlass ? 12 : 9,
                                          backgroundColor: isDark ? '#252529' : '#f1f3f7',
                                          borderWidth: StyleSheet.hairlineWidth,
                                          borderColor: isDark ? 'rgba(255, 255, 255, 0.10)' : 'rgba(0, 0, 0, 0.06)',
                                        },
                                      ]}
                                    >
                                      <GradientArt
                                        style={style}
                                        width={approxColWidth}
                                        height={gridPlan.artHeight}
                                        radius={0}
                                        fillContainer
                                        defaultFrom={isDark ? '#323238' : '#ffffff'}
                                        defaultTo={isDark ? '#1c1c20' : '#e4e8f0'}
                                      />
                                      {active ? <TileCheckBadge /> : null}
                                    </View>
                                    <Text
                                      style={[
                                        styles.tileLabel,
                                        {
                                          color: active ? tokens.color.text : tokens.color.textSecondary,
                                          fontWeight: active ? '600' : '500',
                                        },
                                      ]}
                                      numberOfLines={1}
                                    >
                                      {backgroundStyleLabel(style, I18N)}
                                    </Text>
                                  </Pressable>
                                )
                              })}
                            </View>
                          )
                        })}
                      </View>

                      <Pressable
                        testID={CHAT_SETTINGS_IDS.upload}
                        accessibilityRole="button"
                        accessibilityState={{ selected: background.style === 'custom', disabled: background.onUpload === undefined || !backgroundEnabled }}
                        accessibilityLabel={`${I18N.chatBackgroundUpload}，${I18N.chatBackgroundUploadHint}`}
                        disabled={background.onUpload === undefined || !backgroundEnabled}
                        onPress={() => background.onUpload?.()}
                        style={({ pressed }) => [
                          styles.upload,
                          {
                            borderRadius: isLiquidGlass ? 16 : 12,
                            borderColor: background.style === 'custom' ? tokens.color.text : (isLiquidGlass ? (isDark ? 'rgba(255, 255, 255, 0.18)' : 'rgba(0, 0, 0, 0.12)') : tokens.color.borderSoft),
                            backgroundColor: isLiquidGlass ? (isDark ? 'rgba(255, 255, 255, 0.04)' : 'rgba(255, 255, 255, 0.54)') : 'transparent',
                            borderStyle: background.style === 'custom' ? ('solid' as const) : ('dashed' as const),
                            opacity: (background.onUpload === undefined ? 0.45 : 1) * (pressed ? 0.85 : 1),
                          },
                        ]}
                      >
                        {hasImage && background.imageUri !== null ? (
                          <Image source={{ uri: background.imageUri }} resizeMode="cover" style={[styles.uploadThumb, { backgroundColor: tokens.color.interactiveHover }]} />
                        ) : (
                          <View style={[styles.uploadIcon, { backgroundColor: tokens.color.interactiveHover }]}>
                            <IconUploadOutline14 size={14} color={tokens.color.textSecondary} />
                          </View>
                        )}
                        <View style={styles.uploadText}>
                          <Text style={[styles.uploadLabel, { color: tokens.color.text }]} numberOfLines={1}>{I18N.chatBackgroundUpload}</Text>
                          <Text style={[styles.uploadHint, { color: tokens.color.textMuted }]} numberOfLines={1}>{I18N.chatBackgroundUploadHint}</Text>
                        </View>
                        {background.style === 'custom' && hasImage ? <TileCheckBadge /> : null}
                      </Pressable>

                      <SettingsSlider
                        testID={CHAT_SETTINGS_IDS.opacity}
                        label={I18N.chatBackgroundFade}
                        valueText={`${background.opacity}%`}
                        labelStyle={styles.sliderLabel}
                        valueStyle={styles.sliderValue}
                        min={BACKGROUND_OPACITY_MIN}
                        max={BACKGROUND_OPACITY_MAX}
                        value={background.opacity}
                        disabled={!backgroundEnabled}
                        onChange={background.onOpacityChange}
                        onTouchActiveChange={(active) => { startedInInteractiveControlRef.current = active }}
                      />
                      <SettingsSlider
                        testID={CHAT_SETTINGS_IDS.blur}
                        label={I18N.chatBackgroundBlur}
                        valueText={`${background.blur} px`}
                        labelStyle={styles.sliderLabel}
                        valueStyle={styles.sliderValue}
                        min={BACKGROUND_BLUR_MIN}
                        max={BACKGROUND_BLUR_MAX}
                        value={background.blur}
                        disabled={!backgroundEnabled}
                        onChange={background.onBlurChange}
                        onTouchActiveChange={(active) => { startedInInteractiveControlRef.current = active }}
                      />

                      {background.failed === true || (background.status !== null && background.status !== undefined) ? (
                        <Text
                          testID={CHAT_SETTINGS_IDS.status}
                          accessibilityRole={background.failed === true || background.statusError === true ? 'alert' : 'text'}
                          style={[styles.status, { color: background.failed === true || background.statusError === true ? tokens.color.danger : tokens.color.textMuted }]}
                        >
                          {background.failed === true ? I18N.personaSaveFailed : background.status}
                        </Text>
                      ) : null}
                    </View>

                    <View style={styles.pageFooter}>
                      <Text style={[styles.footerScope, { color: tokens.color.textMuted }]} numberOfLines={2}>{I18N.chatSettingsScope}</Text>
                      <View style={styles.footerButtons}>
                        <SheetButton
                          testID={CHAT_SETTINGS_IDS.reset}
                          label={I18N.chatBackgroundReset}
                          tone="cancel"
                          height={tokens.control.height.m}
                          minWidth={72}
                          disabled={background.onReset === undefined || !backgroundEnabled}
                          onPress={() => runBackgroundAction(background.onReset)}
                        />
                        <SheetButton
                          testID={CHAT_SETTINGS_IDS.save}
                          label={I18N.chatBackgroundSave}
                          tone="primary"
                          height={tokens.control.height.m}
                          minWidth={72}
                          disabled={background.onSave === undefined || !backgroundEnabled}
                          onPress={() => runBackgroundAction(background.onSave)}
                        />
                      </View>
                    </View>
                  </View>
                ) : null}

                {page === SHEET_PAGE.list ? (
                  <View style={styles.sheetScope}>
                    <InfoDot color={tokens.color.textMuted} />
                    <Text testID={CHAT_SETTINGS_IDS.scopeNote} style={[styles.sheetScopeText, { color: tokens.color.textMuted }]} numberOfLines={2}>
                      {I18N.chatSettingsScope}
                    </Text>
                  </View>
                ) : null}
              </ScrollView>
            </View>
          </Animated.View>
        </ChatKeyboardViewport>
    </View>
  )
}

const styles = StyleSheet.create({
  inWindowHost: { zIndex: 20, elevation: 20 },
  overlay: { flex: 1, justifyContent: 'flex-end' },
  keyboardArea: { width: '100%', flex: 1, justifyContent: 'flex-end', paddingTop: PANEL_TOP_GUTTER },
  panel: { flexDirection: 'column', overflow: 'hidden', borderTopLeftRadius: 28, borderTopRightRadius: 28 },
  panelContent: { flexDirection: 'column', flexShrink: 1, minHeight: 0 },
  grabberHitArea: { paddingTop: metrics.space.sm, paddingBottom: 2, alignItems: 'center' },
  grabber: { width: 40, height: 4, borderRadius: 2, opacity: 0.5, alignSelf: 'center' },
  head: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginTop: 2, marginBottom: metrics.space.tight, paddingLeft: metrics.space.roomy, paddingRight: 12, gap: 8 },
  headWithBack: { paddingLeft: 12, paddingRight: 12 },
  headPage: { marginTop: 0, marginBottom: 4, paddingVertical: 6, paddingLeft: 12, paddingRight: 12, borderBottomWidth: 1 },
  headLeading: { flexDirection: 'row', alignItems: 'center', flex: 1, minWidth: 0 },
  headingPage: { marginLeft: 6, fontSize: 16, fontWeight: '600' },
  headBack: { width: 34, height: 34, marginRight: metrics.space.xxs, borderRadius: 17, alignItems: 'center', justifyContent: 'center', flexShrink: 0 },
  heading: { fontSize: 17, lineHeight: 24, fontWeight: '600', flexShrink: 1 },
  headClose: { width: 34, height: 34, borderRadius: 17, alignItems: 'center', justifyContent: 'center', flexShrink: 0 },
  scroll: { flexGrow: 0, flexShrink: 1 },
  list: { flexDirection: 'column', paddingHorizontal: metrics.space.md },
  row: { flexDirection: 'row', alignItems: 'center', width: '100%', paddingVertical: metrics.space.tight, paddingHorizontal: metrics.space.gap, borderRadius: 10 },
  rowDivided: { borderTopWidth: 1 },
  rowText: { flexDirection: 'column', flex: 1, minWidth: 0 },
  rowLabel: { fontSize: metrics.type.table.fontSize, lineHeight: 22, fontWeight: '500' },
  rowSubtitle: { marginTop: metrics.space.xxs, fontSize: metrics.type.micro.fontSize, lineHeight: 18 },
  rowValue: { flexShrink: 0, marginLeft: metrics.space.sm, fontSize: metrics.type.caption.fontSize, lineHeight: 20 },
  rowChevron: { flexShrink: 0, flexDirection: 'row', marginLeft: metrics.space.xs },
  personaSection: { flexDirection: 'column' },
  personaSubtitle: { fontSize: metrics.type.caption.fontSize, lineHeight: 18, marginBottom: metrics.space.md },
  personaBody: { flexDirection: 'column', gap: 12 },
  card: { flexDirection: 'column', gap: 8, height: 252, paddingTop: metrics.space.tight, paddingHorizontal: metrics.space.tight, paddingBottom: metrics.space.gap, borderWidth: 1, borderRadius: 14 },
  input: { flex: 1, minHeight: 0, width: '100%', padding: 0, fontSize: metrics.type.body.fontSize, lineHeight: 27, outlineWidth: 0, outlineStyle: 'none' as 'solid' },
  cardFooter: { flexDirection: 'row', flexShrink: 0, alignItems: 'center', justifyContent: 'space-between', gap: 8, minHeight: 18 },
  count: { fontSize: metrics.type.caption.fontSize, lineHeight: 18, fontVariant: ['tabular-nums'] },
  tooLong: { fontSize: metrics.type.caption.fontSize, lineHeight: 18, textAlign: 'right', flexShrink: 1 },
  failed: { fontSize: metrics.type.caption.fontSize, lineHeight: 18 },
  actions: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', rowGap: 10, columnGap: 12, paddingBottom: metrics.space.lg },
  promptScope: { flexShrink: 0, fontSize: metrics.type.caption.fontSize, lineHeight: 18, maxWidth: '100%' },
  buttons: { flexDirection: 'row', flexShrink: 0, marginLeft: 'auto', gap: 8 },
  sheetButton: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', borderWidth: 1 },
  backgroundSection: { flexDirection: 'column' },
  preview: { height: 132, borderRadius: 14, borderWidth: 1, overflow: 'hidden', position: 'relative' },
  previewText: { position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, flexDirection: 'column', justifyContent: 'center', paddingHorizontal: metrics.space.lg },
  previewBubble: { alignSelf: 'flex-start', maxWidth: '78%', paddingVertical: 7, paddingHorizontal: metrics.space.md, borderRadius: 12, ...elevationStyle({ color: metrics.palette.bluish1000, offsetHeight: 1, radius: 3, opacity: 0.08, elevation: 1 }) },
  previewBubbleText: { fontSize: metrics.type.caption.fontSize, lineHeight: 20 },
  previewCaption: { marginTop: metrics.space.sm, fontSize: 11, lineHeight: 16 },
  section: { marginTop: metrics.space.snug },
  sectionTitle: { marginBottom: 10, fontSize: 14, lineHeight: 20, fontWeight: '500' },
  grid: { flexDirection: 'column', width: '100%' },
  gridRow: { flexDirection: 'row', width: '100%' },
  tile: { flex: 1, minWidth: 0, position: 'relative', padding: 4, borderWidth: 2, borderRadius: 12, overflow: 'hidden' },
  tileArt: { width: '100%', height: 58, borderRadius: 9, overflow: 'hidden', position: 'relative' },
  tileLabel: { paddingTop: 6, paddingBottom: 4, paddingHorizontal: 4, fontSize: metrics.type.micro.fontSize, lineHeight: 18, textAlign: 'center' },
  tileCheck: { position: 'absolute', top: 6, right: 6, width: 20, height: 20, borderRadius: 10, alignItems: 'center', justifyContent: 'center', ...elevationStyle({ color: metrics.palette.bluish1000, offsetHeight: 1, radius: 3, opacity: 0.2, elevation: 2 }) },
  upload: { flexDirection: 'row', alignItems: 'center', width: '100%', marginTop: metrics.space.md, paddingVertical: metrics.space.gap, paddingHorizontal: metrics.space.md, borderWidth: 1, borderRadius: 12 },
  uploadThumb: { width: 40, height: 40, marginRight: metrics.space.gap, borderRadius: 8, flexShrink: 0 },
  uploadIcon: { width: 40, height: 40, marginRight: metrics.space.gap, borderRadius: 8, alignItems: 'center', justifyContent: 'center', flexShrink: 0 },
  uploadText: { flexDirection: 'column', minWidth: 0, flexShrink: 1 },
  uploadLabel: { fontSize: metrics.type.ui.fontSize, lineHeight: 20 },
  uploadHint: { marginTop: metrics.space.xxs, fontSize: 11, lineHeight: 16 },
  slider: { marginTop: metrics.space.lg },
  sliderHead: { flexDirection: 'row', alignItems: 'center', marginBottom: metrics.space.xxs },
  sliderLabel: { flex: 1, fontSize: metrics.type.ui.fontSize, lineHeight: 20 },
  sliderValue: { fontSize: metrics.type.caption.fontSize, lineHeight: 20, fontVariant: ['tabular-nums'] },
  sliderTouch: { width: '100%', height: SLIDER_HEIGHT, justifyContent: 'center' },
  sliderTrack: { height: SLIDER_TRACK, borderRadius: 2 },
  sliderThumb: { position: 'absolute', top: (SLIDER_HEIGHT - SLIDER_THUMB) / 2, width: SLIDER_THUMB, height: SLIDER_THUMB, borderRadius: SLIDER_THUMB / 2, borderWidth: 1, ...elevationStyle({ color: metrics.palette.bluish1000, offsetHeight: 2, radius: 6, opacity: 0.18, elevation: 3 }) },
  disabled: { opacity: 0.45 },
  status: { marginTop: metrics.space.md, fontSize: metrics.type.micro.fontSize, lineHeight: 18 },
  pageFooter: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', rowGap: 10, columnGap: 12, marginTop: metrics.space.roomy },
  footerScope: { flexShrink: 1, minWidth: 120, fontSize: metrics.type.micro.fontSize, lineHeight: 18 },
  footerButtons: { flexShrink: 0, flexDirection: 'row', marginLeft: 'auto', gap: 8 },
  sheetScope: { flexDirection: 'row', alignItems: 'center', paddingTop: metrics.space.md, paddingBottom: metrics.space.xs, paddingHorizontal: metrics.space.wide },
  sheetScopeText: { flexShrink: 1, fontSize: metrics.type.micro.fontSize, lineHeight: 18, marginLeft: metrics.space.half },
  infoDotBox: { width: 14, height: 14, alignItems: 'center', justifyContent: 'center', flexShrink: 0 },
  infoDot: { width: 12.7, height: 12.7, borderRadius: 6.35, borderWidth: 1.3 },
  infoDotBar: { position: 'absolute', left: 4.4, top: 4.6, width: 1.3, height: 3.7, borderRadius: 0.65 },
  infoDotTip: { position: 'absolute', left: 4.4, top: 2.4, width: 1.3, height: 1.3, borderRadius: 0.65 },
})
