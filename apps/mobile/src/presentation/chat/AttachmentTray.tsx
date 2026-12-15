import { useEffect, useMemo, useRef, useState, type ReactElement, type ReactNode } from 'react'
import {
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
} from 'react-native'

import {
  AppText,
  CHAT_TOOL_IDS,
  FileCard,
  GlassSurface,
  IconButton,
  IconCloseFill14,
  IconWarningOutline16,
  fileCardDescription,
  useGlassModalBackdropEffect,
  useTokens,
  useUiTheme,
  type FileCardStatus,
} from '@jingluo/ui-native'

import type { DraftAttachment } from '@jingluo/core/assets'
import {
  createWebDraftThumbnailUrl,
  expoDocumentPickPort,
  revokeWebDraftThumbnailUrl,
  type DocumentPickFilter,
  type DocumentPickPort,
  type PickedDocument,
} from './chatPlatformAdapter.js'
import { isImagePickedFile } from './attachmentImagePipeline.js'
import {
  attachmentView,
  chatRichText,
  composerAttachmentView,
  removeAndSendDrafts,
  type AttachmentView,
} from './chatRichViewModel.js'

import { pickTokens } from '@jingluo/ui-native'
import { shadowStyle } from '@jingluo/ui-native'

const metrics = pickTokens('light')

export type { PickedDocument } from './chatPlatformAdapter.js'

export interface AttachmentTrayProps {
  readonly providerKind?: string
  readonly channel?: string
  readonly drafts: readonly DraftAttachment[]
  readonly onDraftsChange: (next: readonly DraftAttachment[]) => void

  readonly parseDocument: (
    picked: PickedDocument,
    attachmentId: string,
  ) => Promise<{ readonly text: string; readonly truncatedChars?: number; readonly totalChars?: number }>

  readonly onSend: (remaining: readonly DraftAttachment[]) => void

  readonly pickDocumentPort?: DocumentPickPort
  readonly pickImage?: () => Promise<PickedDocument | null>
  readonly pickImages?: () => Promise<readonly PickedDocument[] | null>

  readonly onPickError?: (reason: 'too-large' | 'failed') => void

  readonly pickDocument?: DocumentPickPort['pick']

  readonly pickerRef?: { current: ((filter?: DocumentPickFilter) => void) | null }

  /** Web 透明 `<input type="file">` 选定文件后直接注入的同步入口，复用完全一致的草稿创建与顺序解析流水线 */
  readonly ingestRef?: { current: ((pickedList: readonly PickedDocument[], filter?: DocumentPickFilter) => void) | null }

  readonly hideAttachButton?: boolean
}

export { pickDocumentWithSystemPicker } from './chatPlatformAdapter.js'

const LIST_PADDING_TOP = 6
const LIST_PADDING_RIGHT = 6

const PANEL_WIDTH = 300

const PANEL_VIEWPORT_GUTTER = 32

const PANEL_RADIUS = 14

const PANEL_MAX_HEIGHT_RATIO = 0.6

const PANEL_TITLE_LINES = 2

const PANEL_TITLE_LINE_HEIGHT = 20

const RAW_FONT_SIZE = 11
const RAW_LINE_HEIGHT = 16

const RAW_PADDING_VERTICAL = 6
const RAW_PADDING_HORIZONTAL = 8

const WARNING_ICON_HEIGHT = 20
const WARNING_ICON_MARGIN_RIGHT = 6

const cardStatusOf = (view: AttachmentView): FileCardStatus => {
  if (view.phase === 'parsing') {
    return 'parsing'
  }
  if (view.phase === 'partial') {
    return 'partial'
  }
  return view.phase === 'parsed' ? 'done' : 'failed'
}

function AttachmentDetailPanel(props: {
  readonly visible: boolean
  readonly name: string
  readonly meta: string

  readonly failureTitle?: string

  readonly rawText?: string

  readonly warnings?: readonly string[]
  readonly warningsTitle?: string
  readonly closeLabel: string
  readonly onClose: () => void
}): ReactElement {
  const tokens = useTokens()
  const isLiquidGlass = useUiTheme() === 'liquid-glass'
  useGlassModalBackdropEffect(isLiquidGlass && props.visible)
  const { width: windowWidth, height: windowHeight } = useWindowDimensions()
  const warnings = props.warnings ?? []
  const panelWidth = Math.min(PANEL_WIDTH, windowWidth - PANEL_VIEWPORT_GUTTER)
  const shadow = tokens.shadow.popover
  return (
    <Modal
      visible={props.visible}
      transparent
      animationType="fade"
      statusBarTranslucent
      onRequestClose={props.onClose}
    >
      {/* 遮罩：点外部关闭（旧版 `useDismiss` 的等价物） */}
      <View style={styles.panelLayer}>
        <Pressable
          style={[StyleSheet.absoluteFill, { backgroundColor: tokens.color.overlay }]}
          onPress={props.onClose}
          accessibilityRole="button"
          accessibilityLabel={props.closeLabel}
        />
        <View
          style={[
            styles.panel,
            {
              width: panelWidth,
              maxHeight: windowHeight * PANEL_MAX_HEIGHT_RATIO,
              padding: tokens.space.md,
              ...(isLiquidGlass
                ? {
                    overflow: 'hidden',
                    borderRadius: 22,
                    backgroundColor: 'transparent',
                    borderWidth: 0,
                    ...shadowStyle({ ...tokens.shadow.glassCapsule, elevation: 0 }),
                  }
                : {
                    borderRadius: PANEL_RADIUS,
                    backgroundColor: tokens.color.bgLayer3,
                    ...shadowStyle(shadow),
                  }),
            },
          ]}
          accessibilityRole="alert"
        >
          {isLiquidGlass ? (
            <GlassSurface
              variant="popup"
              material="regular"
              surfaceScope="modal-window"
              radius={22}
              style={StyleSheet.absoluteFill}
              pointerEvents="none"
            />
          ) : null}
          <ScrollView>
            {/* 对应旧版 Attachments.module.css:97-119 `.header` / `.title` / `.header button` */}
            <View style={styles.panelHeader}>
              <Text
                numberOfLines={PANEL_TITLE_LINES}
                style={{
                  flex: 1,
                  minWidth: 0,
                  fontSize: tokens.type.ui.fontSize,
                  lineHeight: PANEL_TITLE_LINE_HEIGHT,
                  fontWeight: '500',
                  color: tokens.color.text,
                }}
              >
                {props.name}
              </Text>
              <View style={{ marginLeft: tokens.space.sm }}>
                <IconButton
                  size="xs"
                  tone="primary"
                  accessibilityLabel={props.closeLabel}
                  onPress={props.onClose}
                >
                  <IconCloseFill14 size={14} color={tokens.color.text} />
                </IconButton>
              </View>
            </View>

            {/* 对应旧版 Attachments.module.css:121-127 `.meta`：12/18、三级文字 */}
            <Text style={[tokens.type.caption, styles.panelMeta, { color: tokens.color.textMuted }]}>
              {props.meta}
            </Text>

            {/* 对应旧版 Attachments.module.css:137-157 `.failure` / `.failureTitle` / `.raw` */}
            {props.failureTitle === undefined ? null : (
              <View style={{ marginTop: tokens.space.xxs }}>
                <Text
                  style={{
                    marginTop: tokens.space.xs,
                    fontSize: tokens.type.chip.fontSize,
                    lineHeight: tokens.type.chip.lineHeight,
                    color: tokens.color.danger,
                  }}
                >
                  {props.failureTitle}
                </Text>
                {props.rawText === undefined ? null : (
                  <View
                    style={{
                      marginTop: tokens.space.sm - 2,
                      paddingVertical: RAW_PADDING_VERTICAL,
                      paddingHorizontal: RAW_PADDING_HORIZONTAL,
                      borderRadius: tokens.radius.item,
                      backgroundColor: tokens.color.inputFill,
                    }}
                  >
                    <Text
                      style={{
                        fontSize: RAW_FONT_SIZE,
                        lineHeight: RAW_LINE_HEIGHT,
                        color: tokens.color.textMuted,
                      }}
                    >
                      {props.rawText}
                    </Text>
                  </View>
                )}
              </View>
            )}

            {/* 对应旧版 Attachments.module.css:170-196 `.warningList` / `.warning` / `.warningIcon` / `.warningText` */}
            {warnings.length === 0 ? null : (
              <View>
                <Text
                  style={[
                    tokens.type.caption,
                    { marginTop: tokens.space.md, fontWeight: '500', color: tokens.color.textSecondary },
                  ]}
                >
                  {props.warningsTitle ?? ''}
                </Text>
                {warnings.map((warning, index) => (
                  <View key={`${index}:${warning}`} style={[styles.warningRow, { marginTop: tokens.space.sm - 2 }]}>
                    <View
                      style={{
                        height: WARNING_ICON_HEIGHT,
                        alignItems: 'center',
                        marginRight: WARNING_ICON_MARGIN_RIGHT,
                      }}
                    >
                      <IconWarningOutline16 size={16} color={tokens.palette.amber500} />
                    </View>
                    <Text
                      style={[
                        tokens.type.chip,
                        { flex: 1, minWidth: 0, color: tokens.color.textSecondary },
                      ]}
                    >
                      {warning}
                    </Text>
                  </View>
                ))}
              </View>
            )}
          </ScrollView>
        </View>
      </View>
    </Modal>
  )
}

export function AttachmentTray(props: AttachmentTrayProps): ReactNode {
  const tokens = useTokens()
  const [views, setViews] = useState<Readonly<Record<string, AttachmentView>>>({})

  const [sizes, setSizes] = useState<Readonly<Record<string, number>>>({})
  const [thumbnails, setThumbnails] = useState<Readonly<Record<string, string>>>({})
  const ownedThumbnailUrlsRef = useRef<Map<string, string>>(new Map())

  function pruneByDraftIds<T>(current: Readonly<Record<string, T>>, ids: ReadonlySet<string>): Readonly<Record<string, T>> {
    const entries = Object.entries(current)
    const active = entries.filter(([id]) => ids.has(id))
    return active.length === entries.length ? current : Object.fromEntries(active)
  }

  useEffect(() => {
    const ids = new Set(props.drafts.map((draft) => draft.attachmentId))
    for (const [id, url] of [...ownedThumbnailUrlsRef.current.entries()]) {
      if (!ids.has(id)) {
        ownedThumbnailUrlsRef.current.delete(id)
        revokeWebDraftThumbnailUrl(url)
      }
    }
    setThumbnails((current) => pruneByDraftIds(current, ids))
    setViews((current) => pruneByDraftIds(current, ids))
    setSizes((current) => pruneByDraftIds(current, ids))
    setRawTexts((current) => pruneByDraftIds(current, ids))
  }, [props.drafts])

  useEffect(
    () => () => {
      for (const [, url] of ownedThumbnailUrlsRef.current) {
        revokeWebDraftThumbnailUrl(url)
      }
      ownedThumbnailUrlsRef.current.clear()
    },
    [],
  )

  const [rawTexts, setRawTexts] = useState<Readonly<Record<string, string>>>({})

  const [openId, setOpenId] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const picking = useRef(false)
  const counter = useRef(0)
  const draftsRef = useRef(props.drafts)
  draftsRef.current = props.drafts

  const effectiveProviderKind = props.providerKind ?? props.channel ?? 'unknown'
  const view = useMemo(
    () => composerAttachmentView({ providerKind: effectiveProviderKind, drafts: props.drafts }),
    [effectiveProviderKind, props.drafts]
  )

  const setView = (attachmentId: string, next: AttachmentView): void => {
    setViews((current) => ({ ...current, [attachmentId]: next }))
  }

  const ingestPickedDocuments = async (
    pickedList: readonly PickedDocument[] | null,
    filter?: DocumentPickFilter,
  ): Promise<void> => {
    // Web 的 accept 是提示而非强校验；即使文件提供方忽略过滤，也不要把文档从相册入口塞进草稿。
    const validPicked = (pickedList ?? []).filter(
      (item): item is PickedDocument => item !== null && (filter !== 'image/*' || isImagePickedFile(item)),
    )
    if (validPicked.length === 0) {
      return
    }
    const entries = validPicked.map((picked) => {
      counter.current += 1
      const attachmentId = `att-draft-${counter.current}`
      const draft: DraftAttachment = {
        attachmentId,
        name: picked.name,
        kind: isImagePickedFile(picked) ? 'image' : 'document',
        readable: true,
      }
      return { picked, attachmentId, draft }
    })
    setSizes((current) => {
      const next = { ...current }
      for (const entry of entries) next[entry.attachmentId] = entry.picked.size
      return next
    })
    setThumbnails((current) => {
      let changed = false
      const next = { ...current }
      for (const entry of entries) {
        if (entry.draft.kind === 'image') {
          const thumb = createWebDraftThumbnailUrl(entry.picked)
          if (thumb.owned) {
            ownedThumbnailUrlsRef.current.set(entry.attachmentId, thumb.url)
          }
          next[entry.attachmentId] = thumb.url
          changed = true
        }
      }
      return changed ? next : current
    })
    setViews((current) => {
      const next = { ...current }
      for (const entry of entries) {
        next[entry.attachmentId] = entry.draft.kind === 'image'
          ? attachmentView({ name: entry.picked.name, phase: 'parsing', kind: 'image' })
          : attachmentView({ name: entry.picked.name, phase: 'parsing' })
      }
      return next
    })
    const nextDrafts = [...draftsRef.current, ...entries.map((entry) => entry.draft)]
    draftsRef.current = nextDrafts
    props.onDraftsChange(nextDrafts)

    for (const { picked, attachmentId, draft } of entries) {
      if (!draftsRef.current.some((item) => item.attachmentId === attachmentId)) {
        continue
      }
      try {
        const parsed = await props.parseDocument(picked, attachmentId)
        if (!draftsRef.current.some((item) => item.attachmentId === attachmentId)) {
          continue
        }
        setView(
          attachmentId,
          draft.kind === 'image'
            ? attachmentView({ name: picked.name, phase: 'parsed', kind: 'image' })
            : parsed.truncatedChars !== undefined
              ? attachmentView({ name: picked.name, phase: 'partial', chars: parsed.truncatedChars })
              : attachmentView({ name: picked.name, phase: 'parsed', chars: parsed.text.length })
        )
      } catch (error) {
        const errorCode =
          error instanceof Error && (error.message === 'empty-text' || error.message === 'budget-exhausted')
            ? error.message
            : undefined
        // 只把这一条标成失败：草稿保留（用户还能决定移除或换文件），正文与其它附件不受影响
        setView(attachmentId, attachmentView({ name: picked.name, phase: 'failed', error, ...(errorCode === undefined ? {} : { errorCode }) }))
        setRawTexts((current) => ({
          ...current,
          [attachmentId]: errorCode === 'empty-text'
            ? chatRichText('chat.attachment.error.emptyText')
            : errorCode === 'budget-exhausted'
              ? chatRichText('chat.attachment.error.budgetExhausted')
              : error instanceof Error ? `${error.name}: ${error.message}` : String(error),
        }))
      }
    }
  }

  const pick = async (filter?: DocumentPickFilter): Promise<void> => {
    if (picking.current) {
      return
    }
    picking.current = true
    setBusy(true)
    try {
      const pickPhotos = filter === 'image/*' ? props.pickImages : undefined
      const pickPhoto = filter === 'image/*' ? props.pickImage : undefined
      const docPort = props.pickDocumentPort ?? expoDocumentPickPort
      let pickedList: readonly PickedDocument[] | null
      try {
        if (pickPhotos !== undefined) {
          pickedList = await pickPhotos()
        } else if (pickPhoto !== undefined) {
          const single = await pickPhoto()
          pickedList = single === null ? null : [single]
        } else if (props.pickDocument !== undefined) {
          const single = await props.pickDocument(filter)
          pickedList = single === null ? null : [single]
        } else if (docPort.pickMultiple !== undefined) {
          pickedList = await docPort.pickMultiple(filter)
        } else {
          const single = await docPort.pick(filter)
          pickedList = single === null ? null : [single]
        }
      } catch (error) {
        const tooLarge = typeof error === 'object' && error !== null
          && 'code' in error && (error.code === 'PHOTO_PICKER_TOO_LARGE' || error.code === 'ATTACHMENT_TOO_LARGE')
        props.onPickError?.(tooLarge ? 'too-large' : 'failed')
        return
      }
      await ingestPickedDocuments(pickedList, filter)
    } finally {
      picking.current = false
      setBusy(false)
    }
  }

  const ingestDirect = async (pickedList: readonly PickedDocument[], filter?: DocumentPickFilter): Promise<void> => {
    if (picking.current) return
    picking.current = true
    setBusy(true)
    try {
      await ingestPickedDocuments(pickedList, filter)
    } finally {
      picking.current = false
      setBusy(false)
    }
  }

  const openPicker = (filter?: DocumentPickFilter): void => {
    if (picking.current) return
    void pick(filter)
  }

  if (props.pickerRef !== undefined) {
    props.pickerRef.current = (filter) => {
      openPicker(filter)
    }
  }

  if (props.ingestRef !== undefined) {
    props.ingestRef.current = (pickedList, filter) => {
      void ingestDirect(pickedList, filter)
    }
  }

  const removeAndSend = (): void => {
    const remaining = removeAndSendDrafts(props.drafts, view)
    props.onDraftsChange(remaining)
    props.onSend(remaining)
  }

  const removeDraft = (attachmentId: string): void => {
    const ownedThumb = ownedThumbnailUrlsRef.current.get(attachmentId)
    if (ownedThumb !== undefined) {
      ownedThumbnailUrlsRef.current.delete(attachmentId)
      revokeWebDraftThumbnailUrl(ownedThumb)
    }
    const nextDrafts = draftsRef.current.filter((draft) => draft.attachmentId !== attachmentId)
    draftsRef.current = nextDrafts
    props.onDraftsChange(nextDrafts)
    setViews((current) => {
      const next = { ...current }
      delete next[attachmentId]
      return next
    })
    setSizes((current) => {
      const next = { ...current }
      delete next[attachmentId]
      return next
    })
    setRawTexts((current) => {
      const next = { ...current }
      delete next[attachmentId]
      return next
    })
    setOpenId((current) => (current === attachmentId ? null : current))
  }

  const stateOf = (draft: DraftAttachment): AttachmentView =>
    views[draft.attachmentId] ?? attachmentView({ name: draft.name, phase: 'parsed' })

  const openDraft = props.drafts.find((draft) => draft.attachmentId === openId)
  const openView = openDraft === undefined ? null : stateOf(openDraft)

  return (
    <View style={{ gap: tokens.space.xs }}>
      {view.blockedMessage === null ? null : (
        <AppText variant="caption" tone="danger" selectable>
          {view.blockedMessage}
        </AppText>
      )}
      {/* 对应旧版 Attachments.module.css:11-33 `.list`（换行排列、顶端对齐、右/上各留 6 收住 -6px 角标）；
          逐个卡片的 10px 间距（`:31-33` `.list > * { margin: 0 10px 10px 0 }`）在这里用 gap 表达 */}
      {props.drafts.length === 0 ? null : (
        <View
          style={[
            styles.list,
            {
              gap: tokens.space.gap,
              paddingTop: LIST_PADDING_TOP,
              paddingRight: LIST_PADDING_RIGHT,
            },
          ]}
        >
          {props.drafts.map((draft) => {
            const state = stateOf(draft)
            return (
              <FileCard
                key={draft.attachmentId}
                testID={CHAT_TOOL_IDS.attachmentChip}
                name={draft.name}
                thumbnailUri={draft.kind === 'image' ? thumbnails[draft.attachmentId] : undefined}
                description={fileCardDescription(draft.name, sizes[draft.attachmentId])}
                status={cardStatusOf(state)}
                statusText={state.label}
                warningsCount={state.phase === 'partial' ? 1 : undefined}
                warningsLabel={state.phase === 'partial' ? state.label : undefined}

                progress={state.phase === 'parsing' ? null : undefined}
                onPress={() => setOpenId(draft.attachmentId)}
                expanded={openId === draft.attachmentId}
                onRemove={() => removeDraft(draft.attachmentId)}
                removeLabel={chatRichText('chat.attachment.remove')}
                accessibilityLabel={draft.name}
              />
            )
          })}
        </View>
      )}
      <View style={[styles.row, { gap: tokens.space.md }]}>
        {view.showAttachButton && props.hideAttachButton !== true ? (
          <Pressable
            testID={CHAT_TOOL_IDS.attachmentAttach}
            onPress={() => openPicker()}
            disabled={busy}
            hitSlop={tokens.control.hitSlop}
            accessibilityRole="button"
            accessibilityLabel={chatRichText('chat.attachment.attach')}
            accessibilityState={{ disabled: busy }}
          >
            <AppText variant="caption" tone={busy ? 'muted' : 'secondary'}>
              {chatRichText('chat.attachment.attach')}
            </AppText>
          </Pressable>
        ) : null}
        {view.showRemoveAndSend ? (
          <Pressable
            testID={CHAT_TOOL_IDS.attachmentRemoveAndSend}
            onPress={removeAndSend}
            hitSlop={tokens.control.hitSlop}
            accessibilityRole="button"
            accessibilityLabel={view.removeAndSendLabel}
          >
            <AppText variant="caption" tone="danger">
              {view.removeAndSendLabel}
            </AppText>
          </Pressable>
        ) : null}
      </View>
      {openDraft === undefined || openView === null ? null : (
        <AttachmentDetailPanel
          visible
          name={openDraft.name}
          meta={fileCardDescription(openDraft.name, sizes[openDraft.attachmentId])}
          failureTitle={openView.phase === 'failed' ? openView.label : undefined}
          rawText={rawTexts[openDraft.attachmentId]}
          warnings={openView.phase === 'partial' ? [openView.label] : undefined}
          warningsTitle={openView.phase === 'partial' ? openView.name : undefined}
          closeLabel={chatRichText('chat.branch.cancel')}
          onClose={() => setOpenId(null)}
        />
      )}
    </View>
  )
}

const styles = StyleSheet.create({
  list: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'flex-start' },
  row: { flexDirection: 'row', alignItems: 'center' },

  panelLayer: { flex: 1, alignItems: 'center', justifyContent: 'center' },

  panel: { overflow: 'hidden' },

  panelHeader: { flexDirection: 'row', alignItems: 'flex-start', justifyContent: 'space-between' },

  panelMeta: { marginTop: metrics.space.xxs },

  warningRow: { flexDirection: 'row', alignItems: 'flex-start' },
})
