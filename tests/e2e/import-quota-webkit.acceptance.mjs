// Opt-in Linux WebKit check against the isolated build, not a Safari-device test.
// Linux Playwright's ephemeral context rejects IDB Blob writes even on a blank
// page; a fresh persistent profile models an ordinary browsing session here.
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { webkit } from 'playwright'
import { buildArchive } from '../fixtures/domain05/archive-fixture.mjs'

const url = new URL(process.env.APP_URL ?? 'http://127.0.0.1:8144')
assert.equal(url.hostname, '127.0.0.1', 'Run only against an isolated loopback server')
const options = { locale: 'zh-CN', viewport: { width: 360, height: 820 }, isMobile: true, hasTouch: true }
const ephemeral = process.env.WEBKIT_EPHEMERAL_CONTROL === '1'
const browser = ephemeral ? await webkit.launch() : null
const context = browser
  ? await browser.newContext(options)
  : await webkit.launchPersistentContext(await mkdtemp(join(tmpdir(), 'jingluo-webkit-quota-')), options)
try {
  await context.route('**/*', (route) =>
    new URL(route.request().url()).origin === url.origin
      ? route.continue()
      : route.fulfill({ status: 200, contentType: 'application/json', body: '{}' })
  )
  const page = context.pages()[0] ?? await context.newPage()
  await page.goto(url.href)
  const estimate = await page.evaluate(() => navigator.storage.estimate())
  const zip = buildArchive({ sessionCount: 4, imageBytes: 5 * 1024 * 1024, titlePrefix: '配额浏览器验收' }).zip
  const settings = page.getByRole('button', { name: /^设置(?:\s*\d+)?$/ })
  if (!await settings.isVisible()) await page.getByRole('button', { name: '打开边栏' }).click()
  await settings.click()
  await page.getByTestId('settings-row-data').first().click()
  await page.locator('input[type=file][accept*=zip]').setInputFiles({
    name: 'quota-20MiB.zip', mimeType: 'application/zip', buffer: Buffer.from(zip),
  })
  await page.getByRole('dialog', { name: /确认导入历史对话/ })
    .getByRole('button', { name: '确认导入', exact: true }).click()
  const outcome = await page.getByText(/已导入|文件导入失败|暂时无法确认本机剩余空间|设备剩余空间不足/)
    .last().textContent({ timeout: 15000 })
  const counts = await page.evaluate(() => new Promise((resolve, reject) => {
    const request = indexedDB.open('chat-demo')
    request.onerror = () => reject(request.error)
    request.onsuccess = () => {
      const db = request.result
      const names = ['sessions', 'files', 'sessionsStaging', 'filesStaging']
      const tx = db.transaction(names, 'readonly')
      const reads = names.map((name) => tx.objectStore(name).count())
      tx.onerror = () => { db.close(); reject(tx.error) }
      tx.oncomplete = () => { db.close(); resolve(Object.fromEntries(names.map((name, i) => [name, reads[i].result]))) }
    }
  }))
  console.log(JSON.stringify({ context: ephemeral ? 'ephemeral' : 'persistent', estimate, outcome, counts }))
  assert.match(outcome ?? '', /已导入 4 个会话/)
  assert.deepEqual(counts, { sessions: 4, files: 4, sessionsStaging: 0, filesStaging: 0 })
} finally {
  await context.close()
  await browser?.close()
}
