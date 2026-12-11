// [layer: unit | dependencies: none | no build, browser, network or Android]
//
// #184 B 半 · 会话自定义背景图：压缩口径 / 存取 / 恢复默认与删会话无孤儿文件 / 缺图降级
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/session-background-184-image.test.mjs
//
//   [1] 压缩：最长边 ≤1600px、JPEG 0.85（4000x2000 → 1600x800；小图不放大）
//   [2] 写 → 读回；换会话互不影响；恢复默认 = 删键 + 删图（别的会话不动）
//   [3] 删会话（drawer 路径）清图——负向对照：把图清理摘掉，同一断言转红
//   [4] 整屏 /sessions 删除路径同样清图
//   [5] 缺图降级：custom 无图 → 全局默认 / none；读后端抛错 → null 不抛；有图 → custom 层
//   [6] 无存储后端（原生）：写入如实抛错，读回 null，清理不抛
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installEndpointsGlobals, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'
import { createSessionsContainer, createSessionsStore } from '../helpers/sessions-screen-fixture.mjs'

installTsResolve()
installEndpointsGlobals()

const bg = await loadTsModule('apps/mobile/src/shell/adapters/sessionBackground.ts')
const cleanup = await loadTsModule('apps/mobile/src/shell/adapters/sessionScopedSettings.ts')
const drawerPortsModule = await loadTsModule('apps/mobile/src/presentation/chat/chatDrawerPorts.ts')
const settingsModule = await loadTsModule('src/features/settings/index.ts')
const wiring = await loadTsModule('apps/mobile/src/shell/sessionsScreenWiring.ts')
const presentation = await loadTsModule('apps/mobile/src/presentation/sessions/index.ts')
const assets = await loadTsModule('src/services/chat/appAssets.ts')
const { createSettingsFake } = settingsModule

/** 内存图片后端（等价「沙盒目录」）：files 就是盘上的文件集合 */
const makeBackend = () => {
  const files = new Map()
  return {
    files,
    put: async (key, blob) => void files.set(key, blob),
    uriOf: async (key) => (files.has(key) ? `blob:${key}` : null),
    delete: async (key) => void files.delete(key),
  }
}
const blob = (n = 3) => ({ size: n })

test('[1] 压缩：最长边 ≤1600、JPEG 0.85', async () => {
  const saved = { createImageBitmap: globalThis.createImageBitmap, document: globalThis.document }
  const seen = []
  try {
    for (const [w, h] of [[4000, 2000], [1000, 500], [900, 3200]]) {
      globalThis.createImageBitmap = async () => ({ width: w, height: h, close() {} })
      globalThis.document = {
        createElement: () => {
          const canvas = {
            width: 0,
            height: 0,
            getContext: () => ({ drawImage() {} }),
            toBlob: (cb, type, quality) => {
              seen.push({ w: canvas.width, h: canvas.height, type, quality })
              cb({ size: 1 })
            },
          }
          return canvas
        },
      }
      await assets.compressChatBackground({})
    }
  } finally {
    globalThis.createImageBitmap = saved.createImageBitmap
    globalThis.document = saved.document
  }
  assert.deepEqual(seen[0], { w: 1600, h: 800, type: 'image/jpeg', quality: 0.85 })
  assert.deepEqual(seen[1], { w: 1000, h: 500, type: 'image/jpeg', quality: 0.85 }, '小图不放大')
  assert.deepEqual(seen[2], { w: 450, h: 1600, type: 'image/jpeg', quality: 0.85 })
  for (const s of seen) assert.ok(Math.max(s.w, s.h) <= 1600)
})

test('[2] 写→读回；换会话互不影响；恢复默认删键+删图', async () => {
  const backend = makeBackend()
  bg.setSessionBackgroundImageBackend(backend)
  try {
    const fake = createSettingsFake()
    const ports = drawerPortsModule.createChatDrawerPorts({
      ports: { features: { sessions: { store: {} }, settings: fake.deps } },
      features: { announcements: {}, sessions: {} },
    })
    await ports.writeSessionBackgroundImage('s1', blob())
    await ports.writeSessionBackground('s1', { style: 'custom', opacity: 40, blur: 2 })
    await ports.writeSessionBackgroundImage('s2', blob())
    await ports.writeSessionBackground('s2', { style: 'custom', opacity: 10, blur: 0 })
    assert.equal(await ports.readSessionBackgroundImage('s1'), 'blob:chat-session-bg.s1')
    assert.deepEqual(await ports.readSessionBackground('s1'), { style: 'custom', opacity: 40, blur: 2 })
    await ports.resetSessionBackground('s1')
    assert.equal(backend.files.has('chat-session-bg.s1'), false, '恢复默认 = 图文件也没了')
    assert.equal(fake.raw.has('chat.sessionBackground.s1'), false)
    assert.equal(backend.files.has('chat-session-bg.s2'), true, '别的会话的图不动')
    assert.equal(fake.raw.has('chat.sessionBackground.s2'), true)
    assert.equal(await ports.readSessionBackgroundImage('s1'), null)
  } finally {
    bg.setSessionBackgroundImageBackend(undefined)
  }
})

const assembleRemove = async (fake, ids) => {
  const assemble = await loadTsModule('apps/mobile/src/shell/assembleFeatures.ts')
  const sessions = new Map(ids.map((id) => [id, { id, title: id, createdAt: 1, updatedAt: 1, messages: [] }]))
  const store = {
    loadSessionSummaries: async () => [],
    loadSession: async (id) => sessions.get(id),
    saveSession: async () => {},
    renameSession: async () => {},
    deleteSession: async (id) => void sessions.delete(id),
  }
  const anyPorts = (o) =>
    new Proxy(o, { get: (t, k) => (k in t ? t[k] : new Proxy(() => undefined, { get: () => anyPorts({}) })) })
  return assemble.assembleFeatureContainers(
    anyPorts({
      sessions: { store, clock: { now: () => 1 }, ids: {}, translate: (k) => k },
      attachments: anyPorts({}),
      settings: fake.deps,
    }),
  )
}

test('[3] 删会话清图：删前有、删后无；别的会话不动；摘掉图清理则转红', async () => {
  const backend = makeBackend()
  bg.setSessionBackgroundImageBackend(backend)
  try {
    const seed = ['gone', 'stay'].map((id) => [`chat.sessionBackground.${id}`, '{"style":"custom","opacity":20,"blur":0}'])
    const fake = createSettingsFake(seed)
    backend.files.set('chat-session-bg.gone', blob())
    backend.files.set('chat-session-bg.stay', blob())
    // 删前：键与图都在
    assert.ok(fake.raw.has('chat.sessionBackground.gone') && backend.files.has('chat-session-bg.gone'))
    const containers = await assembleRemove(fake, ['gone', 'stay'])
    assert.equal((await containers.sessions.remove('gone')).ok, true)
    assert.equal(fake.raw.has('chat.sessionBackground.gone'), false)
    assert.equal(backend.files.has('chat-session-bg.gone'), false, '会话没了，图文件也必须没了（无孤儿文件）')
    assert.equal(backend.files.has('chat-session-bg.stay'), true)
    assert.equal(fake.raw.has('chat.sessionBackground.stay'), true)

    // 负向对照：只清键不清图的旧实现 → 孤儿文件残留（断言会红）
    backend.files.set('chat-session-bg.old', blob())
    const legacyFake = createSettingsFake([['chat.sessionBackground.old', '{"style":"custom"}']])
    const { restoreDefault } = settingsModule
    await restoreDefault(legacyFake.deps, bg.sessionBackgroundSpec('old'))
    assert.equal(legacyFake.raw.has('chat.sessionBackground.old'), false)
    assert.equal(backend.files.has('chat-session-bg.old'), true, '负向对照：不清图 → 孤儿文件残留，上面「删后无」断言会转红')
  } finally {
    bg.setSessionBackgroundImageBackend(undefined)
  }
})

test('[4] 整屏 /sessions 删除路径同样清图', async () => {
  const backend = makeBackend()
  bg.setSessionBackgroundImageBackend(backend)
  try {
    const fake = createSettingsFake([['chat.sessionBackground.s-del', '{"style":"custom","opacity":20,"blur":0}']])
    backend.files.set('chat-session-bg.s-del', blob())
    const sessions = new Map([['s-del', { id: 's-del', title: '待删', createdAt: 1, updatedAt: 1, messages: [] }]])
    // 会话 store 与 container 骨架是「整屏删除路径」两条用例共用的夹具（tests/helpers/sessions-screen-fixture.mjs）
    const container = createSessionsContainer({ sessions: createSessionsStore(sessions), settings: fake.deps })
    const screen = presentation.createSessionsScreen(wiring.createSessionsPortsFromContainer(container, async (raw) => raw))
    await screen.refresh()
    assert.equal((await screen.removeSession('s-del')).ok, true)
    assert.equal(fake.raw.has('chat.sessionBackground.s-del'), false)
    assert.equal(backend.files.has('chat-session-bg.s-del'), false)
  } finally {
    bg.setSessionBackgroundImageBackend(undefined)
  }
})

test('[5] 缺图降级：不崩、不空白', async () => {
  const custom = { style: 'custom', opacity: 30, blur: 5 }
  assert.deepEqual(bg.resolveChatBackdrop(custom, 'blob:g', 'blob:img'), { kind: 'custom', url: 'blob:img', opacity: 30, blur: 5 })
  assert.deepEqual(bg.resolveChatBackdrop(custom, 'blob:g', null), { kind: 'global', url: 'blob:g' }, '缺图 → 全局默认')
  assert.deepEqual(bg.resolveChatBackdrop(custom, null, null), { kind: 'none' }, '缺图且无全局 → 不画（不崩）')
  assert.deepEqual(bg.resolveChatBackdrop(custom, 'blob:g', ''), { kind: 'global', url: 'blob:g' })
  // 设置键还在、文件被删 / 后端读抛错：读回 null，不抛
  const backend = makeBackend()
  bg.setSessionBackgroundImageBackend(backend)
  try {
    assert.equal(await bg.readSessionBackgroundImageUri('nofile'), null)
    bg.setSessionBackgroundImageBackend({ ...backend, uriOf: async () => { throw new Error('io') } })
    assert.equal(await bg.readSessionBackgroundImageUri('x'), null)
  } finally {
    bg.setSessionBackgroundImageBackend(undefined)
  }
})

test('[6] 无存储后端（原生）：写入如实抛错，读回 null，清理不抛', async () => {
  bg.setSessionBackgroundImageBackend(null)
  try {
    await assert.rejects(() => bg.writeSessionBackgroundImage('s', blob()), /没有会话背景图的存储后端/)
    assert.equal(await bg.readSessionBackgroundImageUri('s'), null)
    const fake = createSettingsFake([['chat.sessionBackground.s', '{"style":"forest"}']])
    await cleanup.clearSessionScopedSettings(fake.deps, 's')
    assert.equal(fake.raw.has('chat.sessionBackground.s'), false)
  } finally {
    bg.setSessionBackgroundImageBackend(undefined)
  }
})
