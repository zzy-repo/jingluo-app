import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../..', import.meta.url))
const read = (relative) => readFile(path.join(root, relative), 'utf8')

test('等待过久提示不再引导用户从输出区停止', async () => {
  const [zh, en, streamNotice] = await Promise.all([
    read('src/i18n/zh.ts'),
    read('src/i18n/en.ts'),
    read('src/services/chat/pure/streamNotice.ts'),
  ])
  const stalledZh = zh.match(/replyWaitingStalled:\s*'([^']+)'/)?.[1] ?? ''
  const stalledEn = en.match(/replyWaitingStalled:\s*'([^']+)'/)?.[1] ?? ''
  assert.ok(stalledZh, '中文等待过久提示存在')
  assert.ok(stalledEn, '英文等待过久提示存在')
  assert.doesNotMatch(stalledZh, /停止/)
  assert.doesNotMatch(stalledEn, /stop/i)
  assert.match(streamNotice, /key: 'replyWaitingStalled'/)
})

test('输出区没有停止操作，唯一停止入口仍是输入栏发送/停止键', async () => {
  const [replyArea, workbench, composer, bubble, errorText, core, replyExtras, chatView, viewModel] = await Promise.all([
    read('packages/ui-native/src/chat/ReplyArea.tsx'),
    read('apps/mobile/src/presentation/chat/ChatWorkbench.tsx'),
    read('apps/mobile/src/presentation/chat/ChatComposer.tsx'),
    read('packages/ui-native/src/components/ChatBubble.tsx'),
    read('apps/mobile/src/presentation/chat/chatErrorText.ts'),
    read('apps/mobile/src/presentation/chat/chatScreenCore.ts'),
    read('apps/mobile/src/presentation/chat/chatReplyExtras.ts'),
    read('src/services/chat/view.ts'),
    read('apps/mobile/src/presentation/chat/chatViewModel.ts'),
  ])

  const assistantWaitProps = replyArea.slice(replyArea.indexOf('export interface AssistantWaitProps'), replyArea.indexOf('/**\n * `.waiting`'))
  const assistantWaitRender = replyArea.slice(replyArea.indexOf('export function AssistantWait'), replyArea.indexOf('/* ═', replyArea.indexOf('export function AssistantWait')))
  const waitStart = workbench.indexOf('<AssistantWait')
  const waitCall = workbench.slice(waitStart, workbench.indexOf('/>', waitStart))
  assert.doesNotMatch(assistantWaitProps, /stopLabel|onStop|stopTestID/)
  assert.doesNotMatch(assistantWaitRender, /props\.(?:stopLabel|onStop|stopTestID)|accessibilityRole="button"/)
  assert.doesNotMatch(waitCall, /stopLabel|onStop|stopTestID/)

  const composerStopStart = composer.indexOf('testID={TEST_IDS.chat.composerStop}')
  const composerStop = composer.slice(composerStopStart, composer.indexOf('</Pressable>', composerStopStart))
  assert.ok(composerStopStart >= 0, '输入栏停止控件 testID 保留')
  assert.match(composerStop, /accessibilityRole="button"/)
  assert.match(composerStop, /accessibilityLabel=\{props\.stopLabel\}/)
  assert.match(composerStop, /onPress=\{props\.onStop\}/)
  assert.match(workbench, /<ChatComposer[\s\S]*?stopLabel=\{labels\.stop\}[\s\S]*?onStop=\{(?:props\.actions\.stop|stop)\}/)

  const terminalStatus = bubble.slice(bubble.indexOf('{props.statusLabel != null'), bubble.indexOf('{props.statusLabel != null') + 520)
  assert.match(terminalStatus, /<Text/)
  assert.doesNotMatch(terminalStatus, /<Pressable|onPress=/)

  const statusLabelMapping = workbench.slice(workbench.indexOf('const statusLabelOf'), workbench.indexOf('export function ChatWorkbench'))
  assert.match(statusLabelMapping, /item\.status === 'stopped'/)
  assert.doesNotMatch(statusLabelMapping, /labels\.stopped/)
  assert.match(workbench, /status=\{item\.status\}/, 'stopped status remains in the message view model')
  assert.match(workbench, /continueButton=\{/)
  assert.match(workbench, /item\.status === 'stopped'/, 'continue-generation action remains keyed to stopped state')
  assert.match(workbench, /regenerate=\{/)
  assert.doesNotMatch(replyExtras, /searchStopped|搜索已停止/)
  assert.match(replyExtras, /searchIncomplete/)
  assert.doesNotMatch(chatView, /messageThinkStopped/)
  assert.match(chatView, /messageThinkIncomplete/)
  assert.match(viewModel, /statusLabel: message\.status === 'error' \? 'chat\.message\.failed' : null/)
  assert.match(viewModel, /status: message\.status,/, 'data status remains available for continuation/retry decisions')
  assert.doesNotMatch(errorText, /点停止|停止后再|先停止/)
  assert.doesNotMatch(core, /先停止再续写|先停止本轮|先停止再修改/)
})
