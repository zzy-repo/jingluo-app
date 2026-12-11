import type { FilePort } from '@jingluo/contracts/files'
import type { RichAttachmentItem } from '../../presentation/chat/chatScreenWiring.js'

export type ComposerDraft = {
  readonly text: string
  readonly attachments: readonly RichAttachmentItem[]
}

const pending = new WeakMap<FilePort, Map<string, Promise<unknown>>>()
const sha256 = /^[a-f0-9]{64}$/i

export const createComposerDraftStore = (files: FilePort, sessionId?: string | null) => {
  const dir = `composer-drafts/v1/${sessionId == null ? 'new' : `session-${encodeURIComponent(sessionId)}`}`
  const manifest = `${dir}/draft.json`
  const imagePath = (hash: string) => `${dir}/${hash.toLowerCase()}.image`
  let lastAttachments: ComposerDraft['attachments'] | undefined
  let lastReferences = new Set<string>()
  const queue = pending.get(files) ?? new Map<string, Promise<unknown>>()
  pending.set(files, queue)

  const sequence = <T>(run: () => Promise<T>): Promise<T> => {
    const task = (queue.get(dir) ?? Promise.resolve()).catch(() => {}).then(run)
    queue.set(dir, task)
    const cleanup = () => { if (queue.get(dir) === task) queue.delete(dir) }
    void task.then(cleanup, cleanup)
    return task
  }

  return {
    load: () => sequence(async (): Promise<ComposerDraft | null> => {
      if (!await files.exists(manifest)) return null
      const data: ComposerDraft = JSON.parse(new TextDecoder().decode(await files.readBytes(manifest)))
      if (typeof data?.text !== 'string' || !Array.isArray(data.attachments)) return null
      const attachments = await Promise.all(data.attachments.map(async (item: RichAttachmentItem) => {
        if (typeof item?.attachmentId !== 'string' || typeof item.name !== 'string') return null
        if (item.kind !== 'image') return item
        if (!item.sha256 || !sha256.test(item.sha256)) return null
        const path = imagePath(item.sha256)
        if (!await files.exists(path)) return null
        return { ...item, imageBytes: await files.readBytes(path) }
      }))
      return { text: data.text, attachments: attachments.filter((item) => item !== null) }
    }),
    save: (draft: ComposerDraft) => sequence(async () => {
      const attachmentsChanged = lastAttachments !== draft.attachments
      const references = attachmentsChanged ? new Set<string>() : lastReferences
      const attachments = []
      for (const { imageBytes, ...item } of draft.attachments) {
        if (item.kind === 'image') {
          if (!item.sha256 || !sha256.test(item.sha256) || imageBytes === undefined) continue
          const path = imagePath(item.sha256)
          if (attachmentsChanged && !await files.exists(path)) await files.writeBytes(path, imageBytes)
          references.add(path)
        }
        attachments.push(item)
      }
      if (draft.text === '' && attachments.length === 0) {
        await files.remove(manifest)
      } else {
        await files.writeBytes(manifest, new TextEncoder().encode(JSON.stringify({ text: draft.text, attachments })))
      }
      if (attachmentsChanged) {
        for (const path of await files.list(dir)) {
          if (path.endsWith('.image') && !references.has(path)) await files.remove(path)
        }
        lastAttachments = draft.attachments
        lastReferences = references
      }
    }),
  }
}
