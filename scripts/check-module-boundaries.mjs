#!/usr/bin/env node
/**
 * check-module-boundaries.mjs —— 03-architecture §2.2 D01/D08 模块边界门禁（纯 Node，零依赖）。
 *
 * 为什么要有它：`check-architecture.mjs` 只回答了「UI 不碰基础设施」「services 不碰 UI」，
 * 对 `src/features/<模块>` 之间的引用一个字都没说 —— 而 D01 要求跨模块**只**走公开 `index.ts`，
 * 禁止 `../../other/internal`，也禁止用别名（`@/features/other/internal`）绕过；type-only 同样算。
 * 没有门禁时，第一处「先 import 一下对方内部实现、回头再抽」就会把边界焊死，
 * 之后想拆只能全仓 grep 加人工判断。所以把这件事做成一条命令。
 *
 * 规则（见 RULES 表：ID / 规范条款 / 级别 / 含义）：
 *   MOD-DEEP-IMPORT   跨 feature 只允许 `<b>/index.ts`；取内部文件即违规（别名路径同样拦；type-only 同样算）
 *   MOD-CROSS-FEATURE feature 之间的依赖必须在**源文件头部**用 `// mod-deps: features/a, features/b` 声明
 *   MOD-CYCLE         feature 级依赖图不得成环（声明过也一样：环本身就是设计错误）
 *   MOD-NONLITERAL    import() / require() 的说明符必须是字面量（否则静态扫描会被绕过）
 *   MOD-FEATURE-DOC   D08：每个 `src/features/<名>/` 要有 `index.ts` 与 `README.md`，README 必须写全
 *                     owner（负责人）/ 公开 API / 数据归属 / 依赖白名单 / 测试映射
 *                     —— **W9-04 起是 error，参与退出码**：W8 期间它是 WARN（那会儿目录还在建），
 *                     15 个 feature 的文档契约在 W9-04 清零之后，再降级成 WARN 就等于把 D08 关掉。
 *   MOD-ALLOWLIST     allowlist 条目必须精确到文件 + detail、带理由、写明 max 且与实际命中数吻合、不得过期
 *
 * 退出码：0 通过（零违规；不再有「带 WARN 的通过」）；1 有违规；2 工具故障。
 * **`src/features/` 不存在或里面没有源码，一律按工具故障 exit 2**：W8 期间 features 目录还没建全
 * （w8-06..10 在建），如果把「没扫到」当「没问题」，这条门禁上线即空转 —— 它会一直 PASS 到有人
 * 忘了接线。宁可现在红一次（读输出的人立刻知道「还没有可扫的模块」），也不留一个永远绿的摆设。
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * Issue #19 第 4 项（模块依赖边界矩阵）：本脚本**同时**承担「谁能 import 谁」的矩阵门禁。
 *
 * 为什么不新开一个同名脚本 / 为什么不是覆盖重写：`scripts/check-module-boundaries.mjs` 这个
 * 文件名在 W8-04 就已经被 D01 的 feature 边界门禁占用了（上面那 6 条 MOD-*，`src/features` 的
 * 公开入口/依赖声明/文档契约）。另起一个脚本会让仓库出现两条命令判同一件事；直接覆盖会把一条
 * 在用的门禁删掉。所以这里选择**追加**：MOD-* 全部原样保留，新增 BND-* 依赖矩阵
 * （规则真源在 `scripts/lib/boundary-rules.mjs`，解析器在 `scripts/lib/import-graph.mjs`）。
 *
 * BND-* 管的是模块级方向（packages/design-tokens 零依赖 / packages/ui-native 不反向依赖
 * src 与 apps / apps/mobile 不许碰旧壳 UI / 业务层不许依赖 UI / 旧壳 UI 不许依赖新壳），
 * 与 MOD-* 管 feature 之间怎么互相引用，是两层不同的边界，都跑在这条命令里。
 *
 * 用法：
 *   node scripts/check-module-boundaries.mjs [--root <dir>] [--allowlist <json>] [--no-stats]
 *                                           [--json] [--fix-hint] [--matrix-only] [--report]
 *                                           [--baseline <json>] [--no-baseline]
 *   --root        指向另一棵树（测试夹具）；此时默认空 allowlist、**默认不带基线**
 *   --allowlist   <json {entries,caps}> 覆盖内置 allowlist（测试用）
 *   --json        机器可读输出（feature 与 matrix 两段都在里面）
 *   --fix-hint    为每条矩阵违规打印「应该改成什么」（给人看，进不了 JSON 之外的口径）
 *   --matrix-only 只跑依赖矩阵（跳过 src/features 的 MOD-* 规则，用于单独 gate）
 *   --report      只改退出码（判定照跑照打印，进程仍 exit 0），本地排查/首次接线用；CI 不用它
 *   --baseline    换一份基线文件（默认 scripts/baselines/module-boundaries.json）
 *   --no-baseline 忽略基线，所有违规都算新增（等于严格档，用于核对总数）
 *   --no-stats    不打印统计行
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * 棘轮（ratchet）基线 —— 验收标准 A⑥「防回流」。
 *
 * 存量清零才许阻断 = 「先清干净再上锁」，但当前 2 处 BND-APP-MOBILE-FORBIDDEN 落在 UI 主线
 * 领地（apps/mobile/app/(screen)/sessions.tsx），本 PR 不许改。所以判据从「有没有违规」改成
 * 「有没有**基线外的新**违规」，存量登记进版本化基线 `scripts/baselines/module-boundaries.json`：
 *
 *   · 命中基线（rule + file + spec，且同键命中数 ≤ count） → 通过，打印成「基线内（已知）」
 *   · 基线外的新条目（新文件、新 spec、同文件多一处、count 被突破） → 失败，exit 1
 *   · 基线条目已无对应命中（那处违规改掉了 / 文件挪走了）→ 打「基线过期」提示，条目虚高同样提示；
 *     **只提示，不参与退出码**，避免基线腐化成永久豁免
 *   · 条目缺 reason / owner / issue 或 count 非正整数 → 按工具故障 exit 2（基线本身不许糊弄）
 *
 * 与 `--report` 的关系：`--report` 只是「判定照跑、退出码不报」的本地排查开关（CI 不用它）；
 * 棘轮基线管的是**判定本身**（哪几处算新增）。两者互不替代。
 */
import fs from 'node:fs'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import { runMatrix, MATRIX } from './lib/boundary-rules.mjs'

// ───────────────────────── 规则清单（可审：ID / 规范条款 / 级别 / 含义） ─────────────────────────
export const RULES = [
  { id: 'MOD-DEEP-IMPORT', spec: '03 §2.2 D01', level: 'error', text: '跨 feature 引用只允许对方公开入口 index.ts；取内部文件（含别名路径、type-only）即违规' },
  { id: 'MOD-CROSS-FEATURE', spec: '03 §2.2 D01', level: 'error', text: 'feature 之间的依赖必须在该文件头部用 `// mod-deps: features/<名>` 声明，未声明的依赖即违规' },
  { id: 'MOD-CYCLE', spec: '03 §2.2 D04', level: 'error', text: 'feature 级依赖图不得成环（即使双方都声明过）' },
  { id: 'MOD-NONLITERAL', spec: '03 §2.2 D01', level: 'error', text: 'import()/require() 的说明符必须是字面量，否则边界门禁会被静态扫描绕过' },
  { id: 'MOD-FEATURE-DOC', spec: '03 §2.2 D08', level: 'error', text: '每个 src/features/<名>/ 必须有 index.ts 与 README.md，README 写 owner / 公开 API / 数据归属 / 依赖白名单 / 测试映射' },
  { id: 'MOD-ALLOWLIST', spec: 'D07', level: 'error', text: 'allowlist 必须带理由、精确到文件与 detail、写明 max 且与实际命中数逐一吻合、不得有过期条目、条目数 ≤ 上限' },
]

export const CONFIG = {
  /** 模块边界扫描根（相对 root）。不存在 = 工具故障，见文件头。 */
  featuresDir: 'src/features',
  /** 公开入口文件名（去扩展名后比较）。 */
  entryBaseName: 'index',
  /** D08 要求的说明文件与必修段落（缺一即违规）。 */
  docFile: 'README.md',
  docSections: [
    { key: 'owner', label: 'owner（负责人）', re: /负责人|\bowners?\b/i },
    { key: 'public-api', label: '公开 API', re: /公开\s*API|Public\s*API/i },
    { key: 'data-ownership', label: '数据归属', re: /数据归属/ },
    { key: 'dependency-whitelist', label: '依赖白名单', re: /依赖白名单/ },
    { key: 'test-mapping', label: '测试映射', re: /测试映射/ },
  ],
  /** 别名前缀 → root 相对前缀（D01 明确「绕过别名的深层导入」也要拦，所以别名必须解析）。 */
  aliases: [['@/', 'src/'], ['~/', 'src/']],
  /** 依赖白名单指令：只看文件头部若干行（写在中段的注释不算声明）。 */
  depDirective: /(?:^|\n)[ \t]*(?:\/\/+|\*)[ \t]*mod-deps[ \t]*:[ \t]*([^\n]*)/g,
  directiveScanLines: 40,
  /** 不走进去的目录（构建产物/依赖）。 */
  skipDirNames: ['node_modules', '__snapshots__'],
}

// ───────────────────────── allowlist：已违反的规则，显式登记（只能减不能增） ─────────────────────────
// 现在没有任何条目（features 目录还没建，不存在存量违规），所以上限全是 0：
// 想加条目必须同时改这里的上限，那是一次需要 review 的动作，而不是「随手放行」。
// 语义与 check-architecture 的 ARCH-ALLOWLIST 一致：max 必须与该 (rule,file,detail) 的实际命中数逐一吻合。
export const ALLOW_MAX = { 'MOD-DEEP-IMPORT': 0, 'MOD-CROSS-FEATURE': 0, 'MOD-CYCLE': 0, 'MOD-NONLITERAL': 0 }
export const ALLOWLIST = []

// ───────────────────────── 源码解析 ─────────────────────────
class ToolFault extends Error {}

const toPosix = (p) => p.split(path.sep).join('/')
const isDir = (p) => { try { return fs.statSync(p).isDirectory() } catch { return false } }
const isFile = (p) => { try { return fs.statSync(p).isFile() } catch { return false } }
/** 去掉模块扩展名（`.js` 也要去：NodeNext 下源码写 `.js` 指向 `.ts`）。 */
const stripExt = (p) => p.replace(/\.(?:[cm]?[jt]sx?)$/, '')

const lineOf = (code, index) => {
  let n = 1
  for (let i = 0; i < index; i += 1) if (code.charCodeAt(i) === 10) n += 1
  return n
}

/** 去注释（识别字符串，注释换成空但保留换行，行号不漂移）。与 check-architecture 同口径。 */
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

/** 把引号内内容换成空格（保留引号与换行）：用来扫「非字面量 import()」，又不把文案里的 `import (` 当代码。 */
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
 * 抽出全部 import/export 说明符 + 非字面量 import()。
 * 为什么把 `import type` / `export … from` / 字面量动态 import 都算进来：D01 写明 type-only 同样受约束，
 * 而 `export * from '../b/internal/x'` 与 `await import(...)` 同样是运行时/编译期的跨模块边。
 */
export const parseImports = (source) => {
  const code = stripComments(source)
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
  // 只抹 ' " 内容、保留模板字符串：`import('x')` 会变成 `import(' ')` 因而不算非字面量，
  // 而 ``import(`${p}`)`` 里的 `${}` 仍是代码，会被抓出来。
  for (const m of maskStrings(code).matchAll(/\b(import|require)\s*\(\s*(?!['"][^'"]*['"]\s*\))/g)) {
    nonLiteral.push({ spec: `${m[1]}(<non-literal>)`, line: lineOf(code, m.index) })
  }
  return { specs, nonLiteral }
}

/** 把 feature 名字规范化：接受 `chat`、`features/chat`、`src/features/chat`、`./chat`。 */
export const normalizeFeatureName = (token) => token
  .trim()
  .replace(/^['"]|['"]$/g, '')
  .replace(/^(?:\.{1,2}\/)+/, '')
  .replace(/^(?:src\/)?(?:features|modules)\//, '')
  .replace(/\/index(?:\.[cm]?[jt]sx?)?$/, '')
  .replace(/\/+$/, '')

/** 读文件头部声明的依赖白名单（`// mod-deps: features/a, features/b`）。 */
export const declaredDeps = (source) => {
  const head = source.split('\n').slice(0, CONFIG.directiveScanLines).join('\n')
  const names = new Set()
  for (const m of head.matchAll(CONFIG.depDirective)) {
    for (const token of m[1].split(',')) {
      const name = normalizeFeatureName(token)
      if (name) names.add(name)
    }
  }
  return names
}

/** 说明符 → root 相对 posix 路径；外部包返回 null。 */
export const resolveSpec = (spec, fromAbs, root) => {
  for (const [prefix, to] of CONFIG.aliases) {
    const bare = prefix.slice(0, -1)
    if (spec === bare || spec.startsWith(prefix)) {
      return toPosix(path.normalize(to + spec.slice(bare.length).replace(/^\//, ''))).replace(/^\/+/, '')
    }
  }
  if (spec.startsWith('.')) return toPosix(path.relative(root, path.resolve(path.dirname(fromAbs), spec)))
  return null
}

/** root 相对路径 → { name, isEntry, deep }；不在 features/ 下返回 null。 */
export const featureTarget = (rel) => {
  const pre = `${CONFIG.featuresDir}/`
  if (!rel.startsWith(pre)) return null
  const rest = rel.slice(pre.length).split('/').filter(Boolean)
  if (rest.length === 0) return null
  const tail = rest.slice(1)
  const isEntry = tail.length === 0 || (tail.length === 1 && stripExt(tail[0]) === CONFIG.entryBaseName)
  return { name: rest[0], isEntry, deep: tail.join('/') }
}

// ───────────────────────── 仓库扫描 ─────────────────────────
const walkSource = (dir, out = []) => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (!CONFIG.skipDirNames.includes(entry.name)) walkSource(full, out)
    } else if (/\.(?:ts|tsx)$/.test(entry.name) && !entry.name.endsWith('.d.ts')) {
      out.push(full)
    }
  }
  return out
}

/** 扫出全部 feature 目录与源码；任何「没扫到」都按工具故障抛出，不返回空结果。 */
export const scanFeatures = (root) => {
  const featuresAbs = path.join(root, CONFIG.featuresDir)
  if (!isDir(featuresAbs)) {
    throw new ToolFault(`未找到 ${CONFIG.featuresDir}/（root=${toPosix(root)}）：模块边界门禁没有扫描对象。目录不存在不等于「零违规」，按工具故障处理`)
  }
  const features = new Map()
  for (const entry of fs.readdirSync(featuresAbs, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const dir = path.join(featuresAbs, entry.name)
    features.set(entry.name, { dir, files: walkSource(dir) })
  }
  if (features.size === 0) {
    throw new ToolFault(`${CONFIG.featuresDir}/ 下没有任何 feature 目录：扫描范围为空，守卫会在空转中静默通过`)
  }
  const fileCount = [...features.values()].reduce((n, f) => n + f.files.length, 0)
  if (fileCount === 0) {
    throw new ToolFault(`${CONFIG.featuresDir}/ 下 ${features.size} 个 feature 目录里没有 ts/tsx 源码：扫描范围为空`)
  }
  return features
}

// ───────────────────────── 规则实现 ─────────────────────────
const violation = (rule, file, line, detail, msg) => ({ rule, file, line, detail, msg })

/** Tarjan：返回强连通分量（长度 > 1 即成环；feature 图里自环无意义，不单列）。 */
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
      if (comp.length > 1) sccs.push(comp)
    }
  }
  for (const node of graph.keys()) if (!ix.has(node)) visit(node)
  return sccs
}

const cycleRule = (graph, edgeAt) => {
  const out = []
  for (const comp of findCycles(graph)) {
    const members = [...comp].sort()
    for (const from of members) {
      for (const to of members) {
        if (!(graph.get(from) ?? new Set()).has(to)) continue
        const at = edgeAt.get(`${from}\u0000${to}`)
        const chain = [...members, members[0]].join(' -> ')
        out.push(violation('MOD-CYCLE', at.file, at.line, `${from}->${to}`, `feature 依赖成环：${chain}（${members.length} 个 feature 互相依赖，无法单独演进/测试）`))
      }
    }
  }
  return out
}

/**
 * D08 文档契约（W9-04 起 level=error）。
 *
 * 这里产出的是**违规**，不是警告：15 个 feature 的 README 已在 W9-04 补齐，
 * 之后某处少了段落就是契约真的破了，必须让退出码变红（否则又是一条「永远绿的摆设」）。
 * 检查是关键词级的（找 `负责人` / `公开 API` / `数据归属` / `依赖白名单` / `测试映射`），
 * 因为判「写得对不对」要人读；判「有没有这一段」机器完全可以负责。
 */
const docRule = (features) => {
  const out = []
  const entryNames = `${CONFIG.entryBaseName}.ts / ${CONFIG.entryBaseName}.tsx`
  const sectionList = CONFIG.docSections.map((s) => s.label).join(' / ')
  for (const [name, info] of features) {
    const dirRel = `${CONFIG.featuresDir}/${name}`
    const hasEntry = isFile(path.join(info.dir, `${CONFIG.entryBaseName}.ts`)) || isFile(path.join(info.dir, `${CONFIG.entryBaseName}.tsx`))
    if (!hasEntry) out.push(violation('MOD-FEATURE-DOC', `${dirRel}/${CONFIG.entryBaseName}.ts`, 0, 'entry', `feature '${name}' 缺公开入口 ${entryNames}：跨模块引用只能经入口，没有入口说明公开 API 还没定义（D08）`))
    const docAbs = path.join(info.dir, CONFIG.docFile)
    if (!isFile(docAbs)) {
      out.push(violation('MOD-FEATURE-DOC', `${dirRel}/${CONFIG.docFile}`, 0, 'readme', `feature '${name}' 缺 ${CONFIG.docFile}：需写明 ${sectionList}（D08）`))
      continue
    }
    const text = fs.readFileSync(docAbs, 'utf8')
    const missing = CONFIG.docSections.filter((s) => !s.re.test(text)).map((s) => s.label)
    if (missing.length > 0) out.push(violation('MOD-FEATURE-DOC', `${dirRel}/${CONFIG.docFile}`, 0, 'sections', `feature '${name}' 的 ${CONFIG.docFile} 未写明：${missing.join(' / ')}（D08）`))
  }
  return out
}

// ───────────────────────── allowlist 应用 ─────────────────────────
/**
 * 放行粒度 = rule + file + detail + 最多命中次数 max（与 check-architecture 的 ARCH-ALLOWLIST 同口径）：
 *   实际命中 > max → 超出的几处照旧算违规；< max → 条目虚高，红；= 0 → 条目过期，红。
 * 为什么要求 max：旧口径「rule + file 放行」等于登记一次就允许该文件里任意条同类违规，
 * 新增的第二处会被一起放行 —— 这正是门禁失效的典型形态。
 */
export const applyAllowlist = (violations, allowlist, caps) => {
  const gov = []
  const govAt = (detail, msg) => gov.push(violation('MOD-ALLOWLIST', 'scripts/check-module-boundaries.mjs', 0, detail, msg))
  const keyOf = (e) => `${e.rule}\u0000${e.file}\u0000${e.detail}`
  const budget = new Map()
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
  const consumed = new Map()
  const remaining = []
  let allowed = 0
  for (const x of [...violations].sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line)) {
    const key = keyOf(x)
    const slot = budget.get(key)
    const used = consumed.get(key) ?? 0
    if (slot && used < slot.max) { consumed.set(key, used + 1); allowed += 1; continue }
    remaining.push(x)
  }
  for (const [key, slot] of budget) {
    const actual = consumed.get(key) ?? 0
    const at = `allowlist[${slot.index}] ${slot.entry.rule} ${slot.entry.file}`
    if (actual === 0) govAt(slot.entry.file, `过期条目（已无对应违规，请删除）：${slot.entry.rule} ${slot.entry.file} ${slot.entry.detail}`)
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
  const features = scanFeatures(root)
  const errors = []
  const graph = new Map([...features.keys()].map((n) => [n, new Set()]))
  const edgeAt = new Map()
  let fileCount = 0
  let featureEdgeCount = 0
  for (const [name, info] of features) {
    for (const abs of info.files) {
      fileCount += 1
      const relFile = toPosix(path.relative(root, abs))
      const source = fs.readFileSync(abs, 'utf8')
      const parsed = parseImports(source)
      const declared = declaredDeps(source)
      for (const nl of parsed.nonLiteral) {
        errors.push(violation('MOD-NONLITERAL', relFile, nl.line, nl.spec, `${nl.spec}：说明符不是字面量，静态扫描会被绕过`))
      }
      for (const { spec, line } of parsed.specs) {
        const rel = resolveSpec(spec, abs, root)
        if (rel === null) continue // 外部包不在 D01 的边界管辖内
        const target = featureTarget(rel)
        if (target === null || target.name === name) continue // 不在 features/ 下，或 feature 内部自引用
        featureEdgeCount += 1
        graph.get(name).add(target.name)
        const edgeKey = `${name}\u0000${target.name}`
        if (!edgeAt.has(edgeKey)) edgeAt.set(edgeKey, { file: relFile, line })
        if (!target.isEntry) {
          const deepPath = `${CONFIG.featuresDir}/${target.name}/${target.deep}`
          errors.push(violation('MOD-DEEP-IMPORT', relFile, line, spec, `跨 feature 只允许公开入口 ${target.name}/${CONFIG.entryBaseName}.ts，禁止取内部文件 ${deepPath}（'${spec}'）`))
        }
        if (!declared.has(target.name)) {
          const declaredText = [...declared].join(', ') || '无'
          errors.push(violation('MOD-CROSS-FEATURE', relFile, line, target.name, `依赖 feature '${target.name}' 未在文件头部 // mod-deps: 声明（当前声明：${declaredText}）`))
        }
      }
    }
  }
  errors.push(...cycleRule(graph, edgeAt))
  // D08 文档契约与其余规则同口径：进 errors（参与 allowlist 治理与退出码），不是旁路 WARN。
  const docViolations = docRule(features)
  errors.push(...docViolations)
  const applied = applyAllowlist(errors, allowlist, caps)
  return {
    violations: [...applied.remaining, ...applied.gov],
    stats: {
      features: features.size,
      files: fileCount,
      featureEdges: featureEdgeCount,
      allowed: applied.allowed,
      perRule: applied.perRule,
      rawErrors: errors.length,
      docViolations: docViolations.length,
    },
  }
}

// ───────────────────────── 棘轮基线（BND-* / MOD-* 共用一张表） ─────────────────────────
/** 默认基线文件（相对仓库根）。见文件头「棘轮（ratchet）基线」。 */
export const BASELINE_PATH = 'scripts/baselines/module-boundaries.json'
/** 匹配键：rule + file + spec（不含行号 —— UI 主线在文件里插删行时行号会漂）。 */
const baselineKeyOf = (x) => `${x.rule}\u0000${x.file}\u0000${x.spec ?? x.detail ?? ''}`

/**
 * 读并校验基线。任何「糊弄」都按工具故障抛错（exit 2）：
 * 缺 reason / owner / issue、count 不是正整数、同键重复登记 —— 都会让棘轮退化成永久豁免。
 */
export const loadBaseline = (root, file = BASELINE_PATH) => {
  const abs = path.isAbsolute(file) ? file : path.join(root, file)
  const relRaw = toPosix(path.relative(root, abs))
  const rel = relRaw.startsWith('..') ? toPosix(abs) : relRaw
  if (!isFile(abs)) {
    throw new Error(`基线文件不存在：${rel}。棘轮要靠基线区分「存量」与「新增」，没有基线就判不出红线；`
      + '恢复该文件，或显式加 --no-baseline（此时所有违规都算新增）')
  }
  let data
  try { data = JSON.parse(fs.readFileSync(abs, 'utf8')) } catch (error) {
    throw new Error(`基线文件 ${rel} 解析失败：${error.message}`)
  }
  const entries = Array.isArray(data.entries) ? data.entries : []
  const seen = new Set()
  entries.forEach((e, i) => {
    const at = `${rel} entries[${i}]（${e?.rule ?? '?'} ${e?.file ?? '?'}）`
    if (!e || typeof e !== 'object') throw new Error(`${at} 不是对象`)
    if (!e.rule) throw new Error(`${at} 缺 rule`)
    if (!e.file || /[*?]/.test(e.file)) throw new Error(`${at} file 必须是精确路径（禁止通配）`)
    if (!Number.isInteger(e.count) || e.count < 1) throw new Error(`${at} count 必须是正整数（允许的命中处数）`)
    if (typeof e.reason !== 'string' || e.reason.trim().length < 4) throw new Error(`${at} 缺 reason（为什么允许这条存量）`)
    if (!e.owner) throw new Error(`${at} 缺 owner（谁负责清）`)
    if (!e.issue) throw new Error(`${at} 缺 issue（关联单号，如 #19）`)
    const key = baselineKeyOf(e)
    if (seen.has(key)) throw new Error(`${at} 重复条目（同一 rule+file+spec 只能登记一次，用 count 表示处数）`)
    seen.add(key)
  })
  return { file: rel, entries }
}

/**
 * 把违规集合与基线比对：known（基线内）/ fresh（基线外新增）/ stale（过期条目）。
 * 只决定「哪几处算新增」，不改任何规则。
 */
export const applyBaseline = (violations, entries) => {
  const slots = new Map()
  for (const e of entries) slots.set(baselineKeyOf(e), { entry: e, max: e.count, used: 0 })
  const known = []
  const fresh = []
  for (const x of violations) {
    const slot = slots.get(baselineKeyOf(x))
    if (slot && slot.used < slot.max) {
      slot.used += 1
      known.push(x)
      continue
    }
    fresh.push(x)
  }
  const stale = []
  for (const [, slot] of slots) {
    if (slot.used === 0) {
      stale.push({ ...slot.entry, actual: 0, note: '已无对应违规（那处改掉了 / 文件挪走了）→ 请删除该条目' })
    } else if (slot.used < slot.max) {
      stale.push({ ...slot.entry, actual: slot.used, note: `声明 count=${slot.max} 但实际只剩 ${slot.used} 处 → 请把 count 下调到 ${slot.used}` })
    }
  }
  return { known, fresh, stale, entries: entries.length }
}

export const main = (args = process.argv.slice(2), io = { out: console.log, err: console.error }) => {
  const started = performance.now()
  const at = args.indexOf('--root')
  const root = path.resolve(at === -1 ? path.join(path.dirname(fileURLToPath(import.meta.url)), '..') : (args[at + 1] ?? ''))
  const json = args.includes('--json')
  const fixHint = args.includes('--fix-hint')
  const matrixOnly = args.includes('--matrix-only')
  const noStats = args.includes('--no-stats')
  // --report（本地排查用）：只改**退出码**，不改判定、不改输出内容。
  // **阻断的职责已经交给棘轮基线**（scripts/baselines/module-boundaries.json）：存量 2 处
  // BND-APP-MOBILE-FORBIDDEN 在 UI 领地，登记进基线后 CI 不带 --report 也能绿，而基线外的新违规照样红。
  // JSON 里的 `ok` 反映「基线外是否还有新增违规」，report 只影响进程退出码（负向对照靠 ok 判红）。
  const reportOnly = args.includes('--report')
  // --baseline / --no-baseline：棘轮基线。--root 指向别的树（测试夹具）时默认不带基线
  // （夹具树里没有 scripts/baselines/，也不该自带豁免）。
  const baselineAt = args.indexOf('--baseline')
  const explicitBaseline = baselineAt === -1 ? null : path.resolve(args[baselineAt + 1] ?? '')
  const useBaseline = !args.includes('--no-baseline') && (explicitBaseline !== null || at === -1)
  // 内置 allowlist 只属于本仓库；--root 指向别的树（测试夹具）时默认空 allowlist，或用 --allowlist 显式给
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

  // ── 上半段：feature 级 MOD-* 规则（W8-04 起的既有门禁，行为不变） ──
  let feature = null
  if (!matrixOnly) {
    try {
      feature = runCheck(root, allowlist, caps)
    } catch (error) {
      if (error instanceof ToolFault) {
        io.err(`check:module-boundaries 工具故障（exit 2）：${error.message}`)
        return 2
      }
      throw error
    }
  }

  // ── 下半段：Issue #19 第 4 项的模块依赖矩阵（BND-*） ──
  let matrix
  try {
    matrix = runMatrix(root)
  } catch (error) {
    io.err(`check:module-boundaries 依赖矩阵工具故障（exit 2）：${error.stack ?? error}`)
    return 2
  }

  const featureViolations = feature ? feature.violations : []
  const matrixViolations = matrix.violations
  const allViolations = [...featureViolations, ...matrixViolations]
  const total = allViolations.length

  // ── 棘轮：读基线 → 摘出存量 → 只有「基线外新增」才决定退出码 ──
  let baseline = { file: null, entries: [] }
  if (useBaseline) {
    try {
      baseline = loadBaseline(root, explicitBaseline ?? BASELINE_PATH)
    } catch (error) {
      io.err(`check:module-boundaries 工具故障（exit 2）：${error.message}`)
      return 2
    }
  }
  const applied = applyBaseline(allViolations, baseline.entries)
  const knownSet = new Set(applied.known)
  const fresh = applied.fresh
  const freshFeature = featureViolations.filter((x) => !knownSet.has(x))
  const freshMatrix = matrixViolations.filter((x) => !knownSet.has(x))
  const knownFeature = featureViolations.filter((x) => knownSet.has(x))
  const knownMatrix = matrixViolations.filter((x) => knownSet.has(x))
  const elapsedMs = Math.round(performance.now() - started)
  const byPos = (a, b) => a.file.localeCompare(b.file) || a.line - b.line

  if (json) {
    io.out(JSON.stringify({
      ok: fresh.length === 0,
      report: reportOnly,
      baseline: {
        file: baseline.file,
        enabled: useBaseline,
        entries: baseline.entries.length,
        known: applied.known.length,
        fresh,
        stale: applied.stale,
      },
      feature: feature
        ? {
          rules: RULES.length,
          violations: [...freshFeature].sort(byPos),
          baselined: knownFeature.length,
          stats: feature.stats,
        }
        : null,
      matrix: {
        rules: MATRIX.length,
        violations: freshMatrix,
        baselined: knownMatrix.length,
        exemptions: matrix.exemptions,
        stats: matrix.stats,
      },
      stats: {
        violations: total, fresh: fresh.length, baselined: applied.known.length, staleEntries: applied.stale.length, elapsedMs,
      },
    }, null, 2))
    return fresh.length > 0 && !reportOnly ? 1 : 0
  }

  if (feature) {
    for (const x of [...freshFeature].sort(byPos)) io.err(`${x.file}:${x.line}  ${x.rule}  ${x.msg}`)
    if (!noStats) {
      io.out(`check:module-boundaries 规则 ${RULES.length} 条；扫描 ${CONFIG.featuresDir} 下 ${feature.stats.features} 个 feature / ${feature.stats.files} 个文件，跨 feature 引用 ${feature.stats.featureEdges} 处`)
      io.out(`  allowlist 放行 ${feature.stats.allowed} 处（条目 ${JSON.stringify(feature.stats.perRule)}，上限 ${JSON.stringify(ALLOW_MAX)}）；D08 文档契约违规 ${feature.stats.docViolations} 条（level=error，计入退出码）`)
    }
  }

  for (const v of freshMatrix) {
    io.err(`${v.file}:${v.line}  ${v.rule}  ${v.msg}`)
    if (fixHint) io.err(`    ↳ 改法：${v.fixHint}`)
  }
  // 基线内（已知存量）：只列出位置 + owner，不混进「违规行」（那一行形如 `:行号  RULE`，会被当成红线误导人）。
  const knownAll = [...knownFeature, ...knownMatrix].sort(byPos)
  if (knownAll.length > 0) {
    io.out(`  基线内（已知存量，见 ${baseline.file}）：${knownAll.length} 处`)
    for (const x of knownAll) io.out(`    ~ ${x.rule} @ ${x.file}:${x.line}（owner=ui-mainline）`)
  }
  if (matrix.exemptions.length > 0) {
    io.out(`  行内豁免 // boundary-allow：${matrix.stats.exemptions} 处`)
    for (const e of matrix.exemptions) io.out(`    ${e.file}:${e.line}  ${e.rule}  ｜理由：${e.reason}`)
  }
  if (!noStats) {
    io.out(`依赖矩阵 ${matrix.stats.rows} 行规则（BND-*），检查 ${matrix.stats.checkedFiles} 个模块 / ${matrix.stats.files} 个源码文件 / ${matrix.stats.internalEdges} 条仓库内依赖边；违规 ${freshMatrix.length} 处（基线内 ${knownMatrix.length} 处），豁免 ${matrix.stats.exemptions} 处，用时 ${(elapsedMs / 1000).toFixed(2)}s`)
    if (matrix.stats.uncovered.length > 0) io.out(`  未设矩阵规则的模块（不检查，但可见）：${matrix.stats.uncovered.join(', ')}`)
  }
  if (useBaseline) {
    io.out(`  棘轮基线 ${baseline.file}：条目 ${baseline.entries.length} 条，命中 ${applied.known.length} 处，过期 ${applied.stale.length} 条`)
  } else {
    io.out('  棘轮基线：未启用（--no-baseline 或 --root 指向别的树）—— 所有违规都按新增判')
  }
  if (applied.stale.length > 0) {
    io.out(`⚠ 基线过期 ${applied.stale.length} 条（只提示，不改判定）：下面这些条目已经对不上现状，请删掉或下调 count，否则基线会腐化成永久豁免`)
    for (const s of applied.stale) io.out(`    ${s.rule} @ ${s.file}${s.spec ? `（${s.spec}）` : ''}：${s.note}`)
  }

  if (fresh.length > 0) {
    if (reportOnly) {
      io.err(`check:module-boundaries REPORT：基线外新增 ${fresh.length} 处违规（共 ${total} 处，其中基线内 ${applied.known.length} 处）—— report 档不改判定只改退出码，exit 0`)
      return 0
    }
    io.err(`check:module-boundaries FAIL：基线外新增 ${fresh.length} 处违规（共 ${total} 处，其中基线内 ${applied.known.length} 处）（exit 1）`)
    return 1
  }
  if (!noStats) {
    io.out(`check:module-boundaries PASS：基线外 0 处新增违规（基线内已知 ${applied.known.length} 处，过期条目 ${applied.stale.length} 条）`)
  }
  return 0
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = main() } catch (error) { console.error(`check:module-boundaries 工具故障（exit 2）：${error.stack ?? error}`); process.exitCode = 2 }
}
