// [layer: unit | dependencies: none | no build, browser, network or Android]
//
// #159 · /sessions 整屏「删除会话」的 `tombstones` 端口装配
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/sessions-tombstone-wiring-159.test.mjs
//
// 根因：删除区块要求端口 `store/clock/scope/tombstones/attachmentRefs/attachments`
// （`useSessionsScreen.ts:81`），壳装配（`sessionsScreenWiring.ts`）一直不接 `tombstones`，
// 于是 Web 构建也显示「该功能暂不可用：删除会话」。修法：宿主有 IndexedDB 才接真写端
// （`tombstoneStore.recordTombstones`），没有（原生）仍不接。
//
// 断言组（每组带负向对照）：
//   [1] 有 IndexedDB 宿主 → 删除区块 wired，真删：会话没了、墓碑先于删除写入且带 session 对象
//   [2] 没有 IndexedDB（原生）→ 不挂 tombstones，删除区块仍 wired:false（不冒充）
//   [3] 墓碑写失败 → 会话**不删**（先墓碑后删除的顺序；回滚这条顺序必须红）
//   [4] 删除不存在的会话 id → 明确拒绝，不写墓碑、不静默成功
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { createNodeSqliteDriver } from '../helpers/node-sqlite-driver.mjs'
import { installEndpointsGlobals, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
installEndpointsGlobals()

const wiring = await loadTsModule('apps/mobile/src/shell/sessionsScreenWiring.ts')
const writerModule = await loadTsModule('apps/mobile/src/shell/adapters/webTombstoneWriter.ts')
const presentation = await loadTsModule('apps/mobile/src/presentation/sessions/index.ts')

const NOW = Date.UTC(2026, 11, 1, 4, 0)

const makeFixture = () => {
  const sessions = new Map([
    ['s-del', { id: 's-del', title: '待删', createdAt: NOW - 1000, updatedAt: NOW - 1000, messages: [] }],
    ['s-keep', { id: 's-keep', title: '保留', createdAt: NOW - 2000, updatedAt: NOW - 2000, messages: [] }],
  ])
  const log = { order: [], tombstones: [] }
  const store = {
    async loadSessionSummaries() {
      return [...sessions.values()].map(({ id, title, createdAt, updatedAt }) => ({ id, title, createdAt, updatedAt }))
    },
    async loadSession(id) {
      return sessions.get(id)
    },
    async saveSession(s) {
      sessions.set(s.id, s)
    },
    async renameSession() {},
    async deleteSession(id) {
      log.order.push(`delete:${id}`)
      sessions.delete(id)
    },
  }
  const container = {
    ports: {
      clock: { now: () => NOW },
      features: {
        sessions: { store, translate: (key) => `[${key}]` },
        attachments: { refs: { readAll: async () => [] } },
        settings: { store: { read: async () => null, write: async () => {}, erase: async () => {} } },
      },
    },
    features: {
      accounts: { service: { getSnapshot: () => ({ identity: { accountId: 'acct-1' } }) } },
      attachments: { release: async () => ({ collected: [] }) },
      dataProtection: { backup: async () => ({ ok: true }) },
    },
  }
  return { sessions, log, container }
}

test('会话分组使用注入的翻译，搜索只拼接助手正文', async () => {
  const { container, sessions } = makeFixture()
  sessions.get('s-keep').messages.push({
    role: 'assistant',
    blocks: [
      { type: 'text', text: 're' },
      { type: 'thinking', thinking: 'hidden' },
      { type: 'text', text: 'ply' },
    ],
  })
  const ports = wiring.createSessionsPortsFromContainer(container, null)

  assert.equal(ports.translate('sessionHistoryTimelineLabelToday'), '[sessionHistoryTimelineLabelToday]')
  assert.deepEqual(await ports.search.search(' REPLY '), ['s-keep'])
  assert.deepEqual(await ports.search.search('hidden'), [])
})

const writerFor = (log, { fail = false } = {}) =>
  writerModule.resolveTombstoneWriter({ indexedDB: {} }, async () => async (raw) => {
    log.order.push('tombstone')
    if (fail) {
      throw new Error('idb write failed')
    }
    log.tombstones.push(...raw)
    return raw
  })

test('[1] 有 IndexedDB 的宿主：删除区块已接线，真删且墓碑先于删除', async () => {
  const { sessions, log, container } = makeFixture()
  const ports = wiring.createSessionsPortsFromContainer(container, writerFor(log))
  assert.ok(ports.tombstones, '宿主有 IndexedDB 时必须挂 tombstones')
  const screen = presentation.createSessionsScreen(ports)
  assert.equal(screen.getState().blocks.delete.wired, true, `缺：${screen.getState().blocks.delete.missing}`)
  await screen.refresh()
  const outcome = await screen.removeSession('s-del')
  assert.equal(outcome.ok, true, JSON.stringify(outcome))
  assert.equal(sessions.has('s-del'), false)
  assert.equal(sessions.has('s-keep'), true, '别的会话不受影响')
  assert.deepEqual(log.order, ['tombstone', 'delete:s-del'])
  assert.equal(log.tombstones.length, 1)
  assert.match(JSON.stringify(log.tombstones[0]), /session:s-del|s-del/)
  assert.equal(screen.getState().summaries.some((x) => x.id === 's-del'), false, '列表已刷新')
})

test('[2] 没有 IndexedDB（原生）：不挂 tombstones，删除区块仍如实未接线', async () => {
  const { container } = makeFixture()
  assert.equal(writerModule.resolveTombstoneWriter({}), null)
  assert.equal(writerModule.resolveTombstoneWriter({ indexedDB: null }), null)
  const ports = wiring.createSessionsPortsFromContainer(container, null)
  assert.equal('tombstones' in ports, false)
  const screen = presentation.createSessionsScreen(ports)
  const block = screen.getState().blocks.delete
  assert.equal(block.wired, false)
  assert.ok(block.missing.includes('tombstones'))
  const outcome = await screen.removeSession('s-del')
  assert.equal(outcome.ok, false)
  assert.equal(outcome.code, 'unwired')
})

test('[2a] SQLite writer enables native deletion and the recovery reader sees both tombstones', async (t) => {
  const { createMobileTombstoneStore, createScopedTombstoneReadPort, SHELL_DEVICE_SCOPE_ID } =
    await loadTsModule('apps/mobile/src/shell/deletionTombstoneWiring.ts')
  const driver = createNodeSqliteDriver()
  t.after(() => driver.close())
  const ports = { driver, now: () => NOW }
  const writer = createMobileTombstoneStore(ports)
  const { container, sessions } = makeFixture()
  sessions.set('imported', { id: 'imported', title: 'Historical import', createdAt: 1, updatedAt: 1, messages: [] })
  container.ports.features.sessions.writeDeletionTombstones = writer.appendRaw
  const screen = presentation.createSessionsScreen(wiring.createSessionsPortsFromContainer(container))
  await screen.refresh()
  assert.equal(screen.getState().blocks.delete.wired, true)
  for (const id of ['s-del', 'imported']) {
    assert.equal((await screen.removeSession(id)).ok, true)
    assert.equal(sessions.has(id), false)
  }
  const reader = createScopedTombstoneReadPort({
    backend: createMobileTombstoneStore(ports),
    readScopeId: () => SHELL_DEVICE_SCOPE_ID,
  })
  assert.deepEqual(await reader.listDeletedSessionIds(), new Set(['s-del', 'imported']))
  assert.equal(sessions.has('s-keep'), true)
})

test('[3] 墓碑写失败 → 会话不删（不是「删了但没墓碑」）', async () => {
  const { sessions, log, container } = makeFixture()
  const ports = wiring.createSessionsPortsFromContainer(container, writerFor(log, { fail: true }))
  const screen = presentation.createSessionsScreen(ports)
  await screen.refresh()
  const outcome = await screen.removeSession('s-del')
  assert.equal(outcome.ok, false)
  assert.equal(outcome.code, 'failed')
  assert.equal(sessions.has('s-del'), true, '写不下墓碑就不许删')
  assert.deepEqual(log.order, ['tombstone'])
})

test('[4] 删除不存在的会话：明确拒绝，不写墓碑', async () => {
  const { sessions, log, container } = makeFixture()
  const ports = wiring.createSessionsPortsFromContainer(container, writerFor(log))
  const screen = presentation.createSessionsScreen(ports)
  await screen.refresh()
  const outcome = await screen.removeSession('no-such-id')
  assert.equal(outcome.ok, false)
  assert.equal(outcome.code, 'rejected')
  assert.deepEqual(log.order, [])
  assert.equal(sessions.size, 2)
})
