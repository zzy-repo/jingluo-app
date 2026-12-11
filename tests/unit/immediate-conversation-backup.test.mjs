// [layer: unit | synthetic offline backup/restore round trip]
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
const { makeScopeWorld, sessionOf, sha256Hex } = await import('../helpers/data-protection-scope-world.mjs')
const { backupNow } = await loadTsModule('packages/core/src/data-protection/backup.ts')

const worldOf = () => makeScopeWorld({ readPort: () => ({ listDeletedSessionIds: async () => new Set() }) })

test('immediate backup ignores unrelated config, preserves all branches and available attachment bytes', async () => {
  const world = worldOf()
  const bytes = Uint8Array.of(3, 1, 4, 1)
  const file = { id: 'available', name: 'example.bin', size: bytes.length, mimeType: 'application/octet-stream', isImage: false }
  const session = sessionOf('conversation')
  session.messages[0].files.push(file, { ...file, id: 'metadata-only' })
  session.messages[0].selectedChildId = 'm-3'
  session.messages.push({ ...session.messages[1], id: 'm-3', blocks: [{ type: 'text', text: 'alternate' }] })
  world.sessions.put(session)
  await world.sources.attachments.writeMeta({ ...file, sha256: await sha256Hex(bytes) })
  await world.sources.attachments.writeMeta({ ...file, id: 'metadata-only', sha256: '' })
  await world.sources.attachments.writeOriginal(file.id, bytes)
  world.sources.readAppAssets = async () => { throw new Error('unrelated config asset read failed') }
  world.sources.readSettings = async () => { throw new Error('unrelated config settings read failed') }

  const backup = await runImmediate(world)
  assert.equal(backup.ok, true, JSON.stringify(backup))
  world.sessions.clear()
  await world.sources.attachments.deleteOriginal(file.id)
  await world.sources.attachments.deleteMeta(file.id)
  const writeOriginal = world.sources.attachments.writeOriginal
  world.sources.attachments.writeOriginal = async (id, original) => {
    assert.ok(await world.sources.attachments.readMeta(id), 'production SQLite requires metadata before original')
    return writeOriginal(id, original)
  }
  const restored = await world.wiring.restore.restore(backup.recoveryPointId)
  assert.equal(restored.ok, true, JSON.stringify(restored))
  assert.equal(restored.restored.missingFiles, 1)
  assert.deepEqual(world.sessions.map.get(session.id), session)
  assert.deepEqual(await world.sources.attachments.readOriginal(file.id), bytes)
})

const runImmediate = (world) => backupNow({ guard: world.wiring.immediateGuard, catalog: world.wiring.catalog })

test('failed conversation, tombstone and publish reads never retire the verified backup', async () => {
  let tombstonesBroken = false
  const world = makeScopeWorld({ readPort: () => ({ listDeletedSessionIds: async () => {
    if (tombstonesBroken) throw new Error('tombstones unavailable')
    return new Set()
  } }) })
  const session = sessionOf('conversation')
  world.sessions.put(session)
  const first = await runImmediate(world)
  assert.equal(first.ok, true)
  tombstonesBroken = true
  const tombstones = await runImmediate(world)
  assert.equal(tombstones.ok, false)
  assert.match(tombstones.detail, /tombstones unavailable/)
  tombstonesBroken = false
  const readSession = world.sessions.port.loadSession
  world.sessions.port.loadSession = async () => { throw new Error('session IO failed') }
  const required = await runImmediate(world)
  assert.equal(required.ok, false)
  assert.match(required.detail, /session IO failed/)
  world.sessions.port.loadSession = readSession
  const read = world.files.readBytes
  world.files.readBytes = async (path) => {
    if (path.endsWith('.zip') && path.includes('b-immediate-') && !path.includes(first.recoveryPointId)) {
      throw new Error('new archive disk read failed')
    }
    return read(path)
  }
  const publish = await runImmediate(world)
  assert.equal(publish.ok, false)
  assert.match(publish.detail, /new archive disk read failed/)
  assert.equal((await world.wiring.adapter.restoreFromSet(first.recoveryPointId)).ok, true)
  assert.deepEqual((await world.wiring.catalog.list()).map((row) => row.id), [first.recoveryPointId])
})

test('rolling updates serialize, clean interrupted bodies and keep independent recovery points', async () => {
  const world = worldOf()
  world.sessions.put(sessionOf('conversation'))
  const full = await world.takePoint()
  const first = await runImmediate(world)
  assert.equal(first.ok, true)
  await world.files.writeBytes('backups/b-immediate-1.zip', Uint8Array.of(0))
  await world.files.writeBytes('backups/b-legacy.zip', Uint8Array.of(0))
  const concurrent = await Promise.all([runImmediate(world), runImmediate(world)])
  assert.ok(concurrent.every((outcome) => outcome.ok), JSON.stringify(concurrent))
  const visible = (await world.wiring.catalog.list()).map((row) => row.id)
  assert.ok(visible.includes(full))
  const immediate = visible.filter((id) => id.startsWith('b-immediate-'))
  assert.equal(immediate.length, 1)
  assert.notEqual(immediate[0], first.recoveryPointId)
  assert.equal((await world.wiring.adapter.restoreFromSet(immediate[0])).ok, true)
  assert.equal(await world.files.exists('backups/b-immediate-1.zip'), false)
  assert.equal(await world.files.exists('backups/b-legacy.zip'), true)
})
