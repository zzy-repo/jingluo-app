import assert from 'node:assert/strict'
import test from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
const { readBoundedPickedBytes } = await loadTsModule('packages/attachment-sdk/src/boundedPickedBytes.ts')

function source(input, { fragments = Infinity, fail, closeFails } = {}) {
  const calls = { open: 0, close: 0, bytes: 0, requests: [] }
  return {
    calls,
    open() {
      calls.open++
      return {
        async readInto(target) {
          calls.requests.push(target.byteLength)
          if (fail) throw fail
          const n = Math.min(input.length - calls.bytes, target.byteLength, fragments)
          target.set(input.subarray(calls.bytes, calls.bytes + n))
          calls.bytes += n
          return n
        },
        close() {
          calls.close++
          if (closeFails) throw closeFails
        },
      }
    },
  }
}

const read = (input, maxBytes, sourceOptions, sizeHint) => {
  const { calls, open } = source(input, sourceOptions)
  return { calls, result: readBoundedPickedBytes({ name: 'fixture.md', open, maxBytes, sizeHint }) }
}
const tooLarge = (error) => error.code === 'too-large'

test('bounded intake: reported oversize rejects without opening; invalid limits do not read', async () => {
  const { calls, result } = read(Uint8Array.of(1), 8, {}, 9)
  await assert.rejects(result, tooLarge)
  assert.equal(calls.open, 0)
  for (const cap of [0, -1, NaN, Infinity, 2.5, Number.MAX_SAFE_INTEGER]) {
    const bad = read(new Uint8Array(0), cap)
    await assert.rejects(bad.result, RangeError)
    assert.equal(bad.calls.open, 0)
  }
})

test('bounded intake: unknown or understated size reads at most budget plus one and closes', async () => {
  for (const hint of [undefined, 0, 3, -1, NaN]) {
    const { calls, result } = read(new Uint8Array(120_000), 65_536, { fragments: 801 }, hint)
    await assert.rejects(result, tooLarge)
    assert.equal(calls.bytes, 65_537)
    assert.equal(calls.requests.at(-1), 1)
    assert.equal(calls.close, 1)
  }
})

test('bounded intake: accepts an exact-cap result only after EOF probe; handles empty and fragmented reads', async () => {
  const input = Uint8Array.from({ length: 70_000 }, (_, i) => i % 251)
  const { calls, result } = read(input, input.length, { fragments: 127 }, 1)
  const actual = await result
  assert.deepEqual(actual, input)
  assert.equal(actual.buffer.byteLength, input.byteLength)
  assert.equal(Math.max(...calls.requests), 65_536)
  assert.equal(calls.requests.at(-1), 1)
  assert.equal(calls.close, 1)
  const empty = read(new Uint8Array(0), 1, {}, 0)
  assert.deepEqual(await empty.result, new Uint8Array(0))
  assert.equal(empty.calls.close, 1)
})

test('bounded intake: budgets belong to actual route; no native cap leaks into same file fallback', async () => {
  const input = Uint8Array.of(1, 2, 3, 4, 5)
  await assert.rejects(read(input, 4).result, tooLarge)
  assert.deepEqual(await read(input, 8).result, input)
})

test('bounded intake: closed on IO failure or bad host count; primary failure is preserved', async () => {
  const primary = new Error('read failed')
  const secondary = new Error('close failed')
  const broken = read(new Uint8Array(0), 8, { fail: primary, closeFails: secondary })
  await assert.rejects(broken.result, (error) => error === primary)
  assert.equal(broken.calls.close, 1)
  const closeOnly = read(new Uint8Array(0), 8, { closeFails: secondary })
  await assert.rejects(closeOnly.result, (error) => error === secondary)
  for (const count of [-1, 1.2, 9, NaN]) {
    let closed = 0
    await assert.rejects(readBoundedPickedBytes({
      name: 'fixture.md', maxBytes: 8,
      open: () => ({ readInto: () => count, close: () => { closed++ } }),
    }), RangeError)
    assert.equal(closed, 1)
  }
})
