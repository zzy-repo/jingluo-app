export type AttachmentOrigin = 'camera' | 'gallery' | 'file'
export type AttachmentKind = 'image' | 'document'
export type AttachmentPrepState = 'selected' | 'preparing' | 'ready' | 'failed'
export type AttachmentErrorCode =
  | 'unreadable'
  | 'too-large'
  | 'unsupported-format'
  | 'no-capability'
  | 'corrupt'
  | 'encrypted'

export interface AttachmentDraft {
  readonly id: string
  readonly origin: AttachmentOrigin
  readonly kind: AttachmentKind
  readonly displayName: string
  readonly mimeType: string
  readonly byteSize: number
  readonly selectionIndex: number
  readonly sourceUri: string
  readonly thumbnailUri: string
  readonly prepState: AttachmentPrepState
  readonly errorCode?: AttachmentErrorCode
  readonly generation: number
  readonly text?: string
  readonly sha256?: string
  readonly parserVersion?: string
}

export type AttachmentCapability = 'supported' | 'unsupported' | 'unknown'
export type AttachmentBlocker = 'preparing' | 'failed' | 'image-unsupported' | 'image-unknown' | 'empty'

export type AttachmentSubmitVerdict =
  | { readonly ok: true }
  | { readonly ok: false; readonly blocker: AttachmentBlocker; readonly offendingIds: readonly string[] }

export const maxAttachments = 4

export type AttachmentDraftPatch = Partial<Omit<AttachmentDraft, 'id' | 'origin'>>

export const addDraft = (
  list: readonly AttachmentDraft[],
  draft: AttachmentDraft
): readonly AttachmentDraft[] => (list.some((item) => item.id === draft.id) ? [...list] : [...list, draft])

export const removeDraft = (
  list: readonly AttachmentDraft[],
  id: string
): readonly AttachmentDraft[] => list.filter((draft) => draft.id !== id)

export const patchDraft = (
  list: readonly AttachmentDraft[],
  id: string,
  patch: AttachmentDraftPatch
): readonly AttachmentDraft[] =>
  list.map((draft) => {
    if (draft.id !== id) return draft
    const next = { ...draft, ...patch } as AttachmentDraft & { errorCode?: AttachmentErrorCode }
    if (patch.prepState !== undefined && patch.prepState !== 'failed' && !('errorCode' in patch)) {
      delete next.errorCode
    }
    return next
  })

export const reorderToSelectionOrder = (
  list: readonly AttachmentDraft[]
): readonly AttachmentDraft[] =>
  list
    .map((draft, index) => ({ draft, index }))
    .sort((left, right) =>
      left.draft.selectionIndex === right.draft.selectionIndex
        ? left.index - right.index
        : left.draft.selectionIndex - right.draft.selectionIndex
    )
    .map((entry) => entry.draft)

export const isStaleResult = (
  current: readonly AttachmentDraft[],
  id: string,
  draftGeneration: number
): boolean => {
  const draft = current.find((item) => item.id === id)
  return draft === undefined || draft.generation !== draftGeneration
}

const idsWhere = (
  list: readonly AttachmentDraft[],
  predicate: (draft: AttachmentDraft) => boolean
): readonly string[] => list.filter(predicate).map((draft) => draft.id)

export const evaluateSubmit = (
  list: readonly AttachmentDraft[],
  capability: AttachmentCapability
): AttachmentSubmitVerdict => {
  const preparing = idsWhere(list, (draft) => draft.prepState === 'preparing')
  if (preparing.length > 0) return { ok: false, blocker: 'preparing', offendingIds: preparing }

  const failed = idsWhere(list, (draft) => draft.prepState === 'failed')
  if (failed.length > 0) return { ok: false, blocker: 'failed', offendingIds: failed }

  const images = idsWhere(list, (draft) => draft.kind === 'image')
  if (images.length > 0 && capability === 'unsupported') {
    return { ok: false, blocker: 'image-unsupported', offendingIds: images }
  }
  if (images.length > 0 && capability === 'unknown') {
    return { ok: false, blocker: 'image-unknown', offendingIds: images }
  }

  if (list.length === 0) return { ok: false, blocker: 'empty', offendingIds: [] }
  return { ok: true }
}

export const limitAttachments = (
  list: readonly AttachmentDraft[],
  incoming: readonly AttachmentDraft[]
): { readonly kept: readonly AttachmentDraft[]; readonly rejected: readonly AttachmentDraft[] } => {
  const room = Math.max(0, maxAttachments - list.length)
  return { kept: incoming.slice(0, room), rejected: incoming.slice(room) }
}
