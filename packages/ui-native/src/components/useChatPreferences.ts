import { useCallback, useState } from 'react'

/** 主聊天工作台界面偏好状态（深度思考 / 智能搜索 / 轻量提示）。 */
export interface ChatPreferences {
  readonly searchOn: boolean
  readonly setSearchOn: (on: boolean) => void
  readonly thinkingOn: boolean
  readonly setThinkingOn: (on: boolean) => void
  readonly notice: string | null
  readonly showNotice: (text: string | null) => void
}

export const useChatPreferences = (): ChatPreferences => {
  const [searchOn, setSearchOnState] = useState(false)
  const [thinkingOn, setThinkingOnState] = useState(true)
  const [notice, setNotice] = useState<string | null>(null)
  const setSearchOn = useCallback((on: boolean) => {
    setSearchOnState(on)
  }, [])
  const setThinkingOn = useCallback((on: boolean) => {
    setThinkingOnState(on)
  }, [])
  const showNotice = useCallback((text: string | null) => {
    setNotice(text)
  }, [])
  return { searchOn, setSearchOn, thinkingOn, setThinkingOn, notice, showNotice }
}
