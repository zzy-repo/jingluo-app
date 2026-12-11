/**
 * W10-08 —— `scripts/android-env.mjs` 的环境探测与失败关闭（负向对照全覆盖）。
 *
 * 这条脚本是「Expo + RN 安卓构建」的第一道门：它一旦返回「看起来能用」的成功，
 * 后面 Gradle 会在二十行之外炸，读报错的人先怀疑代码。所以这里每条断言都配一条**注入违规**
 * 的对照 —— 必须红、且必须点名缺什么；把违规还原回去必须变绿（证明红的原因就是那一处）。
 *
 * 边界（本文件刻意不做的事）：
 *   · 不安装任何包（任务铁律：禁止 pnpm/npm install）；
 *   · 不启动 emulator、不跑 Gradle 任务、不碰真机；
 *   · 不改写仓库里真实的 `android/local.properties` —— 所有写路径都落在临时目录
 *     （`--local-properties <tmp>` 或 `--no-write`）。
 *
 * 跑法：node --import ./tests/helpers/injected.mjs --test tests/unit/w10-08-android-env-probe.test.mjs
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..', '..')
const SCRIPT = path.join(ROOT, 'scripts', 'android-env.mjs')

const parseJson = (text) => {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

/** 跑一次探测脚本；stdout 严格是 JSON（--json）或 shell 片段，诊断在 stderr。 */
const probe = (args) => {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', cwd: ROOT })
  const stdout = result.stdout ?? ''
  const stderr = result.stderr ?? ''
  return { code: result.status, stdout, stderr, json: parseJson(stdout) }
}

/** 临时目录，测完即删（避免把伪造的 SDK 留在磁盘上）。 */
const withTmpDir = (t, prefix) => {
  const dir = mkdtempSync(path.join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

/**
 * 造一个假 SDK 根。默认三项俱全；`buildTools: false` 就是不建 build-tools 目录 ——
 * 这是本任务要求的负向对照（缺 build-tools）。
 * 目录里放一个占位文件：`platform-tools` 在真机上是文件（adb.exe）而非子目录，
 * 判空必须是「按所有条目数」，这条夹具顺便守住那个回归。
 */
const makeFakeSdk = (dir, { platformTools = true, platforms = true, buildTools = true } = {}) => {
  const fill = (name, entries) => {
    const full = path.join(dir, name)
    mkdirSync(full, { recursive: true })
    for (const entry of entries) {
      mkdirSync(path.join(full, entry), { recursive: true })
    }
  }
  if (platformTools) {
    mkdirSync(path.join(dir, 'platform-tools'), { recursive: true })
    writeFileSync(path.join(dir, 'platform-tools', process.platform === 'win32' ? 'adb.exe' : 'adb'), '')
  }
  if (platforms) fill('platforms', ['android-33'])
  if (buildTools) fill('build-tools', ['35.0.0'])
  return dir
}

/** 造一个假 JDK：只放 `release`（脚本的第一条读法，不需要真 java 可执行文件）。 */
const makeFakeJdk = (dir, version) => {
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, 'release'), `IMPLEMENTOR="fake"\nJAVA_VERSION="${version}"\n`, 'utf8')
  return dir
}

const makeFakeGradle = (dir) => {
  const binDir = path.join(dir, 'bin')
  mkdirSync(binDir, { recursive: true })
  writeFileSync(path.join(binDir, process.platform === 'win32' ? 'gradle.bat' : 'gradle'), '', 'utf8')
  return dir
}

// 这条探的是**作者机器的固定工具链**（D:/android-tools/jdk-21.0.13+9 与 D:/android-sdk，断言里也写死了这两个名字），
// 没有这套目录的机器（Linux CI / 别的开发机）上它不是回归而是环境不具备 —— 声明期跳过（报告里逐条可见，
// 不是用例体内的静默 return）。下面三条负向对照已改成**自带假 JDK / 假 SDK**，在任何机器上都真跑。
const AUTHOR_TOOLCHAIN = ['D:/android-tools/jdk-21.0.13+9', 'D:/android-sdk']
const HAS_AUTHOR_TOOLCHAIN = AUTHOR_TOOLCHAIN.every((dir) => existsSync(dir))
test('W10-08 环境探测：--json 给出 javaHome / androidHome / gradle，且 JDK 主版本 >= 21', {
  skip: HAS_AUTHOR_TOOLCHAIN ? false : `SKIP(env)：本机没有作者固定工具链 ${AUTHOR_TOOLCHAIN.join(' + ')}`,
}, (t) => {
  const good = probe(['--json', '--no-write'])
  assert.equal(good.code, 0, `环境探测应通过；stderr=${good.stderr}`)
  assert.ok(good.json, 'stdout 必须是可解析的 JSON')
  assert.equal(good.json.ok, true)
  assert.equal(typeof good.json.javaHome, 'string')
  // 「路径里带 jdk-21」只在作者那台 Windows 机器上成立（D:/android-tools/jdk-21.0.13+9）；
  // Linux 发行版装的 JDK 是 /usr/lib/jvm/java-21-openjdk-amd64 这类名字。要钉的是「探测选中的
  // 那个 JDK 真的是 >= 21」，所以直接拿该 javaHome 自己的 release 文件复核主版本，比看路径名更严。
  if (process.platform === 'win32') {
    assert.match(good.json.javaHome, /jdk-21/, 'JDK 应取 D:/android-tools/jdk-21.0.13+9')
  }
  assert.ok(good.json.javaVersion.major >= 21, `JDK 主版本必须 >= 21，实际 ${good.json.javaVersion.major}`)
  const releaseText = readFileSync(path.join(good.json.javaHome, 'release'), 'utf8')
  const releaseMajor = Number(/JAVA_VERSION="(\d+)/.exec(releaseText)?.[1])
  assert.ok(releaseMajor >= 21, `选中的 javaHome 自己的 release 文件必须是 >= 21，实际 ${String(releaseMajor)}`)
  assert.equal(releaseMajor, good.json.javaVersion.major, '报告的主版本必须与选中 JDK 的 release 文件一致')
  assert.equal(typeof good.json.androidHome, 'string')
  assert.match(good.json.androidHome, /android-sdk$/)
  assert.ok(good.json.gradle && typeof good.json.gradle === 'object', 'gradle 字段必须在')
  assert.match(String(good.json.gradle.version), /^\d+\.\d+/, 'gradle.version 应形如 8.14.3')
  assert.ok(Array.isArray(good.json.android.buildTools) && good.json.android.buildTools.length > 0)

  // 负向对照：同一套「应当通过」的期望，换成一个三项不全的假 SDK 必须不再通过。
  const broken = makeFakeSdk(withTmpDir(t, 'w10-08-sdk-broken-'), { buildTools: false })
  const bad = probe(['--json', '--no-write', '--android-home', broken])
  assert.notEqual(bad.code, 0, '缺 build-tools 的假 SDK 不许 exit 0')
  assert.equal(bad.json.ok, false)
})

test('负向对照：假 SDK 缺 build-tools → exit 1 且错误点名 build-tools；补齐后转绿', (t) => {
  const sdk = makeFakeSdk(withTmpDir(t, 'w10-08-sdk-'))
  // 自带假 JDK 21：本条只验 SDK 缺项，JDK 这一项不该依赖机器上装了什么（否则在没有固定工具链的机器上红的是 JDK，不是 build-tools）
  const jdk = makeFakeJdk(path.join(withTmpDir(t, 'w10-08-jdk21-'), 'jdk21'), '21.0.13')
  const gradle = makeFakeGradle(path.join(withTmpDir(t, 'w10-08-gradle-'), 'gradle-8.14.3'))
  const localProperties = path.join(sdk, 'local.properties')
  const args = ['--json', '--no-write', '--android-home', sdk, '--java-home', jdk, '--gradle-home', gradle, '--local-properties', localProperties]

  // 先造违规：删掉 build-tools（= 只有 platform-tools + platforms 的残缺 SDK）
  rmSync(path.join(sdk, 'build-tools'), { recursive: true, force: true })
  const bad = probe(args)
  assert.equal(bad.code, 1, '缺 build-tools 必须 exit 1（失败关闭）')
  assert.ok(bad.json, '--json 下即使失败也要给机器可读结果')
  assert.equal(bad.json.ok, false)
  assert.ok(bad.json.missing.includes('build-tools'), `missing 应点名 build-tools，实际 ${JSON.stringify(bad.json.missing)}`)
  assert.match(bad.stderr, /build-tools/, '人话错误信息也必须点名缺项')
  assert.match(bad.stderr, /缺项|缺少/)

  // 还原：补齐 build-tools 目录后，同一条命令必须转绿
  makeFakeSdk(sdk, { platformTools: false, platforms: false })
  const fixed = probe(args)
  assert.equal(fixed.code, 0, `补齐后应通过；stderr=${fixed.stderr}`)
  assert.equal(fixed.json.ok, true)
  assert.deepEqual(fixed.json.missing, [])
})

test('负向对照：JDK 17 的 --java-home → exit 1 并写明需要 >= 21；改为 21 后转绿', (t) => {
  const jdk = makeFakeJdk(path.join(withTmpDir(t, 'w10-08-jdk-'), 'jdk17'), '17.0.9')
  // 自带假 SDK：「改为 21 后转绿」要求 SDK 这一项也满足，不能指望机器上有固定位置的真 SDK
  const sdk = makeFakeSdk(withTmpDir(t, 'w10-08-sdk-for-jdk-'))
  const gradle = makeFakeGradle(path.join(withTmpDir(t, 'w10-08-gradle-jdk-'), 'gradle-8.14.3'))
  const localProperties = path.join(sdk, 'local.properties')
  const args = ['--json', '--no-write', '--java-home', jdk, '--android-home', sdk, '--gradle-home', gradle, '--local-properties', localProperties]

  const bad = probe(args)
  assert.equal(bad.code, 1, 'JDK 17 必须 exit 1')
  assert.equal(bad.json.ok, false)
  assert.equal(bad.json.javaHome, null, '不满足要求的 JDK 不许被当成可用')
  assert.ok(
    bad.json.errors.some((line) => /17\.0\.9/.test(line) && /21/.test(line)),
    `错误里要同时有实际版本与要求：${JSON.stringify(bad.json.errors)}`,
  )
  assert.equal(bad.json.candidates.java[0].major, 17, '候选明细要能自证版本，供人复核')
  assert.match(bad.stderr, /JDK/)

  // 还原：同一个目录改成 21.0.13
  makeFakeJdk(jdk, '21.0.13')
  const fixed = probe(args)
  assert.equal(fixed.code, 0, `改为 21 后应通过；stderr=${fixed.stderr}`)
  assert.equal(fixed.json.javaVersion.major, 21)
})

test('local.properties：生成带转义的 sdk.dir，幂等；sdk.dir 指错且 --no-write 时 exit 1', (t) => {
  const tmp = withTmpDir(t, 'w10-08-lp-')
  const localProperties = path.join(tmp, 'local.properties')
  // 自带假 JDK / 假 SDK：不依赖机器上的固定工具链
  const jdk = makeFakeJdk(path.join(tmp, 'jdk21'), '21.0.13')
  const sdk = makeFakeSdk(path.join(tmp, 'sdk'))
  const gradle = makeFakeGradle(path.join(tmp, 'gradle-8.14.3'))
  const base = ['--java-home', jdk, '--android-home', sdk, '--gradle-home', gradle]
  const expected = toSlash(probe(['--json', '--no-write', ...base, '--local-properties', localProperties]).json.androidHome)

  const created = probe(['--json', ...base, '--local-properties', localProperties])
  assert.equal(created.code, 0, `生成应成功；stderr=${created.stderr}`)
  assert.equal(created.json.localProperties.status, 'created')
  const text = readFileSync(localProperties, 'utf8')
  const line = text.split(/\r?\n/).find((row) => row.startsWith('sdk.dir='))
  assert.ok(line, 'local.properties 必须含 sdk.dir 行')
  const raw = line.slice('sdk.dir='.length)
  // 盘符冒号只有 Windows 路径才有；POSIX 路径里没有冒号，无从转义（这一条在 Linux 上物理不适用，不是放宽）
  if (/^[A-Za-z]:/.test(expected)) {
    assert.ok(raw.includes('\\:'), `Windows 盘符冒号必须转义，实际 ${raw}`)
  }
  if (process.platform === 'win32') {
    assert.ok(raw.includes('\\\\'), `Windows 路径反斜杠必须转义，实际 ${raw}`)
  }
  assert.equal(toSlash(raw.replace(/\\(.)/g, '$1')), expected, '转义后的值反转义回来必须等于探测到的 SDK')

  // 幂等：同参数再跑一次不许重写（status 必须回落成 unchanged）
  const again = probe(['--json', ...base, '--local-properties', localProperties])
  assert.equal(again.json.localProperties.status, 'unchanged')

  // 负向对照：把 sdk.dir 指向别处，--no-write 下必须红（不许静默容忍漂移）
  writeFileSync(localProperties, 'sdk.dir=/definitely/not/the/sdk\n', 'utf8')
  const bad = probe(['--json', '--no-write', ...base, '--local-properties', localProperties])
  assert.equal(bad.code, 1, 'sdk.dir 与探测结果不一致时必须 exit 1')
  assert.equal(bad.json.localProperties.status, 'mismatch')
  assert.match(bad.stderr, /sdk\.dir/)
  assert.match(readFileSync(localProperties, 'utf8'), /not\/the\/sdk/, '--no-write 不许偷改文件')

  // 还原：去掉 --no-write 后必须改回来并转绿
  const repaired = probe(['--json', ...base, '--local-properties', localProperties])
  assert.equal(repaired.code, 0)
  assert.equal(repaired.json.localProperties.status, 'updated')
})

test('中文路径：给出 -Pandroid.overridePathCheck=true 与 --project-cache-dir；纯 ASCII 路径下不给', (t) => {
  const base = withTmpDir(t, 'w10-08-path-')
  const chineseRoot = path.join(base, '05-工作仓库')
  mkdirSync(chineseRoot, { recursive: true })

  const cn = probe(['--json', '--no-write', '--project-root', chineseRoot])
  assert.equal(cn.json.hints.repoPathHasNonAscii, true, '含中文的项目路径必须被识别')
  assert.equal(cn.json.hints.gradlePathCheckFlag, '-Pandroid.overridePathCheck=true')
  assert.match(cn.json.hints.projectCacheDir, /^--project-cache-dir /)
  assert.match(cn.json.hints.projectCacheDir, /jingluo-gradle-cache/)
  assert.match(cn.json.hints.assembleDebug, /overridePathCheck=true/)

  // 负向对照：同一套「应当给出提示」的断言，在纯 ASCII 路径下必须不成立
  const ascii = probe(['--json', '--no-write', '--project-root', base])
  assert.equal(ascii.json.hints.repoPathHasNonAscii, false)
  assert.equal(ascii.json.hints.gradlePathCheckFlag, null)
  assert.equal(ascii.json.hints.projectCacheDir, null)
})

test('用法错误是 exit 2，不和「环境不满足的 exit 1」混在一起', () => {
  const unknown = probe(['--nope'])
  assert.equal(unknown.code, 2, '未知参数必须 exit 2')
  assert.match(unknown.stderr, /未知参数/)

  const missingValue = probe(['--android-home'])
  assert.equal(missingValue.code, 2, '缺参数值必须 exit 2')

  const help = probe(['--help'])
  assert.equal(help.code, 0, '--help 是正常退出')
  assert.match(help.stderr, /--no-write/)
})

/** 统一成正斜杠并去掉尾部斜杠，用于跨平台比较路径。 */
function toSlash(value) {
  return String(value).replace(/\\/g, '/').replace(/\/+$/, '')
}
