#!/usr/bin/env node
/**
 * appIdentity.mjs —— 应用身份（包名 / 应用名 / 已发布证书指纹 / 更新传输是否允许明文）的读取器 + 门禁规则。
 * Issue #271。
 *
 * 为什么要有这个模块：应用身份的四件事以前分别写死在四个地方（build.gradle 两处、strings.xml
 * 两处、device.mjs 一处、release-common.mjs 一处、capacitor.config.ts 一处），没有任何一处能回答
 * 「这个包的身份证是什么」。其中最危险的一条是包名：`DeviceFingerprintPlugin.java` 用
 * `sha256Hex(androidId + getPackageName())` 做设备指纹，包名一换，全网老设备的指纹同时变值 →
 * 服务端按新指纹判新人 → 额度、邀请关系、卡密绑定全部对不上（#243 / #252 / #264）。
 * 而且这个后果是**静默**的：包照装、App 照跑，只是账号换了人。
 *
 * 所以这里做两件事：
 *   1. 唯一**来源**：`config/appIdentity.json`。本模块只负责读取并校验它，不存第二份值。
 *      —— 读取器本身（`loadAppIdentity` / `validateAppIdentity` / `AppIdentityError`）现在住在
 *      `packages/app-config/identity.mjs`（`@jingluo/app-config/identity`），本文件 re-export：
 *      移动端体检脚本（`apps/mobile/scripts/**`）也要读同一个包名，而边界矩阵规定 apps/mobile
 *      不许依赖根 `scripts/*`。**实现仍然只有一份**，见文件下方的 import 注释。
 *   2. 唯一**断言**：`PUBLISHED_IDENTITY` 记着「已发布的身份是什么」。配置与它不相等 = 有人在
 *      动身份，门禁 FAIL 并列出必须连带做的事（迁移方案 / 白名单 / 证书迁移另开单）。
 *      断言不是来源 —— 它是那道「改一行就静默换掉用户账号」的闸门，和 `build.gradle` 里的
 *      `EXPECTED_CERT_SHA256` 是同一种写法。
 *
 * 门禁规则（`scripts/check-identity.mjs` / `pnpm check:identity`，单测 `tests/unit/app-identity.test.mjs`）：
 *   - 身份字面量不许出现在允许清单之外（允许：本配置、文档、测试样本、Java 包结构目录、
 *     服务端分发件 `deploy/**`）—— 这一条让「又添了一份副本」变成构建红，而不是线上事故；
 *   - `config/appIdentity.json` 的包名/应用名/证书指纹必须与 `PUBLISHED_IDENTITY` 一致；
 *   - `allowInsecureUpdateTransport === false` 时，更新链路的清单/下载地址里不许有 `http://`；
 *   - `res/values/strings.xml` 不许再声明那四个由 `resValue` 生成的字符串（否则资源重复）。
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

// 读取器（读 + 校验 config/appIdentity.json）的真源在 `@jingluo/app-config/identity`：
// 它的两个消费方是构建脚本与移动端体检脚本（apps/mobile/scripts/**），而边界矩阵规定
// apps/mobile 只能依赖 packages/* 与业务层、不能依赖根 scripts/*。所以实现归位到包里，本模块
// **re-export**，不复制第二份（重复实现会各自漂移，见 #323/#110）。
// 「已发布身份」的断言与全仓扫描属于门禁，留在本文件。
import {
  AppIdentityError,
  APP_IDENTITY_REL_PATH,
  identityPath,
  loadAppIdentity,
  RE_CERT_SHA256,
  RE_JAVA_PACKAGE,
  REPO_ROOT,
  validateAppIdentity,
} from '../../packages/app-config/identity.mjs'

export {
  AppIdentityError,
  APP_IDENTITY_REL_PATH,
  identityPath,
  loadAppIdentity,
  RE_CERT_SHA256,
  RE_JAVA_PACKAGE,
  REPO_ROOT,
  validateAppIdentity,
}

/**
 * 已发布的身份。**改这里 = 换用户账号身份 / 换签名**，必须与迁移方案同一个 PR。
 * 这份断言是故意写死的：包名不是纯标签，它是设备指纹（= 账号身份）的输入。
 */
export const PUBLISHED_IDENTITY = Object.freeze({
  applicationId: 'com.example.deepseekchat',
  label: '鲸落',
  expectedCertSha256: 'e7c5baee517ca2b2258950e934521f2fad448d00f72f2ff7297bdf4fa00aa8a1',
})

/** 历史包名（含当前已发布值）。仓库里除允许清单外任何地方出现都算漂移。 */
export const LEGACY_APPLICATION_IDS = Object.freeze(['com.example.deepseekchat'])

/**
 * 设备指纹输入串：与 `DeviceFingerprintPlugin.java` 的
 * `sha256Hex(androidId + getContext().getPackageName())` 同构。
 * 包名没变时，这里拼出来的字节必须与改动前逐字节相同（单测钉住这一点）。
 */
export const fingerprintInput = (androidId, identity = loadAppIdentity()) =>
  `${androidId}${identity.applicationId}`

/** 允许出现身份字面量的位置（相对仓库根的 POSIX 路径） */
export const IDENTITY_LITERAL_ALLOWED = Object.freeze([
  // 唯一来源本身
  /^config\/appIdentity\.json$/,
  // 门禁与断言必须写出这个值才能拦得住（同 scripts/check-hardcoded-ip.mjs 跳过自己的写法）
  /^scripts\/lib\/appIdentity\.mjs$/,
  /^scripts\/check-identity\.mjs$/,
  // 另一道门禁（CFG-PKG：包名字面量只许出现在真源）的规则表里必须写出包名才查得出包名（#165）。
  // 与 check-identity.mjs 同一类「门禁要写出值才拦得住」；它自己的豁免表见 scripts/check-config-single-source.mjs。
  /^scripts\/check-config-single-source\.mjs$/,
  /^tests\/unit\/app-identity\.test\.mjs$/,
  // 文档与历史记录保留原文（含根目录的波次交付报告 W*-REPORT.md）
  /^docs\//,
  /^CHANGELOG\.md$/,
  /^W\d+-\d+-REPORT\.md$/,
  // 测试样本（断言里必须写出期望值才能验证）
  /^tests\//,
  // Java 包结构目录 + package 声明：与 namespace 绑定，本单不动（issue 明确允许保留）
  /^android\/app\/src\/(?:main|test)\/java\//,
  // L1 原生模块的「老用户覆盖升级」兜底：旧包名下写入的 meta-data 键 `<旧包名>.ARTIFACT_VARIANT` 必须逐字读出，
  // 否则老用户升级后变体标记丢失。这是**读取历史数据所必需的字面量**，不是新的身份来源。
  /^apps\/mobile\/modules\/jingluo-native\/android\/src\/main\/java\/expo\/modules\/jingluonative\/JingluoNativeModule\.kt$/,
  // 服务端分发件：与 App 不同部署单元，本单边界不动（marker 默认值另单跟进）
  /^deploy\//,
])

/**
 * 扫描时跳过的目录名 / 前缀（依赖、产物、构建缓存、**台账区**）。
 *
 * `02-交付台账/` 是**过程记录**，不是产品仓库内容（`.gitignore` 第 64 行整目录挡住，
 * 单文件被 `git add -f` 强塞进索引的情况由 `tests/unit/w8-19-hygiene.test.mjs` 兜）。
 * 它以前没被跳过，后果是：台账里随手抄一段含包名/应用名的交付记录，就会让
 * `scripts/check-identity.mjs`（本模块的 scanIdentityLiterals）和 `app-identity` 用例变红 ——
 * 而台账文件按设计**不入库也不受门禁约束**，红的那条既没法修也不该修（改台账 = 篡改交付证据）。
 * 跳过是唯一自洽的口径：门禁只管产品仓库里该管的东西。
 * 负向对照见 `tests/unit/w9-01-appidentity-ledger-skip.test.mjs`（同内容不同目录名，一个被跳过一个被抓到）。
 */
const SKIP_DIR_NAMES = new Set([
  'node_modules',
  'dist',
  'dist-standard',
  'dist-internal',
  'dist-scroll',
  '.git',
  '.gradle',
  '.workflow-lite',
  'coverage',
  'build',
  'assets',
  // 交付台账（过程记录，按设计不入库 / 不进身份门禁）
  '02-交付台账',
])

const TEXT_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.mjs',
  '.cjs',
  '.jsx',
  '.json',
  '.xml',
  '.gradle',
  '.properties',
  '.sh',
  '.bash',
  '.java',
  '.kt',
  '.md',
  '.html',
  '.css',
  '.yml',
  '.yaml',
])

const toPosix = (p) => p.split(path.sep).join('/')

const collectTextFiles = (root, dir, out, depth = 0) => {
  if (depth > 12) return
  let entries
  try {
    entries = fs.readdirSync(path.join(root, dir), { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const rel = dir ? `${dir}/${entry.name}` : entry.name
    if (entry.isDirectory()) {
      if (SKIP_DIR_NAMES.has(entry.name)) continue
      // tools/ 下的第三方二进制与解包目录不扫
      collectTextFiles(root, rel, out, depth + 1)
      continue
    }
    if (!entry.isFile()) continue
    if (!TEXT_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) continue
    out.push(rel)
  }
}

/**
 * 在 git 工作树根上，只扫 git 管的文件（已跟踪 + 未跟踪但没被 .gitignore 忽略的）。
 *
 * 为什么：`apps/mobile/android/` 是 `expo prebuild` 的生成物（.gitignore 已忽略、永不入库），
 * 里面的 build.gradle / AndroidManifest.xml / MainActivity.kt 天然带包名。按目录遍历会把它们当成
 * 「又添了一份身份副本」，于是本机只要 prebuild 过一次，check:identity 就永远红。
 * 身份一致性的对象是「仓库里的源」，被忽略的生成物不属于它。
 *
 * 不是 git 根（例如测试用的临时副本）就返回 null，调用方回落到原来的目录遍历，语义不变。
 * 跳过名单（SKIP_DIR_NAMES）照样生效，避免 git 列表把被跳过的目录重新带回来。
 */
const gitListedTextFiles = (root) => {
  let top
  try {
    const res = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd: root, encoding: 'utf8' })
    if (res.status !== 0) return null
    top = res.stdout.trim()
  } catch {
    return null
  }
  if (path.resolve(top) !== path.resolve(root)) return null
  const res = spawnSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
  if (res.status !== 0) return null
  const out = []
  for (const rel of res.stdout.split('\0')) {
    if (rel === '') continue
    const parts = rel.split('/')
    if (parts.slice(0, -1).some((part) => SKIP_DIR_NAMES.has(part))) continue
    if (!TEXT_EXTENSIONS.has(path.extname(rel).toLowerCase())) continue
    if (!fs.existsSync(path.join(root, rel))) continue
    out.push(rel)
  }
  return out
}

/**
 * 全仓找身份字面量。允许清单外的命中 = 又添了一份副本（必须收敛回 config/appIdentity.json）。
 * @returns {{file: string, line: number, needle: string, text: string}[]}
 */
export const scanIdentityLiterals = (root = REPO_ROOT, { needles = null } = {}) => {
  const identity = loadAppIdentity(root)
  const targets = needles ?? [...new Set([identity.applicationId, identity.namespace, ...LEGACY_APPLICATION_IDS])]
  const files = gitListedTextFiles(root) ?? (() => {
    const walked = []
    collectTextFiles(root, '', walked)
    return walked
  })()
  const hits = []
  for (const rel of files) {
    if (IDENTITY_LITERAL_ALLOWED.some((re) => re.test(rel))) continue
    let text
    try {
      text = fs.readFileSync(path.join(root, rel), 'utf8')
    } catch {
      continue
    }
    const matched = targets.filter((needle) => needle && text.includes(needle))
    if (matched.length === 0) continue
    text.split('\n').forEach((line, index) => {
      for (const needle of matched) {
        if (line.includes(needle)) hits.push({ file: toPosix(rel), line: index + 1, needle, text: line.trim() })
      }
    })
  }
  return hits
}

/** 四个由 build.gradle 的 resValue 生成的字符串：strings.xml 里再出现就是资源重复 */
export const GENERATED_RES_STRINGS = Object.freeze([
  'app_name',
  'title_activity_main',
  'package_name',
  'custom_url_scheme',
])

/** strings.xml 里残留这些名字 → 与 resValue 撞车（编译期 duplicate resource） */
export const scanGeneratedResStrings = (root = REPO_ROOT) => {
  const rel = 'android/app/src/main/res/values/strings.xml'
  let text
  try {
    text = fs.readFileSync(path.join(root, rel), 'utf8')
  } catch {
    return []
  }
  const hits = []
  text.split('\n').forEach((line, index) => {
    for (const name of GENERATED_RES_STRINGS) {
      if (new RegExp(`<string\\s+name\\s*=\\s*"${name}"`).test(line)) {
        hits.push({ file: rel, line: index + 1, name, text: line.trim() })
      }
    }
  })
  return hits
}

/**
 * 更新链路里会被真的拿去请求的地址来源（改这里等于改更新端点，见 #268 / #269）。
 *
 * `config/endpoints.json` 是 #269 之后分发地址的**唯一来源**：地址从 .ts / .java 搬进这份 JSON
 * 之后，只扫那两个文件等于扫空 —— 明文闸门会永远是绿的（假绿比没有闸门更危险）。所以配置
 * 文件本身也必须在扫描列表里，取值走下面 JSON 分支（键名白名单见 `DOWNLOAD_TRANSPORT_KEYS`），
 * 报错会直接点出该文件的第几行。
 */
export const UPDATE_TRANSPORT_SOURCES = Object.freeze([
  'config/endpoints.json',
  'src/services/updateManifest.ts',
  'android/app/src/main/java/com/example/deepseekchat/UpdateEndpoint.java',
])

/**
 * `config/endpoints.json` 里属于**更新链路**的键（Issue #269）。
 *
 * 这份配置同时放着聊天 / 邀请 / 反馈地址（那是 #274 的服务端端点，走 https 是另一件事）。
 * 闸门只关心「更新链路里有没有明文」，所以配置源只收这两个键 —— 否则把
 * `allowInsecureUpdateTransport` 置 false 会被聊天地址的 http 卡住，报出来的还是一句看不懂的错。
 */
export const DOWNLOAD_TRANSPORT_KEYS = Object.freeze(['primaryBase', 'fallbackBase'])

const RE_URL_LITERAL = /(['"`])(https?:\/\/[^'"`\s]+)\1/g

/**
 * 收集更新链路的清单 / 下载地址字面量。
 * @returns {{urls: {file: string, line: number, url: string}[], missing: string[]}}
 */
export const collectUpdateTransportUrls = (root = REPO_ROOT, sources = null) => {
  const effectiveSources =
    sources ??
    UPDATE_TRANSPORT_SOURCES.filter(
      (rel) => rel !== 'android/app/src/main/java/com/example/deepseekchat/UpdateEndpoint.java' || fs.existsSync(path.join(root, rel)),
    )
  const urls = []
  const missing = []
  for (const rel of effectiveSources) {
    let text
    try {
      text = fs.readFileSync(path.join(root, rel), 'utf8')
    } catch {
      missing.push(rel)
      continue
    }
    // 配置源（JSON）：只收 download.* 那两行，见 DOWNLOAD_TRANSPORT_KEYS 的说明
    if (rel.endsWith('.json')) {
      const re = new RegExp(`"(?:${DOWNLOAD_TRANSPORT_KEYS.join('|')})"\\s*:\\s*"([^"]+)"`)
      text.split('\n').forEach((line, index) => {
        const match = re.exec(line)
        if (match && /^https?:\/\//.test(match[1])) urls.push({ file: rel, line: index + 1, url: match[1] })
      })
      continue
    }
    text.split('\n').forEach((line, index) => {
      RE_URL_LITERAL.lastIndex = 0
      let match
      while ((match = RE_URL_LITERAL.exec(line)) !== null) {
        urls.push({ file: rel, line: index + 1, url: match[2] })
      }
    })
  }
  return { urls, missing }
}

/**
 * 明文传输闸门：`allowInsecureUpdateTransport === false` 时，更新链路里不许有 http:// 地址。
 * 这条把 #268「先用明文 http 跑起来」的决策钉进配置：想收紧就改地址，想继续明文就写 true。
 */
export const updateTransportViolations = (identity, urls) => {
  if (identity.allowInsecureUpdateTransport !== false) return []
  return urls
    .filter((item) => item.url.startsWith('http://'))
    .map((item) => ({
      code: 'insecure-update-transport',
      file: item.file,
      line: item.line,
      message:
        `更新链路用了明文 http（${item.url}），但 ${APP_IDENTITY_REL_PATH} 的 ` +
        'allowInsecureUpdateTransport=false。\n' +
        '      统一签名下这条链路挡不住伪造包（已发布证书是公开的标准 debug key）：\n' +
        '      要么把清单/下载地址换成 https（#269），要么把该开关改回 true 并说明理由。',
    }))
}

/**
 * 已发布身份闸门：配置与 PUBLISHED_IDENTITY 不一致 = 有人在动账号身份。
 * 这里不「拦死」改动，而是要求它显式化 —— 同时改断言（= 声明换身份），并带上迁移方案。
 */
export const publishedIdentityViolations = (identity) => {
  const violations = []
  if (identity.applicationId !== PUBLISHED_IDENTITY.applicationId) {
    violations.push({
      code: 'published-application-id',
      file: APP_IDENTITY_REL_PATH,
      line: null,
      message:
        `applicationId 与已发布包名不一致：配置 ${identity.applicationId} ≠ 已发布 ${PUBLISHED_IDENTITY.applicationId}。\n` +
        '      包名是设备指纹（= 账号身份）的输入之一（DeviceFingerprintPlugin: sha256Hex(androidId + 包名)），\n' +
        '      换它会让全网老设备变成「新用户」：额度、邀请关系、卡密绑定全部对不上（#243 / #252 / #264）。\n' +
        '      真要换：同一个 PR 里改 scripts/lib/appIdentity.mjs 的 PUBLISHED_IDENTITY，并写清迁移方案\n' +
        '      （服务端指纹映射 / 白名单 / 是否保留旧包名）。不许在别的改动里顺手改。',
    })
  }
  if (identity.label.zh !== PUBLISHED_IDENTITY.label) {
    violations.push({
      code: 'published-label',
      file: APP_IDENTITY_REL_PATH,
      line: null,
      message:
        `label.zh 与已发布应用名不一致：配置 ${identity.label.zh} ≠ 已发布 ${PUBLISHED_IDENTITY.label}。\n` +
        '      应用名是用户可见的身份（桌面图标名 / 任务切换器名）。换名可以，但必须是单独一条改动并\n' +
        '      同步 PUBLISHED_IDENTITY，不能夹在别的 PR 里。',
    })
  }
  if (identity.expectedCertSha256 !== PUBLISHED_IDENTITY.expectedCertSha256) {
    violations.push({
      code: 'published-cert',
      file: APP_IDENTITY_REL_PATH,
      line: null,
      message:
        `expectedCertSha256 与已发布证书不一致：配置 ${identity.expectedCertSha256} ≠ 已发布 ${PUBLISHED_IDENTITY.expectedCertSha256}。\n` +
        '      这是签名迁移（已装用户无法覆盖升级），必须另开单并同步 PUBLISHED_IDENTITY。\n' +
        '      见 build.gradle 顶部「禁止顺手切换证书」。',
    })
  }
  return violations
}

/** 消费方必须真的从配置派生：解析它们「实际会用的包名」，与配置逐一比对 */
export const CONSUMER_MODULES = Object.freeze([
  { file: 'scripts/compat/lib/device.mjs', exportName: 'PACKAGE' },
  { file: 'scripts/release-common.mjs', exportName: 'PACKAGE_NAME' },
])

export const resolveConsumerPackages = async (root = REPO_ROOT) => {
  const resolved = []
  for (const consumer of CONSUMER_MODULES) {
    const full = path.join(root, consumer.file)
    if (!fs.existsSync(full)) {
      if (consumer.file === 'scripts/compat/lib/device.mjs') continue
      resolved.push({ ...consumer, value: null, error: '文件不存在' })
      continue
    }
    try {
      const mod = await import(`${pathToFileUrlHref(full)}?t=${Date.now()}`)
      resolved.push({ ...consumer, value: mod[consumer.exportName] ?? null, error: null })
    } catch (error) {
      resolved.push({ ...consumer, value: null, error: error.message })
    }
  }
  return resolved
}

const pathToFileUrlHref = (full) => {
  const normalized = toPosix(full)
  return /^[A-Za-z]:\//.test(normalized) ? `file:///${normalized}` : `file://${normalized}`
}

/**
 * 全量门禁：返回 { violations, info }。violations 空 = 通过。
 * 同步部分（字面量 / 资源 / 明文传输 / 已发布身份）先跑；消费方解析是异步的，由调用方 await。
 */
export const identityViolations = (root = REPO_ROOT) => {
  const identity = loadAppIdentity(root)
  const violations = []

  for (const hit of scanIdentityLiterals(root)) {
    violations.push({
      code: 'identity-literal',
      file: hit.file,
      line: hit.line,
      message:
        `写死了应用身份 "${hit.needle}"。包名/应用名的唯一来源是 ${APP_IDENTITY_REL_PATH}：\n` +
        '      改配置才能改身份；散落的副本改一处漏一处，漏的后果是设备指纹变值（= 账号换人）。\n' +
        `      确实必须写出这个字面量（文档 / 测试样本 / 服务端分发件），把路径加进\n` +
        '      scripts/lib/appIdentity.mjs 的 IDENTITY_LITERAL_ALLOWED 并注明理由。',
    })
  }

  for (const hit of scanGeneratedResStrings(root)) {
    violations.push({
      code: 'duplicate-res-string',
      file: hit.file,
      line: hit.line,
      message:
        `res 里又声明了 "${hit.name}"。它现在由 android/app/build.gradle 的 resValue 从\n` +
        `      ${APP_IDENTITY_REL_PATH} 生成，两边并存会编译失败（duplicate resource）。\n` +
        '      如果这是 `npx cap sync android` 写回来的，把这几行删掉即可（配置是唯一来源）。',
    })
  }

  const { urls, missing } = collectUpdateTransportUrls(root)
  for (const rel of missing) {
    violations.push({
      code: 'missing-transport-source',
      file: rel,
      line: null,
      message:
        '明文传输闸门的扫描源不存在。更新端点搬了家就同步 UPDATE_TRANSPORT_SOURCES，\n' +
        '      否则这条安全门禁会静默变成空跑。',
    })
  }
  violations.push(...updateTransportViolations(identity, urls))
  violations.push(...publishedIdentityViolations(identity))

  return { identity, violations, transports: urls }
}

/** 异步版：额外核对各消费方实际解析出来的包名 */
export const identityGate = async (root = REPO_ROOT) => {
  const result = identityViolations(root)
  for (const consumer of await resolveConsumerPackages(root)) {
    if (consumer.error) {
      result.violations.push({
        code: 'consumer-unresolvable',
        file: consumer.file,
        line: null,
        message: `读不出 ${consumer.exportName}：${consumer.error}（它必须从 ${APP_IDENTITY_REL_PATH} 派生）`,
      })
      continue
    }
    if (consumer.value !== result.identity.applicationId) {
      result.violations.push({
        code: 'consumer-drift',
        file: consumer.file,
        line: null,
        message:
          `${consumer.exportName} = ${JSON.stringify(consumer.value)} ≠ 配置的 applicationId ` +
          `${result.identity.applicationId}。两者不一致时，脚本会去 adb 查一个不存在的包，\n` +
          '      报「App 未安装」而不是报配置漂移。让它从 loadAppIdentity() 派生。',
      })
    }
  }
  return result
}
