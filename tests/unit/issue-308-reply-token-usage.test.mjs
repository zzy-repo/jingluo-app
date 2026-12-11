import assert from 'node:assert/strict'
import test from 'node:test'
import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
const screenModel = await loadTsModule('apps/mobile/src/presentation/chat/chatScreenModel.ts')
const viewModel = await loadTsModule('apps/mobile/src/presentation/chat/chatViewModel.ts')

const usage = (input, output, cacheRead = 0, cacheWrite = 0) => ({
  input_tokens: input,
  cache_creation_input_tokens: cacheWrite,
  cache_read_input_tokens: cacheRead,
  output_tokens: output,
})
const reply = (id, usageValue) => ({
  id,
  role: 'assistant',
  createdAt: 2_000,
  model: 'deepseek-chat',
  prefix: true,
  status: 'done',
  blocks: [{ type: 'text', text: `reply ${id}` }],
  parentId: 'u1',
  selectedChildId: null,
  ...(usageValue === undefined ? {} : { usage: usageValue }),
})
const sessionWithSelectedReply = (selected, messages) => ({
  id: 's1',
  title: 'usage test',
  createdAt: 1_000,
  updatedAt: 2_000,
  rootMessageId: 'u1',
  messages: [
    { id: 'u1', role: 'user', content: 'question', files: [], createdAt: 1_000, parentId: null, selectedChildId: selected },
    ...messages,
  ],
})
const labels = {
  tokenUsage: '实际用量', tokenUsageUnavailable: '服务端未返回用量', tokenUsagePending: '生成完成后显示',
  tokenUsageInput: '输入', tokenUsageOutput: '输出', tokenUsageTotal: '合计',
  tokenUsageCacheRead: '缓存读取', tokenUsageCacheWrite: '缓存写入',
}

test('Issue #308: per-branch reply projection preserves exact server usage and cache breakdown', () => {
  const first = reply('a1', usage(60, 143, 12, 5))
  const retry = reply('a2', usage(72, 30))
  const session = sessionWithSelectedReply('a1', [first, retry])

  const firstView = screenModel.toMessageItems(session).at(-1)
  assert.deepEqual(firstView.usage, {
    inputTokens: 60,
    cacheCreationInputTokens: 5,
    cacheReadInputTokens: 12,
    outputTokens: 143,
  })
  assert.equal(viewModel.formatMessageTokenUsageLine(firstView, labels), '实际用量 · 输入 60 · 输出 143 · 合计 220 · 缓存读取 12 · 缓存写入 5')

  const retryView = screenModel.toMessageItems(sessionWithSelectedReply('a2', [first, retry])).at(-1)
  assert.deepEqual(retryView.usage, {
    inputTokens: 72,
    cacheCreationInputTokens: 0,
    cacheReadInputTokens: 0,
    outputTokens: 30,
  })
  assert.equal(viewModel.formatMessageTokenUsageLine(retryView, labels), '实际用量 · 输入 72 · 输出 30 · 合计 102')
})

test('Issue #308: absent historic usage and message_start zero are not presented as actual zero', () => {
  const noUsage = screenModel.toMessageItems(sessionWithSelectedReply('a1', [reply('a1')])).at(-1)
  assert.equal(noUsage.usage, null)
  assert.equal(viewModel.formatMessageTokenUsageLine(noUsage, labels), '实际用量 · 服务端未返回用量')

  const startOnly = screenModel.toMessageItems(sessionWithSelectedReply('a1', [reply('a1', usage(0, 0))])).at(-1)
  assert.equal(startOnly.usage, null)

  assert.equal(viewModel.formatMessageTokenUsageLine({ status: 'streaming', usage: null }, labels), '实际用量 · 生成完成后显示')
})
