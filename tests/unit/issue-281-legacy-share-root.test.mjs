import assert from 'node:assert/strict'
import { test } from 'node:test'
import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
const { appendBranch, getVisibleMessages, normalizeSession, selectVersion } = await loadTsModule('src/services/chat/pureMessages.ts')
const row = (id, role, parentId, selectedChildId) => ({ id, role, parentId, selectedChildId, files: [], blocks: [] })
const ids = (session) => getVisibleMessages(session).map((message) => message.id)
const fixture = () => ({
  id: 'deepseek-share-demo_12', rootMessageId: 'a2', messages: [
    row('u1', 'user', null, 'a1'), row('a1', 'assistant', 'u1', 'u2'),
    row('u2', 'user', 'a1', 'a2'), row('a2', 'assistant', 'u2', 'u3'),
    row('u3', 'user', 'a2', 'a3'), row('a3', 'assistant', 'u3'),
    row('alt', 'assistant', 'u2'),
  ],
})

test('old share reads the whole selected chain without normalization writes', () => {
  const session = fixture()
  const original = structuredClone(session)
  assert.deepEqual(ids(session), ['u1', 'a1', 'u2', 'a2', 'u3', 'a3'])
  assert.equal(normalizeSession(session), session)
  assert.deepEqual(session, original)
})

test('normal append and version selection preserve all old share branches', () => {
  const session = fixture()
  const appended = appendBranch(session, 'a3', [row('u4', 'user')])
  assert.deepEqual(ids(appended), ['u1', 'a1', 'u2', 'a2', 'u3', 'a3', 'u4'])
  const switched = selectVersion(appended, 'alt')
  assert.deepEqual(ids(switched), ['u1', 'a1', 'u2', 'alt'])
  const restored = selectVersion(switched, 'a2')
  assert.deepEqual(ids(restored), ids(appended))
  assert.equal(restored.messages.length, session.messages.length + 1)
  assert.equal(restored.id, session.id)
})

test('unrelated, missing, mismatched, duplicated and cyclic ancestry is left alone', () => {
  for (const modify of [
    (s) => { s.id = 'ordinary-id' },
    (s) => { s.id = 'deepseek-share-not/valid' },
    (s) => { s.messages[3].parentId = 'missing' },
    (s) => { s.messages[2].selectedChildId = 'alt' },
    (s) => { s.messages.push({ ...s.messages[2] }) },
    (s) => { s.messages[0].parentId = 'a2'; s.messages[3].selectedChildId = 'u1' },
  ]) {
    const session = fixture()
    modify(session)
    assert.equal(ids(session)[0], 'a2')
    assert.equal(normalizeSession(session), session)
  }
})
