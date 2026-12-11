// [layer: unit | dependencies: none | no build, browser, network or Android]
//
// #84 / #118 · 同一次失败只有一处说明 + 出口（静态检查：`.tsx` 在 node 里加载不了，口径同 w11-56 文件头）
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/chat-error-single-exit-118.test.mjs
//
// 事实：失败行的 `ErrorState` 卡（#118 / #84 的出口三档 + 上游折叠 + 重试）与回复区的 `AssistantNotice`
// （`describeReply` 的第二种说法）曾同时渲染，401 实测卡在 y276、notice 在 y592，两套文案两套出口。
// 修法：失败行有卡时 notice 不画；非 error（断流 / 停止）档不受影响。
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const SRC = await readFile(path.join(ROOT, 'apps/mobile/src/presentation/chat/ChatWorkbench.tsx'), 'utf8')

test('失败行有错误卡时，回复区 notice 置空（单出口）', () => {
  assert.match(SRC, /const errorCardOwnsFailure = errorBelongsToMessage && item\.id === failedMessageId/)
  assert.match(SRC, /const failedMessageId = \(\(\) => \{\s*for \(let index = view\.messages\.length - 1; index >= 0; index -= 1\) \{\s*const message = view\.messages\[index\]\s*if \(message\?\.role === 'assistant'\) \{\s*return message\.status === 'error' \? message\.id : null/)
  assert.match(SRC, /const errorBelongsToMessage = failedMessageId !== null && \(failedError !== null \|\| structuredError !== null\)/)
  assert.match(SRC, /const savedError = !errorCardOwnsFailure && item\.role === 'assistant' && item\.status === 'error' \? item\.error : null/)
  assert.match(SRC, /const failureNotice = errorCardOwnsFailure\s*\? renderChatError\(item\.id\)\s*:\s*savedError === null \? null : renderChatError\(item\.id, humanizeChatError\(savedError\), savedError\.retryable && !view\.streaming, false\)/)
  assert.match(SRC, /const replyNotice = failureNotice === null \? \(extras\?\.notice \?\? null\) : null/)
  assert.match(SRC, /\{replyNotice === null \? null : \(\s*<View[^\n]*>\s*<AssistantNotice\s+tone=\{replyNotice\.tone\}/)
})

test('错误卡仍然是失败行唯一出口的承载者（有 retry / actions / upstream）', () => {
  const block = /<ChatErrorLine\b([\s\S]*?)\/>/.exec(SRC)?.[1]
  assert.ok(block, '找不到 ChatErrorLine 的 JSX 块')
  assert.match(block, /retryable=\{resumable \|\| retryable\}/)
  assert.match(block, /onRetry=\{onRetry\}/)
  assert.match(block, /actions=\{errorActions\(card\)\}/)
  assert.match(block, /upstream=\{upstream\}/)
  assert.match(SRC, /const upstream = chatErrorUpstreamOf\(card\)/)
})

/*
 * 本轮（错误反馈简化）：同一次失败只留**一处**说明的完整口径。
 * 改前 `errorCardOwnsFailure` 只管「压掉回复区 notice」，另外三条路各画各的：
 *   · 行内失败卡 vs A3 结构化卡 → 同屏两张卡、两套文案；
 *   · 顶栏恢复条 vs 行内失败卡   → 一次断流出现两处提示。
 */
test('A3 结构化错误与普通错误走同一渲染出口，优先保留结构化文案', () => {
  assert.match(SRC, /const renderChatError = \(messageId\?: string, card = errorCard, retryable = errorRetryable, useStructured = true\)/)
  assert.match(SRC, /if \(useStructured && structuredError !== null\) \{\s*return <StructuredErrorBanner\b[^\n]*error=\{structuredError\}[^\n]*onRetry=\{onRetry\}[^\n]*\/>\s*\}\s*if \(card === null\) return null\s*const upstream = chatErrorUpstreamOf\(card\)\s*return \(\s*<ChatErrorLine\b/)
  assert.match(SRC, /const onRetry = \(\) => props\.actions\.retry\(messageId\)/)
})

test('回复中断不显示全局横幅，恢复失败保留诊断，发送失败仍有界面出口', () => {
  assert.doesNotMatch(SRC, /\b(?:showRecoveryBanner|recoveryBanner|assemblyBanner)\b/)
  assert.match(SRC, /interruptedCharsOf\(view\.recovery, item\.id\)/)
  assert.match(SRC, /if \(recoveryKind === 'failed'\) recentBugDiagnostics\.record\('chatCheckpointReadFailed'\)/)
  assert.match(SRC, /<StructuredErrorBanner\b/)
  assert.match(SRC, /<ChatErrorLine\b/)
})

test('错误 toast 的停留时间按字数给，不再一律 3 秒', () => {
  assert.match(SRC, /const toastDurationOf = \(message: string, hasAction: boolean\)/)
  assert.match(SRC, /message\.trim\(\)\.length \* 90/, '按字数算读数时间')
  assert.match(SRC, /Math\.min\(SEND_BLOCK_TOAST_ACTION_MS, byLength\)/, '封顶 8 秒')
  assert.match(SRC, /const ms = toastDurationOf\(sendBlock\.message, sendBlock\.actionLabel !== null\)/)
})
