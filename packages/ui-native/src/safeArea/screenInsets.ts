/**
 * **全站唯一**的 safe-area 真源（Issue #41「平台安全区单真源收口」+ Web CSS `env(safe-area-inset-*)` 探针扩展）。
 *
 * 原生端由 `react-native-safe-area-context` 的 `SafeAreaProvider` 提供真值；
 * DOM 宿主（浏览器全屏 / iOS 灵动岛 / Android 全面屏手势条 / PWA standalone）下 `ExpoRoot`
 * 注入的初始 metrics 全为 0，此时通过读取 `:root` 上的 `--jl-safe-{top,right,bottom,left}`
 * （由 `+html.tsx` / `build-web.mjs` / `webViewportPort.ts` 绑定 `env(safe-area-inset-*)`）补齐真实像素安全区，
 * 使用宿主能力探测而非平台字符串分支。
 */
import { useEffect, useMemo, useState } from 'react'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

export type ScreenInsets = {
  readonly top: number
  readonly bottom: number
  readonly left: number
  readonly right: number
}

const ZERO: ScreenInsets = { top: 0, bottom: 0, left: 0, right: 0 }

const parseCssPx = (raw: string): number => {
  const num = Number.parseFloat(raw.trim())
  return Number.isFinite(num) && num > 0 ? Math.round(num) : 0
}

export const readDomSafeAreaCssVars = (): ScreenInsets => {
  const g = globalThis as {
    document?: { documentElement?: Element }
    getComputedStyle?: (el: Element) => { getPropertyValue(prop: string): string }
  }
  const root = g.document?.documentElement
  if (!root || typeof g.getComputedStyle !== 'function') {
    return ZERO
  }
  try {
    const style = g.getComputedStyle(root)
    return {
      top: parseCssPx(style.getPropertyValue('--jl-safe-top')),
      right: parseCssPx(style.getPropertyValue('--jl-safe-right')),
      bottom: parseCssPx(style.getPropertyValue('--jl-safe-bottom')),
      left: parseCssPx(style.getPropertyValue('--jl-safe-left')),
    }
  } catch {
    return ZERO
  }
}

export const useScreenInsets = (): ScreenInsets => {
  const insets = useSafeAreaInsets()
  const { top, bottom, left, right } = insets
  const [domInsets, setDomInsets] = useState<ScreenInsets>(readDomSafeAreaCssVars)

  useEffect(() => {
    const g = globalThis as {
      window?: {
        addEventListener?: (type: string, fn: () => void) => void
        removeEventListener?: (type: string, fn: () => void) => void
        visualViewport?: {
          addEventListener?: (type: string, fn: () => void) => void
          removeEventListener?: (type: string, fn: () => void) => void
        } | null
      }
      requestAnimationFrame?: (cb: () => void) => number
      cancelAnimationFrame?: (id: number) => void
    }
    const win = g.window
    if (!win || typeof win.addEventListener !== 'function') {
      return undefined
    }
    const refresh = (): void => {
      const next = readDomSafeAreaCssVars()
      setDomInsets((prev) =>
        prev.top === next.top &&
        prev.bottom === next.bottom &&
        prev.left === next.left &&
        prev.right === next.right
          ? prev
          : next,
      )
    }
    refresh()
    // 兼容子组件先于根布局 useEffect 挂载（运行时注入 --jl-safe-* 后在首帧立即补读）
    const rafId = typeof g.requestAnimationFrame === 'function' ? g.requestAnimationFrame(refresh) : undefined
    win.addEventListener('resize', refresh)
    win.addEventListener('orientationchange', refresh)
    win.visualViewport?.addEventListener?.('resize', refresh)
    return () => {
      if (rafId !== undefined && typeof g.cancelAnimationFrame === 'function') {
        g.cancelAnimationFrame(rafId)
      }
      win.removeEventListener?.('resize', refresh)
      win.removeEventListener?.('orientationchange', refresh)
      win.visualViewport?.removeEventListener?.('resize', refresh)
    }
  }, [])

  return useMemo(
    () => ({
      top: top > 0 ? top : domInsets.top,
      bottom: bottom > 0 ? bottom : domInsets.bottom,
      left: left > 0 ? left : domInsets.left,
      right: right > 0 ? right : domInsets.right,
    }),
    [top, bottom, left, right, domInsets],
  )
}
