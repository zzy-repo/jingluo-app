import { useEffect } from 'react'
import { initChatBackground, useChatBackground } from '../../../../../src/services/chat/background.js'
import { useShellRuntime } from '../../shell/providers.js'
import {
  resolveChatBackdrop,
  type ResolvedChatBackdrop,
  type SessionBackgroundValue,
} from '../../shell/adapters/sessionBackground.js'

export const useDefaultChatBackground = () => {
  const { container, readOnly } = useShellRuntime()
  const web = container?.platform === 'web'
  const workspace = web ? undefined : container?.ports.defaultChatBackground ?? null
  const url = useChatBackground((state) => state.workspace === workspace ? state.url : null)
  useEffect(() => { void initChatBackground(workspace) }, [workspace])
  return { url, workspace, web, writable: workspace !== null && !readOnly }
}

export const useChatBackdrop = (applied: SessionBackgroundValue | null, imageUri: string | null = null): ResolvedChatBackdrop => {
  const { url } = useDefaultChatBackground()
  return resolveChatBackdrop(applied, url, imageUri)
}
