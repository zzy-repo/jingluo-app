#!/usr/bin/env node
/**
 * import-graph.mjs —— 模块边界门禁（check-module-boundaries.mjs）与循环依赖门禁
 * （check-circular-deps.mjs）**共用**的 import 图构建器。纯 Node，零依赖。
 *
 * 为什么要有这一层：两个门禁要回答的问题不同（「谁能 import 谁」vs「有没有环」），
 * 但把 ts/tsx 源码解析成「这条 import 指向仓库里的哪个文件」这件事**必须只有一份实现**。
 * 两份实现会在第一个别名 / `.js→.ts` 解析细节上分叉，然后两个门禁对同一份代码给出不同答案，
 * 排查成本比没有门禁还高。
 *
 * 解析口径（与仓库现状对齐，全部来自实际 grep，不是猜的）：
 *   - 相对路径：`./x`、`../x/`，且 NodeNext 下源码写 `from './a.js'` 指向磁盘上的 `a.ts`
 *     （**必须**回退尝试 .ts/.tsx，否则根 src 的绝大多数边都会解析失败）
 *   - 别名：`@/x`、`~/x` → `src/x`（见根 tsconfig / 既有 check-module-boundaries 的 aliases）
 *   - workspace 包名：从 packages/<pkg>/package.json 与 apps/<app>/package.json 的 `name` **动态**读，
 *     `@jingluo/ui-native` → `packages/ui-native/src/index.ts`，`@jingluo/ui-native/icons`
 *     → `packages/ui-native/src/icons/index.ts`。动态读是为了不把包名写死在门禁里：
 *     新包（如 packages/app-config）出现后不需要改这两条门禁（本文件对它是只读的）
 *   - 其它一律视为外部依赖（react / react-native / expo-router …），不进图
 *
 * 扫描范围：根 `src/`、`packages/*`、`apps/*`，**排除** node_modules / dist / android /
 * ios / .expo / build / coverage 等构建产物与依赖目录。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
/** 仓库根（scripts/lib/ 往上两级）。 */
export const REPO_ROOT = path.resolve(HERE, '..', '..')

export const toPosix = (p) => p.split(path.sep).join('/')
const isFile = (p) => { try { return fs.statSync(p).isFile() } catch { return false } }
const isDir = (p) => { try { return fs.statSync(p).isDirectory() } catch { return false } }
/** 去掉模块扩展名（`.js` 也要去：NodeNext 下源码写 `.js`，磁盘上是 `.ts`）。 */
export const stripExt = (p) => p.replace(/\.(?:[cm]?[jt]sx?)$/, '')

/** 不进图 / 不扫描的目录名（依赖、构建产物、原生工程、快照）。 */
export const SKIP_DIRS = new Set([
  'node_modules', 'dist', 'build', 'out', 'coverage', '.git', '.expo', '.turbo',
  'android', 'ios', '__snapshots__', 'web-build', '.cache',
])

/** 参与扫描的源码扩展名（`.d.ts` 声明文件除外：它们没有运行时依赖边）。 */
const SOURCE_RE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/
const isSource = (name) => SOURCE_RE.test(name) && !name.endsWith('.d.ts')

/** 解析时尝试的扩展名顺序（.js 说明符优先回退到 .ts/.tsx，见文件头）。 */
const EXT_ORDER = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.json']
const EXT_ALIASES = { '.js': ['.ts', '.tsx', '.js'], '.jsx': ['.tsx', '.jsx'], '.mjs': ['.mts', '.mjs'], '.cjs': ['.cts', '.cjs'] }

// ───────────────────────── 源码 → import 说明符 ─────────────────────────

const lineOf = (code, index) => {
  let n = 1
  for (let i = 0; i < index; i += 1) if (code.charCodeAt(i) === 10) n += 1
  return n
}

/** 去注释（识别字符串；注释换成等量换行，行号不漂移）。 */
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

/** 把引号内内容换成空格（保留引号与换行）：用来扫「非字面量 import()」。 */
export const maskStrings = (code, quotes = '"\'') => {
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

/**
 * 抽出全部 import/export/require 说明符 + 非字面量 import()。
 * type-only、`export … from`、字面量动态 import() 全部算边：type-only 也会把两个模块焊在一起
 * （改签名要同步改对方），动态 import() 是运行时边，都不该被静态扫描放过。
 *
 * 返回 { specs: [{ spec, line, stmtLine, kind }], nonLiteral: [{ spec, line }] }
 *   line      —— 说明符字符串所在行（多行 import 时是 `} from '…'` 那一行，报告用这个）
 *   stmtLine  —— 语句起始行（`import` 关键字所在行，行内豁免判定用这个）
 */
export const parseImports = (source) => {
  const code = stripComments(source)
  const specs = []
  const patterns = [
    { kind: 'static', re: /\bimport\s+(?:type\s+)?[^'"`;]*?\bfrom\s*['"]([^'"]+)['"]/g },
    { kind: 'side-effect', re: /\bimport\s*['"]([^'"]+)['"]/g },
    { kind: 're-export', re: /\bexport\s+(?:type\s+)?[^'"`;]*?\bfrom\s*['"]([^'"]+)['"]/g },
    { kind: 'dynamic', re: /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g },
    { kind: 'require', re: /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g },
  ]
  const seen = new Set()
  for (const { kind, re } of patterns) {
    for (const m of code.matchAll(re)) {
      const specAt = m.index + m[0].lastIndexOf(m[1])
      const key = `${specAt}`
      if (seen.has(key)) continue
      seen.add(key)
      specs.push({ spec: m[1], line: lineOf(code, specAt), stmtLine: lineOf(code, m.index), kind })
    }
  }
  const nonLiteral = []
  for (const m of maskStrings(code).matchAll(/\b(import|require)\s*\(\s*(?!['"][^'"]*['"]\s*\))/g)) {
    nonLiteral.push({ spec: `${m[1]}(<non-literal>)`, line: lineOf(code, m.index) })
  }
  return { specs, nonLiteral }
}

/** 行内豁免：`// boundary-allow: <理由>`。理由必填（空理由不算豁免，按违规计）。 */
export const ALLOW_DIRECTIVE_RE = /(?:\/\/|\/\*)\s*boundary-allow\s*:\s*(.*?)(?:\*\/)?\s*$/
export const allowDirectives = (source) => {
  const out = []
  source.split('\n').forEach((text, i) => {
    const m = text.match(ALLOW_DIRECTIVE_RE)
    if (m) out.push({ line: i + 1, reason: m[1].trim() })
  })
  return out
}

// ───────────────────────── 说明符 → 仓库内路径 ─────────────────────────

/** 读 workspace 包名 → 目录（packages/* / apps/*），用于把 `@scope/name/x` 解析回仓库。 */
export const workspacePackages = (root = REPO_ROOT) => {
  const map = new Map()
  for (const group of ['packages', 'apps']) {
    const dir = path.join(root, group)
    if (!isDir(dir)) continue
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || SKIP_DIRS.has(entry.name)) continue
      const pkgFile = path.join(dir, entry.name, 'package.json')
      if (!isFile(pkgFile)) continue
      let name
      try { name = JSON.parse(fs.readFileSync(pkgFile, 'utf8')).name } catch { continue }
      if (typeof name === 'string' && name) map.set(name, toPosix(`${group}/${entry.name}`))
    }
  }
  return map
}

/** 目录/文件基址 → 真实存在的文件（尝试扩展名与 /index.*）。 */
const resolveFile = (base) => {
  if (isFile(base)) return base
  const ext = path.extname(base).toLowerCase()
  if (EXT_ALIASES[ext]) {
    const noExt = base.slice(0, -ext.length)
    for (const candidate of EXT_ALIASES[ext]) if (isFile(noExt + candidate)) return noExt + candidate
  }
  for (const candidate of EXT_ORDER) if (isFile(base + candidate)) return base + candidate
  if (isDir(base)) for (const candidate of EXT_ORDER) if (isFile(path.join(base, `index${candidate}`))) return path.join(base, `index${candidate}`)
  return null
}

/**
 * 说明符 → { rel } 仓库内相对 posix 路径；外部依赖返回 { external: true }；
 * 看起来是仓库内的边却解析不到文件返回 { unresolved: true }（统计用，不计违规：
 * .css / .html / .svg 等非 JS 资源也走这里）。
 */
export const resolveSpecifier = (spec, fromAbs, root = REPO_ROOT, packages = null) => {
  const pkgs = packages ?? workspacePackages(root)
  const tryBase = (abs) => {
    const hit = resolveFile(abs)
    if (!hit) return null
    const rel = toPosix(path.relative(root, hit))
    return rel.startsWith('..') ? null : { rel }
  }

  // 1) 别名：@/x ~/x → src/x
  for (const [prefix, to] of [['@/', 'src/'], ['~/', 'src/']]) {
    if (spec.startsWith(prefix)) {
      const hit = tryBase(path.join(root, to, spec.slice(prefix.length)))
      return hit ?? { unresolved: true }
    }
  }
  // 2) workspace 包名（含子路径）
  for (const [name, dir] of pkgs) {
    if (spec === name || spec.startsWith(`${name}/`)) {
      const rest = spec.slice(name.length).replace(/^\//, '')
      const candidates = rest
        ? [path.join(root, dir, 'src', rest), path.join(root, dir, rest)]
        : [path.join(root, dir, 'src', 'index'), path.join(root, dir, 'index')]
      for (const abs of candidates) {
        const hit = tryBase(abs)
        if (hit) return hit
      }
      return { unresolved: true }
    }
  }
  // 3) 相对路径
  if (spec.startsWith('.')) {
    const hit = tryBase(path.resolve(path.dirname(fromAbs), spec))
    return hit ?? { unresolved: true }
  }
  // 4) 其它：外部依赖
  return { external: true }
}

// ───────────────────────── 模块归类（边界矩阵 / 环的作用域都用这一份） ─────────────────────────

/** `src/` 下按层归类的目录；不在表里的（main.tsx、polyfills 等）归 `src/misc`。 */
export const SRC_LAYERS = ['features', 'services', 'infrastructure', 'presentation', 'components', 'app', 'styles', 'i18n', 'utils', 'polyfills']

/**
 * 仓库相对路径 → 模块 id。
 *   packages/design-tokens/src/x.ts → 'packages/design-tokens'
 *   apps/mobile/app/x.tsx           → 'apps/mobile'
 *   src/services/api/client.ts      → 'src/services'
 *   src/main.tsx                    → 'src/misc'
 */
export const moduleOf = (rel) => {
  const parts = rel.split('/')
  if ((parts[0] === 'packages' || parts[0] === 'apps') && parts.length > 2) return `${parts[0]}/${parts[1]}`
  if (parts[0] === 'src') {
    if (parts.length > 2 && SRC_LAYERS.includes(parts[1])) return `src/${parts[1]}`
    return 'src/misc'
  }
  return parts.length > 1 ? `${parts[0]}/*` : parts[0]
}

// ───────────────────────── 建图 ─────────────────────────

const walk = (dir, root, out) => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walk(full, root, out)
    else if (isSource(entry.name)) out.push(full)
  }
  return out
}

/** 扫描根的扫描入口（相对 root）：根 src 的三层业务/UI + 两个 workspace 组。 */
export const SCAN_ROOTS = ['src', 'packages', 'apps']

/**
 * 建依赖图。
 * 返回 {
 *   root,
 *   files: [{ rel, module, imports: [{ spec, line, stmtLine, kind, target|null }] }],
 *   edges: Map<rel, Set<rel>>,             // 仅仓库内边
 *   edgeAt: Map<`from\0to`, { line, spec }>,
 *   modules: Map<moduleId, { files: string[], inbound: number }>,
 *   stats: { files, imports, internalEdges, external, unresolved },
 *   unresolvedSamples: [{ file, line, spec }],
 * }
 */
export const buildGraph = (root = REPO_ROOT) => {
  const abs = []
  for (const rel of SCAN_ROOTS) {
    const dir = path.join(root, rel)
    if (isDir(dir)) walk(dir, root, abs)
  }
  const packages = workspacePackages(root)
  // 先算出全部进图的文件：解析到的目标若不在这个集合里（.json 等非源码），
  // 只记一条 import 记录，不进 edges —— 图里每个节点都必须有对应文件，否则环路径没法打印。
  const scanned = new Set(abs.map((full) => toPosix(path.relative(root, full))))
  const files = []
  const edges = new Map()
  const edgeAt = new Map()
  const modules = new Map()
  let imports = 0
  let internalEdges = 0
  let external = 0
  let unresolved = 0
  let nonSource = 0
  const unresolvedSamples = []

  for (const full of abs) {
    const rel = toPosix(path.relative(root, full))
    const mod = moduleOf(rel)
    const parsed = parseImports(fs.readFileSync(full, 'utf8'))
    const entry = { rel, module: mod, imports: [] }
    if (!modules.has(mod)) modules.set(mod, { files: [], inbound: 0 })
    modules.get(mod).files.push(rel)
    const out = new Set()
    for (const s of parsed.specs) {
      imports += 1
      const res = resolveSpecifier(s.spec, full, root, packages)
      if (res.external) { external += 1; entry.imports.push({ ...s, target: null, resolution: 'external' }); continue }
      if (res.unresolved) {
        unresolved += 1
        if (unresolvedSamples.length < 20) unresolvedSamples.push({ file: rel, line: s.line, spec: s.spec })
        entry.imports.push({ ...s, target: null, resolution: 'unresolved' })
        continue
      }
      internalEdges += 1
      entry.imports.push({ ...s, target: res.rel, resolution: 'internal' })
      if (!scanned.has(res.rel)) { nonSource += 1; continue }
      if (res.rel === rel) continue // 自引用不算边（环检测里也只会是自环噪音）
      out.add(res.rel)
      const key = `${rel}\u0000${res.rel}`
      if (!edgeAt.has(key)) edgeAt.set(key, { line: s.line, spec: s.spec })
    }
    files.push(entry)
    edges.set(rel, out)
  }

  // 模块级入度：有多少个**其它模块的文件**依赖本模块（用于 --top 识别耦合中心）
  for (const [from, tos] of edges) {
    const fromMod = moduleOf(from)
    for (const to of tos) {
      const toMod = moduleOf(to)
      if (toMod === fromMod) continue
      // 目标可能是没进图（被 SKIP_DIRS 或非源码扩展名挡掉）的文件，如 .json：只统计进图的节点
      if (modules.has(toMod)) modules.get(toMod).inbound += 1
    }
  }

  return {
    root,
    files,
    edges,
    edgeAt,
    modules,
    stats: { files: files.length, imports, internalEdges, external, unresolved, nonSource },
    unresolvedSamples,
  }
}

// ───────────────────────── 环检测（Tarjan SCC + 具体环路径） ─────────────────────────

/** Tarjan 强连通分量：长度 > 1 即成环。返回节点数组的数组。 */
export const findSCCs = (edges) => {
  let idx = 0
  const stack = []
  const onStack = new Set()
  const ix = new Map()
  const low = new Map()
  const sccs = []
  const strongConnect = (node) => {
    ix.set(node, idx); low.set(node, idx); idx += 1
    stack.push(node); onStack.add(node)
    for (const next of edges.get(node) ?? []) {
      if (!ix.has(next)) {
        strongConnect(next)
        low.set(node, Math.min(low.get(node), low.get(next)))
      } else if (onStack.has(next)) {
        low.set(node, Math.min(low.get(node), ix.get(next)))
      }
    }
    if (low.get(node) === ix.get(node)) {
      const comp = []
      let w
      do { w = stack.pop(); onStack.delete(w); comp.push(w) } while (w !== node)
      if (comp.length > 1) sccs.push(comp.sort())
    }
  }
  for (const node of edges.keys()) if (!ix.has(node)) strongConnect(node)
  return sccs
}

/**
 * 在一个 SCC 里找出**具体的一条环**（BFS 最短环，起点取分量里字典序最小的文件），
 * 这样输出是可读的 `a.ts → b.ts → c.ts → a.ts`，而不是「这几个文件互相可达」。
 */
export const cyclePath = (edges, comp) => {
  const members = new Set(comp)
  const start = [...comp].sort()[0]
  const prev = new Map()
  const queue = [start]
  const seen = new Set([start])
  while (queue.length > 0) {
    const node = queue.shift()
    for (const next of [...(edges.get(node) ?? [])].sort()) {
      if (!members.has(next)) continue
      if (next === start) {
        const pathNodes = [node]
        let cur = node
        while (cur !== start) { cur = prev.get(cur); pathNodes.push(cur) }
        return [start, ...pathNodes.reverse().slice(1), start]
      }
      if (seen.has(next)) continue
      seen.add(next)
      prev.set(next, node)
      queue.push(next)
    }
  }
  return [...comp, comp[0]]
}

/** 跨包/跨模块的环更严重：同模块内的环只影响一个模块，跨模块的环会把两个模块的演进焊死。 */
export const cycleScope = (comp) => {
  const mods = new Set(comp.map(moduleOf))
  return mods.size > 1 ? 'cross-module' : 'intra-module'
}

/** 被依赖最多的文件（按**不同来源文件**计数，重复 import 同一文件只算一次）。 */
export const topInbound = (edges, limit = 15) => {
  const counts = new Map()
  for (const [from, tos] of edges) for (const to of tos) {
    if (!counts.has(to)) counts.set(to, new Set())
    counts.get(to).add(from)
  }
  return [...counts.entries()]
    .map(([rel, sources]) => ({ rel, module: moduleOf(rel), importers: sources.size, sources: [...sources].sort() }))
    .sort((a, b) => b.importers - a.importers || a.rel.localeCompare(b.rel))
    .slice(0, limit)
}

export const formatMs = (ms) => `${(ms / 1000).toFixed(2)}s`
