import { useCallback, useMemo, useRef, useState, type ReactNode } from 'react'
import { TextInput } from 'react-native'

import { BranchFromHereSheet, CHAT_TOOL_IDS, IconBranchOutline16, IconButton, useTokens } from '@jingluo/ui-native'
import type { Session } from '../../../../../src/services/chat/index.js'
import { branchConfirmView, chatRichText, creativeBranchLabels } from './chatRichViewModel.js'

export interface BranchCreationResult {
  readonly ok: boolean

  readonly sessionId?: string

  readonly reason?: string
}

export interface BranchFromHereDialogProps {
  readonly visible: boolean

  readonly session: Session

  readonly atMessageId: string
  readonly createBranch: (input: {
    readonly sessionId: string
    readonly atMessageId: string
    readonly title?: string
  }) => Promise<BranchCreationResult>

  readonly onCreated: (sessionId: string) => void
  readonly onCancel: () => void
}

export function BranchFromHereDialog(props: BranchFromHereDialogProps): ReactNode {
  const tokens = useTokens()
  const pending = useRef(false)
  const [name, setName] = useState(props.session.title)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)

  const view = useMemo(
    () => branchConfirmView(props.session, props.atMessageId),
    [props.session, props.atMessageId]
  )

  const confirm = useCallback(async (): Promise<void> => {
    if (pending.current) return
    pending.current = true
    setBusy(true)
    setFailure(null)
    try {
      const result = await props.createBranch({
        sessionId: props.session.id,
        atMessageId: props.atMessageId,
        title: name,
      })
      if (result.ok && result.sessionId !== undefined) {
        props.onCreated(result.sessionId)
        return
      }
      setFailure(chatRichText('chat.branch.failed', { reason: result.reason ?? '' }))
    } catch {
      setFailure(creativeBranchLabels().creationFailed)
    } finally {
      pending.current = false
      setBusy(false)
    }
  }, [name, props])

  return (
    <BranchFromHereSheet
      visible={props.visible}
      title={view.title}
      message={failure === null ? view.message : `${view.message}\n${failure}`}
      keptMessage={view.keptMessage}
      droppedMessage={view.droppedMessage}
      confirmLabel={view.confirmLabel}
      cancelLabel={view.cancelLabel}
      confirmable={view.confirmable}
      busy={busy}
      nameField={(
        <TextInput
          value={name}
          onChangeText={setName}
          editable={!busy}
          accessibilityLabel={creativeBranchLabels().name}
          placeholder={creativeBranchLabels().name}
          placeholderTextColor={tokens.color.textMuted}
          style={[tokens.type.ui, { color: tokens.color.text, minHeight: 44 }]}
        />
      )}
      onConfirm={() => void confirm()}
      onCancel={props.onCancel}
    />
  )
}

export interface BranchFromHereEntryProps {
  readonly onPress: () => void
  readonly disabled?: boolean
}

export function BranchFromHereEntry(props: BranchFromHereEntryProps): ReactNode {
  return (
    <IconButton
      testID={CHAT_TOOL_IDS.branchFromHere}
      size="xs"
      tone="tertiary"
      accessibilityLabel={chatRichText('chat.branch.fromHere')}
      disabled={props.disabled}
      onPress={props.onPress}
    >
      <IconBranchOutline16 size={16} />
    </IconButton>
  )
}
