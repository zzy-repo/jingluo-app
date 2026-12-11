import { useEffect, useMemo, useSyncExternalStore } from 'react'

import {
  createChatScreenCore,
  type ChatScreenActions,
  type ChatScreenCore,
  type ChatScreenPorts,
} from './chatScreenCore.js'
import type { WorkbenchView } from './chatScreenModel.js'

export type UseChatScreenResult = {
  readonly view: WorkbenchView
  readonly actions: ChatScreenActions
  readonly core: ChatScreenCore
}

export const useChatScreen = (ports: ChatScreenPorts | null): UseChatScreenResult => {
  const core = useMemo<ChatScreenCore>(() => createChatScreenCore(ports), [ports])
  const view = useSyncExternalStore(core.subscribe, core.getSnapshot, core.getSnapshot)

  useEffect(() => {
    void core.boot()
    return () => {
      core.dispose()
    }
  }, [core])

  return { view, actions: core.actions, core }
}
