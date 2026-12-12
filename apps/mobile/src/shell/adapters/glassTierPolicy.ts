import type { GlassSurfaceScope, GlassVariant } from '@jingluo/ui-native'

export type GlassRenderTier = 'tier1' | 'tier2' | 'tier3'

export interface GlassCapabilityInput {
  readonly os: string
  readonly androidApiLevel: number | null
  readonly isDom: boolean
  readonly reducedMotion: boolean
  readonly lowPower: boolean
  readonly hasBlurTarget: boolean
  /** 原生双 RenderNode + AGSL 透镜模块是否已编译挂载（默认 false 以兼容纯 JS / 旧宿主） */
  readonly hasNativeLens?: boolean
  readonly surfaceScope: GlassSurfaceScope
  readonly variant: GlassVariant
}

export const ANDROID_MIN_BLUR_API_LEVEL = 31
export const ANDROID_MIN_AGSL_API_LEVEL = 33

/**
 * 纯函数三级渲染能力判定（Liquid Glass 3.0）：
 *   - Tier 3（双 RenderNode 0.5x 离屏采样 + 1.72x 提饱和 + 单遍 AGSL 光滑弯月面折射 + RGB 色散 + 单层 0.85dp 菲涅尔细亮边）：
 *     Android API >= 33（Android 13+），同窗口顶层且具备有效采样目标与原生透镜视图；
 *   - Tier 2（高透提饱和实时背景模糊 + 双对角菲涅尔细亮边）：
 *     Android API 31–32（或未挂载原生透镜时的 API >= 31 降级）及 iOS 同窗口顶层场景；
 *   - Tier 1（纯净晶体叠层 + 360° 闭合极细亮边）：
 *     舱内嵌子控件（`nested`，防二次穿透采样黑字）、独立系统窗口弹层（`modal-window` / `dialog`，配合宿主渐进窗口背景模糊）、
 *     Android API < 31、Web/DOM、减弱动态、省电模式或缺少有效采样目标时回退。
 */
export const resolveGlassTier = (input: GlassCapabilityInput): GlassRenderTier => {
  if (input.isDom || input.reducedMotion || input.lowPower || input.surfaceScope === 'nested') {
    return 'tier1'
  }
  if (input.os === 'android') {
    if (input.surfaceScope === 'modal-window' || input.variant === 'dialog') {
      return 'tier1'
    }
    if (input.androidApiLevel === null || input.androidApiLevel < ANDROID_MIN_BLUR_API_LEVEL) {
      return 'tier1'
    }
    if (!input.hasBlurTarget) {
      return 'tier1'
    }
    if (input.hasNativeLens === true && input.androidApiLevel >= ANDROID_MIN_AGSL_API_LEVEL) {
      return 'tier3'
    }
    return 'tier2'
  }
  if (input.os === 'ios') {
    if (input.surfaceScope === 'modal-window') {
      return 'tier2'
    }
    return 'tier2'
  }
  return 'tier1'
}

export const parseAndroidApiLevel = (version: string | number | null | undefined): number | null => {
  if (typeof version === 'number' && Number.isFinite(version)) {
    return Math.floor(version)
  }
  if (typeof version === 'string') {
    const parsed = Number.parseInt(version, 10)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}
