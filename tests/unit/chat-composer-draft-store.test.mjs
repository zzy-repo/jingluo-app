import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createComposerDraftStore } from '../../apps/mobile/src/shell/adapters/composerDraftStore.ts'

const filePort = () => {
  const entries = new Map()
  return {
    entries,
    exists: async (name) => entries.has(name),
    readBytes: async (name) => entries.get(name).slice(),
    writeBytes: async (name, bytes) => { entries.set(name, bytes.slice()) },
    remove: async (name) => { entries.delete(name) },
    list: async (dir) => [...entries.keys()].filter((name) => name.startsWith(`${dir}/`)),
  }
}

test('draft rebuild keeps Chinese text and attachment references scoped to the session', async () => {
  const files = filePort()
  const picture = {
    attachmentId: 'image-id', name: '图片.png', kind: 'image', sha256: 'a'.repeat(64),
    imageBytes: Uint8Array.of(1, 2, 3),
  }
  const doc = { attachmentId: 'file-id', name: '笔记.txt', text: '文档内容', kind: 'document' }
  const draft = { text: '未发送\n第二行', attachments: [picture, doc] }
  await createComposerDraftStore(files, 'a/b').save(draft)
  assert.deepEqual(await createComposerDraftStore(files, 'a/b').load(), draft)
  assert.equal(await createComposerDraftStore(files, 'a').load(), null)
  assert.equal(await createComposerDraftStore(files, null).load(), null)
  const manifest = [...files.entries].find(([path]) => path.endsWith('/draft.json'))[1]
  assert.doesNotMatch(new TextDecoder().decode(manifest), /imageBytes/)
})

test('a recreated store observes queued edits and the sent draft can be removed', async () => {
  const files = filePort()
  const original = createComposerDraftStore(files)
  const reopened = createComposerDraftStore(files, null)
  const first = original.save({ text: '初稿', attachments: [] })
  const last = original.save({ text: '更新稿件', attachments: [] })
  assert.equal((await reopened.load()).text, '更新稿件')
  await Promise.all([first, last])
  await reopened.save({ text: '', attachments: [] })
  assert.equal(await original.load(), null)
})
