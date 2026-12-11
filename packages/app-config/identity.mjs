#!/usr/bin/env node
/**
 * identity.mjs —— 应用身份（包名 / 应用名 / 是否允许明文传输）的**读取器**，Issue #271。
 *
 * 为什么在 `@jingluo/app-config` 里，而不是只在 `scripts/lib/appIdentity.mjs` 里：
 * 读取这件事有两个消费方 —— 构建/校验脚本（根 `scripts/**`）与移动端自己的体检脚本
 * （`apps/mobile/scripts/cross-platform-check.mjs` 要从配置里取包名去 `adb` 查设备上装没装）。
 * 模块边界矩阵（`scripts/lib/boundary-rules.mjs` 的 `apps/mobile` 行）规定新壳只能依赖
 * `packages/*` 与业务层，**不能依赖根 `scripts/*`**：那条规矩的立意是「新壳只消费业务层与新包」，
 * 让移动端伸手进 `scripts/` 就是反方向。所以读取器归位到它该在的层 —— 一个两端都允许依赖的包；
 * `scripts/lib/appIdentity.mjs` 改成从这里 re-export，**实现只有这一份**（不允许各写一份，
 * 那正是 #323/#110 那类整文件重复的来源）。
 *
 * 这是**构建期**模块，不是运行时：它 import `node:fs`，只许被 Node 脚本按相对路径引用
 * （`import { loadAppIdentity } from '<…>/packages/app-config/identity.mjs'`），**app 代码不许 import**
 * （打进 bundle 会把 `node:fs` 拖进 RN）。它也**不进**本包的 `exports` 面 —— 本包「只开 `.` 一个入口」
 * 的规矩由 `src/app-config.test.ts` 钉着，那是给运行时代码用的；构建期消费者是 Node 脚本，走路径即可。
 * 运行时的 `getAppConfig()` 见 `./src/runtime.ts`，那里刻意没有 identity 块
 * （包名/证书指纹是构建脚本与 Gradle 的输入）—— 见 `./src/schema.ts` 的 `AppConfig` 注释。
 *
 * 读取器本身只做两件事：
 *   1. 唯一**来源**：`config/appIdentity.json`。本模块只负责读取并校验它，不存第二份值。
 *   2. 唯一**校验**：字段缺失 / 格式不对 / 多了未知字段 → 抛 `AppIdentityError`，调用方不许猜默认值。
 * 「已发布身份」的断言（`PUBLISHED_IDENTITY`）与全仓字面量扫描仍在 `scripts/lib/appIdentity.mjs`：
 * 那是**门禁**，不是读取。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/** 仓库根（本文件在 <root>/packages/app-config/ 下） */
export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

/** 唯一来源：配置文件（相对仓库根） */
export const APP_IDENTITY_REL_PATH = 'config/appIdentity.json'

/** Java / Android 包名语法（小写段 + 点，至少两段） */
export const RE_JAVA_PACKAGE = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/
/** 证书指纹：64 位小写十六进制（不接受 apksigner 的 AA:BB:… 写法） */
export const RE_CERT_SHA256 = /^[0-9a-f]{64}$/

/** 配置不合法（缺字段 / 格式不对）：调用方应当直接失败，不许猜默认值 */
export class AppIdentityError extends Error {
  constructor(message) {
    super(message)
    this.name = 'AppIdentityError'
  }
}

export const identityPath = (root = REPO_ROOT) => path.join(root, APP_IDENTITY_REL_PATH)

/** 逐字段校验；返回问题清单（空数组 = 合法）。未知顶层字段也算问题，防止拼错后静默失效。 */
export const validateAppIdentity = (value) => {
  const problems = []
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return [`顶层必须是 JSON 对象，实际是 ${Array.isArray(value) ? 'array' : typeof value}`]
  }
  const known = new Set([
    'applicationId',
    'namespace',
    'label',
    'expectedCertSha256',
    'allowInsecureUpdateTransport',
  ])
  for (const key of Object.keys(value)) {
    if (!known.has(key)) {
      problems.push(`未知字段 "${key}"（只认 ${[...known].join(' / ')}；拼错会静默失效，所以这里直接拦）`)
    }
  }
  for (const key of ['applicationId', 'namespace']) {
    const raw = value[key]
    if (typeof raw !== 'string' || raw.trim() === '') {
      problems.push(`${key} 必须是非空字符串（Android 包名，例如 com.example.app）`)
    } else if (!RE_JAVA_PACKAGE.test(raw.trim())) {
      problems.push(`${key} 不是合法的 Android 包名：'${raw}'`)
    }
  }
  const label = value.label
  if (label === null || typeof label !== 'object' || Array.isArray(label)) {
    problems.push('label 必须是对象：{ "zh": "应用名", "en": "English name" }')
  } else {
    for (const lang of ['zh', 'en']) {
      const raw = label[lang]
      if (typeof raw !== 'string' || raw.trim() === '') {
        problems.push(`label.${lang} 必须是非空字符串（桌面图标名 / 任务切换器名）`)
      } else if (raw !== raw.trim()) {
        problems.push(`label.${lang} 首尾不许有空白：'${raw}'`)
      }
    }
    for (const key of Object.keys(label)) {
      if (!['zh', 'en'].includes(key)) problems.push(`label 里有未知语言 "${key}"（目前只认 zh / en）`)
    }
  }
  const cert = value.expectedCertSha256
  if (typeof cert !== 'string' || !RE_CERT_SHA256.test(cert)) {
    problems.push(
      `expectedCertSha256 必须是 64 位小写十六进制字符串（apksigner 的 AA:BB:… 写法不认）：'${cert}'`,
    )
  }
  if (typeof value.allowInsecureUpdateTransport !== 'boolean') {
    problems.push('allowInsecureUpdateTransport 必须是 boolean（true = 允许更新链路走明文 http）')
  }
  return problems
}

/** 读配置并校验；任何不合法都抛 AppIdentityError（调用方不要兜底猜值） */
export const loadAppIdentity = (root = REPO_ROOT) => {
  const file = identityPath(root)
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (error) {
    throw new AppIdentityError(
      `[identity] 读不到 ${APP_IDENTITY_REL_PATH}：${error.message}\n` +
        '       它是包名 / 应用名 / 证书指纹的唯一来源，缺了不能猜（见 config/README.md）',
    )
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new AppIdentityError(`[identity] 解析 ${APP_IDENTITY_REL_PATH} 失败：${error.message}`)
  }
  const problems = validateAppIdentity(parsed)
  if (problems.length > 0) {
    throw new AppIdentityError(
      `[identity] ${APP_IDENTITY_REL_PATH} 不合法：\n${problems.map((p) => `  - ${p}`).join('\n')}`,
    )
  }
  return {
    applicationId: parsed.applicationId.trim(),
    namespace: parsed.namespace.trim(),
    label: { zh: parsed.label.zh, en: parsed.label.en },
    expectedCertSha256: parsed.expectedCertSha256,
    allowInsecureUpdateTransport: parsed.allowInsecureUpdateTransport,
  }
}
