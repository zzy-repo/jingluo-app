import {
  GlassPopoverHost,
  GlassPopoverScope,
  GlassProvider,
  isDomHost,
  liquidGlassInsetRimShadow,
  type LiquidGlassRimTone,
  useTokens,
  useUiTheme,
  type GlassBackdropRenderParams,
  type GlassControlSheenParams,
  type GlassHostAdapter,
  type GlassViewportInsets,
} from '@jingluo/ui-native'
import { BlurTargetView, BlurView } from 'expo-blur'
import { LinearGradient } from 'expo-linear-gradient'
import { useCallback, useEffect, useMemo, useRef, useState, type ComponentRef, type MutableRefObject, type ReactNode } from 'react'
import { Platform, StyleSheet, View, type LayoutChangeEvent, type StyleProp, type ViewStyle } from 'react-native'

import { loadLiquidGlassNativeSuite } from '../../../modules/jingluo-native/src/LiquidGlassNativeViews.js'
import { parseAndroidApiLevel, resolveGlassTier } from './glassTierPolicy.js'

const MODAL_BACKDROP_BLUR_RADIUS_DP = 18
const CHAT_ROUTE_BLUR_TARGET_ID = 'chat-route-root'
const MAIN_ROUTE_BLUR_TARGET_ID = 'main-route-root'
const ANDROID_API_LEVEL: number | null = Platform.OS === 'android' ? parseAndroidApiLevel(Platform.Version) : null

let activeModalBlurCount = 0
const activeTargetBlurCounts = new Map<string, number>()
const targetBlurListeners = new Map<string, Set<() => void>>()

const notifyTargetBlurListeners = (targetId: string): void => {
  const listeners = targetBlurListeners.get(targetId)
  if (!listeners) return
  for (const fn of listeners) {
    fn()
  }
}

const subscribeTargetBlur = (targetId: string, listener: () => void): (() => void) => {
  let set = targetBlurListeners.get(targetId)
  if (!set) {
    set = new Set()
    targetBlurListeners.set(targetId, set)
  }
  set.add(listener)
  return () => {
    set?.delete(listener)
    if (set && set.size === 0) {
      targetBlurListeners.delete(targetId)
    }
  }
}

const acquireNamedTargetBackdropBlur = (targetId: string): (() => void) => {
  if (isDomHost()) {
    const nextCount = (activeTargetBlurCounts.get(targetId) ?? 0) + 1
    activeTargetBlurCounts.set(targetId, nextCount)
    if (nextCount === 1) {
      notifyTargetBlurListeners(targetId)
    }
    let released = false
    return () => {
      if (released) return
      released = true
      const remaining = Math.max(0, (activeTargetBlurCounts.get(targetId) ?? 1) - 1)
      if (remaining === 0) {
        activeTargetBlurCounts.delete(targetId)
        notifyTargetBlurListeners(targetId)
      } else {
        activeTargetBlurCounts.set(targetId, remaining)
      }
    }
  }
  if (Platform.OS !== 'android' || ANDROID_API_LEVEL === null || ANDROID_API_LEVEL < 31) {
    return () => undefined
  }
  const suite = loadLiquidGlassNativeSuite()
  if (suite === null) {
    return () => undefined
  }
  const nextCount = (activeTargetBlurCounts.get(targetId) ?? 0) + 1
  activeTargetBlurCounts.set(targetId, nextCount)
  if (nextCount === 1) {
    suite.setTargetBackdropBlur(targetId, MODAL_BACKDROP_BLUR_RADIUS_DP)
  }
  let released = false
  return () => {
    if (released) return
    released = true
    const remaining = Math.max(0, (activeTargetBlurCounts.get(targetId) ?? 1) - 1)
    if (remaining === 0) {
      activeTargetBlurCounts.delete(targetId)
      suite.setTargetBackdropBlur(targetId, 0)
    } else {
      activeTargetBlurCounts.set(targetId, remaining)
    }
  }
}

export const acquireChatRouteBackdropBlur = (): (() => void) =>
  acquireNamedTargetBackdropBlur(CHAT_ROUTE_BLUR_TARGET_ID)

export const acquireMainRouteBackdropBlur = (): (() => void) =>
  acquireNamedTargetBackdropBlur(MAIN_ROUTE_BLUR_TARGET_ID)

/**
 * 同窗口 Expo Router `transparentModal` 路由栈（如 `(main)` 下的 `/settings`、`/models`、`/wallet`）专用背景模糊钩子：
 * 仅对已注册的底层主聊天路由容器 `chat-route-root`（`app/index.tsx`）施加 18dp GPU 渐进模糊，
 * 绝不模糊 `android.R.id.content`，从而保证前景的设置/模型/钱包/登录/会话页 100% 清晰锐利。
 */
export function useInWindowRouteBackdropBlur(active: boolean): void {
  const isLiquid = useUiTheme() === 'liquid-glass'
  useEffect(() => {
    if (!isLiquid || !active) {
      return
    }
    return acquireChatRouteBackdropBlur()
  }, [active, isLiquid])
}

/**
 * `(auth)` 透明弹层栈（`/login`、`/register`、`/forgot-password`、`/two-factor`）专用背景模糊钩子：
 * 同时对底层 `chat-route-root` 与可能仍挂载在底下的 `(main)` 路由栈 `main-route-root` 施加 18dp GPU 模糊，
 * 既彻底消除顶部死黑/死灰不透明挡板，又避免底层 `/wallet` 或 `/settings` 清晰文字穿透半透明登录玻璃面板。
 */
export function useInWindowAuthBackdropBlur(active: boolean): void {
  const isLiquid = useUiTheme() === 'liquid-glass'
  useEffect(() => {
    if (!isLiquid || !active) {
      return
    }
    const releaseChat = acquireChatRouteBackdropBlur()
    const releaseMain = acquireMainRouteBackdropBlur()
    return () => {
      releaseMain()
      releaseChat()
    }
  }, [active, isLiquid])
}

function NamedRouteBlurTarget(props: {
  readonly targetId: string
  readonly style?: StyleProp<ViewStyle>
  readonly children: ReactNode
}): ReactNode {
  const domHost = isDomHost()
  const [domBlurred, setDomBlurred] = useState(
    () => domHost && (activeTargetBlurCounts.get(props.targetId) ?? 0) > 0,
  )
  useEffect(() => {
    if (!domHost) return
    const sync = () => {
      setDomBlurred((activeTargetBlurCounts.get(props.targetId) ?? 0) > 0)
    }
    sync()
    return subscribeTargetBlur(props.targetId, sync)
  }, [domHost, props.targetId])

  const nativeSuite = useMemo(
    () => (Platform.OS === 'android' && !domHost ? loadLiquidGlassNativeSuite() : null),
    [domHost],
  )
  const NativeTargetView = nativeSuite?.TargetView ?? null
  if (NativeTargetView !== null) {
    return (
      <NativeTargetView targetId={props.targetId} style={props.style}>
        {props.children}
      </NativeTargetView>
    )
  }
  const domBlurStyle = domHost && domBlurred
    ? ({
        filter: `blur(${MODAL_BACKDROP_BLUR_RADIUS_DP}px)`,
        transition: 'filter 180ms cubic-bezier(0.22, 1, 0.36, 1)',
      } as unknown as ViewStyle)
    : null
  return <View collapsable={false} style={[props.style, domBlurStyle]}>{props.children}</View>
}

export function ChatRouteBlurTarget(props: { readonly style?: StyleProp<ViewStyle>; readonly children: ReactNode }): ReactNode {
  return (
    <NamedRouteBlurTarget targetId={CHAT_ROUTE_BLUR_TARGET_ID} style={props.style}>
      {props.children}
    </NamedRouteBlurTarget>
  )
}

export function MainRouteBlurTarget(props: { readonly style?: StyleProp<ViewStyle>; readonly children: ReactNode }): ReactNode {
  return (
    <NamedRouteBlurTarget targetId={MAIN_ROUTE_BLUR_TARGET_ID} style={props.style}>
      {props.children}
    </NamedRouteBlurTarget>
  )
}

export const acquireSharedModalBackdropBlur = (): (() => void) => {
  if (Platform.OS !== 'android' || ANDROID_API_LEVEL === null || ANDROID_API_LEVEL < 31) {
    return () => undefined
  }
  const suite = loadLiquidGlassNativeSuite()
  if (suite === null) {
    return () => undefined
  }
  activeModalBlurCount += 1
  if (activeModalBlurCount === 1) {
    suite.setBackdropModalBlur(MODAL_BACKDROP_BLUR_RADIUS_DP)
  }
  let released = false
  return () => {
    if (released) return
    released = true
    activeModalBlurCount = Math.max(0, activeModalBlurCount - 1)
    if (activeModalBlurCount === 0) {
      suite.setBackdropModalBlur(0)
    }
  }
}

export function AmbientAuroraWash(_props: { readonly dark: boolean; readonly intensity?: number }): ReactNode {
  return null
}

const renderAmbientBackdropNode = (_dark: boolean): ReactNode => null

const renderControlSheenNode = (params: GlassControlSheenParams): ReactNode => {
  const colors: readonly [string, string, string] =
    params.tone === 'danger'
      ? params.dark
        ? ['rgba(255, 200, 200, 0.09)', 'rgba(255, 255, 255, 0.01)', 'rgba(242, 90, 90, 0.04)']
        : ['rgba(255, 255, 255, 0.52)', 'rgba(255, 255, 255, 0.08)', 'rgba(229, 57, 53, 0.04)']
      : params.tone === 'tinted'
        ? params.dark
          ? ['rgba(255, 255, 255, 0.10)', 'rgba(255, 255, 255, 0.015)', 'rgba(255, 255, 255, 0.045)']
          : ['rgba(255, 255, 255, 0.62)', 'rgba(255, 255, 255, 0.12)', 'rgba(255, 255, 255, 0.28)']
        : params.dark
          ? ['rgba(255, 255, 255, 0.075)', 'rgba(255, 255, 255, 0.01)', 'rgba(255, 255, 255, 0.03)']
          : ['rgba(255, 255, 255, 0.50)', 'rgba(255, 255, 255, 0.08)', 'rgba(255, 255, 255, 0.22)']
  return (
    <LinearGradient
      pointerEvents="none"
      colors={colors}
      locations={[0, 0.48, 1]}
      start={{ x: 0.08, y: 0 }}
      end={{ x: 0.85, y: 1 }}
      style={StyleSheet.absoluteFill}
    />
  )
}

const rimToneOfBackdropParams = (params: GlassBackdropRenderParams): LiquidGlassRimTone =>
  params.variant === 'dialog' || params.variant === 'popup' || params.variant === 'capsule'
    ? 'card'
    : params.material === 'tinted'
      ? 'active'
      : 'control'

const renderDomBackdropGlass = (params: GlassBackdropRenderParams): ReactNode => {
  const blurPx = Math.max(14, Math.round(params.optics.blurDp * 1.35))
  const webBackdropStyle = {
    backdropFilter: `blur(${blurPx}px) saturate(135%)`,
    WebkitBackdropFilter: `blur(${blurPx}px) saturate(135%)`,
  } as unknown as ViewStyle
  const rimTone = rimToneOfBackdropParams(params)

  return (
    <View pointerEvents="none" style={[StyleSheet.absoluteFill, { zIndex: 0, borderRadius: params.radius, overflow: 'hidden' }, webBackdropStyle]}>
      <View pointerEvents="none" style={[StyleSheet.absoluteFill, { backgroundColor: params.tintColor }]} />
      <LinearGradient
        pointerEvents="none"
        colors={
          params.dark
            ? ['rgba(255, 255, 255, 0.08)', 'rgba(255, 255, 255, 0.012)', 'rgba(255, 255, 255, 0.035)']
            : ['rgba(255, 255, 255, 0.54)', 'rgba(255, 255, 255, 0.10)', 'rgba(255, 255, 255, 0.22)']
        }
        locations={[0, 0.46, 1]}
        start={{ x: 0.08, y: 0 }}
        end={{ x: 0.86, y: 1 }}
        style={StyleSheet.absoluteFill}
      />
      {params.borderColor !== 'transparent' ? (
        <View
          pointerEvents="none"
          style={[
            StyleSheet.absoluteFill,
            {
              borderRadius: params.radius,
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: params.borderColor,
              boxShadow: liquidGlassInsetRimShadow(params.dark, rimTone),
            },
          ]}
        />
      ) : null}
    </View>
  )
}

/**
 * 统一渲染 `DrawerGlassViewport` 与 `ChatGlassViewport` 的分层折射背景（Tier 3 AGSL 透镜 / Web backdrop-filter / Tier 2 BlurView）：
 * 消除两套视口中的重复分层分发代码，保持单一权威实现。
 */
function renderTieredViewportBackdropLayer(options: {
  readonly params: GlassBackdropRenderParams
  readonly targetId: string
  readonly enabled: boolean
  readonly allowDomBackdrop: boolean
  readonly nativeSuite: ReturnType<typeof loadLiquidGlassNativeSuite>
  readonly targetMounted: boolean
  readonly blurTargetRef: MutableRefObject<ComponentRef<typeof BlurTargetView> | null>
}): ReactNode | null {
  const { params, targetId, enabled, allowDomBackdrop, nativeSuite, targetMounted, blurTargetRef } = options
  if (params.surfaceScope === 'nested') {
    return null
  }
  const domHost = isDomHost()
  const hasNativeLens = nativeSuite !== null
  const hasValidTarget = hasNativeLens || (targetMounted && blurTargetRef.current !== null)
  const tier = resolveGlassTier({
    os: Platform.OS,
    androidApiLevel: ANDROID_API_LEVEL,
    isDom: domHost,
    reducedMotion: params.reducedMotion,
    lowPower: false,
    hasBlurTarget: hasValidTarget,
    hasNativeLens,
    surfaceScope: params.surfaceScope,
    variant: params.variant,
  })

  if ((tier === 'tier3' || tier === 'tier2') && nativeSuite !== null) {
    const NativeLensView = nativeSuite.LensView
    const isAgslTier = tier === 'tier3'
    return (
      <View pointerEvents="none" style={StyleSheet.absoluteFill}>
        <NativeLensView
          pointerEvents="none"
          targetId={targetId}
          progressiveEdge={0}
          cornerRadius={params.radius}
          blurRadius={params.optics.blurDp}
          bevelWidth={params.optics.bevelDp}
          refraction={isAgslTier ? params.optics.refractionDp : 0}
          dispersion={isAgslTier ? params.optics.dispersion : 0}
          saturation={params.optics.saturation}
          rimIntensity={params.optics.rimIntensity}
          darkMode={params.dark}
          tintColor={params.tintColor}
          interactive={params.interactive}
          pressed={params.pressed}
          enabled={enabled}
          style={StyleSheet.absoluteFill}
        />
      </View>
    )
  }

  if (domHost && !params.reducedMotion && allowDomBackdrop) {
    return renderDomBackdropGlass(params)
  }

  if (!allowDomBackdrop) {
    return null
  }

  if (tier !== 'tier2') {
    return null
  }

  return (
    <View collapsable={false} pointerEvents="none" style={[StyleSheet.absoluteFill, { borderRadius: params.radius, overflow: 'hidden' }]}>
      <BlurView
        blurTarget={blurTargetRef}
        blurMethod={Platform.OS === 'android' ? 'dimezisBlurView' : undefined}
        tint="default"
        intensity={params.intensity}
        style={StyleSheet.absoluteFill}
      />
      <View pointerEvents="none" style={[StyleSheet.absoluteFill, { backgroundColor: params.tintColor }]} />
      {params.borderColor !== 'transparent' ? (
        <View
          pointerEvents="none"
          style={[
            StyleSheet.absoluteFill,
            {
              borderRadius: params.radius,
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: params.borderColor,
              boxShadow: liquidGlassInsetRimShadow(params.dark, rimToneOfBackdropParams(params)),
            },
          ]}
        />
      ) : null}
    </View>
  )
}

function ProgressiveViewportEdgeBlur(props: {
  readonly targetId?: string
  readonly position: 'top' | 'bottom'
  readonly height: number
  readonly dark: boolean
  readonly enabled?: boolean
  readonly baseRgb?: string
  readonly mistPeakAlpha?: number
  readonly plateauRatio?: number
  readonly blurRadius?: number
  readonly saturation?: number
  readonly nativeSuite: ReturnType<typeof loadLiquidGlassNativeSuite>
}): ReactNode {
  if (props.height <= 0) {
    return null
  }
  const isTop = props.position === 'top'
  const targetId = props.targetId ?? 'chat-primary'
  const rgb = props.baseRgb ?? (props.dark ? '21, 21, 23' : '255, 255, 255')
  const peakAlpha = props.mistPeakAlpha ?? (props.dark ? 0.78 : 0.80)
  const midAlpha = +(peakAlpha * 0.46).toFixed(3)
  const plateau = props.plateauRatio ?? 0
  const resolvedBlur = props.blurRadius ?? 15
  const resolvedSaturation = props.saturation ?? 1.24

  const edgeStyle: ViewStyle = isTop
    ? { position: 'absolute', top: 0, left: 0, right: 0, height: props.height, zIndex: 5 }
    : { position: 'absolute', bottom: 0, left: 0, right: 0, height: props.height, zIndex: 5 }

  const nativeTintAlpha = props.mistPeakAlpha !== undefined ? peakAlpha : (props.dark ? 0.68 : 0.72)
  const mistTint = `rgba(${rgb}, ${nativeTintAlpha.toFixed(3)})`

  if (
    Platform.OS === 'android' &&
    !isDomHost() &&
    props.nativeSuite !== null &&
    ANDROID_API_LEVEL !== null &&
    ANDROID_API_LEVEL >= 33
  ) {
    const NativeLensView = props.nativeSuite.LensView
    return (
      <View pointerEvents="none" style={edgeStyle}>
        <NativeLensView
          pointerEvents="none"
          targetId={targetId}
          progressiveEdge={isTop ? 1 : 2}
          edgePlateau={plateau}
          cornerRadius={0}
          blurRadius={resolvedBlur}
          bevelWidth={0}
          refraction={0}
          dispersion={0}
          saturation={resolvedSaturation}
          rimIntensity={0}
          darkMode={props.dark}
          tintColor={mistTint}
          interactive={false}
          pressed={false}
          enabled={props.enabled !== false}
          style={StyleSheet.absoluteFill}
        />
      </View>
    )
  }

  const shoulderAlpha = +(peakAlpha * 0.90).toFixed(3)
  const gradientColors: readonly [string, string, ...string[]] = plateau > 0
    ? isTop
      ? [`rgba(${rgb}, ${peakAlpha})`, `rgba(${rgb}, ${shoulderAlpha})`, `rgba(${rgb}, ${midAlpha})`, `rgba(${rgb}, 0)`]
      : [`rgba(${rgb}, 0)`, `rgba(${rgb}, ${midAlpha})`, `rgba(${rgb}, ${shoulderAlpha})`, `rgba(${rgb}, ${peakAlpha})`]
    : isTop
      ? [`rgba(${rgb}, ${peakAlpha})`, `rgba(${rgb}, ${midAlpha})`, `rgba(${rgb}, 0)`]
      : [`rgba(${rgb}, 0)`, `rgba(${rgb}, ${midAlpha})`, `rgba(${rgb}, ${peakAlpha})`]

  const gradientLocations: readonly [number, number, ...number[]] = plateau > 0
    ? isTop
      ? [0, plateau, +(plateau + (1 - plateau) * 0.52).toFixed(2), 1]
      : [0, +((1 - plateau) * 0.48).toFixed(2), +(1 - plateau).toFixed(2), 1]
    : [0, 0.54, 1]

  if (isDomHost()) {
    const pPct = Math.round(plateau * 100)
    const mid1Pct = Math.round(pPct + (100 - pPct) * 0.36)
    const mid2Pct = Math.round(pPct + (100 - pPct) * 0.72)
    const dir = isTop ? 'to bottom' : 'to top'
    if (peakAlpha <= 0.002) {
      const clearEnd = Math.max(12, Math.round(pPct * 0.72))
      const peakAt = Math.min(82, clearEnd + 18)
      const tailAt = Math.min(94, peakAt + 20)
      const softRampMask = `linear-gradient(${dir}, rgba(0,0,0,0) 0%, rgba(0,0,0,0) ${Math.round(clearEnd * 0.45)}%, rgba(0,0,0,0.85) ${peakAt}%, rgba(0,0,0,0.32) ${tailAt}%, rgba(0,0,0,0) 100%)`
      const softBlurCss = `blur(${Math.max(6, Math.round(resolvedBlur * 0.45))}px)`
      const webColorlessBlurMask = {
        backdropFilter: softBlurCss,
        WebkitBackdropFilter: softBlurCss,
        maskImage: softRampMask,
        WebkitMaskImage: softRampMask,
      } as unknown as ViewStyle
      return (
        <View pointerEvents="none" style={edgeStyle}>
          <View pointerEvents="none" style={[StyleSheet.absoluteFill, webColorlessBlurMask]} />
        </View>
      )
    }
    const maskGradient = plateau > 0
      ? `linear-gradient(${dir}, rgba(0,0,0,1) 0%, rgba(0,0,0,0.97) ${pPct}%, rgba(0,0,0,0.64) ${mid1Pct}%, rgba(0,0,0,0.18) ${mid2Pct}%, rgba(0,0,0,0) 100%)`
      : `linear-gradient(${dir}, rgba(0,0,0,1) 0%, rgba(0,0,0,0.78) 46%, rgba(0,0,0,0.24) 78%, rgba(0,0,0,0) 100%)`
    const blurCss = `blur(${Math.round(resolvedBlur)}px) saturate(${Math.round(resolvedSaturation * 100)}%)`
    const webBlurMask = {
      backdropFilter: blurCss,
      WebkitBackdropFilter: blurCss,
      maskImage: maskGradient,
      WebkitMaskImage: maskGradient,
    } as unknown as ViewStyle

    return (
      <View pointerEvents="none" style={edgeStyle}>
        <View pointerEvents="none" style={[StyleSheet.absoluteFill, webBlurMask]} />
        <LinearGradient
          pointerEvents="none"
          colors={gradientColors}
          locations={gradientLocations}
          start={{ x: 0.5, y: 0 }}
          end={{ x: 0.5, y: 1 }}
          style={StyleSheet.absoluteFill}
        />
      </View>
    )
  }

  if (peakAlpha <= 0.002) {
    return null
  }

  return (
    <LinearGradient
      pointerEvents="none"
      colors={gradientColors}
      locations={gradientLocations}
      start={{ x: 0.5, y: 0 }}
      end={{ x: 0.5, y: 1 }}
      style={edgeStyle}
    />
  )
}

export function RootModalGlassProvider(props: { readonly children: ReactNode }): ReactNode {
  const adapter = useMemo<GlassHostAdapter>(
    () => ({
      acquireModalBackdropBlur: acquireSharedModalBackdropBlur,
      acquireRouteBackdropBlur: acquireChatRouteBackdropBlur,
      renderAmbientBackdrop: renderAmbientBackdropNode,
      renderControlSheen: renderControlSheenNode,
      renderBackdropLayer: (params) => (isDomHost() && !params.reducedMotion ? renderDomBackdropGlass(params) : null),
    }),
    [],
  )
  return <GlassProvider adapter={adapter}>{props.children}</GlassProvider>
}

export interface DrawerGlassViewportProps {
  readonly backgroundColor: string
  readonly active?: boolean
  readonly initialTopHeight?: number | undefined
  readonly initialBottomHeight?: number | undefined
  readonly contentWidth?: number | undefined
  readonly topOverlay?: ReactNode
  readonly bottomOverlay?: ReactNode
  readonly style?: StyleProp<ViewStyle>
  readonly renderList: (insets: GlassViewportInsets) => ReactNode
}

export function DrawerGlassViewport(props: DrawerGlassViewportProps): ReactNode {
  const tokens = useTokens()
  const isDark = tokens.scheme === 'dark'
  const blurTargetRef = useRef<ComponentRef<typeof BlurTargetView> | null>(null)
  const [targetMounted, setTargetMounted] = useState(false)
  const [topHeight, setTopHeight] = useState(0)
  const [bottomHeight, setBottomHeight] = useState(0)

  const nativeSuite = useMemo(
    () => (Platform.OS === 'android' && !isDomHost() ? loadLiquidGlassNativeSuite() : null),
    [],
  )

  const handleTargetRef = useCallback((node: ComponentRef<typeof BlurTargetView> | null) => {
    blurTargetRef.current = node
    setTargetMounted(node !== null)
  }, [])

  const handleTopLayout = useCallback((event: LayoutChangeEvent) => {
    const next = Math.round(event.nativeEvent.layout.height)
    setTopHeight((prev) => (prev === next ? prev : next))
  }, [])

  const handleBottomLayout = useCallback((event: LayoutChangeEvent) => {
    const next = Math.round(event.nativeEvent.layout.height)
    setBottomHeight((prev) => (prev === next ? prev : next))
  }, [])

  const isActive = props.active !== false
  const viewportInsets = useMemo<GlassViewportInsets>(
    () => ({ top: topHeight, bottom: bottomHeight }),
    [topHeight, bottomHeight],
  )

  const renderDrawerBackdropLayer = useCallback(
    (params: GlassBackdropRenderParams): ReactNode | null =>
      renderTieredViewportBackdropLayer({
        params,
        targetId: 'drawer-primary',
        enabled: isActive,
        allowDomBackdrop: true,
        nativeSuite,
        targetMounted,
        blurTargetRef,
      }),
    [isActive, nativeSuite, targetMounted],
  )

  const drawerAdapter = useMemo<GlassHostAdapter>(
    () => ({
      renderBackdropLayer: renderDrawerBackdropLayer,
      renderAmbientBackdrop: renderAmbientBackdropNode,
      renderControlSheen: renderControlSheenNode,
      acquireModalBackdropBlur: acquireSharedModalBackdropBlur,
    }),
    [renderDrawerBackdropLayer],
  )

  const NativeTargetView = nativeSuite?.TargetView ?? null
  const columnWidthStyle = props.contentWidth !== undefined ? { width: props.contentWidth } : null
  const targetContent = (
    <View collapsable={false} style={[StyleSheet.absoluteFill, { backgroundColor: props.backgroundColor }]}>
      <View collapsable={false} style={[{ flex: 1 }, columnWidthStyle]}>
        {props.renderList(viewportInsets)}
      </View>
    </View>
  )

  const baseRgb = isDark ? '18, 18, 18' : '255, 255, 255'
  const resolvedTopOverlayH = topHeight > 0 ? topHeight : (props.initialTopHeight ?? 0)
  const resolvedBottomOverlayH = bottomHeight > 0 ? bottomHeight : (props.initialBottomHeight ?? 0)
  const topBlurBandHeight = resolvedTopOverlayH > 0 ? resolvedTopOverlayH + 18 : 132
  const bottomBlurBandHeight = resolvedBottomOverlayH > 0 ? resolvedBottomOverlayH + 20 : 88

  return (
    <GlassProvider adapter={drawerAdapter} viewportInsets={viewportInsets}>
      <GlassPopoverScope>
      <View collapsable={false} style={[styles.viewport, props.style]}>
        {NativeTargetView !== null ? (
          <NativeTargetView
            targetId="drawer-primary"
            style={[StyleSheet.absoluteFill, { backgroundColor: props.backgroundColor }]}
          >
            {targetContent}
          </NativeTargetView>
        ) : (
          <BlurTargetView
            ref={handleTargetRef}
            style={[StyleSheet.absoluteFill, { backgroundColor: props.backgroundColor }]}
          >
            {targetContent}
          </BlurTargetView>
        )}

        <ProgressiveViewportEdgeBlur
          targetId="drawer-primary"
          position="top"
          height={topBlurBandHeight}
          dark={isDark}
          enabled={isActive}
          baseRgb={baseRgb}
          blurRadius={20}
          saturation={1.08}
          mistPeakAlpha={isDark ? 0.92 : 0.88}
          plateauRatio={0.80}
          nativeSuite={nativeSuite}
        />
        <ProgressiveViewportEdgeBlur
          targetId="drawer-primary"
          position="bottom"
          height={bottomBlurBandHeight}
          dark={isDark}
          enabled={isActive}
          baseRgb={baseRgb}
          blurRadius={18}
          saturation={1.08}
          mistPeakAlpha={isDark ? 0.92 : 0.90}
          plateauRatio={0.78}
          nativeSuite={nativeSuite}
        />

        <View
          collapsable={false}
          pointerEvents="box-none"
          style={[StyleSheet.absoluteFill, styles.overlayColumn, columnWidthStyle]}
        >
          <View collapsable={false} pointerEvents="box-none" onLayout={handleTopLayout}>
            {props.topOverlay}
          </View>
          <View pointerEvents="box-none" style={styles.flexSpacer} />
          <View collapsable={false} pointerEvents="box-none" onLayout={handleBottomLayout}>
            {props.bottomOverlay}
          </View>
        </View>
        <GlassPopoverHost />
      </View>
      </GlassPopoverScope>
    </GlassProvider>
  )
}

export interface ChatGlassViewportProps {
  readonly backgroundColor: string
  readonly edgeFadeColor?: string
  readonly backdrop?: ReactNode
  readonly header?: ReactNode
  readonly topNotice?: ReactNode
  readonly bottomOverlay?: ReactNode
  readonly modalOverlay?: ReactNode
  readonly style?: StyleProp<ViewStyle>
  readonly testID?: string
  readonly renderList: (insets: GlassViewportInsets) => ReactNode
}

export function ChatGlassViewport(props: ChatGlassViewportProps): ReactNode {
  const tokens = useTokens()
  const isDark = tokens.scheme === 'dark'
  const blurTargetRef = useRef<ComponentRef<typeof BlurTargetView> | null>(null)
  const [targetMounted, setTargetMounted] = useState(false)
  const [headerHeight, setHeaderHeight] = useState(0)
  const [bottomHeight, setBottomHeight] = useState<number | null>(null)

  const nativeSuite = useMemo(
    () => (Platform.OS === 'android' && !isDomHost() ? loadLiquidGlassNativeSuite() : null),
    [],
  )

  const handleTargetRef = useCallback((node: ComponentRef<typeof BlurTargetView> | null) => {
    blurTargetRef.current = node
    setTargetMounted(node !== null)
  }, [])

  const handleHeaderLayout = useCallback((event: LayoutChangeEvent) => {
    const next = Math.round(event.nativeEvent.layout.height)
    setHeaderHeight((prev) => (prev === next ? prev : next))
  }, [])

  const handleBottomLayout = useCallback((event: LayoutChangeEvent) => {
    const next = Math.round(event.nativeEvent.layout.height)
    setBottomHeight((prev) => (prev === next ? prev : next))
  }, [])

  const resolvedBottomH = bottomHeight !== null ? bottomHeight : (props.bottomOverlay == null ? 0 : 134)
  const viewportInsets = useMemo<GlassViewportInsets>(
    () => ({ top: headerHeight, bottom: resolvedBottomH }),
    [headerHeight, resolvedBottomH],
  )

  const renderScopedBackdropLayer = useCallback(
    (params: GlassBackdropRenderParams, scopeMode: 'overlay' | 'inside-list'): ReactNode | null =>
      renderTieredViewportBackdropLayer({
        params,
        targetId: scopeMode === 'inside-list' ? 'chat-backdrop' : 'chat-primary',
        enabled: true,
        allowDomBackdrop: true,
        nativeSuite,
        targetMounted,
        blurTargetRef,
      }),
    [nativeSuite, targetMounted],
  )

  const overlayAdapter = useMemo<GlassHostAdapter>(
    () => ({
      renderBackdropLayer: (params) => renderScopedBackdropLayer(params, 'overlay'),
      renderAmbientBackdrop: renderAmbientBackdropNode,
      renderControlSheen: renderControlSheenNode,
      acquireModalBackdropBlur: acquireSharedModalBackdropBlur,
    }),
    [renderScopedBackdropLayer],
  )

  const insideListAdapter = useMemo<GlassHostAdapter>(
    () => ({
      renderBackdropLayer: (params) => renderScopedBackdropLayer(params, 'inside-list'),
      renderAmbientBackdrop: renderAmbientBackdropNode,
      renderControlSheen: renderControlSheenNode,
      acquireModalBackdropBlur: acquireSharedModalBackdropBlur,
    }),
    [renderScopedBackdropLayer],
  )

  const NativeTargetView = nativeSuite?.TargetView ?? null

  const backdropNode =
    NativeTargetView !== null ? (
      <View pointerEvents="none" style={StyleSheet.absoluteFill}>
        <NativeTargetView
          targetId="chat-backdrop"
          pointerEvents="none"
          style={[StyleSheet.absoluteFill, { backgroundColor: props.backgroundColor }]}
        >
          {props.backdrop}
        </NativeTargetView>
      </View>
    ) : (
      props.backdrop
    )

  const resolvedHeaderH = headerHeight > 0 ? headerHeight : 94
  const topBlurBandHeight = resolvedHeaderH + 42
  const topFadeClearDp = Math.max(0, resolvedHeaderH - 6)
  const hasBottomChrome = resolvedBottomH > 0
  const bottomBlurBandHeight = hasBottomChrome ? resolvedBottomH + 40 : 0
  const bottomFadeClearDp = hasBottomChrome ? Math.max(24, resolvedBottomH - 12) : 0
  const topMaskStops = `rgba(0,0,0,0) 0px, rgba(0,0,0,0) ${topFadeClearDp}px, rgba(0,0,0,0.32) ${Math.round(topFadeClearDp + (topBlurBandHeight - topFadeClearDp) * 0.38)}px, rgba(0,0,0,0.78) ${Math.round(topFadeClearDp + (topBlurBandHeight - topFadeClearDp) * 0.74)}px, rgba(0,0,0,1) ${topBlurBandHeight}px`
  const bottomMaskStops = hasBottomChrome
    ? `rgba(0,0,0,1) calc(100% - ${bottomBlurBandHeight}px), rgba(0,0,0,0.68) calc(100% - ${Math.round(bottomFadeClearDp + (bottomBlurBandHeight - bottomFadeClearDp) * 0.65)}px), rgba(0,0,0,0.22) calc(100% - ${Math.round(bottomFadeClearDp + (bottomBlurBandHeight - bottomFadeClearDp) * 0.30)}px), rgba(0,0,0,0) calc(100% - ${bottomFadeClearDp}px), rgba(0,0,0,0) 100%`
    : 'rgba(0,0,0,1) 100%'

  const domListEdgeMaskStyle: ViewStyle | null = isDomHost()
    ? ({
        maskImage: `linear-gradient(to bottom, ${topMaskStops}, ${bottomMaskStops})`,
        WebkitMaskImage: `linear-gradient(to bottom, ${topMaskStops}, ${bottomMaskStops})`,
      } as unknown as ViewStyle)
    : null

  const listNode = (
    <GlassProvider adapter={insideListAdapter} viewportInsets={viewportInsets}>
      {props.renderList(viewportInsets)}
    </GlassProvider>
  )

  const resolvedEdgeFadeColor =
    props.backdrop != null ? 'transparent' : (props.edgeFadeColor ?? 'transparent')

  const edgeDissolvingMessagesNode =
    NativeTargetView !== null ? (
      <NativeTargetView
        targetId="chat-messages"
        edgeFadeColor={resolvedEdgeFadeColor}
        topFadeClearDp={topFadeClearDp}
        topFadeEndDp={topBlurBandHeight}
        bottomFadeStartDp={bottomBlurBandHeight}
        bottomFadeClearDp={bottomFadeClearDp}
        style={StyleSheet.absoluteFill}
      >
        {listNode}
      </NativeTargetView>
    ) : (
      <View collapsable={false} style={[StyleSheet.absoluteFill, domListEdgeMaskStyle]}>
        {listNode}
      </View>
    )

  const targetContent = (
    <View collapsable={false} style={StyleSheet.absoluteFill}>
      {backdropNode}
      {edgeDissolvingMessagesNode}
    </View>
  )

  const chatBaseRgb = isDark ? '21, 21, 23' : '255, 255, 255'

  return (
    <GlassProvider adapter={overlayAdapter} viewportInsets={viewportInsets}>
      <GlassPopoverScope>
      <View collapsable={false} testID={props.testID} style={[styles.viewport, props.style]}>
        {NativeTargetView !== null ? (
          <NativeTargetView
            targetId="chat-primary"
            style={[StyleSheet.absoluteFill, { backgroundColor: props.backgroundColor }]}
          >
            {targetContent}
          </NativeTargetView>
        ) : (
          <BlurTargetView
            ref={handleTargetRef}
            style={[StyleSheet.absoluteFill, { backgroundColor: props.backgroundColor }]}
          >
            {targetContent}
          </BlurTargetView>
        )}

        <ProgressiveViewportEdgeBlur
          targetId="chat-messages"
          position="top"
          height={topBlurBandHeight}
          dark={isDark}
          baseRgb={chatBaseRgb}
          blurRadius={24}
          saturation={1.0}
          mistPeakAlpha={0}
          plateauRatio={0.56}
          nativeSuite={nativeSuite}
        />
        {hasBottomChrome ? (
          <ProgressiveViewportEdgeBlur
            targetId="chat-messages"
            position="bottom"
            height={bottomBlurBandHeight}
            dark={isDark}
            baseRgb={chatBaseRgb}
            blurRadius={20}
            saturation={1.0}
            mistPeakAlpha={0}
            plateauRatio={0.62}
            nativeSuite={nativeSuite}
          />
        ) : null}

        <View collapsable={false} pointerEvents="box-none" style={[StyleSheet.absoluteFill, styles.overlayColumn]}>
          <View collapsable={false} pointerEvents="box-none" onLayout={handleHeaderLayout}>
            {props.header}
          </View>
          <View pointerEvents="box-none" style={styles.flexSpacer} />
          <View collapsable={false} pointerEvents="box-none" onLayout={handleBottomLayout}>
            {props.bottomOverlay}
          </View>
        </View>

        {props.topNotice}
        {props.modalOverlay}
        <GlassPopoverHost />
      </View>
      </GlassPopoverScope>
    </GlassProvider>
  )
}

const styles = StyleSheet.create({
  viewport: {
    flex: 1,
    position: 'relative',
    minWidth: 0,
    minHeight: 0,
  },
  overlayColumn: {
    flexDirection: 'column',
    justifyContent: 'space-between',
    zIndex: 10,
  },
  flexSpacer: {
    flex: 1,
  },
})
