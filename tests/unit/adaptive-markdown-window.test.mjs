import assert from 'node:assert/strict'
import test from 'node:test'
import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
const { createMarkdownCommitter } = await loadTsModule('apps/mobile/src/presentation/chat/markdownCommitter.ts')

function createPaintClock() {
  const timers = new Map()
  const paints = []
  let now = 0
  let nextFrame = 1000 / 60
  let timerId = 0
  let committed = ''
  let pending = false
  const schedule = (callback, delay) => {
    const id = ++timerId
    timers.set(id, { at: now + delay, callback })
    return () => timers.delete(id)
  }
  const advance = (end) => {
    for (;;) {
      let dueId
      let dueTimer
      for (const [id, timer] of timers) {
        if (dueTimer === undefined || timer.at < dueTimer.at) {
          dueId = id
          dueTimer = timer
        }
      }
      const timerAt = dueTimer?.at ?? Infinity
      const eventAt = Math.min(timerAt, nextFrame)
      if (eventAt > end) {
        break
      }
      now = eventAt
      if (timerAt <= nextFrame) {
        timers.delete(dueId)
        dueTimer.callback()
      }
      if (nextFrame <= now) {
        if (pending) {
          paints.push({ at: nextFrame, text: committed })
          pending = false
        }
        nextFrame += 1000 / 60
      }
    }
    now = end
  }
  const commit = (text) => {
    committed = text
    pending = true
  }
  return { paints, advance, commit, schedule }
}

test('active paced body paints at most 100ms apart with ≤8 graphemes per batch', () => {
  // At 68.8 graphemes/s, 50ms accumulates ~3.4 graphemes. A 60Hz frame can
  // quantize a commit by at most one extra frame, so expected visible gaps stay <100ms.
  const clock = createPaintClock()
  const active = createMarkdownCommitter('', clock.commit, clock.schedule, 50)
  let source = ''
  const inputPeriodMs = 1000 / 68.8
  for (let index = 0; index < 120; index++) {
    clock.advance((index + 1) * inputPeriodMs)
    source += '日'
    active.update(source)
  }
  active.update(source, false)
  clock.advance(2200)

  assert.ok(clock.paints.length > 10)
  const gaps = clock.paints.slice(1).map((paint, index) => paint.at - clock.paints[index].at)
  const maxGap = Math.max(...gaps)
  assert.ok(maxGap <= 100, `maximum visible gap ${maxGap}ms`)
  const batches = clock.paints.map((paint, index) => {
    const previous = index === 0 ? '' : clock.paints[index - 1].text
    return [...paint.text].length - [...previous].length
  })
  const maxBatch = Math.max(...batches)
  assert.ok(maxBatch <= 8, `maximum visible batch ${maxBatch} graphemes`)
  assert.equal(clock.paints.at(-1).text, source)
})

test('active window is local; default committer window remains 120ms', () => {
  const scheduledDelays = []
  const schedule = (_callback, delay) => {
    scheduledDelays.push(delay)
    return () => {}
  }
  const active = createMarkdownCommitter('', () => {}, schedule, 50)
  const normal = createMarkdownCommitter('', () => {}, schedule)
  active.update('a')
  normal.update('a')
  assert.deepEqual(scheduledDelays, [50, 120])
})
