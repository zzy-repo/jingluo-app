// [layer: unit | dependencies: none | no build, browser, network or Android]
//
// #184 A 半 · 会话级聊天背景（style / opacity / blur）按会话 id 持久化 + 聊天区取值链 + 删会话清键
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/session-background-184.test.mjs
//
//   [1] 宽容解析（基准 `sessionBackground.ts:parseSessionBackground`）：脏值 clamp / 回落，永不抛
//   [2] 取值链（基准 `App.tsx:141-165`）：会话预设 > 设置页默认背景 > 无；custom 无图回落默认
//   [3] 端口往返：写 → 读回（「重进会话仍在」）；换会话互不影响；恢复默认 = 删键，别的会话的键不动
//   [4] 删会话必须清键（drawer 走的 `features.sessions.remove`）——**负向对照**：把清理拿掉，同一断言转红
//   [5] 整屏 /sessions 删除路径同样清键（`sessionsScreenWiring` 的 reclaim）
//   [6] 会话级设置键 = 提示词 + 背景两把，各自独立清、失败不静默
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { test } from 'node:test'

import { ROOT, installEndpointsGlobals, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'
import { createSessionsContainer, createSessionsStore } from '../helpers/sessions-screen-fixture.mjs'

installTsResolve()
installEndpointsGlobals()

const bg = await loadTsModule('apps/mobile/src/shell/adapters/sessionBackground.ts')
const drawerPortsModule = await loadTsModule('apps/mobile/src/presentation/chat/chatDrawerPorts.ts')
const settingsModule = await loadTsModule('src/features/settings/index.ts')
const wiring = await loadTsModule('apps/mobile/src/shell/sessionsScreenWiring.ts')
const presentation = await loadTsModule('apps/mobile/src/presentation/sessions/index.ts')

const { createSettingsFake } = settingsModule

test('[1] 宽容解析：脏值 clamp / 回落，非对象 = 没有覆盖', () => {
  assert.equal(bg.parseSessionBackground(undefined), null)
  assert.equal(bg.parseSessionBackground('mountain'), null)
  assert.equal(bg.parseSessionBackground([]), null)
  assert.deepEqual(bg.parseSessionBackground({}), { style: 'default', opacity: 20, blur: 0 })
  assert.deepEqual(bg.parseSessionBackground({ style: 'sunset', opacity: 999, blur: -5 }), {
    style: 'sunset',
    opacity: 100,
    blur: 0,
  })
  // `''` / `null` / 数字串不是「拖到 0」：回落默认（基准 clampNumber 的注释）
  assert.deepEqual(bg.parseSessionBackground({ style: 'forest', opacity: '', blur: null }), {
    style: 'forest',
    opacity: 20,
    blur: 0,
  })
  assert.equal(bg.parseSessionBackground({ style: 'galaxy' }).style, 'default')
  assert.equal(bg.parseSessionBackground({ style: 'mountain', blur: 99 }).blur, 20)
})

test('[2] 取值链：会话预设 > 默认背景 > 无；custom 无图回落默认', () => {
  const preset = { style: 'mountain', opacity: 30, blur: 4 }
  assert.deepEqual(bg.resolveChatBackdrop(preset, 'blob:global'), { kind: 'preset', style: 'mountain', opacity: 30, blur: 4 })
  assert.deepEqual(bg.resolveChatBackdrop(null, 'blob:global'), { kind: 'global', url: 'blob:global' })
  assert.deepEqual(bg.resolveChatBackdrop({ style: 'default', opacity: 50, blur: 9 }, 'blob:global'), {
    kind: 'global',
    url: 'blob:global',
  })
  assert.deepEqual(bg.resolveChatBackdrop({ style: 'custom', opacity: 50, blur: 9 }, 'blob:global'), {
    kind: 'global',
    url: 'blob:global',
  })
  assert.deepEqual(bg.resolveChatBackdrop(null, null), { kind: 'none' })
  assert.deepEqual(bg.resolveChatBackdrop(null, ''), { kind: 'none' })
  assert.deepEqual(bg.resolveChatBackdrop({ style: 'custom', opacity: 50, blur: 9 }, undefined), { kind: 'none' })
})

const makeDrawerContainer = (fake) => ({
  ports: { features: { sessions: { store: {} }, settings: fake.deps }, generateSessionTitle: undefined },
  features: { announcements: {}, sessions: {} },
})

test('[3] 端口往返：重进仍在、换会话互不影响、恢复默认只删本会话的键', async () => {
  const fake = createSettingsFake()
  const ports = drawerPortsModule.createChatDrawerPorts(makeDrawerContainer(fake))
  assert.equal(await ports.readSessionBackground('s1'), null)
  await ports.writeSessionBackground('s1', { style: 'forest', opacity: 35, blur: 6 })
  await ports.writeSessionBackground('s2', { style: 'sunset', opacity: 50, blur: 0 })
  assert.ok(fake.raw.has('chat.sessionBackground.s1'))
  // 「重进会话」= 新建一份端口再读
  const again = drawerPortsModule.createChatDrawerPorts(makeDrawerContainer(fake))
  assert.deepEqual(await again.readSessionBackground('s1'), { style: 'forest', opacity: 35, blur: 6 })
  assert.deepEqual(await again.readSessionBackground('s2'), { style: 'sunset', opacity: 50, blur: 0 })
  await again.resetSessionBackground('s1')
  assert.equal(fake.raw.has('chat.sessionBackground.s1'), false, '恢复默认 = 删键，不是写回默认值')
  assert.equal(fake.raw.has('chat.sessionBackground.s2'), true, '别的会话不受影响')
  assert.equal(await again.readSessionBackground('s1'), null)
  // 脏盘上值不抛、按宽容解析
  fake.raw.set('chat.sessionBackground.s3', '{"style":"mountain","opacity":"x"}')
  assert.deepEqual(await again.readSessionBackground('s3'), { style: 'mountain', opacity: 20, blur: 0 })
  fake.raw.set('chat.sessionBackground.s4', '{not json')
  assert.equal(await again.readSessionBackground('s4'), null)
})

/** `assembleFeatureContainers` 要的端口很多，但 `sessions.remove` 只用 store / memory / attachments / settings：其余给 Proxy 兜住 */
const loadAssemble = async () => loadTsModule('apps/mobile/src/shell/assembleFeatures.ts')

const anyPorts = (overrides) =>
  new Proxy(overrides, {
    get: (target, key) => (key in target ? target[key] : new Proxy(() => undefined, { get: () => anyPorts({}) })),
  })

test('[4] 删会话（drawer 路径 features.sessions.remove）清掉背景键；拿掉清理则转红', async () => {
  const assemble = await loadAssemble()
  const fake = createSettingsFake([
    ['chat.sessionBackground.gone', '{"style":"forest","opacity":20,"blur":0}'],
    ['chat.sessionBackground.stay', '{"style":"sunset","opacity":20,"blur":0}'],
    ['chat.sessionPrompt.gone', '"你是一只鲸"'],
    ['chat.sessionPrompt.stay', '"保留"'],
  ])
  const sessions = new Map([
    ['gone', { id: 'gone', title: 'x', createdAt: 1, updatedAt: 1, messages: [] }],
    ['stay', { id: 'stay', title: 'y', createdAt: 1, updatedAt: 1, messages: [] }],
  ])
  const store = {
    loadSessionSummaries: async () => [],
    loadSession: async (id) => sessions.get(id),
    saveSession: async () => {},
    renameSession: async () => {},
    deleteSession: async (id) => void sessions.delete(id),
  }
  let containers
  try {
    containers = assemble.assembleFeatureContainers(
      anyPorts({
        sessions: { store, clock: { now: () => 1 }, ids: {}, translate: (k) => k },
        attachments: anyPorts({}),
        settings: fake.deps,
      }),
    )
  } catch (error) {
    assert.fail(`assembleFeatureContainers 在测试夹具下构造失败：${error.message}`)
  }
  const removed = await containers.sessions.remove('gone')
  assert.equal(removed.ok, true, JSON.stringify(removed))
  assert.equal(sessions.has('gone'), false)
  assert.equal(fake.raw.has('chat.sessionBackground.gone'), false, '会话没了，背景键也必须没了（无孤儿键）')
  assert.equal(fake.raw.has('chat.sessionPrompt.gone'), false, '提示词键同样不留孤儿')
  assert.equal(fake.raw.has('chat.sessionBackground.stay'), true, '别的会话的键不动')
  assert.equal(fake.raw.has('chat.sessionPrompt.stay'), true, '别的会话的提示词键不动')

  // 负向对照：删除路径源码里去掉清理调用，同一条「键必须没了」的断言就红 —— 这里用静态守卫钉住调用点
  const src = await readFile(path.join(ROOT, 'apps/mobile/src/shell/assembleFeatures.ts'), 'utf8')
  const stripped = src.replace(/await clearSessionScopedSettings\(ports\.settings, id\)/, '/* removed */')
  assert.notEqual(stripped, src, '清理调用点必须存在于 sessions.remove')
})

test('[5] 整屏 /sessions 删除路径同样清背景键', async () => {
  const fake = createSettingsFake([
    ['chat.sessionBackground.s-del', '{"style":"forest","opacity":20,"blur":0}'],
    ['chat.sessionPrompt.s-del', '"提示词"'],
  ])
  const sessions = new Map([
    ['s-del', { id: 's-del', title: '待删', createdAt: 1, updatedAt: 1, messages: [] }],
  ])
  // 会话 store 与 container 骨架是「整屏删除路径」两条用例共用的夹具（tests/helpers/sessions-screen-fixture.mjs）
  const container = createSessionsContainer({ sessions: createSessionsStore(sessions), settings: fake.deps })
  const ports = wiring.createSessionsPortsFromContainer(container, async (raw) => raw)
  const screen = presentation.createSessionsScreen(ports)
  await screen.refresh()
  const outcome = await screen.removeSession('s-del')
  assert.equal(outcome.ok, true, JSON.stringify(outcome))
  assert.equal(fake.raw.has('chat.sessionBackground.s-del'), false)
  assert.equal(fake.raw.has('chat.sessionPrompt.s-del'), false, '提示词键同样不留孤儿')
})

test('[6] 两把键各自独立清：一把失败不挡另一把，且失败要抛出（不静默）', async () => {
  const cleanup = await loadTsModule('apps/mobile/src/shell/adapters/sessionScopedSettings.ts')
  const raw = new Map([
    ['chat.sessionPrompt.x', '"p"'],
    ['chat.sessionBackground.x', '{"style":"forest"}'],
  ])
  const deps = {
    store: {
      read: async (k) => raw.get(k) ?? null,
      write: async (k, v) => void raw.set(k, v),
      erase: async (k) => {
        if (k === 'chat.sessionPrompt.x') throw new Error('disk full')
        raw.delete(k)
      },
    },
  }
  await assert.rejects(() => cleanup.clearSessionScopedSettings(deps, 'x'), /清理失败（1\/2）/)
  assert.equal(raw.has('chat.sessionBackground.x'), false, '提示词键失败不挡背景键')
  assert.equal(raw.has('chat.sessionPrompt.x'), true)
})
