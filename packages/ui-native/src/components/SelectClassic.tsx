/**
 * 胶囊形选择器（触发器 + 下拉面板）。
 *
 * 真源：`src/components/base/Select.tsx`（93 行）+ `Select.module.css`（119 行），
 * 定位 / 关闭逻辑来自 `src/components/base/anchored.ts`。每个样式块注明「对应旧版 <文件>:<行号> <选择器>」。
 *
 * 与旧版的三处硬差异：
 *   1. 旧版 `className`（`Select.tsx:19`）在 RN 不存在，等价出口是本组件的 `style`（同样只作用于触发器）。
 *   2. 旧版 `createPortal` + `position: fixed` → RN `<Modal transparent>` 里的 `position: absolute` 浮层；
 *      测量从 `useLayoutEffect` 同步改成 `measureInWindow` + `onLayout` 异步，未量到前 `opacity: 0`。
 *   3. 旧版 `transition: background-color/color 200ms ease-in-out`（`:21-23`）与 `:hover`（`:25-27`）
 *      在 RN 没有过渡/悬停：悬停只在 RN-Web / 带指针设备可触发，底色**即时**切换；
 *      时长与曲线仍取 `tokens.motion.transitionMs` / `easeStandardBezier`（旧版就是这两枚令牌）。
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

import { IconCheckOutline16, IconChevronDownOutline14 } from '../icons/index.js'
import { useTokens } from '../theme/useTokens.js'

import { pickTokens } from '../theme/tokens.js'
import { shadowStyle } from '../theme/elevation.js'
/** 静态度量（间距 / 字号阶梯与配色无关，深浅两套同值）：模块级 StyleSheet 只能读静态值 */
const metrics = pickTokens('light')

export interface SelectOption<T extends string> {
  readonly value: T
  readonly label: string
  /**
   * 语言标记（旧版 `Select.tsx:8` 的 `lang`，会落到 `<div lang>` 影响字体回退与朗读语种）。
   * RN 的 `<Text>` 没有 `lang` 属性 —— 字段为保持 API 一致而保留，实际不生效（见 gaps）。
   */
  readonly lang?: string
}

export interface SelectProps<T extends string> {
  readonly value: T
  readonly options: readonly SelectOption<T>[]
  readonly onChange: (value: T) => void
  readonly placeholder?: string
  /** 无障碍名称（旧版 `ariaLabel`，`Select.tsx:26`） */
  readonly accessibilityLabel?: string
  /** 旧版 `className`（`Select.tsx:19`）：RN 用 style，只覆盖触发器外观 */
  readonly style?: StyleProp<ViewStyle>
  readonly disabled?: boolean
  readonly testID?: string
}

/** `Select.module.css:9` `.trigger { height: 36px }`（= theme.css:11 --ds-control-height-m） */
const TRIGGER_HEIGHT = 36
/** `Select.module.css:7` `.trigger { min-width: 90px }` */
const TRIGGER_MIN_WIDTH = 90
/** `Select.module.css:10` `.trigger { padding: 0 42px 0 14px }`：右侧 42px 让出箭头位 */
const TRIGGER_PADDING_LEFT = 14
const TRIGGER_PADDING_RIGHT = 42
/** `Select.module.css:68` `.arrow { right: 14px }` */
const ARROW_RIGHT = 14
/** `Select.module.css:79` `.menu { min-width: 124px }` */
const MENU_MIN_WIDTH = 124
/** `Select.module.css:80` `.menu { max-width: 280px }` */
const MENU_MAX_WIDTH = 280
/** `Select.tsx:37` `{ align: 'end', maxHeight: 320, minSpace: 160 }` */
const MENU_MAX_HEIGHT = 320
const MENU_MIN_SPACE = 160
/** `anchored.ts:148` `Math.max(40, ...)`：面板最小高度 */
const MENU_MIN_HEIGHT = 40
/** `anchored.ts:12` `VIEWPORT_PADDING = 8` */
const VIEWPORT_PADDING = 8
/** `anchored.ts:92` 默认 `offset = 4`：浮层与触发元素的间距 */
const ANCHOR_OFFSET = 4
/** `Select.module.css:77` `.menu { z-index: 1050 }` */
const MENU_Z_INDEX = 1050
/** `Select.module.css:99` `.option { min-height: 40px }` */
const OPTION_MIN_HEIGHT = 40

interface Rect {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

/** 对应旧版 `anchored.ts:66-79` `resolveSide` */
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

export function ClassicSelect<T extends string>(props: SelectProps<T>) {
  const tokens = useTokens()
  const { width: windowWidth, height: windowHeight } = useWindowDimensions()
  const [open, setOpen] = useState(false)
  const [hovered, setHovered] = useState(false)
  const [focused, setFocused] = useState(false)
  const [anchor, setAnchor] = useState<Rect | null>(null)
  const [panel, setPanel] = useState<{ readonly width: number; readonly height: number } | null>(null)
  const anchorRef = useRef<ViewInstance>(null)
  const disabled = props.disabled === true
  // `Select.tsx:32` value 不匹配任何选项时触发器显示 placeholder
  const current = props.options.find((option) => option.value === props.value)

  const close = () => {
    setOpen(false)
    setPanel(null)
  }

  const toggle = () => {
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

  /*
   * 位置换算（对应 `anchored.ts:145-165` 带 maxHeight 的分支）：
   *   side      = resolveSide(spaceAbove, spaceBelow, 'bottom', minSpace=160)
   *   available = side 那一侧剩下的空间
   *   maxHeight = max(40, min(320, available, 内容高 + 2))
   *   align:'end' → 浮层右缘贴触发元素右缘，再按视口左边界收口（`anchored.ts:155-163`）
   */
  const placed = (() => {
    if (anchor === null) {
      return null
    }
    const spaceAbove = anchor.y - ANCHOR_OFFSET - VIEWPORT_PADDING
    const spaceBelow = windowHeight - (anchor.y + anchor.height) - ANCHOR_OFFSET - VIEWPORT_PADDING
    const side = resolveSide(spaceAbove, spaceBelow, 'bottom', MENU_MIN_SPACE)
    const available = Math.max(0, side === 'top' ? spaceAbove : spaceBelow)
    const maxHeight = Math.max(MENU_MIN_HEIGHT, Math.min(MENU_MAX_HEIGHT, available))
    // 贴右展开：right = 视口宽 − 触发元素右缘；再用面板宽度收口，保证左边缘不出界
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

  // 触发器文字色：`Select.module.css:14` 常态 label-primary；`:58` 打开态 label-tertiary（由 .open 覆盖）；
  // `:47` 禁用 label-caption；placeholder 单独一档 label-tertiary（`:62`）。
  const labelColor = disabled
    ? tokens.color.labelCaption
    : open
      ? tokens.color.textMuted
      : tokens.color.text
  const valueColor = current === undefined ? tokens.color.textMuted : labelColor

  return (
    <>
      {/* 对应旧版 `Select.module.css:1-55` `.trigger`（`<button>` → RN Pressable） */}
      <Pressable
        ref={anchorRef}
        testID={props.testID}
        disabled={disabled}
        onPress={toggle}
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
            // `:9` height: 36px（= tokens.control.height.m）
            height: TRIGGER_HEIGHT,
            // `:7` min-width: 90px / `:8` max-width: 100%
            minWidth: TRIGGER_MIN_WIDTH,
            maxWidth: '100%',
            // `:10` padding: 0 42px 0 14px
            paddingLeft: TRIGGER_PADDING_LEFT,
            paddingRight: TRIGGER_PADDING_RIGHT,
            // `:12` border-radius: 18px（= tokens.radius.capsule）
            borderRadius: tokens.radius.capsule,
            // `:13` background: var(--dsw-specific-selector)；
            // `:25-27` :hover:not(:disabled) → --dsw-alias-interactive-bg-hover-accent
            backgroundColor:
              hovered && !disabled ? tokens.color.hoverAccent : tokens.color.selectorFill,
            // `:34-44` :focus / :focus-visible → `box-shadow: inset 0 0 0 2px var(--dsw-alias-brand-primary)`
            // （`:38-40` `:focus:not(:focus-visible)` 收环 → 失焦即无环）
            boxShadow: focused ? `inset 0 0 0 2px ${tokens.color.accent}` : undefined,
            // 旧版没有按下态样式（`:1-55` 只有 hover / focus / disabled），RN 不额外造一档
          },
        ]}
      >
        {/* `:51-54` `> span:first-child { overflow: hidden; text-overflow: ellipsis }` → numberOfLines 1 */}
        <Text
          numberOfLines={1}
          ellipsizeMode="tail"
          // `:16-17` font-size 14px / line-height 22px（= tokens.type.ui）
          style={[styles.label, { color: valueColor }]}
        >
          {current ? current.label : (props.placeholder ?? '')}
        </Text>
        {/* 对应旧版 `Select.module.css:65-73` `.arrow`：
            position absolute / top 50% / right 14px / display flex / translateY(-50%) /
            color label-secondary / pointer-events none */}
        <View
          pointerEvents="none"
          style={[
            styles.arrow,
            {
              right: ARROW_RIGHT,
              // `:71` transform: translateY(-50%)：图标 14px → 上移 7
              transform: [{ translateY: -7 }],
            },
          ]}
        >
          <IconChevronDownOutline14 color={tokens.color.textSecondary} />
        </View>
      </Pressable>
      <RNModal
        visible={open && !disabled}
        transparent
        statusBarTranslucent
        animationType="none"
        // 旧版 `Select.tsx:39` `useDismiss(..., { captureEscape: true })`：Esc 只关菜单
        onRequestClose={close}
      >
        <Pressable
          style={StyleSheet.absoluteFill}
          accessibilityRole="button"
          accessibilityLabel="关闭选项面板"
          onPress={close}
        />
        {/* 对应旧版 `Select.module.css:75-91` `.menu`：
            position fixed / z-index 1050 / min-width 124px / max-width 280px / overflow-y auto /
            padding 4px / border-radius 12px / border 1px border-inverted /
            background var(--dsw-specific-menu) / box-shadow（3 层，见 gaps） */}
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
              // `:77` z-index: 1050
              zIndex: MENU_Z_INDEX,
              // `:79-80` min-width 124 / max-width 280
              minWidth: MENU_MIN_WIDTH,
              maxWidth: MENU_MAX_WIDTH,
              // `:83` padding: 4px
              padding: tokens.space.xs,
              // `:84` border-radius: 12px
              borderRadius: tokens.radius.panel,
              // `:85` border: 1px solid var(--dsw-alias-border-inverted)
              borderWidth: 1,
              borderColor: tokens.color.borderInverted,
              // `:86` background: var(--dsw-specific-menu)（theme.css:163 = --dsw-alias-bg-layer-3）
              backgroundColor: tokens.color.bgLayer3,
              // `:87-90` 三层阴影取最外层 `0 12px 32px rgba(0,0,0,.08)` = tokens.shadow.popover
              ...shadowStyle(tokens.shadow.popover),
            },
            placed ?? { top: 0, left: 0, opacity: 0 },
          ]}
          accessibilityRole="menu"
        >
          {/* `:81-82` overflow-y: auto（overscroll-behavior: contain 在 RN 无对应，见 gaps） */}
          <ScrollView
            style={placed === null ? undefined : { maxHeight: placed.maxHeight }}
            bounces={false}
            showsVerticalScrollIndicator={false}
          >
            {props.options.map((option) => (
              <SelectOptionRow
                key={option.value}
                option={option}
                selected={option.value === props.value}
                onSelect={() => {
                  // `Select.tsx:78-81` 先关面板再回调
                  close()
                  props.onChange(option.value)
                }}
              />
            ))}
          </ScrollView>
        </View>
      </RNModal>
    </>
  )
}

/** 单个选项行：抽出来只是为了让 hover 态各自独立，样式仍逐属性对表 `Select.module.css:93-113` */
function SelectOptionRow<T extends string>(props: {
  readonly option: SelectOption<T>
  readonly selected: boolean
  readonly onSelect: () => void }): ReactNode {
  const tokens = useTokens()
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
          // `:98` gap: 8px
          gap: tokens.space.sm,
          // `:99-100` min-height 40px / padding: 4px 10px
          minHeight: OPTION_MIN_HEIGHT,
          paddingVertical: tokens.space.xs,
          paddingHorizontal: tokens.space.gap,
          // `:101` border-radius: 10px
          borderRadius: tokens.radius.md,
          // `:110-112` :hover → --dsw-alias-interactive-bg-hover
          backgroundColor:
            hovered || state.pressed ? tokens.color.interactiveHover : 'transparent',
        },
      ]}
    >
      {/* `:102-104` font-size 14px / line-height 22px / color label-primary；`:105` white-space: normal */}
      <Text style={[styles.optionLabel, { color: tokens.color.text }]}>{props.option.label}</Text>
      {/* `Select.tsx:84` 选中项右侧打勾（旧版 svg 继承 `.option` 的 currentColor → 这里显式给 label-primary） */}
      {props.selected ? (
        <IconCheckOutline16 color={tokens.color.text} style={styles.check} />
      ) : null}
    </Pressable>
  )
}

const styles = StyleSheet.create({
  /** 对应旧版 `Select.module.css:1-55` `.trigger`（`display: inline-flex` + `align-items: center`） */
  trigger: {
    // `:2-4` position relative（箭头绝对定位的参照）+ inline-flex + align-items center
    position: 'relative',
    flexDirection: 'row',
    alignItems: 'center',
    // `:5` flex-shrink: 0
    flexShrink: 0,
    // `:11` border: none
    borderWidth: 0,
  },
  /** 对应旧版 `Select.module.css:16-18` `.trigger` 的文字：font-size 14 / line-height 22 / white-space nowrap */
  label: {
    fontSize: metrics.type.ui.fontSize,
    lineHeight: 22,
    // `:18` white-space: nowrap + `:51-54` 溢出省略（由 numberOfLines 承担）
    flexShrink: 1,
  },
  /** 对应旧版 `Select.module.css:65-73` `.arrow`（top 50% / right 14 / display flex / translateY(-50%)） */
  arrow: {
    position: 'absolute',
    top: '50%',
    flexDirection: 'row',
    alignItems: 'center',
  },
  /** 对应旧版 `Select.module.css:75-91` `.menu` 的定位本体（尺寸/内边距/底色/圆角/阴影见内联） */
  menu: {
    // `:76` position: fixed → RN 绝对定位（窗口坐标）
    position: 'absolute',
  },
  /** 对应旧版 `Select.module.css:93-108` `.option`（display flex / align-center / space-between） */
  option: {
    // `:95-97` display flex / align-items center / justify-content space-between
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  /** 对应旧版 `Select.module.css:102-103` `.option` 的文字：font-size 14 / line-height 22 */
  optionLabel: {
    fontSize: metrics.type.ui.fontSize,
    lineHeight: 22,
    flexShrink: 1,
  },
  /** 打勾图标不参与收缩（旧版 svg 固定 16×16） */
  check: {
    flexShrink: 0,
  },
})
