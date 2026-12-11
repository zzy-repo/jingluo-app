import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { createNodeSqliteDriver } from '../helpers/node-sqlite-driver.mjs'
import { installEndpointsGlobals, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
installEndpointsGlobals()
const { assembleFullMobileEnvironment, createAbsentLegacyIdbSlotPorts, createProductionBackupScheduler, createSqlTextStore } = await loadTsModule('apps/mobile/src/shell/adapters/productionAssembly.ts')
const { createFakeFilePort } = await loadTsModule('packages/testing/src/fakes/file-port.ts')
const { applySqliteSchema } = await loadTsModule('packages/infrastructure/src/storage/sqlite/dbSchema.ts')
const NOW = 1_760_000_000_000

const setup = async (t, offset) => {
  const queues = new Map()
  const requests = []
  const oldDocument = Object.getOwnPropertyDescriptor(globalThis, 'document')
  const oldLocks = Object.getOwnPropertyDescriptor(navigator, 'locks')
  Object.defineProperty(globalThis, 'document', { configurable: true, value: {} })
  Object.defineProperty(navigator, 'locks', { configurable: true, value: {
    request(name, callback) {
      requests.push(name)
      const result = (queues.get(name) ?? Promise.resolve()).then(callback)
      queues.set(name, result.catch(() => {}))
      return result
    },
  } })
  t.after(() => {
    if (oldDocument) Object.defineProperty(globalThis, 'document', oldDocument)
    else delete globalThis.document
    if (oldLocks) Object.defineProperty(navigator, 'locks', oldLocks)
    else delete navigator.locks
  })
  const disk = createFakeFilePort()
  const keys = new Map()
  const open = async (at, customizeFiles) => {
    const driver = createNodeSqliteDriver()
    t.after(() => driver.close())
    await applySqliteSchema(driver, { now: () => at })
    // Two distinct FilePort identities share one disk. The module-local temporary guard cannot coordinate them.
    const files = { ...disk, ...customizeFiles }
    let tick
    const env = await assembleFullMobileEnvironment({
      platform: 'web', driver, files, durableFiles: files, clock: { now: () => at },
      legacySource: createAbsentLegacyIdbSlotPorts(12), readTombstones: async () => [],
      baseUrl: 'https://example.invalid',
      hashBytes: async (bytes) => createHash('sha256').update(bytes).digest('hex'),
      network: {},
      adapters: {
        checkout: {}, clipboardAudio: {}, appUpdate: {}, deviceIdentity: {},
        lifecycle: {
          snapshot: () => ({ foreground: true, networkOnline: true, updatedAt: at }),
          subscribe(listener) { listener({ visibility: 'foreground', at }); return () => {} },
        },
      },
      secureStore: {
        get: async (key) => keys.get(key) ?? null,
        set: async (key, value) => { keys.set(key, value) },
        remove: async (key) => { keys.delete(key) },
      },
      schedulerTimer: { every(_interval, callback) { tick = callback; return () => {} } },
    })
    const schedulerState = createSqlTextStore(driver, 'backup-scheduler', () => at)
    return { ...env.ports, tick, readSchedulerState: async () => JSON.parse(await schedulerState.read('state') ?? 'null') }
  }
  const paused = Promise.withResolvers()
  const release = Promise.withResolvers()
  let intercept = false
  const first = await open(NOW, {
    async writeBytes(path, bytes) {
      await disk.writeBytes(path, bytes)
      if (intercept && path.endsWith('.zip.tmp')) {
        const fail = intercept === 'fail'
        intercept = false
        paused.resolve(path)
        await release.promise
        if (fail) throw new Error('injected temporary write failure')
      }
    },
  })
  const second = await open(NOW + offset)
  return { first, second, disk, requests, paused, release, pauseNextWrite: (mode = true) => { intercept = mode } }
}

const capture = (ports) => ports.snapshot.capture('test')
const waitFor = async (condition) => {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (await condition()) return
    await delay(5)
  }
  assert.fail('expected event was not observed')
}
const whilePaused = async (world, first, compete) => {
  const path = await Promise.race([world.paused.promise, first.then(() => assert.fail('first backup did not pause'))])
  const prior = world.requests.length
  const rival = compete()
  try {
    for (let i = 0; i < 100 && world.requests.length === prior; i += 1) {
      await delay(2)
    }
    assert.equal(await world.disk.exists(path), true, 'the other tab must preserve temporary bytes')
    assert.equal(world.requests.length, prior + 1, 'competing backup must request the repository lock')
  } finally {
    world.release.resolve()
    await Promise.allSettled([first, rival])
  }
  return Promise.all([first, rival])
}

for (const offset of [0, 1]) {
  test(`two Web full backups at fixed times ${NOW} and ${NOW + offset}`, { timeout: 10000 }, async (t) => {
    const world = await setup(t, offset)
    world.pauseNextWrite()
    await whilePaused(world, capture(world.first), () => capture(world.second))
    const points = await world.second.features.dataProtection.catalog.list()
    assert.equal(points.filter(({ valid }) => valid).length, 2)
    const [indexPath] = await world.disk.list('backups.index')
    const { sets } = JSON.parse(new TextDecoder().decode(await world.disk.readBytes(indexPath)))
    assert.deepEqual(Object.keys(sets).sort(), points.map(({ id }) => id).sort())
    assert.equal(new Set(world.requests).size, 1)
  })
}

test('restore takes the repository lock before SQLite and its protection point does not reacquire it', { timeout: 12000 }, async (t) => {
  const world = await setup(t, 1)
  const { dataProtection } = world.first.features
  await world.second.features.history.append({
    document: { formatVersion: 1, requiredFeatures: [], sessions: [{
      id: 'changed', title: 'Changed', rootMessageId: null, createdAt: NOW, updatedAt: NOW, messages: [],
    }] },
    originals: new Map(),
  })
  const changed = await world.second.features.sessions.store.loadSession('changed')
  await world.second.features.sessions.store.saveSession({ ...changed, title: 'Durable edit' })
  const existing = new Set((await world.second.features.dataProtection.catalog.list()).map(({ id }) => id))
  const saved = await capture(world.first)
  world.pauseNextWrite()
  const prior = world.requests.length
  const restoring = dataProtection.restore.restore(saved.snapshotId)
  await Promise.race([world.paused.promise, restoring.then((result) => assert.fail(JSON.stringify(result)))])
  const immediate = dataProtection.guard(async () => 'callback ran')
  const full = capture(world.second)
  assert.equal(typeof world.second.tick, 'function')
  world.second.tick()
  try {
    await waitFor(() => world.requests.length === prior + 4)
  } finally {
    world.release.resolve()
    await Promise.allSettled([restoring, immediate, full])
  }
  const result = await restoring
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(await immediate, 'callback ran')
  const captured = await full
  const newPoint = async () => (await world.second.features.dataProtection.catalog.list()).find(({ id, valid }) =>
    valid && !existing.has(id) && id !== saved.snapshotId && id !== captured.snapshotId &&
    !result.rollbackPointIds.includes(id) && !id.startsWith('b-immediate-'))
  await waitFor(newPoint)
  await waitFor(async () => (await world.second.readSchedulerState())?.lastSuccessAt === NOW + 1)
  assert.equal(world.requests.length, prior + 4, 'each entry takes the lock once, including restore and scheduler')
  assert.equal(new Set(world.requests).size, 1)
})

test('storage cleanup waits for another tab to finish publishing temporary files', { timeout: 10000 }, async (t) => {
  const world = await setup(t, 1)
  world.pauseNextWrite()
  await whilePaused(world, capture(world.first), () => world.second.storageSummary.clearTempCache())
  assert.equal((await world.second.features.dataProtection.catalog.list()).filter(({ valid }) => valid).length, 1)
})

test('scheduled retention uses the same lock as full backup publication', { timeout: 10000 }, async (t) => {
  const world = await setup(t, 1)
  const { snapshotId } = await capture(world.second)
  let pruned
  const wired = createProductionBackupScheduler({
    adapter: {
      async pruneByRetention(request) {
        pruned = request
        return { removed: request.remove, skippedProtected: [], notFound: [], failed: [] }
      },
    },
    now: () => NOW + 1,
    lockBackupRepository: (run) => navigator.locks.request(world.requests[0], run),
  })
  world.pauseNextWrite()
  await whilePaused(world, capture(world.first), async () => {
    const result = await wired.executor.applyRetention({ drop: [snapshotId] })
    assert.deepEqual(result.removed, [snapshotId])
  })
  assert.deepEqual(pruned, { remove: [snapshotId], protectIds: [] })
})

test('the next tab can write after a failed backup releases its lock', { timeout: 10000 }, async (t) => {
  const world = await setup(t, 1)
  world.pauseNextWrite('fail')
  const failed = assert.rejects(capture(world.first), /injected temporary write failure/)
  await whilePaused(world, failed, () => capture(world.second))
  assert.equal((await world.second.features.dataProtection.catalog.list()).filter(({ valid }) => valid).length, 1)
})
