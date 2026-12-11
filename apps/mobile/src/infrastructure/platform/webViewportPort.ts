/**
 * Web 移动端多机型视口、软键盘跟随、防整页橡皮筋锁死与边缘右滑手势端口。
 *
 * 融合旧版 `zzy-repo/jingluo-app/src/app/viewport.ts` 经多轮真机回归（320/360/390/412px、iOS Safari、
 * Android Chrome、微信/抖音内置 WebView）验证的三条铁律：
 *  1. 软键盘视觉视口跟随：仅当 `input/textarea` 聚焦且未处于双指缩放（`visualViewport.scale === 1`）时，
 *     将真实可视区高度与顶部偏移同步至 `--app-viewport-height` 与 `--app-viewport-top`，确保顶栏不被顶出屏幕、
 *     底部输入框不被软键盘遮挡；失焦立刻复位，不等 Safari 延迟 resize；
 *  2. Fail-Open 防整页橡皮筋滚动：仅拦截「单指 + 祖先链上不存在任何 `overflow: auto|scroll` 容器」的
 *     `touchmove`，保留消息列表、抽屉、设置弹窗的顺滑滚动与双指缩放，杜绝整页触摸锁死（旧版 Issue #30/#218）；
 *  3. 左边缘右滑呼出抽屉：窄于 960px 的手机视口下，支持从屏幕左侧 24px 热区水平右滑呼出会话抽屉。
 */

export interface WebViewportSnapshot {
  readonly width: number
  readonly height: number
  readonly keyboardVisible: boolean
  readonly keyboardHeight: number
}

const SCROLLABLE_OVERFLOW = /auto|scroll/
const INPUT_FOCUS_SELECTOR = 'textarea, input:not([type="file"]):not([type="checkbox"]):not([type="radio"])'
const KEYBOARD_MIN_OCCLUSION_PX = 100
const EDGE_SWIPE_ZONE_PX = 24
const EDGE_SWIPE_TRIGGER_PX = 56

type ViewportListener = (snapshot: WebViewportSnapshot) => void

const listeners = new Set<ViewportListener>()
let currentSnapshot: WebViewportSnapshot = {
  width: 0,
  height: 0,
  keyboardVisible: false,
  keyboardHeight: 0,
}

export const getWebViewportSnapshot = (): WebViewportSnapshot => currentSnapshot

export const subscribeWebViewport = (listener: ViewportListener): (() => void) => {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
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
  if (!body || !body.contains(target)) return false
  if (findWebScrollableAncestor(target, body) !== null) {
    return false
  }
  return true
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

  const rootStyle = doc.documentElement.style
  const viewport = win.visualViewport ?? null
  let rafId = 0

  const isTextInputFocused = (): boolean => {
    const active = doc.activeElement
    if (!active || typeof active.matches !== 'function') return false
    try {
      return active.matches(INPUT_FOCUS_SELECTOR)
    } catch {
      return false
    }
  }

  const syncViewport = (): void => {
    const layoutW = win.innerWidth || 0
    const layoutH = win.innerHeight || 0
    const scale = viewport?.scale ?? 1
    const visualH = viewport?.height ?? layoutH
    const offsetTop = viewport?.offsetTop ?? 0
    const occlusion = scale === 1 ? Math.max(0, Math.round(layoutH - visualH - offsetTop)) : 0
    const inputActive = isTextInputFocused()
    const keyboardVisible = inputActive && occlusion >= KEYBOARD_MIN_OCCLUSION_PX

    if (scale === 1 && inputActive) {
      rootStyle.setProperty('--app-viewport-height', `${Math.round(visualH)}px`)
      rootStyle.setProperty('--app-viewport-top', `${Math.round(offsetTop)}px`)
    } else if (!inputActive) {
      rootStyle.removeProperty('--app-viewport-height')
      rootStyle.removeProperty('--app-viewport-top')
    }

    publishSnapshot({
      width: layoutW,
      height: Math.round(visualH),
      keyboardVisible,
      keyboardHeight: keyboardVisible ? occlusion : 0,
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

  const onTouchMove = (event: TouchEvent): void => {
    if (shouldPreventWebPageTouchMove(event, doc.body)) {
      event.preventDefault()
    }
  }

  syncViewport()
  viewport?.addEventListener('resize', scheduleImmediateAndFrame)
  viewport?.addEventListener('scroll', scheduleImmediateAndFrame)
  win.addEventListener('resize', scheduleImmediateAndFrame)
  win.addEventListener('orientationchange', scheduleFrame)
  doc.addEventListener('focusin', scheduleImmediateAndFrame)
  doc.addEventListener('focusout', scheduleFrame)
  doc.addEventListener('touchmove', onTouchMove, { passive: false })

  return () => {
    if (typeof g.cancelAnimationFrame === 'function') g.cancelAnimationFrame(rafId)
    viewport?.removeEventListener('resize', scheduleImmediateAndFrame)
    viewport?.removeEventListener('scroll', scheduleImmediateAndFrame)
    win.removeEventListener('resize', scheduleImmediateAndFrame)
    win.removeEventListener('orientationchange', scheduleFrame)
    doc.removeEventListener('focusin', scheduleImmediateAndFrame)
    doc.removeEventListener('focusout', scheduleFrame)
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
