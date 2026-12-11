#!/usr/bin/env node
/**
 * android-env.mjs —— Expo + RN 安卓构建环境探测 / 失败关闭 / Gradle 桥接（W10-08）。
 *
 * 为什么要有它：这条链上有四个「各说各话」的真源 —— JDK、Android SDK、Gradle 发行版、
 * `android/local.properties`。任何一处错位（JDK 17 装成默认、SDK 少 build-tools、
 * local.properties 指着上一个 SDK），Gradle 给出的报错都在二十行之外，读的人先怀疑代码。
 * 这个脚本把那四件事收成**一条命令 + 一个退出码**：
 *
 *   node scripts/android-env.mjs                # stdout 只出可 eval 的 shell 片段，诊断走 stderr
 *   eval "$(node scripts/android-env.mjs)"      # bash 里一次注入 JAVA_HOME/ANDROID_HOME/GRADLE_HOME
 *   node scripts/android-env.mjs --json         # 机器可读（别的脚本消费它，别解析人话输出）
 *   node scripts/android-env.mjs --help
 *
 * 失败关闭（本仓库铁律）：**不是「找到点东西就 exit 0」**。
 *   · JDK 主版本 < 21 → exit 1，逐条打印每个候选路径的真实版本；
 *   · SDK 缺 platform-tools / build-tools / platforms（或目录存在但为空）→ exit 1，点名缺哪个；
 *   · Gradle 发行版 < 8、且没有 GRADLE_HOME / android/gradlew 兜底 → exit 1；
 *   · 显式传了 `--java-home` / `--android-home` / `--gradle-home` 就**只认它**，不再回退到
 *     D:/ 的默认路径 —— 否则「我明明指了坏路径，它却绿了」是最坏的一种通过。
 * 退出码：0 通过 / 1 环境不满足（会写明缺什么）/ 2 用法错误。
 *
 * 已知坑：仓库路径含中文（`05-工作仓库`）。Gradle 的路径字符校验与 Windows 上的
 * 编码会让构建在 `:app:assembleDebug` 阶段炸掉，而报错指向的是缓存目录。
 * 探测到项目路径含非 ASCII 时，脚本在 `hints` 里给出：
 *   · `-Pandroid.overridePathCheck=true`
 *   · `--project-cache-dir <纯 ASCII 目录>`
 *   · `GRADLE_USER_HOME` 也别留在中文路径下
 * 这些**只是提示，脚本不会替你往 gradle.properties 写**（那属于构建脚本的 write scope）。
 *
 * 边界：本脚本不安装任何东西、不启动 emulator、不跑 Gradle 任务、不联网。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_PROJECT_ROOT = path.resolve(HERE, '..')

/**
 * 默认候选路径。
 *   · Windows 开发机：本机实测路径优先（W10-08 任务书给的就是这一组），之后才看环境变量。
 *   · 其它平台（Linux 构建机）：与 `scripts/build-android-release.sh` 同一口径 ——
 *     SDK 走 ANDROID_HOME → ANDROID_SDK_ROOT → `$HOME/鲸落/android-sdk`；
 *     JDK 走 JAVA_HOME → PATH 上 `java` 反推（脚本里是 `readlink -f $(command -v java)` 上两级）。
 *     D:/ 在 POSIX 上会被 path.resolve 拼成「仓库根/D:/…」这种假路径，所以不放进候选。
 */
const IS_WIN = process.platform === 'win32'
const PREFERRED_JDK = IS_WIN ? ['D:/android-tools/jdk-21.0.13+9'] : []
const PREFERRED_SDK = IS_WIN ? ['D:/android-sdk'] : [path.join(os.homedir(), '鲸落', 'android-sdk')]
const PREFERRED_GRADLE = IS_WIN ? ['D:/android-tools/gradle-8.14.3'] : []
const describeList = (list, fallback) => (list.length > 0 ? list.join(' / ') : fallback)

const MIN_JAVA_MAJOR = 21
const MIN_GRADLE_MAJOR = 8
/** SDK 根下必须存在的三个目录（缺一个 AGP 就跑不起来，不是「建议」。） */
const REQUIRED_SDK_DIRS = ['platform-tools', 'build-tools', 'platforms']

const EXIT_OK = 0
const EXIT_ENV = 1
const EXIT_USAGE = 2

const USAGE = `用法：
  node scripts/android-env.mjs [选项]

选项：
  --json                 输出去机器可读的 JSON（stdout 只有 JSON）
  --no-write             只校验，不改写 android/local.properties
  --project-root <dir>   把 <dir> 当成仓库根（默认：本脚本的上一级）
  --java-home <dir>      指定 JDK（只认它，不回退）
  --android-home <dir>   指定 Android SDK（只认它，不回退）
  --gradle-home <dir>    指定 Gradle 发行版（只认它，不回退）
  --local-properties <f> 指定 local.properties 路径（默认 <project-root>/android/local.properties）
  -h, --help             这份说明

退出码：0 通过 / 1 环境不满足（会写明缺什么）/ 2 用法错误`

// ───────────────────────────── 小工具 ─────────────────────────────

const toPosix = (p) => String(p).replace(/\\/g, '/')

const hasNonAscii = (p) => /[^\x00-\x7F]/.test(String(p))

const isDir = (p) => {
  try {
    return fs.statSync(p).isDirectory()
  } catch {
    return false
  }
}

const isFile = (p) => {
  try {
    return fs.statSync(p).isFile()
  } catch {
    return false
  }
}

const listDir = (dir) => {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort()
  } catch {
    return []
  }
}

/**
 * 「目录存在但空」要按**所有条目**数（platform-tools 里是 adb.exe / fastboot.exe 这类文件，
 * 一个子目录都没有 —— 用 listDir 数会把它误判成空目录，于是本机明明能用却报缺项）。
 */
const countEntries = (dir) => {
  try {
    return fs.readdirSync(dir).length
  } catch {
    return 0
  }
}

class UsageError extends Error {}

// ───────────────────────────── 参数 ─────────────────────────────

const parseArgs = (argv) => {
  const opts = {
    json: false,
    write: true,
    help: false,
    projectRoot: null,
    javaHome: null,
    androidHome: null,
    gradleHome: null,
    localProperties: null,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    const takeValue = (name) => {
      const value = argv[i + 1]
      if (value === undefined || value.startsWith('--')) {
        throw new UsageError(`${name} 需要一个路径参数`)
      }
      i += 1
      return value
    }
    switch (arg) {
      case '--json':
        opts.json = true
        break
      case '--no-write':
        opts.write = false
        break
      case '--help':
      case '-h':
        opts.help = true
        break
      case '--project-root':
        opts.projectRoot = takeValue(arg)
        break
      case '--java-home':
        opts.javaHome = takeValue(arg)
        break
      case '--android-home':
        opts.androidHome = takeValue(arg)
        break
      case '--gradle-home':
        opts.gradleHome = takeValue(arg)
        break
      case '--local-properties':
        opts.localProperties = takeValue(arg)
        break
      default:
        throw new UsageError(`未知参数：${arg}`)
    }
  }
  return opts
}

// ───────────────────────────── JDK ─────────────────────────────

/** 把 "1.8.0_302" / "21.0.13" / "17.0.9+9" 折成主版本号；折不出来返回 null。 */
const parseJavaMajor = (raw) => {
  const text = String(raw).trim().replace(/^"|"$/g, '')
  const match = text.match(/^(\d+)(?:\.(\d+))?/)
  if (!match) return null
  const first = Number(match[1])
  if (first === 1) {
    // 1.8.0_302 → 8
    return match[2] === undefined ? null : Number(match[2])
  }
  return first
}

/**
 * 读 JDK 版本：先读 `<jdk>/release`（纯文件、无副作用），读不到才 spawn `java -version`。
 * 两个都拿不到 → null（调用方按「找到了但证明不了版本」处理，仍然失败关闭）。
 */
const readJavaVersion = (javaHome) => {
  const releaseFile = path.join(javaHome, 'release')
  if (isFile(releaseFile)) {
    const text = fs.readFileSync(releaseFile, 'utf8')
    const line = text.split(/\r?\n/).find((row) => /^JAVA_VERSION\s*=/.test(row))
    if (line) {
      const version = line.slice(line.indexOf('=') + 1).trim().replace(/^"|"$/g, '')
      const major = parseJavaMajor(version)
      if (major !== null) return { version, major, source: 'release' }
    }
  }
  const exeName = process.platform === 'win32' ? 'java.exe' : 'java'
  const exe = path.join(javaHome, 'bin', exeName)
  if (!isFile(exe)) return null
  const run = spawnSync(exe, ['-XX:+IgnoreUnrecognizedVMOptions', '-version'], { encoding: 'utf8' })
  const output = `${run.stderr ?? ''}${run.stdout ?? ''}`
  const match = output.match(/version\s+"([^"]+)"/)
  if (!match) return null
  const major = parseJavaMajor(match[1])
  return major === null ? null : { version: match[1], major, source: 'java -version' }
}

/**
 * PATH 上 `java` 反推出的 JAVA_HOME（`<home>/bin/java` 的上两级，先解开软链）。
 * 与 build-android-release.sh 的 `dirname(dirname(readlink -f java))` 一致；找不到返回 null。
 */
const javaHomeFromPath = () => {
  const exeName = IS_WIN ? 'java.exe' : 'java'
  for (const dir of String(process.env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue
    const exe = path.join(dir, exeName)
    if (!isFile(exe)) continue
    try {
      return path.dirname(path.dirname(fs.realpathSync(exe)))
    } catch {
      return null
    }
  }
  return null
}

const defaultJavaCandidates = () => {
  const list = [...PREFERRED_JDK]
  if (process.env.JAVA_HOME) list.push(process.env.JAVA_HOME)
  if (!IS_WIN) {
    const fromPath = javaHomeFromPath()
    if (fromPath) list.push(fromPath)
  }
  return [...new Set(list.map((item) => path.resolve(item)))]
}

const probeJava = (explicit, errors, missing) => {
  const candidates = explicit ? [explicit] : defaultJavaCandidates()
  const tried = []
  for (const candidate of candidates) {
    const dir = path.resolve(candidate)
    if (!isDir(dir)) {
      tried.push({ home: toPosix(dir), exists: false, version: null, major: null })
      continue
    }
    const found = readJavaVersion(dir)
    tried.push({
      home: toPosix(dir),
      exists: true,
      version: found?.version ?? null,
      major: found?.major ?? null,
      source: found?.source ?? null,
    })
    if (found && found.major >= MIN_JAVA_MAJOR) {
      return { found: { home: toPosix(dir), version: found.version, major: found.major, source: found.source }, tried }
    }
  }

  // 失败关闭：把每个候选的真实情况都摆出来，不合并成一句「JDK 不可用」。
  if (tried.length === 0) {
    errors.push(
      `未找到 JDK：${describeList(PREFERRED_JDK, 'PATH 上没有 java')}，且环境变量 JAVA_HOME 未设置`,
    )
  }
  for (const item of tried) {
    if (!item.exists) {
      errors.push(`JDK 候选路径不存在：${item.home}`)
    } else if (item.version === null) {
      errors.push(`JDK 候选 ${item.home} 既无 release 文件也没有可执行的 bin/java，版本无法证明`)
    } else {
      errors.push(`JDK 候选 ${item.home} 版本为 ${item.version}，需要 >= ${MIN_JAVA_MAJOR}`)
    }
  }
  missing.push('jdk>=21')
  return { found: null, tried }
}

// ───────────────────────────── Android SDK ─────────────────────────────

const inspectSdk = (sdkDir) => {
  const missing = []
  const emptyDirs = []
  for (const name of REQUIRED_SDK_DIRS) {
    const full = path.join(sdkDir, name)
    if (!isDir(full)) {
      missing.push(name)
      continue
    }
    if (countEntries(full) === 0) {
      missing.push(name)
      emptyDirs.push(name)
    }
  }
  const platformTools = path.join(sdkDir, 'platform-tools')
  return {
    missing,
    emptyDirs,
    adb: isFile(path.join(platformTools, process.platform === 'win32' ? 'adb.exe' : 'adb')),
    buildTools: listDir(path.join(sdkDir, 'build-tools')),
    platforms: listDir(path.join(sdkDir, 'platforms')),
    emulator: isDir(path.join(sdkDir, 'emulator')),
    systemImages: isDir(path.join(sdkDir, 'system-images')),
    licenses: isDir(path.join(sdkDir, 'licenses')),
  }
}

const probeSdk = (explicit, errors, missing, warnings) => {
  // 显式环境变量在 POSIX 上排在约定位置之前（同 build-android-release.sh 的 `${ANDROID_HOME:-${ANDROID_SDK_ROOT:-…}}`）
  const fromEnv = [process.env.ANDROID_HOME, process.env.ANDROID_SDK_ROOT].filter(Boolean)
  const candidates = explicit
    ? [explicit]
    : [...new Set((IS_WIN ? [...PREFERRED_SDK, ...fromEnv] : [...fromEnv, ...PREFERRED_SDK]).map((item) => path.resolve(item)))]
  const inspected = []
  for (const candidate of candidates) {
    const dir = path.resolve(candidate)
    if (!isDir(dir)) {
      inspected.push({ home: toPosix(dir), exists: false, missing: [...REQUIRED_SDK_DIRS] })
      continue
    }
    const detail = inspectSdk(dir)
    inspected.push({ home: toPosix(dir), exists: true, ...detail })
    if (detail.missing.length === 0) {
      if (!detail.licenses) warnings.push(`${toPosix(dir)} 下没有 licenses 目录：AGP 首次构建可能因未接受许可而失败`)
      if (!detail.emulator) warnings.push(`${toPosix(dir)} 下没有 emulator：只能真机构建，跑不了模拟器`)
      return { found: { home: toPosix(dir), ...detail }, inspected }
    }
  }

  if (inspected.length === 0) {
    errors.push(`未找到 Android SDK：${describeList(PREFERRED_SDK, '无默认路径')} 不存在，且 ANDROID_HOME / ANDROID_SDK_ROOT 未设置`)
  }
  for (const item of inspected) {
    if (!item.exists) {
      errors.push(`Android SDK 候选路径不存在：${item.home}（缺 ${REQUIRED_SDK_DIRS.join(' / ')}）`)
      continue
    }
    if (item.missing.length > 0) {
      const empty = item.emptyDirs.length > 0 ? `；其中 ${item.emptyDirs.join(' / ')} 目录存在但为空` : ''
      errors.push(`Android SDK 缺项：${item.home} 下缺少 ${item.missing.join(' / ')}${empty}`)
    }
  }
  const uniqueMissing = [...new Set(inspected.flatMap((item) => item.missing ?? []))]
  missing.push(...(uniqueMissing.length > 0 ? uniqueMissing : [...REQUIRED_SDK_DIRS]))
  return { found: null, inspected }
}

// ───────────────────────────── Gradle ─────────────────────────────

const readGradleVersion = (gradleHome) => {
  const fromName = path.basename(gradleHome).match(/gradle-(\d+\.\d+(?:\.\d+)?)/)
  if (fromName) return fromName[1]
  const libDir = path.join(gradleHome, 'lib')
  try {
    const launcher = fs
      .readdirSync(libDir)
      .find((name) => /^gradle-launcher-.*\.jar$/.test(name))
    const fromJar = launcher?.match(/gradle-launcher-(\d+\.\d+(?:\.\d+)?)/)
    if (fromJar) return fromJar[1]
  } catch {
    /* 读不到就当没有 */
  }
  return null
}

const readWrapperVersion = (projectRoot) => {
  const file = path.join(projectRoot, 'android', 'gradle', 'wrapper', 'gradle-wrapper.properties')
  if (!isFile(file)) return null
  const match = fs.readFileSync(file, 'utf8').match(/^\s*distributionUrl\s*=.*gradle-(\d+\.\d+(?:\.\d+)?)-(?:all|bin)\.zip/m)
  return match ? match[1] : null
}

const probeGradle = (explicit, projectRoot, errors, missing, warnings) => {
  const candidates = explicit
    ? [explicit]
    : [...PREFERRED_GRADLE, ...(process.env.GRADLE_HOME ? [process.env.GRADLE_HOME] : [])]
  const tried = []
  for (const candidate of candidates) {
    const dir = path.resolve(candidate)
    if (!isDir(dir)) {
      tried.push({ home: toPosix(dir), exists: false })
      continue
    }
    const bat = path.join(dir, 'bin', 'gradle.bat')
    const sh = path.join(dir, 'bin', 'gradle')
    if (!isFile(bat) && !isFile(sh)) {
      tried.push({ home: toPosix(dir), exists: true, launcher: false })
      continue
    }
    const version = readGradleVersion(dir)
    const major = version ? Number(version.split('.')[0]) : null
    if (major === null) {
      errors.push(`Gradle 发行版 ${toPosix(dir)} 能找到 bin/gradle，但读不出版本号`)
      continue
    }
    if (major < MIN_GRADLE_MAJOR) {
      errors.push(`Gradle 发行版 ${toPosix(dir)} 版本为 ${version}，需要 >= ${MIN_GRADLE_MAJOR}`)
      continue
    }
    return {
      found: { home: toPosix(dir), version, command: toPosix(isFile(bat) ? bat : sh), source: 'distribution' },
      tried: [...tried, { home: toPosix(dir), exists: true, launcher: true, version }],
    }
  }

  // 没有发行版就看 wrapper：有 wrapper 不算环境错（RN 0.88 的 android 工程本来就带 gradlew）。
  const wrapper = path.join(projectRoot, 'android', process.platform === 'win32' ? 'gradlew.bat' : 'gradlew')
  if (isFile(wrapper)) {
    warnings.push(
      `未找到 Gradle 发行版 ${describeList(PREFERRED_GRADLE, '（GRADLE_HOME 未设置）')}，将回退到 ${toPosix(wrapper)}（wrapper）`,
    )
    // wrapper 的版本写在 gradle-wrapper.properties 的 distributionUrl 里（gradle-8.14.3-all.zip）；
    // 读不到就留 null，不猜。
    const wrapperVersion = readWrapperVersion(projectRoot)
    if (wrapperVersion && Number(wrapperVersion.split('.')[0]) < MIN_GRADLE_MAJOR) {
      errors.push(`Gradle wrapper 声明的版本为 ${wrapperVersion}，需要 >= ${MIN_GRADLE_MAJOR}`)
      missing.push('gradle>=8')
      return { found: null, tried }
    }
    return {
      found: { home: null, version: wrapperVersion, command: toPosix(wrapper), source: 'wrapper' },
      tried,
    }
  }
  errors.push(
    `未找到 Gradle：${describeList(PREFERRED_GRADLE, '无默认发行版')} 不存在，GRADLE_HOME 未设置，${toPosix(wrapper)} 也不存在`,
  )
  missing.push('gradle>=8')
  return { found: null, tried }
}

// ───────────────────────────── local.properties ─────────────────────────────

/**
 * Java properties 值转义：反斜杠、冒号、等号按规范改写。
 *
 * 为什么落盘写 Windows 原生分隔符（`D\:\\android-sdk`）而不是正斜杠：AGP 两种都认，但
 * 这里刻意把「反斜杠要转义」这件事做成**看得见**的事实 —— properties 里一个没转义的 `\`
 * 会被当成转义序列吃掉（`\a` 变 a），路径静默错位，Gradle 只会说「SDK 目录不存在」。
 */
const escapePropertiesValue = (value) =>
  String(value)
    .replace(/\\/g, '\\\\')
    .replace(/:/g, '\\:')
    .replace(/=/g, '\\=')
    .replace(/^ /, '\\ ')

const unescapePropertiesValue = (value) => String(value).replace(/\\(.)/g, '$1')

const readSdkDirFromProperties = (file) => {
  const text = fs.readFileSync(file, 'utf8')
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^\s*sdk\.dir\s*=(.*)$/)
    if (match) return unescapePropertiesValue(match[1].trim())
  }
  return null
}

const normalizePathForCompare = (value) => {
  if (!value) return ''
  const posix = toPosix(value).replace(/\/+$/, '')
  return process.platform === 'win32' ? posix.toLowerCase() : posix
}

const renderLocalProperties = (sdkDir) => `## 由 scripts/android-env.mjs 生成（W10-08）。本文件被 .gitignore 忽略，不要提交。
## 想改 SDK 位置：改 --android-home 或环境变量后重跑脚本，不要手改这里（手改会与探测结果漂移）。
sdk.dir=${escapePropertiesValue(nativeSeparators(sdkDir))}
`

/** 落盘用 Windows 原生分隔符（见 escapePropertiesValue 的说明），比较与展示仍用正斜杠。 */
const nativeSeparators = (posixPath) =>
  process.platform === 'win32' ? String(posixPath).replace(/\//g, '\\') : String(posixPath)

const handleLocalProperties = ({ file, sdkDir, write, errors, warnings }) => {
  const expected = toPosix(sdkDir)
  const escaped = escapePropertiesValue(nativeSeparators(expected))
  const base = { path: toPosix(file), sdkDir: expected, escaped }

  if (!isFile(file)) {
    if (!write) {
      warnings.push(`${toPosix(file)} 不存在；用 --no-write 所以没有生成（AGP 也会读 ANDROID_HOME）`)
      return { ...base, status: 'missing' }
    }
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, renderLocalProperties(expected), 'utf8')
    const written = readSdkDirFromProperties(file)
    if (normalizePathForCompare(written) !== normalizePathForCompare(expected)) {
      errors.push(`写入 ${toPosix(file)} 后回读的 sdk.dir 是 ${written}，与期望的 ${expected} 不一致`)
      return { ...base, status: 'write-failed' }
    }
    return { ...base, status: 'created' }
  }

  const current = readSdkDirFromProperties(file)
  if (normalizePathForCompare(current) === normalizePathForCompare(expected)) {
    return { ...base, status: 'unchanged', previous: current }
  }
  if (!write) {
    errors.push(
      `${toPosix(file)} 的 sdk.dir 指向 ${current ?? '(缺失)'}，与探测到的 SDK ${expected} 不一致；` +
        '--no-write 下不改写 —— 去掉 --no-write 重跑，或手工对齐',
    )
    return { ...base, status: 'mismatch', previous: current }
  }
  fs.writeFileSync(file, renderLocalProperties(expected), 'utf8')
  const written = readSdkDirFromProperties(file)
  if (normalizePathForCompare(written) !== normalizePathForCompare(expected)) {
    errors.push(`改写 ${toPosix(file)} 后回读的 sdk.dir 是 ${written}，与期望的 ${expected} 不一致`)
    return { ...base, status: 'write-failed', previous: current }
  }
  return { ...base, status: 'updated', previous: current }
}

// ───────────────────────────── 中文路径提示 ─────────────────────────────

const pickAsciiCacheDir = () => {
  const tmp = os.tmpdir()
  const base = hasNonAscii(tmp) ? 'C:/gradle-cache-jingluo' : path.join(tmp, 'jingluo-gradle-cache')
  return toPosix(path.resolve(base))
}

const buildHints = ({ projectRoot, nonAscii }) => {
  const cacheDir = pickAsciiCacheDir()
  if (!nonAscii) {
    return {
      repoPathHasNonAscii: false,
      gradlePathCheckFlag: null,
      projectCacheDir: null,
      assembleDebug: null,
      note: '项目路径全 ASCII：不需要额外参数',
    }
  }
  return {
    repoPathHasNonAscii: true,
    gradlePathCheckFlag: '-Pandroid.overridePathCheck=true',
    projectCacheDir: `--project-cache-dir ${cacheDir}`,
    gradleUserHome: `GRADLE_USER_HOME=${cacheDir}-user-home`,
    assembleDebug: `cd android && ./gradlew assembleDebug -Pandroid.overridePathCheck=true --project-cache-dir ${cacheDir}`,
    note:
      `项目路径含非 ASCII（${projectRoot}）。Gradle 的路径字符校验会在构建中段炸掉，报错却指向缓存目录 —— ` +
      '所以本地构建必须带上面的两个参数，且 GRADLE_USER_HOME 也别留在中文路径下。',
  }
}

// ───────────────────────────── 输出 ─────────────────────────────

const renderShellSnippet = (env, hints) => {
  const lines = [
    '# 由 scripts/android-env.mjs 生成（W10-08）；eval 进当前 shell：eval "$(node scripts/android-env.mjs)"',
    `export JAVA_HOME='${env.JAVA_HOME}'`,
    `export ANDROID_HOME='${env.ANDROID_HOME}'`,
    `export ANDROID_SDK_ROOT='${env.ANDROID_SDK_ROOT}'`,
  ]
  if (env.GRADLE_HOME) lines.push(`export GRADLE_HOME='${env.GRADLE_HOME}'`)
  lines.push(
    'export PATH="$JAVA_HOME/bin:$ANDROID_HOME/platform-tools:$ANDROID_HOME/emulator' +
      `${env.GRADLE_HOME ? ':$GRADLE_HOME/bin' : ''}:$PATH"`,
  )
  if (hints.repoPathHasNonAscii) {
    lines.push(`# 路径含非 ASCII，构建时必须带：${hints.gradlePathCheckFlag} ${hints.projectCacheDir}`)
  }
  return lines.join('\n')
}

const say = (text) => process.stderr.write(`${text}\n`)

// ───────────────────────────── main ─────────────────────────────

const main = () => {
  let opts
  try {
    opts = parseArgs(process.argv.slice(2))
  } catch (error) {
    if (error instanceof UsageError) {
      say(`[android-env] 用法错误：${error.message}`)
      say(USAGE)
      return EXIT_USAGE
    }
    throw error
  }
  if (opts.help) {
    say(USAGE)
    return EXIT_OK
  }

  const projectRoot = toPosix(path.resolve(opts.projectRoot ?? DEFAULT_PROJECT_ROOT))
  const errors = []
  const warnings = []
  const missing = []

  const javaProbe = probeJava(opts.javaHome, errors, missing)
  const sdkProbe = probeSdk(opts.androidHome, errors, missing, warnings)
  const gradleProbe = probeGradle(opts.gradleHome, projectRoot, errors, missing, warnings)
  const java = javaProbe.found
  const sdk = sdkProbe.found
  const gradle = gradleProbe.found

  const nonAscii = hasNonAscii(projectRoot)
  const hints = buildHints({ projectRoot, nonAscii })

  const localPropertiesFile = path.resolve(
    opts.localProperties ?? path.join(projectRoot, 'android', 'local.properties'),
  )
  const localProperties = sdk
    ? handleLocalProperties({ file: localPropertiesFile, sdkDir: sdk.home, write: opts.write, errors, warnings })
    : { path: toPosix(localPropertiesFile), status: 'skipped', reason: 'SDK 未通过校验，不生成 sdk.dir' }

  const ok = errors.length === 0 && java !== null && sdk !== null && gradle !== null

  const env = {
    JAVA_HOME: java?.home ?? null,
    ANDROID_HOME: sdk?.home ?? null,
    ANDROID_SDK_ROOT: sdk?.home ?? null,
    GRADLE_HOME: gradle?.home ?? null,
  }
  const shell = ok ? renderShellSnippet(env, hints) : null

  const payload = {
    ok,
    script: 'scripts/android-env.mjs',
    projectRoot,
    javaHome: java?.home ?? null,
    javaVersion: java ? { version: java.version, major: java.major, source: java.source } : null,
    androidHome: sdk?.home ?? null,
    android: sdk
      ? {
          adb: sdk.adb,
          buildTools: sdk.buildTools,
          platforms: sdk.platforms,
          emulator: sdk.emulator,
          systemImages: sdk.systemImages,
          licenses: sdk.licenses,
        }
      : null,
    gradle: gradle
      ? { home: gradle.home, version: gradle.version, command: gradle.command, source: gradle.source }
      : null,
    localProperties,
    env,
    shell,
    hints,
    missing: [...new Set(missing)],
    warnings,
    errors,
    candidates: { java: javaProbe.tried, sdk: sdkProbe.inspected, gradle: gradleProbe.tried },
  }

  if (opts.json) {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`)
  } else if (ok) {
    process.stdout.write(`${shell}\n`)
  }

  // 诊断一律走 stderr（--json 也照发）：人读的那份不能因为加了机器可读输出就消失。
  // stdout 保持纯净 —— 默认模式只有可 eval 的 shell 片段，--json 模式只有 JSON。
  const emitDiagnostics = () => {
    say(`[android-env] 项目根：${projectRoot}`)
    say(
      java
        ? `[android-env] JDK：${java.home}（${java.version}，来源 ${java.source}）`
        : '[android-env] JDK：✖ 未通过',
    )
    say(
      sdk
        ? `[android-env] Android SDK：${sdk.home}（build-tools ${sdk.buildTools.join(', ') || '—'}；platforms ${sdk.platforms.join(', ') || '—'}）`
        : '[android-env] Android SDK：✖ 未通过',
    )
    say(
      gradle
        ? `[android-env] Gradle：${gradle.home ?? '(wrapper)'}${gradle.version ? `（${gradle.version}）` : ''} → ${gradle.command}`
        : '[android-env] Gradle：✖ 未通过',
    )
    say(`[android-env] local.properties：${localProperties.status}（${localProperties.path}）`)
    for (const warning of warnings) say(`[android-env] ⚠ ${warning}`)
    if (hints.repoPathHasNonAscii) say(`[android-env] ⚠ ${hints.note}`)
    for (const error of errors) say(`[android-env] ✖ ${error}`)
  }
  emitDiagnostics()

  if (!ok) {
    say(`[android-env] 失败关闭：缺 ${[...new Set(missing)].join(' / ') || '（见上面的错误）'}`)
    return EXIT_ENV
  }
  return EXIT_OK
}

process.exitCode = main()
