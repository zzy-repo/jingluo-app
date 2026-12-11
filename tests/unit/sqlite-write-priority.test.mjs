import assert from 'node:assert/strict'
import { test } from 'node:test'
import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'
installTsResolve()
const { createWriteQueue } = await loadTsModule('packages/infrastructure/src/storage/sqlite/writeQueue.ts')
const { createMemorySqliteDriver } = await loadTsModule('packages/infrastructure/src/storage/sqlite/memoryDriver.ts')
test('urgent bypasses pending background without preempting running work; close drains', async () => {
  const q = createWriteQueue()
  const first = await q.acquire('background')
  const order = []
  const background = q.acquire('background').then((release) => { order.push('background'); release() })
  const urgent = q.acquire().then((release) => { order.push('urgent'); release() })
  const drained = q.close().then(() => order.push('closed'))
  assert.deepEqual(order, [])
  first()
  await Promise.all([background, urgent, drained])
  assert.deepEqual(order, ['urgent', 'background', 'closed'])
  await assert.rejects(q.acquire(), /closed/)
})
test('a waiting background runs after at most eight urgent bypasses', async () => {
  const q = createWriteQueue(); const first = await q.acquire('background'); const order = []
  const jobs = [q.acquire('background').then((release) => { order.push('b'); release() })]
  for (let i = 0; i < 12; i++) jobs.push(q.acquire().then((release) => { order.push(i); release() }))
  first(); await Promise.all(jobs); assert.equal(order.indexOf('b'), 8); await q.close()
})
test('driver transaction errors release the queue and close drains pending work', async () => {
  const d = createMemorySqliteDriver(); const order = []; let unblock
  const gate = new Promise((resolve) => { unblock = resolve })
  const first = d.transaction(async () => { await gate; throw new Error('original') })
  const rejected = assert.rejects(first, /original/)
  const background = d.transaction(async () => { order.push('b') }, { priority: 'background' })
  const urgent = d.transaction(async () => { order.push('u') })
  const close = d.close(); unblock(); await Promise.all([rejected, background, urgent, close])
  assert.deepEqual(order, ['u', 'b'])
})
