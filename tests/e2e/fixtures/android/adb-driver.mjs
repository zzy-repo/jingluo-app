// [W14-07 共享驱动 | 无第三方依赖 | 只跟设备说话，不含任何断言口径]
//
// 为什么单独一份：`scripts/emu-smoke.mjs`（自动冒烟）、`scripts/emu-screenshot.mjs`（截图采集）、
// `tests/e2e/android-migration.test.mjs`（升级演练）三处都要同一套东西 ——
// 「解析出真的 adb 可执行文件 → 只 attach 到指定 serial → 轮询 boot_completed → uiautomator dump →
// 截图 → 把凭证打进日志之前先打码」。各抄一份的后果不是多几行代码，而是三份各自漂移：
// 有的 attach 到 `emulator-5554`（外部陈旧实例）、有的把密码原样写进 logcat 摘录。
//
// 三条硬约束（与任务书一致，改代码前先读）：
//   1. **所有** adb 调用都必须带 `-s <serial>`。`emulator-5554` 是别人在用的陈旧构建，
//      默认拒绝（`assertNotShared`），要碰必须显式 `allowShared: true`。
//   2. 凭证只从环境变量读（`JINGLUO_TEST_EMAIL` / `JINGLUO_TEST_PASSWORD`），
//      本文件不存、不打印、不打进任何证据文件；`makeRedactor()` 负责把已经进了字符串的那一份擦掉。
//   3. 没有设备 / 没有 APK / 没有凭证 → 一律 `NOT_RUN`，绝不降级成「应该成功了」。
//
// 已知坑（都踩过，写在这里省下一次二分）：
//   · Windows 上 Node 不能直接 `execFileSync('adb')` —— 本机 PATH 里那个 `adb` 是 `.cmd` 包装器，
//     而 `.cmd`/`.bat` 必须经 shell 才能执行（`spawnSync adb ENOENT`）。所以这里先找 **真 exe**：
//     环境变量 → `ANDROID_HOME/platform-tools` → 读包装器脚本里写死的那个 exe 路径 → `where adb`。
//   · `uiautomator dump` 在界面还在动画时会报 `could not get idle state`，所以要重试；
//     它对**纯 WebView 内部**的 DOM 是不可见的（RN 的 `TextInput` 是原生 EditText，可见，能点）。
//   · `adb shell input text` 里空格要写成 `%s`，其余 shell 元字符要转义；多行文本不可用（不支持换行）。

import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

/** 环境不满足的退出码：与 `tests/run-layer.mjs` 的 SKIP_CODE 一致（SKIP(env)，不算失败） */
export const SKIP_CODE = 77
/** 被测应用（label「鲸落」） */
export const PACKAGE = 'com.example.deepseekchat'
/** 默认 AVD 与端口：`t2-api33` → `emulator-5580`（与 5554 隔离，互不影响） */
export const DEFAULT_AVD = 't2-api33'
export const DEFAULT_PORT = 5580
/** 外部陈旧实例：绝对不要碰（任务书明令） */
export const SHARED_SERIAL = 'emulator-5554'

export const STATUS = Object.freeze({
  PASS: 'PASS',
  FAIL: 'FAIL',
  NOT_RUN: 'NOT_RUN',
  /** 观察项：有输出但不构成判定（例如「localStorage 即写即杀没保留」是 WebView 行为，不是缺陷证据） */
  OBS: 'OBS',
})

// ───────────────────────────── 进程 ─────────────────────────────

/**
 * 同步跑一条命令，**永不抛**：把 `ok / code / out` 一起返回。
 * 设备脚本里最贵的错误是「抛出去以后没人知道设备当时回了什么」，所以输出一定要留下来。
 */
export const run = (exe, args, opts = {}) => {
  const result = spawnSync(exe, args, {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    timeout: opts.timeoutMs ?? 120_000,
    ...opts,
  })
  if (result.error) {
    return { ok: false, code: null, out: `${result.error.code ?? ''} ${result.error.message ?? result.error}`.trim() }
  }
  return {
    ok: result.status === 0,
    code: result.status,
    out: `${result.stdout ?? ''}${result.stderr ?? ''}`,
  }
}

/** 二进制命令（只有截图走它）：`encoding: 'buffer'` 时 stdout 是 Buffer，不能拼字符串 */
export const runBuffer = (exe, args, opts = {}) => {
  const result = spawnSync(exe, args, {
    encoding: 'buffer',
    maxBuffer: 64 * 1024 * 1024,
    timeout: opts.timeoutMs ?? 120_000,
    ...opts,
  })
  if (result.error) {
    return { ok: false, code: null, buffer: Buffer.alloc(0), out: String(result.error.message ?? result.error) }
  }
  const buffer = Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.alloc(0)
  return {
    ok: result.status === 0 && buffer.length > 0,
    code: result.status,
    buffer,
    out: `<${buffer.length} bytes>${result.stderr?.length ? ` stderr=${String(result.stderr).slice(0, 200)}` : ''}`,
  }
}

const looksExecutable = (p) => {
  try {
    return existsSync(p)
  } catch {
    return false
  }
}

/**
 * 从 DSH 的 `adb.cmd` 包装器里抠出它真正调用的那个 exe。
 * 包装器内容形如 `@echo off\n"<SDK>\\platform-tools\\adb.exe" %*`，所以正则取第一个盘符绝对路径即可
 * —— 比「猜常见 SDK 位置」靠谱：不问别人把 SDK 装哪了，问包装器自己。
 */
const exeFromWrapperScript = (wrapperPath) => {
  try {
    const text = readFileSync(wrapperPath, 'utf8')
    const match = /(["']?)([A-Za-z]:[\\/][^"'\r\n]*?adb\.exe)\1/i.exec(text)
    return match ? match[2] : null
  } catch {
    return null
  }
}

/**
 * 找出可用的 adb **可执行文件**（不是 `.cmd`）。
 * 顺序：`ADB` 环境变量 → `ANDROID_HOME|ANDROID_SDK_ROOT/platform-tools` → PATH 上 `where adb` 命中的
 * 包装器里写的 exe → 裸 `adb.exe` / `adb`（非 Windows）。
 * 返回 `{ path, source, tried }`，`path` 为 null 表示没找到（调用方一律 NOT_RUN，不要硬猜）。
 */
export const resolveAdb = () => {
  const tried = []
  const exeName = process.platform === 'win32' ? 'adb.exe' : 'adb'
  const accept = (candidate, source) => {
    if (!candidate) return null
    tried.push({ candidate: String(candidate), source, exists: looksExecutable(candidate) })
    return looksExecutable(candidate) ? { path: String(candidate), source, tried } : null
  }

  if (process.env.ADB) {
    const hit = accept(process.env.ADB, 'env:ADB')
    if (hit) return hit
  }
  for (const key of ['ANDROID_HOME', 'ANDROID_SDK_ROOT', 'ANDROID_SDK_HOME']) {
    const root = process.env[key]
    if (!root) continue
    const hit = accept(path.join(root, 'platform-tools', exeName), `env:${key}`)
    if (hit) return hit
  }

  // PATH 上的 adb（Windows 上多半是 .cmd 包装器）：先把它找出来，再顺着它找真 exe。
  const which = process.platform === 'win32' ? run('where.exe', ['adb']) : run('which', ['-a', 'adb'])
  for (const line of which.out.split(/\r?\n/)) {
    const candidate = line.trim()
    if (!candidate) continue
    if (/\.(cmd|bat)$/i.test(candidate)) {
      tried.push({ candidate, source: 'path-wrapper', exists: true })
      const inner = exeFromWrapperScript(candidate)
      if (inner) {
        const hit = accept(inner, `wrapper:${path.basename(candidate)}`)
        if (hit) return hit
      }
      continue
    }
    const hit = accept(candidate, 'path')
    if (hit) return hit
  }

  const bare = accept(exeName, 'bare')
  if (bare) return bare
  const bareCmd = process.platform === 'win32' ? accept('adb.cmd', 'bare-cmd') : null
  if (bareCmd) return bareCmd
  return { path: null, source: null, tried }
}

/**
 * 找 emulator 可执行文件：`EMULATOR` 环境变量 → 与 adb 同级的 `<SDK>/emulator/emulator.exe` → PATH。
 * adb 在 `<SDK>/platform-tools/adb.exe`，所以「上跳两级」就是 SDK 根 —— 不写死任何本机路径。
 */
export const resolveEmulator = (adbPath) => {
  const tried = []
  const exeName = process.platform === 'win32' ? 'emulator.exe' : 'emulator'
  const accept = (candidate, source) => {
    if (!candidate) return null
    tried.push({ candidate: String(candidate), source, exists: looksExecutable(candidate) })
    return looksExecutable(candidate) ? { path: String(candidate), source, tried } : null
  }
  if (process.env.EMULATOR) {
    const hit = accept(process.env.EMULATOR, 'env:EMULATOR')
    if (hit) return hit
  }
  if (adbPath) {
    const sdkRoot = path.resolve(path.dirname(adbPath), '..', '..')
    const hit = accept(path.join(sdkRoot, 'emulator', exeName), 'sibling-of-adb')
    if (hit) return hit
  }
  for (const key of ['ANDROID_HOME', 'ANDROID_SDK_ROOT', 'ANDROID_SDK_HOME']) {
    const root = process.env[key]
    if (!root) continue
    const hit = accept(path.join(root, 'emulator', exeName), `env:${key}`)
    if (hit) return hit
  }
  // Android Studio 的标准安装位（走环境变量拼，不写死任何本机绝对路径）
  for (const [key, suffix] of [
    ['LOCALAPPDATA', ['Android', 'Sdk']],
    ['USERPROFILE', ['Android', 'Sdk']],
    ['HOME', ['Android', 'Sdk']],
  ]) {
    const root = process.env[key]
    if (!root) continue
    const hit = accept(path.join(root, ...suffix, 'emulator', exeName), `env:${key}`)
    if (hit) return hit
  }
  const which = process.platform === 'win32' ? run('where.exe', ['emulator']) : run('which', ['emulator'])
  for (const line of which.out.split(/\r?\n/)) {
    const hit = accept(line.trim(), 'path')
    if (hit) return hit
  }
  return { path: null, source: null, tried }
}

// ───────────────────────────── adb 调用 ─────────────────────────────

/** 统一入口：`-s <serial>` 是硬性要求，没有 serial 就不发命令（避免操作到别台设备上）。 */
export const adb = (adbPath, serial, args, opts = {}) => {
  if (!adbPath) return { ok: false, code: null, out: 'adb 不可用（resolveAdb() 返回 null）' }
  if (!serial) return { ok: false, code: null, out: '未指定 serial：拒绝在不知道操作哪台设备的情况下发命令' }
  return run(adbPath, ['-s', serial, ...args], opts)
}

/** 不带 `-s` 的少数命令（`adb devices` / `adb version`） */
export const adbGlobal = (adbPath, args, opts = {}) => {
  if (!adbPath) return { ok: false, code: null, out: 'adb 不可用（resolveAdb() 返回 null）' }
  return run(adbPath, args, opts)
}

export const assertNotShared = (serial, allowShared = false) => {
  if (serial === SHARED_SERIAL && !allowShared) {
    throw new Error(
      `${SHARED_SERIAL} 是外部陈旧构建（别人在用），本脚本默认一个字节都不碰；确需使用请显式 --allow-shared-emu`,
    )
  }
}

export const listDevices = (adbPath) => adbGlobal(adbPath, ['devices'])

export const deviceState = (adbPath, serial) => {
  const result = adb(adbPath, serial, ['get-state'])
  const state = result.out.trim().split(/\r?\n/)[0] ?? ''
  return { ok: result.ok && state === 'device', state, raw: result.out.trim() }
}

// ───────────────────────────── 轮询 ─────────────────────────────

/**
 * 轮询直到 `fn()` 为真值或超时。**不要用 sleep 固定秒数**：模拟器冷启动从 25 秒到 4 分钟都见过，
 * 固定 sleep 只会得到「机器慢的时候随机红」。
 */
export const waitFor = async (fn, { timeoutMs = 60_000, intervalMs = 1_000, label = '' } = {}) => {
  const started = Date.now()
  let last = null
  let samples = 0
  for (;;) {
    samples += 1
    last = await fn()
    if (last) return { ok: true, value: last, waitedMs: Date.now() - started, samples }
    if (Date.now() - started >= timeoutMs) break
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
  return { ok: false, value: last, waitedMs: Date.now() - started, samples, label }
}

/** 等 `sys.boot_completed=1`（终态轮询，拿真实读数当证据） */
export const waitBoot = async (adbPath, serial, timeoutMs = 240_000) => {
  return waitFor(
    async () => {
      const r = adb(adbPath, serial, ['shell', 'getprop', 'sys.boot_completed'], { timeoutMs: 20_000 })
      return r.ok && r.out.trim() === '1' ? '1' : null
    },
    { timeoutMs, intervalMs: 2_000, label: 'sys.boot_completed' },
  )
}

/**
 * 拉起模拟器（detached）：输出重定向到 `<outDir>/emulator-<avd>-<port>.log`，
 * 不继承 stdio —— 否则脚本退出时 emulator 会被一起带走（Windows 上尤其明显）。
 */
export const launchEmulator = ({ emulatorPath, avd, port, outDir, extraArgs = [] }) => {
  if (!emulatorPath) return { ok: false, pid: null, log: null, error: 'emulator 不可用' }
  mkdirSync(outDir, { recursive: true })
  const logFile = path.join(outDir, `emulator-${avd}-${port}.log`)
  // 用 append 打开，避免与上一次运行的日志互相覆盖（那次失败的现场最值钱）
  const fd = openSync(logFile, 'a')
  const child = spawn(
    emulatorPath,
    ['-avd', avd, '-port', String(port), '-no-boot-anim', '-netdelay', 'none', '-netspeed', 'full', ...extraArgs],
    { detached: true, stdio: ['ignore', fd, fd], windowsHide: true },
  )
  child.unref()
  return { ok: true, pid: child.pid, log: logFile, error: null }
}

// ───────────────────────────── UI dump / 截图 ─────────────────────────────

const NODE_RE = /<node\b([^>]*)\/?>/g
const ATTR_RE = /([\w:-]+)="([^"]*)"/g

const attr = (attrs, name) => {
  const found = attrs.match(new RegExp(`\\b${name}="([^"]*)"`))
  return found ? found[1] : ''
}

/** 把 `uiautomator dump` 的 XML 折成节点数组（只保留判定要用的几个属性） */
export const parseNodes = (xml) => {
  const nodes = []
  for (const match of String(xml).matchAll(NODE_RE)) {
    const attrs = match[1]
    const bounds = /\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]/.exec(attr(attrs, 'bounds'))
    nodes.push({
      text: attr(attrs, 'text'),
      desc: attr(attrs, 'content-desc'),
      resourceId: attr(attrs, 'resource-id'),
      className: attr(attrs, 'class'),
      clickable: attr(attrs, 'clickable') === 'true',
      bounds: bounds
        ? { x1: +bounds[1], y1: +bounds[2], x2: +bounds[3], y2: +bounds[4] }
        : null,
    })
  }
  for (const node of nodes) {
    node.center = node.bounds
      ? {
          x: Math.round((node.bounds.x1 + node.bounds.x2) / 2),
          y: Math.round((node.bounds.y1 + node.bounds.y2) / 2),
        }
      : null
  }
  return nodes
}

/** 界面上「看得见的文字」——判定「主界面到了」/「回复来了」靠它，不靠猜 */
export const visibleTexts = (nodes) =>
  [...new Set(nodes.map((n) => n.text || n.desc).filter((t) => t && t.trim()))]

/**
 * 取一次 UI 快照：`uiautomator dump` → `cat` 回来 → 解析。
 * 重试是必要的：界面在动画时 dump 会 `could not get idle state`。
 */
export const uiDump = async (adbPath, serial, { attempts = 3 } = {}) => {
  const errors = []
  for (let i = 0; i < attempts; i += 1) {
    const dump = adb(adbPath, serial, ['shell', 'uiautomator', 'dump', '/sdcard/window_dump.xml'], { timeoutMs: 30_000 })
    const cat = adb(adbPath, serial, ['shell', 'cat', '/sdcard/window_dump.xml'], { timeoutMs: 30_000 })
    if (cat.ok && cat.out.includes('<hierarchy')) {
      const nodes = parseNodes(cat.out)
      return { ok: true, xml: cat.out, nodes, texts: visibleTexts(nodes), errors }
    }
    errors.push(`dump=${dump.out.trim().slice(0, 120)} cat=${cat.ok ? 'no-hierarchy' : cat.out.trim().slice(0, 120)}`)
    await new Promise((resolve) => setTimeout(resolve, 800))
  }
  return { ok: false, xml: '', nodes: [], texts: [], errors }
}

/** `exec-out screencap -p` 拿二进制 PNG（不走 base64 中转：中转会让大图变成乱码） */
export const screencap = (adbPath, serial) => {
  if (!adbPath) return { ok: false, buffer: Buffer.alloc(0), out: 'adb 不可用' }
  if (!serial) return { ok: false, buffer: Buffer.alloc(0), out: '未指定 serial' }
  return runBuffer(adbPath, ['-s', serial, 'exec-out', 'screencap', '-p'], { timeoutMs: 60_000 })
}

/**
 * 一步一证：截图 PNG + 同一时刻的 UI dump XML 落在同一个目录、同一个前缀上。
 * 光有图证明不了「界面上真的有什么」，光有 XML 证明不了「人看到的就是这个」—— 所以两份一起存。
 */
export const capture = async (adbPath, serial, outDir, name) => {
  mkdirSync(outDir, { recursive: true })
  const png = path.join(outDir, `${name}.png`)
  const xmlPath = path.join(outDir, `${name}.xml`)
  const shot = screencap(adbPath, serial)
  let pngBytes = 0
  if (shot.ok && shot.buffer.length > 0) {
    writeFileSync(png, shot.buffer)
    pngBytes = shot.buffer.length
  }
  const dump = await uiDump(adbPath, serial)
  if (dump.ok) writeFileSync(xmlPath, dump.xml, 'utf8')
  return {
    name,
    png: pngBytes > 0 ? png : null,
    pngBytes,
    xml: dump.ok ? xmlPath : null,
    nodes: dump.nodes,
    texts: dump.texts,
    shotError: shot.ok ? null : shot.out,
    errors: dump.errors,
  }
}

// ───────────────────────────── 输入 ─────────────────────────────

/** `input text` 的转义：空格必须写成 `%s`，shell 元字符要反斜杠转义；不支持换行 */
export const escapeInputText = (text) => {
  if (/[\r\n]/.test(String(text))) throw new Error('input text 不支持换行：请拆成多次输入')
  const table = {
    ' ': '%s',
    '&': '\\&',
    '<': '\\<',
    '>': '\\>',
    '|': '\\|',
    ';': '\\;',
    '(': '\\(',
    ')': '\\)',
    '*': '\\*',
    '?': '\\?',
    '~': '\\~',
    '"': '\\"',
    "'": "\\'",
    '`': '\\`',
    $: '\\$',
    '\\': '\\\\',
  }
  return String(text)
    .split('')
    .map((ch) => table[ch] ?? ch)
    .join('')
}

export const tap = (adbPath, serial, x, y) => adb(adbPath, serial, ['shell', 'input', 'tap', String(x), String(y)])

export const tapNode = (adbPath, serial, node) =>
  node?.center ? tap(adbPath, serial, node.center.x, node.center.y) : { ok: false, out: '节点没有 bounds，无法点击' }

export const inputText = (adbPath, serial, text) =>
  adb(adbPath, serial, ['shell', 'input', 'text', escapeInputText(text)])

export const keyevent = (adbPath, serial, code) => adb(adbPath, serial, ['shell', 'input', 'keyevent', String(code)])

export const swipe = (adbPath, serial, x1, y1, x2, y2, durationMs = 300) =>
  adb(adbPath, serial, ['shell', 'input', 'swipe', String(x1), String(y1), String(x2), String(y2), String(durationMs)])

/** 找节点的小工具（登录 / 发消息都靠它定位，不硬编码坐标） */
export const findByText = (nodes, pattern) => {
  const re = pattern instanceof RegExp ? pattern : new RegExp(String(pattern))
  return nodes.find((n) => re.test(n.text) || re.test(n.desc)) ?? null
}
export const findAllByText = (nodes, pattern) => {
  const re = pattern instanceof RegExp ? pattern : new RegExp(String(pattern))
  return nodes.filter((n) => re.test(n.text) || re.test(n.desc))
}
export const findAllEditTexts = (nodes) => nodes.filter((n) => /EditText/i.test(n.className))
export const findAllClickable = (nodes) => nodes.filter((n) => n.clickable)

// ───────────────────────────── 脱敏 ─────────────────────────────

const EMAIL_RE = /([A-Za-z0-9._%+-]{1,4})[A-Za-z0-9._%+-]*(@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/g

/** `2067922098@qq.com` → `2067…@qq.com`（报告/清单里允许出现的唯一形态） */
export const maskEmail = (text) => String(text ?? '').replace(EMAIL_RE, '$1…$2')

/**
 * 造一个「擦除器」：email 按形态打码，password 一律替换成 `<已脱敏>`。
 * 所有写进 stdout / 证据文件 / JSON 的字符串都必须先过它 —— 凭证泄露一次就没法回收。
 */
export const makeRedactor = (secrets = []) => {
  const nonEmpty = secrets.filter((s) => typeof s === 'string' && s.length > 0)
  return (text) => {
    let out = maskEmail(String(text ?? ''))
    for (const secret of nonEmpty) out = out.split(secret).join('<已脱敏>')
    return out
  }
}

// ───────────────────────────── 台账 ─────────────────────────────

/**
 * 步骤台账：每个步骤一条 `{ id, status, note, evidence, shots }`，
 * 最后渲染成一张人读的表 + 一份 JSON。**PASS 必须带设备证据**，所以 `evidence` 是必填项。
 */
export const createLedger = ({ redact = (t) => String(t ?? '') } = {}) => {
  const rows = []
  const add = (row) => {
    const entry = {
      id: row.id,
      title: row.title ?? '',
      status: row.status,
      note: redact(row.note ?? ''),
      evidence: redact(row.evidence ?? ''),
      shots: row.shots ?? [],
    }
    rows.push(entry)
    const mark = { PASS: '✓', FAIL: '✗', NOT_RUN: '·', OBS: '!' }[entry.status] ?? '?'
    console.log(`  ${mark} [${entry.status}] ${entry.id}${entry.note ? ` — ${entry.note}` : ''}`)
    return entry
  }
  const table = () => {
    const header = ['步骤', '结论', '说明 / 证据']
    const body = rows.map((r) => [r.id, r.status, r.note || (r.evidence ? r.evidence.slice(0, 90) : '')])
    const widths = header.map((h, i) => Math.max(strWidth(h), ...body.map((row) => strWidth(row[i] ?? ''))))
    const line = (cells) => cells.map((c, i) => pad(c ?? '', widths[i])).join('  ')
    const out = [line(header), widths.map((w) => '─'.repeat(w)).join('  '), ...body.map((row) => line(row))]
    return out.join('\n')
  }
  return {
    rows,
    add,
    table,
    count: (status) => rows.filter((r) => r.status === status).length,
    hasFail: () => rows.some((r) => r.status === 'FAIL'),
    notRun: () => rows.filter((r) => r.status === 'NOT_RUN').map((r) => `${r.id}：${r.note || '无原因'}`),
    toJSON: () => ({
      at: new Date().toISOString(),
      rows: rows.map((r) => ({ ...r })),
      counts: {
        PASS: rows.filter((r) => r.status === 'PASS').length,
        FAIL: rows.filter((r) => r.status === 'FAIL').length,
        NOT_RUN: rows.filter((r) => r.status === 'NOT_RUN').length,
        OBS: rows.filter((r) => r.status === 'OBS').length,
      },
    }),
  }
}

// 中文按 2 列宽对齐（终端里中文占两格，否则表头会歪）
const strWidth = (text) => [...String(text ?? '')].reduce((sum, ch) => sum + (/[\u3000-\u9fff\uff00-\uffef]/.test(ch) ? 2 : 1), 0)
const pad = (text, width) => `${text}${' '.repeat(Math.max(0, width - strWidth(text)))}`

export const truncate = (text, max = 400) => {
  const value = String(text ?? '')
  return value.length <= max ? value : `${value.slice(0, max)}…（共 ${value.length} 字符）`
}

/** 写一份 JSON（证据台账、summary、演练结果都用它，保证编码与尾换行一致） */
export const writeJson = (file, value) => {
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  return file
}
