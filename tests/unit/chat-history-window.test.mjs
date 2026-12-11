import assert from 'node:assert/strict'
import test from 'node:test'
import { CHAT_HISTORY_PAGE_SIZE, chatHistoryStart } from '../../apps/mobile/src/presentation/chat/chatHistoryWindow.ts'

const messages = Array.from({ length: 100 }, (_, index) => ({ id: `message-${index}` }))

test('the first history page renders only the latest chronological messages', () => {
  const start = chatHistoryStart(messages, undefined)
  assert.equal(messages.slice(start).length, CHAT_HISTORY_PAGE_SIZE)
  assert.equal(messages[start].id, 'message-60')
  assert.equal(chatHistoryStart(messages.slice(0, 4), undefined), 0)
})

test('prepending a history page retains the initial row and appends cannot move the anchor', () => {
  const firstPageStart = chatHistoryStart(messages, undefined)
  const anchor = messages[firstPageStart - CHAT_HISTORY_PAGE_SIZE].id
  const withNewReply = [...messages, { id: 'new-reply' }]
  const start = chatHistoryStart(withNewReply, anchor)
  assert.equal(start, 20)
  assert.equal(withNewReply.slice(start).includes(messages[firstPageStart]), true)
  assert.equal(chatHistoryStart(withNewReply, null), 0)
})

test('stale branch anchors fall back to the latest window', () => {
  assert.equal(chatHistoryStart(messages, 'missing-message'), 60)
})
