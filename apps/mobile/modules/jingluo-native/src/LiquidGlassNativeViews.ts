/**
 * Optional runtime bindings for `JingluoLiquidGlassTarget` and `JingluoLiquidGlassLens`
 * native Android Expo Views (dual-RenderNode backdrop capture + API 33+ AGSL SDF refraction).
 *
 * Uses lazy runtime `require('expo-modules-core')` so Node unit tests, Web preview, iOS, and
 * older dev-client APKs without compiled native views return `null` safely without throwing.
 */
import type { ComponentType, ReactNode } from 'react'
import type { StyleProp, ViewStyle } from 'react-native'

export interface LiquidGlassNativeCapabilities {
  readonly apiLevel: number
  readonly supportsRenderEffect: boolean
  readonly supportsAgsl: boolean
  readonly supportsCrossWindowBlur: boolean
}

export interface LiquidGlassNativeTargetProps {
  readonly targetId?: string
  readonly skipDuringSnapshot?: boolean
  readonly edgeFadeColor?: string
  readonly topFadeClearDp?: number
  readonly topFadeEndDp?: number
  readonly bottomFadeStartDp?: number
  readonly bottomFadeClearDp?: number
  readonly style?: StyleProp<ViewStyle>
  readonly pointerEvents?: 'auto' | 'none' | 'box-none' | 'box-only'
  readonly testID?: string
  readonly children?: ReactNode
}

export interface LiquidGlassNativeLensProps {
  readonly targetId?: string
  readonly cornerRadius?: number
  readonly blurRadius?: number
  readonly bevelWidth?: number
  readonly refraction?: number
  readonly dispersion?: number
  readonly saturation?: number
  readonly rimIntensity?: number
  readonly progressiveEdge?: 0 | 1 | 2
  readonly edgePlateau?: number
  readonly darkMode?: boolean
  readonly tintColor?: string
  readonly interactive?: boolean
  readonly pressed?: boolean
  readonly enabled?: boolean
  readonly style?: StyleProp<ViewStyle>
  readonly pointerEvents?: 'auto' | 'none' | 'box-none' | 'box-only'
  readonly testID?: string
  readonly children?: ReactNode
}

export interface LiquidGlassNativeSuite {
  readonly TargetView: ComponentType<LiquidGlassNativeTargetProps>
  readonly LensView: ComponentType<LiquidGlassNativeLensProps>
  readonly capabilities: () => LiquidGlassNativeCapabilities | null
  readonly setBackdropModalBlur: (radiusDp: number) => void
  readonly setTargetBackdropBlur: (targetId: string, radiusDp: number) => void
}

type ExpoCoreRuntime = {
  readonly requireOptionalNativeModule?: (name: string) => Record<string, unknown> | null
  readonly requireNativeViewManager?: <P>(name: string) => ComponentType<P>
}

let cachedSuite: LiquidGlassNativeSuite | null | undefined

export function loadLiquidGlassNativeSuite(): LiquidGlassNativeSuite | null {
  if (cachedSuite !== undefined) {
    return cachedSuite
  }
  try {
    // Dynamic require prevents bare Node / Web hosts from failing module resolution.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const core = require('expo-modules-core') as ExpoCoreRuntime
    const targetMod = core.requireOptionalNativeModule?.('JingluoLiquidGlassTarget') ?? null
    const lensMod = core.requireOptionalNativeModule?.('JingluoLiquidGlassLens') ?? null
    if (targetMod === null || lensMod === null || typeof core.requireNativeViewManager !== 'function') {
      cachedSuite = null
      return null
    }
    const TargetView = core.requireNativeViewManager<LiquidGlassNativeTargetProps>('JingluoLiquidGlassTarget')
    const LensView = core.requireNativeViewManager<LiquidGlassNativeLensProps>('JingluoLiquidGlassLens')
    cachedSuite = {
      TargetView,
      LensView,
      capabilities: () => {
        const fn = lensMod.capabilities
        if (typeof fn !== 'function') {
          return null
        }
        try {
          const raw = fn() as Partial<LiquidGlassNativeCapabilities> | null
          if (raw === null || typeof raw !== 'object' || typeof raw.apiLevel !== 'number') {
            return null
          }
          return {
            apiLevel: raw.apiLevel,
            supportsRenderEffect: raw.supportsRenderEffect === true,
            supportsAgsl: raw.supportsAgsl === true,
            supportsCrossWindowBlur: raw.supportsCrossWindowBlur === true,
          }
        } catch {
          return null
        }
      },
      setBackdropModalBlur: (radiusDp: number) => {
        const fn = lensMod.setBackdropModalBlur
        if (typeof fn === 'function') {
          try {
            fn(radiusDp)
          } catch {
            // Best-effort GPU backdrop blur; ignore on unsupported ROMs.
          }
        }
      },
      setTargetBackdropBlur: (targetId: string, radiusDp: number) => {
        const fn = lensMod.setTargetBackdropBlur
        if (typeof fn === 'function') {
          try {
            fn(targetId, radiusDp)
          } catch {
            // Best-effort target-scoped GPU backdrop blur.
          }
        }
      },
    }
    return cachedSuite
  } catch {
    cachedSuite = null
    return null
  }
}
