import { useEffect, useRef, useState } from 'react'

import {
  chatRequestPreferences,
  subscribeSessionPromptsChanged,
} from '../../shell/adapters/chatRequestPreferences.js'

import type { ChatDrawerPorts } from './chatDrawerPorts.js'

export interface UseChatSessionPromptInput {
  readonly ports: ChatDrawerPorts | null

  readonly sessionId: string | null

  readonly routedSessionId?: string | null

  readonly nonce: number
}

export interface ChatSessionPromptApi {
  readonly draft: string
  readonly saved: string
  readonly busy: boolean
  readonly failed: boolean
  readonly setDraft: (draft: string) => void
  readonly save: () => void

  readonly cancel: () => void

  readonly clearPending: () => void

  readonly clearLocal: () => void
}

export const useChatSessionPrompt = (input: UseChatSessionPromptInput): ChatSessionPromptApi => {
  const { ports, sessionId, routedSessionId, nonce } = input
  const [draft, setDraft] = useState('')
  const [saved, setSaved] = useState('')
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const [externalRefreshSeq, setExternalRefreshSeq] = useState(0)
  const pendingRef = useRef<string | null>(null)

  useEffect(() => {
    return subscribeSessionPromptsChanged(() => {
      setExternalRefreshSeq((seq) => seq + 1)
    })
  }, [])

  // ── 换会话或备份导入/恢复更新提示词时读回该会话的提示词；新对话落库前只放内存 ──────────
  useEffect(() => {
    if (sessionId === null) {
      pendingRef.current = null
      chatRequestPreferences.set({ customPrompt: '' })
      setSaved('')
      setDraft('')
      setFailed(false)
      return
    }
    if (ports === null) {
      return
    }
    const pending = pendingRef.current
    // 仅当 sessionId 来自本页新对话首轮产出（路由仍为空）时才落库 pending；
    // 若用户直接切往已有路由会话，则丢弃未发送的新对话草稿提示词，禁止覆写目标会话人设（INV-04）。
    const isRouteSwitchToExisting = routedSessionId !== undefined && routedSessionId !== null && routedSessionId === sessionId
    if (pending !== null && !isRouteSwitchToExisting) {
      pendingRef.current = null
      void ports
        .writeSessionPrompt(sessionId, pending)
        .then(() => setSaved(pending))
        .catch(() => setFailed(true))
      return
    }
    if (isRouteSwitchToExisting && pending !== null) {
      pendingRef.current = null
    }
    // 先清掉上一个会话的提示词，读回来之前不许带着它发请求
    chatRequestPreferences.set({ customPrompt: '' })
    setFailed(false)
    let alive = true
    void ports
      .readSessionPrompt(sessionId)
      .then((text) => {
        if (!alive) {
          return
        }
        chatRequestPreferences.set({ customPrompt: text })
        setSaved(text)
        setDraft(text)
      })
      .catch(() => {
        if (alive) {
          setSaved('')
          setDraft('')
        }
      })
    return () => {
      alive = false
    }
  }, [ports, sessionId, routedSessionId, nonce, externalRefreshSeq])

  const save = (): void => {
    const text = draft.trim()
    if (ports === null || busy) {
      return
    }
    if (sessionId === null) {
      // 还没有会话 id：先让它对这一轮生效，会话 id 出现后落库
      pendingRef.current = text
      chatRequestPreferences.set({ customPrompt: text })
      setSaved(text)
      setFailed(false)
      return
    }
    setBusy(true)
    setFailed(false)
    void ports
      .writeSessionPrompt(sessionId, text)
      .then(() => {
        chatRequestPreferences.set({ customPrompt: text })
        setSaved(text)
        setDraft(text)
      })
      .catch(() => setFailed(true))
      .finally(() => setBusy(false))
  }

  return {
    draft,
    saved,
    busy,
    failed,
    setDraft,
    save,
    cancel: () => setDraft(saved),
    clearPending: () => {
      pendingRef.current = null
      chatRequestPreferences.set({ customPrompt: '' })
    },
    clearLocal: () => {
      setSaved('')
      setDraft('')
    },
  }
}
