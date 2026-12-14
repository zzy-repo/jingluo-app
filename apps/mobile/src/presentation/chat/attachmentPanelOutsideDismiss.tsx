import type { ReactNode } from 'react'
import { createContext, useCallback, useContext, useEffect, useMemo, useRef } from 'react'
import { View, type StyleProp, type ViewStyle } from 'react-native'

import {
  createAttachmentPanelDismissTracker,
  type AttachmentPanelDismissTracker,
} from './attachmentPanelDismissTracker.js'
import { bindWebEscapeClose, usesWebChatRenderer } from './chatPlatformAdapter.js'

export {
  createAttachmentPanelDismissTracker,
  type AttachmentPanelDismissTracker,
  type CreateAttachmentPanelDismissTrackerInput,
} from './attachmentPanelDismissTracker.js'

const AttachmentPanelDismissContext = createContext<AttachmentPanelDismissTracker | null>(null)

export interface AttachmentPanelKeepOpenProps {
  readonly ref: (node: unknown) => void
  readonly onTouchStart: (() => void) | undefined
}

export function useAttachmentPanelKeepOpenProps(enabled = true): AttachmentPanelKeepOpenProps {
  const tracker = useContext(AttachmentPanelDismissContext)
  const prevNodeRef = useRef<unknown>(null)

  const ref = useCallback(
    (node: unknown): void => {
      if (prevNodeRef.current !== null && prevNodeRef.current !== node) {
        tracker?.unregisterKeepOpenNode(prevNodeRef.current)
        prevNodeRef.current = null
      }
      if (enabled && node !== null && node !== undefined && tracker !== null) {
        prevNodeRef.current = node
        tracker.registerKeepOpenNode(node)
      }
    },
    [enabled, tracker],
  )

  useEffect(() => {
    if (!enabled && prevNodeRef.current !== null) {
      tracker?.unregisterKeepOpenNode(prevNodeRef.current)
      prevNodeRef.current = null
    }
    return () => {
      if (prevNodeRef.current !== null) {
        tracker?.unregisterKeepOpenNode(prevNodeRef.current)
        prevNodeRef.current = null
      }
    }
  }, [enabled, tracker])

  const handleTouchStart = useCallback(() => {
    tracker?.markKeepOpenTouchStart()
  }, [tracker])

  const isWeb = usesWebChatRenderer()
  return useMemo<AttachmentPanelKeepOpenProps>(
    () => ({
      ref,
      onTouchStart: enabled && !isWeb && tracker !== null ? handleTouchStart : undefined,
    }),
    [enabled, handleTouchStart, isWeb, ref, tracker],
  )
}

export interface AttachmentPanelDismissRegionProps {
  readonly visible: boolean
  readonly onDismiss?: (() => void) | undefined
  readonly style?: StyleProp<ViewStyle>
  readonly children: ReactNode
}

export function AttachmentPanelDismissRegion(props: AttachmentPanelDismissRegionProps): ReactNode {
  const parentTracker = useContext(AttachmentPanelDismissContext)
  const stateRef = useRef({ visible: props.visible, onDismiss: props.onDismiss })
  stateRef.current = { visible: props.visible, onDismiss: props.onDismiss }

  const localTrackerRef = useRef<AttachmentPanelDismissTracker | null>(null)
  if (localTrackerRef.current === null) {
    localTrackerRef.current = createAttachmentPanelDismissTracker({
      isVisible: () => stateRef.current.visible,
      onDismiss: () => {
        stateRef.current.onDismiss?.()
      },
    })
  }
  const localTracker = localTrackerRef.current
  const isRootRegion = parentTracker === null

  useEffect(() => {
    if (!isRootRegion || !props.visible) {
      localTracker.reset()
      return undefined
    }
    if (!usesWebChatRenderer() || typeof document === 'undefined') {
      return undefined
    }
    const onMouseDown = (event: MouseEvent): void => {
      if (event.button !== 0) return
      localTracker.handleWebPointerDown(event.target)
    }
    const onMouseUp = (event: MouseEvent): void => {
      if (event.button !== 0) return
      localTracker.handleWebPointerUp(event.target)
    }
    const onTouchStart = (event: TouchEvent): void => {
      localTracker.handleWebPointerDown(event.target)
    }
    const onTouchEnd = (event: TouchEvent): void => {
      localTracker.handleWebPointerUp(event.target)
    }
    const onTouchCancel = (): void => {
      localTracker.handleWebPointerCancel()
    }
    document.addEventListener('mousedown', onMouseDown, true)
    document.addEventListener('mouseup', onMouseUp, false)
    document.addEventListener('touchstart', onTouchStart, true)
    document.addEventListener('touchend', onTouchEnd, false)
    document.addEventListener('touchcancel', onTouchCancel, true)
    const unbindEscape = bindWebEscapeClose(true, () => {
      stateRef.current.onDismiss?.()
    })
    return () => {
      document.removeEventListener('mousedown', onMouseDown, true)
      document.removeEventListener('mouseup', onMouseUp, false)
      document.removeEventListener('touchstart', onTouchStart, true)
      document.removeEventListener('touchend', onTouchEnd, false)
      document.removeEventListener('touchcancel', onTouchCancel, true)
      unbindEscape?.()
      localTracker.reset()
    }
  }, [isRootRegion, localTracker, props.visible])

  if (!isRootRegion) {
    return props.children
  }

  const attachNativeTouch = props.visible && !usesWebChatRenderer()

  return (
    <AttachmentPanelDismissContext.Provider value={localTracker}>
      <View
        collapsable={false}
        style={props.style}
        onTouchStart={attachNativeTouch ? localTracker.handleRegionTouchStart : undefined}
        onTouchEnd={attachNativeTouch ? localTracker.handleRegionTouchEnd : undefined}
        onTouchCancel={attachNativeTouch ? localTracker.handleRegionTouchCancel : undefined}
      >
        {props.children}
      </View>
    </AttachmentPanelDismissContext.Provider>
  )
}
