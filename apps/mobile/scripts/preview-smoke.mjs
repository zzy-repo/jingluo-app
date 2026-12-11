/**
 * 预览冒烟（Issue #17）：用真实浏览器把 8087 的预览页跑一遍，记录**实测证据**。
 *
 * 为什么需要它：curl 只能证明「服务回了 200」，证明不了「React 挂载成功、Screen 画出来了」。
 * 这个脚本抓 DOM 节点数 / 正文 / 控制台错误，四页 × 四态逐格记录，任何一格渲染崩了都会在输出里出现。
 *
 * 用法（playwright 声明在 apps/mobile，故用 createRequire(import.meta.url) 按本文件解析）：
 *   node apps/mobile/scripts/preview-smoke.mjs [baseUrl]
 */
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { chromium } = require('playwright')

const BASE = process.argv[2] ?? 'http://127.0.0.1:8087'
const PAGES = ['login', 'wallet', 'chat', 'settings']
const STATES = ['normal', 'error', 'loading', 'empty']

const browser = await chromium.launch()
const context = await browser.newContext({ viewport: { width: 390, height: 844 } })
const page = await context.newPage()

const consoleErrors = []
page.on('console', (message) => {
  if (message.type() === 'error') consoleErrors.push(message.text().slice(0, 300))
})
page.on('pageerror', (error) => consoleErrors.push(`pageerror: ${String(error).slice(0, 300)}`))

const snapshot = async () => ({
  nodes: await page.evaluate(() => document.querySelectorAll('*').length),
  text: await page.evaluate(() => document.body.innerText.replace(/\s+/g, ' ').trim()),
})

const report = { catalog: null, cells: [], consoleErrors }

// ① 目录页
await page.goto(`${BASE}/preview`, { waitUntil: 'domcontentloaded' })
await page.waitForSelector('[data-testid="preview-catalog-title"]', { timeout: 180000 })
const catalog = await snapshot()
report.catalog = {
  nodes: catalog.nodes,
  textHead120: catalog.text.slice(0, 120),
  items: await page.evaluate(() =>
    Array.from(document.querySelectorAll('[data-testid^="preview-catalog-item-"]')).map((node) =>
      node.getAttribute('data-testid'),
    ),
  ),
}

// ② 四页 × 四态
for (const id of PAGES) {
  for (const state of STATES) {
    await page.goto(`${BASE}/preview/${id}?state=${state}`, { waitUntil: 'domcontentloaded' })
    const host = `[data-testid="preview-host-${id}-${state}"]`
    let hostFound = true
    try {
      await page.waitForSelector(host, { timeout: 120000 })
    } catch {
      hostFound = false
    }
    await page.waitForTimeout(600)
    const shot = await snapshot()
    report.cells.push({
      id,
      state,
      hostFound,
      nodes: shot.nodes,
      textHead160: shot.text.slice(0, 160),
      chars: shot.text.length,
      boundary: shot.text.includes('渲染失败'),
    })
  }
}

await browser.close()
console.log(JSON.stringify(report, null, 2))
