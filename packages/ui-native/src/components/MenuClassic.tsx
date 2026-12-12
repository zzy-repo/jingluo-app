/**
 * 点击展开的下拉菜单（锚定浮层）。
 *
 * 真源：`src/components/base/Menu.tsx`（65 行）+ `Menu.module.css`（53 行），
 * 定位 / 关闭逻辑来自 `src/components/base/anchored.ts:85-209`（`useAnchoredPosition`）
 * 与 `:212-250`（`useDismiss`）。每个样式块注明「对应旧版 <文件>:<行号> <选择器>」。
 *
 * RN 与 Web 的三处硬差异（不是抄漏，是没法抄）：
 *   1. 旧版 `createPortal` 挂到 `document.body` + `position: fixed` 按视口坐标摆；
 *      RN 用 `<Modal transparent>`（等价于 portal：脱离父级裁剪与层级）里面的 `position: absolute` 浮层。
 *   2. 旧版 `useLayoutEffect` 在**绘制前**同步测量锚点与浮层（`anchored.ts:169-173`）；
 *      RN 只有异步的 `measureInWindow` + `onLayout`，所以浮层先用 `opacity: 0` 占位一帧
 *      （对应旧版 `Menu.tsx:42` `style={position ?? undefined}` 的「未测到位置就不显示」），
 *      量到尺寸后再给出真实的 top/left —— 观感上没有闪烁。
 *   3. 旧版 `:hover` 是桌面专属态（`Menu.module.css:31-33` / `:44-46`）；
 *      RN 用 `onHoverIn` / `onHoverOut`（RN-Web 与带指针的设备才触发）+ 按下态给同一档底色，
 *      触屏没有悬停也不会「按了没反应」。
 */
import { cloneElement, isValidElement, useRef, useState, type ReactElement, type ReactNode } from 'react'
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
import { shadowStyle } from '../theme/elevation.js'
/** 静态度量（间距 / 字号阶梯与配色无关，深浅两套同值）：模块级 StyleSheet 只能读静态值 */
const metrics = pickTokens('light')

export interface MenuOption {
  readonly key: string
  readonly label: string
  readonly icon: ReactNode
  /** 危险项：红字 + 悬停浅红底（`Menu.module.css:41-47` `.danger`） */
  readonly danger?: boolean
  readonly onSelect: () => void
}

export interface MenuProps {
  readonly options: readonly MenuOption[]
  /** 渲染触发器（旧版是 render prop：`Menu.tsx:21` `children: (props) => ReactNode`） */
  readonly children: (state: { readonly open: boolean; readonly toggle: () => void }) => ReactNode
  readonly testID?: string
}

/** `Menu.module.css:9` `.menu { min-width: 124px }` */
const MENU_MIN_WIDTH = 124
/** `anchored.ts:12` `VIEWPORT_PADDING = 8`：浮层与视口边缘的最小间距 */
const VIEWPORT_PADDING = 8
/** `Menu.tsx:28` `{ align: 'start', alignOffset: -5, offset: 4 }` —— 左对齐再左移 5px，让菜单文字与触发元素图标对齐 */
const ANCHOR_ALIGN_OFFSET = -5
/** `Menu.tsx:28` 的 `offset: 4`：浮层与触发元素的间距 */
const ANCHOR_OFFSET = 4
/** `Menu.module.css:7` `.menu { z-index: 900 }` */
const MENU_Z_INDEX = 900
/** `Menu.module.css:38` `.icon { font-size: 16px }`：只作用于字符串字形（svg 自带尺寸） */
const ICON_FONT_SIZE = 16

interface Rect {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

/**
 * 对应旧版 `anchored.ts:66-79` `resolveSide`：只有一侧放得下就用那一侧；两侧都放得下用优先侧；
 * 都放不下退到空间更大的一侧。
 */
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

export function ClassicMenu(props: MenuProps) {
  const tokens = useTokens()
  const { width: windowWidth, height: windowHeight } = useWindowDimensions()
  const [open, setOpen] = useState(false)
  const [anchor, setAnchor] = useState<Rect | null>(null)
  // 浮层自身尺寸：量到之前不给位置（对应旧版 `Menu.tsx:42` 的 `position ?? undefined`）
  const [panel, setPanel] = useState<{ readonly width: number; readonly height: number } | null>(null)
  const [hoveredKey, setHoveredKey] = useState<string | null>(null)
  const anchorRef = useRef<ViewInstance>(null)

  const close = () => {
    setOpen(false)
    setPanel(null)
    setHoveredKey(null)
  }

  // 旧版 `Menu.tsx:30` `useDismiss(open, [anchorRef, floatingRef], close)`：点外部或 Esc 关闭。
  // RN 的等价物是「铺满的透明背景层 + 系统返回键（onRequestClose）」。
  const toggle = () => {
    if (open) {
      close()
      return
    }
    const node = anchorRef.current
    if (node === null) {
      // 极端兜底：锚点还没挂载就先打开（浮层会落在视口左上角，但不会「点了没反应」）
      setOpen(true)
      return
    }
    // 旧版用 getBoundingClientRect（视口坐标），RN 对应 measureInWindow
    node.measureInWindow((x, y, width, height) => {
      setAnchor({ x, y, width, height })
      setOpen(true)
    })
  }

  /*
   * 位置换算（对应 `anchored.ts:125-166` 的 `update`）：
   *   spaceAbove = rect.top - offset - VIEWPORT_PADDING
   *   spaceBelow = innerHeight - rect.bottom - offset - VIEWPORT_PADDING
   *   side       = resolveSide(spaceAbove, spaceBelow, 'bottom', 浮层高)
   *   top        = top 侧 ? max(8, rect.top - offset - height) : rect.bottom + offset
   *   left       = clampLeft(rect.left + alignOffset, width)   —— align: 'start'
   */
  const placed = (() => {
    if (anchor === null || panel === null) {
      return null
    }
    const spaceAbove = anchor.y - ANCHOR_OFFSET - VIEWPORT_PADDING
    const spaceBelow = windowHeight - (anchor.y + anchor.height) - ANCHOR_OFFSET - VIEWPORT_PADDING
    const side = resolveSide(spaceAbove, spaceBelow, 'bottom', panel.height)
    const top =
      side === 'top'
        ? Math.max(VIEWPORT_PADDING, anchor.y - ANCHOR_OFFSET - panel.height)
        : anchor.y + anchor.height + ANCHOR_OFFSET
    const left = Math.max(
      VIEWPORT_PADDING,
      Math.min(anchor.x + ANCHOR_ALIGN_OFFSET, windowWidth - panel.width - VIEWPORT_PADDING)
    )
    return { top, left }
  })()

  return (
    <>
      {/* 对应旧版 `Menu.module.css:1-3` `.anchor { display: inline-flex }`。
          `collapsable={false}` 是 Android 的必要设置：被 Yoga 折叠掉的 View 量不到窗口坐标。 */}
      <View ref={anchorRef} collapsable={false} style={styles.anchor}>
        {props.children({ open, toggle })}
      </View>
      <RNModal
        visible={open}
        transparent
        statusBarTranslucent
        animationType="none"
        onRequestClose={close}
      >
        {/* 点外部关闭（旧版靠 `useDismiss` 的 pointerdown 判 inside，`anchored.ts:227-233`） */}
        <Pressable
          testID={props.testID}
          style={StyleSheet.absoluteFill}
          accessibilityRole="button"
          accessibilityLabel="关闭菜单"
          onPress={close}
        />
        {/* 对应旧版 `Menu.module.css:5-17` `.menu`：
            position fixed / z-index 900 / box-sizing border-box / min-width 124px / padding 4px /
            border-radius 12px / background var(--dsw-specific-menu) / box-shadow（3 层，见 gaps）。 */}
        <View
          onLayout={(event) =>
            setPanel({
              width: event.nativeEvent.layout.width,
              height: event.nativeEvent.layout.height,
            })
          }
          style={[
            styles.menu,
            {
              // `:7` z-index: 900
              zIndex: MENU_Z_INDEX,
              // `:9` min-width: 124px
              minWidth: MENU_MIN_WIDTH,
              // `:10` padding: 4px
              padding: tokens.space.xs,
              // `:11` border-radius: 12px
              borderRadius: tokens.radius.panel,
              // `:12` background-color: var(--dsw-specific-menu)（theme.css:163 = --dsw-alias-bg-layer-3）
              backgroundColor: tokens.color.bgLayer3,
              // `:13-16` box-shadow 三层：RN 只能表达一层，取最外层 `0 12px 32px rgba(0,0,0,.08)`
              // = tokens.shadow.popover（`theme.css:224-226` --dsw-shadow-lv3）
              ...shadowStyle(tokens.shadow.popover),
            },
            // 旧版未测到位置时不画（`Menu.tsx:42`）；RN 用 opacity 0 占位一帧，避免闪一下错位
            placed ?? { top: 0, left: 0, opacity: 0 },
          ]}
          accessibilityRole="menu"
        >
          {props.options.map((option) => {
            const isDanger = option.danger === true
            const active = hoveredKey === option.key
            return (
              <Pressable
                key={option.key}
                accessibilityRole="button"
                accessibilityLabel={option.label}
                onHoverIn={() => setHoveredKey(option.key)}
                onHoverOut={() => setHoveredKey((current) => (current === option.key ? null : current))}
                onPress={() => {
                  // 旧版先关菜单再执行（`Menu.tsx:50-53`）
                  close()
                  option.onSelect()
                }}
                style={(state) => [
                  styles.option,
                  {
                    // `:22` gap: 8px
                    gap: tokens.space.sm,
                    // `:23` padding: 8px 10px
                    paddingVertical: tokens.space.sm,
                    paddingHorizontal: tokens.space.gap,
                    // `:24` border-radius: 8px
                    borderRadius: tokens.radius.item,
                    // `:31-33` :hover → --dsw-alias-interactive-bg-hover（`:44-46` 危险项换成 hover-danger）
                    backgroundColor:
                      active || state.pressed
                        ? isDanger
                          ? tokens.color.hoverDanger
                          : tokens.color.interactiveHover
                        : 'transparent',
                  },
                ]}
              >
                {/* 对应旧版 `Menu.module.css:36-39` `.icon { display: flex; font-size: 16px }` */}
                <View style={styles.icon}>
                  {renderIcon(option.icon, isDanger ? tokens.color.danger : tokens.color.text)}
                </View>
                {/* 对应旧版 `Menu.module.css:19-34` `.option` 的文字部分：
                    `:25` font-size 14px / `:26` line-height 24px / `:27` color label-primary；
                    `:41-43` `.danger` 覆盖成 --dsw-alias-state-error-primary。
                    （14/24/400 = tokens.type.small，旧版这两行就是这一档） */}
                <Text
                  numberOfLines={1}
                  style={[styles.optionLabel, { color: isDanger ? tokens.color.danger : tokens.color.text }]}
                >
                  {option.label}
                </Text>
              </Pressable>
            )
          })}
        </View>
      </RNModal>
    </>
  )
}

/**
 * 图标上色。旧版 `.option` 的 `color` 由 CSS 继承进 `svg` 的 `currentColor`
 * （所以危险项连图标一起变红）；RN 没有 currentColor，改为把色注进元素：
 *   · 字符串 / 数字字形 → 自己一层 `<Text>`（字号取 `.icon` 的 16px，`Menu.module.css:38`）；
 *   · 单个合法元素（`@jingluo/ui-native/icons` 的 svg 图标）→ cloneElement 塞 `color`；
 *   · 其它（数组 / Fragment）→ 原样渲染，颜色归调用方。
 */
const renderIcon = (icon: ReactNode, color: string): ReactNode => {
  if (typeof icon === 'string' || typeof icon === 'number') {
    return <Text style={[styles.glyph, { color }]}>{icon}</Text>
  }
  if (isValidElement(icon)) {
    return cloneElement(icon as ReactElement<{ color?: string }>, { color })
  }
  return icon
}

const styles = StyleSheet.create({
  /** 对应旧版 `Menu.module.css:1-3` `.anchor`：display: inline-flex */
  anchor: {
    // `:2` inline-flex：RN 无 inline 概念 —— 行向排布 + 不随父容器拉伸（等价于「收缩到内容宽度」）
    flexDirection: 'row',
    alignSelf: 'flex-start',
  },
  /** 对应旧版 `Menu.module.css:5-17` `.menu` 的定位本体（min-width / 内边距 / 底色 / 圆角 / 阴影见组件内联样式） */
  menu: {
    // `:6` position: fixed → RN 绝对定位（坐标由 measureInWindow 换成窗口坐标）
    position: 'absolute',
  },
  /** 对应旧版 `Menu.module.css:19-22` `.option`：display flex / align-items center（gap 见内联） */
  option: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  /** 对应旧版 `Menu.module.css:36-39` `.icon`：display: flex（字号见 `renderIcon` 的 16px） */
  icon: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  /** 对应旧版 `Menu.module.css:19-34` `.option` 的文字度量：font-size 14 / line-height 24（= tokens.type.small） */
  optionLabel: {
    fontSize: metrics.type.ui.fontSize,
    lineHeight: 24,
  },
  /** 字符串字形的度量：`Menu.module.css:38` `.icon { font-size: 16px }` */
  glyph: {
    fontSize: ICON_FONT_SIZE,
  },
})
