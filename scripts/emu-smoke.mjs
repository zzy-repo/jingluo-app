#!/usr/bin/env node
/**
 * emu-smoke.mjs —— 安卓模拟器「一条命令冒烟」（W14-07）。
 *
 * 它回答一个问题：**这份 APK 装到模拟器上，能不能冷启动、有没有崩、能不能用真号登录、能不能发一条消息？**
 * 每一步的结论都只能来自设备真实输出（截图 PNG + 同一时刻的 uiautomator XML + logcat 摘录）；
 * 任何一步拿不到证据就是 `NOT_RUN`，绝不写「应该成功了」。
 *
 *   node scripts/emu-smoke.mjs --dry-run                       # 只列计划，不碰设备、不需要 APK
 *   node scripts/emu-smoke.mjs --serial emulator-5580          # 真跑（APK 缺失时前两步仍会真跑）
 *   node scripts/emu-smoke.mjs --apk <path> --serial emulator-5580
 *   node scripts/emu-smoke.mjs --json                          # stdout 只有 JSON 摘要
 *
 * 选项：
 *   --serial <s>        目标设备（默认 emulator-5580；emulator-5554 是外部陈旧实例，默认拒绝）
 *   --apk <path>        APK（默认 apps/mobile/android/app/build/outputs/apk/debug/app-debug.apk，
 *                       缺失时回退旧的 android/app/build/outputs/apk/debug/app-debug.apk）
 *   --avd <name>        设备不在线时拉起的 AVD（默认 t2-api33）
 *   --port <n>          模拟器控制台端口（默认 5580；给了 --serial emulator-<n> 且没给 --port 时按 serial 取）
 *   --out-dir <dir>     证据目录（默认 <系统临时目录>/jingluo-emu-shots/<时间戳>，必须 ASCII，别塞进仓库）
 *   --no-launch         设备不在线时不自动拉起模拟器（该步 NOT_RUN，后续全部 NOT_RUN）
 *   --allow-shared-emu  允许操作 emulator-5554（**几乎永远不该加**）
 *   --boot-timeout <ms> 等 sys.boot_completed=1 的上限（默认 240000，轮询不是 sleep）
 *   --reply-timeout <ms> 等回复的上限（默认 60000）
 *   --login-timeout <ms> 等主界面的上限（默认 90000）
 *   --dry-run           只打印将要执行的步骤与前置是否满足，不做任何设备操作，退出码恒 0
 *   --json              stdout 只输出 JSON 摘要（人读表格仍打到 stderr）
 *   -h, --help          这份说明
 *
 * 凭证：**只从环境变量读** `JINGLUO_TEST_EMAIL` / `JINGLUO_TEST_PASSWORD`。
 *   没设置 → 登录与发消息两步是 `NOT_RUN`（不是 FAIL，也不是 PASS）。
 *   设置了 → 本脚本不会把它们写进任何文件；所有日志 / 证据 / JSON 都过一遍 `makeRedactor()`，
 *   email 落成 `2067…qq.com` 这种形态，password 一律 `<已脱敏>`。
 *
 * 退出码：0 = 没有 FAIL（允许 NOT_RUN / OBS）；1 = 有 FAIL；2 = 用法错误（未执行任何设备操作）。
 *
 * 边界（不做什么）：
 *   · 不构建 APK（那是 W14-06 的事）。APK 不存在 → 安装及之后全部 NOT_RUN。
 *   · 不动 `src/**`、不跑 pnpm、不 push。
 *   · 只操作 `--serial` 指定的那一台；`emulator-5554` 默认拒绝。
 */

import path from 'node:path'
import os from 'node:os'
import { existsSync, statSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_AVD,
  DEFAULT_PORT,
  PACKAGE,
  SHARED_SERIAL,
  STATUS,
  adb,
  adbGlobal,
  assertNotShared,
  capture,
  createLedger,
  deviceState,
  findAllByText,
  findAllClickable,
  findAllEditTexts,
  findByText,
  inputText,
  keyevent,
  launchEmulator,
  listDevices,
  makeRedactor,
  maskEmail,
  resolveAdb,
  resolveEmulator,
  tapNode,
  truncate,
  uiDump,
  waitBoot,
  waitFor,
  writeJson,
} from '../tests/e2e/fixtures/android/adb-driver.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')

/** APK 候选：新结构优先，旧的 Capacitor 产物兜底（两条都读，别猜） */
const APK_CANDIDATES = [
  path.join(ROOT, 'apps/mobile/android/app/build/outputs/apk/debug/app-debug.apk'),
  path.join(ROOT, 'android/app/build/outputs/apk/debug/app-debug.apk'),
]

const USAGE = `用法：node scripts/emu-smoke.mjs [选项]

  --serial <s>         目标设备（默认 emulator-${DEFAULT_PORT}；${SHARED_SERIAL} 默认拒绝）
  --apk <path>         APK 路径（默认 ${APK_CANDIDATES[0].replace(`${ROOT}${path.sep}`, '')}，缺失回退 ${APK_CANDIDATES[1].replace(`${ROOT}${path.sep}`, '')}）
  --avd <name>         设备不在线时拉起的 AVD（默认 ${DEFAULT_AVD}）
  --port <n>           模拟器端口（默认 ${DEFAULT_PORT}）
  --emulator <path>    emulator 可执行文件（默认依次找 EMULATOR / ANDROID_HOME / Android Studio 标准位 / PATH）
  --out-dir <dir>      证据目录（默认 <临时目录>/jingluo-emu-shots/<时间戳>）
  --no-launch          设备不在线时不自动拉起模拟器
  --allow-shared-emu   允许操作 ${SHARED_SERIAL}（几乎永远不该加）
  --boot-timeout <ms>  等 boot_completed 上限（默认 240000）
  --login-timeout <ms> 等主界面上限（默认 90000）
  --reply-timeout <ms> 等回复上限（默认 60000）
  --dry-run            只列计划，不做任何设备操作（退出码 0）
  --json               stdout 只输出 JSON 摘要
  -h, --help           这份说明

凭证走环境变量：JINGLUO_TEST_EMAIL / JINGLUO_TEST_PASSWORD（缺失 → 登录/发消息 NOT_RUN）
退出码：0 无 FAIL / 1 有 FAIL / 2 用法错误`

class UsageError extends Error {}

const parseArgs = (argv) => {
  const opts = {
    serial: `emulator-${DEFAULT_PORT}`,
    apk: null,
    avd: DEFAULT_AVD,
    port: null,
    emulator: null,
    outDir: null,
    launch: true,
    allowShared: false,
    bootTimeoutMs: 240_000,
    loginTimeoutMs: 90_000,
    replyTimeoutMs: 60_000,
    dryRun: false,
    json: false,
    help: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    const takeValue = (name) => {
      const value = argv[i + 1]
      if (value === undefined || value.startsWith('--')) throw new UsageError(`${name} 需要一个值`)
      i += 1
      return value
    }
    const takeNumber = (name) => {
      const value = Number(takeValue(name))
      if (!Number.isFinite(value) || value <= 0) throw new UsageError(`${name} 需要一个正数`)
      return value
    }
    switch (arg) {
      case '--serial':
        opts.serial = takeValue(arg)
        break
      case '--apk':
        opts.apk = takeValue(arg)
        break
      case '--avd':
        opts.avd = takeValue(arg)
        break
      case '--port':
        opts.port = takeNumber(arg)
        break
      case '--emulator':
        opts.emulator = takeValue(arg)
        break
      case '--out-dir':
        opts.outDir = takeValue(arg)
        break
      case '--no-launch':
        opts.launch = false
        break
      case '--allow-shared-emu':
        opts.allowShared = true
        break
      case '--boot-timeout':
        opts.bootTimeoutMs = takeNumber(arg)
        break
      case '--login-timeout':
        opts.loginTimeoutMs = takeNumber(arg)
        break
      case '--reply-timeout':
        opts.replyTimeoutMs = takeNumber(arg)
        break
      case '--dry-run':
        opts.dryRun = true
        break
      case '--json':
        opts.json = true
        break
      case '--help':
      case '-h':
        opts.help = true
        break
      default:
        throw new UsageError(`未知参数：${arg}`)
    }
  }
  // 没给 --port 就按 serial 里的端口走（emulator-5580 → 5580），避免「serial 与 port 各说各话」
  if (opts.port === null) {
    const matched = /^emulator-(\d{4,5})$/.exec(opts.serial)
    opts.port = matched ? Number(matched[1]) : DEFAULT_PORT
  }
  // --emulator 等价于设 EMULATOR：resolveEmulator() 只认一处真源，不在这里另开分支
  if (opts.emulator) process.env.EMULATOR = opts.emulator
  return opts
}

const resolveApk = (explicit) => {
  if (explicit) {
    const resolved = path.resolve(explicit)
    return { path: resolved, exists: existsSync(resolved), source: '--apk', candidates: [resolved] }
  }
  const first = APK_CANDIDATES.find((candidate) => existsSync(candidate))
  return {
    path: first ?? APK_CANDIDATES[0],
    exists: Boolean(first),
    source: first ? 'default' : 'default(missing)',
    candidates: APK_CANDIDATES,
  }
}

const defaultOutDir = () => path.join(os.tmpdir(), 'jingluo-emu-shots', timestamp())

const timestamp = () => {
  const now = new Date()
  const pad = (n) => String(n).padStart(2, '0')
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
}

// ───────────────────────────── 计划（dry-run 与真跑共用一张表） ─────────────────────────────

/**
 * 步骤清单是**唯一真源**：dry-run 打的就是这张表，真跑也按这个顺序走。
 * `needs` 用来在 dry-run 里如实回答「这一步的前置现在满不满足」——
 * 前端不满足的步骤会直接标 NOT_RUN，而不是跑一遍再假装通过。
 */
const buildPlan = (opts, apk, env) => [
  {
    id: 'S1-adb',
    title: '检查 adb 可用（adb version / adb devices）',
    needs: ['adb'],
    note: '任何 adb 调用都会带 -s <serial>',
  },
  {
    id: 'S2-device',
    title: `确认 ${opts.serial} 在线；不在线则拉起 AVD ${opts.avd} 并轮询 sys.boot_completed=1`,
    needs: ['adb'],
    note: opts.launch ? `轮询上限 ${opts.bootTimeoutMs}ms（不是 sleep 固定秒数）` : '--no-launch：设备不在线就 NOT_RUN',
  },
  {
    id: 'S3-install',
    title: 'adb install -r <apk>（记录首次安装还是覆盖安装）',
    needs: ['adb', 'apk'],
    note: apk.exists ? apk.path : 'APK 不存在 → NOT_RUN（不是失败）',
  },
  {
    id: 'S4-launch',
    title: `am start -n ${PACKAGE}/.MainActivity，失败则 monkey -p ${PACKAGE} 1 兜底`,
    needs: ['adb', 'apk'],
    note: '判定依据：pidof + dumpsys window 的 mCurrentFocus',
  },
  {
    id: 'S5-logcat',
    title: '抓 logcat（ReactNativeJS / AndroidRuntime / 包名），检测 FATAL EXCEPTION 与 ANR',
    needs: ['adb', 'apk'],
    note: '启动前 logcat -c，启动后 logcat -d 全量落盘并统计',
  },
  {
    id: 'S6-login',
    title: '真号登录（填邮箱 / 密码 / 点登录 → 等主界面出现）',
    needs: ['adb', 'apk', 'credentials'],
    note: env.email
      ? `${maskEmail(env.email)}（凭证来自环境变量，不落盘）`
      : 'JINGLUO_TEST_EMAIL / JINGLUO_TEST_PASSWORD 未设置 → NOT_RUN',
  },
  {
    id: 'S7-message',
    title: '发一条消息并等回复（或超时）',
    needs: ['adb', 'apk', 'credentials'],
    note: '需要登录成功且网络可用；回复判定来自 UI dump 文本变化 + logcat',
  },
  {
    id: 'S8-evidence',
    title: '汇总：每步截图 + UI dump + summary.json',
    needs: ['adb'],
    note: '证据目录是 ASCII 临时目录，不进仓库',
  },
]

// ───────────────────────────── 主流程 ─────────────────────────────

const main = async () => {
  let opts
  try {
    opts = parseArgs(process.argv.slice(2))
  } catch (error) {
    if (error instanceof UsageError) {
      process.stderr.write(`[emu-smoke] 用法错误：${error.message}\n\n${USAGE}\n`)
      return 2
    }
    throw error
  }
  if (opts.help) {
    process.stdout.write(`${USAGE}\n`)
    return 0
  }

  const env = {
    email: process.env.JINGLUO_TEST_EMAIL ?? '',
    password: process.env.JINGLUO_TEST_PASSWORD ?? '',
  }
  const redact = makeRedactor([env.email, env.password])
  const apk = resolveApk(opts.apk)
  const outDir = path.resolve(opts.outDir ?? defaultOutDir())
  const plan = buildPlan(opts, apk, env)

  if (opts.dryRun) {
    const adbProbe = resolveAdb()
    const emulatorProbe = resolveEmulator(adbProbe.path)
    const lines = []
    const say = (text) => lines.push(text)
    say(`[emu-smoke] DRY-RUN：不做任何设备操作，只列出将要执行的步骤`)
    say(`  目标设备      ${opts.serial}${opts.serial === SHARED_SERIAL ? '（外部陈旧实例，真跑会被拒绝）' : ''}`)
    say(`  AVD / 端口    ${opts.avd} / ${opts.port}（设备不在线时才拉起）`)
    say(`  APK           ${apk.exists ? apk.path : `缺失：${apk.path}（安装及之后将 NOT_RUN）`}`)
    say(`  证据目录      ${outDir}`)
    say(`  凭证          email=${env.email ? maskEmail(env.email) : '未设置'} / password=${env.password ? '已设置（长度 ' + env.password.length + '）' : '未设置'}`)
    say(`  adb           ${adbProbe.path ?? '未找到（S1 会 FAIL，后续全 NOT_RUN）'}${adbProbe.path ? `（来源 ${adbProbe.source}）` : ''}`)
    say(`  emulator      ${emulatorProbe.path ?? '未找到（设备不在线时无法自动拉起）'}${emulatorProbe.path ? `（来源 ${emulatorProbe.source}）` : ''}`)
    say('')
    say('  #  步骤                       前置                      计划')
    plan.forEach((step, index) => {
      const ready = step.needs.filter((need) => {
        if (need === 'adb') return Boolean(adbProbe.path)
        if (need === 'apk') return apk.exists
        if (need === 'credentials') return Boolean(env.email && env.password)
        if (need === 'device-or-launch') return true // 在线就用，不在线就拉起，dry-run 不下这个判断
        return true // device / installed / launched / logged-in 依赖前面的步骤，dry-run 不预演
      })
      const blocked = step.needs.filter((need) => !ready.includes(need))
      const verdict = blocked.length === 0 ? '将执行' : `将 NOT_RUN（缺 ${blocked.join(' / ')}）`
      say(`  ${String(index + 1).padEnd(2)} ${step.title.slice(0, 46).padEnd(46)} ${String(blocked.length === 0 ? 'ok' : blocked.join(',')).padEnd(24)} ${verdict}`)
      if (step.note) say(`     └ ${step.note}`)
    })
    say('')
    say('[emu-smoke] DRY-RUN 结束：未启动模拟器、未安装、未截图。真跑去掉 --dry-run。')
    process.stdout.write(`${lines.join('\n')}\n`)
    return 0
  }

  // ── 真跑 ──
  if (opts.serial === SHARED_SERIAL && !opts.allowShared) {
    try {
      assertNotShared(opts.serial, opts.allowShared)
    } catch (error) {
      process.stderr.write(`[emu-smoke] 拒绝执行：${error.message}\n`)
      return 2
    }
  }
  const ledger = createLedger({ redact })
  const summary = {
    tool: 'scripts/emu-smoke.mjs',
    at: new Date().toISOString(),
    serial: opts.serial,
    package: PACKAGE,
    outDir,
    apk: { path: apk.path, exists: apk.exists, bytes: apk.exists ? statSync(apk.path).size : 0 },
    credentials: { email: env.email ? maskEmail(env.email) : null, passwordSet: Boolean(env.password) },
    steps: [],
  }
  const evidence = []
  const record = (id, title, status, extra = {}) => ledger.add({ id, title, status, ...extra })

  // 每一步都截图 + dump（失败也要留现场：失败那一刻的画面比成功那一刻更值钱）
  const snapshot = async (name) => {
    if (!state.deviceReady) return null
    const shot = await capture(state.adbPath, opts.serial, outDir, name)
    if (shot.png || shot.xml) evidence.push({ name, png: shot.png, xml: shot.xml, texts: shot.texts.slice(0, 12) })
    return shot
  }

  const state = {
    adbPath: null,
    deviceReady: false,
    booted: false,
    installed: false,
    launched: false,
    loggedIn: false,
    screen: { width: 0, height: 0 },
  }

  // ── S1 adb ──
  {
    const probe = resolveAdb()
    state.adbPath = probe.path
    if (!probe.path) {
      record('S1-adb', plan[0].title, STATUS.FAIL, {
        note: '找不到可执行的 adb（.cmd/.bat 包装器不算：Node 不能直接执行它）',
        evidence: probe.tried.map((t) => `${t.source}:${t.candidate}(exists=${t.exists})`).join('; '),
      })
    } else {
      const version = adbGlobal(probe.path, ['version'])
      const devices = listDevices(probe.path)
      const ok = version.ok
      record('S1-adb', plan[0].title, ok ? STATUS.PASS : STATUS.FAIL, {
        note: ok ? `${probe.path}（来源 ${probe.source}）` : 'adb version 执行失败',
        evidence: `${version.out.split(/\r?\n/)[0] ?? ''} / devices: ${devices.out.trim().replace(/\r?\n/g, ' | ')}`,
      })
    }
  }

  // ── S2 device ──
  if (state.adbPath) {
    const current = deviceState(state.adbPath, opts.serial)
    if (current.ok) {
      state.deviceReady = true
      const boot = await waitBoot(state.adbPath, opts.serial, opts.bootTimeoutMs)
      state.booted = boot.ok
      record('S2-device', plan[1].title, boot.ok ? STATUS.PASS : STATUS.FAIL, {
        note: `${opts.serial} 已在线，get-state=device；sys.boot_completed 轮询 ${boot.samples} 次 / ${boot.waitedMs}ms`,
        evidence: `get-state=${current.state}`,
      })
    } else if (!opts.launch) {
      record('S2-device', plan[1].title, STATUS.NOT_RUN, {
        note: `--no-launch 且 ${opts.serial} 不在线（get-state=${current.state || '空'}）`,
      })
    } else {
      const emulatorProbe = resolveEmulator(state.adbPath)
      if (!emulatorProbe.path) {
        record('S2-device', plan[1].title, STATUS.NOT_RUN, {
          note: '设备不在线且找不到 emulator 可执行文件（设 EMULATOR=<SDK>/emulator/emulator.exe 或 --emulator <path> 后重跑；也可以先手动启动模拟器）',
          evidence: emulatorProbe.tried.map((t) => `${t.source}:${t.candidate}(exists=${t.exists})`).join('; '),
        })
      } else {
        const launched = launchEmulator({
          emulatorPath: emulatorProbe.path,
          avd: opts.avd,
          port: opts.port,
          outDir,
        })
        const boot = launched.ok
          ? await waitBoot(state.adbPath, opts.serial, opts.bootTimeoutMs)
          : { ok: false, waitedMs: 0, samples: 0 }
        state.deviceReady = boot.ok
        state.booted = boot.ok
        record('S2-device', plan[1].title, boot.ok ? STATUS.PASS : STATUS.FAIL, {
          note: boot.ok
            ? `拉起 AVD ${opts.avd}（pid ${launched.pid}），sys.boot_completed=1（${boot.samples} 次轮询 / ${boot.waitedMs}ms）`
            : `拉起后 ${opts.bootTimeoutMs}ms 内没等到 sys.boot_completed=1（pid ${launched.pid ?? '—'}）`,
          evidence: `emulator=${emulatorProbe.path}; log=${launched.log ?? '—'}`,
        })
      }
    }
  } else {
    record('S2-device', plan[1].title, STATUS.NOT_RUN, { note: 'adb 不可用，无法确认设备' })
  }

  await snapshot('s2-device')

  // ── S3 install ──
  if (!state.deviceReady) {
    record('S3-install', plan[2].title, STATUS.NOT_RUN, { note: '设备未就绪' })
  } else if (!apk.exists) {
    record('S3-install', plan[2].title, STATUS.NOT_RUN, {
      note: `APK 不存在：${apk.path}（W14-06 尚未产出构建产物；这不是本脚本的失败）`,
      evidence: apk.candidates.map((c) => `${c} → ${existsSync(c) ? 'exists' : 'missing'}`).join('; '),
    })
  } else {
    const before = adb(state.adbPath, opts.serial, ['shell', 'pm', 'list', 'packages', PACKAGE])
    const alreadyInstalled = before.out.includes(`package:${PACKAGE}`)
    const install = adb(state.adbPath, opts.serial, ['install', '-r', apk.path], { timeoutMs: 300_000 })
    const succeeded = /Success/i.test(install.out)
    state.installed = succeeded
    const dumpsys = adb(state.adbPath, opts.serial, ['shell', 'dumpsys', 'package', PACKAGE])
    summary.installed = {
      versionCode: /versionCode=(\d+)/.exec(dumpsys.out)?.[1] ?? null,
      versionName: /versionName=([^\s]+)/.exec(dumpsys.out)?.[1] ?? null,
    }
    record('S3-install', plan[2].title, succeeded ? STATUS.PASS : STATUS.FAIL, {
      note: succeeded
        ? `${alreadyInstalled ? '覆盖安装（安装前已存在）' : '首次安装（安装前不存在）'}；versionCode=${summary.installed.versionCode ?? '—'}`
        : `adb install 未返回 Success：${truncate(install.out.trim(), 200)}`,
      evidence: truncate(install.out.trim(), 300),
    })
  }
  await snapshot('s3-install')

  // ── S4 launch ──
  const launchApp = () => {
    const direct = adb(state.adbPath, opts.serial, ['shell', 'am', 'start', '-W', '-n', `${PACKAGE}/.MainActivity`], {
      timeoutMs: 60_000,
    })
    if (/Status:\s*ok/i.test(direct.out)) return { via: 'am start', ok: true, out: direct.out }
    const monkey = adb(state.adbPath, opts.serial, ['shell', 'monkey', '-p', PACKAGE, '-c', 'android.intent.category.LAUNCHER', '1'], {
      timeoutMs: 60_000,
    })
    const ok = /Events injected:\s*1/.test(monkey.out) || /injected/i.test(monkey.out)
    return { via: 'monkey', ok, out: `${direct.out.trim()}\n--- monkey ---\n${monkey.out.trim()}` }
  }

  if (!state.deviceReady || !state.installed) {
    record('S4-launch', plan[3].title, STATUS.NOT_RUN, {
      note: !state.deviceReady ? '设备未就绪' : '未安装成功，无法启动',
    })
  } else {
    adb(state.adbPath, opts.serial, ['logcat', '-c'])
    const launched = launchApp()
    const pid = await waitFor(
      async () => {
        const r = adb(state.adbPath, opts.serial, ['shell', 'pidof', PACKAGE])
        return /\d+/.test(r.out) ? r.out.trim() : null
      },
      { timeoutMs: 30_000, intervalMs: 800 },
    )
    const focus = adb(state.adbPath, opts.serial, ['shell', 'dumpsys', 'window'], { timeoutMs: 60_000 })
    const focusLine = /mCurrentFocus=.*/.exec(focus.out)?.[0] ?? ''
    const focusOk = focusLine.includes(PACKAGE)
    state.launched = Boolean(pid.ok) && focusOk
    record('S4-launch', plan[3].title, state.launched ? STATUS.PASS : STATUS.FAIL, {
      note: state.launched
        ? `启动方式=${launched.via}；pid=${pid.value}；焦点在 ${PACKAGE}`
        : `进程=${pid.value ?? '无'}；焦点=${focusLine || '读不到 mCurrentFocus'}`,
      evidence: truncate(`${launched.out}\n${focusLine}`, 400),
    })
    const size = adb(state.adbPath, opts.serial, ['shell', 'wm', 'size'])
    const matched = /(\d+)x(\d+)/.exec(size.out)
    if (matched) state.screen = { width: Number(matched[1]), height: Number(matched[2]) }
  }
  await snapshot('s4-launch')

  // ── S5 logcat ──
  if (!state.launched) {
    record('S5-logcat', plan[4].title, STATUS.NOT_RUN, { note: '应用未启动成功，logcat 判定无意义' })
  } else {
    const dump = adb(state.adbPath, opts.serial, ['logcat', '-d', '-v', 'time'], { timeoutMs: 120_000 })
    const logFile = path.join(outDir, 'logcat-after-launch.txt')
    writeFileSync(logFile, dump.out, 'utf8')
    const lines = dump.out.split(/\r?\n/)
    const appLines = lines.filter((l) => /ReactNativeJS|AndroidRuntime|FATAL EXCEPTION|ANR in /.test(l) || l.includes(PACKAGE))
    const fatals = appLines.filter((l) => /FATAL EXCEPTION|ANR in /.test(l))
    const rnErrors = appLines.filter((l) => /ReactNativeJS.*(Error|Exception)/i.test(l))
    record('S5-logcat', plan[4].title, fatals.length === 0 ? STATUS.PASS : STATUS.FAIL, {
      note:
        fatals.length === 0
          ? `全量 ${lines.length} 行；应用相关 ${appLines.length} 行；无 FATAL EXCEPTION / ANR`
          : `发现 ${fatals.length} 条崩溃/ANR：${truncate(fatals.slice(0, 3).join(' | '), 240)}`,
      evidence: truncate(appLines.slice(0, 8).join('\n'), 600),
      shots: [],
    })
    if (rnErrors.length > 0) {
      // JS 层报错不构成崩溃判定，但要如实记一条观察项（很多人会把它当成「没崩=没事」）
      record('S5b-js-errors', 'ReactNativeJS 报错观察', STATUS.OBS, {
        note: `${rnErrors.length} 条 JS 报错（不判 FAIL，仅供人看）`,
        evidence: truncate(rnErrors.slice(0, 5).join('\n'), 400),
      })
    }
  }

  // ── S6 login ──
  if (!state.launched) {
    record('S6-login', plan[5].title, STATUS.NOT_RUN, { note: '应用未启动成功' })
  } else if (!env.email || !env.password) {
    record('S6-login', plan[5].title, STATUS.NOT_RUN, {
      note: 'JINGLUO_TEST_EMAIL / JINGLUO_TEST_PASSWORD 未设置（脚本不内置账号；手动验收见 docs/W14-07-手动验收清单.md）',
    })
  } else {
    const before = await uiDump(state.adbPath, opts.serial)
    const edits = findAllEditTexts(before.nodes)
    if (edits.length < 2) {
      record('S6-login', plan[5].title, STATUS.NOT_RUN, {
        note: `界面上只有 ${edits.length} 个 EditText，无法定位账号/密码输入框（uiautomator 看不到 WebView 内部控件的情况也会这样）`,
        evidence: truncate(before.texts.join(' | '), 400),
      })
    } else {
      await tapNode(state.adbPath, opts.serial, edits[0])
      await inputText(state.adbPath, opts.serial, env.email)
      await tapNode(state.adbPath, opts.serial, edits[1])
      await inputText(state.adbPath, opts.serial, env.password)
      await keyevent(state.adbPath, opts.serial, 111) // ESC：收起输入法，避免遮住登录按钮
      const mid = await uiDump(state.adbPath, opts.serial)
      const submit =
        findByText(mid.nodes, /^(登录|登\s*录|Login|Sign\s*in|继续)$/i) ??
        findAllClickable(mid.nodes).find((n) => /登录|登\s*录|Login|Sign/i.test(`${n.text}${n.desc}`)) ??
        null
      if (submit) await tapNode(state.adbPath, opts.serial, submit)
      else await keyevent(state.adbPath, opts.serial, 66) // 没有按钮就回车提交
      const mainReached = await waitFor(
        async () => {
          const dump = await uiDump(state.adbPath, opts.serial)
          if (!dump.ok) return null
          const stillPassword = findAllEditTexts(dump.nodes).length >= 2
          const marker = findByText(dump.nodes, /(新建会话|发送|会话|设置|新对话|输入消息)/)
          return marker && !stillPassword ? { texts: dump.texts } : null
        },
        { timeoutMs: opts.loginTimeoutMs, intervalMs: 2_000 },
      )
      state.loggedIn = Boolean(mainReached.ok)
      record('S6-login', plan[5].title, state.loggedIn ? STATUS.PASS : STATUS.FAIL, {
        note: state.loggedIn
          ? `主界面元素出现（${mainReached.samples} 次 dump / ${mainReached.waitedMs}ms）；提交方式=${submit ? '点登录按钮' : '回车'}`
          : `等待 ${opts.loginTimeoutMs}ms 后仍未见主界面元素（可能密码错 / 网络不通 / 选择器与当前 UI 不符）`,
        evidence: truncate((mainReached.value?.texts ?? []).join(' | '), 500),
      })
    }
  }
  await snapshot('s6-login')

  // ── S7 message ──
  if (!state.loggedIn) {
    record('S7-message', plan[6].title, STATUS.NOT_RUN, { note: '未登录成功（S6）' })
  } else {
    const before = await uiDump(state.adbPath, opts.serial)
    const edits = findAllEditTexts(before.nodes)
    const bottomHalf = edits.filter((n) => (n.bounds?.y1 ?? 0) > state.screen.height / 2)
    const target = bottomHalf[0] ?? edits[edits.length - 1] ?? null
    if (!target) {
      record('S7-message', plan[6].title, STATUS.NOT_RUN, {
        note: '找不到输入框（EditText）',
        evidence: truncate(before.texts.join(' | '), 400),
      })
    } else {
      const probe = `W14-07 冒烟 ${timestamp()}`
      await tapNode(state.adbPath, opts.serial, target)
      await inputText(state.adbPath, opts.serial, probe)
      const mid = await uiDump(state.adbPath, opts.serial)
      const send = findAllByText(mid.nodes, /^(发送|Send)$/)[0] ?? null
      if (send) await tapNode(state.adbPath, opts.serial, send)
      else await keyevent(state.adbPath, opts.serial, 66)
      const replied = await waitFor(
        async () => {
          const dump = await uiDump(state.adbPath, opts.serial)
          if (!dump.ok) return null
          const fresh = dump.texts.filter((t) => !before.texts.includes(t) && !t.includes(probe))
          return fresh.length > 0 ? { fresh } : null
        },
        { timeoutMs: opts.replyTimeoutMs, intervalMs: 2_000 },
      )
      const logNow = adb(state.adbPath, opts.serial, ['logcat', '-d', '-v', 'time'], { timeoutMs: 120_000 })
      const netErrors = logNow.out
        .split(/\r?\n/)
        .filter((l) => /ReactNativeJS.*(4\d\d|5\d\d|network|timeout|ECONN|fetch failed)/i.test(l))
      state.sentMessage = replied.ok
      record('S7-message', plan[6].title, replied.ok ? STATUS.PASS : STATUS.NOT_RUN, {
        note: replied.ok
          ? `界面出现新文本（${replied.samples} 次 dump / ${replied.waitedMs}ms）：${truncate((replied.value?.fresh ?? []).join(' | '), 160)}`
          : `等待 ${opts.replyTimeoutMs}ms 未见新文本${netErrors.length ? `；logcat 有 ${netErrors.length} 条网络/超时相关 JS 日志` : ''}`,
        evidence: truncate((replied.value?.fresh ?? netErrors.slice(0, 3)).join('\n'), 500),
      })
    }
  }
  await snapshot('s7-message')

  // ── S8 汇总 ──
  const finalShot = await snapshot('s8-final')
  record('S8-evidence', plan[7].title, finalShot ? STATUS.PASS : STATUS.NOT_RUN, {
    note: `截图 + UI dump 落在 ${outDir}${finalShot ? '' : '（设备未就绪，无图可拍）'}`,
    shots: evidence.filter((e) => e.png).map((e) => e.png),
  })

  const payload = { ...summary, steps: ledger.rows, counts: ledger.toJSON().counts, evidence }
  writeJson(path.join(outDir, 'summary.json'), payload)

  const table = ledger.table()
  const notRun = ledger.notRun()
  const lines = [
    '',
    '══ emu-smoke 汇总 ═══════════════════════════════════════════════════',
    table,
    '',
    `  PASS ${ledger.count(STATUS.PASS)} / FAIL ${ledger.count(STATUS.FAIL)} / NOT_RUN ${ledger.count(STATUS.NOT_RUN)} / OBS ${ledger.count(STATUS.OBS)}`,
    `  证据目录：${outDir}`,
  ]
  if (notRun.length > 0) {
    lines.push('', '  未执行（NOT_RUN）的步骤与原因：')
    for (const item of notRun) lines.push(`    · ${redact(item)}`)
  }
  if (!ledger.hasFail() && ledger.count(STATUS.NOT_RUN) > 0) {
    lines.push('', '  注意：本次没有任何 FAIL，但存在 NOT_RUN —— 这不等于「通过」，只是「没跑到」。')
  }
  const text = lines.join('\n')

  if (opts.json) {
    process.stderr.write(`${redact(text)}\n`)
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`)
  } else {
    process.stdout.write(`${redact(text)}\n`)
  }

  return ledger.hasFail() ? 1 : 0
}

process.exitCode = await main()
