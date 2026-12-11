#!/usr/bin/env node
/**
 * 跨平台验收的**环境就绪检查**（验收第 6 项的前置脚本，只读、不构建、不改任何文件）。
 *
 * 它回答一个问题：「现在这台机器上，Web / Android 模拟器 / Android 真机 / iOS 四档里，
 * 哪几档**真的跑得起来**，缺的那几档**缺的具体是什么**」。
 *
 * 设计口径：
 *   - **只报告，不修复，不阻塞**：任何一项缺失都记 `state: 'skip' | 'missing'` 并打印原因，
 *     默认 exit 0（它是一次体检，不是门禁）。要当门禁用 `--strict`。
 *   - 每一项都带 `evidence`（实际读到的路径 / 命令输出），因为「我检查过了」不算证据。
 *   - **不产生副作用**：不装包、不 prebuild、不启动模拟器。
 *
 * 用法：
 *   node apps/mobile/scripts/check-cross-platform-env.mjs                 # 人类可读
 *   node apps/mobile/scripts/check-cross-platform-env.mjs --json          # 只输出 JSON
 *   node apps/mobile/scripts/check-cross-platform-env.mjs --strict        # 缺关键项时 exit 1
 *   node apps/mobile/scripts/check-cross-platform-env.mjs --port 8095     # 顺带探端口占用
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'

const argv = process.argv.slice(2)
const flag = (name) => argv.includes(`--${name}`)
const opt = (name, fallback) => {
  const i = argv.indexOf(`--${name}`)
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : fallback
}

// scripts/ → mobile/ → apps/ → 仓库根
const REPO_ROOT = path.resolve(import.meta.dirname, '../../..')
const MOBILE = path.join(REPO_ROOT, 'apps/mobile')
const PORT = opt('port', '8095')
const PNPM = 'C:/Users/gzb/AppData/Local/pi-node/current/node_modules/corepack/dist/pnpm.js'

const record = (id, label, state, detail, evidence) => ({ id, label, state, detail, evidence })

/**
 * 跑一个命令，永不抛。返回 { ok, out, err }。
 * 为什么用 spawnSync 而不是 execFileSync：`java -version` 这类把版本写进 **stderr** 且 exit 0 的命令，
 * execFileSync 成功时会把 stderr 丢掉 —— 于是「有 JDK」被读成「没有」。这里两边都收。
 * Windows 上 `adb` / `pnpm` 常是 `.cmd`，execFile 直接 spawn 会 ENOENT，所以走 shell。
 */
const run = (cmd, args, timeout = 20000) => {
  const res = spawnSync(cmd, args, {
    encoding: 'utf8',
    timeout,
    windowsHide: true,
    shell: process.platform === 'win32',
  })
  if (res.error) return { ok: false, out: '', err: String(res.error.message ?? res.error) }
  return {
    ok: res.status === 0,
    out: (res.stdout ?? '').trim(),
    err: (res.stderr ?? '').trim(),
  }
}

/** 命令的「有输出」文本：版本工具常把内容写 stderr，只看 stdout 会漏。 */
const outputOf = (r) => (r.out.length > 0 ? r.out : r.err).split('\n')[0].trim()

/** 在 PATH 上定位可执行文件（Windows 上 `where` 会返回 .cmd / .exe 全路径）。 */
const which = (name) => {
  const r = run(process.platform === 'win32' ? 'where' : 'which', [name])
  if (!r.ok) return null
  return r.out.split('\n')[0].trim() || null
}

const results = []
const summary = { androidDevice: [], androidEmulator: null, network: {}, web: {} }

// ─────────────────────────────── ① adb / 真机 ───────────────────────────────
const adbPath = which('adb')
let adb = adbPath
if (adbPath === null) {
  results.push(record('adb', 'adb 可执行', 'missing', '`adb` 不在 PATH，真机档无法驱动', 'where adb → 无'))
} else {
  const ver = run(adbPath, ['version'])
  results.push(record('adb', 'adb 可执行', ver.ok ? 'ok' : 'missing', outputOf(ver) || ver.err, adbPath))

  const list = run(adbPath, ['devices', '-l'])
  // 只有状态为 `device` 的行算可用；`unauthorized` / `offline` 单独说，因为它们最容易被误当通过。
  const devices = list.out
    .split('\n')
    .slice(1)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('*'))
    .map((line) => ({
      serial: line.split(/\s+/)[0],
      state: line.split(/\s+/)[1] ?? 'unknown',
      model: (line.match(/model:(\S+)/) ?? [])[1] ?? '',
    }))

  if (devices.length === 0) {
    results.push(record('adb-devices', 'adb devices 有设备', 'skip', '没有任何设备（未插机 / 未授权 / USB 调试未开）', list.out || '(空)'))
  } else if (!devices.some((d) => d.state === 'device')) {
    results.push(
      record('adb-devices', 'adb devices 有设备', 'skip', `有 ${devices.length} 条但都不可用：${devices.map((d) => `${d.serial}=${d.state}`).join(', ')}`, list.out),
    )
  } else {
    for (const device of devices.filter((d) => d.state === 'device')) {
      const prop = (name) => run(adbPath, ['-s', device.serial, 'shell', 'getprop', name]).out
      const info = {
        serial: device.serial,
        model: device.model,
        release: prop('ro.build.version.release'),
        sdk: prop('ro.build.version.sdk'),
        abi: prop('ro.product.cpu.abi'),
        size: run(adbPath, ['-s', device.serial, 'shell', 'wm', 'size']).out,
        density: run(adbPath, ['-s', device.serial, 'shell', 'wm', 'density']).out,
      }
      results.push(
        record(
          'adb-device',
          `真机 ${info.serial}`,
          'ok',
          `${info.model} · Android ${info.release} (SDK ${info.sdk}) · ${info.abi} · ${info.size} · ${info.density}`,
          `adb -s ${info.serial} shell getprop ro.build.version.sdk`,
        ),
      )
      summary.androidDevice.push(info)
    }
  }
}

// ─────────────────────────── ② Android 模拟器（AVD） ───────────────────────────
// `emulator` 通常不在 PATH（本机只装了 platform-tools）；先按常见位置找，找不到就如实报「有 AVD 名字但起不来」。
const emulatorCandidates = [
  process.env.ANDROID_HOME ? path.join(process.env.ANDROID_HOME, 'emulator', 'emulator.exe') : null,
  process.env.ANDROID_SDK_ROOT ? path.join(process.env.ANDROID_SDK_ROOT, 'emulator', 'emulator.exe') : null,
  'C:/Users/gzb/AppData/Local/Android/Sdk/emulator/emulator.exe',
  'C:/Users/gzb/.dsh/tools/emulator/emulator.exe',
  'C:/Users/gzb/AppData/Local/Android Open Source Project/emulator/emulator.exe',
].filter((p) => typeof p === 'string')

const emulatorOnPath = which('emulator')
const emulatorPath = emulatorOnPath ?? emulatorCandidates.find((p) => existsSync(p)) ?? null

if (emulatorPath === null) {
  const avdDir = path.join(process.env.USERPROFILE ?? process.env.HOME ?? '', '.android', 'avd')
  const avdNames = existsSync(avdDir) ? readdirSync(avdDir).filter((f) => f.endsWith('.avd')) : []
  results.push(
    record(
      'emulator-bin',
      'emulator 可执行',
      'missing',
      `找不到 emulator 可执行文件（ANDROID_HOME=${process.env.ANDROID_HOME || '未设置'}、ANDROID_SDK_ROOT=${process.env.ANDROID_SDK_ROOT || '未设置'}）；` +
        `但 AVD 定义目录里有 ${avdNames.length} 个 AVD（${avdNames.join(', ')}）—— **有 AVD 名字、没有 emulator 程序，模拟器档起不来**`,
      `试过：${emulatorCandidates.join(' ; ')}；where emulator → 无；本机 adb 来自 platform-tools（未装全 SDK）`,
    ),
  )
  results.push(record('avd', '有可用 AVD', 'missing', 'emulator 不可用，无法枚举/启动 AVD', '见 emulator-bin'))
  summary.androidEmulator = { available: false, avdDir, avdNames }
} else {
  const listed = run(emulatorPath, ['-list-avds'])
  const avds = listed.out.split('\n').map((l) => l.trim()).filter(Boolean)
  results.push(record('emulator-bin', 'emulator 可执行', 'ok', emulatorPath, 'emulator -list-avds'))
  results.push(
    record('avd', '有可用 AVD', avds.length > 0 ? 'ok' : 'skip', avds.length > 0 ? `AVD：${avds.join(', ')}（仅定义存在，未启动）` : '一个 AVD 都没有', `${emulatorPath} -list-avds`),
  )
  summary.androidEmulator = { available: true, path: emulatorPath, avds }
}

// ───────────────────── ③ android/ 工程（gradle 配置完整性，只查文件） ─────────────────────
const androidDir = path.join(MOBILE, 'android')
const requiredGradleFiles = [
  'settings.gradle',
  'build.gradle',
  'gradle.properties',
  'app/build.gradle',
  'gradle/wrapper/gradle-wrapper.properties',
  'app/src/main/AndroidManifest.xml',
]
if (!existsSync(androidDir)) {
  results.push(
    record(
      'android-project',
      'apps/mobile/android/ 工程存在',
      'missing',
      '目录不存在。它是 prebuild 生成物、被 .gitignore 忽略（第 67 行 `apps/mobile/android/`），所以本 worktree 里没有任何 gradle 文件可查；`expo run:android` 会先自动 prebuild（属构建，本脚本不碰）',
      `exists(${androidDir}) === false`,
    ),
  )
  results.push(record('android-local-properties', 'android/local.properties', 'missing', '随 android/ 一起缺失', androidDir))
  results.push(record('android-newarch-hermes', 'Gradle 里 New Arch / Hermes 标记', 'missing', '没有 app/build.gradle 可读', 'app/build.gradle'))
} else {
  const present = requiredGradleFiles.filter((rel) => existsSync(path.join(androidDir, rel)))
  const missing = requiredGradleFiles.filter((rel) => !existsSync(path.join(androidDir, rel)))
  results.push(
    record(
      'android-project',
      'apps/mobile/android/ 工程存在',
      missing.length === 0 ? 'ok' : 'skip',
      missing.length === 0 ? `${present.length}/${requiredGradleFiles.length} 个关键 gradle 文件齐全` : `缺 ${missing.join(', ')}`,
      `存在：${present.join(', ') || '(无)'}`,
    ),
  )
  const localProps = path.join(androidDir, 'local.properties')
  results.push(
    record('android-local-properties', 'android/local.properties（SDK 路径）', existsSync(localProps) ? 'ok' : 'skip', existsSync(localProps) ? '存在' : '缺失（Gradle 需要它指向 SDK）', localProps),
  )
  const appGradle = path.join(androidDir, 'app/build.gradle')
  if (existsSync(appGradle)) {
    const text = readFileSync(appGradle, 'utf8')
    const hasHermes = /hermes/i.test(text)
    const hasNewArch = /newArchEnabled/i.test(text)
    results.push(
      record('android-newarch-hermes', 'Gradle 里 New Arch / Hermes 标记', hasNewArch && hasHermes ? 'ok' : 'skip', `newArchEnabled 相关=${hasNewArch} hermes 相关=${hasHermes}`, appGradle),
    )
  }
}

// ───────────────────────────── ④ iOS：能力边界 ─────────────────────────────
const isMac = process.platform === 'darwin'
results.push(record('ios-dir', 'apps/mobile/ios/ 工程存在', existsSync(path.join(MOBILE, 'ios')) ? 'ok' : 'missing', existsSync(path.join(MOBILE, 'ios')) ? '存在' : '不存在（与 android/ 一样是 prebuild 生成物）', path.join(MOBILE, 'ios')))
results.push(
  record(
    'ios-host',
    '能在本机构建/运行 iOS',
    isMac ? 'ok' : 'missing',
    isMac
      ? 'macOS 主机'
      : `当前主机是 ${process.platform}：没有 Xcode / iOS Simulator / 代码签名，iOS 档在本机**不可能验**，只能靠 EAS 云构建或另一台 Mac —— 这是**能力边界，不是待修 bug**`,
    `process.platform = ${process.platform}`,
  ),
)
const xcrun = run('xcrun', ['--version'])
results.push(record('xcode', 'Xcode 工具链', xcrun.ok ? 'ok' : 'missing', xcrun.ok ? outputOf(xcrun) : '没有 xcrun（非 macOS 必然如此）', 'xcrun --version'))

// ───────────────────────── ⑤ 网络：Tailscale 与端口 ─────────────────────────
const tsIp = run('tailscale', ['ip', '-4'])
const tsIpValue = tsIp.ok ? (tsIp.out.split('\n')[0] ?? '').trim() : ''
results.push(
  record(
    'tailscale',
    'Tailscale IP（远端调试通道）',
    tsIpValue.length > 0 ? 'ok' : 'skip',
    tsIpValue.length > 0 ? `本机 ${tsIpValue}；远端设备可连这个 IP 上的 Metro（--host lan）` : '没有 tailscale / 未登录',
    tsIpValue.length > 0 ? `tailscale ip -4 → ${tsIpValue}` : tsIp.err || 'tailscale 不可用',
  ),
)
summary.network.tailscaleIp = tsIpValue || null

// 端口：默认 8095（8085/8086/8090/8091 上跑着别人的构建，testid 前缀不同，不能当本档证据）。
const netstat = run(process.platform === 'win32' ? 'netstat' : 'ss', process.platform === 'win32' ? ['-ano'] : ['-lnt'])
const portLine = netstat.out.split('\n').find((l) => l.includes(`:${PORT} `) && /LISTENING|LISTEN/.test(l))
results.push(
  record(
    'port',
    `端口 ${PORT} 可用`,
    portLine === undefined ? 'ok' : 'skip',
    portLine === undefined ? '空闲，可以起本档服务' : `已被占用（PID 见证据）—— 换个 --port，别复用别人的服务当证据`,
    portLine === undefined ? `netstat -ano | :${PORT} → 无监听` : portLine.trim(),
  ),
)

// ───────────────────────── ⑥ Web 档本机工具 ─────────────────────────
const readJsonPkg = (p) => {
  if (!existsSync(p)) return null
  try {
    return JSON.parse(readFileSync(p, 'utf8'))
  } catch {
    return { version: 'unparsable' }
  }
}
const playwrightPkg = readJsonPkg(path.join(REPO_ROOT, 'node_modules/playwright/package.json'))
results.push(
  record(
    'playwright',
    'playwright（Web 档抓取）',
    playwrightPkg ? 'ok' : 'missing',
    playwrightPkg ? `已装 v${playwrightPkg.version}（在仓库根，脚本用 createRequire 解析）` : '仓库根没装 playwright，Web 档抓不了 DOM',
    path.join(REPO_ROOT, 'node_modules/playwright/package.json'),
  ),
)
const rnwPkg = readJsonPkg(path.join(MOBILE, 'node_modules/react-native-web/package.json'))
results.push(
  record('rnw', 'react-native-web（Web 渲染层）', rnwPkg ? 'ok' : 'missing', rnwPkg ? `v${rnwPkg.version}` : '未安装，Web 档跑不起来', path.join(MOBILE, 'node_modules/react-native-web/package.json')),
)
summary.web = { playwright: playwrightPkg?.version ?? null, reactNativeWeb: rnwPkg?.version ?? null }

// ─────────────────────────── ⑦ node / pnpm / JDK ───────────────────────────
results.push(record('node', 'node', 'ok', process.version, 'process.version'))
const pnpm = run(process.execPath, [PNPM, '--version'])
results.push(record('pnpm', 'pnpm（corepack 口径）', pnpm.ok ? 'ok' : 'skip', pnpm.ok ? `v${outputOf(pnpm)}` : pnpm.err, `node ${PNPM} --version`))

// 本机默认 java 是 1.8，而 Gradle 8.14 要 17+ —— 两个分开报，否则「java -version 有输出」会被误当可构建。
const javaDefault = run('java', ['-version'])
const jdk21 = 'C:/Users/gzb/.dsh/tools/jdk-21.0.13+9/bin/java.exe'
const java21 = existsSync(jdk21) ? run(jdk21, ['-version']) : null
results.push(
  record(
    'java',
    'JDK（Gradle 需要 17+）',
    java21?.ok ? 'ok' : javaDefault.ok ? 'skip' : 'missing',
    `默认 java：${javaDefault.ok ? outputOf(javaDefault) : '不可用'}；JDK21：${java21?.ok ? outputOf(java21) : '未找到 @ ' + jdk21}`,
    `需显式 export JAVA_HOME=${path.dirname(path.dirname(jdk21))}`,
  ),
)

// ─────────────────────────────── 输出 ───────────────────────────────
const stateIcon = { ok: 'OK  ', skip: 'SKIP', missing: 'MISS' }
const counts = results.reduce((acc, r) => ({ ...acc, [r.state]: (acc[r.state] ?? 0) + 1 }), {})
const has = (id, state = 'ok') => results.some((r) => r.id === id && r.state === state)

const verdict = {
  web: has('rnw') && has('playwright') ? 'ready' : 'blocked',
  androidDevice: summary.androidDevice.length > 0 ? 'ready' : 'blocked',
  androidEmulator: has('emulator-bin') && has('avd') ? 'ready' : 'blocked',
  androidBuild: existsSync(androidDir) ? 'project-present' : 'needs-prebuild',
  ios: isMac ? 'needs-preflight' : 'out-of-scope-on-this-host',
}

const report = {
  generatedAt: new Date().toISOString(),
  host: { platform: process.platform, arch: process.arch, node: process.version },
  repoRoot: REPO_ROOT,
  verdict,
  counts,
  checks: results,
  summary,
}

if (flag('json')) {
  process.stdout.write(JSON.stringify(report, null, 2) + '\n')
} else {
  console.log('跨平台验收 · 环境就绪检查')
  console.log(`主机 ${process.platform}/${process.arch} · node ${process.version} · 仓库 ${REPO_ROOT}`)
  console.log('─'.repeat(104))
  for (const r of results) {
    console.log(`[${stateIcon[r.state]}] ${r.label}`)
    console.log(`        ${r.detail}`)
    console.log(`        证据：${r.evidence}`)
  }
  console.log('─'.repeat(104))
  console.log(`合计 ok ${counts.ok ?? 0} / skip ${counts.skip ?? 0} / missing ${counts.missing ?? 0}`)
  console.log('四档结论：')
  console.log(`  Web             : ${verdict.web}`)
  console.log(`  Android 真机     : ${verdict.androidDevice}`)
  console.log(`  Android 模拟器   : ${verdict.androidEmulator}`)
  console.log(`  Android 构建工程 : ${verdict.androidBuild}`)
  console.log(`  iOS             : ${verdict.ios}`)
}

if (flag('strict')) {
  const blocking = results.filter((r) => r.state === 'missing' && ['adb', 'rnw', 'playwright'].includes(r.id))
  if (blocking.length > 0) {
    console.error(`\n--strict 失败：${blocking.map((r) => r.id).join(', ')} 缺失`)
    process.exit(1)
  }
}
