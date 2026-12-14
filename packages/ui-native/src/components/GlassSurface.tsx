/**
 * 液态玻璃 3.1 材质容器与单轮廓边缘折射原语（Tier 3 AGSL 光滑弯月面透镜折射 → Tier 2 高透提饱和模糊 → Tier 1/Nested 单轮廓边缘折射 + 连续光泽叠层）：
 *   - `@jingluo/ui-native` 保持零原生依赖，不引用模糊实现包、不比较平台身份字面量；
 *   - 当实时透镜（`liveBackdrop`）激活时一律关闭外层 RN 描边，将边框所有权唯一收口至实时层，彻底根除双层/错位边框环；
 *   - 嵌套控件、按钮、输入框与分组卡片统一通过 `liquidGlassRimStyle` 施加单外轮廓发丝封边 + Blink/Android `InsetBoxShadowDrawable` 原生内向弯月面折射亮边，100% 跟随组件自身 `borderRadius`，零双圈错位、零盒外裁切；
 *   - 紧凑胶囊与圆球控件一律采用 100% 满幅连续渐变光泽（`StyleSheet.absoluteFill` 严格跟随外轮廓裁剪），零半高内嵌胶囊与零错位横线。
 */
import { createContext, Fragment, memo, useContext, useEffect, useMemo, useRef, useSyncExternalStore, type ReactNode } from 'react'
import { StyleSheet, View, type StyleProp, type ViewProps, type ViewStyle } from 'react-native'
import { useReducedMotion } from 'react-native-reanimated'

import { isDomHost } from '../theme/elevation.js'
import type { GlassLensOptics, GlassMaterial, GlassVariant } from '../theme/tokens.js'
import { useTokens, useUiTheme } from '../theme/useTokens.js'

export type GlassSurfaceScope = 'same-window' | 'modal-window' | 'nested'
export type GlassControlSheenTone = 'clear' | 'tinted' | 'danger'
export type LiquidGlassRimTone = 'control' | 'active' | 'card' | 'field' | 'danger'

export interface LiquidGlassRimOptions {
  readonly focused?: boolean
  readonly borderWidth?: number
  readonly borderColor?: string
}

/**
 * 计算单轮廓内向边缘高光阴影串（对齐 liquidglass.onemorethink.dev 锐利发丝高光规范 + Android GPU 零软件模糊快路径）：
 *   - 严格采用 `0`（0px）模糊半径的单层内向迎光亮边：在 React Native Android `InsetBoxShadowDrawable` 中
 *     `convertedBlurRadius === 0f` 时 `shadowPaint.maskFilter` 保持 `null`，100% 走 Skia GPU 硬件双圆角路径，
 *     彻底根除 `BlurMaskFilter` 触发的 CPU 软件掩码光栅化与 120Hz 滚动掉帧；
 *   - 严格贴合宿主自身 `borderRadius`，零内缩偏移与零盒外溢出。
 */
export function liquidGlassInsetRimShadow(
  dark: boolean,
  tone: LiquidGlassRimTone = 'control',
  focused = false,
): string {
  const focusRing = focused
    ? (dark ? ', inset 0 0 0 1.4px rgba(255, 255, 255, 0.36)' : ', inset 0 0 0 1.4px rgba(0, 0, 0, 0.22)')
    : ''
  switch (tone) {
    case 'active':
      return (
        (dark
          ? 'inset 0 0.85px 0 rgba(255, 255, 255, 0.34)'
          : 'inset 0 0.85px 0 rgba(255, 255, 255, 0.96)') +
        focusRing
      )
    case 'card':
      return (
        (dark
          ? 'inset 0 0.6px 0 rgba(255, 255, 255, 0.12)'
          : 'inset 0 0.6px 0 rgba(255, 255, 255, 0.86)') +
        focusRing
      )
    case 'field':
      if (focused) {
        return dark
          ? 'inset 0 0 0 1.4px rgba(255, 255, 255, 0.34)'
          : 'inset 0 0 0 1.4px rgba(0, 0, 0, 0.20)'
      }
      return dark
        ? 'inset 0 0.65px 0 rgba(255, 255, 255, 0.15)'
        : 'inset 0 0.65px 0 rgba(255, 255, 255, 0.88)'
    case 'danger':
      return (
        (dark
          ? 'inset 0 0.75px 0 rgba(255, 196, 196, 0.24)'
          : 'inset 0 0.75px 0 rgba(255, 255, 255, 0.88)') +
        (focused ? ', inset 0 0 0 1.4px rgba(242, 90, 90, 0.42)' : '')
      )
    case 'control':
    default:
      return (
        (dark
          ? 'inset 0 0.75px 0 rgba(255, 255, 255, 0.24)'
          : 'inset 0 0.75px 0 rgba(255, 255, 255, 0.92)') +
        focusRing
      )
  }
}

export function liquidGlassRimBorderColor(
  dark: boolean,
  tone: LiquidGlassRimTone = 'control',
  focused = false,
): string {
  if (tone === 'danger') {
    return dark ? 'rgba(242, 90, 90, 0.34)' : 'rgba(229, 57, 53, 0.24)'
  }
  if (focused) {
    return dark ? 'rgba(255, 255, 255, 0.34)' : 'rgba(0, 0, 0, 0.22)'
  }
  switch (tone) {
    case 'active':
      return dark ? 'rgba(255, 255, 255, 0.24)' : 'rgba(0, 0, 0, 0.15)'
    case 'card':
      return dark ? 'rgba(255, 255, 255, 0.095)' : 'rgba(0, 0, 0, 0.055)'
    case 'field':
      return dark ? 'rgba(255, 255, 255, 0.13)' : 'rgba(0, 0, 0, 0.09)'
    case 'control':
    default:
      return dark ? 'rgba(255, 255, 255, 0.14)' : 'rgba(0, 0, 0, 0.095)'
  }
}

const STATIC_RIM_CACHE = new Map<string, ViewStyle>()

/**
 * 统一扁平化液态玻璃边缘折射描边样式：
 * 常态命中零分配静态缓存，直接附加在拥有 `borderRadius` 的按钮/芯片/圆球/输入框/卡片自身上。
 */
export function liquidGlassRimStyle(
  dark: boolean,
  tone: LiquidGlassRimTone = 'control',
  options?: LiquidGlassRimOptions,
): ViewStyle {
  const focused = options?.focused === true
  if (options?.borderWidth === undefined && options?.borderColor === undefined) {
    const cacheKey = `${dark ? 'd' : 'l'}|${tone}|${focused ? '1' : '0'}`
    const cached = STATIC_RIM_CACHE.get(cacheKey)
    if (cached !== undefined) {
      return cached
    }
    const created: ViewStyle = Object.freeze({
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: liquidGlassRimBorderColor(dark, tone, focused),
      boxShadow: liquidGlassInsetRimShadow(dark, tone, focused),
    })
    STATIC_RIM_CACHE.set(cacheKey, created)
    return created
  }
  return {
    borderWidth: options.borderWidth ?? StyleSheet.hairlineWidth,
    borderColor: options.borderColor ?? liquidGlassRimBorderColor(dark, tone, focused),
    boxShadow: liquidGlassInsetRimShadow(dark, tone, focused),
  }
}

export interface GlassControlSheenParams {
  readonly dark: boolean
  readonly tone: GlassControlSheenTone
}

export interface GlassBackdropRenderParams {
  readonly variant: GlassVariant
  readonly material: GlassMaterial
  readonly surfaceScope: GlassSurfaceScope
  readonly radius: number
  readonly intensity: number
  readonly optics: GlassLensOptics
  readonly dark: boolean
  readonly tintColor: string
  readonly specularTop: string
  readonly specularBottom: string
  readonly borderColor: string
  readonly borderTopHighlight: string
  readonly borderBottomHighlight: string
  readonly interactive: boolean
  readonly pressed: boolean
  readonly reducedMotion: boolean
}

export interface GlassViewportInsets {
  readonly top: number
  readonly bottom: number
}

export interface GlassHostAdapter {
  /** 由平台适配器提供 Tier 3（AGSL 弯月面折射透镜）或 Tier 2（实时模糊）；不支持或 `nested` 时返回 `null` */
  readonly renderBackdropLayer?: (params: GlassBackdropRenderParams) => ReactNode | null
  /** 由平台适配器提供 GPU 硬件抖动无色阶断层的环境流光底衬 */
  readonly renderAmbientBackdrop?: (dark: boolean) => ReactNode | null
  /** 由平台适配器提供 100% 贴合控件单外轮廓的满幅连续玻璃光泽（零内缩圆角错位） */
  readonly renderControlSheen?: (params: GlassControlSheenParams) => ReactNode | null
  /** 独立窗口模态对话框打开时请求宿主对底层主视图施加渐进 GPU 背景模糊；返回清理释放函数 */
  readonly acquireModalBackdropBlur?: () => () => void
  /** 同窗口全屏浮层（如 ChatSettingsSheet）打开时请求宿主仅模糊底层路由靶点 `chat-route-root`；返回清理释放函数 */
  readonly acquireRouteBackdropBlur?: () => () => void
  /** 局部悬浮顶栏与底部输入舱安全避让高度 */
  readonly viewportInsets?: GlassViewportInsets
}

export interface GlassPopoverPortal {
  readonly setLayer: (key: string, node: ReactNode | null) => void
}

interface GlassPopoverStore extends GlassPopoverPortal {
  readonly subscribe: (listener: () => void) => () => void
  readonly getSnapshot: () => readonly (readonly [string, ReactNode])[]
}

const EMPTY_POPOVER_ENTRIES: readonly (readonly [string, ReactNode])[] = Object.freeze([])

const createGlassPopoverStore = (): GlassPopoverStore => {
  const layers = new Map<string, ReactNode>()
  const listeners = new Set<() => void>()
  let snapshot: readonly (readonly [string, ReactNode])[] = EMPTY_POPOVER_ENTRIES

  const emit = (): void => {
    snapshot = layers.size === 0 ? EMPTY_POPOVER_ENTRIES : Object.freeze(Array.from(layers.entries()))
    for (const listener of listeners) {
      listener()
    }
  }

  return {
    setLayer(key, node) {
      if (node === null) {
        if (!layers.has(key)) return
        layers.delete(key)
        emit()
        return
      }
      const prev = layers.get(key)
      if (prev === node) return
      layers.set(key, node)
      emit()
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    getSnapshot: () => snapshot,
  }
}

const ZERO_VIEWPORT_INSETS: GlassViewportInsets = Object.freeze({ top: 0, bottom: 0 })
const NO_BORDER_STYLE: ViewStyle = Object.freeze({ borderWidth: 0 })
const DARK_PRESS_STYLE: ViewStyle = Object.freeze({ backgroundColor: 'rgba(255, 255, 255, 0.07)' })
const LIGHT_PRESS_STYLE: ViewStyle = Object.freeze({ backgroundColor: 'rgba(0, 0, 0, 0.045)' })
const DOM_FALLBACK_BLUR_STYLE: ViewStyle = Object.freeze({
  backdropFilter: 'blur(26px) saturate(135%)',
  WebkitBackdropFilter: 'blur(26px) saturate(135%)',
} as unknown as ViewStyle)

const renderControlSheenOrFallback = (
  host: GlassHostAdapter | null,
  _domHost: boolean,
  dark: boolean,
  tone: GlassControlSheenTone,
): ReactNode | null => host?.renderControlSheen?.({ dark, tone }) ?? null

const GlassHostContext = createContext<GlassHostAdapter | null>(null)
const GlassViewportInsetsContext = createContext<GlassViewportInsets | null>(null)
const GlassPopoverStoreContext = createContext<GlassPopoverStore | null>(null)

export function GlassPopoverScope(props: { readonly children: ReactNode }): ReactNode {
  const storeRef = useRef<GlassPopoverStore | null>(null)
  if (storeRef.current === null) {
    storeRef.current = createGlassPopoverStore()
  }
  return (
    <GlassPopoverStoreContext.Provider value={storeRef.current}>
      {props.children}
    </GlassPopoverStoreContext.Provider>
  )
}

export function GlassPopoverHost(): ReactNode {
  const store = useContext(GlassPopoverStoreContext)
  const subscribe = useMemo(
    () => store?.subscribe ?? (() => () => undefined),
    [store],
  )
  const getSnapshot = useMemo(
    () => store?.getSnapshot ?? (() => EMPTY_POPOVER_ENTRIES),
    [store],
  )
  const entries = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  if (entries.length === 0) {
    return null
  }
  return (
    <View collapsable={false} pointerEvents="box-none" style={styles.popoverHost}>
      {entries.map(([key, node]) => (
        <Fragment key={key}>{node}</Fragment>
      ))}
    </View>
  )
}

export function useGlassPopoverPortal(): GlassPopoverPortal | null {
  return useContext(GlassPopoverStoreContext)
}

export interface GlassProviderProps {
  readonly adapter: GlassHostAdapter | null
  /** 独立传递视口内边距，避免顶栏/输入舱高度变化导致所有 GlassSurface 因 adapter 引用变化级联重绘 */
  readonly viewportInsets?: GlassViewportInsets
  readonly children: ReactNode
}

export function GlassProvider(props: GlassProviderProps): ReactNode {
  const insets = props.viewportInsets ?? props.adapter?.viewportInsets ?? null
  return (
    <GlassHostContext.Provider value={props.adapter}>
      <GlassViewportInsetsContext.Provider value={insets}>
        {props.children}
      </GlassViewportInsetsContext.Provider>
    </GlassHostContext.Provider>
  )
}

export function useGlassHost(): GlassHostAdapter | null {
  return useContext(GlassHostContext)
}

export function useGlassViewportInsets(): GlassViewportInsets {
  const dedicated = useContext(GlassViewportInsetsContext)
  const host = useContext(GlassHostContext)
  return dedicated ?? host?.viewportInsets ?? ZERO_VIEWPORT_INSETS
}

export function useGlassAmbientBackdrop(dark: boolean): ReactNode | null {
  const host = useGlassHost()
  const isLiquid = useUiTheme() === 'liquid-glass'
  return useMemo(() => (isLiquid ? host?.renderAmbientBackdrop?.(dark) ?? null : null), [dark, host, isLiquid])
}

/**
 * 100% 满幅贴合外轮廓的连续液态玻璃表面光泽：
 * 使用 `StyleSheet.absoluteFill` 铺满父控件并仅受父控件自身 `borderRadius + overflow: 'hidden'` 裁剪，
 * 零半高内嵌圆角盒、零水平截断线、零双圈错位。
 */
export function useGlassControlSheen(
  dark: boolean,
  tone: GlassControlSheenTone = 'clear',
): ReactNode | null {
  const host = useGlassHost()
  const isLiquid = useUiTheme() === 'liquid-glass'
  const domHost = isDomHost()
  return useMemo(
    () => (isLiquid ? renderControlSheenOrFallback(host, domHost, dark, tone) : null),
    [dark, domHost, host, isLiquid, tone],
  )
}

function useHostBackdropBlurEffect(
  active: boolean,
  acquireKey: 'acquireModalBackdropBlur' | 'acquireRouteBackdropBlur',
): void {
  const host = useGlassHost()
  const isLiquid = useUiTheme() === 'liquid-glass'
  const reducedMotion = useReducedMotion() === true
  useEffect(() => {
    const acquire = host?.[acquireKey]
    if (!isLiquid || !active || reducedMotion || acquire === undefined) {
      return
    }
    return acquire()
  }, [acquireKey, active, host, isLiquid, reducedMotion])
}

/**
 * 供独立系统窗口重模态弹层（Modal 对话框）声明激活态：
 * 在 Android 12+ 上由宿主引用计数平滑渐进/渐退主窗口硬件背景模糊。
 * 注意：轻量级局部下拉与锚定菜单（Select / Menu / 模型小浮层）不得调用本钩子，以免模糊用户正在查看的底层表单。
 */
export function useGlassModalBackdropEffect(active: boolean): void {
  useHostBackdropBlurEffect(active, 'acquireModalBackdropBlur')
}

/**
 * 供同窗口顶层浮层（如 ChatSettingsSheet）声明激活态：
 * 仅对底层 `chat-route-root` 施加渐进模糊而不模糊浮层自身，且关闭瞬间与退场动画并行解模糊。
 */
export function useGlassRouteBackdropEffect(active: boolean): void {
  useHostBackdropBlurEffect(active, 'acquireRouteBackdropBlur')
}

export interface GlassSurfaceProps {
  readonly variant?: GlassVariant
  /**
   * 光学材质档位：
   *  - `'clear'`：高透低模糊强折射水晶（悬浮顶栏胶囊、分段水滴滑块、回底球）
   *  - `'regular'`：通透冰霜浮层（底部输入主舱、Toast、设置/抽屉面板）
   *  - `'tinted'`：高对比中性高光玻璃（选中态功能芯片、主行动发送球）
   */
  readonly material?: GlassMaterial
  /**
   * 采样作用域：
   *  - `'same-window'`：同窗口顶层悬浮胶囊，参与实时折射/模糊采样；
   *  - `'nested'`：已处于父级毛玻璃舱内的子控件（如分段水滴滑块、输入框内的芯片与发送球），走单轮廓满幅晶体光泽；
   *  - `'modal-window'`：独立原生 Modal 窗口（外层 `elevation: 0` + 底层窗口 18dp 硬件模糊）。
   */
  readonly surfaceScope?: GlassSurfaceScope
  readonly radius?: number
  readonly tintColor?: string
  readonly fallbackBackgroundColor?: string
  readonly borderColor?: string
  readonly bordered?: boolean
  readonly interactive?: boolean
  readonly pressed?: boolean
  readonly style?: StyleProp<ViewStyle>
  readonly pointerEvents?: ViewProps['pointerEvents']
  readonly testID?: string
  readonly children?: ReactNode
}

const defaultMaterialOf = (variant: GlassVariant): GlassMaterial => {
  switch (variant) {
    case 'control':
      return 'clear'
    case 'capsule':
    case 'popup':
    case 'dialog':
    case 'toast':
    default:
      return 'regular'
  }
}

const defaultRadiusOf = (
  variant: GlassVariant,
  glassRadius: {
    readonly toast: number
    readonly popup: number
    readonly popover: number
    readonly card: number
    readonly dialog: number
    readonly pill: number
  },
): number => {
  switch (variant) {
    case 'toast':
      return glassRadius.toast
    case 'popup':
      return glassRadius.popup
    case 'dialog':
      return glassRadius.dialog
    case 'capsule':
      return glassRadius.card
    case 'control':
    default:
      return glassRadius.pill
  }
}

const blurIntensityOf = (
  variant: GlassVariant,
  material: GlassMaterial,
  intensity: { readonly control: number; readonly capsule: number; readonly popup: number; readonly toast: number },
): number => {
  if (material === 'clear') {
    return Math.min(intensity.control, 16)
  }
  switch (variant) {
    case 'toast':
      return intensity.toast
    case 'popup':
    case 'dialog':
      return intensity.popup
    case 'capsule':
      return intensity.capsule
    case 'control':
    default:
      return intensity.control
  }
}

export const GlassSurface = memo(function GlassSurface(props: GlassSurfaceProps): ReactNode {
  const tokens = useTokens()
  const host = useGlassHost()
  const reducedMotion = useReducedMotion() === true
  const domHost = isDomHost()
  const isDark = tokens.scheme === 'dark'
  const variant = props.variant ?? 'control'
  const material = props.material ?? defaultMaterialOf(variant)
  const surfaceScope = props.surfaceScope ?? 'same-window'
  const radius = props.radius ?? defaultRadiusOf(variant, tokens.glass.radius)
  const bordered = props.bordered !== false
  const interactive = props.interactive === true
  const pressed = props.pressed === true

  const palette = tokens.glass.surface
  const resolvedTint =
    props.tintColor ??
    (variant === 'toast'
      ? palette.tier2ToastTint
      : material === 'clear'
        ? palette.clearTint
        : material === 'tinted'
          ? palette.tintedChipTint
          : palette.tier2Tint)

  // 独立窗口弹层与对话框采用纯净无色偏中性白玻璃（#F8F8F8）与深炭烟熏玻璃（#1E1E1E）
  const isSheetOrPopup = variant === 'dialog' || variant === 'popup' || surfaceScope === 'modal-window'
  const resolvedTier1Bg =
    props.fallbackBackgroundColor ??
    (variant === 'toast'
      ? palette.tier1ToastBg
      : isSheetOrPopup
        ? (isDark ? 'rgba(30, 30, 30, 0.92)' : 'rgba(248, 248, 248, 0.92)')
        : material === 'tinted'
          ? (props.tintColor ?? palette.tintedChipTint)
          : palette.tier1Bg)

  const rimTone: LiquidGlassRimTone =
    variant === 'dialog' || variant === 'popup' || variant === 'capsule'
      ? 'card'
      : material === 'tinted'
        ? 'active'
        : 'control'

  const uniformBorderColor =
    props.borderColor ?? liquidGlassRimBorderColor(isDark, rimTone)

  const topLeftHighlight = material === 'tinted' ? palette.tintedBorderHighlight : palette.borderTopHighlight
  const bottomRightHighlight = material === 'tinted' ? palette.tintedBorderHighlight : palette.borderBottomHighlight
  const optics = tokens.glass.optics[material]

  const liveBackdrop = useMemo(() => {
    if (surfaceScope === 'nested' || host?.renderBackdropLayer === undefined || reducedMotion) {
      return null
    }
    return host.renderBackdropLayer({
      variant,
      material,
      surfaceScope,
      radius,
      intensity: blurIntensityOf(variant, material, tokens.glass.blurIntensity),
      optics,
      dark: isDark,
      tintColor: resolvedTint,
      specularTop: palette.specularTop,
      specularBottom: palette.specularBottom,
      borderColor: bordered ? uniformBorderColor : 'transparent',
      borderTopHighlight: topLeftHighlight,
      borderBottomHighlight: bottomRightHighlight,
      interactive,
      pressed,
      reducedMotion,
    })
  }, [
    host,
    reducedMotion,
    variant,
    material,
    surfaceScope,
    radius,
    tokens.glass.blurIntensity,
    optics,
    isDark,
    resolvedTint,
    palette.specularTop,
    palette.specularBottom,
    bordered,
    uniformBorderColor,
    topLeftHighlight,
    bottomRightHighlight,
    interactive,
    pressed,
  ])

  const ambientBackdrop = useMemo(
    () => (liveBackdrop === null && isSheetOrPopup ? host?.renderAmbientBackdrop?.(isDark) ?? null : null),
    [host, isDark, isSheetOrPopup, liveBackdrop],
  )

  const controlSheen = useMemo(
    () =>
      liveBackdrop === null && variant === 'control'
        ? renderControlSheenOrFallback(host, domHost, isDark, material === 'tinted' ? 'tinted' : 'clear')
        : null,
    [domHost, host, isDark, liveBackdrop, material, variant],
  )

  // 单一轮廓描边铁律：当 `liveBackdrop !== null` 时，边框由 `liveBackdrop` 在 0px 外边界唯一绘制，
  // 外层 `root` 一律 `borderWidth: 0`，彻底消灭 padding-box 内缩 1px 引发的双层错位白圈；
  // 当 `liveBackdrop === null`（嵌套控件、弹层或 Tier 1 回退）时，外层 `root` 统一施加单轮廓边缘折射亮边。
  const borderStyle: ViewStyle =
    !bordered || liveBackdrop !== null
      ? NO_BORDER_STYLE
      : liquidGlassRimStyle(isDark, rimTone, { borderColor: uniformBorderColor })

  const domFallbackBlur = domHost && liveBackdrop === null && isSheetOrPopup && !reducedMotion ? DOM_FALLBACK_BLUR_STYLE : null

  return (
    <View
      collapsable={false}
      testID={props.testID}
      pointerEvents={props.pointerEvents}
      style={[
        styles.root,
        { borderRadius: radius },
        liveBackdrop === null ? { backgroundColor: resolvedTier1Bg } : null,
        domFallbackBlur,
        borderStyle,
        props.style,
      ]}
    >
      {liveBackdrop !== null ? (
        liveBackdrop
      ) : (
        <View pointerEvents="none" style={[StyleSheet.absoluteFill, { zIndex: 0 }]}>
          {ambientBackdrop}
          {controlSheen}
          {pressed ? (
            <View
              style={[
                StyleSheet.absoluteFill,
                isDark ? DARK_PRESS_STYLE : LIGHT_PRESS_STYLE,
              ]}
            />
          ) : null}
        </View>
      )}
      {props.children}
    </View>
  )
})

const styles = StyleSheet.create({
  root: {
    overflow: 'hidden',
  },
  popoverHost: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    zIndex: 60,
  },
})
