// [layer: unit | dependencies: none | no build, browser, network or Android]
//
// P0 · Issue #77 / #78 助手回复区（思考过程 / 首字等待 / 来源胶囊 / 朗读 / 继续生成）
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/p0-77-78-reply-extras.test.mjs
//
// 覆盖范围：
//   [1] 首字等待（#77 验收第 2 条）：`streaming` 且一个内容块都没有时，`buildReplyExtras` 必须**给出** `wait`
//       （阶段名 + 起始时刻 + 「已等待 Ns」格式化器）。修复前这里先 `return null`，`wait` 永远递不到
//       `AssistantWait`，界面上只剩三个跳动的点 —— 本条即那条缺陷的回归锁；
//   [2] 折叠标题（第 1 条）：「已思考（用时 3 秒）」这句必须来自旧版 `getAreaTitle()`，不是自造文案；
//   [3] 来源胶囊（第 3 条）：正文下面那一行来自 `web_search_tool_result` 的 2 条结果（「2 个网页」）；
//   [4] 三档显隐：`collapsed` 不把正文步骤挂出来，`expanded` 挂出来，`hidden` 不留思考步骤；
//   [5] 动作行（第 4 条 + 控制组第 5 条）：`ChatWorkbench` 必须同时接 `copy` / `readAloud` /
//       `regenerate` / `continueButton` 四颗，少一颗就是回退；
//   [6] 「朗读」的守门（#78 必做 1）：`caps.tts === false` 时整颗不渲染；读不到能力表时按平台判；
//   [7] 「继续生成」前的顺序（#78 必做 3）：先 `stopReadAloud()` 再续写。

import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { installEndpointsGlobals, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
installEndpointsGlobals()

const ROOT = fileURLToPath(new URL('../..', import.meta.url))

// 界面语言钉死中文（见 tests/helpers/locale.mjs）：translate() 的语言来自 navigator.language，
// 随 shell 的 LANG 变；本文件断言中文词典文案（已等待 / 已思考 / N 个网页），不钉就是「这台机器绿」。
const { useSettings } = await loadTsModule('src/services/settings.ts')
const { pinLocale } = await import('../helpers/locale.mjs')
assert.equal(pinLocale(useSettings), 'zh-CN')

const { buildReplyExtras } = await loadTsModule('apps/mobile/src/presentation/chat/chatReplyExtras.ts')
const { getAreaTitle } = await loadTsModule('src/services/chat/view.ts')
const fixture = await loadTsModule('apps/mobile/src/dev/replyFixture.ts')

const NOW = 1_700_000_000_000
const sessions = fixture.createReplyFixtureSessions(NOW)

const assistantOf = (sessionId) => {
  const session = sessions.find((item) => item.id === sessionId)
  assert.ok(session !== undefined, `夹具里必须有会话 ${sessionId}`)
  const reply = session.messages.find((message) => message.role === 'assistant')
  assert.ok(reply !== undefined, `夹具会话 ${sessionId} 必须有一条助手消息`)
  return reply
}

const extrasOf = (message, overrides = {}) =>
  buildReplyExtras({
    message,
    streaming: false,
    nowMs: NOW,
    thinkingDisplay: 'collapsed',
    opened: null,
    renderThumbs: (sources) => sources.map((source) => source.url).join(','),
    ...overrides,
  })

test('[1] 首字等待态：streaming 且无内容块时 wait 必须给到（阶段名 + 起始时刻 + 已等待秒数）', () => {
  const message = assistantOf(fixture.FIXTURE_WAITING)
  // 从「点发送」起过了 7 秒（旧版 `WaitNotice` 的 5s 门槛已过，所以必须出提示）
  const extras = extrasOf(message, { streaming: true, nowMs: message.createdAt + 7_000 })

  assert.notEqual(extras, null, '首字等待期不能返回 null：否则 AssistantWait 拿不到任何文案（#77 缺陷原文）')
  assert.notEqual(extras.wait, undefined, 'wait 必须存在')
  assert.notEqual(extras.wait, null, 'wait 必须存在')
  assert.equal(typeof extras.wait.startedAtMs, 'number', 'wait 必须带起始时刻（组件靠它自己每秒刷新）')
  assert.equal(typeof extras.wait.phaseLabel, 'string', 'wait 必须带阶段名（旧版 WaitNotice 的那一行）')
  assert.ok(
    extras.wait.phaseLabel.length > 0,
    `阶段名不能是空串，实际：${JSON.stringify(extras.wait.phaseLabel)}`
  )
  assert.equal(extras.wait.formatElapsed(7), '已等待 7s', '秒数文案必须走词典 `waitElapsed`')
})

test('[1b] 首字等待的 5s 门槛不打扰：3 秒时 wait 为空但整块仍不出（旧版 #41 的口径）', () => {
  const message = assistantOf(fixture.FIXTURE_WAITING)
  const extras = extrasOf(message, { streaming: true, nowMs: message.createdAt + 3_000 })
  assert.equal(extras, null, '5 秒以内既不整块出、也不出等待提示')
})

test('[2] 折叠标题：「已思考（用时 3 秒）」来自旧版 getAreaTitle，不是自造文案', () => {
  const extras = extrasOf(assistantOf(fixture.FIXTURE_DONE))
  assert.notEqual(extras, null, '完整态必须整块出')
  assert.notEqual(extras.title, null, '完整态必须有折叠标题')
  assert.equal(extras.title.text, '已思考（用时 3 秒）')
  // 折叠档：`expanded` 交给 `ReplyArea`，由它决定步骤挂不挂 DOM（旧版
  // `renderSteps = layout.showSteps || layout.dropThinkingSteps`；步骤数据本身仍然递进去）
  assert.equal(extras.expanded, false, '默认档 collapsed：标题在、时间线收起')
})

test('[2a] 被停止且没有正文的思考标题不渲染停止字样', () => {
  const title = getAreaTitle({ steps: [], answer: null }, false, NOW, false)
  assert.equal(title, '思考未完成')
  assert.doesNotMatch(title, /停止|Stopped/i)
})

test('[3] 来源胶囊：2 条搜索结果 → 「2 个网页」', () => {
  const extras = extrasOf(assistantOf(fixture.FIXTURE_DONE), { thinkingDisplay: 'expanded' })
  assert.notEqual(extras.sources, null, '搜索结果 > 0 时必须给来源胶囊')
  assert.notEqual(extras.sources, undefined, '搜索结果 > 0 时必须给来源胶囊')
  assert.match(
    extras.sources.label,
    /2 个网页/,
    `来源胶囊文案走词典 messageSearchSummaries，实际：${extras.sources.label}`
  )
  assert.equal(
    extras.sources.thumbs,
    'https://api-docs.deepseek.com/zh-cn/guides/reasoning_model,https://example.com/thinking-display',
    '来源胶囊必须把两条结果的 URL 交给注入的 renderThumbs（缩略图节点由它生成）'
  )
})

test('[4] 三档显隐：expanded 挂步骤 / hidden 不留思考步骤', () => {
  const expanded = extrasOf(assistantOf(fixture.FIXTURE_DONE), { thinkingDisplay: 'expanded' })
  assert.equal(expanded.expanded, true, 'expanded 档必须展开')
  assert.ok(expanded.steps.length >= 2, `expanded 档要挂出思考 + 搜索两步，实际 ${expanded.steps.length}`)
  assert.equal(expanded.steps[0].kind, 'thinking', '思考步骤排在前面')

  const hidden = extrasOf(assistantOf(fixture.FIXTURE_DONE), { thinkingDisplay: 'hidden' })
  assert.equal(
    hidden.steps.some((step) => step.kind === 'thinking'),
    false,
    'hidden 档不许留思考步骤（旧版 selectVisibleSteps 的 dropThinkingSteps 口径）'
  )
  assert.equal(hidden.title, null, 'hidden 档连折叠标题都不出')
})

test('[5] 动作行四颗按钮齐全：复制 / 朗读 / 重新生成 /（末条可续写时）继续生成', async () => {
  const source = await readFile(path.join(ROOT, 'apps/mobile/src/presentation/chat/ChatWorkbench.tsx'), 'utf8')
  // 失败态由错误卡提供重试，已恢复且可续写的回复保留「继续生成」。其他回复仍接重新生成按钮。
  for (const prop of ['copy={', 'readAloud={', 'continueButton={']) {
    assert.ok(source.includes(prop), `动作行必须接 ${prop}（少一颗就是回退，#78 验收第 4/5 条）`)
  }
  assert.ok(
    /regenerate=\{\s*item\.status === 'error'\s*\|\|\s*\(savedChars !== null && view\.canContinueMessageId === item\.id\)\s*\? undefined\s*:\s*\{\s*label: regenerateLabel,\s*testID: REGENERATE_ID/.test(source),
    '非失败且无需优先续写的回复必须接重新生成按钮与 REGENERATE_ID'
  )
  assert.ok(source.includes('COPY_ID'), '复制按钮的 testID 必须在')
  assert.ok(source.includes('REGENERATE_ID'), '重新生成按钮的 testID 必须在')
  assert.ok(source.includes('CONTINUE_ID'), '继续生成的 testID 必须在')
  // 控制组：复制只在有正文时给（不能因为加朗读就把复制的条件改坏）
  assert.ok(
    /copy=\{\s*item\.text === ''\s*\? undefined/.test(source),
    '复制的守门必须还是「有正文才给」'
  )
  assert.ok(source.includes('props.renderReadAloud === undefined'), '朗读的守门必须还在（注入面缺席 = 不渲染）')
})

test('[6] 朗读入口的能力守门：caps.tts 为假不渲染，读不到时按平台判', async () => {
  const [page, wiring, hook] = await Promise.all([
    readFile(path.join(ROOT, 'apps/mobile/app/index.tsx'), 'utf8'),
    readFile(path.join(ROOT, 'apps/mobile/src/presentation/chat/chatScreenWiring.ts'), 'utf8'),
    readFile(path.join(ROOT, 'apps/mobile/src/presentation/chat/useReadAloudCapability.ts'), 'utf8'),
  ])
  assert.ok(page.includes('useReadAloudCapability('), '页面必须读一次能力位')
  assert.ok(
    page.includes('readAloudCapability.known ? readAloudCapability.tts : true'),
    '读到能力表就按 caps.tts 判；读不到（全新安装还没选来源）不能当成「不支持」'
  )
  assert.ok(page.includes("Platform.OS === 'web'"), '平台那一道还在（朗读要 AudioContext）')
  assert.ok(wiring.includes('modelCapabilities'), '端口必须暴露能力位（旧版 getSpec(kind).caps）')
  assert.ok(
    wiring.includes('if (selection === null)') && wiring.includes('return null'),
    '没选过来源必须回 null（不知道），不许回落到内置渠道说「不支持」'
  )
  assert.ok(hook.includes('capabilities.tts === true'), '能力位读的是 tts 这一项')
})

test('[7] 继续生成前先停朗读（旧版 AssistantMessage.tsx:334-345 的顺序）', async () => {
  const page = await readFile(path.join(ROOT, 'apps/mobile/app/index.tsx'), 'utf8')
  const body = page.slice(page.indexOf('const workbenchActions'))
  const stopAt = body.indexOf('stopReadAloud()')
  const continueAt = body.indexOf('actions.continueGeneration(messageId)')
  assert.ok(stopAt >= 0, '包装后的 continueGeneration 里必须调用 stopReadAloud()')
  assert.ok(continueAt >= 0, '包装后仍要调真正的 actions.continueGeneration')
  assert.ok(stopAt < continueAt, '顺序必须是先停朗读、再续写')
})

test('[8] 思考过程三档读的是设置里的真值（不是页面写死 collapsed）', async () => {
  const page = await readFile(path.join(ROOT, 'apps/mobile/app/index.tsx'), 'utf8')
  assert.ok(
    page.includes('useSettings((state) => state.thinkingDisplay)'),
    '三档设置必须读主词典 store（设置页写的就是这一份）'
  )
  assert.ok(
    page.includes('thinkingDisplay,') || page.includes('thinkingDisplay }'),
    '三档必须传给 useChatReplyExtras'
  )
  assert.equal(
    /useChatReplyExtras\(\{[\s\S]*?thinkingDisplay: 'collapsed'/.test(page),
    false,
    '不许再把 collapsed 写死在调用点'
  )
})
