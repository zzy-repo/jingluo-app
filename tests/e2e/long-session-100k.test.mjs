// [layer: e2e | 依赖: 真 chromium + 刚构建的标准产物 dist（不需要 API Key / 上游） | 耗时: 40~80 秒]
//
// 10 万字长会话的**浏览器实测**（W12-05）。这是本仓第一条真正在浏览器里量「长会话」的用例：
// 以前的 long-session 覆盖只有 tests/unit/chat-context-budget-long-session.test.mjs，
// 它量的是「上下文字节 / token 估算」，**没有真实页面、没有真实渲染、没有真实滚动**。
//
//   node tests/e2e/long-session-100k.test.mjs          # 先 pnpm build 出 dist（本用例不自动构建）
//   DIST_DIR=/path/to/dist node tests/e2e/long-session-100k.test.mjs
//
// 前置守卫（三条，全部走仓库既有实现，不另写一套）：
//   1) requireDist     —— dist/index.html 不存在 → SKIP(env)，不出假绿
//   2) verifyDist      —— 产物种类必须是 standard、且不得比 src/** 旧（陈旧产物 = SKIP(env)）
//   3) verifyAppUrl    —— 端口上 serve 的必须就是这一份产物（main.<hash>.js 一致）
//
// 数据：tests/e2e/long-session-lib.mjs 生成**同一份** ≥10 万字会话（确定性 PRNG，同 seed 同输出），
// 直接写进真实 IndexedDB（复用 tests/fixtures/domain01-02/idb-fault.mjs 的 seedSessions），
// 不靠 UI 发消息攒历史 —— 攒 10 万字要跑几十轮 mock 流式，量出来的数字反而混进了模拟上游的抖动。
//
// 量三件事（就是任务书要求的三个数）：
//   A 首屏可交互时间 —— 导航开始 → 输入框可聚焦、可上屏（不是「DOMContentLoaded」）
//   B 打开 10 万字会话 —— 点击 → 历史渲染到**末条**（靠尾标记确认）+ 滚动条真的溢出 + 两帧稳定
//   C 滚到底部的帧耗时 —— 逐帧推进 scrollTop 到最底部，记录每帧间隔的 p50 / p95 / 最长帧
//   D 输入框可正常输入 —— 真键盘输入 + 取回 value 逐字比对
//
// 全部断言在真 chromium 里跑真产物，数字打到 stdout（报告里的数字就是这里的输出）。
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { requireDist, serveDist } from '../helpers/runtime.mjs'
import { verifyAppUrl, verifyDist } from '../helpers/env.mjs'
import { seedSessions } from '../fixtures/domain01-02/idb-fault.mjs'
import { TAIL_MARKER, buildLongConversation } from './long-session-lib.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '../..')
const DIST = await requireDist(process.env.DIST_DIR || path.join(ROOT, 'dist'))
verifyDist(DIST, { variant: 'standard' })

const failures = []
const evidence = []
const ok = (message) => console.log(`  ok  ${message}`)
const bad = (message) => {
  failures.push(message)
  console.error(`  ✗   ${message}`)
}
const note = (message) => {
  evidence.push(message)
  console.log(`  ·   ${message}`)
}
const check = (condition, passMessage, failMessage) => (condition ? ok(passMessage) : bad(failMessage))
const round = (value) => Math.round(value * 10) / 10

/** 页面内工具：找「真正的滚动容器」= 声明了 overflow-y 且溢出量最大的那个元素。
 *  不用 CSS Module 的类名（`container-<hash>` 每次构建都会变），也不假设桌面/窄屏哪一层在滚
 *  —— 窄屏（<768）滚动换手给了内层 `.scroll`，两套布局同一段代码都要能找对。 */
const IN_PAGE_HELPERS = () => {
  window.__w1205 = {
    findScroller() {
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
    },
    /** 侧栏会话项：标题元素的 onClick 在祖先上，直接点标题即可（事件冒泡） */
    findSessionTitle(title) {
      for (const el of document.querySelectorAll('div, span, a, button')) {
        if (el.children.length === 0 && el.textContent.trim() === title) return el
      }
      return null
    },
    frame() {
      return new Promise((resolve) => requestAnimationFrame(resolve))
    },
  }
}

const server = await serveDist(DIST, { port: process.env.PORT || 0 })
const APP_URL = server.url
const served = await verifyAppUrl(APP_URL, DIST, { variant: 'standard' })
note(`被测产物：${DIST} → ${APP_URL}（main.${served.hash}.js，variant=${served.variant}）`)

const { session, summary, stats } = buildLongConversation()
note(
  `生成会话：${stats.messageCount} 条消息（${stats.rounds} 轮问答），正文 ${stats.totalChars} 字符` +
    `（用户 ${stats.userChars} + 助手 ${stats.assistantChars}）`
)

const browser = await chromium.launch()

try {
  const context = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1280, height: 800 } })
  const page = await context.newPage()
  const pageErrors = []
  const consoleErrors = []
  page.on('pageerror', (error) => pageErrors.push(error.message))
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text())
  })
  await page.addInitScript(IN_PAGE_HELPERS)

  /**
   * App 启动时会调 `ensureApiKey()`：没配 Key → 自动打开「设置 → 数据管理」。那是一层全屏遮罩。
   * 不关掉会有两个后果：① 后面的 page.click 被 overlay 拦下（Playwright 报 intercepts pointer events）
   * ② 量长会话时页面底下还压着一层模态，数字不干净。
   * 光「点一下关闭按钮」不够：弹窗是**挂载后**才出现的（reload 返回时 React 还没跑 ensureApiKey），
   * 所以这里轮询到「没有 role=dialog 为止」，而不是只试一次。
   */
  const closeSettingsDialog = async () => {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      if ((await page.locator('[role="dialog"]').count()) === 0) return true
      const close = page.getByRole('button', { name: '关闭', exact: true })
      if ((await close.count()) > 0) {
        await close.first().click({ timeout: 5_000 }).catch(() => {})
      }
      await page
        // 等终态（弹窗从 DOM 上消失），不用固定 sleep：docs/TESTING-POLICY.md §11.5
        .waitForFunction(() => document.querySelectorAll('[role="dialog"]').length === 0, null, { timeout: 2_000 })
        .catch(() => {})
    }
    return (await page.locator('[role="dialog"]').count()) === 0
  }

  // ---------- A 首屏可交互 ----------
  console.log('[A] 首屏可交互（导航 → 输入框可输入）')
  await page.goto(APP_URL, { waitUntil: 'domcontentloaded' })
  await page.locator('textarea').last().waitFor({ state: 'visible', timeout: 20_000 })
  const input = page.locator('textarea').last()
  /** performance.now() = 相对导航开始的毫秒数（不用 Node 侧墙钟，避开 Playwright 往返开销）。
   *  必须在关弹窗**之前**取：关弹窗是本用例的步骤，不是首屏的一部分。 */
  const firstInteractiveMs = await page.evaluate(() => performance.now())
  await closeSettingsDialog()
  const paint = await page.evaluate(() => {
    const entries = performance.getEntriesByType('paint')
    const at = (name) => entries.find((entry) => entry.name === name)?.startTime ?? null
    const nav = performance.getEntriesByType('navigation')[0]
    return {
      firstPaint: at('first-paint'),
      firstContentfulPaint: at('first-contentful-paint'),
      domContentLoaded: nav?.domContentLoadedEventEnd ?? null,
      load: nav?.loadEventEnd ?? null,
    }
  })
  check(
    firstInteractiveMs < 5_000,
    `首屏可交互 ${round(firstInteractiveMs)}ms（输入框已可见）`,
    `首屏可交互 ${round(firstInteractiveMs)}ms 超过 5000ms`
  )
  note(
    `首屏：first-paint ${round(paint.firstPaint ?? 0)}ms / FCP ${round(paint.firstContentfulPaint ?? 0)}ms / ` +
      `DCL ${round(paint.domContentLoaded ?? 0)}ms / load ${round(paint.load ?? 0)}ms / 可输入 ${round(firstInteractiveMs)}ms`
  )
  check(
    (await input.isEditable()) && (await input.getAttribute('disabled')) === null,
    '首屏输入框可编辑（不是 disabled 占位）',
    '首屏输入框不可编辑'
  )

  // ---------- 注入 10 万字会话 ----------
  console.log('[数据] 注入 10 万字会话到真实 IndexedDB')
  await seedSessions(page, [{ session, summary }])
  const seeded = await page.evaluate(async (id) => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('chat-demo')
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    const stored = await new Promise((resolve, reject) => {
      const tx = db.transaction(['sessions'], 'readonly')
      const request = tx.objectStore('sessions').get(id)
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    db.close()
    const chars = (stored?.messages ?? []).reduce(
      (sum, m) => sum + (typeof m.content === 'string' ? m.content.length : 0) +
        (m.blocks ?? []).reduce((inner, b) => inner + (typeof b.text === 'string' ? b.text.length : 0), 0),
      0
    )
    return { messageCount: stored?.messages?.length ?? 0, chars }
  }, session.id)
  check(
    seeded.chars >= 100_000,
    `IndexedDB 里真的存下了 ${seeded.chars} 字符 / ${seeded.messageCount} 条消息（≥10 万）`,
    `注入后只有 ${seeded.chars} 字符，没有达到 10 万字`
  )

  // 刷新一次：让侧栏会话列表从库里读出来（列表是在启动时扫摘要的）
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.locator('textarea').last().waitFor({ state: 'visible', timeout: 20_000 })
  const dialogClosed = await closeSettingsDialog()
  check(dialogClosed, '测量前设置弹窗已关闭（页面底下没有遮罩）', '设置弹窗关不掉，测量会在模态后面进行')
  const listVisible = await page.getByText(session.title, { exact: true }).count()
  check(listVisible > 0, `重启后侧栏列表里能看到「${session.title}」`, '重启后列表里没有这份会话')

  // ---------- B 打开 10 万字会话 ----------
  console.log('[B] 打开 10 万字会话 → 历史渲染到末条')
  const opened = await page.evaluate(async ([title, marker]) => {
    const helper = window.__w1205
    const titleEl = helper.findSessionTitle(title)
    if (!titleEl) return { error: '侧栏找不到会话标题' }
    const startedAt = performance.now()
    titleEl.click()
    const deadline = startedAt + 30_000
    let rendered = false
    while (performance.now() < deadline) {
      const scroller = helper.findScroller()
      const hasTail = document.body.innerText.includes(marker)
      if (hasTail && scroller && scroller.scrollHeight > scroller.clientHeight + 20) {
        rendered = true
        break
      }
      await helper.frame()
    }
    // 两帧：等虚拟列表在首帧之后补量行高 / 稳定布局，否则量到的是「中间态」
    await helper.frame()
    await helper.frame()
    const scroller = helper.findScroller()
    return {
      ms: performance.now() - startedAt,
      rendered,
      scrollHeight: scroller?.scrollHeight ?? 0,
      clientHeight: scroller?.clientHeight ?? 0,
      scrollTop: scroller?.scrollTop ?? 0,
      domNodes: document.querySelectorAll('*').length,
      messageNodes: document.querySelectorAll('[class*="message" i]').length,
      textLength: document.body.innerText.length,
    }
  }, [session.title, TAIL_MARKER])

  check(!opened.error, `点击会话后进入会话页（${round(opened.ms ?? 0)}ms）`, `打开失败：${opened.error ?? '未知'}`)
  check(opened.rendered === true, `历史渲染到末条（尾标记「${TAIL_MARKER}」已出现在 DOM）`, '历史没有渲染到末条')
  check(
    opened.scrollHeight > opened.clientHeight + 100,
    `滚动容器真的溢出：scrollHeight ${opened.scrollHeight}px > clientHeight ${opened.clientHeight}px`,
    `滚动容器没有溢出（${opened.scrollHeight} / ${opened.clientHeight}）`
  )
  check(
    opened.ms < 3_000,
    `打开 10 万字会话到可读 ${round(opened.ms)}ms（< 3000ms）`,
    `打开 10 万字会话耗时 ${round(opened.ms)}ms（> 3000ms）`
  )
  check(
    opened.domNodes < 5_000,
    `DOM 节点数 ${opened.domNodes}（虚拟化生效：与历史条数无关）`,
    `DOM 节点数 ${opened.domNodes} 过高，虚拟化可能失效`
  )
  note(
    `打开会话：${round(opened.ms)}ms / DOM 节点 ${opened.domNodes} 个 / ` +
      `滚动内容 ${opened.scrollHeight}px（可视 ${opened.clientHeight}px）/ body 文本 ${opened.textLength} 字符`
  )

  // ---------- C 滚到底部的帧耗时 ----------
  console.log('[C] 从顶部滚到最底部，逐帧记录帧间隔与每帧脚本耗时')
  const scroll = await page.evaluate(async () => {
    const helper = window.__w1205
    const scroller = helper.findScroller()
    if (!scroller) return { error: '找不到滚动容器' }

    const stats = (values) => {
      const sorted = [...values].sort((a, b) => a - b)
      const at = (p) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? 0
      return { n: sorted.length, p50: at(0.5), p95: at(0.95), max: sorted.at(-1) ?? 0 }
    }

    // 环境基线：不滚动、只等下 40 帧，量出这台机器 headless chromium 的 rAF 节拍。
    // 为什么必须有这一项：headless 里 rAF 不一定 60Hz（实测本机 ≈30Hz）。没有基线，
    // 「帧间隔 33ms」会被误读成「应用每帧掉一帧」。
    const idle = []
    let last = performance.now()
    for (let index = 0; index < 40; index += 1) {
      const now = await new Promise((resolve) => requestAnimationFrame(resolve))
      idle.push(now - last)
      last = now
    }

    scroller.scrollTop = 0
    await helper.frame()
    const longTasks = []
    const observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) longTasks.push(Math.round(entry.duration))
    })
    try {
      observer.observe({ entryTypes: ['longtask'] })
    } catch {
      // 老内核没有 longtask，忽略（帧间隔与每帧脚本耗时仍然是主证据）
    }

    const budget = 2_000
    const frames = []
    const work = []
    const startedAt = performance.now()
    let previous = startedAt
    await new Promise((resolve) => {
      const step = (now) => {
        const stepStart = performance.now()
        frames.push(now - previous)
        previous = now
        const maxScroll = scroller.scrollHeight - scroller.clientHeight
        const progress = Math.min(1, (now - startedAt) / budget)
        scroller.scrollTop = Math.round(maxScroll * progress)
        // 强制同步布局/绘制管线：不加这一读，scrollTop 的代价会被推迟到下一帧，量不到
        void scroller.scrollHeight
        work.push(performance.now() - stepStart)
        if (progress >= 1) {
          resolve()
          return
        }
        requestAnimationFrame(step)
      }
      requestAnimationFrame(step)
    })
    const elapsed1 = performance.now() - startedAt
    // 第二遍（反向：底 → 顶），这一遍**不强制读 scrollHeight**：用来排除「测量动作本身
    // （每帧一次同步布局）把帧吃掉」的可能。两遍帧间隔一致 → 掉帧来自渲染管线，不是测量 artifact。
    const reverse = []
    {
      const start2 = performance.now()
      let previous2 = start2
      await new Promise((resolve) => {
        const step = (now) => {
          reverse.push(now - previous2)
          previous2 = now
          const progress = Math.min(1, (now - start2) / 1_200)
          const max = scroller.scrollHeight - scroller.clientHeight
          scroller.scrollTop = Math.round(max * (1 - progress))
          if (progress >= 1) {
            resolve()
            return
          }
          requestAnimationFrame(step)
        }
        requestAnimationFrame(step)
      })
    }
    // 收尾：再滚回最底部 + 等两帧（虚拟列表会在这两帧里补量行高 → scrollHeight 会变），
    // 三个数必须**同一次**读，否则拿旧 maxScroll 比新 scrollTop 会误判「没到底」。
    scroller.scrollTop = scroller.scrollHeight
    await helper.frame()
    scroller.scrollTop = scroller.scrollHeight
    await helper.frame()
    observer.disconnect()
    const finalScrollHeight = scroller.scrollHeight
    const finalClientHeight = scroller.clientHeight
    const finalScrollTop = scroller.scrollTop
    return {
      frames: frames.length,
      elapsedMs: elapsed1,
      interval: stats(frames),
      reverse: stats(reverse),
      work: stats(work),
      over32: frames.filter((value) => value > 32).length,
      over50: frames.filter((value) => value > 50).length,
      longTasks,
      idle: stats(idle),
      reachedBottom: finalScrollTop + finalClientHeight >= finalScrollHeight - 4,
      scrollTop: finalScrollTop,
      scrollHeight: finalScrollHeight,
      clientHeight: finalClientHeight,
      maxScroll: finalScrollHeight - finalClientHeight,
    }
  })

  check(!scroll.error, '滚动测量完成', `滚动测量失败：${scroll.error ?? '未知'}`)
  check(
    scroll.reachedBottom === true,
    `真的滚到底部：scrollTop ${scroll.scrollTop} = maxScroll ${scroll.maxScroll}（容差 4px）`,
    `没有滚到底部：scrollTop ${scroll.scrollTop} / maxScroll ${scroll.maxScroll}`
  )
  check(
    scroll.work.p95 <= 50,
    `每帧脚本+布局耗时 p50 ${round(scroll.work.p50)}ms / p95 ${round(scroll.work.p95)}ms / 最长 ${round(scroll.work.max)}ms（p95 ≤ 50ms）`,
    `每帧脚本耗时 p95 ${round(scroll.work.p95)}ms / 最长 ${round(scroll.work.max)}ms 超过 50ms`
  )
  check(
    scroll.work.max <= 200,
    `单帧脚本最长 ${round(scroll.work.max)}ms ≤ 200ms（无长卡顿帧）`,
    `单帧脚本最长 ${round(scroll.work.max)}ms 超过 200ms`
  )
  note(
    `滚动第一遍：${scroll.frames} 帧 / ${round(scroll.elapsedMs)}ms 从顶到底（${scroll.scrollHeight}px 内容，可视 ${scroll.clientHeight}px）；` +
      `帧间隔 p50 ${round(scroll.interval.p50)}ms / p95 ${round(scroll.interval.p95)}ms / 最长 ${round(scroll.interval.max)}ms，` +
      `>32ms ${scroll.over32} 帧，>50ms ${scroll.over50} 帧；` +
      `反向第二遍（不强制布局）帧间隔 p50 ${round(scroll.reverse.p50)}ms；` +
      `每帧脚本+布局 p50 ${round(scroll.work.p50)}ms / p95 ${round(scroll.work.p95)}ms / 最长 ${round(scroll.work.max)}ms；` +
      `环境 rAF 基线（不滚动）p50 ${round(scroll.idle.p50)}ms；` +
      `longtask ${scroll.longTasks.length ? scroll.longTasks.join('/') + 'ms' : '0 条'}`
  )
  if (scroll.idle.p50 > 25) {
    note(
      `注：本机 headless chromium 的空转 rAF 就是 ${round(scroll.idle.p50)}ms 一帧（≈${Math.round(1000 / scroll.idle.p50)}Hz），` +
        '所以「帧间隔」这一列被 vsync 节拍主导；判断应用本身卡不卡，看上面的「每帧脚本+布局」这一列'
    )
  }

  // ---------- D 输入框可正常输入 ----------
  console.log('[D] 输入框可正常输入')
  check(await closeSettingsDialog(), '输入前页面无模态遮罩', '输入前仍有模态遮罩')
  const typed = '长会话滚到底之后输入框仍然能打字：这一段是浏览器里真键盘敲进去的。'
  const textarea = page.locator('textarea').last()
  await textarea.click()
  const typeStartedAt = Date.now()
  await page.keyboard.type(typed, { delay: 0 })
  const typeMs = Date.now() - typeStartedAt
  const value = await textarea.inputValue()
  check(value === typed, `输入框回读一致（${value.length} 字符，含标点与全角冒号）`, `输入框内容不一致：${JSON.stringify(value.slice(0, 60))}`)
  const sendButton = page.getByRole('button', { name: '发送' }).first()
  check(
    (await sendButton.count()) > 0 && (await sendButton.isEnabled()),
    '发送按钮存在且可用（输入后未被禁用）',
    '发送按钮不可用'
  )
  note(`输入：${typed.length} 字符键盘输入耗时 ${typeMs}ms（delay=0，含 IPC）`)

  // ---------- 日志面：不能有未捕获异常 ----------
  check(pageErrors.length === 0, '无未捕获异常（pageerror = 0）', `有未捕获异常：${pageErrors.slice(0, 3).join(' | ')}`)
  if (consoleErrors.length > 0) {
    note(`console.error ${consoleErrors.length} 条（前 2 条）：${consoleErrors.slice(0, 2).join(' | ')}`)
  }

  await context.close()
} catch (error) {
  failures.push(`用例异常：${error instanceof Error ? (error.stack ?? error.message) : String(error)}`)
} finally {
  await browser.close()
  await server.close()
}

console.log(`\n${failures.length === 0 ? 'PASS' : 'FAIL'} tests/e2e/long-session-100k.test.mjs`)
if (evidence.length > 0) {
  console.log('实测数字：')
  for (const item of evidence) console.log(`  · ${item}`)
}
if (failures.length > 0) {
  for (const failure of failures) console.error(`  ✗ ${failure}`)
  process.exit(1)
}
