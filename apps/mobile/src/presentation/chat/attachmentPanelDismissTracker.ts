export interface AttachmentPanelDismissTracker {
  readonly isVisible: () => boolean
  readonly markKeepOpenTouchStart: () => void
  readonly handleRegionTouchStart: () => void
  readonly handleRegionTouchEnd: () => void
  readonly handleRegionTouchCancel: () => void
  readonly registerKeepOpenNode: (node: unknown) => void
  readonly unregisterKeepOpenNode: (node: unknown) => void
  readonly isDomTargetKeepOpen: (target: unknown) => boolean
  readonly handleWebPointerDown: (target: unknown) => void
  readonly handleWebPointerUp: (target: unknown) => void
  readonly handleWebPointerCancel: () => void
  readonly reset: () => void
}

export interface CreateAttachmentPanelDismissTrackerInput {
  readonly isVisible: () => boolean
  readonly onDismiss: () => void
}

export function createAttachmentPanelDismissTracker(
  input: CreateAttachmentPanelDismissTrackerInput,
): AttachmentPanelDismissTracker {
  let protectedTouchPending = false
  let activeNativeGesture: { protected: boolean; canceled: boolean } | null = null
  let webPointerOutsideDown = false
  const protectedDomNodes = new Set<unknown>()

  const isDomTargetKeepOpen = (target: unknown): boolean => {
    if (target === null || target === undefined) return false
    for (const node of protectedDomNodes) {
      if (
        node !== null &&
        typeof node === 'object' &&
        'contains' in node &&
        typeof (node as { contains?: unknown }).contains === 'function' &&
        (node as { contains: (candidate: unknown) => boolean }).contains(target)
      ) {
        return true
      }
    }
    return false
  }

  return {
    isVisible: input.isVisible,
    markKeepOpenTouchStart: () => {
      if (!input.isVisible()) return
      protectedTouchPending = true
      if (activeNativeGesture !== null) {
        activeNativeGesture.protected = true
      }
    },
    handleRegionTouchStart: () => {
      if (!input.isVisible()) {
        protectedTouchPending = false
        activeNativeGesture = null
        return
      }
      const isProtected = protectedTouchPending
      protectedTouchPending = false
      if (activeNativeGesture !== null && activeNativeGesture.protected) {
        return
      }
      activeNativeGesture = { protected: isProtected, canceled: false }
    },
    handleRegionTouchCancel: () => {
      protectedTouchPending = false
      if (activeNativeGesture !== null) {
        activeNativeGesture.canceled = true
      }
    },
    handleRegionTouchEnd: () => {
      protectedTouchPending = false
      const gesture = activeNativeGesture
      activeNativeGesture = null
      if (gesture === null || gesture.protected || gesture.canceled || !input.isVisible()) {
        return
      }
      input.onDismiss()
    },
    registerKeepOpenNode: (node: unknown) => {
      if (node !== null && node !== undefined) {
        protectedDomNodes.add(node)
      }
    },
    unregisterKeepOpenNode: (node: unknown) => {
      protectedDomNodes.delete(node)
    },
    isDomTargetKeepOpen,
    handleWebPointerDown: (target: unknown) => {
      if (!input.isVisible()) {
        webPointerOutsideDown = false
        return
      }
      webPointerOutsideDown = !isDomTargetKeepOpen(target)
    },
    handleWebPointerCancel: () => {
      webPointerOutsideDown = false
    },
    handleWebPointerUp: (target: unknown) => {
      const shouldCheck = webPointerOutsideDown
      webPointerOutsideDown = false
      if (!shouldCheck || !input.isVisible()) return
      if (isDomTargetKeepOpen(target)) return
      input.onDismiss()
    },
    reset: () => {
      protectedTouchPending = false
      activeNativeGesture = null
      webPointerOutsideDown = false
    },
  }
}
