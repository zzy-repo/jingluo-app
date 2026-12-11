import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { fixtureUrl, inlineModule, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'
import { createRoot, settle, unmount } from '../fixtures/domain06-07/mini-react.mjs'

const react = fixtureUrl('domain06-07/mini-react.mjs')
installTsResolve({ stubs: {
  react,
  '../../shell/providers.js': inlineModule('export const useShellRuntime = () => globalThis.__zipModeTest.runtime'),
  './archiveZip.js': inlineModule('export const unzipArchive = async ([kind]) => [{ kind }]; export const zipArchive = async () => new Uint8Array()'),
  './dataManagementAdapter.js': inlineModule('export const createExpoDataManagementIo = () => { throw Error("Inject IO") }'),
  './dataManagementRuntime.js': inlineModule(`
    export const isOfficialHistoryArchive = ([entry]) => entry.kind === 1
    export const describeArchiveError = String, describeHistoryLinkImportError = String, exportFileName = String
    export const runArchiveExport = async () => { throw Error('Unexpected export') }
    export const runArchiveImport = async (ports, entries, mode, beforeWrite, onSessionProcessed) => {
      await beforeWrite()
      if (entries[0].kind === 1) onSessionProcessed?.(1, 1)
      await globalThis.__zipModeTest.write(entries[0].kind, mode)
      return { added: 1, skipped: 0, merged: 0, replaced: 0, attachments: 0 }
    }
  `),
} })
const { useDataManagement } = await loadTsModule('apps/mobile/src/presentation/settings/useDataManagement.ts')

const mountImport = async (t) => {
  const state = { stages: [], writes: [], picks: 0, downloads: 0, kind: 0 }
  const noop = () => {}
  globalThis.__zipModeTest = {
    runtime: { container: { features: {
      history: { export: noop, inspect: noop, plan: noop, commit: noop },
      sessions: { list: async () => [] },
    } } },
    write: (...args) => state.writes.push(args),
  }
  const frame = globalThis.requestAnimationFrame
  globalThis.requestAnimationFrame = queueMicrotask
  const io = {
    pickZip: async () => { state.picks++; return Uint8Array.of(state.kind) },
    downloadZip: async () => { state.downloads++; return Uint8Array.of(state.kind) },
  }
  const root = createRoot(() => {
    state.data = useDataManagement({ io })
    state.stages.push(state.data.importStage)
    return null
  }, {})
  t.after(() => {
    unmount(root)
    globalThis.requestAnimationFrame = frame
    delete globalThis.__zipModeTest
  })
  await settle(root)
  return { state, render: () => settle(root) }
}

const source = (name) => readFileSync(new URL(`../../apps/mobile/src/presentation/settings/${name}`, import.meta.url), 'utf8')

test('ZIP mode choice is rendered by the shared settings modal instead of a platform Alert', () => {
  assert.doesNotMatch(source('dataManagementAdapter.ts'), /Alert\.alert|chooseImportMode/)
  const screen = source('SettingsScreen.tsx')
  assert.match(screen, /<ArchiveImportModeDialog\b[^>]+onSelect=\{data.selectImportMode\}/)
  assert.match(screen, /\['merge', 'skip', 'replace'\]/)
  assert.match(screen, /onRequestClose=\{\(\) => \{\s*if \(data.importStage === 'chooseMode'\) data.selectImportMode\(null\)/)
  assert.match(screen, /onAccessibilityEscape=\{cancel\}/)
  assert.match(screen, /'importModeCancel'[^\n]+onPress=\{cancel\}/)
})

test('legacy ZIP stays locked while choosing; cancel allows retry and each mode writes once', async (t) => {
  const { state, render } = await mountImport(t)
  state.data.importFromFile()
  await render()
  assert.equal(state.data.importStage, 'chooseMode')
  assert.equal(state.data.busy, true)
  state.data.importFromFile()
  state.data.importFromLink('https://example.test/test.zip')
  state.data.exportAll()
  assert.deepEqual([state.picks, state.downloads, state.writes.length], [1, 0, 0])

  state.data.selectImportMode(null)
  state.data.selectImportMode('replace')
  await render()
  assert.equal(state.data.busy, false)
  assert.equal(state.data.importStage, null)
  assert.equal(state.data.status, null)
  assert.deepEqual(state.writes, [])

  for (const mode of ['merge', 'skip', 'replace']) {
    state.data.importFromLink('https://example.test/test.zip')
    await render()
    assert.equal(state.data.importStage, 'chooseMode')
    state.data.selectImportMode(mode)
    state.data.selectImportMode(null)
    await render()
    assert.equal(state.data.busy, false)
    assert.equal(state.data.status.tone, 'ok')
  }
  assert.deepEqual(state.writes, [[0, 'merge'], [0, 'skip'], [0, 'replace']])
})

test('official ZIP never reports 100% before the pending commit settles', async (t) => {
  const { state, render } = await mountImport(t)
  let failCommit
  globalThis.__zipModeTest.write = () => new Promise((_, reject) => { failCommit = reject })
  state.kind = 1
  state.data.importFromFile()
  await render()
  assert.equal(state.data.importStage, 'write')
  assert.deepEqual(state.data.importWriteProgress, { processed: 1, total: 1 })
  assert.doesNotMatch(state.data.status?.text ?? '', /100%/)
  failCommit(new Error('synthetic commit failure'))
  await render()
  assert.equal(state.data.importStage, null)
  assert.equal(state.data.status.tone, 'error')
  assert.doesNotMatch(state.data.status.text, /100%/)
  globalThis.__zipModeTest.write = async () => {}
  state.data.importFromFile()
  await render()
  assert.match(state.data.status.text, /^100%/)
})

test('official ZIP starts writing without waiting for a mode and releases the operation lock', async (t) => {
  const { state, render } = await mountImport(t)
  state.kind = 1
  state.data.importFromFile()
  await render()
  assert.ok(!state.stages.includes('chooseMode'))
  assert.deepEqual(state.writes, [[1, 'skip']])
  assert.equal(state.data.busy, false)
  assert.equal(state.data.status.tone, 'ok')
})
