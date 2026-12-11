import assert from 'node:assert/strict'
import { test } from 'node:test'
import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
const { createReplyPlayback } = await loadTsModule('apps/mobile/src/presentation/chat/replyPlayback.ts')

test('leads with one visible grapheme and settles ordinary text without batching', () => {
  const playback = createReplyPlayback()
  playback.setTarget('Hello!')
  assert.equal(playback.frame(0).text, 'H')
  for (let now = 17; now < 1000; now += 17) {
    playback.frame(now)
  }
  assert.equal(playback.paint().text, 'Hello!')
})

test('never exceeds eight Unicode graphemes per frame and adapts overload smoothly', () => {
  const playback = createReplyPlayback()
  playback.setTarget('日'.repeat(4800))
  playback.frame(0)
  let previous = 1
  for (let now = 17; now < 300; now += 17) {
    const next = playback.frame(now, { terminal: true }).text
    const delta = [...next].length - previous
    assert.ok(delta <= 8, `frame at ${now} revealed ${delta}`)
    previous = [...next].length
  }
  assert.ok(previous > 1)
})

test('ordinary stream stays within the requested 30–80 graphemes/s range', () => {
  const playback = createReplyPlayback()
  playback.setTarget('日'.repeat(100))
  assert.equal([...playback.frame(0).text].length, 1)
  let length = 1
  for (let now = 17; now <= 1000; now += 17) {
    length = [...playback.frame(now).text].length
  }
  assert.ok(length >= 30 && length <= 80, `after 1s revealed ${length}`)
})

test('a 592-grapheme terminal chunk stays 30–80 visible graphemes/s with batched commits', () => {
  const playback = createReplyPlayback()
  playback.setTarget('日'.repeat(592))
  let previous = [...playback.frame(0, { terminal: true }).text].length
  let batchStart = previous
  const commits = []
  for (let now = 17; now <= 1800; now += 17) {
    const current = [...playback.frame(now, { terminal: true }).text].length
    if (now % 119 < 17) {
      commits.push(current - batchStart)
      batchStart = current
    }
    previous = current
  }
  const rate = (previous - 1) / 1.8
  assert.ok(rate >= 30 && rate <= 80, `visible cadence ${rate}/s`)
  assert.ok(Math.max(...commits) <= 12, `largest 120ms batched commit ${Math.max(...commits)}`)
})

test('a 4,800-grapheme terminal burst keeps the natural rate without frame spikes', () => {
  const playback = createReplyPlayback()
  playback.setTarget('日'.repeat(4800))
  let before = [...playback.frame(0, { terminal: true }).text].length
  let finishedAt = null
  for (let now = 17; now <= 70000; now += 17) {
    const count = [...playback.frame(now, { terminal: true }).text].length
    assert.ok(count - before <= 8, `frame at ${now} revealed ${count - before}`)
    before = count
    if (count === 4800) { finishedAt = now; break }
  }
  assert.ok(finishedAt >= 58000 && finishedAt <= 63000, `finished at ${finishedAt}`)
})

test('keeps split surrogate, combining, flag and ZWJ emoji intact', () => {
  const playback = createReplyPlayback()
  const high = String.fromCharCode(0xd83d)
  const low = String.fromCharCode(0xde00)
  playback.setTarget(`A${high}`)
  assert.equal(playback.frame(0).text, 'A')
  const expected = `A${high}${low}e\u0301🇺🇸👩‍💻`
  playback.setTarget(expected)
  let now = 17
  while (playback.canPaint(true)) {
    const before = playback.paint().text
    const after = playback.frame(now += 17, { terminal: true }).text
    assert.ok(after.startsWith(before))
  }
  assert.equal(playback.paint().text, expected)
})

test('reduced motion reveals pending snapshots immediately; background time is not credited', () => {
  const playback = createReplyPlayback()
  playback.setTarget('abc')
  assert.equal(playback.frame(0).text, 'a')
  playback.frame(60000)
  assert.equal(playback.frame(60001, { reduced: true }).text, 'abc')
  playback.setTarget('abcdef')
  assert.equal(playback.frame(61000).text, 'abcd')
})

test('replacement and stop reset preserve only current visible prefix', () => {
  const playback = createReplyPlayback()
  playback.setTarget('old reply')
  assert.equal(playback.frame(0).text, 'o')
  const visible = playback.paint().text
  playback.reset(visible)
  assert.equal(playback.paint().text, 'o')
  assert.equal(playback.canPaint(true), false)
})
