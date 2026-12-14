import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import test from 'node:test'

import { transformJsx } from '../fixtures/domain06-07/jsx-transform.mjs'
import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const { verifyTargetReadBack } = await loadTsModule('packages/infrastructure/src/migration/bridge/readBack.ts')
const { webCryptoSha256 } = await loadTsModule('packages/infrastructure/src/migration/canonical.ts')
const startupProgress = await loadTsModule('apps/mobile/src/bootstrap/startupProgress.ts')
const backupRestoreMod = await loadTsModule('apps/mobile/src/shell/adapters/legacyBackupRestoreNative.ts')

const makeSession = (index) => ({
  id: `s-${index}`,
  title: `Session ${index}`,
  createdAt: 1000 + index,
  updatedAt: 2000 + index,
  messages: [
    {
      id: `m-${index}-1`,
      role: 'user',
      parentId: null,
      selectedChildId: `m-${index}-2`,
      createdAt: 1001 + index,
      content: `Prompt ${index}`,
      files: [],
    },
    {
      id: `m-${index}-2`,
      role: 'assistant',
      parentId: `m-${index}-1`,
      createdAt: 1002 + index,
      status: 'done',
      blocks: [{ type: 'text', text: `Reply ${index}` }],
    },
  ],
})

test('verifyTargetReadBack streams 210 sessions in bounded chunks and reports attachment original progress', async () => {
  const totalSessions = 210
  const sessions = Array.from({ length: totalSessions }, (_, i) => makeSession(i))
  const byId = new Map(sessions.map((s) => [s.id, s]))

  const batchSizes = []
  const sessionProgress = []
  const originalProgress = []

  const origPayloads = Array.from({ length: 6 }, (_, i) => new TextEncoder().encode(`attachment-body-${i}`))
  const origDigests = await Promise.all(origPayloads.map((bytes) => webCryptoSha256(bytes)))
  const expectedOriginals = origPayloads.map((bytes, i) => ({
    id: `att-${i}`,
    sha256: origDigests[i],
    bytes: bytes.byteLength,
  }))

  const report = await verifyTargetReadBack({
    readBack: {
      loadSession: async (id) => byId.get(id),
      loadSessionsBatch: async (ids) => {
        batchSizes.push(ids.length)
        const map = new Map()
        for (const id of ids) {
          const hit = byId.get(id)
          if (hit !== undefined) {
            map.set(id, hit)
          }
        }
        return map
      },
      loadSessionSummaries: async () =>
        sessions.map((s) => ({
          id: s.id,
          title: s.title,
          createdAt: s.createdAt,
          updatedAt: s.updatedAt,
        })),
      loadFileBytes: async (id) => {
        const idx = Number(id.replace('att-', ''))
        return origPayloads[idx]
      },
    },
    checksum: { sha256: webCryptoSha256 },
    expected: {
      sessions,
      originals: expectedOriginals,
    },
    reuse: {
      onSessionProgress: (processed, total) => sessionProgress.push([processed, total]),
      onOriginalProgress: (processed, total) => originalProgress.push([processed, total]),
    },
  })

  assert.equal(report.ok, true)
  assert.ok(batchSizes.length >= 10, `210 sessions must be read in bounded chunks, got batches=${JSON.stringify(batchSizes)}`)
  assert.ok(Math.max(...batchSizes) <= 12, `max batch size must stay bounded <= 12, got ${Math.max(...batchSizes)}`)
  assert.deepEqual(sessionProgress[0], [1, totalSessions])
  assert.deepEqual(sessionProgress.at(-1), [totalSessions, totalSessions])
  for (let i = 1; i < sessionProgress.length; i += 1) {
    assert.ok(sessionProgress[i][0] > sessionProgress[i - 1][0], 'session progress must strictly advance')
  }
  assert.deepEqual(originalProgress[0], [0, expectedOriginals.length])
  assert.deepEqual(originalProgress.at(-1), [expectedOriginals.length, expectedOriginals.length])
})

test('verifyTargetReadBack preserves deterministic failure ordering with duplicate expected IDs', async () => {
  const s1 = makeSession(1)
  const s2 = makeSession(2)
  const tamperedS1 = { ...s1, title: 'Wrong Title' }
  let loadCount = 0

  const report = await verifyTargetReadBack({
    readBack: {
      loadSession: async (id) => {
        loadCount += 1
        if (id === 's-1') {
          return tamperedS1
        }
        if (id === 's-2') {
          return undefined
        }
        return undefined
      },
      loadFileBytes: async () => undefined,
    },
    checksum: { sha256: webCryptoSha256 },
    expected: {
      sessions: [s2, s1, s2],
    },
  })

  assert.equal(report.ok, false)
  assert.equal(loadCount, 2, 'each distinct session ID must only be read once')
  const presentCheck = report.checks.find((c) => c.id === 'readback-session-present')
  assert.equal(presentCheck?.ok, false)
  assert.match(presentCheck?.detail ?? '', /s-2, s-2/)
  const envelopeCheck = report.checks.find((c) => c.id === 'readback-session-envelope')
  assert.equal(envelopeCheck?.ok, false)
  assert.match(envelopeCheck?.detail ?? '', /s-1/)
})

test('StartupProgress keeps bar active at full sub-stage count and renders attachment readback progress', () => {
  const midSessions = startupProgress.advanceStartupProgress(startupProgress.initialStartupProgress, {
    phase: 'readback',
    processedItems: 104,
    totalItems: 208,
  })
  assert.equal(midSessions.active, false)
  assert.ok(midSessions.position > 0.82 && midSessions.position < 0.87)

  const doneSessions = startupProgress.advanceStartupProgress(midSessions, {
    phase: 'readback',
    processedItems: 208,
    totalItems: 208,
  })
  assert.equal(doneSessions.active, true, '208/208 sub-stage completion must keep shimmer active until next phase')
  assert.equal(doneSessions.position, 0.87)

  const midOriginals = startupProgress.advanceStartupProgress(doneSessions, {
    phase: 'readback',
    processedItems: 5,
    totalItems: 10,
    unit: 'originals',
  })
  assert.equal(midOriginals.active, false)
  assert.ok(midOriginals.position > doneSessions.position && midOriginals.position < 0.90)

  const doneOriginals = startupProgress.advanceStartupProgress(midOriginals, {
    phase: 'readback',
    processedItems: 10,
    totalItems: 10,
    unit: 'originals',
  })
  assert.equal(doneOriginals.active, true)
  assert.equal(doneOriginals.position, 0.90)

  const source = readFileSync(new URL('../../apps/mobile/src/presentation/rescue/StartupProgress.tsx', import.meta.url), 'utf8')
  const compiled = stripTypeScriptTypes(
    transformJsx(source.replace(/^import [^\r\n]+\r?\n/gm, '').replace('export const StartupProgress', 'const StartupProgress')).replace(/^.*\n/, ''),
  )
  const jsx = (type, props) => ({ type, props })
  const render = new Function('scope', `with (scope) { ${compiled}; return StartupProgress }`)({
    __jsx: jsx,
    __jsxs: jsx,
    View: 'View',
    Text: 'Text',
    StyleSheet: { create: (s) => s },
    startupProgressRatio: startupProgress.startupProgressRatio,
  })
  const [, originalsLabel] = render({ snapshot: midOriginals, reducedMotion: true }).props.children
  assert.equal(originalsLabel.props.children, '正在核对已迁移的附件文件（已核对 5 / 10 份）')
})

test('_layout switches to verifying and commits receipt before async sealed staging cleanup', () => {
  const layout = readFileSync(new URL('../../apps/mobile/app/_layout.tsx', import.meta.url), 'utf8')
  const verifyingIdx = layout.indexOf("reportProgress({ phase: 'verifying' })", layout.indexOf('migrateLegacySourceToMainOnNative'))
  const receiptIdx = layout.indexOf('commitVerifiedNativeMigrationReceipt(', verifyingIdx)
  const cleanIdx = layout.indexOf('sealedSource?.clean()', receiptIdx)
  assert.ok(verifyingIdx > 0 && receiptIdx > verifyingIdx && cleanIdx > receiptIdx, 'expected verifying -> commitVerifiedNativeMigrationReceipt -> sealedSource.clean()')
})

test('backup-publish-failed records deterministic cooldown to prevent repeated 12/12 restore loops', async () => {
  let stored = null
  const failedBackupStore = {
    read: async () => stored,
    write: async (v) => { stored = v },
    remove: async () => { stored = null },
  }
  const capturedAt = 1_760_000_000_000
  const nowMs = 1_760_000_050_000
  const restorer = backupRestoreMod.createNativeLegacyBackupRestore({
    directory: '/tmp/fake-sqlite',
    databaseName: 'jingluo-main.db',
    scopeId: 'device',
    failedBackupStore,
    buildId: '2.0.3·57',
    now: () => nowMs,
    native: {
      inspectBackupRestoreTarget: async () => 'absent',
      createBackupRestoreStage: async () => { throw new Error('EPERM') },
      publishBackupRestoreStage: async () => undefined,
      discardBackupRestoreStage: async () => undefined,
    },
  })
  const outcome = await restorer.restore({
    setId: 'b-1',
    backupTime: { epochMs: capturedAt },
    summary: { archiveSha256: 'a'.repeat(64), attachmentsSha256: null },
    counts: { sessions: 12 },
    source: {},
  })
  assert.deepEqual(outcome, { status: 'failed', reason: 'backup-publish-failed' })
  assert.notEqual(stored, null)
  assert.equal(await restorer.shouldAttemptAutoRestore(capturedAt), false)
})
