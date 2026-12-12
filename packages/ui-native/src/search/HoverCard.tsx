/**
 * 锚定浮层（旧版「悬停卡片」）。
 *
 * 旧 Web 版只读真源：`src/components/search/HoverCard.tsx`（55 行）+ `HoverCard.module.css`（11 行）。
 *
 * **行为差异（必须说清）**：旧版是鼠标悬停 300ms 后在触发元素下方弹出（放不下翻到上方）、
 * 鼠标可移入卡片（`HoverCard.tsx:6-8` `ENTER_DELAY = 300` / `LEAVE_DELAY = 100` / `GAP = 6`；
 * 定位走 `useAnchoredPosition`，`components/base/anchored.ts` 的 `VIEWPORT_PADDING = 8`）。
 * RN 没有 hover，所以改成**点开**：点触发元素立刻弹出，点卡片外或按返回键关闭。
 * 两条延迟仍然保留其原义 —— 指针设备（RN-Web / 带鼠标的平板）的 `onHoverIn` / `onHoverOut`
 * 依然按 300ms / 100ms 生效，触屏走按下即开。
 *
 * 定位：RN 没有 portal + `position: fixed`，这里用透明 `Modal` + `measureInWindow` 量出
 * 触发元素在窗口里的矩形，再按旧版规则摆放：水平居中于触发元素（`align: 'center'`）、
 * 纵向间隔 6px、离视口边缘至少 8px、下方放不下则翻到上方。
 *
 * 视觉是逐属性搬运（`HoverCard.module.css:1-11`）：`max-width: 355px` / `padding: 16px` /
 * `border-radius: 12px` / `border: 1px solid --dsw-alias-border-inverted` /
 * `background: var(--dsw-specific-menu)` / `box-shadow: var(--dsw-shadow-lv3)`。
 */
import { useEffect, useRef, useState, type ReactNode, type Ref } from 'react'
import {
  Modal as RNModal,
  Pressable,
  StyleSheet,
  View,
  useWindowDimensions,
  type ViewInstance,
  type ViewStyle,
} from 'react-native'

import { testId } from '../testIDs.js'
import { useTokens } from '../theme/useTokens.js'
import { isDomHost, shadowStyle } from '../theme/elevation.js'

/** 悬停进入延迟（旧版 `HoverCard.tsx:6` `ENTER_DELAY = 300`） */
const ENTER_DELAY = 300
/** 悬停离开延迟（旧版 `HoverCard.tsx:7` `LEAVE_DELAY = 100`） */
const LEAVE_DELAY = 100
/** 浮层与触发元素的间距（旧版 `HoverCard.tsx:8` `GAP = 6`） */
const CARD_GAP = 6
/** 浮层与视口边缘的最小间距（旧版 `components/base/anchored.ts` `VIEWPORT_PADDING = 8`） */
const VIEWPORT_PADDING = 8
/** 旧版 `HoverCard.module.css:5` `max-width: 355px` */
const CARD_MAX_WIDTH = 355
/** 旧版 `HoverCard.module.css:3` `z-index: 950` */
const CARD_Z_INDEX = 950

/** 触发元素的窗口矩形（`measureInWindow` 的四元组） */
interface AnchorRect {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

/**
 * 传给触发元素的属性。旧版是 `{ domRef, domProps }`（`HoverCard.tsx:10-13`）；
 * RN 侧把 `domProps` 拆成能直接铺到 `Pressable` 上的几项，效果等价。
 */
export interface HoverCardTriggerProps {
  /** 挂到触发元素（`Pressable` / `View`）上的 ref —— 浮层要靠它量位置 */
  readonly ref: Ref<ViewInstance>
  readonly onPress: () => void
  readonly onHoverIn: () => void
  readonly onHoverOut: () => void
  readonly accessibilityRole: 'button'
  readonly accessibilityState: { readonly expanded: boolean }
  readonly testID: string
}

export type HoverCardTrigger = (props: HoverCardTriggerProps) => ReactNode

export interface HoverCardProps {
  readonly renderTrigger: HoverCardTrigger
  readonly children?: ReactNode
  /** 遮罩的无障碍名（旧版无遮罩，此文案由调用方按 `close` 之类的 key 给）；不给就不读屏 */
  readonly dismissLabel?: string
}

export function HoverCard(props: HoverCardProps) {
  const tokens = useTokens()
  const { width: windowWidth, height: windowHeight } = useWindowDimensions()
  const anchorRef = useRef<ViewInstance>(null)
  const [anchor, setAnchor] = useState<AnchorRect | null>(null)
  const [cardSize, setCardSize] = useState<{ readonly width: number; readonly height: number } | null>(null)
  const enterTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const leaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const clearTimer = (timer: { current: ReturnType<typeof setTimeout> | null }) => {
    if (timer.current !== null) {
      clearTimeout(timer.current)
      timer.current = null
    }
  }

  // 旧版 `useEffect(() => () => cancel(), [cancel])`（`HoverCard.tsx:29`）：卸载时撤掉待执行的开关
  useEffect(
    () => () => {
      clearTimer(enterTimer)
      clearTimer(leaveTimer)
    },
    [],
  )

  const measure = () => {
    // 旧版由 `useAnchoredPosition` 读 getBoundingClientRect；RN 用 measureInWindow
    anchorRef.current?.measureInWindow((x, y, width, height) => setAnchor({ x, y, width, height }))
  }

  const close = () => {
    clearTimer(enterTimer)
    clearTimer(leaveTimer)
    setAnchor(null)
  }

  // 点开：立刻弹（触屏没有「悬停意图」，不需要 300ms 延迟）
  const openNow = () => {
    clearTimer(leaveTimer)
    measure()
  }

  // 指针设备：照旧版 300ms 进、100ms 出
  const scheduleOpen = () => {
    clearTimer(leaveTimer)
    clearTimer(enterTimer)
    enterTimer.current = setTimeout(measure, ENTER_DELAY)
  }
  const scheduleClose = () => {
    clearTimer(enterTimer)
    clearTimer(leaveTimer)
    leaveTimer.current = setTimeout(close, LEAVE_DELAY)
  }

  const open = anchor !== null
  // 首帧还没量到卡片尺寸时，先按 max-width 估，摆好位置后再按真实宽高收口
  const cardWidth = Math.min(cardSize?.width ?? CARD_MAX_WIDTH, windowWidth - VIEWPORT_PADDING * 2)
  const cardHeight = cardSize?.height ?? 0
  const belowTop = (anchor?.y ?? 0) + (anchor?.height ?? 0) + CARD_GAP
  const fitsBelow = cardHeight === 0 || windowHeight - belowTop - VIEWPORT_PADDING >= cardHeight
  const top = fitsBelow
    ? belowTop
    : Math.max(VIEWPORT_PADDING, (anchor?.y ?? 0) - CARD_GAP - cardHeight)
  const centerX = (anchor?.x ?? 0) + (anchor?.width ?? 0) / 2
  const isLiquidGlass = tokens.uiTheme === 'liquid-glass'
  const isDark = tokens.scheme === 'dark'
  const left = Math.min(
    Math.max(centerX - cardWidth / 2, VIEWPORT_PADDING),
    Math.max(VIEWPORT_PADDING, windowWidth - VIEWPORT_PADDING - cardWidth),
  )

  return (
    <>
      {props.renderTrigger({
        ref: anchorRef,
        onPress: open ? close : openNow,
        onHoverIn: scheduleOpen,
        onHoverOut: scheduleClose,
        accessibilityRole: 'button',
        accessibilityState: { expanded: open },
        testID: testId('search', 'hoverCardTrigger'),
      })}
      {open ? (
        <RNModal
          visible
          transparent
          animationType="none"
          statusBarTranslucent
          onRequestClose={close}
        >
        <View style={styles.layer}>
          {/*
            **RN 侧新增**：旧版没有遮罩（鼠标一移开卡片就消失）。触屏点开必须有「点外面关掉」的出口，
            所以加一层全屏透明 Pressable。
          */}
          <Pressable
            testID={testId('search', 'hoverCardBackdrop')}
            onPress={close}
            accessibilityRole={props.dismissLabel === undefined ? undefined : 'button'}
            accessibilityLabel={props.dismissLabel}
            style={styles.backdrop}
          />
          {/*
            对应旧版 `HoverCard.module.css:1-11` `.card`：
              position: fixed / z-index: 950 / box-sizing: border-box / max-width: 355px /
              padding: 16px / border-radius: 12px /
              border: 1px solid var(--dsw-alias-border-inverted) /
              background: var(--dsw-specific-menu) / box-shadow: var(--dsw-shadow-lv3)
            `--dsw-specific-menu` = `--dsw-alias-bg-layer-3`（theme.css:163 / 暗色 theme.css:216）→ color.bgLayer3
            `--dsw-shadow-lv3` 是三层阴影（theme.css:224-226），RN 只能表达一层 → shadow.popover（见 gaps）
          */}
          <View
            testID={testId('search', 'hoverCard')}
            onLayout={(event) => {
              const { width, height } = event.nativeEvent.layout
              setCardSize((prev) =>
                prev !== null && prev.width === width && prev.height === height ? prev : { width, height },
              )
            }}
            style={[
              styles.card,
              {
                left,
                top,
                maxWidth: CARD_MAX_WIDTH,
                zIndex: CARD_Z_INDEX,
                padding: tokens.space.lg,
                borderRadius: isLiquidGlass ? 20 : tokens.radius.panel,
                borderWidth: isLiquidGlass ? StyleSheet.hairlineWidth : 1,
                borderColor: isLiquidGlass
                  ? (isDark ? 'rgba(220, 236, 255, 0.22)' : 'rgba(15, 23, 42, 0.09)')
                  : tokens.color.borderInverted,
                backgroundColor: isLiquidGlass
                  ? (isDark ? 'rgba(26, 30, 40, 0.90)' : 'rgba(255, 255, 255, 0.92)')
                  : tokens.color.bgLayer3,
                ...(isLiquidGlass && isDomHost()
                  ? ({ backdropFilter: 'blur(20px) saturate(150%)', WebkitBackdropFilter: 'blur(20px) saturate(150%)' } as unknown as ViewStyle)
                  : {}),
                // 首帧尺寸未定时先隐形，避免位置抖动被看见
                opacity: cardSize === null ? 0 : 1,
                ...shadowStyle(tokens.shadow.popover),
              } as ViewStyle,
            ]}
          >
            {props.children}
          </View>
        </View>
        </RNModal>
      ) : null}
    </>
  )
}

const styles = StyleSheet.create({
  // 对应旧版 `HoverCard.tsx:41-53` 的 portal 容器（`document.body`）→ RN 的 Modal 全屏层
  layer: {
    flex: 1,
  },
  // 遮罩：**RN 侧新增**（旧版无），只负责接「点外面关闭」
  backdrop: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
  },
  // 对应旧版 `HoverCard.module.css:1-11` `.card` 的 `position: fixed` + `box-sizing: border-box`
  card: {
    position: 'absolute',
  },
})
