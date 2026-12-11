import assert from 'node:assert/strict'
import { test } from 'node:test'
import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
const { createResponsesFetch } = await loadTsModule('apps/mobile/src/shell/adapters/responsesFetch.ts')

const options = { method: 'POST', headers: {}, body: 'synthetic request' }
async function fixture(body, report) {
  const fetch = createResponsesFetch({
    network: { fetchStream: async () => ({ status: 200, body, headers: {} }) },
    readAuthorization: () => 'synthetic-secret',
    onBodyCadence: report,
  })
  const response = await fetch('https://example.invalid/v1/responses', options)
  return response.body.getReader()
}

test('reports sizes once and leaves separate reads intact', async () => {
  let source
  const body = new ReadableStream({ start(controller) { source = controller } })
  const metrics = []
  const reader = await fixture(body, (sample) => metrics.push(sample))
  for (const value of [Uint8Array.of(1, 2), Uint8Array.of(3, 4, 5)]) {
    const reading = reader.read()
    source.enqueue(value)
    assert.deepEqual(await reading, { value, done: false })
    assert.equal(metrics.length, 0)
  }
  source.close()
  assert.equal((await reader.read()).done, true)
  assert.equal(metrics.length, 1)
  const [{ count, totalSize, maxSize, startedAtMs, firstAtMs, lastAtMs, endedAtMs }] = metrics
  assert.deepEqual([count, totalSize, maxSize], [2, 5, 3])
  assert.ok(startedAtMs <= firstAtMs && firstAtMs <= lastAtMs && lastAtMs <= endedAtMs)
  assert.ok(Object.values(metrics[0]).every(value => typeof value === 'number'))
  assert.equal(body.locked, false)
})

test('cancelling a pending read releases source and isolates a diagnostic failure', async () => {
  const reason = Symbol('stop')
  let cancelledWith
  const body = new ReadableStream({ cancel(value) { cancelledWith = value } })
  let reportCount = 0
  const reader = await fixture(body, () => { reportCount++; throw new Error('diagnostic broke') })
  const pending = reader.read()
  await Promise.resolve()
  await reader.cancel(reason)
  assert.equal((await pending).done, true)
  assert.equal(cancelledWith, reason)
  assert.equal(reportCount, 1)
  assert.equal(body.locked, false)
})

test('retains partial sample and original stream failure', async () => {
  const failure = new Error('synthetic body failure')
  let source
  const body = new ReadableStream({ start(controller) { source = controller } })
  const metrics = []
  const reader = await fixture(body, (sample) => metrics.push(sample))
  source.enqueue(Uint8Array.of(1, 2, 3))
  await reader.read()
  source.error(failure)
  await assert.rejects(reader.read(), (error) => error === failure)
  assert.equal(metrics.length, 1)
  assert.equal(metrics[0].totalSize, 3)
  assert.equal(body.locked, false)
})
