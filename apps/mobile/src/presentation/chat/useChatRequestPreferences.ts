import type { ChatMode, ChatPreferences } from '@jingluo/ui-native'
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react'

import {
  chatRequestPreferences,
  effectiveThinking,
  type ChatRequestPreferences,
} from '../../shell/adapters/chatRequestPreferences.js'

const NOTICE_AUTO_DISMISS_MS = 3500

export const useChatRequestPreferences = (
  holder: ChatRequestPreferences = chatRequestPreferences
): ChatPreferences => {
  const state = useSyncExternalStore(holder.subscribe, holder.get, holder.get)
  const [notice, setNotice] = useState<string | null>(null)
  useEffect(() => {
    if (notice === null) return
    const timer = setTimeout(() => setNotice(null), NOTICE_AUTO_DISMISS_MS)
    return () => clearTimeout(timer)
  }, [notice])
  const setMode = useCallback((mode: ChatMode) => holder.set({ mode }), [holder])
  const setSearchOn = useCallback((search: boolean) => holder.set({ search }), [holder])
  const setThinkingOn = useCallback((thinking: boolean) => holder.set({ reasoning: thinking ? 'on' : 'off' }), [holder])
  const showNotice = useCallback((text: string | null) => setNotice(text), [])
  const thinkingOn = effectiveThinking(state)
  return useMemo(
    () => ({
      mode: state.mode,
      setMode,
      searchOn: state.search,
      setSearchOn,
      thinkingOn,
      setThinkingOn,
      notice,
      showNotice,
    }),
    [state.mode, state.search, thinkingOn, notice, setMode, setSearchOn, setThinkingOn, showNotice]
  )
}
