// [layer: unit | dependencies: none | no build, browser, network or Android]
//
// #85 · 消息态动作行的**按钮集合登记表**
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/85-chat-action-row-set.test.mjs
//
// 为什么要有这张表：#85 的立单依据是「基准动作行只有三颗按钮，新 shell 擅自新增了『从这里分支』」。
// 在 2.0.2（`92b87a24`）上逐行核对的结果是**基准本来就有四颗**：
//   `src/components/messages/AssistantMessage.tsx:309-341`
//     `<BranchSwitcher>`（`‹ n/N ›` 版本切换，`:309`）
//     `<IconButton aria-label="从此消息分支">`（`:315-320`）
//     `<CopyButton>`（`:321`）· `<ReadAloudButton>`（`:323`）· `<IconButton 重新生成>`（`:329`）
//     本仓库在 #308 增加「usage」用量入口（数据库图标，点击后看服务端实数），明确记入槽位表。
//     末条且可续写时再加 `<Button>继续生成</Button>`（`:334-345`）
// 连代码块工具条也是四颗（`src/components/markdown/CodeBlock.tsx:75-112`：行号 / 换行 / 下载 / 复制），
// 公式复制（`MathFormula.tsx`，#486 P0-2）与表格 GFM 复制（`MarkdownAstRenderer.tsx:102`，#486 P0-3）同样在册。
//
// 也就是说「多出来的按钮」这件事**在 2.0.2 上不成立**（#85 引用的是 1.4.0-beta.10 `823a141`，
// 那一版 `chat.branch.fromHere` 只在未接线的 i18n 片段里）。但「动作行可以悄悄长出新按钮」这个
// 风险是真的：本用例把**允许出现的槽位**钉成登记表，新增一颗必须改这里，改的时候也就必须回答
// 「基准有没有」。
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { installEndpointsGlobals, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
installEndpointsGlobals()

const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const WORKBENCH = path.join(ROOT, 'apps/mobile/src/presentation/chat/ChatWorkbench.tsx')

/**
 * 消息态动作行**只允许**这六个槽位，且除了本次登记的用量入口外都在基准的同一行里有对应物：
 *   leading        → `AssistantMessage.tsx:309`（`BranchSwitcher`）+ `:315-320`（分支入口）
 *   copy           → `:321`
 *   readAloud      → `:323`（拿到 TTS 渲染器才出现）
 *   regenerate     → `:329`
 *   usage          → #308，数据库图标打开本轮服务端用量明细
 *   continueButton → `:334-345`（末条且可续写）
 */
const ALLOWED_SLOTS = ['leading', 'copy', 'readAloud', 'usage', 'regenerate', 'feedback', 'continueButton']

/**
 * 取出 `<AssistantActionRow … />` 这一段 JSX。
 *
 * 不能取「第一个 `/>`」——`leading` 里就嵌着自闭合的 `<BranchSwitcher … />` / `<BranchFromHereEntry … />`。
 * 这里按**缩进**收口：起始元素在 14 空格，收尾的 `/>` 也在 14 空格。
 */
const actionRowBlock = (source) => {
  const start = source.indexOf('<AssistantActionRow')
  assert.notEqual(start, -1, 'ChatWorkbench.tsx 里找不到 <AssistantActionRow')
  const closeAt = source.indexOf('\n              />', start)
  assert.notEqual(closeAt, -1, 'ChatWorkbench.tsx 里 <AssistantActionRow 没有在 14 空格缩进处闭合')
  return source.slice(start, closeAt)
}

test('#85 动作行只使用登记过的槽位（新增一颗必须显式登记）', async () => {
  const source = await readFile(WORKBENCH, 'utf8')
  const block = actionRowBlock(source)
  // 调用点里 props 与 `<AssistantActionRow` 同缩进 +2（16 空格）；`regenerate={{ … }}` 里的
  // label / testID / onPress / disabled 缩进更深，不会被这条正则收进来。
  const used = [...new Set([...block.matchAll(/^ {16}([A-Za-z]+)=/gmu)].map((match) => match[1]))].sort()
  assert.deepEqual(
    used,
    [...ALLOWED_SLOTS].sort(),
    `动作行槽位与登记表不一致（多出 ${used.filter((name) => !ALLOWED_SLOTS.includes(name)).join('/') || '无'}）：`
      + '新增动作前先确认基准有没有，再改 tests/unit/85-chat-action-row-set.test.mjs 的登记表',
  )
})

test('#85 版本切换器与「从此消息分支」都落在 leading 里（基准同一行，不另起一行）', async () => {
  const source = await readFile(WORKBENCH, 'utf8')
  const block = actionRowBlock(source)
  const leadingAt = block.indexOf('leading={')
  const copyAt = block.indexOf('copy={')
  assert.ok(leadingAt !== -1 && copyAt !== -1, 'leading / copy 槽位缺失')
  const leading = block.slice(leadingAt, copyAt)
  assert.ok(leading.includes('<BranchSwitcher'), '`‹ n/N ›` 版本切换器不在 leading 里（基准 AssistantMessage.tsx:309）')
  assert.ok(leading.includes('<BranchFromHereEntry'), '「从此消息分支」入口不在 leading 里（基准 AssistantMessage.tsx:315-320）')
})

test('#85 动作行没有用 AssistantActionRow 的 branch 槽位（分支入口只许一处）', async () => {
  const source = await readFile(WORKBENCH, 'utf8')
  const block = actionRowBlock(source)
  assert.ok(
    !/^ {16}branch=/mu.test(block),
    '不要同时用 `leading` 与 `branch` 两个槽位挂分支入口 —— 那会在动作行里画两次同一个能力',
  )
})

test('#85 分支入口文案与基准词典一字不差（不再是「从这里分支」）', async () => {
  const fragment = await loadTsModule('src/i18n/fragments/w14-04.ts')
  // 基准 `src/i18n/zh.ts:1542`：sessionBranchFromMessage: '从此消息分支'
  assert.equal(fragment.w14_04Zh['chat.branch.fromHere'], '从此消息分支')
  // 基准 `src/i18n/en.ts:1518`：sessionBranchFromMessage: 'Branch from this message'
  assert.equal(fragment.w14_04En['chat.branch.fromHere'], 'Branch from this message')
})

test('#85 富内容工具条的 testID 与基准的四颗工具对齐（行号 / 换行 / 下载 / 复制）', async () => {
  const tools = await loadTsModule('packages/ui-native/src/chat/chatToolIds.ts')
  const ids = tools.CHAT_TOOL_IDS
  // 基准 `src/components/markdown/CodeBlock.tsx:75-112` 的四颗（`codeLineNumbers` / `codeWrap` /
  // `codeDownload` / 复制），外加公式复制与表格 GFM 复制（#486 P0-2 / P0-3）
  for (const key of ['codeLineNumbers', 'codeWrap', 'codeDownload', 'codeCopy', 'mathCopy', 'tableCopyGfm', 'branchFromHere']) {
    assert.ok(typeof ids[key] === 'string' && ids[key].startsWith('w8.chat.'), `CHAT_TOOL_IDS.${key} 缺失或形状不对`)
  }
})
