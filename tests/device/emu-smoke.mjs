// [layer: device | 依赖: Android 模拟器 + adb + 已构建 APK | 耗时: 约 1 分钟] 说明见 tests/README.md
// 模拟器最小验收（EMU 等级证据，**不是真机 PASS**；runbook 规定真机与模拟器结果不可混用）。
//
// 环境变量：
//   ADB             adb 可执行文件（默认 PATH 里的 adb）
//   APK             候选 APK 路径（必填，缺失或不存在 → 退出码 2）
//   AVD_PORT        模拟器控制台端口，设备序列号 = emulator-<AVD_PORT>（默认 5570）
//   PACKAGE         包名（默认 com.example.deepseekchat）
//   OUT_DIR         截图 / logcat / 结果 JSON 输出目录（默认系统临时目录下 emu-smoke-<时间戳>）
//   UPGRADE_APK     可选：在候选包之上 adb install -r 覆盖的另一个 APK（需同签名且版本更高才会成功），不给则该步骤 NOT_RUN
//   FRESH_INSTALL=1 安装前先 adb uninstall（清数据、避免版本降级冲突；不会对 5554 执行，除非 ALLOW_SHARED_EMU=1）
//   ALLOW_SHARED_EMU=1  允许对 AVD_PORT=5554（共用实例）操作；默认拒绝，避免破坏别人的会话
//   FLUSH_WAIT_MS   localStorage 写入后到强杀的静置窗口（默认 20000；Chromium 落盘是异步的，
//                   窗口太短会让「强杀后 localStorage 还在」变成随机红，W6-G 实测 20s 足够）
//   RESTART_SETTLE_MS 冷启动后到连 CDP 的静置时间（默认 5000）
//   CDP_RETRY       CDP 握手重试次数（默认 8）
//   CDP_BACKOFF_MS  首次重试退避（默认 500ms，之后指数翻倍，单次封顶 8s）
//   CDP_PORT        固定 host 转发端口；不设则用 adb forward tcp:0 让 adb 分配空闲端口
//
// 退出码：0 = 全部必选步骤 PASS；1 = 有步骤 FAIL；2 = 缺依赖 / 参数错误（未执行任何设备操作）。
// 不会假 PASS：任何必选步骤未能执行都按 FAIL/退出码非 0 处理。stdout 最后输出一份 JSON 摘要。
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const env = process.env
const ADB = env.ADB || 'adb'
const APK = env.APK || ''
const AVD_PORT = Number(env.AVD_PORT || 5570)
const PACKAGE = env.PACKAGE || 'com.example.deepseekchat'
const UPGRADE_APK = env.UPGRADE_APK || ''
const SERIAL = `emulator-${AVD_PORT}`
const OUT_DIR = env.OUT_DIR || path.join(tmpdir(), `emu-smoke-${Date.now()}`)

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const steps = []
const summary = {
  evidenceLevel: 'EMU',
  note: '模拟器证据，不得登记为真机 PASS',
  serial: SERIAL,
  package: PACKAGE,
  outDir: OUT_DIR,
  steps,
}

const finish = (code, reason) => {
  summary.exitCode = code
  if (reason) summary.reason = reason
  summary.overall = code === 0 ? 'PASS' : code === 2 ? 'ERROR_PRECONDITION' : 'FAIL'
  console.log(JSON.stringify(summary, null, 2))
  process.exit(code)
}

const step = (name, status, detail = {}) => {
  steps.push({ name, status, ...detail })
  console.error(`[emu-smoke] ${status} ${name}${detail.note ? ` — ${detail.note}` : ''}`)
}

const adb = (...args) =>
  execFileSync(ADB, ['-s', SERIAL, ...args], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
const adbSafe = (...args) => {
  try {
    return { ok: true, out: adb(...args) }
  } catch (error) {
    return { ok: false, out: `${error.stdout ?? ''}${error.stderr ?? ''}${error.message}` }
  }
}

// ---------- 前置检查：任何一项缺失都以退出码 2 结束，不碰设备 ----------
if (!Number.isInteger(AVD_PORT) || AVD_PORT < 5554 || AVD_PORT > 5584 || AVD_PORT % 2 !== 0) {
  finish(2, `AVD_PORT 非法：${env.AVD_PORT}（需为 5554–5584 的偶数）`)
}
if (AVD_PORT === 5554 && env.ALLOW_SHARED_EMU !== '1') {
  finish(2, 'AVD_PORT=5554 是共用实例，默认拒绝；确需使用请设 ALLOW_SHARED_EMU=1')
}
if (!APK) finish(2, '未设置 APK 环境变量（候选 APK 路径）')
if (!existsSync(APK)) finish(2, `APK 不存在：${APK}`)
try {
  summary.adbVersion = execFileSync(ADB, ['version'], { encoding: 'utf8' }).split('\n')[0]
} catch (error) {
  finish(2, `无法执行 adb（ADB=${ADB}）：${error.code ?? error.message}`)
}
const devices = execFileSync(ADB, ['devices'], { encoding: 'utf8' })
if (!new RegExp(`^${SERIAL}\\s+device\\b`, 'm').test(devices)) {
  finish(2, `adb devices 中没有处于 device 状态的 ${SERIAL}：\n${devices.trim()}`)
}
mkdirSync(OUT_DIR, { recursive: true })

const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex')
summary.apk = { path: APK, sha256: sha256(APK) }

/**
 * 极简页面级 CDP 客户端（Node 22 自带 WebSocket）。
 *
 * `ws error` 这种一句 `onerror` 的报错一点信息都不给，排障时只能二分；这里保留原始 event
 * 里的可用字段，并给握手加超时，避免假死拖满整个步骤（W6-G 报告 D-1 就是靠猜）。
 */
const connectCdp = async (url, timeoutMs = 15000) => {
  const socket = new WebSocket(url)
  await new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`cdp ws 握手超时（${timeoutMs}ms）：${url}`)),
      timeoutMs,
    )
    socket.onopen = () => {
      clearTimeout(timer)
      resolve()
    }
    socket.onerror = (event) => {
      clearTimeout(timer)
      const detail = event?.message || event?.error?.message || event?.target?.url || 'no-event-detail'
      reject(new Error(`cdp ws error（${url}）：${detail}`))
    }
  })
  let nextId = 0
  const pending = new Map()
  socket.onmessage = (event) => {
    const message = JSON.parse(event.data)
    const waiter = pending.get(message.id)
    if (!waiter) return
    pending.delete(message.id)
    if (message.error) waiter.reject(new Error(JSON.stringify(message.error)))
    else waiter.resolve(message.result)
  }
  const send = (method, params = {}) => {
    const id = ++nextId
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject })
      socket.send(JSON.stringify({ id, method, params }))
    })
  }
  return {
    send,
    evaluate: async (expression) => {
      const result = await send('Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true,
      })
      if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails))
      return result.result.value
    },
    close: () => socket.close(),
  }
}

const waitBoot = async () => {
  for (let i = 0; i < 90; i += 1) {
    const r = adbSafe('shell', 'getprop', 'sys.boot_completed')
    if (r.ok && r.out.trim() === '1') return true
    await sleep(2000)
  }
  return false
}

const pidOf = () => {
  const r = adbSafe('shell', 'pidof', PACKAGE)
  return r.ok ? (r.out.trim().split(/\s+/).find((x) => /^\d+$/.test(x)) ?? '') : ''
}

const coldStart = () => {
  adbSafe('shell', 'am', 'force-stop', PACKAGE)
  const r = adbSafe('shell', 'am', 'start', '-W', '-n', `${PACKAGE}/.MainActivity`)
  const totalTime = /TotalTime:\s*(\d+)/.exec(r.out)?.[1]
  const launchState = /LaunchState:\s*(\w+)/.exec(r.out)?.[1]
  return { ok: r.ok && /Status:\s*ok/.test(r.out), totalTime: Number(totalTime), launchState, raw: r.out.trim() }
}

// ---------- CDP 连接：每次都对着「当前 PID」重新转发，并带指数退避重试 ----------
// 强杀 / 重启后必须重新 adb forward：旧转发指向的是已被强杀进程的 localabstract socket，
// 连着它的那一刻 adb 直接断链，表现就是一句 `cdp ws error`。顺序也很关键：
//   pid 变了 → socket 名变了 → 旧 forward 一定失效 → 必须「按新 PID 重新找 socket + 重新 forward」。
const CDP_RETRY = Number(env.CDP_RETRY || 8)
const CDP_BACKOFF_MS = Number(env.CDP_BACKOFF_MS || 500)
const CDP_PORT = env.CDP_PORT ? Number(env.CDP_PORT) : 0
const cdpHandshakes = []

const forwards = new Set()

const addForward = (socketName) => {
  const spec = CDP_PORT ? `tcp:${CDP_PORT}` : 'tcp:0'
  const port = adb('forward', spec, `localabstract:${socketName}`).trim()
  if (!/^\d+$/.test(port)) {
    throw new Error(`adb forward ${spec} 没有返回端口（原样输出：${JSON.stringify(port)}）`)
  }
  forwards.add(port)
  return port
}

const dropForward = (port) => {
  if (!port) return
  adbSafe('forward', '--remove', `tcp:${port}`)
  forwards.delete(port)
}

/**
 * 清掉本设备上所有指向 webview_devtools_remote_* 的转发。
 * 强杀后这些转发的目标 socket 已经不在了，留着只会让下一次连接拿到一个连不通的端口。
 * 只对本脚本自己的 SERIAL 生效（别人的模拟器一个字节都不碰）。
 */
const dropStaleWebviewForwards = () => {
  for (const port of [...forwards]) dropForward(port)
  const listed = adbSafe('forward', '--list').out
  for (const raw of listed.split('\n')) {
    const line = raw.trim()
    const matched = new RegExp(`^${SERIAL}\\s+tcp:(\\d+)\\s+\\S*webview_devtools_remote`).exec(line)
    if (matched) adbSafe('forward', '--remove', `tcp:${matched[1]}`)
  }
}

/** 等 app 进程出现并返回 pid（冷启动/重启后进程号会变，不能用旧值） */
const waitPid = async (timeoutMs = 20000) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const pid = pidOf()
    if (pid) return pid
    await sleep(500)
  }
  return ''
}

/** 在 /proc/net/unix 里找指定 pid 的 WebView 调试 socket（socket 名带 pid，进程一换就得重找） */
const findDevtoolsSocket = async (pid, timeoutMs = 20000) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const unix = adbSafe('shell', 'cat', '/proc/net/unix').out
    const name = new RegExp(`@(webview_devtools_remote_${pid})\\b`).exec(unix)?.[1] ?? ''
    if (name) return name
    await sleep(500)
  }
  return ''
}

/**
 * WebView 报出来的 webSocketDebuggerUrl 不一定和我们的转发端口一致：Chromium 按请求的 Host 头
 * 回填 ws://<host>:<port>，经 adb localabstract 转发时 host/port 可能与实际可用端口对不上
 * （W6-G 报告 D-1 的定位线索就是这条）。一律改写成本机实际转发端口上的同一路径。
 */
const normalizeWsUrl = (raw, port) => {
  let parsed
  try {
    parsed = new URL(raw)
  } catch {
    throw new Error(`CDP 返回的 webSocketDebuggerUrl 不是合法 URL：${JSON.stringify(raw)}`)
  }
  const pathname = parsed.pathname
  const normalized = `ws://127.0.0.1:${port}${pathname}${parsed.search}`
  return { url: normalized, rewritten: normalized !== raw }
}

/**
 * 打开一条可用的 CDP 会话：每次尝试都重新走「取 pid → 找 socket → adb forward → /json/list →
 * 改写 URL → 握手 → Runtime.enable」，失败按 500ms 起指数退避重试。
 * 任何一步失败都把该次尝试的现场记进 attempts，最后一起抛出来（不要再退化成一句 `cdp ws error`）。
 */
const openCdp = async () => {
  const attempts = []
  let lastError = null
  for (let i = 0; i < CDP_RETRY; i += 1) {
    const backoff = Math.min(CDP_BACKOFF_MS * 2 ** i, 8000)
    const bookkeeping = { attempt: i + 1, pid: '', socket: '', port: '', error: '' }
    let port = ''
    try {
      const pid = await waitPid()
      bookkeeping.pid = pid
      if (!pid) throw new Error('app 进程不存在（force-stop 之后没起来？）')
      const socketName = await findDevtoolsSocket(pid)
      bookkeeping.socket = socketName
      if (!socketName) throw new Error(`找不到 webview_devtools_remote_${pid}`)
      port = addForward(socketName)
      bookkeeping.port = port
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
      const page = list.find((item) => item.type === 'page' && item.webSocketDebuggerUrl)
      if (!page) throw new Error(`CDP 没有 page 目标（targets：${list.map((t) => t.type).join(',') || '空'}）`)
      const { url, rewritten } = normalizeWsUrl(page.webSocketDebuggerUrl, port)
      bookkeeping.wsUrl = url
      bookkeeping.urlRewritten = rewritten
      const cdp = await connectCdp(url)
      try {
        // Runtime.enable 才算「通道真的通了」：握手通过但域名切换失败的情况也要按失败重试
        await cdp.send('Runtime.enable')
      } catch (error) {
        cdp.close()
        throw error
      }
      const handshake = { ok: true, attempts: i + 1, pid, port, urlRewritten: rewritten, url }
      cdpHandshakes.push(handshake)
      summary.cdpHandshakes = cdpHandshakes
      return { cdp, page, port, pid, wsUrl: url, attempts: i + 1 }
    } catch (error) {
      bookkeeping.error = String(error?.message ?? error)
      lastError = error
      attempts.push(bookkeeping)
      dropForward(port)
      if (i < CDP_RETRY - 1) await sleep(backoff)
    }
  }
  cdpHandshakes.push({ ok: false, attempts: CDP_RETRY, attemptsDetail: attempts })
  summary.cdpHandshakes = cdpHandshakes
  const failure = new Error(
    `CDP 连接失败（重试 ${CDP_RETRY} 次全部失败）：${lastError?.message ?? lastError}`,
  )
  failure.attempts = attempts
  throw failure
}

const withCdp = async (fn) => {
  const opened = await openCdp()
  try {
    return await fn(opened.cdp, opened.page, opened)
  } finally {
    opened.cdp.close()
    dropForward(opened.port)
  }
}

const screenshot = (name) => {
  const file = path.join(OUT_DIR, name)
  const buf = execFileSync(ADB, ['-s', SERIAL, 'exec-out', 'screencap', '-p'], {
    maxBuffer: 64 * 1024 * 1024,
  })
  writeFileSync(file, buf)
  return file
}

const aaptBadging = () => {
  const aapt = env.AAPT
  if (!aapt) return null
  try {
    return execFileSync(aapt, ['dump', 'badging', path.basename(APK)], { encoding: 'utf8', cwd: path.dirname(path.resolve(APK)) }).split('\n')[0]
  } catch {
    return null
  }
}
summary.badging = aaptBadging()

// ---------- 步骤 ----------
try {
  const booted = await waitBoot()
  summary.device = {
    release: adbSafe('shell', 'getprop', 'ro.build.version.release').out.trim(),
    sdk: adbSafe('shell', 'getprop', 'ro.build.version.sdk').out.trim(),
    abi: adbSafe('shell', 'getprop', 'ro.product.cpu.abi').out.trim(),
    qemu: adbSafe('shell', 'getprop', 'ro.kernel.qemu').out.trim(),
  }
  step('boot', booted ? 'PASS' : 'FAIL', { note: `boot_completed=${booted ? 1 : '未就绪'}` })
  if (!booted) finish(1, '模拟器未在超时内启动完成')

  adbSafe('logcat', '-c')
  if (env.FRESH_INSTALL === '1') {
    const un = adbSafe('uninstall', PACKAGE)
    step('fresh-uninstall', 'PASS', { note: '仅在独立 AVD 上使用：先卸载以清除旧数据/避免版本降级冲突', raw: un.out.trim() })
  }
  const install = adbSafe('install', '-r', APK)
  step('install', install.ok && /Success/.test(install.out) ? 'PASS' : 'FAIL', { raw: install.out.trim() })
  if (!/Success/.test(install.out)) finish(1, 'adb install 失败')
  const pkg = adbSafe('shell', 'dumpsys', 'package', PACKAGE).out
  summary.installed = {
    versionCode: /versionCode=(\d+)/.exec(pkg)?.[1],
    versionName: /versionName=([^\s]+)/.exec(pkg)?.[1],
  }

  const cold = coldStart()
  step('cold-start', cold.ok && cold.launchState === 'COLD' ? 'PASS' : 'FAIL', {
    totalTimeMs: cold.totalTime,
    launchState: cold.launchState,
    raw: cold.raw,
  })
  await sleep(4000)
  const shot = screenshot('emu-01-home.png')
  step('screenshot', 'PASS', { note: '需人工/read_image 确认首页渲染', file: shot })

  const log1 = adbSafe('logcat', '-d').out
  writeFileSync(path.join(OUT_DIR, 'logcat-start.txt'), log1)
  const bad = log1.split('\n').filter((l) => /FATAL EXCEPTION|ANR in /.test(l))
  step('logcat-fatal-anr', bad.length === 0 ? 'PASS' : 'FAIL', { matches: bad.slice(0, 5), lines: log1.split('\n').length })

  // 强杀后数据保留：localStorage + IndexedDB 标记（只证明 WebView 存储在强杀后保留，不涉及业务 SQLite）
  // 两个标记：flushed = 写入后等 FLUSH_WAIT_MS 再杀（必须保留）；fresh = 写入后立刻杀（localStorage 受
  // Chromium 异步落盘影响可能丢，只作观察记录 observation，不判失败；IndexedDB 事务已 complete，必须保留）。
  // Chromium 的 localStorage/IndexedDB 落盘是异步的：写入后没有静置就强杀，"数据还在不在"是
  // 随机结果（W6-G 实测 20 秒足够）。这里默认拉到 20s，别为了跑得快把它调回去。
  const FLUSH_WAIT_MS = Number(env.FLUSH_WAIT_MS || 20000)
  const RESTART_SETTLE_MS = Number(env.RESTART_SETTLE_MS || 5000)
  const stamp = Date.now()
  const flushed = `emu-flushed-${stamp}`
  const fresh = `emu-fresh-${stamp}`
  const writeExpr = (tag, value) => `(async()=>{
        localStorage.setItem('__emu_ls_${tag}__', ${JSON.stringify(value)});
        await new Promise((res,rej)=>{const r=indexedDB.open('__emu_probe_db__',1);
          r.onupgradeneeded=()=>r.result.createObjectStore('kv');
          r.onsuccess=()=>{const tx=r.result.transaction('kv','readwrite');tx.objectStore('kv').put(${JSON.stringify(value)},'${tag}');tx.oncomplete=()=>{r.result.close();res()};tx.onerror=()=>rej(tx.error)};
          r.onerror=()=>rej(r.error)});
        return true})()`
  let writePid = ''
  let readPid = ''
  let readAttempts = 0
  try {
    await withCdp(async (cdp, _page, opened) => {
      writePid = opened.pid
      await cdp.evaluate(writeExpr('flushed', flushed))
      await sleep(FLUSH_WAIT_MS)
      await cdp.evaluate(writeExpr('fresh', fresh))
    })
    // ① 强杀前先清掉指向「即将死掉的进程」的转发：旧 forward 留着只会指向一个连不通的 socket
    dropStaleWebviewForwards()
    adb('shell', 'am', 'force-stop', PACKAGE)
    let afterPid = pidOf()
    for (let i = 0; i < 6 && afterPid; i += 1) { await sleep(500); afterPid = pidOf() }
    // ② 等旧进程的 devtools socket 真的消失（socket 名带 pid，进程没了它才作废）
    if (writePid) {
      const goneBy = Date.now() + 10000
      while (Date.now() < goneBy) {
        const unix = adbSafe('shell', 'cat', '/proc/net/unix').out
        if (!new RegExp(`@webview_devtools_remote_${writePid}\\b`).test(unix)) break
        await sleep(500)
      }
    }
    // ③ 重启后必须重新转发到**新 PID**：openCdp 每次尝试都按当前 pid 重新找 socket 再 forward
    dropStaleWebviewForwards()
    const cold2 = coldStart()
    await sleep(RESTART_SETTLE_MS)
    const readBack = await withCdp((cdp, _page, opened) => {
      readPid = opened.pid
      readAttempts = opened.attempts
      return cdp.evaluate(`(async()=>{
        const idbGet = (k) => new Promise((res,rej)=>{const r=indexedDB.open('__emu_probe_db__',1);
          r.onsuccess=()=>{const g=r.result.transaction('kv').objectStore('kv').get(k);g.onsuccess=()=>{r.result.close();res(g.result??null)};g.onerror=()=>rej(g.error)};
          r.onerror=()=>rej(r.error)});
        const out = {lsFlushed: localStorage.getItem('__emu_ls_flushed__'), lsFresh: localStorage.getItem('__emu_ls_fresh__'),
          idbFlushed: await idbGet('flushed'), idbFresh: await idbGet('fresh')};
        localStorage.removeItem('__emu_ls_flushed__'); localStorage.removeItem('__emu_ls_fresh__'); indexedDB.deleteDatabase('__emu_probe_db__');
        return out})()`)
    })
    const ok =
      readBack.lsFlushed === flushed && readBack.idbFlushed === flushed && readBack.idbFresh === fresh && cold2.ok && !afterPid
    step('kill-restart-persist', ok ? 'PASS' : 'FAIL', {
      note: '仅证明强杀后 WebView localStorage(已落盘窗口后)/IndexedDB 保留且冷启动不崩；未触碰业务 SQLite',
      coldTotalTimeMs: cold2.totalTime,
      coldOk: cold2.ok,
      coldLaunchState: cold2.launchState,
      pidAfterForceStop: afterPid || null,
      writePid: writePid || null,
      readPid: readPid || null,
      pidChanged: Boolean(writePid && readPid && writePid !== readPid),
      cdpRetryAttempts: readAttempts,
      flushWaitMs: FLUSH_WAIT_MS,
      restartSettleMs: RESTART_SETTLE_MS,
      readBack,
      observation: readBack.lsFresh === fresh ? 'localStorage 即写即杀也保留' : 'localStorage 即写即杀未保留（Chromium 异步落盘，WebView 行为，非 app 缺陷证据）',
    })
    const log2 = adbSafe('logcat', '-d').out
    writeFileSync(path.join(OUT_DIR, 'logcat-after-restart.txt'), log2)
    const bad2 = log2.split('\n').filter((l) => /FATAL EXCEPTION|ANR in /.test(l))
    step('logcat-fatal-anr-after-restart', bad2.length === 0 ? 'PASS' : 'FAIL', { matches: bad2.slice(0, 5) })
  } catch (error) {
    step('kill-restart-persist', 'FAIL', { note: String(error?.message ?? error) })
  }

  // 覆盖安装（可选）：在候选包已装、已写入标记的状态下，用 UPGRADE_APK 做 adb install -r 覆盖，
  // 再冷启动读回标记。UPGRADE_APK 必须是版本更高且同签名的包才能成功；签名不符 / 版本降级会如实 FAIL。
  if (!UPGRADE_APK) {
    step('install-over', 'NOT_RUN', { note: '未提供 UPGRADE_APK' })
  } else if (!existsSync(UPGRADE_APK)) {
    step('install-over', 'FAIL', { note: `UPGRADE_APK 不存在：${UPGRADE_APK}` })
  } else {
    const upMarker = `emu-upg-${Date.now()}`
    let wrote = false
    try {
      await withCdp((cdp) => cdp.evaluate(`(async()=>{ await new Promise((res,rej)=>{const r=indexedDB.open('__emu_probe_db__',1);
          r.onupgradeneeded=()=>r.result.createObjectStore('kv');
          r.onsuccess=()=>{const tx=r.result.transaction('kv','readwrite');tx.objectStore('kv').put(${JSON.stringify(upMarker)},'upg');tx.oncomplete=()=>{r.result.close();res()};tx.onerror=()=>rej(tx.error)};
          r.onerror=()=>rej(r.error)}); return true})()`))
      wrote = true
    } catch (error) {
      step('install-over', 'FAIL', { note: `写标记失败：${error?.message ?? error}` })
    }
    if (wrote) {
      const up = adbSafe('install', '-r', UPGRADE_APK)
      const installedOk = /Success/.test(up.out)
      let kept = null
      if (installedOk) {
        const c = coldStart()
        await sleep(3000)
        try {
          kept = await withCdp((cdp) => cdp.evaluate(`(async()=>{ const v = await new Promise((res,rej)=>{const r=indexedDB.open('__emu_probe_db__',1);
            r.onsuccess=()=>{const g=r.result.transaction('kv').objectStore('kv').get('upg');g.onsuccess=()=>{r.result.close();res(g.result??null)};g.onerror=()=>rej(g.error)};
            r.onerror=()=>rej(r.error)}); indexedDB.deleteDatabase('__emu_probe_db__'); return v})()`))
        } catch (error) {
          kept = `读回失败：${error?.message ?? error}`
        }
        summary.afterOverInstall = {
          versionCode: /versionCode=(\d+)/.exec(adbSafe('shell', 'dumpsys', 'package', PACKAGE).out)?.[1],
          coldTotalTimeMs: c.totalTime,
        }
      }
      step('install-over', installedOk && kept === upMarker ? 'PASS' : 'FAIL', {
        note: '覆盖安装后 IndexedDB 标记是否保留（只证明 WebView 存储，不含业务 SQLite；升级包来源若不明仅作冒烟）',
        upgradeApkSha256: sha256(UPGRADE_APK),
        raw: up.out.trim(),
        markerKept: kept === upMarker,
      })
    }
  }
} catch (error) {
  step('unexpected', 'FAIL', { note: String(error?.stack ?? error) })
}

writeFileSync(path.join(OUT_DIR, 'emu-smoke-result.json'), JSON.stringify(summary, null, 2))
const failed = steps.filter((s) => s.status === 'FAIL')
// NOT_RUN 的可选步骤不算失败，但会原样出现在摘要中
finish(failed.length === 0 ? 0 : 1, failed.length ? `失败步骤：${failed.map((s) => s.name).join(', ')}` : undefined)
