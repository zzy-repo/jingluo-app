// [layer: unit | ordinary history import on SQLite repositories]
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createEnv, hd, history, NOW, readJournal, rows, sha256Hex } from './attach-import-harness.mjs'
import { loadTsModule } from '../helpers/dom-env.mjs'

const { createRevisionStore } = await loadTsModule('packages/infrastructure/src/storage/revision.ts')
const { describeArchiveError, runArchiveImport } = await loadTsModule('apps/mobile/src/presentation/settings/dataManagementRuntime.ts')

const session = (title, attachments = []) => ({
  id: 'session-a', title, createdAt: NOW, updatedAt: NOW, rootMessageId: 'message-a',
  messages: [{ id: 'message-a', role: 'user', parentId: null, createdAt: NOW, content: title, attachments }],
})

const fixture = async (env, override = (run) => run, rename, txnHook, options = {}) => {
  const revision = createRevisionStore({ driver: env.driver })
  const atomicImport = hd.createAtomicHistoryImport({
    driver: env.driver, hash: sha256Hex, options: env.repoOptions,
    readScopeId: () => env.recovery.scopeId, transaction: override(revision.isolatedTransaction),
  })
  const recovery = { ...env.recovery, atomicImport, ...(rename === undefined ? {} : { rename }) }
  const deps = hd.createMobileHistoryDeps({ ...recovery, txnHook, snapshotBeforeImport: options.snapshot })
  const ports = { history: { inspect: history.inspectArchive, plan: history.planImport, prepareImport: deps.prepareImport } }
  const original = Uint8Array.of(8, 9, 10)
  const attachment = { id: 'attachment-a', name: 'incoming.bin', mimeType: 'application/octet-stream', size: original.length, sha256: await sha256Hex(original) }
  const document = {
    formatVersion: history.ARCHIVE_FORMAT_VERSION,
    requiredFeatures: ['sessions', 'message-tree', 'attachments'],
    sessions: [session('Imported', [attachment])],
  }
  const entries = history.encodeArchive(document, new Map([[attachment.id, original]]))
  return { recovery, run: (beforeWrite) => runArchiveImport(ports, entries, options.mode ?? 'replace', beforeWrite), original, attachment }
}

test('ordinary skip probes absent session IDs without loading them and rejects an unreadable existing row', async () => {
  const env = await createEnv()
  const revision = createRevisionStore({ driver: env.driver })
  const loads = []
  const atomicImport = hd.createAtomicHistoryImport({
    driver: env.driver, hash: sha256Hex, options: env.repoOptions,
    readScopeId: () => env.recovery.scopeId, transaction: revision.isolatedTransaction,
    wrapSessionStore: (store) => ({ ...store, async loadSession(id) {
      loads.push(id)
      return undefined
    } }),
  })
  const deps = hd.createMobileHistoryDeps({ ...env.recovery, atomicImport })
  const document = { formatVersion: history.ARCHIVE_FORMAT_VERSION, requiredFeatures: [], sessions: [session('Imported')] }
  assert.deepEqual((await deps.prepareImport(document, 'skip')).existing.sessionIds, [])
  assert.deepEqual(loads, [])
  await env.sessionStore.saveSession(hd.archiveSessionToSession(session('Local')))
  await assert.rejects(deps.prepareImport(document, 'skip'), { code: 'historyImportPlanInvalid' })
  assert.deepEqual(loads, ['session-a'])
})

const witnessRows = (env) => rows(env.driver, 'SELECT * FROM import_jobs')

const seedMissingOriginal = async (env, sessionId = 'local-session', attachmentId = 'local-attachment', bytes = Uint8Array.of(3, 4)) => {
  const attachment = { id: attachmentId, name: 'local.bin', mimeType: 'application/octet-stream', size: bytes.length, sha256: await sha256Hex(bytes) }
  await env.sessionStore.saveSession(hd.archiveSessionToSession({ ...session('Local', [attachment]), id: sessionId }))
  await env.attachmentPorts.writeMeta(attachment)
  await env.attachmentPorts.writeOriginal(attachmentId, bytes)
  const [mapping] = await rows(env.driver, 'SELECT storage_path FROM file_objects WHERE attachment_id = ?', [attachmentId])
  await env.memory.port.remove(mapping.storage_path)
  return attachment
}

test('ordinary skip imports an independent session when the full snapshot cannot read an existing original', async () => {
  const env = await createEnv()
  const local = await seedMissingOriginal(env)
  const prepared = await fixture(env, undefined, { rename: async (from, to) => {
    const record = JSON.parse(new TextDecoder().decode(await env.memory.port.readBytes(from)))
    if (record.state === 'committed') throw new Error('skip journal publication interrupted')
    await env.memory.port.renameAtomic(from, to)
  } }, undefined, {
    mode: 'skip', snapshot: async () => {
      await env.attachmentPorts.readOriginal(local.id)
      return { verified: true }
    },
  })
  assert.equal((await prepared.run()).added, 1)
  assert.equal((await readJournal(env)).state, 'applying')
  assert.equal((await hd.settlePendingImport({ ...prepared.recovery, rename: undefined })).state, 'committed')
  assert.equal((await readJournal(env)).state, 'committed')
  assert.equal((await env.sessionStore.loadSession('local-session')).messages[0].files[0].id, local.id)
  await assert.rejects(env.attachmentPorts.readOriginal(local.id), /原件在仓里不存在/)
  assert.equal((await witnessRows(env)).length, 1)
})

test('ordinary skip keeps existing metadata and original mapping and skips a duplicate session', async () => {
  const env = await createEnv()
  const local = await seedMissingOriginal(env, 'local-session', 'attachment-a', Uint8Array.of(8, 9, 10))
  await env.attachmentPorts.saveServerId(local.id, 'server-local')
  const metaBefore = await rows(env.driver, 'SELECT * FROM attachment_meta')
  const originalBefore = await rows(env.driver, 'SELECT * FROM file_objects')
  const prepared = await fixture(env, undefined, undefined, undefined, {
    mode: 'skip', snapshot: async () => assert.fail('unexpected snapshot'),
  })
  assert.equal((await prepared.run()).added, 1)
  assert.deepEqual(await rows(env.driver, 'SELECT * FROM attachment_meta'), metaBefore)
  assert.deepEqual(await rows(env.driver, 'SELECT * FROM file_objects'), originalBefore)
  assert.equal((await env.sessionStore.loadSession('session-a')).messages[0].files[0].id, local.id)
  await assert.rejects(env.attachmentPorts.readOriginal(local.id), /原件在仓里不存在/)
  const duplicate = await prepared.run()
  assert.equal(duplicate.added, 0)
  assert.equal(duplicate.skipped, 1)
  assert.deepEqual(await rows(env.driver, 'SELECT * FROM attachment_meta'), metaBefore)
  assert.deepEqual(await rows(env.driver, 'SELECT * FROM file_objects'), originalBefore)
})

test('ordinary skip rejects a mapping that appeared concurrently without metadata', async () => {
  const env = await createEnv()
  const prepared = await fixture(env, undefined, undefined, undefined, {
    mode: 'skip', snapshot: async () => assert.fail('unexpected snapshot'),
  })
  await assert.rejects(prepared.run(async () => {
    await env.driver.exec('PRAGMA foreign_keys = OFF')
    await (await env.driver.prepare(`INSERT INTO file_objects
      (attachment_id, sha256, byte_length, mime_type, bytes, storage_path, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`)).run(['attachment-a', await sha256Hex(Uint8Array.of(1)), 1,
      'application/octet-stream', Uint8Array.of(1), 'objects/missing-original', NOW])
  }), { code: 'historyImportPlanInvalid' })
  assert.equal(await env.sessionStore.loadSession('session-a'), undefined)
  assert.equal((await rows(env.driver, 'SELECT * FROM file_objects')).length, 1)
  assert.deepEqual(await witnessRows(env), [])
})

test('ordinary skip refuses to publish over a missing or corrupted shared CAS original', async () => {
  const env = await createEnv()
  const local = await seedMissingOriginal(env, 'local-session', 'local-attachment', Uint8Array.of(8, 9, 10))
  const [mapping] = await rows(env.driver, 'SELECT storage_path FROM file_objects WHERE attachment_id = ?', [local.id])
  const prepared = await fixture(env, undefined, undefined, undefined, {
    mode: 'skip', snapshot: async () => assert.fail('unexpected snapshot'),
  })
  await assert.rejects(prepared.run(), (error) => {
    assert.equal(error.code, 'historyImportPlanInvalid')
    assert.equal(error.detail.reason, 'original-store-unverified')
    assert.match(describeArchiveError(error), /无法验证导入所需的附件原件/)
    return true
  })
  assert.equal(await env.memory.port.exists(mapping.storage_path), false)
  const damaged = Uint8Array.of(1, 2, 3)
  await env.memory.port.writeBytes(mapping.storage_path, damaged)
  await assert.rejects(prepared.run(), { code: 'historyImportPlanInvalid', detail: { reason: 'original-store-unverified', attachmentId: 'attachment-a' } })
  assert.deepEqual(await env.memory.port.readBytes(mapping.storage_path), damaged)
  assert.equal(await env.sessionStore.loadSession('session-a'), undefined)
  assert.deepEqual(await witnessRows(env), [])
})

test('ordinary skip rolls back SQL writes and settles without the witness after a final failure', async () => {
  const env = await createEnv()
  const local = await seedMissingOriginal(env)
  const prepared = await fixture(env, (run) => (work) => run(async (tx, version) => {
    const result = await work(tx, version)
    if ((await rows(tx, 'SELECT * FROM import_jobs')).length > 0) throw new Error('before skip commit')
    return result
  }), undefined, undefined, { mode: 'skip', snapshot: async () => assert.fail('unexpected snapshot') })
  await assert.rejects(prepared.run(), (error) => error.code === 'historyTransactionFailed' && error.detail.rollback === 'ok')
  assert.equal((await readJournal(env)).state, 'rolled-back')
  assert.equal(await env.sessionStore.loadSession('session-a'), undefined)
  assert.equal(await env.attachmentPorts.readMeta('attachment-a'), undefined)
  assert.deepEqual(await witnessRows(env), [])
  await assert.rejects(env.attachmentPorts.readOriginal(local.id), /原件在仓里不存在/)
  assert.equal((await hd.settlePendingImport(prepared.recovery)).state, 'rolled-back')
})

test('merge and replace still reject an unverifiable full snapshot', async () => {
  const env = await createEnv()
  const local = await seedMissingOriginal(env)
  for (const mode of ['merge', 'replace']) {
    const prepared = await fixture(env, undefined, undefined, undefined, {
      mode, snapshot: async () => {
        await env.attachmentPorts.readOriginal(local.id)
        return { verified: true }
      },
    })
    await assert.rejects(prepared.run(), /原件在仓里不存在/)
  }
  assert.equal(await env.sessionStore.loadSession('session-a'), undefined)
  assert.deepEqual(await witnessRows(env), [])
})

test('failure after witness insert and before SQLite commit rolls back the entire ordinary import', { timeout: 5000 }, async () => {
  const env = await createEnv()
  const oldBytes = Uint8Array.of(5, 6, 7)
  const oldAttachment = { id: 'attachment-old', name: 'local.bin', mimeType: 'application/octet-stream', size: oldBytes.length, sha256: await sha256Hex(oldBytes) }
  await env.attachmentPorts.writeMeta(oldAttachment)
  await env.attachmentPorts.writeOriginal(oldAttachment.id, oldBytes)
  await env.sessionStore.saveSession(hd.archiveSessionToSession(session('Original', [oldAttachment])))
  const prepared = await fixture(env, (run) => (work) => run(async (tx, revision) => {
    const value = await work(tx, revision)
    const jobs = await (await tx.prepare('SELECT * FROM import_jobs')).all()
    if (jobs.length > 0) throw new Error('injected before SQLite commit')
    return value
  }))
  await assert.rejects(prepared.run(), (error) => {
    assert.equal(error.code, 'historyTransactionFailed')
    assert.match(error.detail.reason, /injected before SQLite commit/)
    assert.equal(error.detail.rollback, 'ok')
    return true
  })
  const journal = await readJournal(env)
  assert.equal(journal.activation, 'sqlite-witness-v1')
  assert.equal(journal.state, 'rolled-back')
  assert.deepEqual(await witnessRows(env), [])
  assert.equal((await env.sessionStore.loadSession('session-a')).title, 'Original')
  assert.deepEqual(await env.attachmentPorts.readOriginal(oldAttachment.id), oldBytes)
  assert.equal((await env.attachmentPorts.readMeta(oldAttachment.id)).name, 'local.bin')
  assert.equal(await env.attachmentPorts.readMeta(prepared.attachment.id), undefined)
  assert.equal(await env.attachmentPorts.readOriginal(prepared.attachment.id), undefined)
})

test('file journal commit-marker failure preserves SQL commit and startup settles from the witness', { timeout: 5000 }, async () => {
  const env = await createEnv()
  const prepared = await fixture(env, undefined, { rename: async (from, to) => {
    const record = JSON.parse(new TextDecoder().decode(await env.memory.port.readBytes(from)))
    if (record.state === 'committed') throw new Error('injected journal publication failure')
    await env.memory.port.renameAtomic(from, to)
  } })
  assert.equal((await prepared.run()).added, 1)
  const journal = await readJournal(env)
  assert.equal(journal.activation, 'sqlite-witness-v1')
  assert.equal(journal.state, 'applying')
  const [witness] = await witnessRows(env)
  assert.equal(witness.checksum, journal.planDigest)
  assert.equal(witness.phase, 'committed')
  assert.equal(witness.source_fingerprint, journal.scopeId)
  assert.equal((await env.sessionStore.loadSession('session-a')).title, 'Imported')
  assert.deepEqual(await env.attachmentPorts.readOriginal(prepared.attachment.id), prepared.original)

  await assert.rejects(hd.settlePendingImport({ ...prepared.recovery, readOnlyJournal: true }), /Web Locks/)
  assert.equal((await readJournal(env)).state, 'applying')

  const unavailable = { ...prepared.recovery, rename: undefined, atomicImport: { hasCommitWitness: async () => {
    throw new Error('injected witness read failure')
  } } }
  await assert.rejects(hd.settlePendingImport(unavailable), /injected witness read failure/)
  assert.equal((await readJournal(env)).state, 'applying')
  assert.equal((await env.sessionStore.loadSession('session-a')).title, 'Imported')
  assert.equal((await hd.settlePendingImport({ ...prepared.recovery, rename: undefined })).state, 'committed')
  assert.equal((await readJournal(env)).state, 'committed')
  assert.equal((await env.sessionStore.loadSession('session-a')).title, 'Imported')
  assert.deepEqual(await env.attachmentPorts.readOriginal(prepared.attachment.id), prepared.original)
})

test('an ambiguous SQLite return is resolved by matching durable evidence', { timeout: 5000 }, async () => {
  const env = await createEnv()
  let failAfterCommit = true
  const prepared = await fixture(env, (run) => async (work) => {
    const result = await run(work)
    if (failAfterCommit) {
      failAfterCommit = false
      throw new Error('injected lost commit acknowledgement')
    }
    return result
  })
  assert.equal((await prepared.run()).added, 1)
  assert.equal((await readJournal(env)).state, 'committed')
  assert.equal((await witnessRows(env)).length, 1)
  assert.equal((await env.sessionStore.loadSession('session-a')).title, 'Imported')
})

test('an intervening write invalidates the plan before witness activation', { timeout: 5000 }, async () => {
  const env = await createEnv()
  const prepared = await fixture(env)
  await assert.rejects(prepared.run(async () => {
    await env.sessionStore.saveSession(hd.archiveSessionToSession(session('Concurrent')))
  }), (error) => {
    assert.equal(error.code, 'historyImportPlanInvalid')
    assert.equal(error.detail.reason, 'target-changed')
    return true
  })
  assert.equal((await env.sessionStore.loadSession('session-a')).title, 'Concurrent')
  assert.equal(await env.attachmentPorts.readMeta(prepared.attachment.id), undefined)
  assert.deepEqual(await witnessRows(env), [])
})

test('the final target read and activation exclude a queued writer', { timeout: 5000 }, async () => {
  const env = await createEnv()
  const revision = createRevisionStore({ driver: env.driver })
  const applying = Promise.withResolvers()
  const release = Promise.withResolvers()
  const prepared = await fixture(env, undefined, undefined, async (step) => {
    if (step === 'journal-applying') {
      applying.resolve()
      await release.promise
    }
  })
  const importing = prepared.run()
  await Promise.race([applying.promise, importing.then(() => assert.fail('import did not reach final recheck'))])
  let entered = false
  const concurrentWrite = revision.isolatedTransaction(async (tx) => {
    entered = true
    assert.equal((await (await tx.prepare('SELECT * FROM import_jobs')).all()).length, 1)
    await (await tx.prepare('UPDATE sessions SET title = ? WHERE id = ?')).run(['Concurrent', 'session-a'])
  })
  try {
    await new Promise(setImmediate)
    assert.equal(entered, false)
  } finally {
    release.resolve()
  }
  assert.equal((await importing).added, 1)
  await concurrentWrite
  assert.equal((await rows(env.driver, 'SELECT title FROM sessions WHERE id = ?', ['session-a']))[0].title, 'Concurrent')
})

test('a host without the coordinator can inspect an empty import journal', async () => {
  const env = await createEnv()
  const prepared = await fixture(env)
  assert.equal((await hd.settlePendingImport({ ...prepared.recovery, readOnlyJournal: true })).state, 'none')
})
