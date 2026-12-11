#!/usr/bin/env node
/**
 * check-config-single-source.mjs —— 配置副本与硬编码回流门禁（Issue #10）。
 *
 * ## 为什么要有它
 *
 * 仓库里三样东西各有唯一真源，但历史上都被抄成过多份副本：
 *
 *   | 事实 | 唯一真源 | 抄出去的后果 |
 *   | --- | --- | --- |
 *   | 应用包名 | `config/appIdentity.json` | 包名是设备指纹的输入（`#243 / #252 / #264`），一换静默换账号 |
 *   | 服务地址 | `config/endpoints.json` | 换机器漏改一处 = 客户端打到已下线的机器，界面只会转圈 |
 *   | 版本号 | 根 `package.json` | 诊断上报 / 更新比较用错版本，灰度和回滚判断全错 |
 *
 * `check:identity` / `check:endpoints` / `check:ip` 已经守住各自的**主链路**；本门禁补的是
 * 「**副本回流**」这条缝 —— 尤其是新壳 `apps/mobile` 与 `scripts/` 这两处以前完全没有覆盖的地方。
 * 它不替代那三条，而是让「又添了一份字面量」在任何目录都变成一条命令能查出来的红。
 *
 * ## 规则表
 *
 * | 规则 | 命中内容 | 扫描范围 | 例外 |
 * | --- | --- | --- | --- |
 * | CFG-PKG | `com.example.deepseekchat`、`com.example.jingluo.rnlab` 字面量 | `src` `apps` `scripts` `packages` `android` `deploy` | `config/appIdentity.json`（真源）、`apps/mobile/app.config.ts`（读取方）、`scripts/lib/appIdentity.mjs`（身份断言 `PUBLISHED_IDENTITY`）、`android/app/src/main/java/**`（Java 包结构目录，语法强制） |
 * | CFG-URL | `http(s)://<ip/域名>` 字面量 | `src` `apps/mobile` `scripts` | `config/endpoints.json`（真源）、`tests/**`（夹具必须写地址才验得了地址）、回环 / 保留段 / RFC 2606 占位域名 / 文档与工具链站点（见 `ALLOWED_HOST_PATTERNS`）、第三方主机常量模块（见 `THIRD_PARTY_HOST_FILES`，逐文件放行） |
 * | CFG-VERSION | `1.4.0-beta.X` 形态的版本字面量 | `src` `apps` `scripts` `packages` `android` `deploy` + 根目录脚本 | 根 `package.json`（真源）、`CHANGELOG.md`、全部 `*.md`（文档/历史记录）、`tests/**`（夹具）、`*.lock` / `pnpm-lock.yaml` |
 *
 * ## 注释不算副本
 *
 * 扫描前把注释抹成空白（换行保留 → 行号不漂）。`updateManifest.ts` 里「唯一来源是
 * config/endpoints.json」这类说明文字、`build-apk.sh` 里回述历史的注释都不算副本 ——
 * 副本的定义是「可执行的字面量」。
 *
 * ## 行内豁免（必须带理由）
 *
 *     const PROBE = 'http://10.1.2.3:8080' // config-single-source-allow: 门禁自测夹具
 *
 * 空理由不算豁免。豁免逐条计入统计。
 *
 * ## 用法
 *
 *     node scripts/check-config-single-source.mjs            # 严格：有命中 exit 1
 *     node scripts/check-config-single-source.mjs --report   # 只报告不阻断（CI warn 档）
 *     node scripts/check-config-single-source.mjs --json     # 机器可读
 *     pnpm run check:config-single-source
 *
 * ## 退出码
 *
 *     0  干净（或 --report 档跑完）
 *     1  发现副本，逐条打印 `文件:行号  字面量 (规则)`
 *     2  用法 / 环境错误（未知参数、扫描范围为空、真源文件缺失）
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { isCommentOnlyLine } from './lib/textLines.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/** 真源文件（缺一个就是环境问题，不是「扫不到东西所以绿」） */
const SOURCES = ['config/appIdentity.json', 'config/endpoints.json', 'package.json']

/** 扫这些目录（相对仓库根）；每条规则再按自己的 scope 过滤 */
const SCAN_DIRS = ['src', 'apps', 'scripts', 'packages', 'deploy']

/** 根目录下单独扫的脚本/配置（不在上面那些目录里，但会拼地址 / 读版本） */
const ROOT_FILES = ['package.json']

/** 只看文本；二进制 / 产物一律跳过 */
const TEXT_EXT = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.mjs',
  '.cjs',
  '.jsx',
  '.json',
  '.gradle',
  '.xml',
  '.kt',
  '.java',
  '.sh',
  '.yml',
  '.yaml',
  '.properties',
  '.toml',
  '.html',
  '.css',
  '.md',
])

/** 任意层级都跳过的目录名（依赖 / 产物 / 缓存 / 原生构建中间件） */
const SKIP_DIRS = new Set([
  'node_modules',
  'dist',
  'dist-standard',
  'dist-scroll',
  'dist-internal',
  '.git',
  '.workflow-lite',
  'coverage',
  'build',
  '.gradle',
  '.expo',
  'Pods',
])

/** 包名字面量（含历史与新壳测试包名） */
const PACKAGE_IDS = ['com.example.deepseekchat', 'com.example.jingluo.rnlab']

/**
 * 包名规则的文件级例外：**每条都要写清为什么它必须是例外**。
 * 除此之外任何位置出现包名字面量 = 又添了一份副本。
 */
const PKG_EXEMPT_FILES = new Map([
  ['config/appIdentity.json', '唯一真源'],
  ['apps/mobile/app.config.ts', '读取方：从 config/appIdentity.json 取值，Issue #10 明确允许'],
  ['scripts/lib/appIdentity.mjs', '身份断言 PUBLISHED_IDENTITY（check:identity 的设计：断言不是来源，见该文件头）'],
])

/** 包名规则按路径前缀豁免：Java 包结构目录（`package com.example.x;` 由 javac 强制，改不了） */
const PKG_EXEMPT_PREFIXES = [
  [/^apps?\/mobile\/android\/app\/src\/(main|test|androidTest)\/java\//, 'Java 包结构目录（移动壳）'],
  [/^android\/app\/src\/(main|test|androidTest)\/java\//, 'Java 包结构目录（旧壳）'],
]

/**
 * 路径级例外（对所有规则可组合）。每一条都必须能回答「为什么这里必须写字面量」。
 * 判定的是**可执行字面量是否构成副本**：夹具 / 测试 / Java 包目录都不是「第二份真源」。
 */
const PATH_EXEMPTIONS = [
  {
    match: (p) => p.includes('/fixtures/'),
    rules: ['CFG-PKG', 'CFG-URL', 'CFG-VERSION'],
    reason: '夹具：必须写出字面量才验得了「这个值对不对」',
  },
  {
    match: (p) => /(^|\/)tests?(\/|$)/.test(p),
    rules: ['CFG-PKG', 'CFG-URL', 'CFG-VERSION'],
    reason: '测试：断言里必须写字面量',
  },
  {
    match: (p) => p.startsWith('deploy/'),
    rules: ['CFG-PKG'],
    reason: '分发侧服务端：要独立校验包名，不能依赖客户端仓库的 config（与 check:identity 同口径）',
  },
  {
    match: (p) => p.startsWith('apps/mobile/android/'),
    rules: ['CFG-PKG', 'CFG-URL', 'CFG-VERSION'],
    reason:
      'expo prebuild 生成物目录（.gitignore 第 71 行整目录不入库，`git ls-files apps/mobile/android` = 0）：' +
      '真源是 app.config.ts ← config/appIdentity.json + 根 package.json，FileProvider authority 由 plugins/withAndroidNativeModules.ts 从 cfg.android.package 拼出；' +
      '手改生成物既进不了库，也会被下一次 `expo prebuild` 覆盖。理由详见 docs/config-single-source-exceptions.md',
  },
  {
    match: (p) => p === 'scripts/check-config-single-source.mjs' || p === 'scripts/check-build-coupling.mjs',
    rules: ['CFG-PKG', 'CFG-URL', 'CFG-VERSION'],
    reason: '门禁自身：规则书必须写出字面量才说清「什么算副本」',
  },
]

/** 版本号副本：`1.4.0-beta.X` 形态 */
const VERSION_PATTERN = /\b\d+\.\d+\.\d+-beta\.\d+\b/

/** 版本规则的文件级例外 */
const VERSION_EXEMPT_FILES = new Map([
  ['package.json', '唯一真源（根 package.json 的 version）'],
  ['CHANGELOG.md', '历史记录：每个版本号都必须写在里面'],
])

/**
 * 地址规则放过的**主机**，分三类（都是「不是本应用服务地址」或「不是线上地址」）。
 * 加条目要写清属于哪一类；有疑义就按「服务地址」处理 —— 宁可多一条红，也不要放过一份副本。
 */
const ALLOWED_HOST_PATTERNS = [
  // 1) 回环 / 本地：只在开发机或测试里成立
  [/^(localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[::1\]|::1)$/i, '回环 / 本地地址'],
  // 2) 保留测试段与 RFC 2606 占位域名：不指向任何真实主机
  [/^(10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|169\.254\.\d+\.\d+|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+)$/, '私有 / 链路本地 / CGNAT 段（本地测试桩）'],
  [/^(192\.0\.2\.\d+|198\.51\.100\.\d+|203\.0\.113\.\d+)$/, 'RFC 5737 文档用测试段'],
  [/\.(test|invalid|localhost|local|example)$/i, 'RFC 6761 / RFC 2606 保留域名（.local 是脱敏器用的哨兵基址）'],
  [/^(www\.)?([A-Za-z0-9-]+\.)?example\.(com|org|net)$/i, 'RFC 2606 占位域名（含子域）'],
  // 3) 命名空间 / 仓库 / 文档与官网链接：不是本应用的服务地址
  [/^(schemas\.android\.com|schemas\.xmlsoap\.org)$/i, 'XML 命名空间 URI（不是可访问的服务）'],
  [/^(www\.)?(jitpack\.io|maven\.google\.com|repo1\.maven\.org)$/i, '构建仓库地址（Gradle 依赖源）'],
  [/^(www\.)?(github\.com|raw\.githubusercontent\.com|api\.github\.com|objects\.githubusercontent\.com)$/i, 'GitHub API / 分发（发布脚本用，不是应用服务地址）'],
  [/^(nodejs\.org|developer\.mozilla\.org|www\.w3\.org|w3\.org|schema\.org|registry\.npmjs\.org|npmjs\.com)$/i, '规范 / 文档站点'],
  [/^(docs\.)?(expo\.dev|reactnative\.dev|react\.dev|exp\.host)$/i, '框架文档 / Expo 服务（构建期工具链，不进客户端配置）'],
  [/^(platform|chat|api-docs)\.deepseek\.com$/i, '官网 / 文档 / 分享链接：用户可见文案，不是服务端点'],
]

/**
 * 第三方主机的**唯一字面量位置**（逐文件放行，只对 CFG-URL 生效）。
 *
 * 有些地址不属于本应用的服务发现体系：`api.nekoai.com.cn` 是发卡 / 支付网关（套餐、卡密、
 * 收款页），全站 HTTPS、由对方维护、不参与端点切换，也不在 `allowedHosts` 里。
 * 为了清零把它塞进 `config/endpoints.json` 是**伪造真源**：那份配置表达的是「一台机器三个端口的
 * 服务发现」，混进第三方主机后「换机器只改一处」这条假设立即失真，运行时要读它还得扩大
 * `__ENDPOINTS__` 注入子集。
 *
 * 正确的通道是：字面量收敛到一个常量模块（本仓库是 `src/services/ours/thirdPartyHosts.ts`），
 * 由本表**精确到文件**放行。加条目前必须能回答两个问题：
 *   1. 这主机为什么不是我们的服务端点（第三方 / 对方维护 / 不在白名单）？
 *   2. 字面量为什么必须留在这个文件（它是唯一真源，别处只能 import）？
 */
const THIRD_PARTY_HOST_FILES = new Map([
  [
    'src/services/ours/thirdPartyHosts.ts',
    '第三方发卡 / 支付网关主机的唯一字面量位置（不进 endpoints.json，理由见该文件头）',
  ],
  [
    'apps/mobile/babel.config.js',
    '构建入口（Babel 插件 `jingluo-inject-build-globals`）里 `__API_ORIGIN__` 的默认值：`api.deepseek.com` 是**上游公开 API 的 origin**，' +
      'config/endpoints.json 表达的是「本机服务发现（三端口 + 分发地址）」，两者不是同一类事实，塞进 endpoints.json 就是伪造真源。' +
      '三条注入实现（rspack.config.ts / packages/app-config/src/runtime.ts / 本文件）跑在三个互不相干的进程里，谁也不能 import 谁；' +
      'check-config-parity ⑤ 还会逐字比对这批默认值（清单见该脚本的 ORIGIN_COPIES，#64），改成引用会让它解析不到。详见 docs/config-single-source-exceptions.md',
  ],
  [
    'apps/mobile/metro.config.js',
    '同上：给 Metro 生成的 `node_modules/.cache/jingluo-metro-globals.js` 写 `__API_ORIGIN__` 兜底默认值，' +
      '是 babel 那一路的同源镜像（同一份上游公开 API origin，不同注入时机）。理由同上',
  ],
  [
    'apps/mobile/src/shell/adapters/modelsDeps.ts',
    '内置源 / 第三方源的默认 baseUrl（`api.deepseek.com`、`api.openai.com`）：**上游厂商 API 地址**，不是本应用的服务端点，' +
      '不在 endpoints.json 也不在 allowedHosts 里；本文件是这批默认值的唯一字面量位置。' +
      '本单（门禁收口）不动 UI 侧代码，等 models 域迁出 presentation 边界时再收成常量模块。详见 docs/config-single-source-exceptions.md',
  ],
])

/** 行内豁免标记（必须带理由） */
const ALLOW_MARK = 'config-single-source-allow'

const log = (...args) => console.log(...args)
const warn = (...args) => console.error(...args)
const rel = (file) => path.relative(ROOT, file).split(path.sep).join('/')

/** 把注释抹成空白（换行保留、长度不变 → 行号不漂；字符串内容保留） */
const blankComments = (text) => {
  const out = text.split('')
  let mode = 'code'
  let i = 0
  while (i < text.length) {
    const c = text[i]
    const n = text[i + 1]
    if (mode === 'code') {
      if (c === '/' && n === '/') {
        out[i] = ' '
        out[i + 1] = ' '
        mode = 'line'
        i += 2
        continue
      }
      if (c === '/' && n === '*') {
        out[i] = ' '
        out[i + 1] = ' '
        mode = 'block'
        i += 2
        continue
      }
      // `#` 注释只对 shell / properties / yaml 有意义，且只认行首（避免误伤 `#fff`）
      if (c === '#' && (i === 0 || text[i - 1] === '\n')) {
        out[i] = ' '
        mode = 'hash'
        i += 1
        continue
      }
      if (c === "'") mode = 'sq'
      else if (c === '"') mode = 'dq'
      else if (c === '`') mode = 'tpl'
      i += 1
      continue
    }
    if (mode === 'line' || mode === 'hash') {
      if (c === '\n') mode = 'code'
      else out[i] = ' '
      i += 1
      continue
    }
    if (mode === 'block') {
      if (c === '*' && n === '/') {
        out[i] = ' '
        out[i + 1] = ' '
        mode = 'code'
        i += 2
        continue
      }
      if (c !== '\n') out[i] = ' '
      i += 1
      continue
    }
    if (c === '\\') {
      i += 2
      continue
    }
    if ((mode === 'sq' && c === "'") || (mode === 'dq' && c === '"') || (mode === 'tpl' && c === '`')) {
      mode = 'code'
    }
    i += 1
  }
  return out.join('')
}

const allowReasonOf = (line) => {
  const at = line.indexOf(ALLOW_MARK)
  if (at === -1) return null
  const reason = line
    .slice(at + ALLOW_MARK.length)
    .replace(/^[:\s]+/, '')
    .trim()
  return reason.length > 0 ? reason : null
}

const URL_PATTERN = /https?:\/\/([A-Za-z0-9._-]+)/g

const hostAllowed = (host) => ALLOWED_HOST_PATTERNS.some(([pattern, reason]) => pattern.test(host) && reason)

const RULES = [
  {
    id: 'CFG-PKG',
    scope: ['src', 'apps', 'scripts', 'packages', 'android', 'deploy'],
    test: (line) => PACKAGE_IDS.filter((id) => line.includes(id)),
  },
  {
    id: 'CFG-URL',
    scope: ['src', 'apps/mobile', 'scripts'],
    test: (line) => {
      const hits = []
      URL_PATTERN.lastIndex = 0
      let m
      while ((m = URL_PATTERN.exec(line)) !== null) {
        const host = m[1]
        if (!hostAllowed(host)) hits.push(m[0])
      }
      return hits
    },
  },
  {
    id: 'CFG-VERSION',
    scope: ['src', 'apps', 'scripts', 'packages', 'android', 'deploy'],
    test: (line) => line.match(VERSION_PATTERN) ?? [],
  },
]

const inScope = (relPath, scopeDirs) =>
  scopeDirs.some((dir) => relPath === dir || relPath.startsWith(`${dir}/`))

const collectFiles = (dir, out) => {
  let entries
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue
      collectFiles(full, out)
      continue
    }
    if (!entry.isFile()) continue
    const ext = path.extname(entry.name).toLowerCase()
    if (!TEXT_EXT.has(ext)) continue
    // 锁文件不是副本来源（它是依赖解析结果），跳过
    if (entry.name.endsWith('.lock') || entry.name === 'pnpm-lock.yaml') continue
    out.push(full)
  }
}

/**
 * 某条命中是否有文件/路径级例外。返回理由字符串（进 exemptions 统计）或 undefined（照报）。
 */
const fileExemptReason = (relPath, ruleId) => {
  if (ruleId === 'CFG-PKG') {
    const reason = PKG_EXEMPT_FILES.get(relPath)
    if (reason) return reason
    const prefixHit = PKG_EXEMPT_PREFIXES.find(([pattern]) => pattern.test(relPath))
    if (prefixHit) return prefixHit[1]
  }
  if (ruleId === 'CFG-VERSION') {
    const reason = VERSION_EXEMPT_FILES.get(relPath)
    if (reason) return reason
  }
  if (ruleId === 'CFG-URL') {
    const reason = THIRD_PARTY_HOST_FILES.get(relPath)
    if (reason) return reason
  }
  for (const item of PATH_EXEMPTIONS) {
    if (item.rules.includes(ruleId) && item.match(relPath)) return item.reason
  }
  if (relPath.endsWith('.md')) return '文档 / 历史记录：不是可执行的副本'
  return undefined
}

const scanFile = (file) => {
  const relPath = rel(file)
  const raw = fs.readFileSync(file, 'utf8')
  if (raw.includes('\u0000')) return { violations: [], exemptions: [] }

  const blanked = blankComments(raw).split(/\r?\n/)
  const original = raw.split(/\r?\n/)
  const violations = []
  const exemptions = []

  for (let index = 0; index < blanked.length; index += 1) {
    const line = blanked[index]
    if (line.trim().length === 0) continue
    // 兜底：抹注释是逐字符状态机，正则字面量里的引号可能让它误判；整行是注释形状的一律不算副本
    if (isCommentOnlyLine(original[index])) continue
    const hits = []
    for (const rule of RULES) {
      if (!inScope(relPath, rule.scope)) continue
      for (const literal of rule.test(line)) hits.push({ rule: rule.id, literal })
    }
    if (hits.length === 0) continue

    const remaining = []
    for (const hit of hits) {
      const reason = fileExemptReason(relPath, hit.rule)
      if (reason) {
        exemptions.push({ file: relPath, line: index + 1, rule: hit.rule, literal: hit.literal, reason })
      } else {
        remaining.push(hit)
      }
    }
    if (remaining.length === 0) continue

    // 本行自带标记但没写理由 → 不豁免（也不回退到上一行，否则空理由会借邻居的理由过闸）
    const ownMark = line.includes(ALLOW_MARK)
    const lineReason = ownMark ? allowReasonOf(original[index]) : allowReasonOf(original[index - 1] ?? '')
    if (lineReason !== null) {
      for (const hit of remaining) {
        exemptions.push({ file: relPath, line: index + 1, rule: hit.rule, literal: hit.literal, reason: lineReason })
      }
      continue
    }
    for (const hit of remaining) {
      violations.push({ file: relPath, line: index + 1, rule: hit.rule, literal: hit.literal })
    }
  }
  return { violations, exemptions }
}

const parseArgs = (argv) => {
  const options = { json: false, report: false, help: false }
  for (const arg of argv) {
    if (arg === '--json') options.json = true
    else if (arg === '--report' || arg === '--warn') options.report = true
    else if (arg === '--help' || arg === '-h') options.help = true
    else throw new Error(`未知参数：${arg}`)
  }
  return options
}

const main = () => {
  let options
  try {
    options = parseArgs(process.argv.slice(2))
  } catch (error) {
    warn(error.message)
    warn('用法：node scripts/check-config-single-source.mjs [--json] [--report]')
    process.exit(2)
  }
  if (options.help) {
    log('用法：node scripts/check-config-single-source.mjs [--json] [--report]')
    log('  --json    机器可读输出')
    log('  --report  只报告不阻断（有命中仍 exit 0）')
    process.exit(0)
  }

  const missingSources = SOURCES.filter((file) => !fs.existsSync(path.join(ROOT, file)))
  if (missingSources.length > 0) {
    warn(`check:config-single-source 找不到真源文件：${missingSources.join(', ')}（工作目录不对？）`)
    process.exit(2)
  }

  const files = []
  for (const dir of SCAN_DIRS) {
    const full = path.join(ROOT, dir)
    if (!fs.existsSync(full)) continue
    collectFiles(full, files)
  }
  for (const name of ROOT_FILES) {
    const full = path.join(ROOT, name)
    if (!fs.existsSync(full)) continue
    if (!files.includes(full)) files.push(full)
  }
  if (files.length === 0) {
    warn(`没扫到任何文件，检查扫描范围与工作目录（${SCAN_DIRS.join(' / ')}）`)
    process.exit(2)
  }

  const violations = []
  const exemptions = []
  for (const file of files) {
    const result = scanFile(file)
    violations.push(...result.violations)
    exemptions.push(...result.exemptions)
  }
  violations.sort((a, b) => (a.file === b.file ? a.line - b.line : a.file.localeCompare(b.file)))

  // 按规则分组，输出里要看得出「命中分布」
  const byRule = {}
  for (const v of violations) {
    byRule[v.rule] = byRule[v.rule] ?? []
    byRule[v.rule].push(v)
  }
  const ok = violations.length === 0

  if (options.json) {
    log(
      JSON.stringify(
        {
          ok,
          mode: options.report ? 'report' : 'strict',
          scannedFiles: files.length,
          scanDirs: SCAN_DIRS,
          sources: SOURCES,
          violations,
          exemptions,
          exemptCount: exemptions.length,
          countByRule: Object.fromEntries(Object.entries(byRule).map(([rule, list]) => [rule, list.length])),
        },
        null,
        2,
      ),
    )
    process.exit(ok || options.report ? 0 : 1)
  }

  log(
    `配置单一真源检查：扫了 ${files.length} 个文件（${SCAN_DIRS.join(' / ')}），` +
      `命中 ${violations.length} 处，豁免 ${exemptions.length} 条。`,
  )
  for (const rule of RULES) {
    const list = byRule[rule.id] ?? []
    log(`  · ${rule.id}：${list.length} 处（范围 ${rule.scope.join(' / ')}）`)
  }
  if (ok) {
    log('配置没有副本回流：包名 / 服务地址 / 版本号都只有一份真源。')
    process.exit(0)
  }

  warn('\n配置副本回流（Issue #10）：包名走 config/appIdentity.json、服务地址走 config/endpoints.json、版本号走根 package.json：')
  for (const rule of RULES) {
    const list = byRule[rule.id] ?? []
    if (list.length === 0) continue
    warn(`\n[${rule.id}] ${list.length} 处`)
    for (const v of list) warn(`  ${v.file}:${v.line}  ${v.literal}  (${v.rule})`)
  }
  warn(
    `\n例外：包名 → config/appIdentity.json / apps/mobile/app.config.ts / scripts/lib/appIdentity.mjs / Java 包结构目录；` +
      `地址 → config/endpoints.json / tests 夹具 / 回环与占位域名 / 第三方主机常量模块（${[...THIRD_PARTY_HOST_FILES.keys()].join('、')}，逐文件放行）；版本 → 根 package.json / CHANGELOG / 全部 .md / 测试夹具。` +
      `\n行内豁免须写理由（// ${ALLOW_MARK}: <理由>）。`,
  )
  if (options.report) {
    log('\n（--report 档：以上命中不阻断，退出码 0）')
    process.exit(0)
  }
  process.exit(1)
}

main()
