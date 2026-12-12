// [layer: unit | pure Node, archive download / unzip / SQLite write fine-grained progress & UI frame yielding]
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { zipSync } from 'fflate'
import { SCOPE, createEnv, hd, sha256Hex } from './attach-import-harness.mjs'
import { createRoot, settle, unmount } from '../fixtures/domain06-07/mini-react.mjs'
import { fixtureUrl, inlineModule, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

const react = fixtureUrl('domain06-07/mini-react.mjs')
installTsResolve({
  stubs: {
    react,
    '../../shell/providers.js': inlineModule('export const useShellRuntime = () => globalThis.__importStageProgressTest.runtime'),
    'expo-document-picker': inlineModule('export const getDocumentAsync = async () => ({ canceled: true, assets: [] })'),
    'expo-sharing': inlineModule('export const isAvailableAsync = async () => false; export const shareAsync = async () => {}'),
    'expo/fetch': inlineModule('export const fetch = async () => { throw new Error("unexpected expo/fetch") }'),
    'expo-file-system': inlineModule(`
      export const File = class {}
      export const Directory = class {}
      export const Paths = { document: 'file:///unused-doc', cache: 'file:///unused-cache' }
    `),
    'react-native': inlineModule('export const Alert = { alert() {} }; export const Platform = { OS: "web" }'),
    '../data-protection/exportCacheNativeIo.js': inlineModule('export const removeImportCopy = async () => {}; export const createNativeExportCacheIo = () => { throw new Error("unexpected") }'),
  },
})

const { streamZipBounded, fetchZipBytesBounded } = await loadTsModule('apps/mobile/src/presentation/settings/dataManagementAdapter.ts')
const { unzipArchive, unzipArchiveSource } = await loadTsModule('apps/mobile/src/presentation/settings/archiveZip.ts')
const { runArchiveImport } = await loadTsModule('apps/mobile/src/presentation/settings/dataManagementRuntime.ts')
const { useDataManagement } = await loadTsModule('apps/mobile/src/presentation/settings/useDataManagement.ts')
const {
  ARCHIVE_FORMAT_VERSION,
  commitImport,
  encodeArchive,
  inspectArchive,
  planImport,
} = await loadTsModule('packages/core/src/history/index.ts')

const makeChunkedResponse = (chunks, totalHeader) => {
  let index = 0
  return {
    ok: true,
    status: 200,
    headers: new Headers(totalHeader === undefined ? {} : { 'content-length': String(totalHeader) }),
    body: new ReadableStream({
      pull(controller) {
        if (index < chunks.length) controller.enqueue(Uint8Array.from(chunks[index++]))
        else controller.close()
      },
    }),
  }
}

const makeOfficialV3ZipBytes = (sessionCount = 1, messageCount = 1, extraAttachmentBytes = null) => {
  const date = '2026-12-12T00:00:00Z'
  const files = {
    'manifest.json': new TextEncoder().encode(JSON.stringify({ export_format_version: 3 })),
  }
  const index = []
  for (let s = 0; s < sessionCount; s += 1) {
    const sid = `sess-${s}`
    const messages = []
    for (let m = 0; m < messageCount; m += 1) {
      const id = m + 1
      const isUser = m % 2 === 0
      const fragments = [{ type: isUser ? 'REQUEST' : 'RESPONSE', content: `Msg ${s}-${id}` }]
      if (s === 0 && m === 0 && extraAttachmentBytes !== null) {
        const exportPath = `chat_sessions/${sid}_files/sample.bin`
        files[exportPath] = [extraAttachmentBytes, { level: 0 }]
        fragments.push({
          type: 'FILE',
          files: [{
            id: 'att-sample',
            file_name: 'sample.bin',
            file_size: extraAttachmentBytes.byteLength,
            token_usage: 0,
            inserted_at: date,
            export_path: exportPath,
            is_image: false,
            width: null,
            height: null,
          }],
        })
      }
      messages.push({
        id,
        parent_id: m === 0 ? null : m,
        role: isUser ? 'USER' : 'ASSISTANT',
        status: 'FINISHED',
        thinking_enabled: false,
        search_enabled: false,
        accumulated_token_usage: 0,
        inserted_at: date,
        fragments,
      })
    }
    files[`chat_sessions/${sid}.json`] = new TextEncoder().encode(JSON.stringify({
      id: sid,
      title: `会话 ${s}`,
      inserted_at: date,
      updated_at: date,
      current_message_id: messageCount,
      messages,
    }))
    index.push({ id: sid, title: `会话 ${s}`, message_count: messageCount, inserted_at: date, updated_at: date })
  }
  files['chat_session_index.json'] = new TextEncoder().encode(JSON.stringify(index))
  return zipSync(files)
}

test('streamZipBounded and fetchZipBytesBounded emit intermediate byte progress when content-length is present', async () => {
  const streamedEvents = []
  await streamZipBounded('https://example.test/export.zip', {
    fetchResponse: async () => makeChunkedResponse([[1, 2], [3, 4, 5], [6]], 6),
    onChunk: () => {},
    onProgress: (p) => streamedEvents.push(p),
  })
  assert.deepEqual(streamedEvents, [
    { loaded: 0, total: 6 },
    { loaded: 2, total: 6 },
    { loaded: 5, total: 6 },
    { loaded: 6, total: 6 },
    { loaded: 6, total: 6 },
  ])

  const unknownEvents = []
  await fetchZipBytesBounded('https://example.test/export.zip', {
    fetchResponse: async () => makeChunkedResponse([[1, 2], [3, 4]]),
    onProgress: (p) => unknownEvents.push(p),
  })
  assert.deepEqual(unknownEvents[0], { loaded: 0, total: undefined })
  assert.deepEqual(unknownEvents[1], { loaded: 2, total: undefined })
  assert.deepEqual(unknownEvents.at(-1), { loaded: 4, total: 4 })
})

test('unzipArchiveSource and unzipArchive emit monotonic intermediate progress across chunks and entries', async () => {
  const payload = new Uint8Array(600 * 1024)
  for (let i = 0; i < payload.length; i += 1) payload[i] = i % 251
  const zipBytes = makeOfficialV3ZipBytes(2, 2, payload)

  const sourceEvents = []
  await unzipArchiveSource(
    {
      size: zipBytes.byteLength,
      readSlice: async (start, length) => zipBytes.subarray(start, start + length),
    },
    { onProgress: (p) => sourceEvents.push(p) },
  )
  assert.equal(sourceEvents[0].processed, 0)
  assert.equal(sourceEvents.at(-1).processed, sourceEvents.at(-1).total)
  assert.ok(sourceEvents.some((e) => e.processed > 0 && e.processed < e.total), 'unzipArchiveSource must emit intermediate progress')
  for (let i = 1; i < sourceEvents.length; i += 1) {
    assert.ok(sourceEvents[i].processed >= sourceEvents[i - 1].processed)
  }

  const memEvents = []
  await unzipArchive(zipBytes, { onProgress: (p) => memEvents.push(p) })
  assert.equal(memEvents[0].processed, 0)
  assert.equal(memEvents.at(-1).processed, memEvents.at(-1).total)
  assert.ok(memEvents.some((e) => e.processed > 0 && e.processed < e.total), 'unzipArchive must emit intermediate progress')
})

test('append emits fine-grained intermediate work progress for a single large session while keeping onSessionProcessed intact', async () => {
  const env = await createEnv()
  const attachmentBytes = Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8])
  const entries = await unzipArchive(makeOfficialV3ZipBytes(1, 6, attachmentBytes))
  const sessionEvents = []
  const workEvents = []
  const deps = hd.createMobileHistoryDeps({
    ...env.recovery,
    transactAppend: hd.createAppendImportTransaction({
      driver: env.driver,
      hash: sha256Hex,
      options: env.repoOptions,
      readScopeId: () => SCOPE,
    }),
  })
  const outcome = await runArchiveImport(
    {
      history: {
        inspect: inspectArchive,
        plan: planImport,
        commit: (input) => commitImport(input, deps.commit, deps.protection),
        append: deps.append,
      },
      sessions: { list: async () => [] },
    },
    entries,
    'skip',
    undefined,
    (processed, total) => sessionEvents.push([processed, total]),
    (processed, total) => workEvents.push([processed, total]),
  )
  assert.equal(outcome.added, 1)
  assert.equal(outcome.attachments, 1)
  assert.deepEqual(sessionEvents, [[0, 1], [1, 1]])
  assert.deepEqual(workEvents[0], [0, 7])
  assert.deepEqual(workEvents.at(-1), [7, 7])
  assert.ok(workEvents.some(([done, total]) => done > 0 && done < total), 'must emit intermediate steps before session finishes')
  for (let i = 1; i < workEvents.length; i += 1) {
    assert.ok(workEvents[i][0] >= workEvents[i - 1][0])
  }
})

test('commitImport (non-official ZIP) also emits intermediate attachment + session work progress', async () => {
  const env = await createEnv()
  const doc = {
    formatVersion: ARCHIVE_FORMAT_VERSION,
    requiredFeatures: [],
    sessions: [
      { id: 'std-1', title: 'S1', createdAt: 1, updatedAt: 1, rootMessageId: 'u1', messages: [
        { id: 'u1', role: 'user', parentId: null, createdAt: 1, content: 'hi', attachments: [
          { id: 'att-1', name: 'a.txt', mimeType: 'text/plain', size: 2, sha256: await sha256Hex(Uint8Array.of(9, 10)) },
        ] },
      ] },
      { id: 'std-2', title: 'S2', createdAt: 2, updatedAt: 2, rootMessageId: null, messages: [] },
    ],
  }
  const entries = encodeArchive(doc, new Map([['att-1', Uint8Array.of(9, 10)]]))
  const deps = hd.createMobileHistoryDeps({
    ...env.recovery,
    snapshotBeforeImport: async () => ({ verified: true }),
    transactAppend: hd.createAppendImportTransaction({
      driver: env.driver,
      hash: sha256Hex,
      options: env.repoOptions,
      readScopeId: () => SCOPE,
    }),
  })
  const workEvents = []
  await runArchiveImport(
    {
      history: {
        inspect: inspectArchive,
        plan: planImport,
        prepareImport: deps.prepareImport,
        commit: (input) => commitImport(input, deps.commit, deps.protection),
      },
      sessions: { list: async () => [] },
    },
    entries,
    'skip',
    undefined,
    undefined,
    (processed, total) => workEvents.push([processed, total]),
  )
  assert.deepEqual(workEvents, [[0, 3], [1, 3], [2, 3], [3, 3]])
})

test('useDataManagement drives download -> unzip -> validate -> write stage progress with intermediate percentages and clears on done', async (t) => {
  const env = await createEnv()
  const attachmentBytes = new Uint8Array(64 * 1024)
  attachmentBytes.fill(7)
  const zipBytes = makeOfficialV3ZipBytes(4, 6, attachmentBytes)
  const deps = hd.createMobileHistoryDeps({
    ...env.recovery,
    transactAppend: hd.createAppendImportTransaction({
      driver: env.driver,
      hash: sha256Hex,
      options: env.repoOptions,
      readScopeId: () => SCOPE,
    }),
  })

  globalThis.__importStageProgressTest = {
    runtime: {
      container: {
        features: {
          history: {
            export: async () => ({ entries: [] }),
            inspect: inspectArchive,
            plan: planImport,
            commit: (input) => commitImport(input, deps.commit, deps.protection),
            append: deps.append,
          },
          sessions: { list: async () => [] },
        },
      },
    },
  }

  const stageSnapshots = []
  const renderWaiters = []
  const waitForNextRender = () => new Promise((resolve) => renderWaiters.push(resolve))
  const frame = globalThis.requestAnimationFrame
  globalThis.requestAnimationFrame = queueMicrotask
  let stateData = null
  const root = createRoot(() => {
    stateData = useDataManagement({
      io: {
        pickZip: async () => null,
        saveZip: async () => ({ shared: true }),
        downloadZip: async (_url, _signal, onProgress) => {
          onProgress?.({ loaded: 0, total: zipBytes.byteLength })
          await waitForNextRender()
          onProgress?.({ loaded: Math.floor(zipBytes.byteLength / 2), total: zipBytes.byteLength })
          await waitForNextRender()
          onProgress?.({ loaded: zipBytes.byteLength, total: zipBytes.byteLength })
          return zipBytes
        },
      },
    })
    stageSnapshots.push({
      stage: stateData.importStage,
      stageProgress: stateData.importStageProgress,
      writeProgress: stateData.importWriteProgress,
    })
    while (renderWaiters.length > 0) {
      renderWaiters.shift()?.()
    }
    return null
  }, {})

  t.after(() => {
    unmount(root)
    globalThis.requestAnimationFrame = frame
    delete globalThis.__importStageProgressTest
  })

  await settle(root)
  stageSnapshots.length = 0
  stateData.importFromLink('https://example.test/deepseek-export.zip')
  await settle(root)

  const percentsFor = (stage) =>
    stageSnapshots
      .filter((s) => s.stage === stage && s.stageProgress !== null && s.stageProgress !== undefined && s.stageProgress.total > 0)
      .map((s) => Math.floor((s.stageProgress.processed * 100) / s.stageProgress.total))

  const downloadPercents = percentsFor('download')
  const unzipPercents = percentsFor('unzip')
  const writePercents = percentsFor('write')
  assert.ok(downloadPercents.some((p) => p > 0 && p < 100), `expected intermediate download %, got ${JSON.stringify(downloadPercents)}`)
  assert.ok(unzipPercents.some((p) => p > 0 && p < 100), `expected intermediate unzip %, got ${JSON.stringify(unzipPercents)}`)
  assert.ok(writePercents.some((p) => p > 0 && p < 100), `expected intermediate write %, got ${JSON.stringify(writePercents)}`)
  assert.equal(stateData.importStage, null)
  assert.equal(stateData.importStageProgress, null)
  assert.match(stateData.status?.text ?? '', /^100% · 导入完成/)

  const screen = readFileSync(new URL('../../apps/mobile/src/presentation/settings/SettingsScreen.tsx', import.meta.url), 'utf8')
  assert.match(screen, /data\.importStage === 'download' \|\| data\.importStage === 'unzip'/)
  assert.match(screen, /Math\.min\(99,/)
})
