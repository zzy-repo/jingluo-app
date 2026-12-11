// [layer: unit | dependencies: none | no build, browser, network or Android]
//
// SES-01（P1）· /sessions 整屏删除：删除前必须停掉在飞的一轮、收尾写入不许把它写回来、连点两次只一条墓碑
// SES-06（P3）· 置顶改走单字段 `pinSession`，不再整条 `saveSession` 覆盖写
//
// 背景（audit/domains/04-sessions.md 的 SES-01）：整屏删除只经 `SessionStorePort.deleteSession`，
// 既不停该会话在飞的一轮，也不管那一轮收尾时的落盘 —— 收尾写入会把已删会话再写回库里（删了复活）。
// 修法：删除序列变成「停轮 → 墓碑 → 删 → 复查重删（有界）→ 回收」，并把同一 id 的并发删除并成一次。
//
// 断言组（每组带负向对照）：
//   [1] 顺序：先 stop 再墓碑再 delete（回滚成「先删后停」必须红）
//   [2] 连点两次（并发同一 id）：只写一条墓碑、只删一次
//   [3] 收尾写入把会话写回来：有界复查把它再删掉，最终库里没有它
//   [4] 置顶走单字段 `pinSession`，不调用 `saveSession`
//
// 跑法：
//   node tests/run-layer.mjs unit --case tests/unit/issue-2xx-sessions-delete-abort.test.mjs --no-record
//   node --import ./tests/helpers/injected.mjs --test tests/unit/issue-2xx-sessions-delete-abort.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installEndpointsGlobals, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
installEndpointsGlobals()

const presentation = await loadTsModule('apps/mobile/src/presentation/sessions/index.ts')

const NOW = Date.UTC(2026, 11, 2, 4, 0)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const makeFixture = (overrides = {}) => {
  const sessions = new Map([
    ['s-1', { id: 's-1', title: '正在回答', createdAt: NOW - 1000, updatedAt: NOW - 1000, messages: [] }],
    ['s-2', { id: 's-2', title: '另一个', createdAt: NOW - 2000, updatedAt: NOW - 2000, messages: [] }],
  ])
  const log = { order: [], tombstones: [] }
  const store = {
    async loadSessionSummaries() {
      return [...sessions.values()].map(({ id, title, createdAt, updatedAt, pinnedAt }) => ({
        id,
        title,
        createdAt,
        updatedAt,
        ...(pinnedAt === undefined ? {} : { pinnedAt }),
      }))
    },
    async loadSession(id) {
      return sessions.get(id)
    },
    async saveSession(session) {
      log.order.push(`save:${session.id}`)
      sessions.set(session.id, session)
    },
    async renameSession(id) {
      log.order.push(`rename:${id}`)
    },
    async deleteSession(id) {
      log.order.push(`delete:${id}`)
      sessions.delete(id)
    },
    async pinSession(id, pinnedAt) {
      log.order.push(`storePin:${id}`)
      const current = sessions.get(id)
      if (current === undefined) {
        return
      }
      const next = { ...current }
      if (pinnedAt === undefined) {
        delete next.pinnedAt
      } else {
        next.pinnedAt = pinnedAt
      }
      sessions.set(id, next)
    },
  }
  const ports = {
    store,
    clock: { now: () => NOW },
    translate: (key) => key,
    scope: { currentScopeId: async () => 'acct-1' },
    tombstones: {
      async append(tombstones) {
        log.order.push('tombstone')
        log.tombstones.push(...tombstones)
        return tombstones
      },
    },
    attachmentRefs: { refsOf: async () => ({ fileIds: [], assetIds: [] }) },
    attachments: { reclaim: async () => ({ removedFiles: [], removedAssets: [] }) },
    roundStop: {
      async stop(sessionId) {
        log.order.push(`stop:${sessionId}`)
      },
    },
    pinSession: async (id, pinnedAt) => {
      log.order.push(`pin:${id}:${pinnedAt === undefined ? 'none' : 'set'}`)
      await store.pinSession(id, pinnedAt)
    },
    ...overrides,
  }
  return { sessions, log, ports }
}

test('SES-01 [1] 删流式中的会话：先 stop → 再墓碑 → 再 delete', async () => {
  const { log, ports } = makeFixture()
  const screen = presentation.createSessionsScreen(ports)
  await screen.refresh()

  const outcome = await screen.removeSession('s-1')
  assert.equal(outcome.ok, true, `删除应当成功：${JSON.stringify(outcome)}`)

  const stopAt = log.order.indexOf('stop:s-1')
  const tombAt = log.order.indexOf('tombstone')
  const deleteAt = log.order.indexOf('delete:s-1')
  assert.ok(stopAt >= 0, `删除前必须先停掉在飞的一轮：${log.order.join(' > ')}`)
  assert.ok(tombAt >= 0 && deleteAt >= 0, `墓碑与删除都要发生：${log.order.join(' > ')}`)
  assert.ok(stopAt < tombAt, `停轮必须早于写墓碑（否则收尾落盘会复活会话）：${log.order.join(' > ')}`)
  assert.ok(tombAt < deleteAt, `墓碑必须早于删除：${log.order.join(' > ')}`)
})

test('SES-01 [2] 连点两次（并发同一 id）：只一条墓碑、只删一次', async () => {
  const { log, ports } = makeFixture()
  // 删除本身慢一点，把两次点击的时间窗拉开
  const sessions = new Map([['s-1', { id: 's-1', title: 't', createdAt: NOW, updatedAt: NOW, messages: [] }]])
  ports.store.loadSessionSummaries = async () => [{ id: 's-1', title: 't', createdAt: NOW, updatedAt: NOW }]
  ports.store.loadSession = async (id) => sessions.get(id)
  ports.store.deleteSession = async (id) => {
    log.order.push(`delete:${id}`)
    await sleep(20)
    sessions.delete(id)
  }

  const screen = presentation.createSessionsScreen(ports)
  await screen.refresh()

  const [first, second] = await Promise.all([screen.removeSession('s-1'), screen.removeSession('s-1')])
  assert.equal(first.ok, true, `第一次删除应当成功：${JSON.stringify(first)}`)
  assert.equal(
    second.ok,
    true,
    `并发的第二次应当复用同一次删除（不是「已删过所以报错」）：${JSON.stringify(second)}`
  )
  assert.equal(log.tombstones.length, 1, `同一会话只能有一条墓碑：${log.tombstones.length}`)
  assert.equal(
    log.order.filter((entry) => entry === 'delete:s-1').length,
    1,
    `同一会话只该删一次：${log.order.join(' > ')}`
  )
})

test('SES-01 [3] 收尾写入把会话写回来：有界复查把它再删掉', async () => {
  const sessions = new Map([['s-1', { id: 's-1', title: 't', createdAt: NOW, updatedAt: NOW, messages: [] }]])
  const log = { order: [], tombstones: [] }
  let rewriteArmed = true
  const ports = {
    store: {
      async loadSessionSummaries() {
        return [...sessions.values()].map(({ id, title, createdAt, updatedAt }) => ({ id, title, createdAt, updatedAt }))
      },
      async loadSession(id) {
        return sessions.get(id)
      },
      async saveSession(session) {
        sessions.set(session.id, session)
      },
      async renameSession() {},
      async pinSession() {},
      async deleteSession(id) {
        log.order.push(`delete:${id}`)
        sessions.delete(id)
        // 模拟「那一轮的收尾落盘」：删除之后又把会话写回来一次
        if (rewriteArmed) {
          rewriteArmed = false
          await sleep(10)
          sessions.set(id, { id, title: 't', createdAt: NOW, updatedAt: NOW, messages: [] })
        }
      },
    },
    clock: { now: () => NOW },
    translate: (key) => key,
    scope: { currentScopeId: async () => 'acct-1' },
    tombstones: {
      async append(tombstones) {
        log.order.push('tombstone')
        log.tombstones.push(...tombstones)
        return tombstones
      },
    },
    attachmentRefs: { refsOf: async () => ({ fileIds: [], assetIds: [] }) },
    attachments: { reclaim: async () => ({ removedFiles: [], removedAssets: [] }) },
    roundStop: { async stop() {} },
  }

  const screen = presentation.createSessionsScreen(ports)
  await screen.refresh()
  const outcome = await screen.removeSession('s-1')
  assert.equal(outcome.ok, true, `删除应当成功：${JSON.stringify(outcome)}`)
  assert.equal(sessions.has('s-1'), false, `收尾写入不允许让会话复活，库里必须没有它：${[...sessions.keys()].join(',')}`)
  assert.equal(log.tombstones.length, 1, '复查重删不允许多写墓碑')
})

test('SES-06 [4] 置顶走单字段 pinSession，不做整条 saveSession 覆盖写', async () => {
  const { log, ports } = makeFixture()
  const screen = presentation.createSessionsScreen(ports)
  await screen.refresh()

  const pinned = await screen.togglePin('s-2')
  assert.equal(pinned.ok, true, `置顶应当成功：${JSON.stringify(pinned)}`)
  assert.ok(
    log.order.some((entry) => entry === 'pin:s-2:set'),
    `置顶必须走单字段写端口：${log.order.join(' > ')}`
  )
  assert.equal(
    log.order.some((entry) => entry === 'save:s-2'),
    false,
    `置顶不许整条覆盖写（会盖掉并发追加的消息）：${log.order.join(' > ')}`
  )

  const unpinned = await screen.togglePin('s-2')
  assert.equal(unpinned.ok, true, `取消置顶应当成功：${JSON.stringify(unpinned)}`)
  assert.ok(
    log.order.some((entry) => entry === 'pin:s-2:none'),
    `取消置顶必须把 pinnedAt 删掉（缺键即未置顶）：${log.order.join(' > ')}`
  )
})
