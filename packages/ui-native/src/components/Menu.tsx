import { useUiTheme } from '../theme/useTokens.js'
import { ClassicMenu } from './MenuClassic.js'
/**
 * 点击展开的下拉菜单（锚定浮层）。
 *
 * 真源：`src/components/base/Menu.tsx`（65 行）+ `Menu.module.css`（53 行），
 * 定位 / 关闭逻辑来自 `src/components/base/anchored.ts:85-209`（`useAnchoredPosition`）
 * 与 `:212-250`（`useDismiss`）。
 */
import { cloneElement, isValidElement, useCallback, useEffect, useRef, useState, type ReactElement, type ReactNode } from 'react'
import {
  Modal as RNModal,
  Pressable,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
  type ViewInstance,
} from 'react-native'

import { elevationStyle } from '../theme/elevation.js'
import { pickTokens } from '../theme/tokens.js'
import { useTokens } from '../theme/useTokens.js'
import { GlassSurface } from './GlassSurface.js'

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
const MENU_MIN_WIDTH = 132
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

export function Menu(props: MenuProps) {
  const uiTheme = useUiTheme()
  return uiTheme === 'liquid-glass' ? <LiquidGlassMenu {...props} /> : <ClassicMenu {...props} />
}

function LiquidGlassMenu(props: MenuProps) {
  const tokens = useTokens()
  const isDark = tokens.scheme === 'dark'
  const { width: windowWidth, height: windowHeight } = useWindowDimensions()
  const [open, setOpen] = useState(false)
  // 轻量锚定操作菜单保持底层界面 100% 清晰，不触发全屏背景模糊
  const [anchor, setAnchor] = useState<Rect | null>(null)
  const [modalRootRect, setModalRootRect] = useState<Rect | null>(null)
  const [panel, setPanel] = useState<{ readonly width: number; readonly height: number } | null>(null)
  const [hoveredKey, setHoveredKey] = useState<string | null>(null)
  const anchorRef = useRef<ViewInstance>(null)
  const modalRootRef = useRef<ViewInstance>(null)

  const close = useCallback(() => {
    setOpen(false)
    setPanel(null)
    setModalRootRect(null)
    setHoveredKey(null)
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

  useEffect(() => {
    if (open) {
      syncModalCoordinates()
    }
  }, [open, windowWidth, windowHeight, syncModalCoordinates])

  const placed = (() => {
    if (anchor === null || panel === null) {
      return null
    }
    const rootX = modalRootRect?.x ?? 0
    const rootY = modalRootRect?.y ?? 0
    const viewportW = modalRootRect !== null && modalRootRect.width > 0 ? modalRootRect.width : windowWidth
    const viewportH = modalRootRect !== null && modalRootRect.height > 0 ? modalRootRect.height : windowHeight
    const relX = anchor.x - rootX
    const relY = anchor.y - rootY
    const spaceAbove = relY - ANCHOR_OFFSET - VIEWPORT_PADDING
    const spaceBelow = viewportH - (relY + anchor.height) - ANCHOR_OFFSET - VIEWPORT_PADDING
    const side = resolveSide(spaceAbove, spaceBelow, 'bottom', panel.height)
    const top =
      side === 'top'
        ? Math.max(VIEWPORT_PADDING, relY - ANCHOR_OFFSET - panel.height)
        : relY + anchor.height + ANCHOR_OFFSET
    const left = Math.max(
      VIEWPORT_PADDING,
      Math.min(relX + ANCHOR_ALIGN_OFFSET, viewportW - panel.width - VIEWPORT_PADDING)
    )
    return { top, left }
  })()

  return (
    <>
      <View ref={anchorRef} collapsable={false} style={styles.anchor}>
        {props.children({ open, toggle })}
      </View>
      {open ? (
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
            testID={props.testID}
            style={StyleSheet.absoluteFill}
            accessibilityRole="button"
            accessibilityLabel="关闭菜单"
            onPress={close}
          />
          <GlassSurface
            variant="popup"
            material="regular"
            surfaceScope="modal-window"
            radius={20}
            style={[
              styles.menu,
              {
                zIndex: MENU_Z_INDEX,
                minWidth: MENU_MIN_WIDTH,
                padding: 6,
                ...elevationStyle({
                  color: isDark ? 'rgba(0, 0, 0, 0.56)' : 'rgba(15, 23, 42, 0.16)',
                  offsetHeight: 10,
                  radius: 28,
                  opacity: isDark ? 0.4 : 0.11,
                  elevation: 0,
                }),
              },
              placed ?? { top: 0, left: 0, opacity: 0 },
            ]}
          >
            <View
              onLayout={(event) => {
                const { width, height } = event.nativeEvent.layout
                setPanel((prev) =>
                  prev !== null && prev.width === width && prev.height === height
                    ? prev
                    : { width, height },
                )
              }}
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
                      close()
                      option.onSelect()
                    }}
                    style={(state) => [
                      styles.option,
                      {
                        gap: tokens.space.sm,
                        paddingVertical: tokens.space.sm,
                        paddingHorizontal: tokens.space.gap,
                        borderRadius: 13,
                        backgroundColor:
                          active || state.pressed
                            ? isDanger
                              ? tokens.color.hoverDanger
                              : (isDark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(15, 23, 42, 0.048)')
                            : 'transparent',
                      },
                    ]}
                  >
                    <View style={styles.icon}>
                      {renderIcon(option.icon, isDanger ? tokens.color.danger : tokens.color.text)}
                    </View>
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
          </GlassSurface>
        </View>
      </RNModal>
      ) : null}
    </>
  )
}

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
  anchor: {
    flexDirection: 'row',
    alignSelf: 'flex-start',
  },
  menu: {
    position: 'absolute',
  },
  option: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  icon: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  optionLabel: {
    fontSize: metrics.type.ui.fontSize,
    lineHeight: 24,
  },
  glyph: {
    fontSize: ICON_FONT_SIZE,
  },
})
