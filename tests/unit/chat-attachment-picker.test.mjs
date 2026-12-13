// [layer: unit | dependencies: none | no browser, network or user media]
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fixtureUrl, inlineModule, installTsResolve, loadTsModule, nativeHostStub } from '../helpers/dom-env.mjs'
import { createRoot, settle, unmount } from '../fixtures/domain06-07/mini-react.mjs'

const react = fixtureUrl('domain06-07/mini-react.mjs')
const picker = inlineModule(`export let calls = [], result;
  export function reset(next) { calls = []; result = next }
  export async function getDocumentAsync(options) {
    calls.push(options)
    if (result instanceof Error) throw result
    return result
  }`)
installTsResolve({
  stubs: {
    'react-native': inlineModule(`export * from ${JSON.stringify(nativeHostStub())}; export const View='view', Text='text', Modal='modal', FlatList='list', Pressable='pressable'`),
    'react-native-safe-area-context': inlineModule(`export const SafeAreaView='safe-area'`),
    'expo-document-picker': picker,
    '@jingluo/ui-native': inlineModule(`export const AppText='text', FileCard='file-card', GlassSurface='glass-surface', CHAT_TOOL_IDS={}, IconButton='button', IconCloseFill14='icon', IconWarningOutline16='icon', fileCardDescription=()=>'', isDomHost=()=>false, shadowStyle=()=>({}), useGlassModalBackdropEffect=()=>{}, useUiTheme=()=>'classic', pickTokens=()=>({space:{},control:{},color:{},type:{},shadow:{},glass:{surface:{},radius:{}}}), useTokens=pickTokens`),
  },
  onResolve: (specifier, { parentURL }) =>
    /\/(?:AttachmentTray|AttachmentLibrary)\.tsx$/u.test(parentURL ?? '') && (specifier === 'react' || specifier === 'react/jsx-runtime')
      ? react : undefined,
})
const sdk = await import(picker)
const { AttachmentTray } = await loadTsModule('apps/mobile/src/presentation/chat/AttachmentTray.tsx')
const doc = { uri: 'fixture://test', name: 'sample.txt', mimeType: 'text/plain', size: 8 }
const image = { ...doc, name: 'sample.PNG', mimeType: 'application/octet-stream' }
const photo = { uri: 'file:///cache/photo.png', name: 'photo.png', mimeType: 'image/png', size: 1234 }

async function mountTray(t, pickImage, attachmentLibrary, pickImages) {
  const existing = { attachmentId: 'old', kind: 'document', name: 'old.txt' }
  const pickerRef = { current: null }
  const changes = [], parsed = [], errors = []
  const root = createRoot(AttachmentTray, {
    providerKind: 'third-party', drafts: [existing], pickerRef,
    ...(pickImage === undefined ? {} : { pickImage }),
    ...(pickImages === undefined ? {} : { pickImages }),
    ...(attachmentLibrary === undefined ? {} : { attachmentLibrary }),
    onDraftsChange: (next) => changes.push(next),
    onPickError: (reason) => errors.push(reason),
    parseDocument: async (file, id) => { parsed.push({ file, id }); return { text: 'fixture' } },
  })
  t.after(() => unmount(root))
  await settle(root)
  return { root, changes, parsed, errors, existing, async pick(filter) {
    pickerRef.current(filter)
    await settle(root)
  } }
}

for (const [filter, asset, kind] of [['image/*', image, 'image'], ['*/*', image, 'image'], [undefined, doc, 'document']]) {
  test(`pickerRef(${filter}) passes the filter to Expo and appends one ${kind} draft`, async (t) => {
    sdk.reset({ canceled: false, assets: [asset] })
    const tray = await mountTray(t)
    await tray.pick(filter)
    assert.deepEqual(sdk.calls, [{ type: filter ?? '*/*', copyToCacheDirectory: true, multiple: true, base64: false }])
    assert.equal(tray.changes.length, 1)
    assert.equal(tray.changes[0].length, 2)
    const [old, added] = tray.changes[0]
    assert.equal(old, tray.existing)
    assert.equal(added.kind, kind)
    assert.equal(added.name, asset.name)
    assert.deepEqual(tray.parsed, [{ file: asset, id: added.attachmentId }])
    assert.deepEqual(tray.errors, [])
  })
}

test('album uses injected photo metadata, but the file entry still calls Expo', async (t) => {
  sdk.reset({ canceled: false, assets: [doc] })
  let photoCalls = 0
  const tray = await mountTray(t, async () => { photoCalls += 1; return photo })
  await tray.pick('image/*')
  assert.equal(photoCalls, 1)
  assert.deepEqual(sdk.calls, [])
  assert.equal(tray.changes.length, 1)
  assert.equal(tray.changes[0][0], tray.existing)
  assert.equal(tray.changes[0][1].kind, 'image')
  assert.deepEqual(tray.parsed, [{ file: photo, id: tray.changes[0][1].attachmentId }])

  await tray.pick()
  assert.equal(photoCalls, 1)
  assert.deepEqual(sdk.calls, [{ type: '*/*', copyToCacheDirectory: true, multiple: true, base64: false }])
  assert.equal(tray.changes[1][1].kind, 'document')
  assert.deepEqual(tray.errors, [])
})

for (const [name, response] of [
  ['cancel', { canceled: true, assets: null }],
  ['empty result', { canceled: false, assets: [] }],
  ['non-image result', { canceled: false, assets: [doc] }],
]) {
  test(`document picker ${name} leaves existing drafts alone and never parses`, async (t) => {
    sdk.reset(response)
    const tray = await mountTray(t)
    await tray.pick('image/*')
    assert.equal(sdk.calls.length, 1)
    assert.deepEqual(tray.changes, [])
    assert.deepEqual(tray.parsed, [])
    assert.deepEqual(tray.errors, [])
  })
}

test('native photo cancellation does not fall back to the document picker', async (t) => {
  sdk.reset({ canceled: false, assets: [doc] })
  const tray = await mountTray(t, async () => null)
  await tray.pick('image/*')
  assert.deepEqual(sdk.calls, [])
  assert.deepEqual(tray.changes, [])
  assert.deepEqual(tray.parsed, [])
  assert.deepEqual(tray.errors, [])
})

for (const [code, reason] of [['PHOTO_PICKER_TOO_LARGE', 'too-large'], ['PHOTO_PICKER_READ_FAILED', 'failed']]) {
  test(`native photo rejection ${code} reports ${reason} and allows retry`, async (t) => {
    sdk.reset({ canceled: false, assets: [doc] })
    let first = true
    const tray = await mountTray(t, async () => {
      if (first) {
        first = false
        throw Object.assign(new Error('private picker details'), { code })
      }
      return photo
    })
    await tray.pick('image/*')
    assert.deepEqual(sdk.calls, [])
    assert.deepEqual(tray.changes, [])
    assert.deepEqual(tray.parsed, [])
    assert.deepEqual(tray.errors, [reason])
    await tray.pick('image/*')
    assert.equal(tray.changes.length, 1)
    assert.deepEqual(tray.parsed, [{ file: photo, id: tray.changes[0][1].attachmentId }])
  })
}

test('Expo rejection is reported without adding a draft', async (t) => {
  sdk.reset(new Error('private picker details'))
  const tray = await mountTray(t)
  await tray.pick()
  assert.equal(sdk.calls.length, 1)
  assert.deepEqual(tray.changes, [])
  assert.deepEqual(tray.parsed, [])
  assert.deepEqual(tray.errors, ['failed'])
})

test('Android file choice opens the system picker immediately', async (t) => {
  sdk.reset({ canceled: false, assets: [doc] })
  let libraryCalls = 0
  const tray = await mountTray(t, undefined, {
    async access() { libraryCalls += 1; return 'granted' },
    async list() { libraryCalls += 1; return [] },
    async select() { libraryCalls += 1; return doc },
  })
  await tray.pick()
  assert.equal(libraryCalls, 0)
  assert.deepEqual(sdk.calls, [{ type: '*/*', copyToCacheDirectory: true, multiple: true, base64: false }])
  assert.equal(tray.changes.length, 1)
  assert.deepEqual(tray.parsed, [{ file: doc, id: tray.changes[0][1].attachmentId }])
})

test('Android photo choice uses the injected system photo picker and parses the picked image once', async (t) => {
  let photoCalls = 0
  sdk.reset({ canceled: true })
  const tray = await mountTray(t, async () => { photoCalls += 1; return photo })
  await tray.pick('image/*')
  assert.equal(photoCalls, 1)
  assert.deepEqual(sdk.calls, [])
  assert.equal(tray.changes.length, 1)
  assert.equal(tray.changes[0][1].kind, 'image')
  assert.deepEqual(tray.parsed, [{ file: photo, id: tray.changes[0][1].attachmentId }])
  assert.deepEqual(tray.errors, [])
})

test('multi-select native photo picker appends all selected photos in one batch and parses sequentially', async (t) => {
  const photos = [
    { uri: 'file:///cache/p1.png', name: 'p1.png', mimeType: 'image/png', size: 1001 },
    { uri: 'file:///cache/p2.jpg', name: 'p2.jpg', mimeType: 'image/jpeg', size: 2002 },
    { uri: 'file:///cache/p3.webp', name: 'p3.webp', mimeType: 'image/webp', size: 3003 },
  ]
  let multiCalls = 0
  const tray = await mountTray(t, undefined, undefined, async () => {
    multiCalls += 1
    return photos
  })
  await tray.pick('image/*')
  assert.equal(multiCalls, 1)
  assert.deepEqual(sdk.calls, [])
  assert.equal(tray.changes.length, 1, '多图选择应一次性原子写入草稿列表，避免旧闭包互相覆盖')
  assert.equal(tray.changes[0].length, 4)
  assert.equal(tray.changes[0][0], tray.existing)
  assert.deepEqual(
    tray.changes[0].slice(1).map((d) => ({ name: d.name, kind: d.kind })),
    [
      { name: 'p1.png', kind: 'image' },
      { name: 'p2.jpg', kind: 'image' },
      { name: 'p3.webp', kind: 'image' },
    ],
  )
  assert.equal(tray.parsed.length, 3)
  assert.deepEqual(tray.parsed.map((p) => p.file.name), ['p1.png', 'p2.jpg', 'p3.webp'])
  assert.deepEqual(tray.errors, [])
})

test('multi-select system DocumentPicker(image/*) filters non-image intruders and appends all valid images', async (t) => {
  const imgA = { uri: 'blob:1', name: 'a.jpg', mimeType: 'image/jpeg', size: 512 }
  const imgB = { uri: 'blob:2', name: 'b.png', mimeType: 'image/png', size: 640 }
  sdk.reset({ canceled: false, assets: [imgA, doc, imgB] })
  const tray = await mountTray(t)
  await tray.pick('image/*')
  assert.deepEqual(sdk.calls, [{ type: 'image/*', copyToCacheDirectory: true, multiple: true, base64: false }])
  assert.equal(tray.changes.length, 1)
  assert.equal(tray.changes[0].length, 3)
  assert.deepEqual(tray.changes[0].slice(1).map((d) => d.name), ['a.jpg', 'b.png'])
  assert.equal(tray.parsed.length, 2)
})

test('multi-select system DocumentPicker(*/*) appends multiple documents and mixed images in one atomic batch and parses all sequentially', async (t) => {
  const docA = { uri: 'file:///cache/a.md', name: 'a.md', mimeType: 'text/markdown', size: 120 }
  const docB = { uri: 'file:///cache/b.txt', name: 'b.txt', mimeType: 'text/plain', size: 240 }
  const imgC = { uri: 'file:///cache/c.png', name: 'c.png', mimeType: 'image/png', size: 512 }
  sdk.reset({ canceled: false, assets: [docA, docB, imgC] })
  const tray = await mountTray(t)
  await tray.pick()
  assert.deepEqual(sdk.calls, [{ type: '*/*', copyToCacheDirectory: true, multiple: true, base64: false }])
  assert.equal(tray.changes.length, 1, '多文件选择应一次性原子追加到草稿列表，避免闭包互相覆盖只剩最后一个文件')
  assert.equal(tray.changes[0].length, 4)
  assert.equal(tray.changes[0][0], tray.existing)
  assert.deepEqual(
    tray.changes[0].slice(1).map((d) => ({ name: d.name, kind: d.kind })),
    [
      { name: 'a.md', kind: 'document' },
      { name: 'b.txt', kind: 'document' },
      { name: 'c.png', kind: 'image' },
    ],
  )
  assert.equal(tray.parsed.length, 3)
  assert.deepEqual(tray.parsed.map((p) => p.file.name), ['a.md', 'b.txt', 'c.png'])
  assert.deepEqual(tray.errors, [])
})
