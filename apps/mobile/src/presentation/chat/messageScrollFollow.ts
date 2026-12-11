export type MessageFrameScheduler = (callback: (time: number) => void) => number
export type MessageFrameCanceller = (frame: number) => void

/** Coalesces list size changes into one bottom-follow frame without stealing a user's scroll. */
export const createMessageScrollFollow = (
  schedule: MessageFrameScheduler,
  cancelFrame: MessageFrameCanceller,
  scrollToEnd: () => void,
) => {
  let pinned = true
  let frame: number | null = null
  let contentHeight: number | null = null
  let lastOffsetY = 0
  let suppressedLayoutOffset: number | null = null

  const cancel = () => {
    if (frame !== null) cancelFrame(frame)
    frame = null
    suppressedLayoutOffset = null
  }

  const request = () => {
    if (!pinned || frame !== null) return
    frame = schedule(() => {
      frame = null
      suppressedLayoutOffset = null
      if (pinned) scrollToEnd()
    })
  }

  return {
    cancel,
    request,
    syncPinned(next: boolean) {
      pinned = next
      if (!next) cancel()
      else request()
    },
    contentSizeChanged(height: number) {
      if (contentHeight !== null && height > contentHeight && pinned) {
        suppressedLayoutOffset = lastOffsetY
      }
      contentHeight = height
      request()
    },
    shouldDispatchScroll(offsetY: number) {
      if (pinned && suppressedLayoutOffset !== null && offsetY === suppressedLayoutOffset) return false
      suppressedLayoutOffset = null
      lastOffsetY = offsetY
      return true
    },
  }
}
