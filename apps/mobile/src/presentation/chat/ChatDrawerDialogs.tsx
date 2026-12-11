import type { ReactNode } from 'react'
import { StyleSheet, Text } from 'react-native'

import { Modal, useTokens } from '@jingluo/ui-native'

import { translateUntrusted } from './chatI18n.js'

export interface ChatDrawerDialogsProps {
  readonly deleting: boolean
  readonly confirmDelete: () => Promise<void>
  readonly cancelDelete: () => void

  readonly busy: boolean

  readonly actionError: string | null
  readonly clearActionError: () => void
}

export function ChatDrawerDialogs(props: ChatDrawerDialogsProps): ReactNode {
  const tokens = useTokens()
  return (
    <>
      <Modal
        visible={props.deleting}
        title={translateUntrusted('deleteSessionModalContentTitle')}
        confirmLabel={translateUntrusted('delete')}
        cancelLabel={translateUntrusted('cancel')}
        busy={props.busy}
        dismissible
        showCancelButton
        showCloseButton={false}
        onConfirm={() => {
          void props.confirmDelete()
        }}
        onRequestClose={() => {
          if (!props.busy) {
            props.cancelDelete()
          }
        }}
      >
        <Text style={[styles.dialogBody, { color: tokens.color.textSecondary }]}>
          {translateUntrusted('deleteSessionWithFilesDescription')}
        </Text>
      </Modal>

      {/* 会话动作失败：如实弹出来（重命名失败 / 删除失败各自带明确的失败文案），不静默吞掉。
          标题就是失败原因，正文不再补一句万能话术（`Modal` 的 children 可省）。 */}
      <Modal
        visible={props.actionError !== null}
        title={props.actionError ?? ''}
        confirmLabel={translateUntrusted('close')}
        showCancelButton={false}
        onConfirm={props.clearActionError}
        onRequestClose={props.clearActionError}
      />
    </>
  )
}

const styles = StyleSheet.create({
  // 弹窗正文：`.modalBody` 一档的次要正文（13/20，色由渲染处给 `textSecondary`）
  dialogBody: { fontSize: 13, lineHeight: 20 },
})
