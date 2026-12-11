// [layer: unit | 依赖: 无（假 network） | 耗时: <5s]
// V1 收口：缺省档 `window-only` —— 压缩端点请求数为 0；显式 `epoch-compaction`（V2）同一调用照常调度。
//
// 钉的是四件事：
//   · 契约缺省档 = `window-only`，`readContextEnhancementMode()` 脏值回落且**不抛**；
//   · `createMobileCompactionDeps({})` 缺省 = `disabled` 端口；
//   · window-only 下就算给足了令牌与端点，`afterSettle` / `beforeSend` 也是 `skipped / port-disabled`，
//     压缩端点 0 请求；
//   · 传 `mode: 'epoch-compaction'` 后同一调用 `scheduled` / `compacted`（V2 资产没被删）。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve({
  stubs: {
    '@jingluo/infrastructure/providers/compaction':
      'packages/infrastructure/src/providers/compaction/index.ts',
  },
})

const COMPACTION = JSON.parse(
  readFileSync(new URL('../../config/endpoints.json', import.meta.url), 'utf8'),
).contextCompaction

const { createMobileCompactionDeps } = await loadTsModule('apps/mobile/src/shell/adapters/compactionDeps.ts')
const { readContextEnhancementMode, setContextEnhancementModeReader } = await loadTsModule(
  'apps/mobile/src/shell/adapters/contextMode.ts',
)
const { DEFAULT_CONTEXT_ENHANCEMENT_MODE } = await loadTsModule('packages/contracts/src/contextMode.ts')

const TURNS = [
  { turnId: 'm1', role: 'user', content: '第一章：进城' },
  { turnId: 'm2', role: 'assistant', content: '城门开着' },
]

const backendPayload = () => ({
  schemaVersion: 1,
  algorithmVersion: 'compact-v1.2',
  summary: {
    establishedFacts: ['主角是江南来的剑客'],
    timelineEvents: ['第一夜进城'],
    openThreads: [],
    referencedEntities: [],
    styleConstraints: [],
  },
  renderedBlock: '<compacted_history epoch="1">后端渲染</compacted_history>',
  metrics: { inputTokens: 100, outputTokens: 10, compressionRatio: 0.1 },
  billing: { charged: true, costCredits: 2, requestId: 'req_1' },
})

const makeTransport = () => {
  const calls = []
  return {
    calls,
    fetchJson: async (request, options) => {
      calls.push({ request, options })
      return { status: 200, headers: {}, data: backendPayload() }
    },
  }
}

/** 官方账户、令牌齐全、端点齐全：**唯一**缺的是模式。越过 90% 水位，两条轨道都该触发。 */
const depsOf = (transport, extra = {}) =>
  createMobileCompactionDeps({
    network: transport,
    endpoints: COMPACTION,
    modelSource: 'official',
    readAccessToken: () => 'jwt-official',
    clientVersion: '9.9.9-test',
    sleep: async () => undefined,
    ...extra,
  })

const slice = (ratio) => ({
  scopeId: 'scope-1',
  sessionId: 'sess-1',
  branchPathHash: 'hash-a',
  turns: TURNS,
  estimatedTokens: Math.round(1000 * ratio),
  maxTokens: 1000,
})

test('V1-1 契约缺省档与运行期读口都是 window-only', () => {
  assert.equal(DEFAULT_CONTEXT_ENHANCEMENT_MODE, 'window-only')
  setContextEnhancementModeReader(null)
  assert.equal(readContextEnhancementMode(), 'window-only')
})

test('V1-2 createMobileCompactionDeps({}) 缺省是 disabled', () => {
  const deps = createMobileCompactionDeps({})
  assert.equal(deps.kind, 'disabled')
})

test('V1-3 window-only：afterSettle / beforeSend 都 skipped(port-disabled)，压缩端点 0 请求', async () => {
  const transport = makeTransport()
  const deps = depsOf(transport)

  const background = await deps.afterSettle(slice(0.95))
  assert.equal(background.status, 'skipped')
  assert.equal(background.reason, 'port-disabled')

  const sync = await deps.beforeSend(slice(0.95))
  assert.equal(sync.kind, 'skipped')
  assert.equal(sync.reason, 'port-disabled')

  await deps.whenIdle()
  assert.equal(transport.calls.length, 0)
})

test('V1-4 显式 window-only 与缺省等价（同样 0 请求）', async () => {
  const transport = makeTransport()
  const deps = depsOf(transport, { mode: 'window-only' })
  assert.equal((await deps.afterSettle(slice(0.95))).reason, 'port-disabled')
  assert.equal((await deps.beforeSend(slice(0.95))).reason, 'port-disabled')
  await deps.whenIdle()
  assert.equal(transport.calls.length, 0)
})

test('V1-5 mode: epoch-compaction 后同一调用能 scheduled / compacted（V2 双轨仍在）', async () => {
  const transport = makeTransport()
  const deps = depsOf(transport, { mode: 'epoch-compaction' })

  const background = await deps.afterSettle(slice(0.95))
  assert.equal(background.status, 'scheduled')
  await deps.whenIdle()
  assert.ok(transport.calls.length >= 1, 'V2 下压缩端点应该被调用')

  const other = depsOf(makeTransport(), { mode: 'epoch-compaction' })
  const sync = await other.beforeSend(slice(0.95))
  assert.equal(sync.kind, 'compacted')
})

test('V1-6 readContextEnhancementMode：脏值回落 window-only 且不抛', () => {
  try {
    for (const dirty of ['', 'EPOCH-COMPACTION', 'on', 1, 0, true, {}, [], null, undefined]) {
      setContextEnhancementModeReader(() => dirty)
      assert.doesNotThrow(() => readContextEnhancementMode())
      assert.equal(readContextEnhancementMode(), 'window-only', `脏值 ${String(dirty)} 应回落`)
    }
    setContextEnhancementModeReader(() => {
      throw new Error('settings store down')
    })
    assert.doesNotThrow(() => readContextEnhancementMode())
    assert.equal(readContextEnhancementMode(), 'window-only')
    // 合法值照常生效（不是「永远返回缺省」）
    setContextEnhancementModeReader(() => 'epoch-compaction')
    assert.equal(readContextEnhancementMode(), 'epoch-compaction')
  } finally {
    setContextEnhancementModeReader(null)
  }
})
