import { useCallback, useState } from 'react'

import type { Session } from '../../../../../src/services/chat/index.js'
import { translateUntrusted } from './chatI18n.js'
import { copyTextWithFeedback } from './chatPlatformAdapter.js'
import { chatRichText } from './chatRichViewModel.js'

import type { AttachmentTrayProps } from './AttachmentTray.js'
import type { ChatWorkbenchProps } from './ChatWorkbench.js'
import type { ChatDrawerPorts } from './chatDrawerPorts.js'
import type { RichChatHandlers } from './chatScreenWiring.js'
import type { RichCopyPayload } from './RichMessageBody.js'

export interface UseChatRichContentInput {
  readonly rich: RichChatHandlers | null
  readonly ports: ChatDrawerPorts | null
  readonly sessionId: string | null
  readonly attachmentTray: AttachmentTrayProps | null
  readonly onBranchCreated: (newSessionId: string) => void
  readonly onNotice?: (message: string) => void
}

const copySuccessNoticeOf = (payload: RichCopyPayload | string): string | undefined => {
  if (typeof payload === 'string') return undefined
  if (payload.kind === 'math-inline' || payload.kind === 'math-block') return chatRichText('chat.math.copied')
  if (payload.kind === 'table') return chatRichText('chat.table.copiedGfm')
  return undefined
}

export const useChatRichContent = (input: UseChatRichContentInput): Partial<ChatWorkbenchProps> => {
  const { rich, ports, sessionId, attachmentTray, onBranchCreated, onNotice } = input
  const [branchTarget, setBranchTarget] = useState<{
    readonly session: Session
    readonly messageId: string
  } | null>(null)

  const report = useCallback(
    (message: string): void => {
      if (onNotice === undefined) {
        console.warn(`[chat] ${message}`)
        return
      }
      onNotice(message)
    },
    [onNotice],
  )

  const copyToClipboard = useCallback(
    (payload: RichCopyPayload | string, successNotice?: string): void => {
      if (rich === null) return
      void copyTextWithFeedback(() => rich.copyText(payload), report, translateUntrusted('copyFailed')).then((ok) => {
        if (!ok) return
        const notice = successNotice ?? copySuccessNoticeOf(payload)
        if (notice !== undefined) onNotice?.(notice)
      })
    },
    [rich, report, onNotice],
  )

  const requestBranchFromHere = useCallback(
    (messageId: string): void => {
      if (ports === null || sessionId === null) {
        report(translateUntrusted('chatBranchFromHereFailed'))
        return
      }
      void ports
        .openSession(sessionId)
        .then((opened) => {
          if (opened === null) {
            report(translateUntrusted('chatBranchFromHereFailed'))
            return
          }
          setBranchTarget({ session: opened, messageId })
        })
        .catch(() => {
          report(translateUntrusted('chatBranchFromHereFailed'))
        })
    },
    [ports, sessionId, report],
  )

  const handleCopyDiagnostics = useCallback(
    (text: string) => copyToClipboard(text, translateUntrusted('copied')),
    [copyToClipboard],
  )
  const handleDownloadCode = useCallback(
    ({ fileName, text }: { readonly fileName: string; readonly text: string }) => {
      if (rich === null) return
      void rich
        .downloadCode({ fileName, text })
        .then((result) => {
          if (!result.ok) report(translateUntrusted('codeDownloadFailed'))
        })
        .catch(() => {
          report(translateUntrusted('codeDownloadFailed'))
        })
    },
    [rich, report],
  )

  if (rich === null) return {}

  return {
    richText: true,
    onCopyText: copyToClipboard,
    onCopyMessage: (text) => copyToClipboard(text),
    onCopyDiagnostics: handleCopyDiagnostics,
    onDownloadCode: handleDownloadCode,
    onRequestBranchFromHere: requestBranchFromHere,
    branchDialog:
      branchTarget === null
        ? null
        : {
            visible: true,
            session: branchTarget.session,
            atMessageId: branchTarget.messageId,
            createBranch: (branchInput) => rich.forkFromHere(branchInput),
            onCreated: (newSessionId) => {
              setBranchTarget(null)
              onBranchCreated(newSessionId)
            },
            onCancel: () => setBranchTarget(null),
          },
    ...(attachmentTray === null ? {} : { attachmentTray }),
  }
}
