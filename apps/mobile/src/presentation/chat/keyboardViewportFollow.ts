// Consume one input-triggered viewport shrink on the next animation frame.
export const createKeyboardViewportFollow = (scrollToEnd: () => void) => {
  let height = 0
  let baseline = 0
  let deadline = 0
  let pendingCancel: (() => void) | undefined

  const cancel = () => {
    pendingCancel?.()
    pendingCancel = undefined
    deadline = 0
  }

  const scheduleFrame = (fn: () => void): (() => void) => {
    if (typeof requestAnimationFrame === 'function' && typeof cancelAnimationFrame === 'function') {
      const id = requestAnimationFrame(fn)
      return () => cancelAnimationFrame(id)
    }
    const timer = setTimeout(fn, 0)
    return () => clearTimeout(timer)
  }

  return {
    request(wasPinnedToBottom: boolean) {
      if (!wasPinnedToBottom || deadline > Date.now() || height === 0) return
      baseline = height
      deadline = Date.now() + 1500
    },
    layout(nextHeight: number) {
      if (nextHeight === height) return
      height = nextHeight
      pendingCancel?.()
      pendingCancel = undefined
      if (deadline <= Date.now() || height >= baseline - 1) return
      pendingCancel = scheduleFrame(() => {
        const stillPending = Date.now() <= deadline
        cancel()
        if (stillPending) scrollToEnd()
      })
    },
    cancel,
  }
}
