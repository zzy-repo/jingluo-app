#!/usr/bin/env node
/**
 * check-architecture.mjs —— 03-architecture §2.2 源码依赖门禁（纯 Node，零依赖，不需要 pnpm）。
 *
 * 只固化「当前代码已满足」的分层规则；已违反的写进下面的 ALLOWLIST（带理由 + 每条的最多命中次数 max + 条目数上限，只能减不能增）。
 * 退出码：0 通过；1 有违规（或 allowlist 超限/过期/缺理由）；2 工具故障（扫描范围为空、读不到、相对 import 解析不到）。
 * 违规输出：`<file>:<line>  <RULE-ID>  <说明>`。
 *
 * 用法：node scripts/check-architecture.mjs [--root <dir>] [--no-stats]
 *   --root       指向另一棵仓库树（测试用临时目录；缺省为本脚本所在仓库；此时默认空 allowlist）
 *   --allowlist  <json {entries,caps}> 覆盖内置 allowlist（测试用）
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// ───────────────────────── 规则清单（可审：ID / 规范条款 / 含义） ─────────────────────────
export const RULES = [
  { id: 'ARCH-PURE-IMPORT', spec: 'D02', text: 'pure/ 与 kernel/ 目录文件不得 import react/idb/capacitor/平台适配(.web/.android/.ios)/store/i18n(值导入)/polyfills/app/components' },
  { id: 'ARCH-PURE-GLOBAL', spec: 'D02', text: 'pure/ 与 kernel/ 目录文件不得使用 window/document/localStorage/indexedDB/navigator/Capacitor/globalThis 等全局' },
  { id: 'ARCH-PURE-NONDET', spec: 'D02', text: '纯文件（pure/ kernel/ 及 CONFIG.pureFiles）不得直接用 Date/performance/crypto/Math.random/setTimeout/setInterval/setImmediate/eval/new Function（含 globalThis./self./window. 前缀与方括号取值），时间/随机/定时器必须经注入' },
  { id: 'ARCH-PURE-CLOSURE', spec: 'D02', text: 'pure/ 与 kernel/ 的相对 import 传递闭包里的文件同样不得命中上面两条' },
  { id: 'ARCH-CYCLE', spec: 'D04', text: 'src 下 ts/tsx 文件级依赖图不得有环（含 type-only、re-export、字面量动态 import）' },
  { id: 'ARCH-DYNAMIC', spec: 'D04', text: 'src 下禁止说明符非字面量的 import()/require()（静态扫描会被绕过）' },
  { id: 'ARCH-CONTRACTS-INBOUND', spec: '§2 Contracts', text: 'contracts/ 只被依赖：其文件只能 import 同一 contracts 目录，不得反向依赖上层或平台库' },
  { id: 'ARCH-SVC-NO-UI', spec: '§2 Feature/Infra 不得依赖 Presentation/Shell', text: 'src/services 不得 import src/app、src/components、src/styles' },
  { id: 'ARCH-BIZ-NO-UI', spec: '§2 Feature/Infra 不得依赖 Presentation/Shell（Issue #13）', text: '业务层（src/features、src/services、src/infrastructure）不得 import src/presentation（UI 展示层）与 apps/mobile（移动端壳）' },
  { id: 'ARCH-UI-NO-INFRA', spec: 'D03', text: 'src/components 与 src/app 不得直接 import idb/@capacitor/DB 仓库/网络客户端/ours 传输层' },
  { id: 'ARCH-ALLOWLIST', spec: 'D07', text: 'allowlist 必须带理由、精确到文件、写明最多命中次数 max 且与实际命中数逐一吻合、条目数 ≤ 上限、不得有过期（未命中）条目' },
]

export const CONFIG = {
  srcDir: 'src',
  // 目录名命中即视为 pure/kernel 层（相对 srcDir 的任意深度）
  pureDirNames: ['pure', 'kernel'],
  minPureFiles: 4,
  // 不在 pure/ 目录里、但按设计是纯文件的显式清单（缺文件 = 工具故障，防止改名后守卫静默失效）
  pureFiles: ['src/services/chat/pureMessages.ts', 'src/services/chat/pureSessions.ts'],
  contractsDirName: 'contracts',
  minContractsFiles: 2,
  // 契约包真源（Phase 2 的落点）。`src/**/contracts/` 里的门面可以 re-export 这个包：
  // 那是「契约依赖契约」，不是反向依赖上层 —— 规则要拦的是 contracts → features/services/
  // infrastructure/UI，不是 contracts → packages/contracts。除此之外 contracts 仍然只能
  // import 同一目录（本条只开这一条缝，不开 allowlist，放行上限仍为 0）。
  contractsPackageDir: 'packages/contracts/src/',
  servicesDir: 'src/services',
  uiDirs: ['src/components', 'src/app'],
  uiLayerForServicesForbidden: ['src/app/', 'src/components/', 'src/styles/'],
  // 业务层（业务项目 = 根 tsconfig include 的 `src/**`）。UI 只依赖业务，业务不依赖 UI：
  // 反向 import 会让「改 UI」触发业务门禁，也正是 Issue #13 要切断的那处倒灌。
  businessDirs: ['src/features', 'src/services', 'src/infrastructure'],
  // 业务层不得解析到这些上层目录：UI 展示层与新 UI 的移动端壳。
  // `apps/mobile/` 是为了把「业务 import 移动端屏幕/装配」这条路也一并堵上（不只是 src/presentation）。
  businessForbiddenTargets: ['src/presentation/', 'apps/mobile/'],
  // pure 层 + contracts 禁止的外部包 / 说明符
  forbiddenSpecifier: [
    ['react', (s) => s === 'react' || s.startsWith('react/') || s.startsWith('react-')],
    ['expo', (s) => s === 'expo' || s.startsWith('expo-') || s.startsWith('expo/')],
    ['idb', (s) => s === 'idb' || s.startsWith('idb/')],
    ['@capacitor', (s) => s.startsWith('@capacitor/')],
    ['store', (s) => /(^|\/)store(\.js|\.ts)?$/.test(s)],
    ['i18n', (s) => /(^|\/)i18n(\/|$)/.test(s)],
    ['polyfills', (s) => /(^|\/)polyfills(\/|$)/.test(s)],
    ['platform-adapter', (s) => /\.(web|android|ios)(\.[cm]?[jt]sx?)?$/.test(s)],
  ],
  // pure 层不得解析到这些上层目录
  pureForbiddenTargets: ['src/app/', 'src/components/', 'src/i18n/', 'src/polyfills/'],
  // UI 层不得直接碰的基础设施文件（解析后相对路径）与外部包
  uiForbiddenTargets: [
    'src/services/chat/db.ts', 'src/services/chat/sessionRepository.ts',
    'src/services/api/client.ts', 'src/services/api/sse.ts', 'src/services/api/openaiAdapter.ts',
    'src/services/ours/transport.ts', 'src/services/ours/api.ts', 'src/services/ours/storage.ts',
    'src/services/diagnostics/transport.http.ts', 'src/services/diagnostics/transport.legacy.ts',
  ],
  uiForbiddenExternal: [['idb', (s) => s === 'idb' || s.startsWith('idb/')], ['@capacitor', (s) => s.startsWith('@capacitor/')]],
  forbiddenGlobals: [
    ['window.', /\bwindow\./], ['document.', /\bdocument\./], ['localStorage', /\blocalStorage\b/],
    ['sessionStorage', /\bsessionStorage\b/], ['indexedDB', /\bindexedDB\b/], ['navigator.', /\bnavigator\./],
    ['Capacitor', /\bCapacitor[A-Za-z]*\b/], ['globalThis', /\bglobalThis\b/], ['self.', /\bself\s*(?:\.|\[)/],
  ],
}

// ───────────────────────── allowlist：已违反的规则，显式登记（只能减不能增） ─────────────────────────
// key = rule + file + detail；detail 对 import 类是说明符，对 UI/依赖类是解析后的目标路径或外部包名。
// **max = 这条条目允许的命中次数上限（review-p2-unified-rereview 的修复点）**：
//   旧口径只按「rule + file」放行，条目一登记，该文件里任意数量的同类违规都被放行
//   （实测：pureSessions.ts 登记 1 处 Date 之后，再叠 10 处 Date.now() 仍然 PASS）。
//   现在 max 必须与该 (rule,file,detail) 的**实际命中数逐一吻合**：超出即红（超出的那几处按违规报出），
//   虚高也红（要求下调）。新增违规不得靠加条目或抬 max 放行：条目数上限 ALLOW_MAX 只能减，
//   且既有条目的 max 也不得抬（改了就得在报告里说明为什么这处旧违规变多了）。
export const ALLOW_MAX = { 'ARCH-UI-NO-INFRA': 0 } // W8-01/02/03：10 条存量豁免全部清零，只减不增
const UI = 'ARCH-UI-NO-INFRA'
const LEGACY = '旧代码存量（59f9f84f 基线即存在）；迁移到用例/ViewModel 后删除条目并下调上限'
export const ALLOWLIST = [
  // W8-01/02/03：ARCH-UI-NO-INFRA 9 条 + ARCH-PURE-NONDET 1 条全部清零。新增违规不得再加条目。
]

// ───────────────────────── 源码解析 ─────────────────────────
/** 去注释（识别字符串，注释换成空但保留换行，行号不漂移） */
export const stripComments = (source) => {
  let out = ''
  let i = 0
  let quote = ''
  while (i < source.length) {
    const ch = source[i]
    const next = source[i + 1]
    if (quote) {
      out += ch
      if (ch === '\\' && i + 1 < source.length) { out += next; i += 2; continue }
      if (ch === quote || (ch === '\n' && quote !== '`')) quote = ''
      i += 1
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; out += ch; i += 1; continue }
    if (ch === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2)
      const stop = end === -1 ? source.length : end + 2
      out += source.slice(i, stop).replace(/[^\n]/g, '')
      i = stop
      continue
    }
    if (ch === '/' && next === '/') { while (i < source.length && source[i] !== '\n') i += 1; continue }
    out += ch
    i += 1
  }
  return out
}

// P2-8 唯一豁免：语句级 `import type { … } from '…/i18n'`（编译期整句擦除，无运行时依赖边）。
// 与 tests/unit/p2-chat-pure-no-platform.test.mjs 同口径；值导入与 `import type X from` 默认绑定仍违规。
const I18N_TYPE_IMPORT = /\bimport\s+type\s*\{[^{}'"`;]*\}\s*from\s*['"](?:[^'"]*\/)?i18n(?:\/[^'"]*)?['"]/g
const blank = (m) => m.replace(/[^\n]/g, '')

const lineOf = (code, index) => {
  let n = 1
  for (let i = 0; i < index; i += 1) if (code.charCodeAt(i) === 10) n += 1
  return n
}

/** 把 ' " ` 字符串的内容替换成空格（保留引号与换行）。模板字符串里的 ${…} 不做特殊处理。 */
export const maskStrings = (code, quotes = '"\'`') => {
  let out = ''
  let quote = ''
  for (let i = 0; i < code.length; i += 1) {
    const ch = code[i]
    if (!quote) {
      if (quotes.includes(ch)) quote = ch
      out += ch
    } else if (ch === '\\') {
      out += code[i + 1] === '\n' ? ' \n' : '  '
      i += 1
    } else if (ch === quote || (ch === '\n' && quote !== '`')) {
      out += ch
      quote = ''
    } else {
      out += ch === '\n' ? '\n' : ' '
    }
  }
  return out
}

const REGEX_AFTER_WORD = /(?:^|[^\w$.])(?:return|typeof|case|void|delete|in|of|new|throw|else|do|yield|await)\s*$/

/**
 * 纯度扫描专用：去注释 + 抹掉字符串/正则字面量内容（保留引号/斜杠与换行，行号不漂移）。
 * 模板字符串只抹文本部分，`${…}` 里的表达式保留（其中的 Date.now() 仍要抓到）。
 * 正则字面量按「前一个有效字符」启发式识别，避免 /['"]/ 之类把后面的代码吞成字符串。
 */
export const codeOnly = (source) => {
  const modes = ['code']
  let out = ''
  const blankOf = (c) => (c === '\n' ? '\n' : ' ')
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i]
    const next = source[i + 1]
    const mode = modes[modes.length - 1]
    if (mode === 'tpl') {
      if (ch === '\\') { out += ` ${blankOf(next ?? ' ')}`; i += 1 }
      else if (ch === '`') { modes.pop(); out += ch }
      else if (ch === '$' && next === '{') { modes.push('brace'); out += '${'; i += 1 }
      else out += blankOf(ch)
      continue
    }
    if (ch === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2)
      const stop = end === -1 ? source.length : end + 2
      out += source.slice(i, stop).replace(/[^\n]/g, '')
      i = stop - 1
    } else if (ch === '/' && next === '/') {
      while (i + 1 < source.length && source[i + 1] !== '\n') i += 1
    } else if (ch === '"' || ch === "'") {
      out += ch
      for (i += 1; i < source.length && source[i] !== ch && source[i] !== '\n'; i += 1) out += source[i] === '\\' ? (i += 1, '  ') : ' '
      out += source[i] === ch ? ch : ''
    } else if (ch === '`') {
      modes.push('tpl'); out += ch
    } else if (ch === '/' && (/[(,=:[!&|?{};+\-*%<>~^]\s*$/.test(out) || /^\s*$/.test(out) || REGEX_AFTER_WORD.test(out))) {
      out += ch
      let cls = false
      for (i += 1; i < source.length && source[i] !== '\n' && (cls || source[i] !== '/'); i += 1) {
        if (source[i] === '\\') { out += '  '; i += 1; continue }
        if (source[i] === '[') cls = true
        else if (source[i] === ']') cls = false
        out += ' '
      }
      out += source[i] === '/' ? '/' : ''
    } else {
      if (mode === 'brace' && ch === '{') modes.push('brace')
      else if (mode === 'brace' && ch === '}') modes.pop()
      out += ch
    }
  }
  return out
}

// 纯度（D02 注入 clock/id/timer/平台）：直接纯文件里禁止的标识符。前缀 globalThis./self./window.（含 ?.）同样命中。
const OWN = '(?<![\\w$.])'
const VIA = '(?:(?<![\\w$.])|(?<=\\b(?:globalThis|self|window)\\s*\\??\\.\\s*))'
const END = '(?![\\w$])'
const viaName = (n) => new RegExp(`${VIA}${n}${END}`)
export const PURE_STRICT = {
  // 平台全局：裸标识符即命中（覆盖 window["x"] / window?.x / typeof window / 赋给别名）
  global: [
    ...['window', 'document', 'localStorage', 'sessionStorage', 'indexedDB', 'navigator', 'globalThis', 'self'].map((n) => [n, new RegExp(`${OWN}${n}${END}`)]),
    ['Capacitor', /\bCapacitor[A-Za-z]*\b/],
    ['fetch', viaName('fetch')], ['XMLHttpRequest', viaName('XMLHttpRequest')], ['WebSocket', viaName('WebSocket')], ['console', viaName('console')],
  ],
  // 非确定性：时钟 / 随机 / 定时器 / 动态求值
  nondet: [
    ['Date', viaName('Date')], ['performance', viaName('performance')], ['crypto', viaName('crypto')],
    ['Math.random', new RegExp(`${VIA}Math\\s*\\??\\.\\s*random${END}`)], ['Math[', new RegExp(`${VIA}Math\\s*\\??\\.?\\s*\\[`)],
    ...['setTimeout', 'setInterval', 'setImmediate', 'requestAnimationFrame', 'requestIdleCallback', 'queueMicrotask'].map((n) => [n, viaName(n)]),
    ['eval', viaName('eval')], ['new Function', /\bnew\s+Function\b/], ['Function(', new RegExp(`${OWN}Function\\s*\\(`)],
  ],
}

/** 在已 codeOnly 的源码上找 pure 严格命中：[{rule, name, line}] */
export const pureStrictHits = (pureCode) => {
  const hits = []
  for (const [rule, list] of [['ARCH-PURE-GLOBAL', PURE_STRICT.global], ['ARCH-PURE-NONDET', PURE_STRICT.nondet]]) {
    for (const [name, re] of list) {
      const g = new RegExp(re.source, 'g')
      for (const m of pureCode.matchAll(g)) hits.push({ rule, name, line: lineOf(pureCode, m.index) })
    }
  }
  return hits
}

/** 返回 { specs:[{spec,line}], code, exempt }；exempt = 被 i18n 类型豁免整句擦除的条数 */
export const parseSource = (source) => {
  let code = stripComments(source)
  let exempt = 0
  code = code.replace(I18N_TYPE_IMPORT, (m) => { exempt += 1; return blank(m) })
  const specs = []
  const patterns = [
    /\bimport\s+(?:type\s+)?[^'"`;]*?\bfrom\s*['"]([^'"]+)['"]/g,
    /\bimport\s*['"]([^'"]+)['"]/g,
    /\bexport\s+(?:type\s+)?[^'"`;]*?\bfrom\s*['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ]
  const seen = new Set()
  for (const re of patterns) {
    for (const m of code.matchAll(re)) {
      const specAt = m.index + m[0].lastIndexOf(m[1])
      const key = `${specAt}`
      if (seen.has(key)) continue
      seen.add(key)
      specs.push({ spec: m[1], line: lineOf(code, specAt) })
    }
  }
  const nonLiteral = []
  // 字符串内容抹成空格后再找（避免把文案里的 "import (merge" 当成动态 import）；引号保留，字面量说明符仍可识别
  for (const m of maskStrings(code).matchAll(/\b(import|require)\s*\(\s*(?!['"][^'"]*['"]\s*\))/g)) {
    nonLiteral.push({ spec: `${m[1]}(<non-literal>)`, line: lineOf(code, m.index) })
  }
  // 全局 API 扫描：抹掉 ' " 字符串内容（文案里的 window. 不算），保留模板字符串（${window.x} 仍会被扫到）
  return { specs, code: maskStrings(code, '"\''), pureCode: codeOnly(source), exempt, nonLiteral }
}

// ───────────────────────── 仓库扫描 ─────────────────────────
class ToolFault extends Error {}

const toPosix = (p) => p.split(path.sep).join('/')

const walk = (dir, out = []) => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walk(full, out)
    else if (/\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith('.d.ts')) out.push(full)
  }
  return out
}

const isFile = (p) => { try { return fs.statSync(p).isFile() } catch { return false } }

/** 相对说明符 → 磁盘上存在的文件绝对路径；找不到返回 null */
const resolveRelative = (fromAbs, spec) => {
  const base = path.resolve(path.dirname(fromAbs), spec)
  const stem = base.replace(/\.(js|jsx|mjs)$/, '')
  const candidates = [`${stem}.ts`, `${stem}.tsx`, base, `${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts'), path.join(base, 'index.tsx')]
  return candidates.find(isFile) ?? null
}

export const scan = (root) => {
  const srcAbs = path.join(root, CONFIG.srcDir)
  if (!fs.existsSync(srcAbs)) throw new ToolFault(`扫描根缺少 ${CONFIG.srcDir}/：${root}`)
  const rel = (abs) => toPosix(path.relative(root, abs))
  const files = new Map() // rel -> { abs, parsed, deps:[{spec,line,target|null,external}] }
  for (const abs of walk(srcAbs)) {
    let text
    try { text = fs.readFileSync(abs, 'utf8') } catch (e) { throw new ToolFault(`读不到 ${rel(abs)}：${e.message}`) }
    files.set(rel(abs), { abs, parsed: parseSource(text), deps: [] })
  }
  for (const [file, info] of files) {
    for (const { spec, line } of info.parsed.specs) {
      if (!spec.startsWith('.')) { info.deps.push({ spec, line, target: null, external: true }); continue }
      const abs = resolveRelative(info.abs, spec)
      if (!abs) throw new ToolFault(`${file}:${line} 相对 import 解析不到：${spec}（守卫会漏扫，按故障处理）`)
      info.deps.push({ spec, line, target: rel(abs), external: false })
    }
  }
  return { root, files }
}

const underDir = (file, dir) => file.startsWith(dir.endsWith('/') ? dir : `${dir}/`)
const pureSegments = (file) => CONFIG.pureFiles.includes(file) || file.split('/').slice(0, -1).some((seg) => CONFIG.pureDirNames.includes(seg))
const contractsDirOf = (file) => {
  const parts = file.split('/').slice(0, -1)
  const at = parts.lastIndexOf(CONFIG.contractsDirName)
  return at === -1 ? null : `${parts.slice(0, at + 1).join('/')}/`
}

// ───────────────────────── 规则实现 ─────────────────────────
const v = (rule, file, line, detail, msg) => ({ rule, file, line, detail, msg })

const specHit = (dep, targets) => {
  for (const [name, test] of CONFIG.forbiddenSpecifier) if (test(dep.spec)) return name
  if (dep.target && targets.some((t) => underDir(dep.target, t) || dep.target === t)) return `layer:${dep.target}`
  return null
}

const globalHits = (code) => {
  const hits = []
  code.split('\n').forEach((text, i) => {
    for (const [name, re] of CONFIG.forbiddenGlobals) if (re.test(text)) hits.push({ name, line: i + 1 })
  })
  return hits
}

const pureRules = (files) => {
  const out = []
  for (const f of CONFIG.pureFiles) if (!files.has(f)) throw new ToolFault(`pure 清单文件不存在：${f}（改名/删除后必须同步 CONFIG.pureFiles）`)
  const pure = [...files.keys()].filter(pureSegments)
  const checkFile = (file, closureRule, via) => {
    const info = files.get(file)
    const tag = via ? `（经 ${via} 传递引入）` : ''
    for (const dep of info.deps) {
      const hit = specHit(dep, CONFIG.pureForbiddenTargets)
      if (hit) out.push(v(closureRule ?? 'ARCH-PURE-IMPORT', file, dep.line, dep.spec, `import '${dep.spec}' 命中 ${hit}${tag}`))
    }
    if (closureRule) {
      for (const g of globalHits(info.parsed.code)) out.push(v(closureRule, file, g.line, g.name, `使用全局 ${g.name}${tag}`))
    } else {
      // 直接纯文件：严格口径（裸全局 / 时钟 / 随机 / 定时器 / eval），闭包文件只查旧的平台全局
      for (const g of pureStrictHits(info.parsed.pureCode)) out.push(v(g.rule, file, g.line, g.name, `使用 ${g.name}（纯文件须经注入的 ports，不得直接用）`))
    }
  }
  for (const file of pure) checkFile(file, null, '')
  const seen = new Set(pure)
  const queue = pure.map((f) => [f, f])
  while (queue.length > 0) {
    const [file, origin] = queue.shift()
    for (const dep of files.get(file).deps) {
      if (!dep.target || !files.has(dep.target) || seen.has(dep.target)) continue
      seen.add(dep.target)
      checkFile(dep.target, 'ARCH-PURE-CLOSURE', origin)
      queue.push([dep.target, origin])
    }
  }
  return { out, pureCount: pure.length, closureCount: seen.size }
}

/** Tarjan：返回环（强连通分量，含自环） */
export const findCycles = (graph) => {
  let idx = 0
  const stack = []
  const on = new Set()
  const ix = new Map()
  const low = new Map()
  const sccs = []
  const visit = (node) => {
    ix.set(node, idx); low.set(node, idx); idx += 1
    stack.push(node); on.add(node)
    for (const next of graph.get(node) ?? []) {
      if (!ix.has(next)) { visit(next); low.set(node, Math.min(low.get(node), low.get(next))) }
      else if (on.has(next)) low.set(node, Math.min(low.get(node), ix.get(next)))
    }
    if (low.get(node) === ix.get(node)) {
      const comp = []
      let w
      do { w = stack.pop(); on.delete(w); comp.push(w) } while (w !== node)
      if (comp.length > 1 || (graph.get(node) ?? new Set()).has(node)) sccs.push(comp)
    }
  }
  for (const node of graph.keys()) if (!ix.has(node)) visit(node)
  return sccs
}

const cycleRule = (files) => {
  const graph = new Map([...files].map(([f, info]) => [f, new Set(info.deps.filter((d) => d.target && files.has(d.target)).map((d) => d.target))]))
  const out = []
  for (const comp of findCycles(graph)) {
    const members = new Set(comp)
    for (const file of comp.sort()) {
      for (const dep of files.get(file).deps) {
        if (dep.target && members.has(dep.target)) out.push(v('ARCH-CYCLE', file, dep.line, dep.target, `循环依赖：${file} -> ${dep.target}（环内 ${comp.length} 个文件）`))
      }
    }
  }
  return out
}

const layerRules = (files) => {
  const out = []
  let contractsCount = 0
  for (const [file, info] of files) {
    for (const nl of info.parsed.nonLiteral) out.push(v('ARCH-DYNAMIC', file, nl.line, nl.spec, `${nl.spec}：说明符不是字面量，静态扫描会被绕过`))
    const cdir = contractsDirOf(file)
    if (cdir) {
      contractsCount += 1
      for (const dep of info.deps) {
        if (dep.external) {
          const hit = CONFIG.forbiddenSpecifier.find(([, test]) => test(dep.spec))
          if (hit) out.push(v('ARCH-CONTRACTS-INBOUND', file, dep.line, dep.spec, `contracts 不得依赖平台/框架库 '${dep.spec}'`))
        } else if (!underDir(dep.target, cdir) && !underDir(dep.target, CONFIG.contractsPackageDir)) {
          out.push(v('ARCH-CONTRACTS-INBOUND', file, dep.line, dep.target, `contracts 反向依赖上层/其他模块：${dep.target}`))
        }
      }
    }
    if (underDir(file, CONFIG.servicesDir)) {
      for (const dep of info.deps) {
        if (dep.target && CONFIG.uiLayerForServicesForbidden.some((p) => dep.target.startsWith(p))) {
          out.push(v('ARCH-SVC-NO-UI', file, dep.line, dep.target, `services 依赖表现层/装配层：${dep.target}`))
        }
      }
    }
    // ARCH-BIZ-NO-UI（Issue #13）：features / services / infrastructure 三处业务目录一律不得
    // import `src/presentation/**`（UI 展示层）或 `apps/mobile/**`（新 UI 的移动端壳与屏幕）。
    // 与上面 ARCH-SVC-NO-UI 分开一条规则：那条管的是 app/components/styles（Web 表现层），
    // 这条管的是「UI 逻辑不得住进业务项目、业务也不得反向 import 它」——两条目标集不重叠，各自可单独收紧。
    if (CONFIG.businessDirs.some((d) => underDir(file, d))) {
      for (const dep of info.deps) {
        if (dep.target && CONFIG.businessForbiddenTargets.some((p) => dep.target.startsWith(p))) {
          out.push(v('ARCH-BIZ-NO-UI', file, dep.line, dep.target, `业务层依赖 UI/壳层：${dep.target}（UI 只依赖业务；反向 import 会重新把 UI 绑进业务门禁）`))
        }
      }
    }
    if (CONFIG.uiDirs.some((d) => underDir(file, d))) {
      for (const dep of info.deps) {
        const ext = dep.external ? CONFIG.uiForbiddenExternal.find(([, test]) => test(dep.spec)) : null
        if (ext) out.push(v('ARCH-UI-NO-INFRA', file, dep.line, dep.spec, `UI 层直接依赖 ${dep.spec}`))
        else if (dep.target && CONFIG.uiForbiddenTargets.includes(dep.target)) {
          out.push(v('ARCH-UI-NO-INFRA', file, dep.line, dep.target, `UI 层直接依赖基础设施 ${dep.target}（应经用例/ViewModel）`))
        }
      }
    }
  }
  return { out, contractsCount }
}

// ───────────────────────── allowlist 应用 ─────────────────────────
/**
 * 放行粒度 = rule + file + detail + **最多命中次数 max**（review-p2-unified-rereview）。
 * 每处命中按 (file, line) 顺序逐处消费条目额度，额度用完后的同类命中照旧算违规：
 *   实际命中 > max → 超出的那几处红（附一条治理提示，说明是额度被突破，不要求「加条目/抬 max」）；
 *   实际命中 < max → 条目虚高，红（要求把 max 下调到实际值）；
 *   实际命中 = 0   → 条目过期，红（要求删条目并下调规则上限）；
 *   max 缺失/非正整数 → 条目不合格，红。
 */
export const applyAllowlist = (violations, allowlist, caps) => {
  const gov = []
  const govAt = (detail, msg) => gov.push(v('ARCH-ALLOWLIST', 'scripts/check-architecture.mjs', 0, detail, msg))
  const keyOf = (e) => `${e.rule}\u0000${e.file}\u0000${e.detail}`
  const budget = new Map() // key → { max, entry, index }
  const entryKeys = new Set()
  const perRule = {}
  allowlist.forEach((e, i) => {
    const at = `allowlist[${i}] ${e.rule} ${e.file}`
    if (!e.reason || String(e.reason).trim().length < 4) govAt(at, `${at} 缺少理由`)
    if (!e.file || /[*?]/.test(e.file) || !e.detail) govAt(at, `${at} 必须精确到文件与 detail，禁止通配`)
    if (!Number.isInteger(e.max) || e.max < 1) govAt(at, `${at} 必须写明最多命中次数 max（正整数），当前 ${JSON.stringify(e.max)}`)
    if (entryKeys.has(keyOf(e))) govAt(at, `${at} 重复条目`)
    entryKeys.add(keyOf(e))
    budget.set(keyOf(e), { max: Number.isInteger(e.max) && e.max >= 1 ? e.max : 1, entry: e, index: i })
    perRule[e.rule] = (perRule[e.rule] ?? 0) + 1
  })
  for (const [rule, n] of Object.entries(perRule)) {
    const cap = caps[rule] ?? 0
    if (n > cap) govAt(rule, `${rule} allowlist 条目 ${n} 超过上限 ${cap}（只能减不能增）`)
  }
  // 逐处消费额度：同一 key 只放行前 max 处，其余继续算违规（这是「同一文件后续违规被一起放行」的修复点）
  const consumed = new Map()
  const remaining = []
  let allowed = 0
  for (const x of [...violations].sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line)) {
    const key = keyOf(x)
    const slot = budget.get(key)
    const used = consumed.get(key) ?? 0
    if (slot && used < slot.max) {
      consumed.set(key, used + 1)
      allowed += 1
      continue
    }
    remaining.push(x)
  }
  for (const [key, slot] of budget) {
    const actual = consumed.get(key) ?? 0
    const at = `allowlist[${slot.index}] ${slot.entry.rule} ${slot.entry.file}`
    if (actual === 0) govAt(slot.entry.file, `过期条目（已无对应违规，请删除并下调上限）：${slot.entry.rule} ${slot.entry.file} ${slot.entry.detail}`)
    else if (actual < slot.max) govAt(at, `${at} 声明 max=${slot.max} 但实际只有 ${actual} 处（条目虚高，请把 max 下调到 ${actual}）`)
  }
  const overflow = remaining.filter((x) => budget.has(keyOf(x)))
  if (overflow.length > 0) {
    const list = overflow.map((x) => `${x.file}:${x.line}`).slice(0, 5).join(', ')
    govAt('allowlist', `allowlist 额度被突破：${overflow.length} 处同类新增命中未被条目覆盖（${list}）；修代码，不要抬 max 或加条目`)
  }
  return { remaining, gov, allowed, perRule }
}

// ───────────────────────── 主流程 ─────────────────────────
export const runCheck = (root, allowlist = ALLOWLIST, caps = ALLOW_MAX) => {
  const { files } = scan(root)
  const pure = pureRules(files)
  if (pure.pureCount < CONFIG.minPureFiles) throw new ToolFault(`pure/kernel 目录下只有 ${pure.pureCount} 个文件（< ${CONFIG.minPureFiles}）：扫描范围异常，守卫可能在空转`)
  const layer = layerRules(files)
  if (layer.contractsCount < CONFIG.minContractsFiles) throw new ToolFault(`contracts/ 目录下只有 ${layer.contractsCount} 个文件（< ${CONFIG.minContractsFiles}）：扫描范围异常`)
  const all = [...pure.out, ...cycleRule(files), ...layer.out]
  const applied = applyAllowlist(all, allowlist, caps)
  const violations = [...applied.remaining, ...applied.gov]
  const exempt = [...files.values()].reduce((n, f) => n + (pureSegments(toPosix(path.relative(root, f.abs))) ? f.parsed.exempt : 0), 0)
  return { violations, stats: { files: files.size, pure: pure.pureCount, closure: pure.closureCount, contracts: layer.contractsCount, allowed: applied.allowed, perRule: applied.perRule, i18nTypeExempt: exempt, totalRaw: all.length } }
}

export const main = (args = process.argv.slice(2), io = { out: console.log, err: console.error }) => {
  const at = args.indexOf('--root')
  const root = path.resolve(at === -1 ? path.join(path.dirname(fileURLToPath(import.meta.url)), '..') : (args[at + 1] ?? ''))
  // 内置 allowlist 只属于本仓库；--root 指向别的树时默认用空 allowlist（测试用），或用 --allowlist <json {entries,caps}> 显式给
  const alAt = args.indexOf('--allowlist')
  let allowlist = ALLOWLIST
  let caps = ALLOW_MAX
  if (alAt !== -1) {
    const given = JSON.parse(fs.readFileSync(path.resolve(args[alAt + 1] ?? ''), 'utf8'))
    allowlist = given.entries ?? []
    caps = given.caps ?? {}
  } else if (at !== -1) {
    allowlist = []
    caps = {}
  }
  let result
  try {
    result = runCheck(root, allowlist, caps)
  } catch (error) {
    if (error instanceof ToolFault) { io.err(`check:architecture 工具故障（exit 2）：${error.message}`); return 2 }
    throw error
  }
  const { violations, stats } = result
  for (const x of violations.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line)) io.err(`${x.file}:${x.line}  ${x.rule}  ${x.msg}`)
  if (!args.includes('--no-stats')) {
    io.out(`check:architecture 规则 ${RULES.length} 条；扫描 ${stats.files} 个 src 文件（pure/kernel ${stats.pure}，闭包 ${stats.closure}，contracts ${stats.contracts}）`)
    io.out(`  i18n 类型导入豁免 ${stats.i18nTypeExempt} 条；allowlist 放行 ${stats.allowed} 处，条目：${JSON.stringify(stats.perRule)}，上限：${JSON.stringify(ALLOW_MAX)}`)
  }
  if (violations.length > 0) { io.err(`check:architecture FAIL：${violations.length} 处违规（exit 1）`); return 1 }
  if (!args.includes('--no-stats')) io.out('check:architecture PASS')
  return 0
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = main() } catch (error) { console.error(`check:architecture 工具故障（exit 2）：${error.stack ?? error}`); process.exitCode = 2 }
}
