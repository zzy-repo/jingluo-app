import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadTsModule } from '../helpers/dom-env.mjs'

const { createMessageScrollFollow } = await loadTsModule('apps/mobile/src/presentation/chat/messageScrollFollow.ts')

const fixture = () => {
  let next = 0
  const frames = new Map()
  const calls = []
  const follow = createMessageScrollFollow(
    (callback) => { const id = ++next; frames.set(id, callback); return id },
    (id) => frames.delete(id),
    () => calls.push('end'),
  )
  const flush = () => {
    const pending = [...frames.values()]
    frames.clear()
    for (const callback of pending) callback(16)
  }
  return { follow, frames, calls, flush }
}

test('coalesces content growth into one frame and follows pinned bottom', () => {
  const { follow, frames, calls, flush } = fixture()
  follow.contentSizeChanged(100)
  follow.contentSizeChanged(130)
  follow.request()
  assert.equal(frames.size, 1)
  assert.deepEqual(calls, [])
  flush()
  assert.deepEqual(calls, ['end'])
})

test('does not steal an upward user scroll after a layout growth frame is queued', () => {
  const { follow, frames, calls, flush } = fixture()
  follow.contentSizeChanged(100)
  flush()
  follow.shouldDispatchScroll(0)
  follow.contentSizeChanged(160)
  assert.equal(follow.shouldDispatchScroll(-24), true)
  follow.syncPinned(false)
  assert.equal(frames.size, 0)
  assert.deepEqual(calls, ['end'])
})

test('ignores unchanged-offset scroll events caused by pinned content growth', () => {
  const { follow, frames, calls, flush } = fixture()
  follow.contentSizeChanged(100)
  flush()
  assert.equal(follow.shouldDispatchScroll(42), true)
  follow.contentSizeChanged(140)
  assert.equal(follow.shouldDispatchScroll(42), false)
  assert.equal(frames.size, 1)
  flush()
  assert.deepEqual(calls, ['end', 'end'])
})

test('cancels pending follow after the viewmodel reports unpinned', () => {
  const { follow, frames, calls } = fixture()
  follow.contentSizeChanged(100)
  assert.equal(frames.size, 1)
  follow.syncPinned(false)
  assert.equal(frames.size, 0)
  assert.equal(follow.shouldDispatchScroll(12), true)
  assert.deepEqual(calls, [])
})
