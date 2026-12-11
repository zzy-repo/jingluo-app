import type { ChatBackgroundPreview, ChatBackgroundUriPort } from '@jingluo/contracts/storage'
import { create } from 'zustand'
import { CHAT_BACKGROUND_KEY, clearChatBackground, compressChatBackground, readChatBackground } from './appAssets.js'
import { saveAppAsset } from './db.js'

/** Undefined selects the existing Web store; null means no active workspace. */
export type ChatBackgroundWorkspace = ChatBackgroundUriPort | undefined | null
export type PickedChatBackground =
  | { readonly kind: 'web'; readonly file: File }
  | { readonly kind: 'native'; readonly uri: string; readonly size?: number }

type ChatBackgroundState = {
  readonly workspace: ChatBackgroundWorkspace
  readonly url: string | null
  readonly ready: boolean
}

export const useChatBackground = create<ChatBackgroundState>(() => ({ workspace: null, url: null, ready: false }))

const webPreview = (blob: Blob): ChatBackgroundPreview => {
  const uri = URL.createObjectURL(blob)
  return { uri, release: () => URL.revokeObjectURL(uri) }
}

// Each workspace identity gets a separate operation lane; old async reads cannot publish into a new lane.
let active: { workspace: ChatBackgroundWorkspace; tail: Promise<void>; loading?: Promise<void> } = {
  workspace: null, tail: Promise.resolve(),
}
let preview: ChatBackgroundPreview | null = null

const publish = (lane: typeof active, next: ChatBackgroundPreview | null, ready = true): void => {
  if (lane !== active) {
    next?.release()
    return
  }
  const previous = preview
  preview = next
  useChatBackground.setState({ workspace: lane.workspace, url: next?.uri ?? null, ready })
  previous?.release()
}

const enqueue = (lane: typeof active, work: () => Promise<void>): Promise<void> => {
  const result = lane.tail.then(work)
  lane.tail = result.catch(() => undefined)
  return result
}

/** Read on entry, sharing an in-flight read between Settings and Chat. */
export const initChatBackground = (workspace?: ChatBackgroundWorkspace): Promise<void> => {
  if (workspace !== active.workspace) {
    active = { workspace, tail: Promise.resolve() }
    publish(active, null, false)
  }
  const lane = active
  if (workspace === null) {return Promise.resolve()}
  if (lane.loading !== undefined) {return lane.loading}
  lane.loading = enqueue(lane, async () => {
    if (lane !== active) {return}
    try {
      if (workspace !== undefined) {
        publish(lane, await workspace.read())
      } else {
        const blob = await readChatBackground()
        publish(lane, blob === null ? null : webPreview(blob))
      }
    } catch {
      // Do not clear a previously displayed image, or log image payloads / picker URIs.
      if (lane === active) {useChatBackground.setState({ ready: true })}
    }
  }).finally(() => { delete lane.loading })
  return lane.loading
}

/** Replace the previous preview only after preparation and the durable write both succeed. */
export const applyChatBackground = (
  picked: PickedChatBackground, workspace: ChatBackgroundWorkspace, isWritable = () => true,
): Promise<void> => {
  const lane = active
  const isCurrent = () => lane === active && isWritable()
  if (lane.workspace !== workspace || workspace === null || !isCurrent()) {
    const cleanup = workspace != null && picked.kind === 'native' ? workspace.discardPicked(picked.uri) : Promise.resolve()
    return cleanup.then(() => { throw new Error('Background workspace unavailable') })
  }
  return enqueue(lane, async () => {
    if (workspace !== undefined && picked.kind === 'native') {
      publish(lane, await workspace.writePicked(picked.uri, picked.size, isCurrent))
    } else if (workspace === undefined && picked.kind === 'web') {
      const blob = await compressChatBackground(picked.file)
      const next = webPreview(blob)
      try {
        if (!isCurrent()) {throw new Error('Background workspace unavailable')}
        await saveAppAsset(CHAT_BACKGROUND_KEY, blob)
      } catch (error) {
        next.release()
        throw error
      }
      publish(lane, next)
    } else {
      throw new Error('Unsupported background selection')
    }
  })
}

export const removeChatBackground = (workspace: ChatBackgroundWorkspace, isWritable = () => true): Promise<void> => {
  const lane = active
  if (lane.workspace !== workspace || workspace === null) {return Promise.reject(new Error('Background workspace unavailable'))}
  return enqueue(lane, async () => {
    if (lane !== active || !isWritable()) {throw new Error('Background workspace unavailable')}
    if (workspace === undefined) {await clearChatBackground()}
    else {await workspace.clear()}
    publish(lane, null)
  })
}
