import type { DraftAttachment } from '../../../../../src/features/attachments/index.js'
import { useFocusEffect } from 'expo-router'
import { useCallback, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { buildContextPlan, TRUNCATION_MARKER } from '@jingluo/core/assets'
import { AttachmentParseError } from '@jingluo/contracts/attachments'

import { translateUntrusted } from './chatI18n.js'
import { isAttachmentSdkEnabled, subscribeAttachmentSdkToggle } from '../../shell/adapters/attachmentSdkToggle.js'
import { DEFAULT_ATTACHMENT_TOKEN_BUDGET } from '../../shell/adapters/chatAttachmentContext.js'
import { createPickedFileParser } from '../../shell/adapters/chatAttachmentParser.js'
import { chatRequestPreferences } from '../../shell/adapters/chatRequestPreferences.js'
import { PickedImageError, readPickedResponsesImage } from '../../shell/adapters/responsesImagePicker.js'
import { MAX_RESPONSES_IMAGE_BYTES, MAX_RESPONSES_ROUND_IMAGE_BYTES, RESPONSES_IMAGE_UNSUPPORTED } from '../../shell/adapters/responsesImages.js'

import { isImagePickedFile } from './attachmentImagePipeline.js'
import type { AttachmentTrayProps } from './AttachmentTray.js'
import { channelOfSource } from './chatDrawerViewModel.js'
import type { ChatDrawerPorts } from './chatDrawerPorts.js'
import type { PickedDocument } from './chatPlatformAdapter.js'
import type { RichAttachmentItem, RichChatHandlers } from './chatScreenWiring.js'

export interface UseChatAttachmentsInput {
  readonly rich: RichChatHandlers | null
  readonly ports: ChatDrawerPorts | null
  readonly submit: () => void
  readonly submitEdit?: () => void
  readonly pickImage?: NonNullable<AttachmentTrayProps['pickImage']>
  readonly pickImages?: NonNullable<AttachmentTrayProps['pickImages']>
  readonly onNotice?: (message: string) => void
  readonly onImageUnsupported?: () => void
}

export interface ChatAttachmentsApi {
  readonly tray: AttachmentTrayProps | null
  readonly editTray: AttachmentTrayProps | null
}

const NO_ATTACHMENTS: readonly RichAttachmentItem[] = []

export const useChatAttachments = (input: UseChatAttachmentsInput): ChatAttachmentsApi => {
  const { rich, ports, submit, submitEdit, pickImage, pickImages, onNotice, onImageUnsupported } = input
  const [attachChannel, setAttachChannel] = useState('third-party')
  const attachmentSdkEnabled = useSyncExternalStore(
    subscribeAttachmentSdkToggle,
    isAttachmentSdkEnabled,
    isAttachmentSdkEnabled,
  )
  const parsePickedFile = useMemo(
    () => createPickedFileParser(),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 开关决定解析器模式
    [attachmentSdkEnabled],
  )
  const pickerRef = useRef<NonNullable<AttachmentTrayProps['pickerRef']>['current']>(null)
  const editPickerRef = useRef<NonNullable<AttachmentTrayProps['pickerRef']>['current']>(null)
  const ingestRef = useRef<NonNullable<AttachmentTrayProps['ingestRef']>['current']>(null)
  const editIngestRef = useRef<NonNullable<AttachmentTrayProps['ingestRef']>['current']>(null)

  const subscribe = useCallback((listener: () => void) => rich?.subscribeAttachments(listener) ?? (() => {}), [rich])
  const getSnapshot = useCallback(() => rich?.getAttachments() ?? NO_ATTACHMENTS, [rich])
  const items = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  const drafts = useMemo(() => items.map(toDraftAttachment), [items])

  const subscribeEdit = useCallback((listener: () => void) => rich?.subscribeEditAttachments?.(listener) ?? (() => {}), [rich])
  const getEditSnapshot = useCallback(() => rich?.getEditAttachments?.() ?? NO_ATTACHMENTS, [rich])
  const editItems = useSyncExternalStore(subscribeEdit, getEditSnapshot, getEditSnapshot)
  const editDrafts = useMemo(() => editItems.map(toDraftAttachment), [editItems])

  const patchAttachment = (attachmentId: string, patch: Partial<RichAttachmentItem>): void => {
    if (rich === null) return
    rich.setAttachments(
      rich.getAttachments().map((item) => (item.attachmentId === attachmentId ? { ...item, ...patch } : item)),
    )
  }

  const removeAttachment = (attachmentId: string): void => {
    if (rich === null) return
    rich.setAttachments(rich.getAttachments().filter((item) => item.attachmentId !== attachmentId))
  }

  const patchEditAttachment = (attachmentId: string, patch: Partial<RichAttachmentItem>): void => {
    if (rich === null || rich.setEditAttachments === undefined || rich.getEditAttachments === undefined) return
    rich.setEditAttachments(
      rich.getEditAttachments().map((item) => (item.attachmentId === attachmentId ? { ...item, ...patch } : item)),
    )
  }

  const removeEditAttachment = (attachmentId: string): void => {
    if (rich === null || rich.setEditAttachments === undefined || rich.getEditAttachments === undefined) return
    rich.setEditAttachments(rich.getEditAttachments().filter((item) => item.attachmentId !== attachmentId))
  }

  const parseImageForBucket = async (
    picked: PickedDocument,
    attachmentId: string,
    bucket: {
      readonly readItems: () => readonly RichAttachmentItem[]
      readonly patch: (id: string, next: Partial<RichAttachmentItem>) => void
      readonly remove: (id: string) => void
    },
  ): Promise<{ readonly text: string }> => {
    const capable = await ports?.readResponsesImageCapability?.().catch(() => false)
    let sizeLimit = MAX_RESPONSES_IMAGE_BYTES
    try {
      const prepared = await readPickedResponsesImage(picked, capable === true)
      const draftImageBytes = bucket.readItems().reduce(
        (sum, item) => sum + (item.imageBytes?.byteLength ?? 0),
        0,
      )
      if (draftImageBytes + prepared.bytes.byteLength > MAX_RESPONSES_ROUND_IMAGE_BYTES) {
        sizeLimit = MAX_RESPONSES_ROUND_IMAGE_BYTES
        throw new PickedImageError('too-large')
      }
      const { sha256 } = prepared
      bucket.patch(attachmentId, {
        status: 'parsed',
        sha256,
        imageBytes: prepared.bytes,
        file: {
          id: `att:${sha256}`,
          serverId: '',
          name: picked.name,
          size: prepared.bytes.byteLength,
          mimeType: prepared.mimeType,
          isImage: true,
        },
      })
      // 选图完成后在后台静默触发受管网关 CAS 预上传，用户编辑完问题点发送时即可 0ms 复用 cas:// 引用
      void ports?.preuploadResponsesImageCas?.({
        sha256,
        mimeType: prepared.mimeType,
        bytes: prepared.bytes,
      }).catch(() => undefined)
      return { text: '' }
    } catch (error) {
      const reason = error instanceof PickedImageError ? error.reason : 'corrupt'
      if (reason === 'no-capability') {
        bucket.remove(attachmentId)
        if (onImageUnsupported !== undefined) onImageUnsupported()
        else onNotice?.(RESPONSES_IMAGE_UNSUPPORTED)
      } else {
        bucket.patch(attachmentId, { status: 'failed', errorCode: reason === 'heif' ? 'unsupported-format' : reason })
        if (reason === 'too-large') { onNotice?.(translateUntrusted('uploadMaxMBSize', { size: sizeLimit / 1024 ** 2 })) }
        else if (reason === 'heif') { onNotice?.('暂不支持 HEIC/HEIF 图片，请转换为 JPEG、PNG 或 WebP 后重新选择。') }
      }
      if (error instanceof PickedImageError) {
        const code = reason === 'unsupported-format' || reason === 'heif' ? 'unsupported' : reason
        throw new AttachmentParseError(code, reason === 'too-large' ? { maxBytes: sizeLimit } : undefined)
      }
      throw error
    }
  }

  useFocusEffect(
    useCallback(() => {
      if (ports === null || rich === null) return undefined
      let alive = true
      void ports
        .readModelSelection()
        .then((selection) => {
          if (!alive) return
          if (selection === null) {
            chatRequestPreferences.set({ model: null })
            return
          }
          const channel = channelOfSource(selection.sourceId)
          rich.setProviderKind(channel)
          setAttachChannel(channel)
          chatRequestPreferences.set({ model: selection.model.trim() === '' ? null : selection.model })
        })
        .catch(() => {
          if (alive) onNotice?.(translateUntrusted('chatModelSelectionReadFailed'))
        })
      return () => {
        alive = false
      }
    }, [ports, rich, onNotice]),
  )

  const buildTray = (bucket: {
    readonly activeDrafts: readonly DraftAttachment[]
    readonly activePickerRef: NonNullable<AttachmentTrayProps['pickerRef']>
    readonly activeIngestRef: NonNullable<AttachmentTrayProps['ingestRef']>
    readonly readItems: () => readonly RichAttachmentItem[]
    readonly writeItems: (next: readonly RichAttachmentItem[]) => void
    readonly patch: (id: string, next: Partial<RichAttachmentItem>) => void
    readonly remove: (id: string) => void
    readonly sendAction: () => void
  }): AttachmentTrayProps => ({
    providerKind: attachChannel,
    drafts: bucket.activeDrafts,
    pickerRef: bucket.activePickerRef,
    ingestRef: bucket.activeIngestRef,
    ...(pickImage === undefined ? {} : { pickImage }),
    ...(pickImages === undefined ? {} : { pickImages }),
    onPickError: (reason) => onNotice?.(reason === 'too-large'
      ? translateUntrusted('uploadMaxMBSize', { size: MAX_RESPONSES_IMAGE_BYTES / 1024 ** 2 })
      : translateUntrusted('uploadFileStatusFailed')),
    onDraftsChange: (next) => {
      const shownIds = new Set(bucket.activeDrafts.map((draft) => draft.attachmentId))
      const nextIds = new Set(next.map((draft) => draft.attachmentId))
      const current = bucket.readItems().filter((item) => !shownIds.has(item.attachmentId) || nextIds.has(item.attachmentId))
      const currentIds = new Set(current.map((item) => item.attachmentId))
      const added = next.filter((draft) => !shownIds.has(draft.attachmentId) && !currentIds.has(draft.attachmentId))
      bucket.writeItems([
        ...current,
        ...added.map((draft): RichAttachmentItem => ({
          attachmentId: draft.attachmentId,
          name: draft.name,
          kind: draft.kind,
          status: 'parsing',
          ...(draft.readable === undefined ? {} : { readable: draft.readable }),
        })),
      ])
    },
    parseDocument: async (picked, attachmentId) => {
      if (isImagePickedFile(picked)) return parseImageForBucket(picked, attachmentId, bucket)
      try {
        const parsed = await parsePickedFile(picked)
        if (parsed.text.trim().length === 0) {
          bucket.patch(attachmentId, { status: 'failed', errorCode: 'unreadable' })
          onNotice?.(translateUntrusted('chat.attachment.error.emptyText'))
          throw new Error('empty-text')
        }
        const existingDocs = bucket.readItems()
          .filter(
            (item) =>
              item.attachmentId !== attachmentId &&
              (item.kind ?? 'document') === 'document' &&
              item.status === 'parsed' &&
              typeof item.text === 'string',
          )
          .map((item) => ({
            attachmentId: item.attachmentId,
            name: item.name,
            status: 'parsed' as const,
            text: item.text,
            ...(item.sha256 === undefined ? {} : { sha256: item.sha256 }),
          }))
        const plan = buildContextPlan({
          attachments: [
            ...existingDocs,
            { attachmentId, name: picked.name, status: 'parsed', text: parsed.text, sha256: parsed.sha256 },
          ],
          budget: { availableTokens: DEFAULT_ATTACHMENT_TOKEN_BUDGET },
        })
        const droppedCurrent = plan.dropped.find(
          (item) => item.attachmentId === attachmentId && item.reason === 'budget-exhausted',
        )
        if (droppedCurrent !== undefined) {
          bucket.patch(attachmentId, { status: 'failed', errorCode: 'too-large' })
          onNotice?.(translateUntrusted('chat.attachment.error.budgetExhausted'))
          throw new Error('budget-exhausted')
        }
        bucket.patch(attachmentId, {
          status: 'parsed',
          text: parsed.text,
          sha256: parsed.sha256,
          ...(parsed.parserVersion === undefined ? {} : { parserVersion: parsed.parserVersion }),
          file: {
            id: `att:${parsed.sha256}`,
            serverId: '',
            name: picked.name,
            size: picked.size,
            isImage: false,
            mimeType: picked.mimeType,
            ...(parsed.parserVersion === undefined ? {} : { parserVersion: parsed.parserVersion }),
          },
        })
        const injectedCurrent = plan.injected.find((item) => item.attachmentId === attachmentId)
        if (injectedCurrent !== undefined && injectedCurrent.kind === 'truncated') {
          const shownChars = injectedCurrent.text.endsWith(TRUNCATION_MARKER)
            ? injectedCurrent.text.length - TRUNCATION_MARKER.length
            : injectedCurrent.text.length
          onNotice?.(
            translateUntrusted('chat.attachment.truncatedToast', {
              shown: shownChars,
              total: parsed.text.length,
            }),
          )
          return { text: parsed.text, truncatedChars: shownChars, totalChars: parsed.text.length }
        }
        return { text: parsed.text }
      } catch (error) {
        if (!(error instanceof Error && (error.message === 'empty-text' || error.message === 'budget-exhausted'))) {
          bucket.patch(attachmentId, { status: 'failed' })
        }
        throw error
      }
    },
    onSend: () => bucket.sendAction(),
  })

  const tray = useMemo<AttachmentTrayProps | null>(() => {
    if (rich === null) return null
    return buildTray({
      activeDrafts: drafts,
      activePickerRef: pickerRef,
      activeIngestRef: ingestRef,
      readItems: () => rich.getAttachments(),
      writeItems: (next) => rich.setAttachments(next),
      patch: patchAttachment,
      remove: removeAttachment,
      sendAction: submit,
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps -- buildTray reads current props
  }, [rich, attachChannel, drafts, pickerRef, pickImage, pickImages, parsePickedFile, submit, ports, onNotice, onImageUnsupported])

  const editTray = useMemo<AttachmentTrayProps | null>(() => {
    if (rich === null || rich.getEditAttachments === undefined || rich.setEditAttachments === undefined) return null
    return buildTray({
      activeDrafts: editDrafts,
      activePickerRef: editPickerRef,
      activeIngestRef: editIngestRef,
      readItems: () => rich.getEditAttachments!(),
      writeItems: (next) => rich.setEditAttachments!(next),
      patch: patchEditAttachment,
      remove: removeEditAttachment,
      sendAction: submitEdit ?? submit,
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps -- buildTray reads current props
  }, [rich, attachChannel, editDrafts, editPickerRef, pickImage, pickImages, parsePickedFile, submit, submitEdit, ports, onNotice, onImageUnsupported])

  return { tray, editTray }
}

const toDraftAttachment = (item: RichAttachmentItem): DraftAttachment => ({
  attachmentId: item.attachmentId,
  name: item.name,
  kind: item.kind ?? 'document',
  ...(item.readable === undefined ? {} : { readable: item.readable }),
})
