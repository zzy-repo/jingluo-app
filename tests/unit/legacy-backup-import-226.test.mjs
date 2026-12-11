import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { zipSync, strToU8 } from 'fflate'
import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'
import { createNodeSqliteDriver } from '../helpers/node-sqlite-driver.mjs'

installTsResolve()
const { createLegacyBackupImport } = await loadTsModule('apps/mobile/src/shell/adapters/legacyBackupImport.ts')
const { prepareManualBackupMerge } = await loadTsModule('packages/infrastructure/src/migration/bridge/manualBackupMerge.ts')
const { applySqliteSchema } = await loadTsModule('packages/infrastructure/src/storage/sqlite/dbSchema.ts')
const { applyTombstoneSchema } = await loadTsModule('packages/infrastructure/src/storage/tombstone/schema.ts')
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex')
const id = 'b-20260102T030405123Z'
const date = '2026-01-02T03:04:05.123Z'
const json = (value) => strToU8(JSON.stringify(value))
const session = (text) => ({
  id: 's1', title: text, pinned: false, current_message_id: 2, inserted_at: date, updated_at: date,
  messages: [
    { id: 1, parent_id: null, role: 'USER', status: 'FINISHED', inserted_at: date, fragments: [{ type: 'REQUEST', content: text }] },
    { id: 2, parent_id: 1, role: 'ASSISTANT', status: 'FINISHED', inserted_at: date, fragments: [{ type: 'THINK', content: 'thought', elapsed_secs: 2 }, { type: 'RESPONSE', content: 'answer' }] },
  ],
})
function fixture(text, withImage = false) {
  const row = session(text)
  const image = Uint8Array.of(137, 80, 78, 71, 1, 2, 3)
  const imagePath = 'chat_sessions/s1_files/f1_a.png'
  if (withImage) row.messages[0].fragments.push({ type: 'FILE', files: [{ id: 'f1', file_name: 'a.png', file_size: image.length, inserted_at: date, export_path: imagePath, token_usage: 0, is_image: true, width: 1, height: 1 }] })
  const archive = zipSync({
    'manifest.json': json({ export_format_version: 3 }),
    'chat_sessions/s1.json': json(row),
    'chat_session_index.json': json([{ id: row.id, title: row.title, pinned: false, message_count: 2, inserted_at: date, updated_at: date }]),
    ...(withImage ? { [imagePath]: image } : {}),
  }, { level: 0 })
  return [
    { name: `${id}.zip`, bytes: archive },
    { name: `${id}.manifest.json`, bytes: json({
      backup_format_version: 1, id, created_at_utc: date, verified: true, origin: 'auto',
      archive: { name: `${id}.zip`, size_bytes: archive.length, sha256: hash(archive) },
      attachments: null, data_summary: { sessions: 1, attachments: 0 },
    }) },
  ]
}

test('valid preview is read-only; discard and a second confirmation cannot write', async () => {
  let writes = 0
  const capability = createLegacyBackupImport({ pick: async () => fixture('first'), prepare: async () => async () => {
    writes++
    return { added: 1, merged: 0, skipped: 0 }
  } })
  await assert.rejects(capability.merge('legacy-1'))
  const first = await capability.pickPreview().catch((error) => assert.fail(error.cause))
  assert.deepEqual(first, { previewId: 'legacy-1', createdAt: date, sessions: 1, messages: 2, attachments: 0 })
  assert.equal(writes, 0)
  capability.discard(first.previewId)
  await assert.rejects(capability.merge(first.previewId))
  const second = await capability.pickPreview()
  assert.equal((await capability.merge(second.previewId)).added, 1)
  await assert.rejects(capability.merge(second.previewId))
  assert.equal(writes, 1)
})

test('standalone history and same-size tampered legacy ZIP are rejected before preparation', async () => {
  let files = fixture('first').slice(0, 1)
  const capability = createLegacyBackupImport({ pick: async () => files, prepare: async () => assert.fail('must not prepare') })
  await assert.rejects(capability.pickPreview())
  files = fixture('first')
  files[0].bytes[100] ^= 1
  await assert.rejects(capability.pickPreview())
})

test('confirmed import copies a conflicting session without overriding local rich data or creating boot state', async (t) => {
  const db = new DatabaseSync(':memory:')
  const driver = createNodeSqliteDriver(db)
  t.after(() => driver.close())
  await applySqliteSchema(driver, { now: Date.now })
  await applyTombstoneSchema(driver)
  let text = 'local'
  let scope = 'device'
  const capability = createLegacyBackupImport({ pick: async () => fixture(text, true), prepare: async ({ source }) => {
    const startScope = scope
    const run = await prepareManualBackupMerge({
      source, driver, scopeId: startScope, assertScope() { assert.equal(scope, startScope) },
      now: Date.now, checksum: { sha256: async (bytes) => hash(bytes) }, freeBytes: async () => 1024 ** 3,
    })
    return async () => {
      const { sessions } = await run()
      return { added: sessions.inserted, merged: sessions.copied, skipped: sessions.reused + sessions.skippedTombstoned }
    }
  } })
  let preview = await capability.pickPreview()
  assert.equal(db.prepare('SELECT count(*) AS n FROM sessions').get().n, 0)
  assert.deepEqual(await capability.merge(preview.previewId), { added: 1, merged: 0, skipped: 0 })
  const local = { ...db.prepare('SELECT * FROM sessions WHERE id = ?').get('s1') }
  const originals = db.prepare('SELECT * FROM file_objects').all()
  assert.equal(originals.length, 1)
  db.prepare("UPDATE attachment_meta SET name = 'local-name'").run()
  text = 'incoming'
  preview = await capability.pickPreview()
  scope = 'switched'
  await assert.rejects(capability.merge(preview.previewId))
  assert.equal(db.prepare('SELECT count(*) AS n FROM sessions').get().n, 1)
  preview = await capability.pickPreview()
  assert.deepEqual(await capability.merge(preview.previewId), { added: 0, merged: 1, skipped: 0 })
  assert.deepEqual({ ...db.prepare('SELECT * FROM sessions WHERE id = ?').get('s1') }, local)
  assert.deepEqual(db.prepare('SELECT * FROM file_objects').all(), originals)
  assert.equal(db.prepare('SELECT name FROM attachment_meta').get().name, 'local-name')
  assert.equal(db.prepare('SELECT count(*) AS n FROM message_blocks').get().n, 4)
  assert.match(JSON.stringify(db.prepare('SELECT * FROM message_blocks').all()), /thought/)
  assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name LIKE 'bridge_%' OR name LIKE 'legacy_backup_recovery_%'").get().n, 0)
  preview = await capability.pickPreview()
  assert.deepEqual(await capability.merge(preview.previewId), { added: 0, merged: 0, skipped: 1 })
  assert.equal(db.prepare('SELECT count(*) AS n FROM sessions').get().n, 2)
})
