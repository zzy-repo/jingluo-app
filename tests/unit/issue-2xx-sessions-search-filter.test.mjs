// [layer: unit | dependencies: none | no build, browser, network or Android]
//
// SES-02（P2）· 搜索命中要落到列表上：`visibleSummaries` 按命中顺序收敛，界面只读它
// SES-04（P2）· 搜索竞态：旧查询的结果不许覆盖新查询；输入侧带防抖
//
// 背景（audit/domains/04-sessions.md 的 SES-02/03/04）：命中 id 只用来显示「命中 N 条」，
// 列表仍是全量；`setQuery` 无 token 保护，后到的旧结果会盖住新结果。
//
// 断言组（每组带负向对照）：
//   [1] 有命中时 visibleSummaries = 命中 id 顺序，且不含未命中
//   [2] 清空查询 / 不做搜索时 visibleSummaries = 全量（排序后）
//   [3] 慢查询后返回：state.search 与 visibleSummaries 仍是新查询的结论
//   [4] 源码钉子：输入侧有防抖常量
//
// 跑法：
//   node tests/run-layer.mjs unit --case tests/unit/issue-2xx-sessions-search-filter.test.mjs --no-record
//   node --import ./tests/helpers/injected.mjs --test tests/unit/issue-2xx-sessions-search-filter.test.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { installEndpointsGlobals, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
installEndpointsGlobals()

const presentation = await loadTsModule('apps/mobile/src/presentation/sessions/index.ts')

const REPO = fileURLToPath(new URL('../../', import.meta.url))
const NOW = Date.UTC(2026, 11, 2, 4, 0)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const makeFixture = (overrides = {}) => {
  const summaries = [
    { id: 's-a', title: '熊猫', createdAt: NOW - 1000, updatedAt: NOW - 1000 },
    { id: 's-b', title: '长颈鹿', createdAt: NOW - 2000, updatedAt: NOW - 2000 },
    { id: 's-c', title: '企鹅', createdAt: NOW - 3000, updatedAt: NOW - 3000 },
  ]
  const ports = {
    store: {
      loadSessionSummaries: async () => summaries.map((summary) => ({ ...summary })),
      loadSession: async (id) => {
        const found = summaries.find((summary) => summary.id === id)
        return found === undefined ? undefined : { ...found, messages: [] }
      },
      saveSession: async () => {},
      renameSession: async () => {},
      pinSession: async () => {},
      deleteSession: async () => {},
    },
    clock: { now: () => NOW },
    translate: (key) => key,
    search: {
      async search(query) {
        if (query === 'slow') {
          await sleep(30)
          return ['s-c']
        }
        return ['s-b']
      },
    },
    ...overrides,
  }
  return { summaries, ports }
}

test('SES-02 [1] 搜索命中：visibleSummaries 按命中顺序收敛，未命中的不在里面', async () => {
  const { ports } = makeFixture()
  const screen = presentation.createSessionsScreen(ports)
  await screen.refresh()

  const outcome = await screen.setQuery('长颈鹿')
  assert.equal(outcome.ok, true, `搜索应当成功：${JSON.stringify(outcome)}`)

  const state = screen.getState()
  assert.equal(state.search.kind, 'ok', '搜索应当落到 ok 态')
  assert.deepEqual(
    state.visibleSummaries.map((summary) => summary.id),
    ['s-b'],
    `列表必须按命中收敛（否则搜索结果无处可去）：${state.visibleSummaries.map((s) => s.id).join(',')}`
  )
})

test('SES-02 [2] 清空查询：visibleSummaries 回到全量（且保持列表排序）', async () => {
  const { ports } = makeFixture()
  const screen = presentation.createSessionsScreen(ports)
  await screen.refresh()

  await screen.setQuery('长颈鹿')
  assert.deepEqual(screen.getState().visibleSummaries.map((summary) => summary.id), ['s-b'])

  await screen.setQuery('   ')
  const cleared = screen.getState()
  assert.equal(cleared.search.kind, 'idle', '纯空格等于没搜（不查库）')
  assert.deepEqual(
    cleared.visibleSummaries.map((summary) => summary.id),
    ['s-a', 's-b', 's-c'],
    `清空查询后列表要回到全量并保持 updatedAt 倒序：${cleared.visibleSummaries.map((s) => s.id).join(',')}`
  )
})

test('SES-04 [3] 搜索竞态：慢查询后返回不许覆盖新查询的结论', async () => {
  const { ports } = makeFixture()
  const screen = presentation.createSessionsScreen(ports)
  await screen.refresh()

  const slow = screen.setQuery('slow')
  const fast = screen.setQuery('fast')
  await Promise.all([slow, fast])

  const state = screen.getState()
  assert.equal(state.query, 'fast', '查询串以最后一次输入为准')
  assert.equal(state.search.kind, 'ok')
  assert.equal(state.search.query, 'fast', `搜索结论必须属于最后一次输入：${state.search.query}`)
  assert.deepEqual(
    state.visibleSummaries.map((summary) => summary.id),
    ['s-b'],
    `列表必须是新查询的命中：${state.visibleSummaries.map((s) => s.id).join(',')}`
  )
})

test('SES-03 [4] 源码钉子：输入侧有防抖', () => {
  const source = readFileSync(path.join(REPO, 'apps/mobile/app/(screen)/sessions.tsx'), 'utf8')

  assert.ok(
    source.includes('SESSION_SEARCH_DEBOUNCE_MS'),
    '搜索输入必须有防抖（逐字符触发会把每次按键都变成一次全库扫盘）'
  )
})
