const htmlElementOf = (node: unknown): HTMLElement | null =>
  typeof HTMLElement === 'function' && node instanceof HTMLElement ? node : null

export function setWebAriaExpanded(node: unknown, expanded: boolean): void {
  const element = htmlElementOf(node)
  if (typeof element?.setAttribute === 'function') element.setAttribute('aria-expanded', String(expanded))
}

export function readWebTestGatewayOrigin(platform: string): string | undefined {
  if (typeof __DEV__ === 'undefined' || !__DEV__ || platform !== 'web' ||
      process.env.EXPO_PUBLIC_JINGLUO_TEST_GATEWAY !== '1') return undefined
  const origin = globalThis.location?.origin
  return typeof origin === 'string' && /^http:\/\/127\.0\.0\.1:\d+$/.test(origin) ? origin : undefined
}

interface UsagePanelDrag {
  readonly isContentAtTop: () => boolean
  readonly onStart: () => boolean
  readonly onMove: (dy: number) => void
  readonly onEnd: (dy: number | null, velocity?: number) => void
}

export function attachUsagePanelDrag(
  node: unknown,
  handleTestId: string,
  callbacks: UsagePanelDrag,
): (() => void) | undefined {
  const panel = htmlElementOf(node)
  if (!panel || typeof panel.addEventListener !== 'function' || typeof panel.removeEventListener !== 'function' ||
      typeof Element !== 'function' || typeof PointerEvent !== 'function') return
  const handleSelector = `[data-testid="${handleTestId}"]`
  type Drag = { id: number; x: number; y: number; handle: boolean; dragging: boolean; lastY: number; lastAt: number; velocity: number }
  let pointer: Drag | null = null
  let touch: Drag | null = null
  const begin = (id: number, x: number, y: number, time: number, handle: boolean): Drag =>
    ({ id, x, y, handle, dragging: false, lastY: y, lastAt: time, velocity: 0 })
  const isHandle = (target: EventTarget | null) =>
    target instanceof Element && typeof target.closest === 'function' && target.closest(handleSelector) !== null
  const move = (drag: Drag, x: number, y: number, time: number) => {
    const dy = y - drag.y
    if (!drag.dragging) {
      if (Math.abs(dy) <= Math.max(6, Math.abs(x - drag.x))) return false
      if (!drag.handle && (dy <= 0 || !callbacks.isContentAtTop())) return false
      if (!callbacks.onStart()) return false
      drag.dragging = true
    }
    if (time > drag.lastAt) drag.velocity = (y - drag.lastY) / (time - drag.lastAt)
    drag.lastAt = time
    drag.lastY = y
    callbacks.onMove(dy)
    return true
  }
  const release = (drag: Drag, y: number, time: number) => {
    if (!drag.dragging) return
    const elapsed = time - drag.lastAt
    const velocity = elapsed > 90 ? 0 : y === drag.lastY ? drag.velocity : (y - drag.lastY) / Math.max(1, elapsed)
    callbacks.onEnd(y - drag.y, velocity)
  }
  const startDrag = (event: PointerEvent) => {
    if (!event.isPrimary || event.button !== 0) return
    const handle = isHandle(event.target)
    if (!handle && (event.pointerType === 'touch' || !callbacks.isContentAtTop())) return
    pointer = begin(event.pointerId, event.clientX, event.clientY, event.timeStamp, handle)
  }
  const moveDrag = (event: PointerEvent) => {
    const drag = pointer
    if (drag === null || drag.id !== event.pointerId) return
    const alreadyDragging = drag.dragging
    if (move(drag, event.clientX, event.clientY, event.timeStamp) && !alreadyDragging && typeof panel.setPointerCapture === 'function') {
      try { panel.setPointerCapture(event.pointerId) } catch { /* Pointer may already be inactive. */ }
    }
  }
  const finishDrag = (event: PointerEvent) => {
    const drag = pointer
    if (drag === null || drag.id !== event.pointerId) return
    pointer = null
    release(drag, event.clientY, event.timeStamp)
  }
  const cancelDrag = (event: PointerEvent) => {
    if (pointer?.id !== event.pointerId) return
    const dragging = pointer.dragging
    pointer = null
    if (dragging) callbacks.onEnd(null)
  }
  const loseCapture = (event: PointerEvent) => {
    if (event.target === panel) cancelDrag(event)
  }
  const startTouch = (event: TouchEvent) => {
    if (isHandle(event.target) || event.touches.length !== 1 || !callbacks.isContentAtTop()) return
    const point = event.touches[0]!
    touch = begin(point.identifier, point.clientX, point.clientY, event.timeStamp, false)
  }
  const moveTouch = (event: TouchEvent) => {
    const drag = touch
    const point = event.touches[0]
    if (!drag || !point || point.identifier !== drag.id) return
    if (event.touches.length !== 1 || !event.cancelable || (!drag.dragging && point.clientY < drag.y - 6)) {
      touch = null
      if (drag.dragging) callbacks.onEnd(null)
      return
    }
    if (move(drag, point.clientX, point.clientY, event.timeStamp)) event.preventDefault()
  }
  const finishTouch = (event: TouchEvent) => {
    const drag = touch
    if (!drag) return
    const point = Array.from(event.changedTouches).find((item) => item.identifier === drag.id)
    if (!point) return
    touch = null
    if (event.type === 'touchcancel') {
      if (drag.dragging) callbacks.onEnd(null)
    } else release(drag, point.clientY, event.timeStamp)
  }

  panel.addEventListener('touchstart', startTouch)
  panel.addEventListener('touchmove', moveTouch, { passive: false })
  panel.addEventListener('touchend', finishTouch)
  panel.addEventListener('touchcancel', finishTouch)
  panel.addEventListener('pointerdown', startDrag)
  panel.addEventListener('pointermove', moveDrag)
  panel.addEventListener('pointerup', finishDrag)
  panel.addEventListener('pointercancel', cancelDrag)
  panel.addEventListener('lostpointercapture', loseCapture)
  return () => {
    panel.removeEventListener('touchstart', startTouch)
    panel.removeEventListener('touchmove', moveTouch)
    panel.removeEventListener('touchend', finishTouch)
    panel.removeEventListener('touchcancel', finishTouch)
    panel.removeEventListener('pointerdown', startDrag)
    panel.removeEventListener('pointermove', moveDrag)
    panel.removeEventListener('pointerup', finishDrag)
    panel.removeEventListener('pointercancel', cancelDrag)
    panel.removeEventListener('lostpointercapture', loseCapture)
  }
}
