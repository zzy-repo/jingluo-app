#!/usr/bin/env node
/**
 * 三链路回归 + Tailscale 远程访问验证（一条命令）
 *
 * 覆盖：
 *   1. Web 调试端 8085            —— HTTP 200 + DOM 节点数 ≥100 + pageerror=0 + 真实文案
 *   2. Android 模拟调试端 8086    —— 同上，另加 __JINGLUO_PLATFORM__==='android'、__JINGLUO_HOST__==='web'
 *   3. 部署端 8090 / 8091         —— HTTP 200，且 8091 的 HTML 里含 androidBridge 注入
 *   4. RN APK                     —— 找到产物即用 `aapt2 dump badging` 断言 package / versionCode /
 *                                    非 debuggable；一个产物都找不到才 SKIP(blocked)。搜索路径见
 *                                    `apkSearchDirs()`（含独立 worktree，见下方「为什么搜 worktree」）
 *   5. Tailscale 远程访问         —— 100.x 地址上 :8090/:8091 可达；Tailscale 没跑则 SKIP
 *
 * 用法：
 *   node scripts/verify-chains.mjs [--json] [--timeout <ms>] [--apk <文件或目录>]
 *   --apk              显式指定 APK（文件或目录），优先级最高
 *   JINGLUO_APK_DIR    APK 目录，可用系统路径分隔符列多个
 *   JINGLUO_APK_WORKTREE  独立 worktree 根（默认 D:/repos/jingluo-build）
 *   JINGLUO_AAPT2      aapt2 可执行文件路径（默认按 ANDROID_HOME/build-tools 与 PATH 找）
 *   退出码：0 = 无 FAIL（PASS/SKIP 均算通过本脚本）；1 = 存在 FAIL
 *
 * 说明：8085/8086 是 expo 调试服务器（首次请求要现编译 bundle，故导航超时放宽到 180s）。
 *       本脚本只读，不重启、不停止任何服务。
 */
import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const argv = process.argv.slice(2)
const asJson = argv.includes('--json')
const argOf = (n, f) => {
  const i = argv.indexOf(n)
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : f
}
const NAV_TIMEOUT = Number(argOf('--timeout', '180000'))

const WEB = 'http://127.0.0.1:8085/'
const ANDROID = 'http://127.0.0.1:8086/'
const DEPLOY_WEB = 'http://127.0.0.1:8090/'
const DEPLOY_ANDROID = 'http://127.0.0.1:8091/'
/** 页面出现这些词里的任意一个，就算「渲染出真实文案」 */
const TEXT_KEYS = ['今天有什么可以帮到你', '深度思考', '快速模式', '鲸落', '欢迎']

const run = (cmd, args, opts = {}) =>
  new Promise((resolve) => {
    const child = spawn(cmd, args, { shell: false, windowsHide: true, ...opts })
    let out = ''
    child.stdout?.on('data', (d) => (out += d))
    child.stderr?.on('data', (d) => (out += d))
    child.on('error', () => resolve({ code: 127, out }))
    child.on('exit', (code) => resolve({ code: code ?? 1, out }))
  })

/** curl 取 body+状态码（--noproxy：本机/Tailscale 地址绝不能走系统代理） */
const httpGet = async (url, maxTime = 15) => {
  const r = await run('curl', ['-s', '--noproxy', '*', '--max-time', String(maxTime), '-w', '\n__JL_STATUS__%{http_code}', url])
  if (r.code !== 0) return { ok: false, status: 0, body: '', error: `curl 退出码 ${r.code}` }
  const m = /\n__JL_STATUS__(\d+)$/.exec(r.out)
  const status = m ? Number(m[1]) : 0
  const body = m ? r.out.slice(0, m.index) : r.out
  return { ok: status > 0, status, body }
}

// ---------------------------------------------------------------- 浏览器链路

const measure = async (page, url) => {
  const pageErrors = []
  page.on('pageerror', (e) => pageErrors.push(String(e?.message ?? e)))
  const t0 = Date.now()
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT })
  // 等真实文案出现（DOM 数是稳定判据，但要先确认首屏已经装配出来）
  await page.waitForFunction(
    (keys) => keys.some((k) => (document.body?.innerText ?? '').includes(k)),
    TEXT_KEYS,
    { timeout: NAV_TIMEOUT },
  )
  // 采样：首屏会有挂载/动画抖动（实测同一页面 100→96→126），取多次采样里的峰值作为稳定节点数
  const samples = []
  for (let i = 0; i < 6; i += 1) {
    samples.push(await page.evaluate(() => document.querySelectorAll('*').length))
    await page.waitForTimeout(600)
  }
  const info = await page.evaluate(() => ({
    text: (document.body?.innerText ?? '').replace(/\s+/g, ' ').trim().slice(0, 120),
    platform: window.__JINGLUO_PLATFORM__ ?? null,
    host: window.__JINGLUO_HOST__ ?? null,
  }))
  const keyword = TEXT_KEYS.find((k) => info.text.includes(k)) ?? null
  return { ms: Date.now() - t0, samples, dom: Math.max(...samples), pageErrors, keyword, ...info }
}

const browserChain = async (browser, { name, url, expectPlatform }) => {
  const http = await httpGet(url, 30)
  const chain = { name, url, status: 'FAIL', evidence: {}, failures: [] }
  chain.evidence.http = http.status
  if (http.status !== 200) {
    chain.failures.push(`HTTP ${http.status}（期望 200；调试服务器可能没起）`)
    return chain
  }
  const ctx = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1280, height: 800 } })
  const page = await ctx.newPage()
  try {
    const m = await measure(page, url)
    chain.evidence = {
      http: http.status,
      dom: m.dom,
      samples: m.samples,
      pageErrors: m.pageErrors.length,
      firstPageError: m.pageErrors[0] ?? null,
      keyword: m.keyword,
      text: m.text,
      platform: m.platform,
      host: m.host,
      loadMs: m.ms,
    }
    if (m.dom < 100) chain.failures.push(`DOM 节点数 ${m.dom} < 100（首屏没装配出来？）`)
    if (m.pageErrors.length > 0) chain.failures.push(`pageerror ${m.pageErrors.length} 个：${m.pageErrors[0]}`)
    if (m.keyword === null) chain.failures.push(`页面没出现预期文案（${TEXT_KEYS.join('/')}），实际首屏：${m.text}`)
    if (expectPlatform) {
      if (m.platform !== expectPlatform.platform) chain.failures.push(`__JINGLUO_PLATFORM__=${JSON.stringify(m.platform)}，期望 '${expectPlatform.platform}'`)
      if (m.host !== expectPlatform.host) chain.failures.push(`__JINGLUO_HOST__=${JSON.stringify(m.host)}，期望 '${expectPlatform.host}'`)
    }
  } catch (e) {
    chain.failures.push(`浏览器侧异常：${String(e?.message ?? e).split('\n')[0]}`)
  } finally {
    await ctx.close().catch(() => {})
  }
  chain.status = chain.failures.length === 0 ? 'PASS' : 'FAIL'
  return chain
}

// ---------------------------------------------------------------- 部署端

const deployChain = async () => {
  const chain = { name: '部署端 8090 / 8091（dist/ 旧产物）', status: 'FAIL', evidence: {}, failures: [] }
  const web = await httpGet(DEPLOY_WEB)
  const android = await httpGet(DEPLOY_ANDROID)
  const bridgeHits = (android.body.match(/androidBridge/g) ?? []).length
  const webBridgeHits = (web.body.match(/androidBridge/g) ?? []).length
  chain.evidence = {
    web8080: web.status,
    android8091: android.status,
    androidBridgeIn8091: bridgeHits,
    androidBridgeIn8090: webBridgeHits,
    htmlBytes: Buffer.byteLength(android.body),
  }
  if (web.status !== 200) chain.failures.push(`:8090 HTTP ${web.status}（期望 200）`)
  if (android.status !== 200) chain.failures.push(`:8091 HTTP ${android.status}（期望 200）`)
  if (bridgeHits < 1) chain.failures.push('8091 返回的 HTML 里没有 androidBridge 注入')
  chain.status = chain.failures.length === 0 ? 'PASS' : 'FAIL'
  return chain
}

// ---------------------------------------------------------------- APK

/**
 * 为什么搜 worktree：RN APK 这条链是**在独立 worktree 里** `assembleRelease` 出来的
 * （`D:/repos/jingluo-build`，主树留着干净给 web/门禁用）。旧版只看主树
 * `apps/mobile/android`，于是「APK 明明存在」却被判成 `SKIP(blocked)：无 .apk 产物`。
 * 搜索顺序（前面的优先，全部都能被环境变量覆盖）：
 *   1. `--apk <文件或目录>`                      显式指定
 *   2. 主树 `apps/mobile/android/app/build/outputs/apk/{release,debug}`
 *   3. `JINGLUO_APK_DIR`（可列多个，系统路径分隔符）
 *   4. `JINGLUO_APK_WORKTREE`（默认 `D:/repos/jingluo-build`）下的同一条相对路径
 *   5. 主树 `artifacts/`（历史发布目录，兼容保留）
 */
const APK_VARIANTS = ['release', 'debug']
const APK_OUTPUT_REL = ['apps', 'mobile', 'android', 'app', 'build', 'outputs', 'apk']

const apkSearchDirs = () => {
  const dirs = []
  const push = (dir) => {
    if (!dir) return
    const full = path.resolve(ROOT, dir)
    if (!dirs.includes(full)) dirs.push(full)
  }
  push(argOf('--apk', null))
  for (const v of APK_VARIANTS) push(path.join(...APK_OUTPUT_REL, v))
  for (const dir of String(process.env.JINGLUO_APK_DIR ?? '').split(path.delimiter)) push(dir.trim())
  const worktree = process.env.JINGLUO_APK_WORKTREE || 'D:/repos/jingluo-build'
  for (const v of APK_VARIANTS) push(path.join(worktree, ...APK_OUTPUT_REL, v))
  push('artifacts')
  return dirs
}

const collectApks = (dir, out, depth = 0) => {
  let stat
  try {
    stat = fs.statSync(dir)
  } catch {
    return
  }
  if (stat.isFile()) {
    if (dir.toLowerCase().endsWith('.apk')) out.push(dir)
    return
  }
  if (depth > 4) return
  let entries
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      // intermediates / .gradle 里全是构建中间件，翻它既慢又不会放最终产物
      if (entry.name === 'intermediates' || entry.name === '.gradle') continue
      collectApks(full, out, depth + 1)
    } else if (entry.name.toLowerCase().endsWith('.apk')) {
      out.push(full)
    }
  }
}

/** aapt2 候选路径：本机实测优先（ANDROID_HOME → 常见 SDK 根 → PATH） */
const aapt2Candidates = () => {
  const list = []
  const add = (p) => {
    if (p && !list.includes(p)) list.push(p)
  }
  const exe = process.platform === 'win32' ? 'aapt2.exe' : 'aapt2'
  add(process.env.JINGLUO_AAPT2)
  const sdks = [
    process.env.ANDROID_HOME,
    process.env.ANDROID_SDK_ROOT,
    'D:/android-sdk',
    path.join(os.homedir(), 'AppData', 'Local', 'Android', 'Sdk'),
    path.join(os.homedir(), '.dsh', 'tools', 'build-tools-34'),
  ]
  for (const sdk of sdks) {
    if (!sdk) continue
    let versions = []
    try {
      versions = fs.readdirSync(path.join(sdk, 'build-tools')).sort().reverse()
    } catch {
      versions = []
    }
    if (versions.length === 0) add(path.join(sdk, exe))
    for (const v of versions) add(path.join(sdk, 'build-tools', v, exe))
  }
  add(exe)
  return list
}

const findAapt2 = () => aapt2Candidates().find((c) => !path.isAbsolute(c) || fs.existsSync(c)) ?? null

/** 解析 `aapt2 dump badging` 输出（只看它对外承诺的那几个字段） */
const parseBadging = (out) => {
  const line = out.split('\n').find((l) => l.startsWith('package:')) ?? ''
  const field = (key) => new RegExp(`${key}='([^']*)'`).exec(line)?.[1] ?? null
  return {
    packageName: field('name'),
    versionCode: Number(field('versionCode')) || null,
    versionName: field('versionName'),
    // aapt2 只在 application 元素带 android:debuggable="true" 时输出这一行
    debuggable: out.split('\n').some((l) => l.startsWith('application-debuggable')),
    launchableActivity:
      (out.split('\n').find((l) => l.startsWith('launchable-activity:')) ?? '').replace(/^launchable-activity:\s*/, '').slice(0, 160) ||
      null,
  }
}

const readJsonFile = (rel) => {
  try {
    return JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'))
  } catch {
    return null
  }
}

const sha256Of = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')

const apkChain = async () => {
  const chain = { name: 'RN APK', status: 'SKIP', evidence: {}, failures: [] }

  const searched = apkSearchDirs()
  const apks = []
  for (const dir of searched) collectApks(dir, apks)
  const unique = [...new Set(apks)]
  const stamp = (f) => {
    try {
      return fs.statSync(f).mtimeMs
    } catch {
      return 0
    }
  }
  unique.sort((a, b) => stamp(b) - stamp(a))
  const shown = (f) => (f.startsWith(ROOT) ? path.relative(ROOT, f).split(path.sep).join('/') : f.split(path.sep).join('/'))

  chain.evidence = {
    searched: searched.filter((d) => fs.existsSync(d)).map(shown),
    apks: unique.map(shown),
  }
  if (unique.length === 0) {
    chain.status = 'SKIP'
    chain.evidence.reason = 'blocked：RN APK 链路未通，无 .apk 产物（已搜 --apk / 主树 / JINGLUO_APK_DIR / worktree / artifacts）'
    return chain
  }

  const apk = unique[0]
  const sizeBytes = fs.statSync(apk).size
  const identity = readJsonFile('config/appIdentity.json')
  const pkg = readJsonFile('package.json')
  // 允许的包名：生产包名（config/appIdentity.json）+ RN 实验室包名（app.config.ts 的 RNLAB=1 一次性覆盖）
  // config-single-source-allow: 身份断言（允许集合）不是第二份真源；取值与 apps/mobile/app.config.ts 的 RNLAB_APPLICATION_ID 一致，同 scripts/lib/appIdentity.mjs 口径
  const expectedPackages = [identity?.applicationId, 'com.example.jingluo.rnlab'].filter(Boolean)

  chain.evidence = {
    ...chain.evidence,
    apk: shown(apk),
    sizeBytes,
    sha256: sha256Of(apk),
    expectedPackages,
    expectedVersion: pkg?.version ?? null,
    expectedVersionCode: pkg?.androidVersionCode ?? null,
  }

  const aapt2 = findAapt2()
  let badging = null
  if (aapt2) {
    const r = await run(aapt2, ['dump', 'badging', apk])
    if (r.code === 0) badging = parseBadging(r.out)
    else chain.evidence.aapt2Error = `aapt2 dump badging 退出码 ${r.code}：${r.out.split('\n')[0]}`
  }
  chain.evidence.aapt2 = aapt2

  // 零依赖交叉校验（deploy/dl-release/apk-manifest.mjs 直接解二进制 AXML，不依赖 aapt2）
  let zeroDep = null
  try {
    const { inspectApkDebugState } = await import('../deploy/dl-release/apk-manifest.mjs')
    const r = inspectApkDebugState(apk)
    zeroDep = {
      packageName: r.info?.packageName ?? null,
      versionName: r.info?.versionName ?? null,
      versionCode: r.info?.versionCode ?? null,
      debuggable: r.debuggable,
      reason: r.reason ?? null,
    }
  } catch (e) {
    chain.evidence.zeroDepError = String(e?.message ?? e).split('\n')[0]
  }

  const bad = badging ?? {}
  const packageName = bad.packageName ?? zeroDep?.packageName ?? null
  const versionCode = bad.versionCode ?? zeroDep?.versionCode ?? null
  const versionName = bad.versionName ?? zeroDep?.versionName ?? null
  const debuggable = bad.debuggable === true || zeroDep?.debuggable === true
  chain.evidence.badging = { packageName, versionCode, versionName, debuggable, launchableActivity: bad.launchableActivity ?? null }
  chain.evidence.zeroDep = zeroDep

  if (packageName === null) chain.failures.push('解析不出 APK 的 package 名（aapt2 与零依赖解析都没给出来）')
  else if (!expectedPackages.includes(packageName)) {
    chain.failures.push(`package=${packageName}，不在允许集合 ${expectedPackages.join(' / ')}（config/appIdentity.json 或 RN 实验室包名）`)
  }
  if (versionCode === null) chain.failures.push('解析不出 APK 的 versionCode')
  else if (pkg?.androidVersionCode !== undefined && versionCode !== pkg.androidVersionCode) {
    chain.failures.push(`versionCode=${versionCode} ≠ 根 package.json androidVersionCode=${pkg.androidVersionCode}（产物与真源不同版本）`)
  }
  if (versionName !== null && pkg?.version !== undefined && versionName !== pkg.version) {
    chain.failures.push(`versionName=${versionName} ≠ 根 package.json version=${pkg.version}（产物与真源不同版本）`)
  }
  if (badging === null) chain.failures.push('拿不到 aapt2 dump badging 输出，无法断言包身份（可用 JINGLUO_AAPT2 指路）')
  if (debuggable) chain.failures.push('APK 是 debuggable 构建（aapt2 badging 输出 application-debuggable 或 AXML 里 debuggable=true）')

  chain.status = chain.failures.length === 0 ? 'PASS' : 'FAIL'
  chain.evidence.reason =
    chain.status === 'PASS'
      ? `package=${packageName} versionName=${versionName} versionCode=${versionCode} 非 debuggable，${(sizeBytes / 1024 / 1024).toFixed(1)} MiB`
      : `发现 ${unique.length} 个 .apk，但 ${chain.failures.length} 项断言不通过`
  return chain
}

// ---------------------------------------------------------------- Tailscale

const tailscaleChain = async () => {
  const chain = { name: 'Tailscale 远程访问 :8090/:8091', status: 'SKIP', evidence: {}, failures: [] }
  const r = await run('tailscale', ['ip', '-4'])
  const ip = (r.out.match(/\b(100\.\d{1,3}\.\d{1,3}\.\d{1,3})\b/) ?? [])[1] ?? null
  chain.evidence.tailscaleIp = ip
  if (r.code !== 0 || !ip) {
    chain.status = 'SKIP'
    chain.evidence.reason = ip ? 'tailscale ip -4 失败' : 'Tailscale 未运行 / 未分配 100.x 地址'
    return chain
  }
  const a = await httpGet(`http://${ip}:8090/`, 10)
  const b = await httpGet(`http://${ip}:8091/`, 10)
  const bridgeHits = (b.body.match(/androidBridge/g) ?? []).length
  chain.evidence = { tailscaleIp: ip, web8090: a.status, android8091: b.status, androidBridgeIn8091: bridgeHits }
  if (a.status !== 200) chain.failures.push(`http://${ip}:8090/ HTTP ${a.status}（期望 200）`)
  if (b.status !== 200) chain.failures.push(`http://${ip}:8091/ HTTP ${b.status}（期望 200）`)
  if (bridgeHits < 1) chain.failures.push(`http://${ip}:8091/ 的 HTML 里没有 androidBridge 注入`)
  chain.status = chain.failures.length === 0 ? 'PASS' : 'FAIL'
  return chain
}

// ---------------------------------------------------------------- main

const main = async () => {
  const started = Date.now()
  const result = {
    repo: ROOT,
    branch: (await run('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: ROOT })).out.trim(),
    commit: (await run('git', ['rev-parse', '--short', 'HEAD'], { cwd: ROOT })).out.trim(),
    at: new Date().toISOString(),
    chains: [],
    status: 'PASS',
  }

  const deploy = await deployChain()
  const apk = await apkChain()
  const tailscale = await tailscaleChain()
  let web = { name: 'Web 调试端 8085', status: 'FAIL', evidence: {}, failures: [] }
  let android = { name: 'Android 模拟调试端 8086', status: 'FAIL', evidence: {}, failures: [] }

  const { chromium } = await import('playwright')
  const browser = await chromium.launch()
  try {
    web = await browserChain(browser, { name: 'Web 调试端 8085', url: WEB })
    android = await browserChain(browser, {
      name: 'Android 模拟调试端 8086',
      url: ANDROID,
      expectPlatform: { platform: 'android', host: 'web' },
    })
  } finally {
    await browser.close().catch(() => {})
  }

  result.chains = [web, android, deploy, apk, tailscale]
  result.status = result.chains.some((c) => c.status === 'FAIL') ? 'FAIL' : 'PASS'
  result.durationMs = Date.now() - started

  if (asJson) {
    console.log(JSON.stringify(result, null, 2))
    process.exit(result.status === 'PASS' ? 0 : 1)
  }

  console.log('==== 三链路回归 + Tailscale ====')
  console.log(`仓库: ${result.repo}  分支: ${result.branch}  提交: ${result.commit}`)
  console.log('')
  result.chains.forEach((c, i) => {
    const e = c.evidence
    console.log(`[${i + 1}/5] ${c.name}  →  ${c.status}`)
    switch (c.name) {
      case 'Web 调试端 8085':
        console.log(`  证据: HTTP ${e.http} | DOM ${e.dom}（采样 ${JSON.stringify(e.samples)}）| pageerror ${e.pageErrors} | 文案「${e.keyword ?? '未命中'}」| 加载 ${(e.loadMs / 1000).toFixed(1)}s`)
        break
      case 'Android 模拟调试端 8086':
        console.log(`  证据: HTTP ${e.http} | DOM ${e.dom}（采样 ${JSON.stringify(e.samples)}）| pageerror ${e.pageErrors} | 文案「${e.keyword ?? '未命中'}」`)
        console.log(`        __JINGLUO_PLATFORM__=${JSON.stringify(e.platform)}  __JINGLUO_HOST__=${JSON.stringify(e.host)}`)
        break
      case '部署端 8090 / 8091（dist/ 旧产物）':
        console.log(`  证据: :8090 HTTP ${e.web8080}（androidBridge 出现 ${e.androidBridgeIn8090} 次，应为 0）| :8091 HTTP ${e.android8091}（androidBridge 出现 ${e.androidBridgeIn8091} 次，应 ≥1）| HTML ${e.htmlBytes}B`)
        break
      case 'RN APK':
        console.log(`  ${e.reason}`)
        if (e.badging) {
          console.log(
            `  证据(${e.aapt2 ? 'aapt2 dump badging' : 'aapt2 缺失'}): package=${e.badging.packageName} | versionName=${e.badging.versionName} | versionCode=${e.badging.versionCode} | debuggable=${e.badging.debuggable} | ${(e.sizeBytes / 1024 / 1024).toFixed(1)} MiB`,
          )
          console.log(`  产物: ${e.apk}`)
          console.log(`  sha256: ${e.sha256}`)
          if (e.zeroDep?.debuggable !== undefined) {
            console.log(`  交叉校验(零依赖解 AXML): debuggable=${e.zeroDep.debuggable} | package=${e.zeroDep.packageName} | versionCode=${e.zeroDep.versionCode}`)
          }
        } else if (e.searched?.length) {
          console.log(`  已搜目录: ${e.searched.join(' | ')}`)
        }
        break
      default:
        console.log(`  Tailscale IP ${e.tailscaleIp ?? '—'} | :8090 HTTP ${e.web8090 ?? '—'} | :8091 HTTP ${e.android8091 ?? '—'}（androidBridge ${e.androidBridgeIn8091 ?? 0} 次）${e.reason ? ` | ${e.reason}` : ''}`)
    }
    if (c.failures?.length) for (const f of c.failures) console.log(`  ✗ ${f}`)
  })
  console.log('')
  const pass = result.chains.filter((c) => c.status === 'PASS').length
  const fail = result.chains.filter((c) => c.status === 'FAIL').length
  const skip = result.chains.filter((c) => c.status === 'SKIP').length
  console.log(`合计: PASS ${pass} / FAIL ${fail} / SKIP ${skip}  用时 ${(result.durationMs / 1000).toFixed(1)}s`)
  console.log(`总判定: ${result.status}`)
  process.exit(result.status === 'PASS' ? 0 : 1)
}

main().catch((e) => {
  console.error(`verify-chains FAIL：${e?.stack ?? e}`)
  process.exit(1)
})
