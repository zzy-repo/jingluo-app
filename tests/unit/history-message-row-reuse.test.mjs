import assert from 'node:assert/strict'
import test from 'node:test'
import { loadTsModule, installTsResolve } from '../helpers/dom-env.mjs'

installTsResolve()
const { selectMessageItems } = await loadTsModule('apps/mobile/src/presentation/chat/chatViewModel.ts')

test('streaming only reprojects the changed row and keeps later branch and retry data fresh', () => {
  const history = Array.from({ length: 520 }, (_, index) => ({ id: `history-${index}`, role: 'user', text: `Question ${index}`, status: 'done' }))
  const response = { id: 'reply', role: 'assistant', text: '', status: 'streaming' }
  let messages = [...history, response]
  let rows = selectMessageItems({ messages })
  for (let index = 1; index <= 240; index++) {
    const updated = [...history, { ...response, text: `Chunk ${index}` }]
    const nextRows = selectMessageItems({ messages: updated }, messages, rows)
    assert.equal(nextRows.filter((row, at) => row !== rows[at]).length, 1)
    assert.equal(nextRows.at(-1).text, `Chunk ${index}`)
    messages = updated
    rows = nextRows
  }
  const branch = { ...response, id: 'other-reply', text: 'Alternative', status: 'done', usage: { totalTokens: 9 } }
  const alternate = [...history, branch]
  const branchRows = selectMessageItems({ messages: alternate }, messages, rows)
  assert.equal(branchRows[0], rows[0])
  assert.deepEqual(branchRows, selectMessageItems({ messages: alternate }))
  const retry = [...history, { ...branch, status: 'streaming', text: '', usage: undefined }]
  const retryRows = selectMessageItems({ messages: retry }, alternate, branchRows)
  assert.equal(retryRows.at(-1).text, '')
  assert.equal(retryRows.at(-1).usage, null)
  assert.notEqual(retryRows.at(-1), branchRows.at(-1))
  const switched = [{ ...history[0], text: 'Same ID in another history', files: [{ id: 'synthetic' }] }]
  const switchedRows = selectMessageItems({ messages: switched }, retry, retryRows)
  assert.deepEqual(switchedRows, selectMessageItems({ messages: switched }))
  assert.notEqual(switchedRows[0], retryRows[0])
})
