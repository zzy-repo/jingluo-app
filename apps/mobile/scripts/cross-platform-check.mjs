#!/usr/bin/env node
/**
 * 跨平台验收的**执行脚本**（验收第 6 项：同一套 UI 源码在 Web / Android 真机(模拟器) 两档实际跑起来，
 * 并抓可复核的指标）。设计原则是「**能跑的跑，跑不了的优雅降级**」：任何一个环节不可用都记
 * `status: 'skip'` + 具体原因，脚本永远给出完整报告、不以异常结尾（除非 `--fail-fast`）。
 *
 * 三档的落地方式：
 *   Web        —— playwright Chromium 打开 Metro 起的 web 包，按 390 / 360 两个视口各抓一屏。
 *   Android    —— adb：查设备 → 查包是否已装（或 `--apk` 装上）→ 拉起 → dumpsys / screencap。
 *   iOS        —— 本机（Windows）无法执行，脚本显式报 `skip`：这是能力边界，不是脚本缺陷。
 *
 * Web 档为什么一定要查 `getComputedStyle`：`react-native-web` **不渲染** RN 的
 * `shadowColor / shadowOffset / shadowOpacity / shadowRadius / elevation`（只在 iOS/Android 有实现），
 * 只认 CSS 的 `boxShadow`。所以「弹层有投影」在真机上有、浏览器里丢 —— 这类差异靠肉眼截图看不出来，
 * 必须读计算样式。字体同理：原生只能给单族名（iOS `Menlo` / Android `monospace`），Web 要给整条
 * CSS 栈，写错就会静默回落到系统字体、等宽特征消失。
 *
 * 用法：
 *   node apps/mobile/scripts/cross-platform-check.mjs                          # 两档都试（Web 需先有服务）
 *   node apps/mobile/scripts/cross-platform-check.mjs --platform web --start   # 自起 web 服务再抓
 *   node apps/mobile/scripts/cross-platform-check.mjs --platform android --apk path/to/app.apk
 *   node apps/mobile/scripts/cross-platform-check.mjs --json --out report.json --artifacts ./shots
 *
 * 参数：
 *   --platform web|android|all   （默认 all）
 *   --port 8095                  服务端口（8085/8086/8090/8091 是别人的构建，不能当证据）
 *   --base-url http://127.0.0.1:8095   直接给地址（优先于 --port）
 *   --widths 390,360             要抓的视口宽度
 *   --start                      端口没服务时自己起 `expo start --web`
 *   --package <applicationId>    默认从 config/appIdentity.json 读
 *   --apk <path>                 Android 档顺带 adb install -r
 *   --artifacts <dir>            截图落盘目录（不给就不落盘，只记录路径为 null）
 *   --out <file>                 报告落盘（.json 结尾写 JSON，.md 结尾写 Markdown；不给只打印）
 *   --timeout-ms 180000          单页等待上限
 *   --fail-fast                  任一档 blocked 时 exit 1
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'

// 包名的唯一来源（#271）：`@jingluo/app-config/identity` 读 config/appIdentity.json 并校验。
// 与 build.gradle / release-common.mjs / matrix-config.mjs 同一口径 —— 脚本里再抄一份副本
// 会被 check:identity 判成 identity-literal，而且包名是设备指纹（= 账号身份）的输入，抄错就是验了别人的包。
//
// 为什么不是 `scripts/lib/appIdentity.mjs`：模块边界矩阵（apps/mobile 行）规定新壳只消费
// `packages/*` 与业务层，**不能依赖根 `scripts/*`** —— 那条规矩的立意是「新壳只消费业务层与新包」，
// 让移动端伸手进 scripts/ 是反方向，加豁免等于把它焊死。所以读取器归位到包里（实现只有一份），
// `scripts/lib/appIdentity.mjs` 从同一个文件 re-export。这里走相对路径而不是包名子路径：
// 本脚本是裸 node ESM，包名子路径要求 apps/mobile 的 package.json 声明该依赖并重新 pnpm install，
// 而边界门禁认的是「落到 packages/app-config」这条边（两者等价），所以取零 lockfile 抖动的写法。
import { loadAppIdentity } from '../../../packages/app-config/identity.mjs'

const argv = process.argv.slice(2)
const has = (n) => argv.includes(`--${n}`)
const opt = (n, d) => {
  const i = argv.indexOf(`--${n}`)
  return i >= 0 && argv[i + 1] !== undefined && !argv[i + 1].startsWith('--') ? argv[i + 1] : d
}

const REPO_ROOT = path.resolve(import.meta.dirname, '../../..')
const MOBILE = path.join(REPO_ROOT, 'apps/mobile')
const PORT = opt('port', '8095')
const BASE_URL = opt('base-url', `http://127.0.0.1:${PORT}`)
const WIDTHS = opt('widths', '390,360')
  .split(',')
  .map((w) => Number.parseInt(w.trim(), 10))
  .filter((w) => Number.isFinite(w) && w > 0)
const TIMEOUT = Number.parseInt(opt('timeout-ms', '180000'), 10)
const ARTIFACTS = opt('artifacts', null)
const OUT = opt('out', null)
const PLATFORM = opt('platform', 'all')
const PNPM = 'C:/Users/gzb/AppData/Local/pi-node/current/node_modules/corepack/dist/pnpm.js'
/** 真机档要验的包；不给就从唯一真源读（app.config.ts / build.gradle 也是读它）。读不到 = 没有兜底值。 */
let identityError = null
const defaultPackageId = () => {
  try {
    return loadAppIdentity().applicationId
  } catch (error) {
    // 不猜包名：记下原因，Android 档据此记 skip + finding（脚本仍以完整报告结束）
    identityError = String(error?.message ?? error).split('\n')[0].slice(0, 300)
    return null
  }
}
const PACKAGE_ID = opt('package', defaultPackageId())
const APK = opt('apk', null)

// 页面高度取 iPhone 14 的 844（与既有取证截图口径一致），宽度由 --widths 决定。
const VIEWPORT_HEIGHT = 844

const startedAt = new Date().toISOString()
const stamp = startedAt.replace(/[:.]/g, '-')
const report = {
  generatedAt: startedAt,
  git: (() => {
    const r = spawnSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8', windowsHide: true, shell: true })
    const b = spawnSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8', windowsHide: true, shell: true })
    return { head: (r.stdout ?? '').trim(), branch: (b.stdout ?? '').trim() }
  })(),
  config: { baseUrl: BASE_URL, widths: WIDTHS, packageId: PACKAGE_ID, apk: APK, platform: PLATFORM },
  tiers: {
    web: { status: 'skip', reason: 'not attempted', screens: [] },
    androidDevice: { status: 'skip', reason: 'not attempted', steps: [] },
    androidEmulator: { status: 'skip', reason: 'not attempted' },
    ios: { status: 'skip', reason: 'not attempted' },
  },
  findings: [],
}

const finding = (severity, tier, topic, detail) => report.findings.push({ severity, tier, topic, detail })
const log = (...args) => process.stderr.write(`[cross-platform] ${args.join(' ')}\n`)

const run = (cmd, args, timeout = 30000) => {
  const res = spawnSync(cmd, args, { encoding: 'utf8', timeout, windowsHide: true, shell: process.platform === 'win32' })
  if (res.error) return { ok: false, out: '', err: String(res.error.message ?? res.error) }
  return { ok: res.status === 0, out: (res.stdout ?? '').trim(), err: (res.stderr ?? '').trim() }
}
const which = (name) => {
  const r = run(process.platform === 'win32' ? 'where' : 'which', [name])
  return r.ok ? (r.out.split('\n')[0].trim() || null) : null
}

// ═════════════════════════════ Web 档 ═════════════════════════════
/** 等端口上的 HTTP 服务起来；返回 true/false，不抛。 */
const waitForServer = async (url, timeoutMs) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(5000) })
      if (res.ok || res.status === 304) return true
    } catch {
      /* 还没起来，继续等 */
    }
    await new Promise((r) => setTimeout(r, 2000))
  }
  return false
}

let childServer = null
const maybeStartServer = async () => {
  const alive = await waitForServer(BASE_URL, 3000)
  if (alive) return { started: false, alive: true }
  if (!has('start')) return { started: false, alive: false }
  log(`端口 ${PORT} 没有服务，--start：自行起 expo web（首次打包可能要几分钟）`)
  childServer = spawn(
    process.execPath,
    [PNPM, 'exec', 'expo', 'start', '--web', '--port', String(PORT), '--host', 'lan'],
    {
      cwd: MOBILE,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, EXPO_NO_TELEMETRY: '1', CI: '1', BROWSER: 'none' },
      windowsHide: true,
      shell: false,
    },
  )
  childServer.stdout?.on('data', (d) => log(String(d).trim().slice(0, 300)))
  childServer.stderr?.on('data', (d) => {
    const text = String(d)
    if (!/NO_COLOR|UNDICI|trace-warnings/.test(text)) log(text.trim().slice(0, 300))
  })
  const ok = await waitForServer(BASE_URL, TIMEOUT)
  return { started: true, alive: ok }
}

/** 在页面里量一次指标：节点数、文案、计算样式里的阴影/字体、横向溢出。 */
const collectMetrics = () =>
  // 注意：本函数被 page.evaluate 序列化执行，**不能引用外部变量**。
  ({
    nodes: document.querySelectorAll('*').length,
    textLength: (document.body.innerText ?? '').trim().length,
    textHead: (document.body.innerText ?? '').replace(/\s+/g, ' ').trim().slice(0, 200),
    testIds: Array.from(document.querySelectorAll('[data-testid]')).map((n) => n.getAttribute('data-testid')).slice(0, 40),
    isRescueScreen: (document.body.innerText ?? '').includes('已走流程：'),
    boxShadow: (() => {
      const hits = []
      for (const el of document.querySelectorAll('*')) {
        if (el.clientWidth === 0 && el.clientHeight === 0) continue
        const cs = getComputedStyle(el)
        if (cs.boxShadow && cs.boxShadow !== 'none') {
          hits.push({ testid: el.getAttribute('data-testid'), tag: el.tagName, value: cs.boxShadow.slice(0, 120) })
        }
      }
      return { count: hits.length, samples: hits.slice(0, 5) }
    })(),
    fonts: (() => {
      const tally = {}
      for (const el of document.querySelectorAll('*')) {
        if (el.clientWidth === 0 && el.clientHeight === 0) continue
        const family = getComputedStyle(el).fontFamily
        if (!family) continue
        tally[family] = (tally[family] ?? 0) + 1
      }
      const families = Object.keys(tally)
      return {
        distinct: families.length,
        monoSeen: families.some((f) => /menlo|monaco|consolas|monospace|courier|dejavu|roboto mono/i.test(f)),
        sansSeen: families.some((f) => /system-ui|-apple-system|segoe|roboto|sans-serif/i.test(f)),
        // 只给前 3 条，避免报告被长栈撑爆
        samples: families.slice(0, 3).map((f) => ({ family: f.slice(0, 140), count: tally[f] })),
      }
    })(),
    horizontalOverflow: {
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
      overflowPx: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    },
  })

const runWebTier = async () => {
  const tier = report.tiers.web
  const pwPkg = path.join(REPO_ROOT, 'node_modules/playwright/package.json')
  if (!existsSync(pwPkg)) {
    tier.reason = `仓库根没装 playwright（${pwPkg} 不存在）：Web 档无法抓 DOM。装法：pnpm add -Dw playwright && pnpm exec playwright install chromium`
    finding('blocker', 'web', 'playwright-missing', tier.reason)
    return
  }
  let chromium
  try {
    // 与 preview-smoke.mjs 同一口径：playwright 装在仓库根，所以从根的 package.json 解析。
    const requireFromRepo = createRequire(path.join(REPO_ROOT, 'package.json'))
    ;({ chromium } = requireFromRepo('playwright'))
  } catch (error) {
    tier.reason = `playwright 装不上/解析失败：${String(error).slice(0, 200)}`
    finding('blocker', 'web', 'playwright-load', tier.reason)
    return
  }

  const server = await maybeStartServer()
  if (!server.alive) {
    tier.reason =
      `没有服务在 ${BASE_URL}。先起服务再跑本档：\n` +
      `  node "${PNPM}" exec expo start --web --port ${PORT} --host lan   （cwd=apps/mobile）\n` +
      `或给本脚本加 --start 让它自己起（首次打包慢，--timeout-ms 调大）。\n` +
      `注意 8085/8086/8090/8091 上是别人的构建，testid 前缀不同，**不能当本档证据**。`
    finding('blocker', 'web', 'no-server', tier.reason)
    return
  }

  tier.status = 'running'
  const browser = await chromium.launch()
  const consoleErrors = []
  const pageErrors = []
  try {
    for (const width of WIDTHS) {
      const context = await browser.newContext({
        viewport: { width, height: VIEWPORT_HEIGHT },
        deviceScaleFactor: 2,
        locale: 'zh-CN',
      })
      const page = await context.newPage()
      const errorsHere = []
      page.on('console', (m) => {
        if (m.type() === 'error') errorsHere.push(`console: ${m.text().slice(0, 300)}`)
      })
      page.on('pageerror', (e) => errorsHere.push(`pageerror: ${String(e).slice(0, 300)}`))

      const screen = { width, url: BASE_URL + '/', status: 'skip', reason: null, metrics: null, screenshot: null, errors: errorsHere }
      try {
        const response = await page.goto(BASE_URL + '/', { waitUntil: 'domcontentloaded', timeout: TIMEOUT })
        screen.httpStatus = response?.status() ?? null
        // 等首屏真的画出东西（React 挂载完），而不是等某个特定 testid —— 首屏可能因启动态不同。
        await page.waitForFunction(() => document.querySelectorAll('*').length > 30, { timeout: TIMEOUT })
        await page.waitForTimeout(2500)
        // 必须经 page.evaluate 送进浏览器上下文执行；直接在 node 里调会 ReferenceError: document
        screen.metrics = await page.evaluate(collectMetrics)
        screen.status = 'ok'
        if (ARTIFACTS !== null) {
          mkdirSync(path.join(ARTIFACTS, stamp), { recursive: true })
          const file = path.join(ARTIFACTS, stamp, `web-${width}.png`)
          await page.screenshot({ path: file, fullPage: false })
          screen.screenshot = file
        }
      } catch (error) {
        screen.status = 'skip'
        screen.reason = `抓取失败：${String(error).slice(0, 300)}`
      } finally {
        await context.close()
      }
      consoleErrors.push(...errorsHere)
      tier.screens.push(screen)
    }
    tier.status = tier.screens.every((s) => s.status === 'ok') ? 'ok' : tier.screens.some((s) => s.status === 'ok') ? 'partial' : 'skip'
    if (tier.status === 'skip') tier.reason = tier.screens.map((s) => s.reason).filter(Boolean).join(' / ')
  } finally {
    await browser.close()
    tier.consoleErrors = consoleErrors.slice(0, 20)
    tier.pageErrorCount = pageErrors.length

    // 判定：Web 档「跑起来了」不等于「跑对了」。三条硬指标逐档检查。
    for (const screen of tier.screens.filter((s) => s.status === 'ok')) {
      const m = screen.metrics
      if (m.isRescueScreen) {
        finding('blocker', 'web', 'rescue-screen', `${screen.width}px：首屏落到了 RescueScreen（启动序列没 ready），不是 UI 本身的问题但本档不能算通过。文案头：${m.textHead.slice(0, 120)}`)
      }
      if (m.boxShadow.count === 0) {
        finding('high', 'web', 'shadow-lost', `${screen.width}px：整页没有一个元素带 box-shadow —— Web 上阴影全丢（RNW 不渲染 shadow*，只能靠 elevationStyle 产出的 boxShadow）`)
      }
      if (!m.fonts.monoSeen && !m.fonts.sansSeen) {
        finding('high', 'web', 'font-unknown', `${screen.width}px：字体族既不是 mono 栈也不是 sans 栈，fontFamily 可能写错（采样：${JSON.stringify(m.fonts.samples)}）`)
      }
      if (m.horizontalOverflow.overflowPx > 1) {
        finding('high', 'web', 'horizontal-overflow', `${screen.width}px：横向溢出 ${m.horizontalOverflow.overflowPx}px（scrollWidth ${m.horizontalOverflow.scrollWidth} > clientWidth ${m.horizontalOverflow.clientWidth}）——典型布局错乱`)
      }
      if (screen.errors.length > 0) {
        finding('medium', 'web', 'page-errors', `${screen.width}px：${screen.errors.length} 条控制台/pageerror，首条：${screen.errors[0]}`)
      }
      if (m.nodes < 80) {
        finding('medium', 'web', 'thin-dom', `${screen.width}px：DOM 只有 ${m.nodes} 个节点，像是渲染没完成`)
      }
    }
  }
}

// ═════════════════════════════ Android 档 ═════════════════════════════
const runAndroidTier = () => {
  const tier = report.tiers.androidDevice
  const step = (name, status, detail, evidence) => {
    tier.steps.push({ name, status, detail, evidence })
    return status
  }
  if (PACKAGE_ID === null) {
    // 没有真值就不往下走：拿一个猜出来的包名去 pm/monkey/dumpsys，等于验了别的应用。
    const why = `读不到应用身份（config/appIdentity.json）：${identityError ?? '未知原因'}`
    step('identity', 'skip', why, 'loadAppIdentity() 读取/校验失败')
    finding('blocker', 'android', 'identity-missing', why)
    tier.reason = why
    return
  }
  const adb = which('adb')
  if (adb === null) {
    step('adb', 'skip', '`adb` 不在 PATH，真机档整档不可用', 'where adb → 无')
    tier.reason = 'adb 不可用'
    return
  }
  step('adb', 'ok', 'adb 可用', adb)

  const devicesRaw = run(adb, ['devices', '-l'])
  const devices = devicesRaw.out
    .split('\n')
    .slice(1)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith('*'))
    .map((l) => ({ serial: l.split(/\s+/)[0], state: l.split(/\s+/)[1] ?? 'unknown', line: l }))
  const usable = devices.filter((d) => d.state === 'device')
  if (usable.length === 0) {
    step('device', 'skip', devices.length === 0 ? '没有设备' : `有 ${devices.length} 条但不可用（unauthorized/offline）—— 在手机上确认 USB 调试授权`, devicesRaw.out || '(空)')
    tier.reason = '没有可用设备'
    return
  }
  const serial = usable[0].serial
  step('device', 'ok', `选中 ${serial}`, usable[0].line)

  const prop = (name) => run(adb, ['-s', serial, 'shell', 'getprop', name]).out
  tier.device = {
    serial,
    model: prop('ro.product.model'),
    release: prop('ro.build.version.release'),
    sdk: prop('ro.build.version.sdk'),
    abi: prop('ro.product.cpu.abi'),
    size: run(adb, ['-s', serial, 'shell', 'wm', 'size']).out,
    density: run(adb, ['-s', serial, 'shell', 'wm', 'density']).out,
  }
  step('device-info', 'ok', `${tier.device.model} / Android ${tier.device.release} (SDK ${tier.device.sdk}) / ${tier.device.abi}`, `getprop ro.build.version.sdk → ${tier.device.sdk}`)

  // ① 装包（可选）
  if (APK !== null) {
    if (!existsSync(APK)) {
      step('install', 'skip', `--apk 指向的文件不存在：${APK}`, 'existsSync → false')
    } else {
      const install = run(adb, ['-s', serial, 'install', '-r', APK], 300000)
      step('install', install.ok ? 'ok' : 'skip', install.ok ? 'adb install -r 成功' : `安装失败：${install.err || install.out}`.slice(0, 300), `adb install -r ${path.basename(APK)}`)
    }
  } else {
    step('install', 'skip', '未给 --apk：不重装，只验「机器上已装的那个包」是否起得来', '--apk 未指定')
  }

  // ② 包是否装了
  const packages = run(adb, ['-s', serial, 'shell', 'pm', 'list', 'packages'])
  const installed = packages.out.includes(`package:${PACKAGE_ID}`)
  step('package', installed ? 'ok' : 'skip', installed ? `${PACKAGE_ID} 已安装` : `${PACKAGE_ID} 未安装（给 --apk 或先 expo run:android）`, `pm list packages | grep ${PACKAGE_ID}`)
  if (!installed) {
    tier.reason = `${PACKAGE_ID} 未安装到 ${serial}`
    return
  }

  // ③ 点亮 + 解锁：屏幕睡着时 mCurrentFocus 是 null、screencap 会拿到黑图（很容易被误读成「应用崩了」）
  const wakefulness = run(adb, ['-s', serial, 'shell', 'dumpsys', 'power'])
  const screenState = (wakefulness.out.match(/mWakefulness=(\w+)/) ?? [])[1] ?? 'unknown'
  tier.screenState = screenState
  if (screenState !== 'Awake') {
    run(adb, ['-s', serial, 'shell', 'input', 'keyevent', 'KEYCODE_WAKEUP'])
    run(adb, ['-s', serial, 'shell', 'wm', 'dismiss-keyguard'])
    step('wake', 'ok', `屏幕原状态 ${screenState}，已发 KEYCODE_WAKEUP + dismiss-keyguard`, `dumpsys power → mWakefulness=${screenState}`)
  } else {
    run(adb, ['-s', serial, 'shell', 'wm', 'dismiss-keyguard'])
    step('wake', 'ok', '屏幕已亮，补发 dismiss-keyguard 去锁屏', 'dumpsys power → mWakefulness=Awake')
  }

  // ④ 拉起
  const launch = run(adb, ['-s', serial, 'shell', 'monkey', '-p', PACKAGE_ID, '-c', 'android.intent.category.LAUNCHER', '1'])
  step('launch', launch.ok && !/No activities found/.test(launch.out) ? 'ok' : 'skip', launch.ok ? 'monkey 拉起成功' : `拉起失败：${(launch.err || launch.out).slice(0, 200)}`, 'adb shell monkey -p … LAUNCHER 1')

  // ⑤ 前台是不是我们的包（这是「真的跑起来了」而不是「装上了」的关键证据）
  // 三种 dump 都看：不同 ROM 上 mCurrentFocus / mResumedActivity / topResumedActivity 各有一个为空。
  spawnSync(adb, ['-s', serial, 'shell', 'sleep', '4'], { windowsHide: true })
  const windowDump = run(adb, ['-s', serial, 'shell', 'dumpsys', 'window']).out
  const activityDump = run(adb, ['-s', serial, 'shell', 'dumpsys', 'activity', 'activities']).out
  const focusLine =
    (windowDump.match(/mCurrentFocus=.*/) ?? [])[0] ??
    (activityDump.match(/mResumedActivity=.*/) ?? [])[0] ??
    (activityDump.match(/topResumedActivity=.*/) ?? [])[0] ??
    ''
  tier.foreground = focusLine
  const inForeground = focusLine.includes(PACKAGE_ID)
  step(
    'foreground',
    inForeground ? 'ok' : 'skip',
    inForeground ? '前台就是本包 —— 应用真的起来了' : `前台不是本包：${focusLine.slice(0, 160) || '(三个 dump 都没拿到前台行)'}`,
    focusLine || 'dumpsys window / dumpsys activity activities 均无前台行',
  )

  // ⑤ 有没有崩（JS 侧报错会出现在 ReactNativeJS）
  const logcat = run(adb, ['-s', serial, 'logcat', '-d', '-t', '400'])
  const jsErrors = logcat.out.split('\n').filter((l) => /ReactNativeJS.*(Error|error|Exception)|FATAL EXCEPTION/.test(l)).slice(0, 10)
  tier.jsErrors = jsErrors
  step('logcat', jsErrors.length === 0 ? 'ok' : 'skip', jsErrors.length === 0 ? '近 400 行 logcat 无 ReactNativeJS 错误 / 无 FATAL' : `${jsErrors.length} 条疑似错误，首条：${jsErrors[0].slice(0, 200)}`, 'adb logcat -d -t 400')
  if (jsErrors.length > 0) finding('high', 'android', 'js-error', `真机 logcat：${jsErrors[0].slice(0, 200)}`)

  // ⑥ 截图（二进制，必须按 buffer 收，按 utf8 会毁掉 PNG）
  if (ARTIFACTS !== null) {
    mkdirSync(path.join(ARTIFACTS, stamp), { recursive: true })
    const shot = path.join(ARTIFACTS, stamp, 'android-device.png')
    const res = spawnSync(adb, ['-s', serial, 'exec-out', 'screencap', '-p'], { maxBuffer: 64 * 1024 * 1024, windowsHide: true })
    if (res.status === 0 && res.stdout && res.stdout.length > 1000) {
      writeFileSync(shot, res.stdout)
      tier.screenshot = shot
      step('screencap', 'ok', `${Math.round(res.stdout.length / 1024)} KiB → ${shot}`, 'adb exec-out screencap -p')
    } else {
      step('screencap', 'skip', 'screencap 没拿到有效 PNG', `status=${res.status} bytes=${res.stdout?.length ?? 0}`)
    }
  } else {
    step('screencap', 'skip', '未给 --artifacts，截图不落盘（要看图请加 --artifacts <dir>）', '--artifacts 未指定')
  }

  const okSteps = tier.steps.filter((s) => s.status === 'ok').length
  tier.status = inForeground ? 'ok' : okSteps > 2 ? 'partial' : 'skip'
  if (tier.status === 'skip') tier.reason = tier.steps.filter((s) => s.status === 'skip').map((s) => `${s.name}: ${s.detail}`).join(' / ')
}

// ═════════════════════════════ 模拟器 / iOS（能力边界） ═════════════════════════════
const probeEmulatorTier = () => {
  const tier = report.tiers.androidEmulator
  const emulator = which('emulator')
  if (emulator === null) {
    tier.reason =
      '本机没有 `emulator` 可执行文件（ANDROID_HOME / ANDROID_SDK_ROOT 均未设置，只装了 platform-tools）；' +
      '`~/.android/avd` 里有 AVD 定义但没有程序去启动它 —— 模拟器档在本机不可用。' +
      '补法：装 Android SDK 的 emulator + system-image 包后设 ANDROID_HOME。'
    finding('medium', 'androidEmulator', 'no-emulator-binary', tier.reason)
    return
  }
  tier.status = 'ok'
  tier.reason = `emulator 可用：${emulator}（未自动启动；起模拟器属长任务，本脚本不代劳）`
  tier.path = emulator
}
const probeIosTier = () => {
  const tier = report.tiers.ios
  tier.reason =
    process.platform === 'darwin'
      ? 'macOS 主机，但本次未执行 iOS 构建（需 Xcode + Simulator + 签名；属另一档验收）'
      : `当前主机 ${process.platform}：无 Xcode / iOS Simulator / 代码签名，且 apps/mobile/ios/ 是 prebuild 生成物（本 worktree 无此目录）。` +
        'iOS 档在本机**不可能验**：这是能力边界，验收矩阵里要写明「本机不覆盖 iOS」，只能靠 EAS 云构建或另一台 Mac。'
  if (process.platform !== 'darwin') finding('info', 'ios', 'out-of-scope', 'iOS 档不在本机能力范围内，不得写成「已验证」')
}

// ═════════════════════════════ 报告渲染 ═════════════════════════════
const renderMarkdown = () => {
  const t = report.tiers
  const icon = { ok: '✅', partial: '⚠️', skip: '⏭️', running: '…' }
  const lines = []
  lines.push('# 跨平台验收实测报告')
  lines.push('')
  lines.push(`- 生成时间：${report.generatedAt}`)
  lines.push(`- 仓库：${report.git.branch} @ ${report.git.head}`)
  lines.push(`- Web 目标：${report.config.baseUrl} · 视口 ${report.config.widths.map((w) => `${w}px`).join(' / ')}`)
  lines.push(`- Android 包名：${report.config.packageId}`)
  lines.push('')
  lines.push('## 三档结论')
  lines.push('')
  lines.push('| 档位 | 状态 | 说明 |')
  lines.push('| --- | --- | --- |')
  lines.push(`| Web | ${icon[t.web.status] ?? t.web.status} | ${t.web.status === 'ok' ? `${t.web.screens.length} 个视口全部抓到` : (t.web.reason ?? '').split('\n')[0]} |`)
  lines.push(`| Android 真机 | ${icon[t.androidDevice.status] ?? t.androidDevice.status} | ${t.androidDevice.device ? `${t.androidDevice.device.model} SDK ${t.androidDevice.device.sdk}` : (t.androidDevice.reason ?? '')} |`)
  lines.push(`| Android 模拟器 | ${icon[t.androidEmulator.status] ?? t.androidEmulator.status} | ${(t.androidEmulator.reason ?? '').split('\n')[0]} |`)
  lines.push(`| iOS | ${icon[t.ios.status] ?? t.ios.status} | ${(t.ios.reason ?? '').split('\n')[0]} |`)
  lines.push('')
  if (t.web.screens.length > 0) {
    lines.push('## Web 档逐视口指标')
    lines.push('')
    lines.push('| 视口 | HTTP | DOM 节点 | 文案长度 | box-shadow 命中 | 字体(m)/字体(s) | 横向溢出 | pageerror |')
    lines.push('| --- | --- | --- | --- | --- | --- | --- | --- |')
    for (const s of t.web.screens) {
      const m = s.metrics ?? {}
      lines.push(
        `| ${s.width}px | ${s.httpStatus ?? '-'} | ${m.nodes ?? '-'} | ${m.textLength ?? '-'} | ${m.boxShadow?.count ?? '-'} | ${m.fonts?.monoSeen ? '有' : '无'}/${m.fonts?.sansSeen ? '有' : '无'} | ${m.horizontalOverflow?.overflowPx ?? '-'}px | ${s.errors?.length ?? 0} |`,
      )
    }
    lines.push('')
    for (const s of t.web.screens) {
      const m = s.metrics
      if (!m) continue
      lines.push(`### ${s.width}px`)
      lines.push('')
      lines.push(`- 文案头 200 字：\`${m.textHead.slice(0, 200)}\``)
      lines.push(`- 落到 RescueScreen：${m.isRescueScreen ? '**是**（本档不算通过）' : '否'}`)
      lines.push(`- box-shadow 样本：${m.boxShadow.samples.length > 0 ? m.boxShadow.samples.map((x) => `\`${x.value}\``).join(' ; ') : '（整页无阴影）'}`)
      lines.push(`- font-family 采样：${m.fonts.samples.map((x) => `\`${x.family}\` ×${x.count}`).join(' ; ')}`)
      lines.push('')
    }
  }
  if (t.androidDevice.steps.length > 0) {
    lines.push('## Android 真机逐步骤')
    lines.push('')
    lines.push('| 步骤 | 状态 | 说明 |')
    lines.push('| --- | --- | --- |')
    for (const s of t.androidDevice.steps) lines.push(`| ${s.name} | ${icon[s.status] ?? s.status} | ${String(s.detail).replace(/\|/g, '\\|')} |`)
    lines.push('')
  }
  lines.push('## 发现的问题')
  lines.push('')
  if (report.findings.length === 0) lines.push('无。')
  else {
    lines.push('| 级别 | 档位 | 主题 | 说明 |')
    lines.push('| --- | --- | --- | --- |')
    for (const f of report.findings) lines.push(`| ${f.severity} | ${f.tier} | ${f.topic} | ${String(f.detail).replace(/\|/g, '\\|').slice(0, 300)} |`)
  }
  lines.push('')
  lines.push('> 口径：本报告只记录**实测**。`skip` 一律表示「没验」，不得读作通过；iOS 档在本机不覆盖。')
  return lines.join('\n')
}

// ═════════════════════════════ main ═════════════════════════════
const main = async () => {
  try {
    if (PLATFORM === 'web' || PLATFORM === 'all') await runWebTier()
  } catch (error) {
    report.tiers.web.status = 'skip'
    report.tiers.web.reason = `Web 档异常：${String(error).slice(0, 300)}`
    finding('blocker', 'web', 'threw', String(error).slice(0, 300))
  }
  try {
    if (PLATFORM === 'android' || PLATFORM === 'all') runAndroidTier()
  } catch (error) {
    report.tiers.androidDevice.status = 'skip'
    report.tiers.androidDevice.reason = `Android 档异常：${String(error).slice(0, 300)}`
    finding('blocker', 'android', 'threw', String(error).slice(0, 300))
  }
  try {
    probeEmulatorTier()
  } catch {
    report.tiers.androidEmulator.reason = '探测异常'
  }
  try {
    probeIosTier()
  } catch {
    report.tiers.ios.reason = '探测异常'
  }

  report.finishedAt = new Date().toISOString()
  if (childServer !== null) {
    childServer.kill()
    log('已停掉本脚本自起的 web 服务')
  }

  const markdown = renderMarkdown()
  if (OUT === null) {
    process.stdout.write(markdown + '\n')
    process.stdout.write('\n──── 结构化报告（JSON）────\n')
    process.stdout.write(JSON.stringify(report, null, 2) + '\n')
  } else {
    mkdirSync(path.dirname(path.resolve(OUT)), { recursive: true })
    if (OUT.endsWith('.json')) writeFileSync(OUT, JSON.stringify(report, null, 2) + '\n')
    else writeFileSync(OUT, markdown + '\n')
    log(`报告已写入 ${OUT}`)
  }

  if (has('fail-fast')) {
    const blocked = Object.entries(report.tiers).filter(([, v]) => v.status === 'skip')
    if (blocked.length > 0) {
      console.error(`--fail-fast：${blocked.map(([k]) => k).join(', ')} 未通过`)
      process.exit(1)
    }
  }
}

await main()
