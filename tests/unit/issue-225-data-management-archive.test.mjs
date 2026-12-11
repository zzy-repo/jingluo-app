// [layer: unit | pure Node, synthetic in-memory ZIP only]
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { zipSync } from 'fflate'
import { createEnv, hd, readJournal, sha256Hex, SCOPE, tableCounts } from './attach-import-harness.mjs'
import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
const { createRevisionStore } = await loadTsModule('packages/infrastructure/src/storage/revision.ts')
const { zipArchive, unzipArchive } = await loadTsModule('apps/mobile/src/presentation/settings/archiveZip.ts')
const { describeHistoryLinkImportError, runArchiveImport } = await loadTsModule('apps/mobile/src/presentation/settings/dataManagementRuntime.ts')
const { HistoryLinkHttpError } = await loadTsModule('apps/mobile/src/presentation/settings/historyZipLink.ts')

test('link import exposes status without conflating HTTP refusal and ZIP decode', async () => {
  const forbidden = describeHistoryLinkImportError(new HistoryLinkHttpError(403))
  assert.match(forbidden, /HTTP 403/)
  assert.match(forbidden, /过期/)
  await assert.rejects(unzipArchive(Uint8Array.of(1, 2, 3)), (error) => {
    assert.notEqual(describeHistoryLinkImportError(error), forbidden)
    return true
  })
  assert.doesNotMatch(describeHistoryLinkImportError(new Error('https://example.invalid/secret')), /example|secret/)
})
const { encodeArchive, inspectArchive, planImport, commitImport, ARCHIVE_FORMAT_VERSION } = await loadTsModule('packages/core/src/history/index.ts')
const json = (path, value) => ({ path, bytes: new TextEncoder().encode(JSON.stringify(value)) })
const date = '2025-01-01T00:00:00Z'
const official = [
  json('manifest.json', { export_format_version: 3 }),
  json('chat_sessions/synthetic.json', {
    id: 'synthetic', title: 'Synthetic', inserted_at: date, updated_at: date,
    current_message_id: 1,
    messages: [{ id: 1, parent_id: null, role: 'USER', status: 'FINISHED', thinking_enabled: false,
      search_enabled: false, accumulated_token_usage: 0, inserted_at: date,
      fragments: [{ type: 'REQUEST', content: '测试 🐋' }] }],
  }),
  json('chat_session_index.json', [{ id: 'synthetic', title: 'Synthetic', message_count: 1, inserted_at: date, updated_at: date }]),
]

const run = async (source, commits = []) => runArchiveImport({
  history: { inspect: inspectArchive, plan: planImport, commit: async () => assert.fail('ordinary ZIP must use a checked plan'),
    prepareImport: async (document) => ({
      existing: { sessionIds: [], attachments: [] },
      commit: async (input) => { commits.push({ ...input, document }) },
    }),
    append: async (input) => { commits.push(input); return { added: 1, skipped: 0, attachments: input.originals.size } },
  },
  sessions: { list: async () => ({ ok: true, value: [] }) },
}, await unzipArchive(await zipArchive(source)), 'merge')

test('Data Management imports an export-format-v3 compatible synthetic ZIP', async () => {
  const commits = []
  assert.equal((await run(official, commits)).added, 1)
  assert.equal(commits[0].document.sessions[0].messages[0].content, '测试 🐋')
})

test('v3 rejects unsupported versions, missing index, and unsafe paths without committing', async () => {
  const commits = []
  await assert.rejects(run([json('manifest.json', { export_format_version: 4 }), ...official.slice(1)], commits), { name: 'BackupError', key: 'backupNewerVersion' })
  await assert.rejects(run(official.slice(0, 2), commits), { code: 'archiveUnreadable' })
  await assert.rejects(run([...official, json('../outside.json', {})], commits), { name: 'ArchiveZipError', reason: 'corrupt' })
  assert.equal(commits.length, 0)
})

test('v3 ZIP CRC corruption is rejected even if the changed JSON remains valid', async () => {
  const bytes = zipSync(Object.fromEntries(official.map(({ path, bytes: content }) => [path, content])), { level: 0 })
  const title = Buffer.from(bytes).indexOf(Buffer.from('Synthetic'))
  assert.ok(title > 0)
  bytes[title] = 'X'.charCodeAt(0)
  await assert.rejects(unzipArchive(bytes), { name: 'ArchiveZipError', reason: 'corrupt' })
})

// Create signed, 32-bit data descriptors like a streaming ZIP writer. Keep all CRCs
// and sizes in the central directory; leave those local header fields zero.
const streamingZip = (entries) => {
  const z = Buffer.from(zipSync(Object.fromEntries(entries.map(({ path, bytes }) =>
    [path, [bytes, { level: path.endsWith('.json') ? 6 : 0 }]]))))
  const end = Buffer.from(z.subarray(z.length - 22))
  const centralStart = end.readUInt32LE(16)
  const central = Buffer.from(z.subarray(centralStart, z.length - 22))
  const locals = []
  let offset = 0
  for (let c = 0; c < central.length;) {
    const old = central.readUInt32LE(c + 42)
    const size = central.readUInt32LE(c + 20)
    const headerLength = 30 + z.readUInt16LE(old + 26) + z.readUInt16LE(old + 28)
    const local = Buffer.from(z.subarray(old, old + headerLength + size))
    const descriptor = Buffer.alloc(16)
    descriptor.writeUInt32LE(0x08074b50)
    central.copy(descriptor, 4, c + 16, c + 28)
    local.writeUInt16LE(local.readUInt16LE(6) | 8, 6)
    local.fill(0, 14, 26)
    central.writeUInt16LE(central.readUInt16LE(c + 8) | 8, c + 8)
    central.writeUInt32LE(offset, c + 42)
    locals.push(local, descriptor)
    offset += local.length + descriptor.length
    c += 46 + central.readUInt16LE(c + 28) + central.readUInt16LE(c + 30) + central.readUInt16LE(c + 32)
  }
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, central, end])
}

const withAttachment = (isImage = true, name = 'example.bin', bytes = Uint8Array.of(1, 2, 3)) => {
  const original = { path: `chat_sessions/synthetic_files/${name}`, bytes }
  const session = JSON.parse(new TextDecoder().decode(official[1].bytes))
  session.messages[0].fragments.push({ type: 'FILE', files: [{ id: 'example', file_name: name,
    file_size: bytes.byteLength, token_usage: 0, inserted_at: date, export_path: original.path, is_image: isImage,
    width: null, height: null }] })
  return { session: json(official[1].path, session), original }
}

const runStreaming = async (source, events) => runArchiveImport({
  history: {
    inspect: (entries) => { events.push('inspect'); return inspectArchive(entries) },
    plan: (...args) => { events.push('plan'); return planImport(...args) },
    commit: async () => assert.fail('official ZIP must not use protected commit'),
    append: async (input) => { events.push(input); return { added: 1, skipped: 0, attachments: input.originals.size } },
  },
  sessions: { list: async () => ({ ok: true, value: [] }) },
}, await unzipArchive(streamingZip(source)), 'merge')

test('#260 validates metadata-only references to a shared v3 attachment before append', async () => {
  const { session } = withAttachment(false)
  const payload = JSON.parse(new TextDecoder().decode(session.bytes))
  const files = payload.messages[0].fragments.at(-1).files
  files[0].export_path = null
  const reference = { ...files[0] }
  files.push(reference)
  const events = []
  await run([official[0], json(session.path, payload), official[2]], events)
  assert.equal(events.length, 1)
  for (const change of [{ file_size: 4 }, { is_image: true }]) {
    files[1] = { ...reference, ...change }
    const rejected = []
    await assert.rejects(run([official[0], json(session.path, payload), official[2]], rejected),
      { code: 'archiveAttachmentReferenceInvalid' }, JSON.stringify(change))
    assert.deepEqual(rejected, [])
  }
})

const runAppend = (env, entries, wrapSessionStore, transaction, onSessionProcessed) => {
  const deps = hd.createMobileHistoryDeps({
    ...env.recovery,
    snapshotBeforeImport: async () => assert.fail('official ZIP must not create a blanket snapshot'),
    transactAppend: hd.createAppendImportTransaction({
      driver: env.driver, hash: sha256Hex, options: env.repoOptions, readScopeId: () => SCOPE, wrapSessionStore, transaction,
    }),
  })
  return runArchiveImport({
    history: { inspect: inspectArchive, plan: planImport,
      commit: (input) => commitImport(input, deps.commit, deps.protection), append: deps.append },
    sessions: { list: async () => assert.fail('official ZIP must check existence inside its transaction') },
  }, entries, 'replace', undefined, onSessionProcessed)
}

test('official ZIP preserves the selected branch and an explicit stopping point through SQLite', async () => {
  const env = await createEnv()
  const base = JSON.parse(new TextDecoder().decode(official[1].bytes))
  const message = (id, parent_id, role) => ({ ...base.messages[0], id, parent_id, role,
    fragments: [{ type: role === 'USER' ? 'REQUEST' : 'RESPONSE', content: `Message ${id}` }] })
  const messages = [message(1, null, 'USER'), message(2, 1, 'ASSISTANT'), message(3, 2, 'USER'),
    message(4, 2, 'USER'), message(5, 4, 'ASSISTANT'), message(6, 5, 'USER')]
  for (const [id, current, expected] of [['synthetic', 5, ['1', '2', '4', '5']], ['stop-at-root', 1, ['1']]]) {
    const archive = await unzipArchive(await zipArchive([official[0], json(`chat_sessions/${id}.json`, {
      ...base, id, messages, current_message_id: current,
    }), json('chat_session_index.json', [{ id, title: base.title, message_count: messages.length, inserted_at: date, updated_at: date }])]))
    await runAppend(env, archive)
    const saved = await env.sessionStore.loadSession(id)
    const { getVisibleMessages } = await loadTsModule('src/services/chat/pureMessages.ts')
    assert.equal(saved.messages.length, messages.length)
    assert.deepEqual(getVisibleMessages(saved).map(({ id: key }) => key), expected)
    const exported = hd.sessionToArchiveSession(saved)
    const decoded = inspectArchive(await unzipArchive(await zipArchive(encodeArchive({
      formatVersion: ARCHIVE_FORMAT_VERSION, requiredFeatures: [], sessions: [exported],
    })))).document.sessions[0]
    assert.deepEqual(getVisibleMessages(hd.archiveSessionToSession(decoded)).map(({ id: key }) => key), expected)
    const legacy = { ...exported, messages: exported.messages.map(({ extras, ...rest }) => rest) }
    assert.deepEqual(getVisibleMessages(hd.archiveSessionToSession(legacy)).map(({ id: key }) => key), ['1', '2', '3'])
  }
})

test('official append checks all four message tables without replacement SQL', async () => {
  const env = await createEnv()
  const statements = []
  const transaction = (work) => env.driver.transaction((tx) => work({
    ...tx,
    prepare: async (sql) => {
      statements.push(sql)
      return tx.prepare(sql)
    },
  }, 0))
  await runAppend(env, official, undefined, transaction)
  const checks = statements.filter((sql) => /^SELECT message_key FROM \w+ WHERE message_key = \?$/.test(sql))
  assert.deepEqual(checks, ['messages', 'message_blocks', 'message_attachments', 'message_attachment_versions']
    .map((table) => `SELECT message_key FROM ${table} WHERE message_key = ?`))
  assert.ok(statements.every((sql) => !/^DELETE FROM message_\w+ WHERE message_key/.test(sql)))
  assert.equal((await env.sessionStore.loadSession('synthetic')).messages.length, 1)
})

test('official append batches existence queries inside SQLite and still detects the last key', async (t) => {
  const env = await createEnv()
  await runAppend(env, official)
  const ids = [...Array.from({ length: 512 }, (_, i) => `absent-${i}`), 'synthetic']
  const statements = []
  const transaction = (work) => env.driver.transaction((tx) => work({
    ...tx,
    prepare: async (sql) => {
      statements.push(sql)
      return tx.prepare(sql)
    },
  }, 0))
  const append = hd.createAppendImportTransaction({
    driver: env.driver, hash: sha256Hex, options: env.repoOptions, readScopeId: () => SCOPE, transaction,
  })
  await append(async (store) => {
    const scalarStart = performance.now()
    for (const id of ids) {
      assert.equal(await store.hasSession(id), id === 'synthetic')
      assert.equal(await store.hasAttachment(id), false)
    }
    const scalarMs = performance.now() - scalarStart
    const scalarQueries = statements.length
    assert.equal(scalarQueries, 1539)
    const batchStart = performance.now()
    assert.deepEqual([...await store.existingSessions(ids)], ['synthetic'])
    assert.deepEqual([...await store.existingAttachments(ids)], [])
    t.diagnostic(`Existence phase: scalar ${scalarQueries} prepares / ${scalarMs.toFixed(3)} ms, batch ${statements.length - scalarQueries} prepares / ${(performance.now() - batchStart).toFixed(3)} ms`)
  })
  const lookups = statements.filter((sql) => sql.includes(' IN ('))
  assert.equal(lookups.length, 9)
  assert.ok(lookups.every((sql) => (sql.match(/\?/g) ?? []).length <= 256))
})

const archiveWithFile = async () => {
  const { session, original } = withAttachment()
  return unzipArchive(streamingZip([official[0], session, official[2], original]))
}

const seedMissingOriginal = async (env) => {
  await env.sessionStore.saveSession({ id: 'local', title: 'Local', createdAt: 1, updatedAt: 1, rootMessageId: 'local-msg',
    messages: [{ id: 'local-msg', role: 'user', parentId: null, createdAt: 1, content: 'Local', files: [
      { id: 'example', name: 'local.bin', mimeType: 'image/png', size: 3, isImage: true, serverId: 'local-server' },
    ] }],
  })
  assert.equal(await env.attachmentPorts.readOriginal('example'), undefined)
}

test('official append keeps a local attachment with a missing original and preserves the incoming bytes separately', async () => {
  const env = await createEnv()
  await seedMissingOriginal(env)
  const before = await env.sessionStore.loadSession('local')
  const meta = await env.attachmentPorts.readMeta('example')
  const result = await runAppend(env, await archiveWithFile())
  assert.deepEqual([result.added, result.skipped, result.attachments, result.replaced], [1, 0, 1, 0])
  assert.deepEqual(await env.sessionStore.loadSession('local'), before)
  assert.deepEqual(await env.attachmentPorts.readMeta('example'), meta)
  assert.equal(await env.attachmentPorts.readOriginal('example'), undefined)
  const file = (await env.sessionStore.loadSession('synthetic')).messages[0].files[0]
  assert.notEqual(file.id, 'example')
  assert.deepEqual([...await env.attachmentPorts.readOriginal(file.id)], [1, 2, 3])
})

test('official append rolls back rows after attachment and session writes and safely serializes retries', async () => {
  const env = await createEnv()
  await seedMissingOriginal(env)
  const before = await tableCounts(env.driver)
  const archive = await archiveWithFile()
  await assert.rejects(runAppend(env, archive, (store) => ({ ...store, saveSession: async (session) => {
    await store.saveSession(session)
    throw new Error('synthetic failure after session and original writes')
  } })), /synthetic failure after session and original writes/)
  assert.deepEqual(await tableCounts(env.driver), before)
  assert.equal(await env.sessionStore.loadSession('synthetic'), undefined)
  assert.equal(await readJournal(env), undefined)
  const results = await Promise.all([runAppend(env, archive), runAppend(env, archive)])
  assert.deepEqual(results.map(({ added, skipped, attachments }) => [added, skipped, attachments]), [[1, 0, 1], [0, 1, 0]])
})

test('official append queues behind an ambient revision transaction and commits separately', async () => {
  const env = await createEnv()
  const revision = createRevisionStore({ driver: env.driver })
  const archive = await archiveWithFile()
  const initial = Number((await revision.read()).split('|')[0])
  let ambientStarted
  let releaseAmbient
  const started = new Promise((resolve) => { ambientStarted = resolve })
  const release = new Promise((resolve) => { releaseAmbient = resolve })
  const ambient = revision.driver.transaction(async () => {
    ambientStarted()
    await release
    throw new Error('unrelated ambient rollback')
  })
  const ambientResult = assert.rejects(ambient, /unrelated ambient rollback/)
  await started
  let enteredAppend = false
  const append = runAppend(env, archive, (store) => {
    enteredAppend = true
    return store
  }, revision.isolatedTransaction)
  await new Promise((resolve) => setImmediate(resolve))
  const enteredBeforeRelease = enteredAppend
  releaseAmbient()
  await ambientResult
  assert.equal((await append).added, 1)
  assert.equal(enteredBeforeRelease, false)
  assert.equal(Number((await revision.read()).split('|')[0]), initial + 1)
  assert.ok(await env.sessionStore.loadSession('synthetic'))
})

test('official append reports processed sessions before commit, not a successful receipt', async () => {
  const env = await createEnv()
  const revision = createRevisionStore({ driver: env.driver })
  const progress = []
  const archive = await archiveWithFile()
  const transaction = (work) => revision.isolatedTransaction(async (tx, number) => {
    await work(tx, number)
    assert.deepEqual(progress, [[0, 1], [1, 1]])
    throw new Error('synthetic commit failure')
  })
  await assert.rejects(runAppend(env, archive, undefined, transaction, (...event) => progress.push(event)), /synthetic commit failure/)
  assert.equal(await env.sessionStore.loadSession('synthetic'), undefined)
  progress.length = 0
  const imported = await runAppend(env, archive, undefined, undefined, (...event) => progress.push(event))
  assert.equal(imported.added, 1)
  assert.deepEqual(progress, [[0, 1], [1, 1]])
  progress.length = 0
  const skipped = await runAppend(env, archive, undefined, undefined, (...event) => progress.push(event))
  assert.equal(skipped.skipped, 1)
  assert.deepEqual(progress, [[0, 1], [1, 1]])
})

test('official streaming ZIP keeps attachment bytes after its index through inspect and append', async () => {
  const { session, original } = withAttachment()
  const source = [official[0], json('user.json', { ignored: 'account metadata' }), session, official[2], original]
  // The previous F09-only importer rejected the official manifest field.
  assert.throws(() => inspectArchive(source), { code: 'archiveUnreadable' })
  const events = []
  assert.equal((await runStreaming(source, events)).attachments, 1)
  assert.equal(events[0], 'inspect')
  assert.equal(events.length, 2)
  assert.deepEqual([...events[1].originals.get('example')], [1, 2, 3])
  assert.equal(events[1].document.sessions[0].messages[0].attachments[0].mimeType, 'image/*')
  const env = await createEnv()
  const archive = await unzipArchive(streamingZip(source))
  assert.equal((await runAppend(env, archive)).added, 1)
  assert.equal(await readJournal(env), undefined)
  assert.deepEqual([...await env.attachmentPorts.readOriginal('example')], [1, 2, 3])
  assert.equal((await env.sessionStore.loadSession('synthetic')).messages.length, 1)
  const originalMeta = await env.attachmentPorts.readMeta('example')
  assert.match(originalMeta.sha256, /^[0-9a-f]{64}$/)
  const retry = await runAppend(env, await unzipArchive(streamingZip([
    ...source.slice(0, -1), { ...original, bytes: Uint8Array.of(4, 5, 6) },
  ])))
  assert.deepEqual([retry.added, retry.skipped, retry.attachments], [0, 1, 0])
  assert.deepEqual(await env.attachmentPorts.readMeta('example'), originalMeta)
  assert.deepEqual([...await env.attachmentPorts.readOriginal('example')], [1, 2, 3])
})

test('official ZIP PNG remains an image through session readback and native preview', async () => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAEAAAAAwCAIAAAAuKetIAAAAaElEQVR4nNXOQREAIAzAsFI5qMMObhGxB9coyNrnUiZxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEidxEufvwNQDUtkBk4/4Y0sAAAAASUVORK5CYII=', 'base64')
  const { session, original } = withAttachment(true, 'image.png', png)
  const env = await createEnv()
  const archive = await unzipArchive(streamingZip([official[0], session, official[2], original]))
  const result = await runAppend(env, archive)
  assert.deepEqual([result.added, result.attachments], [1, 1])

  const { toMessageItems } = await loadTsModule('apps/mobile/src/presentation/chat/chatScreenModel.ts')
  const stored = await env.sessionStore.loadSession('synthetic')
  assert.equal(stored.messages[0].files[0].isImage, true)
  const [card] = toMessageItems(stored)[0].files
  assert.equal(card.kind, 'image')
  assert.equal(card.previewAttachmentId, 'example')

  const { resolveAttachment } = await loadTsModule('packages/core/src/assets/resolve.ts')
  const { createMessageImagePreviewResolver } = await loadTsModule('apps/mobile/src/shell/adapters/messageImagePreview.ts')
  const rendered = []
  const preview = createMessageImagePreviewResolver(
    (id) => resolveAttachment({ port: env.attachmentPorts, hash: sha256Hex }, id),
    false, undefined, env.attachmentPorts,
    async (bytes, mime, original) => {
      rendered.push(original)
      assert.deepEqual(Buffer.from(bytes), png)
      assert.equal(mime, 'image/png')
      return { uri: `file:///cache/${original ? 'original' : 'thumbnail'}.png`, release() {} }
    },
  )
  const image = await preview(card.previewAttachmentId)
  assert.equal(image.state, 'ready', image.label)
  assert.equal(image.uri, 'file:///cache/thumbnail.png')
  assert.deepEqual(rendered, [false])
  const opened = await image.openOriginal()
  assert.equal(opened.uri, 'file:///cache/original.png')
  assert.deepEqual(rendered, [false, true])
  opened.release()
  image.release()
})

test('v3 matches entries by identity rather than ZIP order and retains non-image originals', async () => {
  const { session, original } = withAttachment(false, 'not-an-image.png')
  const events = []
  const source = [original, official[2], session, json('user.json', {}), official[0]]
  assert.equal((await runStreaming(source, events)).attachments, 1)
  assert.deepEqual([...events[1].originals.get('example')], [1, 2, 3])
  const env = await createEnv()
  await runAppend(env, await unzipArchive(streamingZip(source)))
  assert.equal((await env.sessionStore.loadSession('synthetic')).messages[0].files[0].isImage, false)
})

test('session readback preserves an explicitly false image flag even with image MIME', async () => {
  const env = await createEnv()
  await env.sessionStore.saveSession({ id: 'local-doc', title: 'Local', createdAt: 1, updatedAt: 1, rootMessageId: 'local-msg',
    messages: [{ id: 'local-msg', role: 'user', parentId: null, createdAt: 1, content: 'Local', files: [
      { id: 'doc', name: 'local.png', mimeType: 'image/png', size: 3, isImage: false, serverId: null },
    ] }],
  })
  assert.equal((await env.sessionStore.loadSession('local-doc')).messages[0].files[0].isImage, false)
})

test('v3 rejects a supplied orphan original or an inconsistent index before writing', async () => {
  const { session, original } = withAttachment()
  const events = []
  await assert.rejects(runStreaming([...official, original], events), { code: 'archiveUnreadable' })
  const index = JSON.parse(new TextDecoder().decode(official[2].bytes))
  index[0].message_count = 2
  await assert.rejects(runStreaming([official[0], session, json(official[2].path, index), original], events), { code: 'archiveUnreadable' })
  assert.deepEqual(events, [])
})

test('Data Management still imports its own archive, without reinterpreting it as v3', async () => {
  const archive = encodeArchive({ formatVersion: ARCHIVE_FORMAT_VERSION, requiredFeatures: [], sessions: [
    { id: 'own', title: 'Own', createdAt: 1, updatedAt: 1, rootMessageId: null, messages: [] },
  ] }, new Map())
  assert.equal((await run(archive)).added, 1)
})
