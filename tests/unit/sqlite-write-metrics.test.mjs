import assert from 'node:assert/strict'
import { test } from 'node:test'
import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
const { createPersistentSqliteDriver } = await loadTsModule('packages/infrastructure/src/storage/sqlite/persistentDriver.ts')

test('reports queue wait separately from JSON snapshot and adapter persistence duration', async () => {
  const events = []
  const driver = createPersistentSqliteDriver({
    async load() { return null },
    async save() {},
  }, { locks: null, writeMetrics: { observe(event) { events.push(event) } } })
  await driver.ready()
  await driver.exec('CREATE TABLE metrics_probe(id TEXT PRIMARY KEY, value TEXT)')
  assert.ok(events.some((event) => event.kind === 'queue' && event.operation === 'sqlite-write' && event.queueMs >= 0))
  assert.ok(events.some((event) => event.kind === 'write' && event.operation === 'sqlite-snapshot' && event.writeMs >= 0))
  assert.ok(events.every((event) => Number.isFinite(event.queueMs) && Number.isFinite(event.writeMs)))
  await driver.close()
})

for (const mode of ['throw', 'reject']) {
  test(`observer ${mode} cannot fail persistence or strand later writes`, { timeout: 1000 }, async () => {
    let text = null
    let saves = 0
    const driver = createPersistentSqliteDriver({
      async load() { return text },
      async save(next) { text = next; saves += 1 },
    }, { locks: null, writeMetrics: { observe() {
      if (mode === 'throw') throw new Error('metrics unavailable')
      return Promise.reject(new Error('metrics unavailable'))
    } } })
    await driver.exec('CREATE TABLE observer_probe(id TEXT PRIMARY KEY, value TEXT)')
    await driver.exec("INSERT INTO observer_probe(id, value) VALUES ('a', 'saved')")
    assert.ok(saves >= 2)
    assert.ok(text.includes('saved'))
    await driver.close()
  })
}

test('persistence errors remain visible with a throwing observer', async () => {
  const failure = new Error('disk unavailable')
  const driver = createPersistentSqliteDriver({
    async load() { return null },
    async save() { throw failure },
  }, { locks: null, writeMetrics: { observe() { throw new Error('metrics unavailable') } } })
  await assert.rejects(driver.exec('CREATE TABLE failed_probe(id TEXT PRIMARY KEY)'), (error) => error === failure)
  await driver.close()
})
