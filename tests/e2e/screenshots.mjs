// 截图驱动脚本（W12-05）：在**真 chromium** 里打开 `pnpm build` 刚产出的标准产物 dist，
// 逐张截图写进交付台账目录。不是占位图 —— 每张都是真页面渲出来的像素。
//
//   node tests/e2e/screenshots.mjs                      # 默认 dist + 默认输出目录
//   DIST_DIR=/path/to/dist OUT_DIR=/path/to/web node tests/e2e/screenshots.mjs
//
// 为什么放 tests/e2e/：产物守卫（requireDist / verifyDist / verifyAppUrl）与 10 万字夹具
// （./long-session-lib.mjs）都在这一层，截图必须证明「拍的是刚构建的这份产物」。
// 本文件不是 *.test.mjs，`tests/run-layer.mjs e2e` 不会把它当用例跑（它是一次性取证脚本）。
//
// 六张桌面图（1280×800）+ 三张移动图（390×844，关键场景）：
//   01-first-paint        首屏空态（欢迎页 + 可输入输入框）
//   02-chat-normal        正常多轮会话（真流式：mock 上游本机流，3 轮）
//   03-chat-long-100k     10 万字长会话，滚到最底部
//   04-settings           设置页（通用设置）
//   05-data-protection    数据保护（数据管理里的「本机快照」区块）
//   06-import-export      导出/导入入口（数据管理里的导入、导出两栏）
import path from 'node:path'
import { mkdir, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { requireDist, serveDist } from '../helpers/runtime.mjs'
import { verifyAppUrl, verifyDist } from '../helpers/env.mjs'
import { seedSessions } from '../fixtures/domain01-02/idb-fault.mjs'
import { configureAnthropicChannel, startMockUpstream, writeStream } from '../fixtures/domain01-02/mock-upstream.mjs'
import { TAIL_MARKER, buildLongConversation } from './long-session-lib.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '../..')
const DIST = await requireDist(process.env.DIST_DIR || path.join(ROOT, 'dist'))
verifyDist(DIST, { variant: 'standard' })

const OUT_DIR =
  process.env.OUT_DIR ||
  path.resolve(ROOT, '../../../02-交付台账/refactor-deliverables/screenshots/w12/web')

const DESKTOP = { width: 1280, height: 800 }
const MOBILE = { width: 390, height: 844 }

await mkdir(OUT_DIR, { recursive: true })
const server = await serveDist(DIST, { port: process.env.PORT || 0 })
const APP_URL = server.url
const served = await verifyAppUrl(APP_URL, DIST, { variant: 'standard' })

const shots = []
const shot = async (page, file, prove) => {
  const target = path.join(OUT_DIR, file)
  await page.screenshot({ path: target, animations: 'disabled' })
  shots.push({ file, path: target, prove })
  console.log(`  ✓ ${file}  —  ${prove}`)
}

/** 关掉自动弹出的「设置」（App 启动时没配 Key 会调 ensureApiKey → openSettings('data')） */
const closeSettingsDialog = async (page) => {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    if ((await page.locator('[role="dialog"]').count()) === 0) return true
    const close = page.getByRole('button', { name: '关闭', exact: true })
    if ((await close.count()) > 0) await close.first().click({ timeout: 5_000 }).catch(() => {})
    await page.waitForTimeout(250)
  }
  return (await page.locator('[role="dialog"]').count()) === 0
}

const openSettings = async (page) => {
  if ((await page.getByRole('dialog').count()) === 0) {
    await page.getByRole('button', { name: '设置' }).last().click()
  }
  await page.getByRole('dialog').last().waitFor({ state: 'visible', timeout: 10_000 })
  await page.waitForTimeout(300)
  return page.getByRole('dialog').last()
}

/** 切到设置弹窗的某个左侧分区（通用设置 / 数据管理） */
const openSection = async (page, name) => {
  const dialog = await openSettings(page)
  const tab = dialog.getByRole('tab', { name: new RegExp(name) })
  if ((await tab.count()) > 0) await tab.first().click()
  else await dialog.getByRole('button', { name: new RegExp(name) }).first().click()
  await page.waitForTimeout(400)
  return dialog
}

const chunkText = (text, size = 12) => {
  const chunks = []
  for (let index = 0; index < text.length; index += size) chunks.push(text.slice(index, index + size))
  return chunks
}

const ANSWERS = [
  '长会话里「跳行」的根因通常在虚拟列表的行高估算：未实测区段用的是估值，滚动到那里时估值被实测替换，累计高度一变，视口内的内容就整体挪一格。定位办法是先把行高口径固定住（同一段文本量三次，看是否一致），再复现「滚动中途插入新行」这个动作。',
  '帧耗时不要只看平均值。平均值好看但 p95 抖动，用户仍然觉得卡。可信的做法是：滚动过程中逐帧记录 rAF 间隔，同时在回调里量一次脚本+布局耗时 —— 前者反映掉帧，后者反映主线程成本，两者对不上就说明掉帧在合成/绘制，不在 JS。',
  '还有一个容易被忽略的点：测量时不要在页面上压着模态弹窗。一张全屏遮罩会让合成层多一层，实测帧间隔会从 16.7ms 掉到 33.3ms，看起来像应用掉帧，其实是被测量方式带偏了。先关掉弹窗、再开始量。',
]
const SEND_BUTTON = /^发送$/

const browser = await chromium.launch()

try {
  // ---------- 01 首屏空态（桌面，另外补一张移动） ----------
  console.log('[01] 首屏空态')
  const emptyContext = await browser.newContext({ locale: 'zh-CN', viewport: DESKTOP })
  const emptyPage = await emptyContext.newPage()
  await emptyPage.goto(APP_URL, { waitUntil: 'domcontentloaded' })
  await emptyPage.locator('textarea').last().waitFor({ state: 'visible', timeout: 20_000 })
  await closeSettingsDialog(emptyPage)
  await emptyPage.waitForTimeout(400)
  await shot(
    emptyPage,
    '01-first-paint.png',
    '首屏空态：欢迎语 + 模式切换 + 可编辑输入框，侧栏可见（无会话时的真实首屏）'
  )
  await emptyPage.setViewportSize(MOBILE)
  await emptyPage.waitForTimeout(500)
  await shot(emptyPage, '01-first-paint-mobile.png', '同一份产物在 390×844 移动视口下的首屏空态')
  await emptyContext.close()

  // ---------- 02 正常多轮会话（真流式 mock 上游） ----------
  console.log('[02] 正常多轮会话（3 轮真流式）')
  const mock = await startMockUpstream()
  mock.state.respond = async (index, res) => {
    const text = ANSWERS[Math.min(index, ANSWERS.length) - 1] ?? ANSWERS[0]
    await writeStream(res, { chunks: chunkText(text), gapMs: 6, })
  }
  mock.state.respondTitle = async (res) => {
    await writeStream(res, { chunks: ['长会话滚动与帧耗时'] })
  }
  const chatContext = await browser.newContext({ locale: 'zh-CN', viewport: DESKTOP })
  const chatPage = await chatContext.newPage()
  await chatPage.goto(APP_URL, { waitUntil: 'domcontentloaded' })
  await chatPage.locator('textarea').last().waitFor({ state: 'visible', timeout: 20_000 })
  await chatPage.evaluate(() => window.localStorage.clear())
  await configureAnthropicChannel(chatPage, { url: mock.url, apiKey: 'sk-w1205-screenshot-key' })
  await chatPage.reload({ waitUntil: 'domcontentloaded' })
  await chatPage.locator('textarea').last().waitFor({ state: 'visible', timeout: 20_000 })
  await closeSettingsDialog(chatPage)

  const QUESTIONS = [
    '长会话里翻页时列表会跳一行，一般怎么定位？',
    '那帧耗时怎么量才可信？',
    '还有别的坑吗？',
  ]
  for (const [index, question] of QUESTIONS.entries()) {
    const textarea = chatPage.locator('textarea').last()
    await textarea.click()
    await textarea.fill(question)
    await chatPage.getByRole('button', { name: SEND_BUTTON }).first().click()
    // 等这一轮回答真的流完（用该轮回答的尾句当锚点，不靠固定 sleep）
    const tail = ANSWERS[index].slice(-18)
    await chatPage.waitForFunction(
      (phrase) => document.body.innerText.replace(/\s+/g, '').includes(phrase.replace(/\s+/g, '')),
      tail,
      { timeout: 30_000 }
    )
    await chatPage.waitForTimeout(600)
  }
  await shot(
    chatPage,
    '02-chat-normal.png',
    '正常多轮会话：3 轮真实流式回答（本机 mock 上游 / Anthropic 协议渠道），用户气泡 + 助手气泡 + 输入框'
  )
  await chatPage.setViewportSize(MOBILE)
  await chatPage.waitForTimeout(600)
  await shot(chatPage, '02-chat-normal-mobile.png', '同一份多轮会话在 390×844 移动视口下的样式')
  await chatPage.setViewportSize(DESKTOP)
  await chatPage.waitForTimeout(400)

  // ---------- 03 10 万字长会话（滚到底部） ----------
  console.log('[03] 10 万字长会话')
  const { session, summary, stats } = buildLongConversation()
  await seedSessions(chatPage, [{ session, summary }])
  await chatPage.reload({ waitUntil: 'domcontentloaded' })
  await chatPage.locator('textarea').last().waitFor({ state: 'visible', timeout: 20_000 })
  await closeSettingsDialog(chatPage)
  const opened = await chatPage.evaluate(async ([title, marker]) => {
    const titleEl = [...document.querySelectorAll('div, span, a, button')].find(
      (el) => el.children.length === 0 && el.textContent.trim() === title
    )
    if (!titleEl) return { error: '侧栏找不到该会话' }
    titleEl.click()
    const deadline = performance.now() + 30_000
    while (performance.now() < deadline) {
      if (document.body.innerText.includes(marker)) break
      await new Promise((resolve) => requestAnimationFrame(resolve))
    }
    return { ok: true }
  }, [session.title, TAIL_MARKER])
  if (opened.error) throw new Error(opened.error)
  // 滚到最底部：滚动容器 = 声明了 overflow-y 且溢出最大的那个元素（桌面/窄屏两种布局都适用）
  const scrolled = await chatPage.evaluate(async () => {
    const findScroller = () => {
      let best = null
      let bestOverflow = 0
      for (const el of document.querySelectorAll('div, main, section, ul')) {
        const style = getComputedStyle(el)
        if (style.overflowY !== 'auto' && style.overflowY !== 'scroll') continue
        const overflow = el.scrollHeight - el.clientHeight
        if (overflow > bestOverflow) {
          bestOverflow = overflow
          best = el
        }
      }
      return best
    }
    const scroller = findScroller()
    if (!scroller) return { error: '找不到滚动容器' }
    for (let index = 0; index < 3; index += 1) {
      scroller.scrollTop = scroller.scrollHeight
      await new Promise((resolve) => requestAnimationFrame(resolve))
    }
    return {
      scrollTop: scroller.scrollTop,
      maxScroll: scroller.scrollHeight - scroller.clientHeight,
      scrollHeight: scroller.scrollHeight,
      clientHeight: scroller.clientHeight,
    }
  })
  if (scrolled.error) throw new Error(scrolled.error)
  await chatPage.waitForTimeout(500)
  await shot(
    chatPage,
    '03-chat-long-100k.png',
    `10 万字长会话（正文 ${stats.totalChars} 字符 / ${stats.messageCount} 条消息）滚到最底部：scrollTop ${scrolled.scrollTop} = maxScroll ${scrolled.maxScroll}`
  )
  await chatPage.setViewportSize(MOBILE)
  await chatPage.waitForTimeout(500)
  await chatPage.evaluate(async () => {
    let best = null
    let bestOverflow = 0
    for (const el of document.querySelectorAll('div, main, section, ul')) {
      const style = getComputedStyle(el)
      if (style.overflowY !== 'auto' && style.overflowY !== 'scroll') continue
      const overflow = el.scrollHeight - el.clientHeight
      if (overflow > bestOverflow) {
        bestOverflow = overflow
        best = el
      }
    }
    if (best) {
      for (let index = 0; index < 3; index += 1) {
        best.scrollTop = best.scrollHeight
        await new Promise((resolve) => requestAnimationFrame(resolve))
      }
    }
  })
  await chatPage.waitForTimeout(400)
  await shot(chatPage, '03-chat-long-100k-mobile.png', '同一份 10 万字长会话在 390×844 移动视口下滚到最底部')
  await chatPage.setViewportSize(DESKTOP)
  await chatPage.waitForTimeout(400)

  // ---------- 04 设置页 ----------
  console.log('[04] 设置页')
  const dialog = await openSection(chatPage, '通用设置')
  await chatPage.waitForTimeout(500)
  await shot(dialog === null ? chatPage : chatPage, '04-settings.png', '设置页（通用设置分区：主题 / 语言 / 朗读音色 / 位置等）')
  await chatPage.setViewportSize(MOBILE)
  await chatPage.waitForTimeout(500)
  await shot(chatPage, '04-settings-mobile.png', '设置页在 390×844 移动视口下的样式')
  await chatPage.setViewportSize(DESKTOP)
  await chatPage.waitForTimeout(400)

  // ---------- 05 数据保护（数据管理 → 本机快照） ----------
  console.log('[05] 数据保护页')
  await openSection(chatPage, '数据管理')
  await chatPage.getByText('本机快照').first().scrollIntoViewIfNeeded()
  await chatPage.waitForTimeout(500)
  await shot(
    chatPage,
    '05-data-protection.png',
    '数据保护：数据管理里的「本机快照」区块 —— 覆盖导入 / 清空 / 恢复前的本机快照与保护点、预览与恢复入口'
  )

  // ---------- 06 导出 / 导入入口 ----------
  console.log('[06] 导出/导入入口')
  await chatPage.getByText('导出所有历史对话').first().scrollIntoViewIfNeeded()
  await chatPage.waitForTimeout(500)
  await shot(
    chatPage,
    '06-import-export.png',
    '导出/导入入口：数据管理里的「导入历史对话」「导出所有历史对话（含加密口令）」，两个入口同屏'
  )

  await chatContext.close()
  await mock.close()
} catch (error) {
  console.error(`截图失败：${error instanceof Error ? (error.stack ?? error.message) : String(error)}`)
  process.exitCode = 1
} finally {
  await browser.close()
  await server.close()
}

const manifest = {
  generatedAt: new Date().toISOString(),
  product: `dist（standard 变体，main.${served.hash}.js）`,
  appUrl: APP_URL,
  dist: DIST,
  outDir: OUT_DIR,
  desktop: `${DESKTOP.width}×${DESKTOP.height}`,
  mobile: `${MOBILE.width}×${MOBILE.height}`,
  shots,
}
await writeFile(path.join(OUT_DIR, 'screenshots.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
console.log(`\n共 ${shots.length} 张 → ${OUT_DIR}`)
for (const item of shots) console.log(`  ${item.path}`)
