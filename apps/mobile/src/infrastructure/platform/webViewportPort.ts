/**
 * Web 移动端多机型视口、沉浸式状态栏/顶栏色同步、软键盘跟随、防整页橡皮筋锁死与边缘右滑手势端口。
 *
 * 融合旧版 `zzy-repo/jingluo-app/src/app/viewport.ts` 经多轮真机回归（320/360/390/412px、iOS Safari、
 * iOS 主屏幕 Web App `WKWebView`、Android Chrome、微信/抖音内置 WebView）验证的四条铁律：
 *  1. 沉浸式顶部零截断色带：启动期兜底确保 `<meta name="viewport">` 含 `viewport-fit=cover`、
 *     `<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">`、`apple-touch-icon`
 *     与 `--jl-safe-*` / `#root` 固定视口层就位，并在运行期将 `<meta name="theme-color">`、`html/body` 底色与
 *     `color-scheme` 实时同步为当前界面的真实顶边表面色（支持明暗主题切换、预设渐变背景遮罩混色与自定义/大理石背景图顶边像素采样），
 *     彻底消除 iOS 顶部 `#0F162F` 深蓝断层块；
 *  2. 软键盘视觉视口跟随（兼容 iOS Safari 视口平移与 iOS 主屏幕 Web App `WKWebView` 窗口收缩双模式）：
 *     记录静息态基准窗口高度以在 `offsetTop > 0` 或 Standalone `innerHeight` 同步缩小时均精准判定键盘高度，
 *     并将 `offsetTop` 严格钳制在 `[0, max(0, layoutH - safeVisualH)]` 区间内并强制归零 `window.scrollY`，
 *     彻底杜绝 `#root` 越界下移压扁与 iOS 18/26 失焦后 `offsetTop` 残留漂移；
 *  3. Fail-Open 防整页橡皮筋滚动：仅拦截「单指 + 祖先链上不存在任何 `overflow: auto|scroll` 容器」的
 *     `touchmove`，保留消息列表、抽屉、设置弹窗的顺滑滚动与双指缩放，杜绝整页触摸锁死（旧版 Issue #30/#218）；
 *  4. 左边缘右滑呼出抽屉：窄于 960px 的手机视口下，支持从屏幕左侧 24px 热区水平右滑呼出会话抽屉。
 */

export interface WebViewportSnapshot {
  readonly width: number
  readonly height: number
  readonly keyboardVisible: boolean
  readonly keyboardHeight: number
}

export type WebBackdropChromeSpec =
  | { readonly kind: 'none' }
  | { readonly kind: 'preset'; readonly style: 'mountain' | 'sunset' | 'forest' | 'aurora'; readonly opacity: number }
  | { readonly kind: 'default'; readonly url: string }
  | { readonly kind: 'custom'; readonly url: string; readonly opacity: number }

const SCROLLABLE_OVERFLOW = /auto|scroll/
const INPUT_FOCUS_SELECTOR = 'textarea, input:not([type="file"]):not([type="checkbox"]):not([type="radio"])'
const KEYBOARD_MIN_OCCLUSION_PX = 100
const MIN_SAFE_VIEWPORT_FLOOR_PX = 200
const POST_BLUR_BASELINE_HOLD_MS = 450
const EDGE_SWIPE_ZONE_PX = 24
const EDGE_SWIPE_TRIGGER_PX = 56

const PRESET_TOP_HEX: Readonly<Record<'mountain' | 'sunset' | 'forest' | 'aurora', string>> = {
  mountain: '#dce8f4',
  sunset: '#fdf1e7',
  forest: '#eef4e9',
  aurora: '#cfe3ff',
}

const RUNTIME_FOUNDATION_STYLE_ID = 'jingluo-mobile-web-foundation'
const RUNTIME_FOUNDATION_CSS = `
:root {
  --jl-safe-top: env(safe-area-inset-top, 0px);
  --jl-safe-right: env(safe-area-inset-right, 0px);
  --jl-safe-bottom: env(safe-area-inset-bottom, 0px);
  --jl-safe-left: env(safe-area-inset-left, 0px);
  color-scheme: light dark;
}
html, body {
  margin: 0;
  padding: 0;
  width: 100%;
  height: 100%;
  overflow: hidden;
  overscroll-behavior: none;
  -webkit-text-size-adjust: 100%;
  text-size-adjust: 100%;
  -webkit-tap-highlight-color: transparent;
}
#root {
  position: fixed;
  left: 0;
  right: 0;
  top: var(--app-viewport-top, 0px);
  width: 100%;
  height: var(--app-viewport-height, 100vh);
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
@supports (height: 100dvh) {
  #root {
    height: var(--app-viewport-height, 100dvh);
  }
}
@media (hover: none) and (pointer: coarse) {
  input, textarea, select {
    font-size: max(16px, 1em) !important;
  }
}
`

type ViewportListener = (snapshot: WebViewportSnapshot) => void

const listeners = new Set<ViewportListener>()
let currentSnapshot: WebViewportSnapshot = {
  width: 0,
  height: 0,
  keyboardVisible: false,
  keyboardHeight: 0,
}

let baseChromeState: { scheme: 'light' | 'dark'; bgColor: string } = {
  scheme: 'light',
  bgColor: '#FFFFFF',
}
let routeSurfaceOverrideColor: string | null = null
const sampledImageTopRgbCache = new Map<string, readonly [number, number, number]>()

const clampByte = (n: number): number => Math.max(0, Math.min(255, Math.round(n)))

const parseHexRgb = (raw: string): readonly [number, number, number] | null => {
  const cleaned = raw.trim().replace(/^#/, '')
  if (/^[0-9a-fA-F]{3}$/.test(cleaned)) {
    const r = Number.parseInt(cleaned[0]! + cleaned[0]!, 16)
    const g = Number.parseInt(cleaned[1]! + cleaned[1]!, 16)
    const b = Number.parseInt(cleaned[2]! + cleaned[2]!, 16)
    return [r, g, b]
  }
  if (/^[0-9a-fA-F]{6}$/.test(cleaned)) {
    const r = Number.parseInt(cleaned.slice(0, 2), 16)
    const g = Number.parseInt(cleaned.slice(2, 4), 16)
    const b = Number.parseInt(cleaned.slice(4, 6), 16)
    return [r, g, b]
  }
  const rgbMatch = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i.exec(raw.trim())
  if (rgbMatch) {
    return [
      clampByte(Number(rgbMatch[1])),
      clampByte(Number(rgbMatch[2])),
      clampByte(Number(rgbMatch[3])),
    ]
  }
  return null
}

const toHexColor = (rgb: readonly [number, number, number]): string =>
  `#${rgb.map((channel) => clampByte(channel).toString(16).padStart(2, '0')).join('')}`

/**
 * 与 `ChatBackgroundLayer.tsx` 完全同构的顶边遮罩混色公式：
 * `maskAlpha = 1 - clamp(opacity, 0, 100) / 100`，`default` 全局背景图取浅色 `0.75` / 深色 `0.60`。
 */
export const blendRgbWithBackdropMask = (
  sourceRgb: readonly [number, number, number],
  dark: boolean,
  maskAlpha: number,
): string => {
  const alpha = Math.max(0, Math.min(1, maskAlpha))
  const maskChannel = dark ? 0 : 255
  return toHexColor([
    sourceRgb[0] * (1 - alpha) + maskChannel * alpha,
    sourceRgb[1] * (1 - alpha) + maskChannel * alpha,
    sourceRgb[2] * (1 - alpha) + maskChannel * alpha,
  ])
}

export const resolveSyncBackdropTopColor = (
  backdrop: WebBackdropChromeSpec,
  dark: boolean,
  fallbackBg: string,
): string => {
  if (backdrop.kind === 'none') {
    const parsed = parseHexRgb(fallbackBg)
    return parsed ? toHexColor(parsed) : fallbackBg
  }
  if (backdrop.kind === 'preset') {
    const stopRgb = parseHexRgb(PRESET_TOP_HEX[backdrop.style]) ?? (dark ? [21, 21, 23] : [255, 255, 255])
    const maskAlpha = 1 - Math.min(100, Math.max(0, backdrop.opacity)) / 100
    return blendRgbWithBackdropMask(stopRgb, dark, maskAlpha)
  }
  const maskAlpha =
    backdrop.kind === 'default'
      ? dark ? 0.6 : 0.75
      : 1 - Math.min(100, Math.max(0, backdrop.opacity)) / 100
  const cachedRgb = sampledImageTopRgbCache.get(backdrop.url)
  if (cachedRgb !== undefined) {
    return blendRgbWithBackdropMask(cachedRgb, dark, maskAlpha)
  }
  // 图片采样完成前用柔和中性底过渡，绝不使用 #0F162F
  return blendRgbWithBackdropMask(dark ? [28, 30, 36] : [232, 234, 238], dark, maskAlpha)
}

export const sampleWebBackdropImageTopRgb = async (
  url: string,
): Promise<readonly [number, number, number] | null> => {
  const hit = sampledImageTopRgbCache.get(url)
  if (hit !== undefined) return hit
  const g = globalThis as unknown as {
    Image?: new () => HTMLImageElement
    document?: Document
  }
  if (typeof g.Image !== 'function' || !g.document || typeof g.document.createElement !== 'function') {
    return null
  }
  return new Promise((resolve) => {
    try {
      const img = new g.Image!()
      if (/^https?:\/\//i.test(url)) {
        img.crossOrigin = 'anonymous'
      }
      img.onload = () => {
        try {
          const canvas = g.document!.createElement('canvas')
          const sampleW = 16
          const sampleH = 4
          canvas.width = sampleW
          canvas.height = sampleH
          const ctx = canvas.getContext('2d')
          if (!ctx) {
            resolve(null)
            return
          }
          const srcW = Math.max(1, img.naturalWidth || img.width || sampleW)
          const srcH = Math.max(1, Math.round((img.naturalHeight || img.height || sampleH) * 0.12))
          ctx.drawImage(img, 0, 0, srcW, srcH, 0, 0, sampleW, sampleH)
          const pixels = ctx.getImageData(0, 0, sampleW, sampleH).data
          let r = 0
          let gr = 0
          let b = 0
          let weight = 0
          for (let i = 0; i < pixels.length; i += 4) {
            const a = (pixels[i + 3] ?? 255) / 255
            r += (pixels[i] ?? 0) * a
            gr += (pixels[i + 1] ?? 0) * a
            b += (pixels[i + 2] ?? 0) * a
            weight += a
          }
          if (weight <= 0) {
            resolve(null)
            return
          }
          const avg: readonly [number, number, number] = [
            clampByte(r / weight),
            clampByte(gr / weight),
            clampByte(b / weight),
          ]
          sampledImageTopRgbCache.set(url, avg)
          resolve(avg)
        } catch {
          resolve(null)
        }
      }
      img.onerror = () => resolve(null)
      img.src = url
    } catch {
      resolve(null)
    }
  })
}

export const ensureWebMobileDocumentHead = (explicitDoc?: Document): void => {
  const doc = explicitDoc ?? (globalThis as { document?: Document }).document
  const head = doc?.head
  if (!doc || !head) return

  // 1. 确保 viewport 声明包含 viewport-fit=cover，允许背景直通 iPhone 灵动岛/刘海安全区
  const viewportMeta = head.querySelector('meta[name="viewport"]')
  if (viewportMeta) {
    const content = viewportMeta.getAttribute('content') ?? ''
    if (!/\bviewport-fit\s*=\s*cover\b/i.test(content)) {
      const next = content.trim() === ''
        ? 'width=device-width, initial-scale=1, viewport-fit=cover'
        : `${content.replace(/,\s*$/, '')}, viewport-fit=cover`
      viewportMeta.setAttribute('content', next)
    }
  } else {
    const created = doc.createElement('meta')
    created.setAttribute('name', 'viewport')
    created.setAttribute(
      'content',
      'width=device-width, initial-scale=1, minimum-scale=1, maximum-scale=5, viewport-fit=cover',
    )
    head.appendChild(created)
  }

  // 2. 确保 iOS 全屏/主屏幕 Web App 采用沉浸式透明状态栏（不绘制顶部独立色块条）
  let statusBarMeta = head.querySelector('meta[name="apple-mobile-web-app-status-bar-style"]')
  if (!statusBarMeta) {
    statusBarMeta = doc.createElement('meta')
    statusBarMeta.setAttribute('name', 'apple-mobile-web-app-status-bar-style')
    head.appendChild(statusBarMeta)
  }
  statusBarMeta.setAttribute('content', 'black-translucent')

  // 3. 确保 iOS 添加到主屏幕时具备官方 180x180 鲸尾图标，避免退化为灰色单字图标块
  if (!head.querySelector('link[rel="apple-touch-icon"]')) {
    const appleIcon = doc.createElement('link')
    appleIcon.setAttribute('rel', 'apple-touch-icon')
    appleIcon.setAttribute('sizes', '180x180')
    appleIcon.setAttribute('href', '/apple-touch-icon.png')
    head.appendChild(appleIcon)
  }

  // 4. 确保 :root 安全区变量与 #root 软键盘视口跟随基础层存在（兼容未走 build-web.mjs 的 SPA 宿主）
  if (!doc.getElementById(RUNTIME_FOUNDATION_STYLE_ID)) {
    const rootStyleText = doc.documentElement?.textContent ?? ''
    if (!rootStyleText.includes('--app-viewport-height') || !rootStyleText.includes('--jl-safe-top')) {
      const styleEl = doc.createElement('style')
      styleEl.id = RUNTIME_FOUNDATION_STYLE_ID
      styleEl.textContent = RUNTIME_FOUNDATION_CSS
      head.appendChild(styleEl)
    }
  }
}

export const syncWebBrowserChromeTheme = (options: {
  readonly scheme: 'light' | 'dark'
  readonly surfaceColor: string
  readonly doc?: Document
}): void => {
  const doc = options.doc ?? (globalThis as { document?: Document }).document
  if (!doc) return
  const parsed = parseHexRgb(options.surfaceColor)
  const resolvedColor = parsed ? toHexColor(parsed) : options.surfaceColor

  if (doc.documentElement?.style) {
    doc.documentElement.style.colorScheme = options.scheme
    doc.documentElement.style.backgroundColor = resolvedColor
  }
  if (doc.body?.style) {
    doc.body.style.backgroundColor = resolvedColor
  }

  const head = doc.head
  if (!head) return
  const existing = Array.from(head.querySelectorAll('meta[name="theme-color"]'))
  if (existing.length === 0) {
    const meta = doc.createElement('meta')
    meta.setAttribute('name', 'theme-color')
    meta.setAttribute('content', resolvedColor)
    head.appendChild(meta)
    return
  }
  const [primary, ...duplicates] = existing
  // 移除 media="(prefers-color-scheme: dark)" 等静态媒体查询属性，使浏览器状态栏严格跟随应用内当前激活主题而非系统深色旧值
  primary!.removeAttribute('media')
  primary!.setAttribute('content', resolvedColor)
  for (const extra of duplicates) {
    extra.remove()
  }
}

const applyEffectiveBrowserChrome = (explicitDoc?: Document): void => {
  syncWebBrowserChromeTheme({
    scheme: baseChromeState.scheme,
    surfaceColor: routeSurfaceOverrideColor ?? baseChromeState.bgColor,
    ...(explicitDoc === undefined ? {} : { doc: explicitDoc }),
  })
}

export const setWebThemeBaseChrome = (
  input: { readonly scheme: 'light' | 'dark'; readonly bgColor: string },
  explicitDoc?: Document,
): void => {
  baseChromeState = { scheme: input.scheme, bgColor: input.bgColor }
  applyEffectiveBrowserChrome(explicitDoc)
}

export const setWebRouteSurfaceChromeOverride = (
  surfaceColor: string | null,
  explicitDoc?: Document,
): void => {
  routeSurfaceOverrideColor = surfaceColor
  applyEffectiveBrowserChrome(explicitDoc)
}

export const getWebViewportSnapshot = (): WebViewportSnapshot => currentSnapshot

export const subscribeWebViewport = (listener: ViewportListener): (() => void) => {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export interface WebViewportGlobalBridge {
  readonly getSnapshot: () => WebViewportSnapshot
  readonly subscribe: (listener: ViewportListener) => () => void
}

;(globalThis as unknown as { __JINGLUO_WEB_VIEWPORT__?: WebViewportGlobalBridge }).__JINGLUO_WEB_VIEWPORT__ = {
  getSnapshot: getWebViewportSnapshot,
  subscribe: subscribeWebViewport,
}

const publishSnapshot = (next: WebViewportSnapshot): void => {
  if (
    currentSnapshot.width === next.width &&
    currentSnapshot.height === next.height &&
    currentSnapshot.keyboardVisible === next.keyboardVisible &&
    currentSnapshot.keyboardHeight === next.keyboardHeight
  ) {
    return
  }
  currentSnapshot = next
  for (const listener of [...listeners]) {
    try {
      listener(next)
    } catch {
      // 单个监听器异常不得中断视口状态流
    }
  }
}

export const findWebScrollableAncestor = (target: Element, stopAt: Element | null): Element | null => {
  const g = globalThis as { getComputedStyle?: (el: Element) => CSSStyleDeclaration }
  if (typeof g.getComputedStyle !== 'function') return null
  for (let el: Element | null = target; el && el !== stopAt; el = el.parentElement) {
    const style = g.getComputedStyle(el)
    if (SCROLLABLE_OVERFLOW.test(style.overflowY) || SCROLLABLE_OVERFLOW.test(style.overflowX)) {
      return el
    }
  }
  return null
}

export const shouldPreventWebPageTouchMove = (event: TouchEvent, body: Element | null): boolean => {
  if (event.touches.length !== 1) return false
  const target = event.target
  if (!target || typeof Element !== 'function' || !(target instanceof Element)) return false
  if (target.tagName === 'INPUT' || target.tagName === 'LABEL') return false
  if (!body || !body.contains(target)) return false
  if (findWebScrollableAncestor(target, body) !== null) {
    return false
  }
  return true
}

/**
 * 计算移动端 Web 软键盘状态与安全钳制后的 `#root` 视口几何。
 *
 * 关键保护：
 *  - 使用 `referenceH = max(layoutH, restingLayoutH)` 计算键盘总遮挡量 `referenceH - safeVisualH`，
 *    修复 iOS Safari 在 `offsetTop === layoutH - visualH` 时旧公式 `layoutH - visualH - offsetTop === 0`
 *    误判键盘未弹出的缺陷，同时兼容 iOS 主屏幕 Web App (`WKWebView`) 键盘弹起时 `innerHeight` 一并收缩的场景；
 *  - 将 `safeOffsetTop` 严格钳制在 `[0, max(0, layoutH - safeVisualH)]`，杜绝 Standalone `WKWebView`
 *    或 iOS 18/26 `offsetTop` 残留导致 `#root` 下移越界把输入框推到键盘下方。
 */
export const computeWebViewportMetrics = (input: {
  readonly layoutW: number
  readonly layoutH: number
  readonly rawVisualH: number
  readonly rawOffsetTop: number
  readonly scale: number
  readonly inputActive: boolean
  readonly restingLayoutH: number
}): {
  readonly safeVisualH: number
  readonly safeOffsetTop: number
  readonly keyboardVisible: boolean
  readonly keyboardHeight: number
} => {
  const { layoutH, rawVisualH, rawOffsetTop, scale, inputActive, restingLayoutH } = input
  const minFloorH = layoutH > 0 ? Math.min(layoutH, MIN_SAFE_VIEWPORT_FLOOR_PX) : 0
  const safeVisualH = Math.max(minFloorH, Math.round(rawVisualH || layoutH))
  const maxValidOffsetTop = Math.max(0, Math.round(layoutH - safeVisualH))
  const safeOffsetTop =
    scale === 1 && inputActive
      ? Math.max(0, Math.min(Math.round(rawOffsetTop), maxValidOffsetTop))
      : 0
  const referenceH = Math.max(layoutH, restingLayoutH)
  const totalOcclusion = scale === 1 ? Math.max(0, Math.round(referenceH - safeVisualH)) : 0
  const keyboardVisible = inputActive && totalOcclusion >= KEYBOARD_MIN_OCCLUSION_PX
  return {
    safeVisualH,
    safeOffsetTop,
    keyboardVisible,
    keyboardHeight: keyboardVisible ? totalOcclusion : 0,
  }
}

/** 在 Web 根布局启动期安装一次，返回卸载清理函数；非 DOM 宿主安全返回空函数 */
export const installWebMobileViewportEngine = (): (() => void) => {
  const g = globalThis as unknown as {
    window?: Window & typeof globalThis
    document?: Document
    requestAnimationFrame?: (cb: () => void) => number
    cancelAnimationFrame?: (id: number) => void
  }
  const win = g.window
  const doc = g.document
  if (!win || !doc || !doc.documentElement) {
    return () => undefined
  }

  ensureWebMobileDocumentHead(doc)
  applyEffectiveBrowserChrome(doc)

  const rootStyle = doc.documentElement.style
  const viewport = win.visualViewport ?? null
  let rafId = 0
  const settleTimers = new Set<ReturnType<typeof setTimeout>>()
  let restingLayoutW = win.innerWidth || 0
  let restingLayoutH = Math.max(win.innerHeight || 0, Math.round(viewport?.height ?? 0))
  let postBlurHoldUntil = 0

  const clearSettleTimers = (): void => {
    for (const timer of settleTimers) {
      clearTimeout(timer)
    }
    settleTimers.clear()
  }

  const isTextInputFocused = (): boolean => {
    const active = doc.activeElement
    if (!active || typeof active.matches !== 'function') return false
    try {
      return active.matches(INPUT_FOCUS_SELECTOR)
    } catch {
      return false
    }
  }

  const resetWindowScrollIfNeeded = (scale: number): void => {
    if (scale !== 1) return
    const sx = win.scrollX || 0
    const sy = win.scrollY || 0
    if ((sx !== 0 || sy !== 0) && typeof win.scrollTo === 'function') {
      try {
        win.scrollTo(0, 0)
      } catch {
        // ignore mock window scroll errors
      }
    }
  }

  const syncViewport = (): void => {
    const layoutW = win.innerWidth || 0
    const layoutH = win.innerHeight || 0
    const scale = viewport?.scale ?? 1
    const rawVisualH = viewport?.height ?? layoutH
    const rawOffsetTop = viewport?.offsetTop ?? 0
    const inputActive = isTextInputFocused()

    resetWindowScrollIfNeeded(scale)

    const orientationFlipped =
      layoutW > 0 &&
      layoutH > 0 &&
      restingLayoutW > 0 &&
      restingLayoutH > 0 &&
      layoutW > layoutH !== restingLayoutW > restingLayoutH

    if (orientationFlipped) {
      restingLayoutW = layoutW
      restingLayoutH = Math.max(layoutH, Math.round(rawVisualH))
    } else if (!inputActive) {
      const widthChanged = Math.abs(layoutW - restingLayoutW) > 24
      restingLayoutW = layoutW
      if (widthChanged || Date.now() >= postBlurHoldUntil || layoutH >= restingLayoutH) {
        restingLayoutH = Math.max(layoutH, Math.round(rawVisualH))
      }
    }

    const metrics = computeWebViewportMetrics({
      layoutW,
      layoutH,
      rawVisualH,
      rawOffsetTop,
      scale,
      inputActive,
      restingLayoutH,
    })

    if (scale === 1 && inputActive) {
      rootStyle.setProperty('--app-viewport-height', `${metrics.safeVisualH}px`)
      rootStyle.setProperty('--app-viewport-top', `${metrics.safeOffsetTop}px`)
    } else if (!inputActive) {
      rootStyle.removeProperty('--app-viewport-height')
      rootStyle.removeProperty('--app-viewport-top')
    }

    publishSnapshot({
      width: layoutW,
      height: metrics.safeVisualH,
      keyboardVisible: metrics.keyboardVisible,
      keyboardHeight: metrics.keyboardHeight,
    })
  }

  const scheduleFrame = (): void => {
    if (typeof g.cancelAnimationFrame === 'function') g.cancelAnimationFrame(rafId)
    if (typeof g.requestAnimationFrame === 'function') {
      rafId = g.requestAnimationFrame(syncViewport)
    } else {
      syncViewport()
    }
  }

  const scheduleImmediateAndFrame = (): void => {
    syncViewport()
    scheduleFrame()
  }

  const onFocusOut = (): void => {
    postBlurHoldUntil = Date.now() + POST_BLUR_BASELINE_HOLD_MS
    scheduleFrame()
    clearSettleTimers()
    // 兜底修复 iOS 17/18/26 Standalone PWA 软键盘收起动画结束后 innerHeight / offsetTop 延迟回弹
    for (const delayMs of [120, 320]) {
      const timer = setTimeout(() => {
        settleTimers.delete(timer)
        syncViewport()
      }, delayMs)
      settleTimers.add(timer)
    }
  }

  const onWindowScroll = (): void => {
    resetWindowScrollIfNeeded(viewport?.scale ?? 1)
    scheduleFrame()
  }

  const onTouchMove = (event: TouchEvent): void => {
    if (shouldPreventWebPageTouchMove(event, doc.body)) {
      event.preventDefault()
    }
  }

  syncViewport()
  viewport?.addEventListener('resize', scheduleImmediateAndFrame)
  viewport?.addEventListener('scroll', scheduleImmediateAndFrame)
  win.addEventListener('resize', scheduleImmediateAndFrame)
  win.addEventListener('scroll', onWindowScroll, { passive: true })
  win.addEventListener('orientationchange', scheduleFrame)
  doc.addEventListener('focusin', scheduleImmediateAndFrame)
  doc.addEventListener('focusout', onFocusOut)
  doc.addEventListener('touchmove', onTouchMove, { passive: false })

  return () => {
    if (typeof g.cancelAnimationFrame === 'function') g.cancelAnimationFrame(rafId)
    clearSettleTimers()
    viewport?.removeEventListener('resize', scheduleImmediateAndFrame)
    viewport?.removeEventListener('scroll', scheduleImmediateAndFrame)
    win.removeEventListener('resize', scheduleImmediateAndFrame)
    win.removeEventListener('scroll', onWindowScroll)
    win.removeEventListener('orientationchange', scheduleFrame)
    doc.removeEventListener('focusin', scheduleImmediateAndFrame)
    doc.removeEventListener('focusout', onFocusOut)
    doc.removeEventListener('touchmove', onTouchMove)
    rootStyle.removeProperty('--app-viewport-height')
    rootStyle.removeProperty('--app-viewport-top')
  }
}

/** 窄屏手机浏览器左边缘右滑打开会话抽屉手势（宽度 < 960px 时生效） */
export const installWebEdgeSwipeDrawer = (options: {
  readonly isEnabled: () => boolean
  readonly onOpenDrawer: () => void
}): (() => void) => {
  const doc = (globalThis as { document?: Document; window?: Window }).document
  const win = (globalThis as { window?: Window }).window
  if (!doc || !win) return () => undefined

  let tracking: { id: number; startX: number; startY: number; fired: boolean } | null = null

  const onTouchStart = (ev: TouchEvent): void => {
    if (ev.touches.length !== 1 || (win.innerWidth || 0) >= 960 || !options.isEnabled()) {
      tracking = null
      return
    }
    const touch = ev.touches[0]
    if (!touch || touch.clientX > EDGE_SWIPE_ZONE_PX) {
      tracking = null
      return
    }
    tracking = { id: touch.identifier, startX: touch.clientX, startY: touch.clientY, fired: false }
  }

  const onTouchMove = (ev: TouchEvent): void => {
    if (!tracking || tracking.fired) return
    const touch = Array.from(ev.touches).find((item) => item.identifier === tracking?.id)
    if (!touch) return
    const dx = touch.clientX - tracking.startX
    const dy = Math.abs(touch.clientY - tracking.startY)
    if (dy > Math.max(24, dx)) {
      tracking = null
      return
    }
    if (dx >= EDGE_SWIPE_TRIGGER_PX) {
      tracking.fired = true
      options.onOpenDrawer()
    }
  }

  const clear = (): void => {
    tracking = null
  }

  doc.addEventListener('touchstart', onTouchStart, { passive: true })
  doc.addEventListener('touchmove', onTouchMove, { passive: true })
  doc.addEventListener('touchend', clear, { passive: true })
  doc.addEventListener('touchcancel', clear, { passive: true })

  return () => {
    doc.removeEventListener('touchstart', onTouchStart)
    doc.removeEventListener('touchmove', onTouchMove)
    doc.removeEventListener('touchend', clear)
    doc.removeEventListener('touchcancel', clear)
  }
}
