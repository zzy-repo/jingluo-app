import { useEffect, useRef } from 'react'

import { translateUntrusted } from './chatI18n.js'
import type { SessionSummary } from '../../../../../src/services/chat/index.js'

import type { ChatDrawerPorts } from './chatDrawerPorts.js'
import { decideAutoTitle } from './chatDrawerViewModel.js'
import type { WorkbenchView } from './chatScreenModel.js'

export interface UseChatAutoTitleInput {
  readonly ports: ChatDrawerPorts | null

  readonly streaming: boolean
  readonly messages: WorkbenchView['messages']

  readonly sessionId: string | null

  readonly sessions: readonly SessionSummary[] | null

  readonly reload: () => Promise<void>
}

export const useChatAutoTitle = (input: UseChatAutoTitleInput): void => {
  const { ports, streaming, messages, sessionId, sessions, reload } = input

  const pendingRef = useRef(false)

  const doneRef = useRef<string | null>(null)

  useEffect(() => {
    if (streaming) {
      // 这一轮正在回答：记下「刚跑过一轮」，等它结束后再决定要不要生成标题
      pendingRef.current = true
      return
    }
    if (!pendingRef.current || ports === null || sessionId === null) {
      return
    }
    pendingRef.current = false
    const generator = ports.generateSessionTitle
    const decision = decideAutoTitle({
      streaming: false,
      messageCount: messages.length,
      firstUserText: messages.find((message) => message.role === 'user')?.text ?? '',
      hasGenerator: generator !== null,
      doneFor: doneRef.current,
      sessionId,
      currentTitle: sessions?.find((session) => session.id === sessionId)?.title ?? '',
      untitledLabel: translateUntrusted('untitledChat'),
    })
    if (!decision.generate || generator === null) {
      return
    }
    doneRef.current = sessionId
    void generator(decision.text)
      .then(async (title) => {
        const next = title.trim()
        if (next === '') {
          return
        }
        const ok = await ports.renameSession(sessionId, next)
        if (ok) {
          await reload()
        }
      })
      .catch(() => {
        // 标题失败不该冒泡：保持「新对话」，用户可手动改名
      })
  }, [streaming, messages, sessionId, sessions, ports, reload])
}
