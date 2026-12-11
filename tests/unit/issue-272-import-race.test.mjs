// [layer: unit | production history journal and stores on in-memory SQLite]
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createEnv, hd, history, NOW, readJournal, sha256Hex } from './attach-import-harness.mjs'
import { loadTsModule } from '../helpers/dom-env.mjs'

const { runArchiveImport, describeArchiveError } = await loadTsModule('apps/mobile/src/presentation/settings/dataManagementRuntime.ts')
const { zipArchive, unzipArchive } = await loadTsModule('apps/mobile/src/presentation/settings/archiveZip.ts')
const { importSharedConversation } = await loadTsModule('apps/mobile/src/presentation/settings/shareLinkImport.ts')

const barrier = () => {
  const entered = Promise.withResolvers()
  const released = Promise.withResolvers()
  return {
    entered: entered.promise,
    release: released.resolve,
    pause: async () => {
      entered.resolve()
      await released.promise
    },
  }
}

const interleave = async (pending, gate, change) => {
  const reached = await Promise.race([gate.entered.then(() => true), pending.then(() => false, () => false)])
  assert.equal(reached, true, 'import finished before reaching its barrier')
  try {
    await change()
  } finally {
    gate.release()
  }
}

const portsFor = (env, overrides = {}) => {
  const deps = hd.createMobileHistoryDeps({ ...env.recovery, ...overrides })
  return {
    sessions: { list: async () => ({ ok: true, value: await env.sessionStore.loadSessionSummaries() }) },
    history: {
      inspect: history.inspectArchive,
      plan: history.planImport,
      commit: (input) => history.commitImport(input, deps.commit, deps.protection),
      prepareImport: deps.prepareImport,
    },
  }
}

const makeSession = (id, title, attachments = []) => ({
  id, title, createdAt: NOW, updatedAt: NOW, rootMessageId: `message-${id}`,
  messages: [{ id: `message-${id}`, role: 'user', parentId: null, createdAt: NOW, content: title, attachments }],
})

const attachmentFor = async (name, bytes) => ({
  id: 'same-attachment', name, mimeType: 'application/octet-stream', size: bytes.length, sha256: await sha256Hex(bytes),
})

const ordinaryZip = async (session, originals = new Map()) => {
  const entries = history.encodeArchive({
    formatVersion: history.ARCHIVE_FORMAT_VERSION,
    requiredFeatures: ['sessions', 'message-tree', 'attachments'],
    sessions: [session],
  }, originals)
  return unzipArchive(await zipArchive(entries))
}

const storeSession = (env, session) => env.sessionStore.saveSession(hd.archiveSessionToSession(session))

const stalePlanError = (error) => {
  assert.equal(error.code, 'historyImportPlanInvalid')
  assert.equal(error.detail?.reason, 'target-changed')
  assert.match(describeArchiveError(error), /相关对话或附件已变化/)
  return true
}

const withTimeout = { timeout: 5000 }

test('ordinary ZIP rejects a stale insert after the write UI yields and preserves concurrent data', withTimeout, async () => {
  const env = await createEnv()
  const incomingBytes = Uint8Array.of(1, 2, 3)
  const localBytes = Uint8Array.of(4, 5, 6)
  const incoming = await attachmentFor('incoming.bin', incomingBytes)
  const local = await attachmentFor('local.bin', localBytes)
  const entries = await ordinaryZip(makeSession('same-session', 'Archive session', [incoming]), new Map([[incoming.id, incomingBytes]]))
  const ui = barrier()
  const pending = runArchiveImport(portsFor(env), entries, 'skip', ui.pause)
  const rejected = assert.rejects(pending, stalePlanError)
  await interleave(pending, ui, async () => {
    await env.attachmentPorts.writeMeta(local)
    await env.attachmentPorts.writeOriginal(local.id, localBytes)
    await storeSession(env, makeSession('same-session', 'Concurrent session', [local]))
  })
  await rejected

  const saved = await env.sessionStore.loadSession('same-session')
  const savedMeta = await env.attachmentPorts.readMeta(local.id)
  assert.equal(saved.title, 'Concurrent session')
  assert.equal(saved.messages[0].content, 'Concurrent session')
  assert.equal(savedMeta.name, local.name)
  assert.equal(savedMeta.sha256, local.sha256)
  assert.deepEqual(await env.attachmentPorts.readOriginal(local.id), localBytes)
  assert.equal((await readJournal(env)).state, 'rolled-back')
})

test('share import refuses to report success when a planned skip was concurrently deleted', withTimeout, async () => {
  const env = await createEnv()
  const shareId = 'race272'
  const sessionId = `deepseek-share-${shareId}`
  await storeSession(env, makeSession(sessionId, 'Old local copy'))
  const snapshot = barrier()
  const ports = portsFor(env, { snapshotBeforeImport: async () => {
    await snapshot.pause()
    return { verified: true }
  } })
  let writeError
  const pending = importSharedConversation({
    now: () => NOW,
    fetchShare: async () => ({ status: 200, body: {
      code: 0, data: { biz_code: 0, biz_data: { title: 'Shared copy', inserted_at: 1700000000, messages: [
        { message_id: 1, parent_id: null, role: 'USER', inserted_at: 1700000001, fragments: [{ type: 'REQUEST', content: 'Shared message' }] },
      ] } },
    } }),
    writeEntries: async (entries) => {
      try {
        await runArchiveImport(ports, entries, 'skip')
      } catch (error) {
        writeError = error
        throw error
      }
    },
  }, `https://chat.deepseek.com/share/${shareId}`)
  await interleave(pending, snapshot, () => env.sessionStore.deleteSession(sessionId))
  assert.deepEqual(await pending, { ok: false, key: 'shareSaveFailed' })
  stalePlanError(writeError)
  assert.equal(await env.sessionStore.loadSession(sessionId), undefined)
})

test('recheck catches a same-timestamp message edit after undo before-images were captured', withTimeout, async () => {
  const env = await createEnv()
  const local = makeSession('same-session', 'Old message')
  const edited = { ...local, messages: [{ ...local.messages[0], content: 'Concurrent message' }] }
  await storeSession(env, local)
  const entries = await ordinaryZip(makeSession(local.id, 'Imported'))
  const ports = portsFor(env, { txnHook: async (step) => {
    if (step === 'before-images') await storeSession(env, edited)
  } })
  await assert.rejects(runArchiveImport(ports, entries, 'replace'), stalePlanError)
  assert.equal((await env.sessionStore.loadSession(local.id)).messages[0].content, 'Concurrent message')
})

test('recheck preserves a metadata-only edit even with the same attachment hash', withTimeout, async () => {
  const env = await createEnv()
  const bytes = Uint8Array.of(1, 2, 3)
  const local = await attachmentFor('local.bin', bytes)
  await env.attachmentPorts.writeMeta(local)
  await env.attachmentPorts.writeOriginal(local.id, bytes)
  const entries = await ordinaryZip(makeSession('incoming', 'Imported', [local]), new Map([[local.id, bytes]]))
  const ports = portsFor(env, { txnHook: async (step) => {
    if (step === 'before-images') await env.attachmentPorts.writeMeta({ ...local, name: 'Concurrent name' })
  } })
  await assert.rejects(runArchiveImport(ports, entries), stalePlanError)
  assert.equal((await env.attachmentPorts.readMeta(local.id)).name, 'Concurrent name')
  assert.equal(await env.sessionStore.loadSession('incoming'), undefined)
})

test('recheck catches original removal with unchanged attachment metadata', withTimeout, async () => {
  const env = await createEnv()
  const bytes = Uint8Array.of(1, 2, 3)
  const local = await attachmentFor('local.bin', bytes)
  await env.attachmentPorts.writeMeta(local)
  await env.attachmentPorts.writeOriginal(local.id, bytes)
  const entries = await ordinaryZip(makeSession('incoming', 'Imported', [local]), new Map([[local.id, bytes]]))
  const ports = portsFor(env, { txnHook: async (step) => {
    if (step === 'before-images') await env.attachmentPorts.deleteOriginal(local.id)
  } })
  await assert.rejects(runArchiveImport(ports, entries), stalePlanError)
  assert.equal(await env.attachmentPorts.readOriginal(local.id), undefined)
  assert.equal((await env.attachmentPorts.readMeta(local.id)).sha256, local.sha256)
  assert.equal(await env.sessionStore.loadSession('incoming'), undefined)
})

test('unrelated writes during import do not cause a conflict', withTimeout, async () => {
  const env = await createEnv()
  const entries = await ordinaryZip(makeSession('incoming', 'Imported'))
  const ports = portsFor(env, { txnHook: async (step) => {
    if (step === 'before-images') await storeSession(env, makeSession('unrelated', 'Concurrent session'))
  } })
  assert.equal((await runArchiveImport(ports, entries)).added, 1)
  assert.equal((await env.sessionStore.loadSession('incoming')).title, 'Imported')
  assert.equal((await env.sessionStore.loadSession('unrelated')).title, 'Concurrent session')
})
