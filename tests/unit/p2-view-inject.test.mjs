// [layer: unit | dependencies: none | no build, browser, network or Android]
//
// P2-8：view.ts 的 getAreaTitle translate 注入测试
// 覆盖：
//   [1] 不传 t：使用模块级 translate（默认在调用时求值，不是加载时）
//   [2] 传入自定义 t：返回值来自自定义 t，调用点参数透传正确
//
// 注意：getAreaTitle 依赖 translate 是值导入（不是 type-only），
// 本测试用合成 ReplyView + stub-translate 验证注入行为，不加载真实 i18n。

import { test } from 'node:test'
import assert from 'node:assert/strict'

// installChatEnv 提供 i18n / DOM 环境
import { installChatEnv } from '../helpers/dom-env.mjs'
installChatEnv()

const { getAreaTitle } = await import('../../src/services/chat/view.ts')
const { translate } = await import('../../src/i18n/index.ts')

// 最小合成 ReplyView：answer=null 表示思考期
const makeView = (overrides = {}) => ({
  answer: null,
  steps: [],
  texts: [],
  ...overrides,
})

test('[1] 不传 t：getAreaTitle 不抛错（默认 translate 在调用时绑定）', () => {
  const view = makeView()
  // streaming=true, now=0 → 进入思考期分支，返回 messageThinking 对应的文案
  const result = getAreaTitle(view, true, 0)
  assert.equal(typeof result, 'string', '返回值必须是字符串')
  assert.ok(result.length > 0, '返回值不得为空')
  // N2：默认值必须就是真实 translate('messageThinking')，而不只是“某个非空字符串”
  assert.equal(result, translate('messageThinking'))
})

test('[2] 传入自定义 t：返回值来自自定义实现', () => {
  const view = makeView()
  const calls = []
  const stubT = (key, params) => {
    calls.push({ key, params })
    return `STUB:${key}`
  }
  // streaming=true, now=0, no startedAt → 末尾 return t('messageThinking')
  const result = getAreaTitle(view, true, 0, undefined, undefined, stubT)
  assert.ok(result.startsWith('STUB:'), `应来自 stub，实际="${result}"`)
  assert.ok(calls.length >= 1, '自定义 t 应至少被调用一次')
})

test('[3] hasResponse=true 时：有思考步骤计数 → t 被调用并透传 count', () => {
  // 构造一个带有已完成 thinking step 的 view，getTotalThinkingSeconds 会返回非 null
  // 真实 Step 形状：type 'thinking'，blocks 里带 elapsedSeconds（view.ts:351 getTotalThinkingSeconds）
  const view = makeView({
    answer: 'some text',
    steps: [{ type: 'thinking', blocks: [{ elapsedSeconds: 3 }] }],
  })
  const calls = []
  const stubT = (key, params) => {
    calls.push({ key, params })
    return `STUB:${key}`
  }
  // hasResponse=true（answer 非 null），streaming=false, now=1200
  const result = getAreaTitle(view, false, 1200, true, undefined, stubT)
  assert.ok(result.startsWith('STUB:'), `应来自 stub，实际="${result}"`)
  assert.deepEqual(calls, [{ key: 'messageThinkDurationPlural', params: { count: 3 } }])
})
