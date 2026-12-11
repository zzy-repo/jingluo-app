#!/usr/bin/env node
/**
 * check-build-coupling.mjs —— 共享业务层不许耦合构建工具（Issue #10）。
 *
 * ## 为什么要有它
 *
 * 构建期全局（`__ENDPOINTS__` / `__API_ORIGIN__` / `__INTERNAL_BUILD__` / `__APP_VERSION__` /
 * `__APP_VERSION_CODE__`）在两个壳里由**两套机制**注入：
 *   - 旧 Web 壳：`rspack.config.ts:208-223` 的 DefinePlugin（标识符编译期直替）；
 *   - 新移动壳：`apps/mobile/babel.config.js` 的 `injectBuildGlobals` 插件（文件顶部补
 *     `globalThis.__X = …`）。
 *
 * 两套机制只要有一处对不上（键名、取值来源、注入时机），症状是**运行期 ReferenceError / 整页白屏**，
 * 而不是构建失败 —— Issue #2 已经因为 Metro 侧没有注入点白屏过一次。根因不在注入器，而在
 * 「共享业务层直接读构建期全局」这件事本身：每读一处，就多一个「必须被某个打包器替换掉」的隐式契约。
 *
 * 所以这道门禁只做一件事：**`src/features` / `src/services` / `src/infrastructure`（共享业务层）
 * 里不许出现任何构建工具专属写法**。取值必须走唯一的访问层文件（见 `ACCESS_LAYER_FILES`），
 * 访问层自己再按壳的实现去拿值。这样换壳 / 换打包器时，只有访问层需要动。
 *
 * ## 规则表
 *
 * | 规则 | 命中内容 | 说明 |
 * | --- | --- | --- |
 * | BC-BUILD-GLOBAL | `__ENDPOINTS__` `__API_ORIGIN__` `__INTERNAL_BUILD__` `__APP_VERSION__` `__APP_VERSION_CODE__` | 构建期注入的裸标识符；只有访问层可读 |
 * | BC-PROCESS-ENV | `process.env`（含 `process . env` 写法） | 浏览器壳里没有 `process`；值应来自配置模块 |
 * | BC-DEV-GLOBAL | `__DEV__` | RN / webpack 的构建期开关，语义因壳而异 |
 * | BC-REQUIRE-CONTEXT | `require.context` | webpack 专属 API，Metro / 浏览器里不存在 |
 * | BC-IMPORT-META | `import.meta` | ESM 打包器语义（`import.meta.env` 等），Metro 侧不等价 |
 * | BC-BUILD-TOOL-DEP | `rspack` `webpack` `@rspack/*` `metro` `@expo/metro-config` 的 import/require | 业务层直接 import 构建链 = 把工具链拖进产物图 |
 *
 * ## 唯一白名单：访问层文件
 *
 * `ACCESS_LAYER_FILES` 里的文件是**唯一**允许碰构建期全局的地方：`packages/app-config/src/runtime.ts`
 * （`src/env.d.ts` 已写明「只允许它消费这 5 个全局」）。共享业务层一律 import
 * `@jingluo/app-config` 拿 `getAppConfig()` / 便利访问器。
 * **加文件进这个清单不是「修好」，是把耦合合法化**，review 时按这个口径看。
 *
 * ## 行内豁免
 *
 * 允许用注释豁免，但**必须带理由**（同一行或上一行）：
 *
 *     const probe = __ENDPOINTS__ // build-coupling-allow: 门禁自测夹具，仅验证命中形状
 *
 * 豁免会被计入统计并在输出里逐条列出（`豁免 N 条`）。写 `// build-coupling-allow:` 后面不给理由
 * **不算豁免**，照样报违规 —— 空理由的豁免等于没有白名单，只会让下一个人以为这里「已经审过了」。
 *
 * ## 注释不算违规
 *
 * 扫描前先把注释抹成空白（保留换行，行号不变）：`updateManifest.ts` 的文件头、`snapshotKeyManager.ts`
 * 里「不要拖进 `__API_ORIGIN__`」这类说明文字是文档，不是耦合。字符串字面量**保留**（
 * `import 'rspack'` 的说明符就在字符串里）。
 *
 * ## 用法
 *
 *     node scripts/check-build-coupling.mjs              # 严格：有命中 exit 1
 *     node scripts/check-build-coupling.mjs --report     # 只报告不阻断（exit 0，CI warn 档用）
 *     node scripts/check-build-coupling.mjs --json       # 机器可读
 *     pnpm run check:build-coupling
 *
 * ## 退出码
 *
 *     0  干净（或 --report 档跑完）
 *     1  发现命中，逐条打印 `文件:行号 标识符 (规则)`
 *     2  用法 / 环境错误（未知参数、扫描范围为空）
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { isCommentOnlyLine } from './lib/textLines.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/** 共享业务层（相对仓库根）。`src/app` / `src/components` / `src/presentation` 是壳相关 UI，不在本门禁口径里。 */
const SCAN_DIRS = ['src/features', 'src/services', 'src/infrastructure']

/** 只看会进产物的代码 */
const CODE_EXT = new Set(['.ts', '.tsx', '.js', '.mjs', '.cjs', '.jsx'])

/** 任意层级都跳过的目录名（产物 / 依赖 / 缓存） */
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
])

/**
 * 唯一允许访问构建期全局的访问层文件（Issue #5 / #10 的收敛结果）。
 * 加条目 = 把一处耦合合法化，必须在这里写清「为什么它必须是访问层」。
 *
 * 注：`packages/app-config` 不在本门禁的扫描范围（本门禁只扫共享业务层三个目录），
 * 这里的登记是**口径声明**：将来若把 `packages/**` 纳入扫描，它仍然是唯一豁免。
 */
const ACCESS_LAYER_FILES = new Map([
  [
    'packages/app-config/src/runtime.ts',
    '唯一注入读取层：把两个壳的注入机制（rspack DefinePlugin / babel injectBuildGlobals）收敛成 getAppConfig() 等访问器' +
      '（src/env.d.ts 已写明「只允许本文件消费这 5 个全局」）。',
  ],
])

/** 构建期全局（两个壳必须注入同一份名字，见 src/env.d.ts 与 apps/mobile/babel.config.js） */
const BUILD_GLOBALS = [
  '__ENDPOINTS__',
  '__API_ORIGIN__',
  '__INTERNAL_BUILD__',
  '__APP_VERSION__',
  '__APP_VERSION_CODE__',
]

/** 构建工具链包：业务层 import 它们 = 把工具链拖进产物依赖图 */
const BUILD_TOOL_PACKAGES = [
  /^rspack$/,
  /^rspack\//,
  /^webpack$/,
  /^webpack\//,
  /^@rspack\/[^/]+/,
  /^metro$/,
  /^metro\//,
  /^@expo\/metro-config$/,
  /^@expo\/metro-config\//,
]

/** 行内豁免标记（必须带理由） */
const ALLOW_MARK = 'build-coupling-allow'

const RULES = [
  {
    id: 'BC-BUILD-GLOBAL',
    // 只认裸标识符：`globalThis.__APP_VERSION__`（成员访问）不是本规则口径，见文件末尾「已知边界」
    test: (line) => {
      const hits = []
      for (const name of BUILD_GLOBALS) {
        const re = new RegExp(`(?<![.\\w$])${name}(?![\\w$])`)
        if (re.test(line)) hits.push(name)
      }
      return hits
    },
  },
  {
    id: 'BC-PROCESS-ENV',
    test: (line) => (/\bprocess\s*\.\s*env\b/.test(line) ? ['process.env'] : []),
  },
  {
    id: 'BC-DEV-GLOBAL',
    test: (line) => (/(?<![.\w$])__DEV__(?![\w$])/.test(line) ? ['__DEV__'] : []),
  },
  {
    id: 'BC-REQUIRE-CONTEXT',
    test: (line) => (/\brequire\s*\.\s*context\b/.test(line) ? ['require.context'] : []),
  },
  {
    id: 'BC-IMPORT-META',
    test: (line) => (/\bimport\s*\.\s*meta\b/.test(line) ? ['import.meta'] : []),
  },
  {
    id: 'BC-BUILD-TOOL-DEP',
    test: (line) => {
      const specifiers = []
      const re = /(?:\bfrom\s*|\brequire\s*\(\s*|\bimport\s*\(\s*|\bimport\s+)['"]([^'"]+)['"]/g
      let m
      while ((m = re.exec(line)) !== null) {
        const spec = m[1]
        if (BUILD_TOOL_PACKAGES.some((p) => p.test(spec))) specifiers.push(spec)
      }
      return specifiers
    },
  },
]

const rel = (file) => path.relative(ROOT, file).split(path.sep).join('/')
const log = (...args) => console.log(...args)
const warn = (...args) => console.error(...args)

/**
 * 把注释抹成空白（换行保留、长度不变 → 行号与列位置都不漂）。
 * 字符串 / 模板字面量保留原文：`import 'rspack'` 的说明符在字符串里，抹掉就查不到了。
 */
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
      if (c === "'") mode = 'sq'
      else if (c === '"') mode = 'dq'
      else if (c === '`') mode = 'tpl'
      i += 1
      continue
    }
    if (mode === 'line') {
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
    // 字符串模式：内容保留，处理转义与闭合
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

/** 从一行里取豁免理由；没有标记或理由为空都返回 null（空理由不算豁免） */
const allowReasonOf = (line) => {
  const at = line.indexOf(ALLOW_MARK)
  if (at === -1) return null
  const rest = line.slice(at + ALLOW_MARK.length)
  const reason = rest.replace(/^[:\s]+/, '').trim()
  return reason.length > 0 ? reason : null
}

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
    if (!CODE_EXT.has(path.extname(entry.name).toLowerCase())) continue
    out.push(full)
  }
}

const scanFile = (file) => {
  const raw = fs.readFileSync(file, 'utf8')
  if (raw.includes('\u0000')) return { violations: [], exemptions: [] }
  const relPath = rel(file)
  const accessReason = ACCESS_LAYER_FILES.get(relPath)
  const blanked = blankComments(raw).split(/\r?\n/)
  const original = raw.split(/\r?\n/)
  const violations = []
  const exemptions = []

  for (let index = 0; index < blanked.length; index += 1) {
    const line = blanked[index]
    if (line.trim().length === 0) continue
    // 兜底：抹注释是逐字符状态机，正则字面量里的引号可能让它误判；整行是注释形状的一律不算耦合
    if (isCommentOnlyLine(original[index])) continue
    const hits = []
    for (const rule of RULES) {
      for (const identifier of rule.test(line)) hits.push({ rule: rule.id, identifier })
    }
    if (hits.length === 0) continue
    // 访问层文件只对「构建期全局」开放，其余规则（process.env / import.meta …）照样生效
    const viaAccessLayer = accessReason ? hits.filter((hit) => hit.rule === 'BC-BUILD-GLOBAL') : []
    for (const hit of viaAccessLayer) {
      exemptions.push({
        file: relPath,
        line: index + 1,
        rule: hit.rule,
        identifier: hit.identifier,
        reason: `访问层文件：${accessReason}`,
      })
    }
    const blocked = hits.filter((hit) => !viaAccessLayer.includes(hit))
    // 本行自带标记但没写理由 → 不豁免（也不回退到上一行，否则空理由会借邻居的理由过闸）
    const ownMark = line.includes(ALLOW_MARK)
    const reason = ownMark ? allowReasonOf(original[index]) : allowReasonOf(original[index - 1] ?? '')
    if (reason !== null) {
      for (const hit of blocked) {
        exemptions.push({ file: relPath, line: index + 1, rule: hit.rule, identifier: hit.identifier, reason })
      }
      continue
    }
    for (const hit of blocked) {
      violations.push({ file: relPath, line: index + 1, rule: hit.rule, identifier: hit.identifier })
    }
  }
  return { violations, exemptions }
}

const parseArgs = (argv) => {
  const options = { json: false, report: false }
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
    warn('用法：node scripts/check-build-coupling.mjs [--json] [--report]')
    process.exit(2)
  }
  if (options.help) {
    log('用法：node scripts/check-build-coupling.mjs [--json] [--report]')
    log('  --json    机器可读输出')
    log('  --report  只报告不阻断（有命中仍 exit 0）')
    process.exit(0)
  }

  const files = []
  for (const dir of SCAN_DIRS) {
    const full = path.join(ROOT, dir)
    if (!fs.existsSync(full)) continue
    collectFiles(full, files)
  }
  if (files.length === 0) {
    warn(`check:build-coupling 没扫到任何文件，检查扫描范围与工作目录（${SCAN_DIRS.join(' / ')}）`)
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

  const missingAccessLayer = [...ACCESS_LAYER_FILES.keys()].filter((p) => !fs.existsSync(path.join(ROOT, p)))
  const ok = violations.length === 0

  if (options.json) {
    log(
      JSON.stringify(
        {
          ok,
          mode: options.report ? 'report' : 'strict',
          scannedFiles: files.length,
          scanDirs: SCAN_DIRS,
          accessLayer: [...ACCESS_LAYER_FILES.keys()],
          missingAccessLayer,
          violations,
          exemptions,
          exemptCount: exemptions.length,
        },
        null,
        2,
      ),
    )
    process.exit(ok || options.report ? 0 : 1)
  }

  log(
    `构建工具耦合检查：扫了 ${files.length} 个文件（${SCAN_DIRS.join(' / ')}），` +
      `命中 ${violations.length} 处，豁免 ${exemptions.length} 条。`,
  )
  if (missingAccessLayer.length > 0) {
    log(`  · 访问层文件尚未创建：${missingAccessLayer.join(', ')}（Issue #10 的收敛目标，本次豁免 0 处）`)
  }
  if (exemptions.length > 0) {
    log('  · 行内豁免：')
    for (const item of exemptions) log(`      ${item.file}:${item.line}  ${item.identifier}  — ${item.reason}`)
  }
  if (ok) {
    log('共享业务层没有构建工具耦合：值只经访问层取。')
    process.exit(0)
  }

  warn('\n共享业务层出现构建工具专属写法（Issue #10）：取值请走访问层，不要在业务代码里读构建期全局：')
  for (const v of violations) warn(`  ${v.file}:${v.line}  ${v.identifier}  (${v.rule})`)
  warn(
    '\n规则：' +
      BUILD_GLOBALS.join(' / ') +
      ' 、process.env、__DEV__、require.context、import.meta、直接 import 构建链（rspack / webpack / @rspack/* / metro / @expo/metro-config）都算耦合。' +
      `\n唯一白名单：访问层文件（${[...ACCESS_LAYER_FILES.keys()].join(', ')}）；` +
      `行内豁免须写理由（// ${ALLOW_MARK}: <理由>）。`,
  )
  if (options.report) {
    log('\n（--report 档：以上命中不阻断，退出码 0）')
    process.exit(0)
  }
  process.exit(1)
}

main()
