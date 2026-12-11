#!/usr/bin/env node
/**
 * W14-06 —— Windows 真机可跑通的一键 Android 构建脚本（不装任何新依赖）。
 *
 * 它做四件事，每一步都能单独跑：
 *   1. `expo prebuild --platform android --no-install`（带上 apps/mobile/plugins/prebuild-compat.cjs
 *      这个 `--require` 垫片，否则在本仓库「路径含非 ASCII」的目录里必然卡死，见该文件头注释）
 *   2. 可选：把生成出来的 `android/app/build.gradle` 里的 versionCode 覆盖成指定值
 *      （**只改生成物，不动根 package.json**：根 quantity 是测试基准，见 W14-06-REPORT.md 的双源风险）
 *   3. 可选：把发布过的证书（默认 `%USERPROFILE%\.android\debug.keystore`）放到
 *      `android/app/debug.keystore`，让 release 构建类型签出与 `config/appIdentity.json`
 *      的 `expectedCertSha256` 一致的包
 *   4. `gradle assembleRelease`（本地 Gradle + JDK21 + `-Pandroid.overridePathCheck=true`
 *      + ASCII 的 `--project-cache-dir`），最后 `apksigner verify --print-certs` 并与
 *      `config/appIdentity.json` 比对
 *
 * 用法：node scripts/build-android.mjs --help
 */

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const MOBILE = path.join(ROOT, 'apps', 'mobile')
const ANDROID = path.join(MOBILE, 'android')
const COMPAT = path.join(MOBILE, 'plugins', 'prebuild-compat.cjs')
const IDENTITY_PATH = path.join(ROOT, 'config', 'appIdentity.json')

// 日志与 Gradle 项目缓存都放 ASCII 目录：Gradle 在非 ASCII 路径上会报路径检查失败
const ASCII_TMP = path.join(os.tmpdir(), 'jingluo-w14-06')
const LOG_DIR = path.join(ASCII_TMP, 'logs')
const PROJECT_CACHE_DIR = path.join(ASCII_TMP, 'gradle-project-cache')

const DEFAULTS = {
  gradleHome: process.env.GRADLE_HOME || 'D:/android-tools/gradle-8.14.3',
  javaHome: process.env.JAVA_HOME || 'D:/android-tools/jdk-21.0.13+9',
  androidHome: process.env.ANDROID_HOME || 'D:/android-sdk',
  keystore: path.join(os.homedir(), '.android', 'debug.keystore'),
}

const HELP = `W14-06 Android 构建脚本（Windows / 非 ASCII 仓库路径）

用法：
  node scripts/build-android.mjs [选项]

选项：
  -h, --help                显示本帮助
  --clean                   prebuild 前删掉 apps/mobile/android（默认复用已生成的目录）
  --prebuild-only           只跑 prebuild，不跑 Gradle
  --gradle-only             跳过 prebuild，直接对现成的 android/ 跑 Gradle
  --dry-run                 只打印将要执行的命令
  --variant <release|debug> Gradle 构建类型，默认 release
  --version-code <N>        覆盖生成的 android/app/build.gradle 的 versionCode（不动根 package.json）
  --arch <a,b>              -PreactNativeArchitectures，默认 arm64-v8a,x86_64
  --keystore <path>         发布证书，默认 %USERPROFILE%\\.android\\debug.keystore
  --proxy <url>             Gradle 用的 HTTP 代理（如 http://127.0.0.1:7897）。
                            本机直连 github/maven 不通，Java toolchain 需要走代理下载
  --gradle <launcher|wrapper>
                            launcher：用 --gradle-home 下那个本地 Gradle（默认，免下载）
                            wrapper ：用项目自带 gradle-wrapper.jar 拉 distributionUrl
                                       （AGP 要求 Gradle 9.4.1，本地只有 8.14.3 时用它）
  --gradle-home <path>      Gradle 安装目录，默认 ${DEFAULTS.gradleHome}
  --java-home <path>        JDK 目录，默认 ${DEFAULTS.javaHome}
  --android-home <path>     Android SDK 目录，默认 ${DEFAULTS.androidHome}

产物：
  apps/mobile/android/app/build/outputs/apk/<variant>/app-<variant>.apk

环境变量（均可选）：
  GRADLE_HOME / JAVA_HOME / ANDROID_HOME / W1406_KEYSTORE

说明：
  * 本脚本不装任何依赖；prebuild 通过 NODE_OPTIONS=--require 加载
    apps/mobile/plugins/prebuild-compat.cjs，绕过两个 Windows/非 ASCII 缺陷
    （fs.cpSync 静默失效、tinyglobby.globSync 在 ** + 通配文件名上死循环）。
  * 日志写到 ${LOG_DIR}（ASCII 路径）。
`

const parseArgs = (argv) => {
  const options = {
    clean: false,
    prebuildOnly: false,
    gradleOnly: false,
    dryRun: false,
    variant: 'release',
    versionCode: null,
    arch: 'arm64-v8a,x86_64',
    keystore: process.env.W1406_KEYSTORE || path.join(os.homedir(), '.android', 'debug.keystore'),
    proxy: process.env.W1406_PROXY || process.env.HTTPS_PROXY || process.env.https_proxy || '',
    gradleMode: process.env.W1406_GRADLE_MODE || 'launcher',
    gradleHome: DEFAULTS.gradleHome,
    javaHome: DEFAULTS.javaHome,
    androidHome: DEFAULTS.androidHome,
    help: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    const takeValue = () => {
      const value = argv[i + 1]
      if (value === undefined || value.startsWith('--')) throw new Error(`选项 ${arg} 缺少取值`)
      i += 1
      return value
    }
    switch (arg) {
      case '-h':
      case '--help':
        options.help = true
        break
      case '--clean':
        options.clean = true
        break
      case '--prebuild-only':
        options.prebuildOnly = true
        break
      case '--gradle-only':
        options.gradleOnly = true
        break
      case '--dry-run':
        options.dryRun = true
        break
      case '--variant':
        options.variant = takeValue()
        if (!['release', 'debug'].includes(options.variant)) throw new Error('--variant 只支持 release / debug')
        break
      case '--version-code': {
        const raw = takeValue()
        const parsed = Number.parseInt(raw, 10)
        if (!Number.isInteger(parsed) || parsed <= 0) throw new Error(`--version-code 必须是正整数，收到 ${raw}`)
        options.versionCode = parsed
        break
      }
      case '--arch':
        options.arch = takeValue()
        break
      case '--keystore':
        options.keystore = takeValue()
        break
      case '--proxy':
        options.proxy = takeValue()
        break
      case '--gradle':
        options.gradleMode = takeValue()
        if (!['launcher', 'wrapper'].includes(options.gradleMode)) throw new Error('--gradle 只支持 launcher / wrapper')
        break
      case '--gradle-home':
        options.gradleHome = takeValue()
        break
      case '--java-home':
        options.javaHome = takeValue()
        break
      case '--android-home':
        options.androidHome = takeValue()
        break
      default:
        throw new Error(`未知选项 ${arg}（用 --help 看用法）`)
    }
  }
  if (options.prebuildOnly && options.gradleOnly) throw new Error('--prebuild-only 与 --gradle-only 不能同时给')
  return options
}

/* ── 日志 ─────────────────────────────────────────────────────────────────── */
let logFile = null
const log = (message) => {
  const line = message.endsWith('\n') ? message : message + '\n'
  process.stdout.write(line)
  if (logFile) fs.appendFileSync(logFile, line)
}
const logStderr = (message) => {
  const line = message.endsWith('\n') ? message : message + '\n'
  process.stderr.write(line)
  if (logFile) fs.appendFileSync(logFile, line)
}
const startLog = () => {
  fs.mkdirSync(LOG_DIR, { recursive: true })
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  logFile = path.join(LOG_DIR, `build-${stamp}.log`)
  return logFile
}

/* ── 执行 ─────────────────────────────────────────────────────────────────── */
const quote = (value) => (/[\s"]/.test(value) ? `"${value.replace(/"/g, '\\"')}"` : value)

const run = (label, command, args, spawnOptions, options) => {
  const pretty = `$ ${quote(command)} ${args.map(quote).join(' ')}`
  log(`\n── ${label} ─────────────────────────────────────────────`)
  log(`${pretty}`)
  if (spawnOptions.cwd) log(`  cwd: ${spawnOptions.cwd}`)
  if (options.dryRun) {
    log('  (--dry-run：不执行)')
    return { status: 0, stdout: '', stderr: '' }
  }
  const result = spawnSync(command, args, {
    cwd: spawnOptions.cwd,
    env: spawnOptions.env,
    encoding: 'utf8',
    maxBuffer: 128 * 1024 * 1024,
  })
  if (result.stdout) log(result.stdout.trimEnd())
  if (result.stderr) logStderr(result.stderr.trimEnd())
  if (result.error) throw new Error(`${label} 无法启动：${result.error.message}`)
  if (result.status !== 0) throw new Error(`${label} 失败（退出码 ${result.status}）`)
  return result
}

const baseEnv = (options) => ({
  ...process.env,
  JAVA_HOME: options.javaHome,
  ANDROID_HOME: options.androidHome,
  ANDROID_SDK_ROOT: options.androidHome,
  GRADLE_USER_HOME: process.env.GRADLE_USER_HOME || path.join(os.homedir(), '.gradle'),
  PATH: [path.join(options.javaHome, 'bin'), process.env.PATH].filter(Boolean).join(path.delimiter),
})

/* ── 1. prebuild ──────────────────────────────────────────────────────────── */
const resolveExpoCliEntry = () => {
  const expoRequire = createRequire(path.join(MOBILE, 'package.json'))
  const expoPackageJson = expoRequire.resolve('expo/package.json')
  const cliRequire = createRequire(expoPackageJson)
  const cliPackageJsonPath = cliRequire.resolve('@expo/cli/package.json')
  const cliPackageJson = JSON.parse(fs.readFileSync(cliPackageJsonPath, 'utf8'))
  const binRelative = cliPackageJson.bin && (cliPackageJson.bin.expo || Object.values(cliPackageJson.bin)[0])
  if (!binRelative) throw new Error('@expo/cli 的 package.json 里没有 bin 字段')
  return path.join(path.dirname(cliPackageJsonPath), binRelative)
}

const runPrebuild = (options) => {
  if (!fs.existsSync(COMPAT)) throw new Error(`缺少 compat 垫片：${COMPAT}`)
  const cliEntry = resolveExpoCliEntry()
  if (options.clean && fs.existsSync(ANDROID)) {
    log(`\n── 清理 ─────────────────────────────────────────────────`)
    log(`删除 ${ANDROID}`)
    if (!options.dryRun) fs.rmSync(ANDROID, { recursive: true, force: true })
  }
  const env = baseEnv(options)
  const requireArg = `--require ${quote(COMPAT)}`
  env.NODE_OPTIONS = env.NODE_OPTIONS ? `${env.NODE_OPTIONS} ${requireArg}` : requireArg
  log(`\n  NODE_OPTIONS=${env.NODE_OPTIONS}`)
  run('expo prebuild', process.execPath, [cliEntry, 'prebuild', '--platform', 'android', '--no-install'], {
    cwd: MOBILE,
    env,
  }, options)
}

/* ── 2. versionCode 覆盖 ──────────────────────────────────────────────────── */
const applyVersionCode = (options) => {
  if (options.versionCode === null) return
  const gradlePath = path.join(ANDROID, 'app', 'build.gradle')
  if (!fs.existsSync(gradlePath)) throw new Error(`找不到 ${gradlePath}，先跑 prebuild`)
  const source = fs.readFileSync(gradlePath, 'utf8')
  const pattern = /versionCode\s+\d+/
  if (!pattern.test(source)) throw new Error('生成的 build.gradle 里没有 versionCode，无法覆盖')
  const patched = source.replace(pattern, `versionCode ${options.versionCode}`)
  if (patched === source) {
    log(`\n── versionCode ──────────────────────────────────────────`)
    log(`  已经是 ${options.versionCode}，跳过`)
    return
  }
  log(`\n── versionCode 覆盖 ─────────────────────────────────────`)
  log(`  ${gradlePath}`)
  log(`  ${source.match(pattern)[0]} → versionCode ${options.versionCode}`)
  log('  注意：只改生成物；根 package.json 的 androidVersionCode 保持不变（双源，见报告）')
  if (!options.dryRun) fs.writeFileSync(gradlePath, patched, 'utf8')
}

/* ── 3. 证书 ──────────────────────────────────────────────────────────────── */
const keystoreFingerprint = (options, keystorePath) => {
  const keytool = path.join(options.javaHome, 'bin', process.platform === 'win32' ? 'keytool.exe' : 'keytool')
  const result = spawnSync(keytool, ['-list', '-v', '-keystore', keystorePath, '-storepass', 'android', '-alias', 'androiddebugkey'], { encoding: 'utf8' })
  const match = (result.stdout || '').match(/SHA256:\s*([0-9A-F:]+)/i)
  return match ? match[1].toLowerCase().replace(/:/g, '') : null
}

const installKeystore = (options) => {
  log(`\n── 签名证书 ────────────────────────────────────────────`)
  const target = path.join(ANDROID, 'app', 'debug.keystore')
  if (!fs.existsSync(options.keystore)) {
    logStderr(`  ! 找不到发布证书 ${options.keystore}，跳过（构建出的包与已装包签名会不一致）`)
    return
  }
  const fingerprint = keystoreFingerprint(options, options.keystore)
  const identity = fs.existsSync(IDENTITY_PATH) ? JSON.parse(fs.readFileSync(IDENTITY_PATH, 'utf8')) : {}
  const expected = (identity.expectedCertSha256 || '').toLowerCase()
  log(`  源证书: ${options.keystore}`)
  log(`  SHA-256: ${fingerprint || '(keytool 读取失败)'}`)
  if (expected) log(`  config/appIdentity.json expectedCertSha256: ${expected}`)
  if (fingerprint && expected && fingerprint !== expected) {
    logStderr('  ! 该证书与 appIdentity.expectedCertSha256 不一致：装到已装机上无法覆盖（签名不同）')
  } else if (fingerprint && expected) {
    log('  √ 与 expectedCertSha256 一致')
  }
  if (options.dryRun) {
    log(`  (--dry-run：不复制到 ${target})`)
    return
  }
  fs.copyFileSync(options.keystore, target)
  log(`  → 已复制到 ${target}`)
}

/* ── 4. Gradle ────────────────────────────────────────────────────────────── */
const resolveGradleInvocation = (options) => {
  const launcherJar = fs
    .readdirSync(path.join(options.gradleHome, 'lib'))
    .find((name) => /^gradle-launcher-.*\.jar$/.test(name))
  if (!launcherJar) throw new Error(`${options.gradleHome}/lib 下找不到 gradle-launcher-*.jar`)
  const java = path.join(options.javaHome, 'bin', process.platform === 'win32' ? 'java.exe' : 'java')
  if (!fs.existsSync(java)) throw new Error(`找不到 java：${java}`)
  return {
    command: java,
    // 直接用 launcher jar 起 Gradle，避开 gradle.bat / cmd.exe 在非 ASCII 路径上的引号问题
    prefix: ['-classpath', path.join(options.gradleHome, 'lib', launcherJar), 'org.gradle.launcher.GradleMain'],
  }
}

const resolveWrapperInvocation = (options) => {
  const wrapperJar = path.join(ANDROID, 'gradle', 'wrapper', 'gradle-wrapper.jar')
  if (!fs.existsSync(wrapperJar)) throw new Error(`找不到 ${wrapperJar}，先跑 prebuild`)
  const java = path.join(options.javaHome, 'bin', process.platform === 'win32' ? 'java.exe' : 'java')
  return {
    command: java,
    prefix: ['-classpath', wrapperJar, 'org.gradle.wrapper.GradleWrapperMain'],
  }
}

const runGradle = (options) => {
  const gradle = options.gradleMode === 'wrapper' ? resolveWrapperInvocation(options) : resolveGradleInvocation(options)
  const task = options.variant === 'debug' ? 'assembleDebug' : 'assembleRelease'
  const proxyArgs = []
  if (options.proxy) {
    let parsed
    try {
      parsed = new URL(options.proxy)
    } catch {
      throw new Error(`--proxy 不是合法 URL：${options.proxy}`)
    }
    const host = parsed.hostname
    const port = parsed.port || (parsed.protocol === 'https:' ? '443' : '80')
    proxyArgs.push(
      `-Dhttp.proxyHost=${host}`,
      `-Dhttp.proxyPort=${port}`,
      `-Dhttps.proxyHost=${host}`,
      `-Dhttps.proxyPort=${port}`,
      '-Dhttp.nonProxyHosts=localhost|127.0.0.1',
    )
  }
  const args = [
    ...gradle.prefix,
    ...proxyArgs,
    task,
    '--console=plain',
    '--stacktrace',
    '-Pandroid.overridePathCheck=true',
    '--project-cache-dir',
    PROJECT_CACHE_DIR,
    `-PreactNativeArchitectures=${options.arch}`,
  ]
  fs.mkdirSync(PROJECT_CACHE_DIR, { recursive: true })
  const env = baseEnv(options)
  if (proxyArgs.length) {
    // 让 distribution 下载 / toolchain 下载 / 依赖下载都走代理
    env.GRADLE_OPTS = [env.GRADLE_OPTS, ...proxyArgs].filter(Boolean).join(' ')
    env.JAVA_TOOL_OPTIONS = ''
  }
  run(`gradle ${task}`, gradle.command, args, { cwd: ANDROID, env }, options)
}

/* ── 5. 校验 ──────────────────────────────────────────────────────────────── */
const apkPath = (options) => path.join(ANDROID, 'app', 'build', 'outputs', 'apk', options.variant, `app-${options.variant}.apk`)

const verifyApk = (options) => {
  const apk = apkPath(options)
  log(`\n── APK ──────────────────────────────────────────────────`)
  if (!fs.existsSync(apk)) throw new Error(`找不到 APK：${apk}`)
  const size = fs.statSync(apk).size
  const sha256 = createHash('sha256').update(fs.readFileSync(apk)).digest('hex')
  log(`  路径: ${apk}`)
  log(`  大小: ${(size / 1024 / 1024).toFixed(2)} MiB (${size} 字节)`)
  log(`  文件 SHA-256: ${sha256}`)

  const buildTools = fs
    .readdirSync(path.join(options.androidHome, 'build-tools'))
    .filter((name) => /^\d+\.\d+\.\d+$/.test(name))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
    .pop()
  const apksignerJar = path.join(options.androidHome, 'build-tools', buildTools, 'lib', 'apksigner.jar')
  const java = path.join(options.javaHome, 'bin', process.platform === 'win32' ? 'java.exe' : 'java')
  log(`\n  build-tools: ${buildTools}`)
  const result = run('apksigner verify --print-certs', java, ['-jar', apksignerJar, 'verify', '--print-certs', apk], { env: baseEnv(options) }, options)
  if (options.dryRun) return
  const certLine = (result.stdout || '').split(/\r?\n/).find((line) => /SHA-256 digest/i.test(line))
  const cert = certLine ? certLine.split(':').slice(1).join(':').trim().replace(/:/g, '').toLowerCase() : null
  const identity = JSON.parse(fs.readFileSync(IDENTITY_PATH, 'utf8'))
  const expected = (identity.expectedCertSha256 || '').toLowerCase()
  log(`\n── 签名比对 ────────────────────────────────────────────`)
  log(`  APK 证书 SHA-256:            ${cert || '(未解析到)'}`)
  log(`  appIdentity.expectedCertSha256: ${expected}`)
  if (cert && expected && cert === expected) {
    log('  √ 一致：与已装包同签，可覆盖安装（前提还要 versionCode 不小于已装版本）')
  } else {
    logStderr('  × 不一致：装到已装机上会被系统拒绝（签名不同）')
  }
  log(`\n  覆盖安装命令（先 adb devices 拿 serial）：`)
  log(`    adb -s <serial> install -r "${apk}"`)
}

/* ── main ─────────────────────────────────────────────────────────────────── */
const main = () => {
  let options
  try {
    options = parseArgs(process.argv.slice(2))
  } catch (error) {
    logStderr(`参数错误：${error.message}`)
    process.exitCode = 2
    return
  }
  if (options.help) {
    process.stdout.write(HELP)
    return
  }
  startLog()
  log(`工作包 W14-06 · Android 构建`)
  log(`仓库根: ${ROOT}`)
  log(`日志:   ${logFile}`)
  log(`JDK:    ${options.javaHome}`)
  log(`Gradle: ${options.gradleHome}`)
  log(`SDK:    ${options.androidHome}`)
  log(`variant=${options.variant} arch=${options.arch} versionCode=${options.versionCode === null ? '(根 package.json)' : options.versionCode}`)

  try {
    if (!fs.existsSync(options.javaHome)) throw new Error(`JDK 目录不存在：${options.javaHome}`)
    if (!fs.existsSync(options.gradleHome)) throw new Error(`Gradle 目录不存在：${options.gradleHome}`)
    if (!fs.existsSync(options.androidHome)) throw new Error(`Android SDK 目录不存在：${options.androidHome}`)

    if (!options.gradleOnly) runPrebuild(options)
    applyVersionCode(options)
    installKeystore(options)
    if (!options.prebuildOnly) {
      runGradle(options)
      verifyApk(options)
    }
    log(`\n✓ 完成`)
  } catch (error) {
    logStderr(`\n✗ 失败：${error.message}`)
    logStderr(`  完整日志：${logFile}`)
    process.exitCode = 1
  }
}

main()
