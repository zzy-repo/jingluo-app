#!/usr/bin/env node
/**
 * Issue #77 / #78 的**浏览器验收取证**脚本（RN Web，端口 8164）。
 *
 * 只做三件事：打开三个夹具会话（完整态 / 首字等待态 / 可续写态）→ 按 390 / 360 两档截图 →
 * 把「看到了什么」量成可复核的字段（正文片段、动作行四颗按钮的 testID 计数、`pageErrors`）。
 * 不判对错、不改 src：判定写在 `tests/unit/p0-77-78-reply-extras.test.mjs` 与报告里。
 *
 * 前置：
 *   cd apps/mobile && EXPO_PUBLIC_REPLY_FIXTURE=reply pnpm exec expo start --web --port 8164
 *   （夹具会话由 `apps/mobile/src/dev/replyFixture.ts` 播种，见该文件头的边界说明）
 *
 * 用法：
 *   node apps/mobile/scripts/shot-reply-extras.mjs            # 默认 http://127.0.0.1:8164
 *   node apps/mobile/scripts/shot-reply-extras.mjs --out=output/playwright/77-78 --widths=390,360
 */
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { chromium } from 'playwright'

const argv = process.argv.slice(2)
const opt = (name, fallback) => {
  const index = argv.indexOf(`--${name}`)
  return index >= 0 && argv[index + 1] !== undefined ? argv[index + 1] : fallback
}

const BASE = opt('base', process.env.SHOT_BASE ?? 'http://127.0.0.1:8164')
const OUT = opt('out', process.env.SHOT_OUT ?? 'output/playwright/77-78')
const WIDTHS = opt('widths', '390,360')
  .split(',')
  .map((value) => Number.parseInt(value.trim(), 10))

const HEIGHTS = { 390: 844, 360: 800 }

/** 与 `apps/mobile/src/dev/replyFixture.ts` 里的常量逐字一致（改了那边要同步） */
const SESSIONS = {
  done: 'f1c7a000-0000-4000-8000-000000000077',
  waiting: 'f1c7a000-0000-4000-8000-000000000078',
  continue: 'f1c7a000-0000-4000-8000-000000000079',
}

const IDS = {
  copy: 'w8.chat.messageCopy',
  readAloud: 'w8.chat.messageReadAloud',
  regenerate: 'w8.chat.messageRegenerate',
  continue: 'w8.chat.messageContinue',
}

const count = async (page, testid) => page.locator(`[data-testid="${testid}"]`).count()

const probe = async (page) => {
  const text = await page.evaluate(() => document.body.innerText.replace(/\s+/g, ' ').trim())
  return {
    text,
    nodes: await page.evaluate(() => document.querySelectorAll('*').length),
    buttons: {
      copy: await count(page, IDS.copy),
      readAloud: await count(page, IDS.readAloud),
      regenerate: await count(page, IDS.regenerate),
      continue: await count(page, IDS.continue),
    },
    overflow: await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth
    ),
  }
}

const report = { base: BASE, rows: [] }
await mkdir(OUT, { recursive: true })

const browser = await chromium.launch()
try {
  for (const width of WIDTHS) {
    const height = HEIGHTS[width] ?? 800
    const context = await browser.newContext({
      viewport: { width, height },
      deviceScaleFactor: 2,
      isMobile: true,
      hasTouch: true,
      locale: 'zh-CN',
    })
    const page = await context.newPage()
    const pageErrors = []
    page.on('pageerror', (error) => pageErrors.push(String(error).slice(0, 300)))
    page.on('console', (message) => {
      if (message.type() === 'error') {
        pageErrors.push(`console: ${message.text().slice(0, 300)}`)
      }
    })

    /* ① 完整态：折叠标题 + 来源胶囊 + 动作行（复制 / 朗读 / 重新生成） */
    await page.goto(`${BASE}/?sessionId=${SESSIONS.done}`, { waitUntil: 'domcontentloaded' })
    await page.waitForSelector(`[data-testid="${IDS.copy}"]`, { timeout: 240000 })
    await page.waitForTimeout(1200)
    const doneFolded = await probe(page)
    await page.screenshot({ path: path.join(OUT, `${width}-done-folded.png`), fullPage: false })

    /* ② 同一条消息点开折叠标题（「已思考（用时 3 秒）」）→ 时间线展开 */
    let expanded = null
    const title = page.getByText('已思考', { exact: false }).first()
    if ((await title.count()) > 0) {
      await title.click({ timeout: 5000 }).catch(() => undefined)
      await page.waitForTimeout(600)
      expanded = await probe(page)
      await page.screenshot({ path: path.join(OUT, `${width}-done-expanded.png`), fullPage: false })
    }

    /* ③ 首字等待态：发问后、回复前 */
    await page.goto(`${BASE}/?sessionId=${SESSIONS.waiting}`, { waitUntil: 'domcontentloaded' })
    await page.waitForSelector(`[data-testid="${IDS.copy}"]`, { timeout: 240000 }).catch(() => undefined)
    await page.waitForTimeout(1500)
    const waiting = await probe(page)
    await page.screenshot({ path: path.join(OUT, `${width}-waiting.png`), fullPage: false })

    /* ④ 可续写态：动作行多一颗「继续生成」 */
    await page.goto(`${BASE}/?sessionId=${SESSIONS.continue}`, { waitUntil: 'domcontentloaded' })
    await page.waitForSelector(`[data-testid="${IDS.copy}"]`, { timeout: 240000 }).catch(() => undefined)
    await page.waitForTimeout(1200)
    const continued = await probe(page)
    await page.screenshot({ path: path.join(OUT, `${width}-continue.png`), fullPage: false })

    report.rows.push({ width, height, pageErrors, doneFolded, expanded, waiting, continued })
    await context.close()
  }
} finally {
  await browser.close()
}

await writeFile(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2), 'utf8')
console.log(JSON.stringify(report, null, 2))
