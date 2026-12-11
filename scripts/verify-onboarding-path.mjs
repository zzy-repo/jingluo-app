/**
 * #113 / #114 端到端验证（清空存储 → 首启 → 按引导 → 填 Key）。
 * 产物：artifacts/fix-onboarding/01..05-*.png + metrics.json
 */
import { chromium } from 'playwright'
import { mkdir, writeFile } from 'node:fs/promises'

const BASE = process.env.BASE ?? 'http://127.0.0.1:8095'
const OUT = 'artifacts/fix-onboarding'
await mkdir(OUT, { recursive: true })

const INIT = () => {
  try {
    localStorage.clear()
  } catch {}
  window.__t = []
  const t0 = performance.now()
  const tick = () => {
    window.__t.push({
      t: Math.round(performance.now() - t0),
      ids: document.querySelectorAll('[data-testid]').length,
      rootLen: document.getElementById('root')?.innerHTML.length ?? -1,
    })
    if (window.__t.length < 600) requestAnimationFrame(tick)
  }
  requestAnimationFrame(tick)
}

const browser = await chromium.launch()
const metrics = {}

const newPage = async (width, { clear = true } = {}) => {
  const context = await browser.newContext({
    viewport: { width, height: width === 360 ? 780 : 844 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
    locale: 'zh-CN',
  })
  const page = await context.newPage()
  const errors = []
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text().slice(0, 200))
  })
  page.on('pageerror', (e) => errors.push(`pageerror ${String(e).slice(0, 200)}`))
  if (clear) await page.addInitScript(INIT)
  return { context, page, errors }
}

const firstContentFrame = async (page) => {
  await page.waitForFunction(() => document.querySelectorAll('[data-testid]').length > 0, null, {
    timeout: 30000,
    polling: 'raf',
  })
  return page.evaluate(() => ({
    ids: document.querySelectorAll('[data-testid]').length,
    testids: Array.from(document.querySelectorAll('[data-testid]')).map((n) => n.getAttribute('data-testid')),
  }))
}

// ── 01 首启第一屏（390）
{
  const { context, page, errors } = await newPage(390)
  await page.goto(`${BASE}/`, { waitUntil: 'commit' })
  const first = await firstContentFrame(page)
  await page.waitForTimeout(2500)
  const state = await page.evaluate(() => ({
    credentialPrompt: document.querySelector('[data-testid="w8.models.credentialPrompt"]') !== null,
    promptText: (document.querySelector('[data-testid="w8.models.credentialPrompt"]')?.innerText ?? '').replace(/\s+/gu, ' ').trim(),
    announcementPopup: document.querySelector('[data-testid="w8.announcements.popup"]') !== null,
    firstFrameIds: null,
  }))
  await page.screenshot({ path: `${OUT}/01-first-launch-390.png` })
  const frames = await page.evaluate(() => window.__t.slice(0, 200))
  metrics['01-first-launch-390'] = {
    firstFrameWithContent: first.ids,
    firstFrameZeroDurationMs: (frames.find((f) => f.ids > 0) ?? { t: null }).t,
    ...state,
    errors: errors.slice(0, 5),
  }

  // 走引导：点「去配置 Key」→ 落到 Key 输入框
  const goButton = page.getByRole('button', { name: '去配置 Key' })
  const hasGo = (await goButton.count()) > 0
  if (hasGo) {
    await goButton.first().click({ timeout: 10000 })
    await page.waitForTimeout(1800)
    const landed = await page.evaluate(() => ({
      path: location.pathname + location.search,
      keyField: document.querySelector('[data-testid="w8.models.fieldApiKey"]') !== null,
      ids: document.querySelectorAll('[data-testid]').length,
      bodyText: (document.body.innerText || '').replace(/\s+/gu, ' ').slice(0, 160),
    }))
    metrics['01b-guide-landing'] = landed
    // 04 用户最终落到能填 Key 的地方（390）
    await page.screenshot({ path: `${OUT}/04-key-entry-390.png` })
  } else {
    metrics['01b-guide-landing'] = { clicked: false, note: '没找到「去配置 Key」按钮' }
  }
  await context.close()
}

// ── 02 直接导航到 /models 的第一帧（冷启动，390）
{
  const { context, page, errors } = await newPage(390)
  await page.goto(`${BASE}/models`, { waitUntil: 'commit' })
  const first = await firstContentFrame(page)
  await page.screenshot({ path: `${OUT}/02-models-first-frame-390.png` })
  const frames = await page.evaluate(() => window.__t.slice(0, 200))
  metrics['02-models-first-frame-390'] = {
    firstFrameWithContent: first.ids,
    preJsZeroMs: (frames.find((f) => f.ids > 0) ?? { t: null }).t,
    sampleTestIds: first.testids.slice(0, 12),
    errors: errors.slice(0, 5),
  }
  await context.close()
}

// ── 03 深链直开 /models?row=deepseek-official（冷启动，390）：首帧就该有 Key 输入框
{
  const { context, page, errors } = await newPage(390)
  await page.goto(`${BASE}/models?row=deepseek-official`, { waitUntil: 'commit' })
  const first = await firstContentFrame(page)
  await page.screenshot({ path: `${OUT}/03-models-deeplink-390.png` })
  const after = await page.evaluate(() => ({
    keyField: document.querySelector('[data-testid="w8.models.fieldApiKey"]') !== null,
    path: location.pathname + location.search,
    ids: document.querySelectorAll('[data-testid]').length,
  }))
  metrics['03-models-deeplink-390'] = {
    firstFrameWithContent: first.ids,
    sampleTestIds: first.testids.slice(0, 12),
    ...after,
    errors: errors.slice(0, 5),
  }

  // 填一个假 Key，看反馈
  const field = page.locator('[data-testid="w8.models.fieldApiKey"]')
  if ((await field.count()) > 0) {
    await field.first().fill('sk-fake-0000-not-a-real-key')
    await page.waitForTimeout(300)
    const confirm = page.getByRole('button', { name: '确认使用' })
    if ((await confirm.count()) > 0) {
      await confirm.first().click({ timeout: 10000 })
      await page.waitForTimeout(2200)
    }
    const result = await page.evaluate(() => ({
      confirmNote: (document.querySelector('[data-testid="w8.models.confirmNote"]')?.textContent ?? '').trim(),
      bodyText: (document.body.innerText || '').replace(/\s+/gu, ' ').slice(0, 220),
    }))
    metrics['03b-fake-key-submit'] = result
    await page.screenshot({ path: `${OUT}/04b-key-submitted-390.png` })
  }
  await context.close()
}

// ── 05 360 档同流程
{
  const { context, page, errors } = await newPage(360)
  await page.goto(`${BASE}/`, { waitUntil: 'commit' })
  await firstContentFrame(page)
  await page.waitForTimeout(2500)
  const prompt = await page.evaluate(
    () => (document.querySelector('[data-testid="w8.models.credentialPrompt"]')?.innerText ?? '').replace(/\s+/gu, ' ').trim(),
  )
  await page.screenshot({ path: `${OUT}/05-first-launch-360.png` })
  const goButton = page.getByRole('button', { name: '去配置 Key' })
  let landed = null
  if ((await goButton.count()) > 0) {
    await goButton.first().click({ timeout: 10000 })
    await page.waitForTimeout(1800)
    landed = await page.evaluate(() => ({
      path: location.pathname + location.search,
      keyField: document.querySelector('[data-testid="w8.models.fieldApiKey"]') !== null,
    }))
    await page.screenshot({ path: `${OUT}/05b-key-entry-360.png` })
  }
  metrics['05-first-launch-360'] = { promptText: prompt, landed, errors: errors.slice(0, 5) }
  await context.close()
}

await writeFile(`${OUT}/metrics.json`, `${JSON.stringify(metrics, null, 2)}\n`, 'utf8')
console.log(JSON.stringify(metrics, null, 2))
await browser.close()
