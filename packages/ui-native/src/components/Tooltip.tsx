/**
 * 悬停提示（Tooltip）。
 *
 * 真源：`src/components/base/Tooltip.tsx`（70 行）+ `Tooltip.module.css`（25 行），
 * 定位 / 延迟逻辑来自 `src/components/base/anchored.ts`（`useAnchoredPosition` / `useDelayedOpen`）。
 * 每个样式块注明「对应旧版 <文件>:<行号> <选择器>」。
 *
 * 旧版行为（必须逐条对上）：
 *   · 悬停 **100ms** 后出现，离开**立即**消失（`Tooltip.tsx:9` `ENTER_DELAY = 100` + `:50-51`）；
 *   · 移动端**不显示**（`Tooltip.tsx:43` `visible = open && !isMobile && Boolean(content)`）；
 *   · 滚动时收起（`Tooltip.tsx:34-41` 的 scroll 监听）；
 *   · 触发元素外包一层 `display: contents`，**不影响布局**（`Tooltip.module.css:1-3`）。
 *
 * RN 侧的四处硬差异（都写进 gaps，不假装做到）：
 *   1. 没有 hover 事件在触屏上 —— `onHoverIn` / `onHoverOut` 只在 RN-Web 与带指针设备触发，
 *      于是「移动端不显示」这条旧版语义天然成立，不需要再判断 isMobile。
 *   2. RN 量不到「display: contents」的盒子：`measureInWindow` 需要一个真实 View，
 *      所以外面那层包装会**产生一个盒子**（用 `alignSelf: 'flex-start'` 收缩到内容宽度，尽量不影响布局）。
 *   3. RN 没有全局 scroll 监听（`window.addEventListener('scroll', ..., true)`），滚动收起这条做不了
 *      —— 改由打开期间任意一次触摸/按压收起（见 `onTouchStart`），不是同一机制的等价物。
 *   4. 旧版 `createPortal` + `position: fixed` + `pointer-events: none` → RN `<Modal transparent>`，
 *      其内容层 `pointerEvents="none"`；但原生 Modal 的窗口本身仍会吃掉触摸（见 gaps）。
 */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import {
  Modal as RNModal,
  Pressable,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
  type ViewInstance,
} from 'react-native'

import { useTokens } from '../theme/useTokens.js'

import { pickTokens } from '../theme/tokens.js'
import { elevationStyle } from '../theme/elevation.js'
/** 静态度量（间距 / 字号阶梯与配色无关，深浅两套同值）：模块级 StyleSheet 只能读静态值 */
const metrics = pickTokens('light')

export type TooltipPlacement = 'top' | 'bottom'

export interface TooltipProps {
  readonly content: ReactNode
  /** 优先出现的一侧（放不下会翻面，`anchored.ts:66-79`） */
  readonly placement?: TooltipPlacement
  readonly children: ReactNode
  readonly testID?: string
}

/** `Tooltip.tsx:9` `const ENTER_DELAY = 100` */
const ENTER_DELAY = 100
/** `Tooltip.module.css:9` `.tooltip { max-width: calc(100vw - 28px) }` */
const VIEWPORT_GUTTER = 28
/** `anchored.ts:12` `VIEWPORT_PADDING = 8` */
const VIEWPORT_PADDING = 8
/** `anchored.ts:92` 默认 `offset = 4`（Tooltip 没有覆盖它） */
const ANCHOR_OFFSET = 4
/** `Tooltip.module.css:7` `.tooltip { z-index: 2000 }` */
const TOOLTIP_Z_INDEX = 2000

interface Rect {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

export function Tooltip(props: TooltipProps) {
  const tokens = useTokens()
  const { width: windowWidth, height: windowHeight } = useWindowDimensions()
  const [open, setOpen] = useState(false)
  const [anchor, setAnchor] = useState<Rect | null>(null)
  const [panel, setPanel] = useState<{ readonly width: number; readonly height: number } | null>(null)
  const anchorRef = useRef<ViewInstance>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const placement: TooltipPlacement = props.placement ?? 'top'

  const cancel = () => {
    if (timer.current !== null) {
      clearTimeout(timer.current)
      timer.current = null
    }
  }
  // `Tooltip.tsx:31` `useEffect(() => () => cancel(), [cancel])`
  useEffect(() => cancel, [])

  // `anchored.ts:253-266` `useDelayedOpen`：同一时间只有一个待执行的切换
  const schedule = (next: boolean, delay: number) => {
    cancel()
    if (delay <= 0) {
      if (next) {
        // 测量失败（节点未挂载）就不开，等价于旧版 `position === null` 时不显示
        anchorRef.current?.measureInWindow((x, y, width, height) => {
          setAnchor({ x, y, width, height })
          setOpen(true)
        })
      } else {
        setOpen(false)
        setPanel(null)
      }
      return
    }
    timer.current = setTimeout(() => {
      timer.current = null
      anchorRef.current?.measureInWindow((x, y, width, height) => {
        setAnchor({ x, y, width, height })
        setOpen(true)
      })
    }, delay)
  }

  /*
   * 位置换算（对应 `anchored.ts:135-142` 无 maxHeight 的分支）：
   *   side = resolveSide(spaceAbove, spaceBelow, placement, 浮层自身高度)
   *   top  = top 侧 ? rect.top - offset - height : rect.bottom + offset
   *   left = clampLeft(rect.left + rect.width / 2 - width / 2)   —— align: 'center'
   */
  const placed = (() => {
    if (anchor === null || panel === null) {
      return null
    }
    const spaceAbove = anchor.y - ANCHOR_OFFSET - VIEWPORT_PADDING
    const spaceBelow = windowHeight - (anchor.y + anchor.height) - ANCHOR_OFFSET - VIEWPORT_PADDING
    const fitsAbove = spaceAbove >= panel.height
    const fitsBelow = spaceBelow >= panel.height
    const side: TooltipPlacement =
      fitsAbove && !fitsBelow
        ? 'top'
        : fitsBelow && !fitsAbove
          ? 'bottom'
          : fitsAbove
            ? placement
            : spaceAbove > spaceBelow
              ? 'top'
              : 'bottom'
    const top =
      side === 'top'
        ? Math.max(VIEWPORT_PADDING, anchor.y - ANCHOR_OFFSET - panel.height)
        : anchor.y + anchor.height + ANCHOR_OFFSET
    const left = Math.max(
      VIEWPORT_PADDING,
      Math.min(
        anchor.x + anchor.width / 2 - panel.width / 2,
        windowWidth - panel.width - VIEWPORT_PADDING
      )
    )
    return { top, left }
  })()

  // 暗色：`Tooltip.module.css:18-24` `[data-ds-dark-theme] &` 把字色改成 label-primary 并加三层阴影
  const isDark = tokens.scheme === 'dark'
  const isLiquidGlass = tokens.uiTheme === 'liquid-glass'

  return (
    <>
      {/* 对应旧版 `Tooltip.module.css:1-3` `.trigger { display: contents }`：
          RN 量不到 display:contents 的盒子，这里用等价的「收缩到内容宽度」包装（见文件头差异 2）。
          `onTouchStart` 承担「滚动/点击时收起」（差异 3）。 */}
      <Pressable
        ref={anchorRef}
        testID={props.testID}
        collapsable={false}
        onHoverIn={() => schedule(true, ENTER_DELAY)}
        onHoverOut={() => schedule(false, 0)}
        onPress={() => schedule(false, 0)}
        onTouchStart={() => schedule(false, 0)}
        style={styles.trigger}
      >
        {props.children}
      </Pressable>
      {open ? (
        <RNModal
          visible
          transparent
          statusBarTranslucent
          animationType="none"
          onRequestClose={() => schedule(false, 0)}
        >
        <View pointerEvents="none" style={styles.layer}>
          {/* 对应旧版 `Tooltip.module.css:5-24` `.tooltip`：
              position fixed / z-index 2000 / max-width calc(100vw - 28px) / padding 4px 8px /
              border-radius 10px / background var(--dsw-alias-tooltip-bg) /
              font-size 12px / line-height 1.5 / pointer-events none；暗色另有字色与三层阴影。 */}
          <View
            onLayout={(event) =>
              setPanel({
                width: event.nativeEvent.layout.width,
                height: event.nativeEvent.layout.height,
              })
            }
            style={[
              styles.tooltip,
              {
                // `:7` z-index: 2000
                zIndex: TOOLTIP_Z_INDEX,
                // `:9` max-width: calc(100vw - 28px)
                maxWidth: windowWidth - VIEWPORT_GUTTER,
                // `:10` padding: 4px 8px
                paddingVertical: tokens.space.xs,
                paddingHorizontal: tokens.space.sm,
                borderRadius: isLiquidGlass ? 12 : tokens.radius.md,
                backgroundColor: isLiquidGlass
                  ? (isDark ? 'rgba(28, 32, 42, 0.92)' : 'rgba(255, 255, 255, 0.94)')
                  : tokens.color.tooltipBg,
                ...(isLiquidGlass
                  ? {
                      borderWidth: StyleSheet.hairlineWidth,
                      borderColor: isDark ? 'rgba(220, 236, 255, 0.22)' : 'rgba(15, 23, 42, 0.10)',
                    }
                  : {}),
                // `:20-24` 暗色三层阴影（RN 只能一层，取最外层 0 9px 28px 8px rgba(0,0,0,.05)；
                // alpha 0.05 取不到语义令牌，用 tokens.shadow.popover 的形状 + 旧版 alpha）
                ...(isDark
                  ? {
                      ...elevationStyle({
                        color: tokens.shadow.popover.shadowColor,
                        offsetHeight: 9,
                        radius: tokens.shadow.popover.shadowRadius,
                        opacity: 0.05,
                        elevation: 6,
                    }),
                    }
                  : {}),
              },
              placed ?? { top: 0, left: 0, opacity: 0 },
            ]}
          >
            {/* `:13-15` color: var(--dsw-static-neutral-bluish-00)（浅色）/ label-primary（暗色，`:19`）；
                font-size: 12px + line-height 1.5（= 18px，即 tokens.type.caption） */}
            <Text
              style={[
                styles.text,
                {
                  color: isLiquidGlass || isDark ? tokens.color.text : tokens.color.labelPrimaryInverted,
                },
              ]}
            >
              {props.content}
            </Text>
          </View>
        </View>
        </RNModal>
      ) : null}
    </>
  )
}

const styles = StyleSheet.create({
  /** 对应旧版 `Tooltip.module.css:1-3` `.trigger`（display: contents 的 RN 等价物：收缩到内容宽度） */
  trigger: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-start',
  },
  /** 撑满 Modal 的透明层（旧版 portal 到 body、pointer-events: none，`:16`） */
  layer: {
    flex: 1,
  },
  /** 对应旧版 `Tooltip.module.css:5-16` `.tooltip` 的定位本体（尺寸/内边距/底色见内联） */
  tooltip: {
    // `:6` position: fixed → RN 绝对定位（窗口坐标）
    position: 'absolute',
  },
  /** 对应旧版 `Tooltip.module.css:14-15` `font-size: 12px; line-height: 1.5`（= tokens.type.caption 的 12/18） */
  text: {
    fontSize: metrics.type.micro.fontSize,
    lineHeight: 18,
  },
})
