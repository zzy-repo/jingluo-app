import assert from 'node:assert/strict'
import test from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
import { createNodeSqliteDriver } from '../helpers/node-sqlite-driver.mjs'

const { applySqliteSchema } = await loadTsModule('packages/infrastructure/src/storage/sqlite/dbSchema.ts')
const { createSqliteSessionRepository, readFileObjectBytes, writeFileObjectRow } = await loadTsModule(
  'packages/infrastructure/src/storage/sqlite/repository.ts',
)
const { sha256Hex } = await loadTsModule('packages/infrastructure/src/crypto/sha256.ts')
const recoveryWorkspace = await loadTsModule('apps/mobile/src/shell/adapters/recoveryWorkspace.ts')
const feedbackDeps = await loadTsModule('apps/mobile/src/shell/adapters/feedbackDeps.ts')

test('mergeIsolatedWorkspaceIntoPrimary merges attachments without Blob/arrayBuffer under Android RN constraints', async (t) => {
  const primaryDriver = createNodeSqliteDriver()
  const isolatedDriver = createNodeSqliteDriver()
  t.after(async () => {
    await primaryDriver.close()
    await isolatedDriver.close()
  })

  await applySqliteSchema(primaryDriver, { now: () => 1000 })
  await applySqliteSchema(isolatedDriver, { now: () => 1000 })

  const isolatedRepo = createSqliteSessionRepository(isolatedDriver, { now: () => 1000 })
  const primaryRepo = createSqliteSessionRepository(primaryDriver, { now: () => 1000 })

  const imageBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4, 5, 6])
  const imageSha = sha256Hex(imageBytes)
  const attId = 'att-rn-image-1'

  await isolatedRepo.saveSession(
    {
      id: 'iso-with-img',
      title: '带图对话',
      createdAt: 1000,
      updatedAt: 2000,
      rootMessageId: 'm1',
      messages: [
        {
          id: 'm1',
          role: 'user',
          parentId: null,
          selectedChildId: 'm2',
          createdAt: 1001,
          content: '看看这张图',
          files: [{ id: attId, name: 'photo.png', mimeType: 'image/png', size: imageBytes.byteLength, isImage: true }],
        },
        {
          id: 'm2',
          role: 'assistant',
          parentId: 'm1',
          createdAt: 1002,
          status: 'done',
          blocks: [{ type: 'text', text: '收到图片' }],
        },
      ],
    },
    [],
  )
  await writeFileObjectRow(isolatedDriver, {
    attachmentId: attId,
    mimeType: 'image/png',
    bytes: imageBytes,
    published: { sha256: imageSha, byteLength: imageBytes.byteLength, storagePath: null },
    createdAt: 1001,
  })
  await isolatedRepo.saveSession(
    {
      id: 'iso-text-only',
      title: '纯文本对话',
      createdAt: 1100,
      updatedAt: 2100,
      rootMessageId: 'm3',
      messages: [{ id: 'm3', role: 'user', parentId: null, createdAt: 1101, content: '纯文本消息', files: [] }],
    },
    [],
  )

  const OriginalBlob = globalThis.Blob
  function RnThrowingBlob() {
    throw new Error("Creating blobs from 'ArrayBuffer' and 'ArrayBufferView' are not supported")
  }
  globalThis.Blob = RnThrowingBlob
  let report
  try {
    report = await recoveryWorkspace.mergeIsolatedWorkspaceIntoPrimary({
      primaryDriver,
      isolatedDriver,
      now: () => 3000,
    })
  } finally {
    globalThis.Blob = OriginalBlob
  }

  assert.deepEqual(report, {
    mergedSessions: 2,
    skippedIdenticalSessions: 0,
    forkedConflictingSessions: 0,
    mergedAttachments: 1,
    mergedCredentialKeys: 0,
  })

  const mergedSession = await primaryRepo.loadSession('iso-with-img')
  assert.equal(mergedSession?.title, '带图对话')
  assert.equal(mergedSession?.messages.length, 2)
  const mergedTextOnly = await primaryRepo.loadSession('iso-text-only')
  assert.equal(mergedTextOnly?.title, '纯文本对话')

  const stored = await readFileObjectBytes(primaryDriver, undefined, attId)
  assert.ok(stored !== undefined)
  assert.equal(stored.mimeType, 'image/png')
  assert.deepEqual(stored.bytes, imageBytes)
})

test('mergeIsolatedWorkspaceIntoPrimary isolates a corrupt session so all healthy sessions still merge', async (t) => {
  const primaryDriver = createNodeSqliteDriver()
  const isolatedDriver = createNodeSqliteDriver()
  t.after(async () => {
    await primaryDriver.close()
    await isolatedDriver.close()
  })

  await applySqliteSchema(primaryDriver, { now: () => 1000 })
  await applySqliteSchema(isolatedDriver, { now: () => 1000 })

  const isolatedRepo = createSqliteSessionRepository(isolatedDriver, { now: () => 1000 })
  const primaryRepo = createSqliteSessionRepository(primaryDriver, { now: () => 1000 })

  // 插入一条损坏 payload 的会话，排在最前面
  await (
    await isolatedDriver.prepare(
      'INSERT INTO sessions (id, title, created_at, updated_at, message_count, payload, schema_version) VALUES (?, ?, ?, ?, ?, ?, ?)',
    )
  ).run(['corrupt-first', '坏会话', 100, 100, 1, '{invalid-json', 1])

  await isolatedRepo.saveSession(
    {
      id: 'healthy-second',
      title: '完好会话',
      createdAt: 200,
      updatedAt: 300,
      rootMessageId: 'u1',
      messages: [{ id: 'u1', role: 'user', parentId: null, createdAt: 201, content: '必须保住', files: [] }],
    },
    [],
  )

  const report = await recoveryWorkspace.mergeIsolatedWorkspaceIntoPrimary({
    primaryDriver,
    isolatedDriver,
    now: () => 4000,
  })

  assert.equal(report.mergedSessions, 1)
  assert.equal(report.failedSessions, 1)
  const recovered = await primaryRepo.loadSession('healthy-second')
  assert.equal(recovered?.messages[0]?.content, '必须保住')
})

test('feedback preview does not redact healthy secure-credentials capability into secure-storage:[REDACTED]', async () => {
  let postedBody = null
  const ports = feedbackDeps.createMobileFeedbackContainerPorts({
    network: {
      fetchJson: async (req) => {
        postedBody = JSON.parse(String(req.body ?? '{}'))
        return { status: 200, headers: {}, data: { ok: true, id: 'fb_test_1' } }
      },
    },
    baseUrl: 'https://example.invalid',
    capabilities: {
      'sqlite-main-store': 'available',
      'secure-credentials': 'available',
      'files-and-originals': 'available',
      'archive-share': 'available',
      speech: 'available',
      'in-app-update': 'available',
    },
    versionCode: 57,
    collectBaseSnapshot: () => ({
      app: { version: '2.0.3', platform: 'android', versionCode: 57, buildType: 'standard' },
    }),
    readRecentEvents: () => [],
    readLastFailure: () => null,
    now: () => 1_760_000_000_000,
  })

  const { preview } = await ports.feedbackPreview({ category: 'bug', description: 'test healthy caps' })
  const outcome = await ports.feedbackSubmit({
    preview,
    category: 'bug',
    note: 'test healthy caps',
    allowUserContent: true,
  })
  assert.equal(outcome.ok, true)
  assert.equal(postedBody?.diagnostics?.capabilityStatus, 'all-available')
  assert.equal(postedBody?.diagnostics?.degradedCapabilities, undefined)
})
