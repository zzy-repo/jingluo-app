// [layer: unit | dependencies: none | no build, browser, network or Android]
//
// RD-1（audit/domains/03-render.md）：无空格超长单行使 Markdown 解析二次方增长，
// 流式期间每个 delta 全量重解析 → 聊天页卡死。
//
//   node tests/run-layer.mjs unit --case tests/unit/issue-2xx-markdown-quadratic-guard.test.mjs --no-record
//
// 实测基线（修复前，V8）：8 万字符单行 2.93s、20 万字符单行 35.6s；带空格同长度是线性的（59ms/10 万）。
// 本文件盯两件事：
//   [1] 解析层有「单 token 上限 + 总长上限」，超阈值**不进入完整解析**（降级成纯文本，内容一字不少）；
//   [2] 降级判定是纯函数、可脱开 React 断言，且不会误杀合法内容（代码块里的长单行、长文正文）。
//
// 阈值口径（与 `src/services/markdown/parse.ts` 的常量一致，改阈值请连带改这里）：
//   · 单 token（连续非空白字符）> 8000 → 降级，代码块内部不计；
//   · 正文总长 > 400000 → 降级。
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installEndpointsGlobals, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
installEndpointsGlobals()

const {
  toMdAst,
  planMarkdownRender,
  MARKDOWN_MAX_TOKEN_CHARS,
  MARKDOWN_MAX_TOTAL_CHARS,
} = await loadTsModule('src/services/markdown/parse.ts')

const parse = (markdown) => toMdAst(markdown, { sources: undefined, disableLink: false })

/** 毫秒计时（`process.hrtime.bigint()`：不受系统时钟跳变影响） */
const ms = (run) => {
  const startedAt = process.hrtime.bigint()
  const value = run()
  return { value, elapsedMs: Number(process.hrtime.bigint() - startedAt) / 1e6 }
}

const firstNodeOfType = (root, type) => {
  const found = []
  const walk = (node) => {
    if (node.type === type) found.push(node)
    for (const child of node.children ?? []) walk(child)
  }
  walk(root)
  return found[0]
}

const flatText = (node) =>
  typeof node.value === 'string'
    ? node.value
    : (node.children ?? []).map(flatText).join('')

test('阈值常量存在且量级合理（防止有人把上限调到「等于没上限」）', () => {
  assert.equal(typeof MARKDOWN_MAX_TOKEN_CHARS, 'number')
  assert.equal(typeof MARKDOWN_MAX_TOTAL_CHARS, 'number')
  assert.ok(MARKDOWN_MAX_TOKEN_CHARS >= 1000 && MARKDOWN_MAX_TOKEN_CHARS <= 20000)
  assert.ok(MARKDOWN_MAX_TOTAL_CHARS >= 100000 && MARKDOWN_MAX_TOTAL_CHARS <= 1000000)
})

test('普通 Markdown 走富文本（降级不能误伤正常内容）', () => {
  const plan = planMarkdownRender('# 标题\n\n正文 **加粗**')
  assert.equal(plan.mode, 'rich')
  assert.ok(firstNodeOfType(parse('# 标题'), 'heading'), '正常输入仍应解析出 heading')
})

test('20 万字符无空格单行：判定为长 token 降级', () => {
  const input = 'a'.repeat(200000)
  const plan = planMarkdownRender(input)
  assert.equal(plan.mode, 'plain')
  assert.equal(plan.reason, 'long-token')
})

test('超总长（50 万字符、带空格）：判定为总长降级', () => {
  const input = '词 '.repeat(250000)
  assert.ok(input.length > 400000)
  const plan = planMarkdownRender(input)
  assert.equal(plan.mode, 'plain')
  assert.equal(plan.reason, 'too-long')
})

test('代码块里的长单行不算长 token（minified JSON 不能被误降级）', () => {
  const minified = `{"a":"${'x'.repeat(9000)}"}`
  const input = '```json\n' + minified + '\n```'
  const plan = planMarkdownRender(input)
  assert.equal(plan.mode, 'rich', '代码块内部的连续字符不应触发降级')
  assert.ok(firstNodeOfType(parse(input), 'code'), '代码块仍要解析成 code 节点')
})

test('[性能] 20 万字符无空格输入：完整解析被短路，耗时进入常数/线性量级', () => {
  const input = 'a'.repeat(200000)
  const timed = ms(() => parse(input))
  // 修复前：本机实测 35632ms。修复后：判定 + 单段落产出，应在毫秒级。
  assert.ok(
    timed.elapsedMs < 1000,
    `20 万字符单行解析应被短路在 1s 内（实测 ${timed.elapsedMs.toFixed(1)}ms）`
  )
})

test('[性能] 降级不随长度二次方增长（8 万 vs 20 万 的耗时比应远小于 6.25）', () => {
  const small = ms(() => parse('a'.repeat(80000))).elapsedMs
  const large = ms(() => parse('a'.repeat(200000))).elapsedMs
  // 二次方时（实测基线 2927ms → 35632ms）比值 ≈ 12.2；线性/常数应为个位数小值。
  const ratio = large / Math.max(small, 1)
  assert.ok(ratio < 6, `耗时比 ${ratio.toFixed(2)} 说明仍接近二次方（小=${small.toFixed(1)}ms 大=${large.toFixed(1)}ms）`)
})

test('降级后内容不丢：全文字符数与原输入一致', () => {
  const input = 'a'.repeat(200000)
  const root = parse(input)
  assert.equal(root.children.length, 1)
  assert.equal(root.children[0].type, 'paragraph')
  assert.equal(flatText(root.children[0]).length, input.length)
})

test('降级落在段落里时仍是纯文本（不产出 link/code 等富节点）', () => {
  const input = `${'a'.repeat(9000)} [x](javascript:alert(1))`
  const root = parse(input)
  const types = []
  const walk = (node) => {
    types.push(node.type)
    for (const child of node.children ?? []) walk(child)
  }
  walk(root)
  assert.deepEqual(types, ['root', 'paragraph', 'text'])
})
