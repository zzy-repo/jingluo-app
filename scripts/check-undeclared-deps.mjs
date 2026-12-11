#!/usr/bin/env node
/**
 * check-undeclared-deps.mjs —— 未声明依赖门禁（Issue #19 第 5 项）。
 *
 * 要回答的问题：**源码用了、但 package.json 没声明的包**。
 * 这类依赖在本机永远绿（hoisted node_modules / monorepo 链接会把它兜住），
 * 一旦换到干净环境（CI 只装 lockfile、或者把包单独发布）就变成「模块找不到」。
 * 它和第 2 项（依赖显式化）是同一件事的两面：那条管「包边界有没有被相对路径绕过」，
 * 这条管「绕过的那些第三方包有没有在清单里出现」。
 *
 * 口径（全部来自仓库现状，不猜）：
 *   - 成员 = workspace 成员（`pnpm-workspace.yaml` 的 `apps/*` + `packages/*`）。
 *     根包（`deepseek-app`，网页壳）按 pnpm-workspace.yaml 的刻意选择**不是** workspace 包，
 *     它的 `src/` 依赖由根 package.json 自己管、已有 `pnpm install` 与之对齐，本门禁不管它。
 *   - 声明来源：`dependencies` + `devDependencies` + `peerDependencies` + `optionalDependencies`
 *   - 源码范围：成员目录下全部 ts/tsx/mts/cts/js/jsx/mjs/cjs（`.d.ts` 除外，与
 *     `scripts/lib/import-graph.mjs` 同口径）。**包含** `babel.config.js` / `metro.config.js` /
 *     `app.config.ts` 等 `*.config.*` —— 它们里的 import 是真运行期依赖
 *     （例：`react-native-worklets/plugin` 只出现在 `apps/mobile/babel.config.js` 里）。
 *   - 说明符解析**复用** `scripts/lib/import-graph.mjs` 的 `resolveSpecifier`：
 *     相对路径 / `@/` `~/` 别名 / workspace 包名 → 仓库内，直接跳过；
 *     其余才按「外部包」取名（`@scope/name` 取两段，子路径 `expo-router/entry` 归到 `expo-router`）。
 *   - 跳过：Node 内置模块（`fs`、`node:path`…）、`#imports` 子路径导入、带协议前缀的说明符。
 *   - `import type` / `export type … from` 同样计入：类型包（`@types/*`）漏声明时 tsc 在干净
 *     环境里一样会挂。
 *   - **运行期注入包**：不强行判错。`react-native-worklets/plugin` 这类子路径说明符会被归一化到
 *     根包名后再比对，因此它在 `babel.config.js` 里出现 = 已 import，不会落进「冗余」；
 *     `--verbose` 会把所有「子路径 → 根包」的归一化明细打出来，供人核对不是漏判。
 *
 * 两类结果分开：
 *   · **未声明**（undeclared）—— 计入退出码，exit 1
 *   · **冗余声明**（redundant）—— 不算失败，只列出。再分两组：
 *       tooling：工具链包（typescript、@types/* 等），本来就不会被源码 import，属正常
 *       unused ：候选清理项（声明了、源码里确实一次都没 import）
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * 棘轮（ratchet）基线 —— 验收标准 A⑥「防回流」的落地点。
 *
 * 存量清零才许阻断，等于「先清干净再上锁」，而现有 14 处存量**全在 UI 主线领地**
 * （packages/ui-native/**、apps/mobile/src/presentation/**），本 PR 不许改 —— 所以不能等清零。
 * 换一种更硬的写法：把存量登记进**版本化基线** `scripts/baselines/undeclared-deps.json`，判据从
 * 「有没有未声明依赖」变成「有没有**基线外的新**未声明依赖」：
 *
 *   · 命中基线（rule + package + file，且该文件命中数 ≤ count） → 通过，打印成「基线内（已知）」
 *   · 基线外的新条目（新文件、新包、同文件多一处 import、count 被突破） → 失败，exit 1
 *   · 基线条目已无对应命中（文件改了 / 依赖补了 / import 删了）→ 打「基线过期」提示，条目虚高
 *     （声明 count 大于实际）同样提示；**只提示，不参与退出码**，避免基线永久腐化成永久豁免
 *   · 条目缺 reason / owner / issue 或 count 非正整数 → 按工具故障 exit 2（基线本身不许糊弄）
 *
 * 用法：
 *   node scripts/check-undeclared-deps.mjs [--json] [--root <dir>] [--max-print N] [--verbose]
 *                                         [--report] [--baseline <json>] [--no-baseline]
 *     --json        机器可读，stdout 只有一个 JSON
 *     --root        指向另一棵树（测试夹具）；此时**默认不带基线**（夹具树里没有基线文件，
 *                   也不该自带豁免），要不带基线判严格档时也用它
 *     --max-print   每个成员最多打印 N 条（默认 20），只影响输出，不改变判定
 *     --verbose     打印子路径归一化明细 / 冗余声明分组依据
 *     --report      只改退出码（判定照跑照打印，进程仍 exit 0），本地排查/首次接线用；CI 不用它
 *     --baseline    换一份基线文件（默认 scripts/baselines/undeclared-deps.json）
 *     --no-baseline 忽略基线，所有未声明依赖都算新增（等于严格档，用于核对总数）
 *
 * 退出码：0 基线外无新增未声明依赖（或 --report 档）；1 基线外有新增；2 工具故障（含基线损坏/缺失）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { builtinModules } from 'node:module'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import {
  parseImports, resolveSpecifier, workspacePackages, SKIP_DIRS, REPO_ROOT, toPosix,
} from './lib/import-graph.mjs'

/** 参与扫描的源码扩展名（`.d.ts` 不算，见文件头）。 */
const SOURCE_RE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/
const isSource = (name) => SOURCE_RE.test(name) && !name.endsWith('.d.ts')

/** Node 内置模块（`node:` 前缀的直接跳过；这份表兜住 `fs` / `path` 这种不带前缀的写法）。 */
const BUILTINS = new Set(builtinModules)

/** 声明字段：全都要读。顺序即报告里的优先级。 */
const DEP_FIELDS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']

/**
 * 工具链包：**本来就不该被源码 import**，声明它们是正常的。命中这张表的冗余声明
 * 不会出现在「候选清理」里，避免每次跑都让人去删 typescript。
 * 不在这里的、且源码确实没 import 的，才归 unused。
 */
const TOOLING = new Map([
  ['typescript', 'tsc 由 CLI 调用，源码里不会出现 import'],
  ['oxlint', 'lint 由 CLI 调用'],
  ['oxfmt', '格式化由 CLI 调用'],
  ['expo-dev-client', 'Expo 启动器在原生侧接管，JS 侧不 import'],
  ['@expo/metro-runtime', '由 metro/entry 隐式加载'],
  ['@expo/config-plugins', '在 app.config.* 里以 require 使用；若已 import 则不会判冗余'],
])
const toolingReason = (pkg) => {
  if (TOOLING.has(pkg)) return TOOLING.get(pkg)
  if (pkg.startsWith('@types/')) return '类型包，只被 tsc 隐式消费'
  return null
}

/**
 * 平台侧包：源码不 import 但**必须**声明 —— 由 Expo autolinking / 原生工程 / 打包器按包名查找。
 * 这条把 `expo-constants`（expo-router 的 peer）、`react-native-screens`（原生模块）、
 * `react-native-worklets`（reanimated 4 的运行时插件，只在 patch 与 babel preset 里被引用）
 * 从「候选清理」里摘出来：它们不是冗余，删掉会红在真机/打包，而不是红在这条门禁里。
 */
const platformReason = (pkg) => {
  if (/^(?:expo|@expo|react-native)(?:-|$)/.test(pkg)) return 'Expo autolinking / 原生侧按包名消费，JS 侧不一定 import'
  if (pkg === 'react-dom') return 'react-native-web 的 peer（Web 端渲染要用）'
  return null
}

const isFile = (p) => { try { return fs.statSync(p).isFile() } catch { return false } }
const isDir = (p) => { try { return fs.statSync(p).isDirectory() } catch { return false } }

/** 递归收集成员目录下的源码文件（SKIP_DIRS 与 import-graph 共用一份，不另立口径）。 */
const walk = (dir, out = []) => {
  let entries
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return out }
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walk(full, out)
    else if (isSource(entry.name)) out.push(full)
  }
  return out
}

/** 说明符 → 包名（`@scope/name/sub` → `@scope/name`；`expo-router/entry` → `expo-router`）。 */
export const packageOf = (spec) => {
  const parts = spec.split('/')
  if (spec.startsWith('@')) return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : spec
  return parts[0]
}

/** 不该按「外部包」处理的说明符：内置模块 / `#imports` / 带协议前缀（node:、data:、http:）。 */
const skipSpecifier = (spec) => {
  if (!spec) return true
  if (spec.startsWith('node:')) return true
  if (spec.startsWith('#')) return true
  if (/^[a-z][a-z0-9+.-]*:/i.test(spec)) return true
  if (BUILTINS.has(spec) || BUILTINS.has(packageOf(spec))) return true
  return false
}

/**
 * 说明符形状白名单：真说明符里**不可能**有空白、引号、括号、反斜杠，也不会长到 200 字符。
 * 为什么需要这一层：`import-graph.mjs` 的 `parseImports` 按正则扫源码（`stripComments` 只去注释、
 * 不去字符串正文），于是模板字符串 / JSX 文本里出现的 `import` 会被 side-effect 模式误捕 ——
 * 实测在 `apps/mobile/src/shell/dataProtectionScreen.ts` 一次就制造 5 条垃圾（spec 是
 * `', format: '`、`\n  readonly format: ` 这种带换行/空格的片段）。
 * 这里按**形状**剔除，而不是按文件名/包名豁免：豁免名单会随时间腐烂，形状规则不会。
 * 被剔除的条数记在 stats.rejected 里（可见，不静默）。
 */
const looksLikeSpecifier = (spec) => {
  if (spec.length === 0 || spec.length > 200) return false
  if (/[\s"'`<>{}()\\]/.test(spec)) return false
  return true
}

/** `*.config.*` / `babel.config.js` / `metro.config.js`：报告里标出来，说明「配置文件的依赖也算」。 */
const isConfigFile = (rel) => {
  const base = path.basename(rel)
  return /\.config\.(?:[cm]?[jt]s)$/.test(base) || base === 'babel.config.js' || base === 'metro.config.js'
}

/** 读 workspace 成员清单（apps/* + packages/*，含 package.json 的目录才算）。 */
export const workspaceMembers = (root = REPO_ROOT) => {
  const members = []
  for (const group of ['apps', 'packages']) {
    const dir = path.join(root, group)
    if (!isDir(dir)) continue
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || SKIP_DIRS.has(entry.name)) continue
      const pkgFile = path.join(dir, entry.name, 'package.json')
      if (!isFile(pkgFile)) continue
      let pkg
      try { pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8')) } catch { continue }
      members.push({
        name: typeof pkg.name === 'string' && pkg.name ? pkg.name : `${group}/${entry.name}`,
        dir: toPosix(`${group}/${entry.name}`),
        absDir: path.join(dir, entry.name),
        pkg,
      })
    }
  }
  return members.sort((a, b) => a.dir.localeCompare(b.dir))
}

/**
 * 扫一个成员：返回 { undeclared, redundant, imported, stats }。
 * imported: Map<pkg, [{file, line, spec, kind, config}]>；声明字段 Map<pkg, field>。
 */
export const scanMember = (member, root = REPO_ROOT, packages = null) => {
  const pkgs = packages ?? workspacePackages(root)
  const declared = new Map()
  for (const field of DEP_FIELDS) {
    const table = member.pkg[field]
    if (!table || typeof table !== 'object') continue
    for (const name of Object.keys(table)) if (!declared.has(name)) declared.set(name, field)
  }

  const imported = new Map()
  const files = walk(member.absDir)
  const stats = { files: files.length, imports: 0, external: 0, internal: 0, builtin: 0, unresolved: 0, rejected: 0 }
  const normalization = []

  for (const full of files) {
    const rel = toPosix(path.relative(root, full))
    const parsed = parseImports(fs.readFileSync(full, 'utf8'))
    for (const s of parsed.specs) {
      stats.imports += 1
      if (skipSpecifier(s.spec)) { stats.builtin += 1; continue }
      if (!looksLikeSpecifier(s.spec)) { stats.rejected += 1; continue }
      const res = resolveSpecifier(s.spec, full, root, pkgs)
      if (res.external !== true) {
        if (res.unresolved) stats.unresolved += 1
        else stats.internal += 1
        continue
      }
      stats.external += 1
      const pkg = packageOf(s.spec)
      if (pkg !== s.spec) normalization.push({ spec: s.spec, pkg, file: rel, line: s.line })
      if (!imported.has(pkg)) imported.set(pkg, [])
      imported.get(pkg).push({ file: rel, line: s.line, spec: s.spec, kind: s.kind, config: isConfigFile(rel) })
    }
  }

  const undeclared = [...imported.entries()]
    .filter(([pkg]) => !declared.has(pkg))
    .map(([pkg, uses]) => ({
      package: pkg,
      count: uses.length,
      files: [...new Set(uses.map((u) => u.file))].length,
      uses: uses.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line),
    }))
    .sort((a, b) => b.count - a.count || a.package.localeCompare(b.package))

  const redundant = [...declared.entries()]
    .filter(([pkg]) => !imported.has(pkg))
    .map(([pkg, field]) => {
      const reason = toolingReason(pkg) ?? platformReason(pkg)
      const group = toolingReason(pkg) ? 'tooling' : platformReason(pkg) ? 'platform' : 'unused'
      return { package: pkg, field, group, reason: reason ?? '声明了，源码里一次都没 import' }
    })
    .sort((a, b) => a.group.localeCompare(b.group) || a.package.localeCompare(b.package))

  return {
    name: member.name,
    dir: member.dir,
    declared: declared.size,
    undeclared,
    redundant,
    stats,
    normalization: normalization.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line),
  }
}

// ───────────────────────── 棘轮基线 ─────────────────────────
/** 默认基线文件（相对仓库根）。见文件头「棘轮（ratchet）基线」。 */
export const BASELINE_PATH = 'scripts/baselines/undeclared-deps.json'
/** 基线条目的匹配键：rule + package + file（不含行号 —— 行号在 UI 主线手里天天漂）。 */
export const baselineKeyOf = (e) => `${e.rule}\u0000${e.package}\u0000${e.file}`

/**
 * 读并校验基线。任何「糊弄」都按工具故障抛错（exit 2）：
 * 缺 reason / owner / issue、count 不是正整数、同一 key 重复登记 —— 这些都会让棘轮退化成永久豁免。
 */
export const loadBaseline = (root = REPO_ROOT, file = BASELINE_PATH) => {
  const abs = path.isAbsolute(file) ? file : path.join(root, file)
  const relRaw = toPosix(path.relative(root, abs))
  const rel = relRaw.startsWith('..') ? toPosix(abs) : relRaw
  if (!isFile(abs)) {
    throw new Error(`基线文件不存在：${rel}。棘轮要靠基线区分「存量」与「新增」，没有基线就判不出红线；`
      + '恢复该文件，或显式加 --no-baseline（此时所有未声明依赖都算新增）')
  }
  let data
  try { data = JSON.parse(fs.readFileSync(abs, 'utf8')) } catch (error) {
    throw new Error(`基线文件 ${rel} 解析失败：${error.message}`)
  }
  const entries = Array.isArray(data.entries) ? data.entries : []
  const seen = new Set()
  entries.forEach((e, i) => {
    const at = `${rel} entries[${i}]（${e?.rule ?? '?'} ${e?.package ?? '?'} ${e?.file ?? '?'}）`
    if (!e || typeof e !== 'object') throw new Error(`${at} 不是对象`)
    if (!e.rule) throw new Error(`${at} 缺 rule`)
    if (!e.package) throw new Error(`${at} 缺 package`)
    if (!e.file || /[*?]/.test(e.file)) throw new Error(`${at} file 必须是精确路径（禁止通配）`)
    if (!Number.isInteger(e.count) || e.count < 1) throw new Error(`${at} count 必须是正整数（允许的 import 处数）`)
    if (typeof e.reason !== 'string' || e.reason.trim().length < 4) throw new Error(`${at} 缺 reason（为什么允许这条存量）`)
    if (!e.owner) throw new Error(`${at} 缺 owner（谁负责清）`)
    if (!e.issue) throw new Error(`${at} 缺 issue（关联单号，如 #19）`)
    const key = baselineKeyOf(e)
    if (seen.has(key)) throw new Error(`${at} 重复条目（同一 rule+package+file 只能登记一次，用 count 表示处数）`)
    seen.add(key)
  })
  return { file: rel, entries }
}

/**
 * 把扫描结果与基线比对，给每条 use 打上 `baselined` 标记，并算出 known / fresh / stale。
 * 不改扫描口径、不改判定规则：只决定「哪几处算新增」。
 */
export const applyBaseline = (results, entries) => {
  const slots = new Map()
  for (const e of entries) slots.set(baselineKeyOf(e), { entry: e, max: e.count, used: 0 })
  const fresh = []
  let known = 0
  for (const r of results) {
    for (const u of r.undeclared) {
      for (const use of u.uses) {
        const slot = slots.get(baselineKeyOf({ rule: 'UNDECL-PKG', package: u.package, file: use.file }))
        if (slot && slot.used < slot.max) {
          slot.used += 1
          known += 1
          use.baselined = true
          continue
        }
        use.baselined = false
        fresh.push({
          rule: 'UNDECL-PKG', member: r.name, package: u.package, file: use.file, line: use.line, spec: use.spec,
        })
      }
    }
  }
  const stale = []
  for (const [, slot] of slots) {
    if (slot.used === 0) {
      stale.push({ ...slot.entry, actual: 0, note: '已无对应未声明依赖（文件改了 / 依赖补了 / import 删了）→ 请删除该条目' })
    } else if (slot.used < slot.max) {
      stale.push({ ...slot.entry, actual: slot.used, note: `声明 count=${slot.max} 但实际只剩 ${slot.used} 处 → 请把 count 下调到 ${slot.used}` })
    }
  }
  return { known, fresh, stale, entries: entries.length }
}

export const main = (args = process.argv.slice(2), io = { out: console.log, err: console.error }) => {
  const started = performance.now()
  const at = args.indexOf('--root')
  const root = at === -1 ? REPO_ROOT : path.resolve(args[at + 1] ?? '')
  const json = args.includes('--json')
  const verbose = args.includes('--verbose')
  // --report：只改退出码，不改判定与输出（本地排查用；CI 走阻断档，不带这个 flag）。
  const reportOnly = args.includes('--report')
  // --baseline / --no-baseline：棘轮基线。--root 指到别的树时默认不带基线
  // （夹具树里没有 scripts/baselines/，也不该自带豁免）。
  const baselineAt = args.indexOf('--baseline')
  const explicitBaseline = baselineAt === -1 ? null : path.resolve(args[baselineAt + 1] ?? '')
  const useBaseline = !args.includes('--no-baseline') && (explicitBaseline !== null || at === -1)
  const maxAt = args.indexOf('--max-print')
  const maxPrint = maxAt === -1 ? 20 : Math.max(1, Number(args[maxAt + 1] ?? 20) || 20)

  let members
  let packages
  try {
    packages = workspacePackages(root)
    members = workspaceMembers(root)
  } catch (error) {
    io.err(`check:undeclared-deps 工具故障（exit 2）：${error.stack ?? error}`)
    return 2
  }
  if (members.length === 0) {
    // 空转不等于干净：成员一个都没扫到时必须红，否则这条门禁上线即摆设。
    io.err(`check:undeclared-deps 工具故障（exit 2）：没有找到任何 workspace 成员（root=${root}）`)
    return 2
  }

  let results
  try {
    results = members.map((m) => scanMember(m, root, packages))
  } catch (error) {
    io.err(`check:undeclared-deps 工具故障（exit 2）：${error.stack ?? error}`)
    return 2
  }

  // ── 棘轮：读基线 → 比对 → 只有「基线外新增」才决定退出码 ──
  let baseline = { file: null, entries: [] }
  if (useBaseline) {
    try {
      baseline = loadBaseline(root, explicitBaseline ?? BASELINE_PATH)
    } catch (error) {
      io.err(`check:undeclared-deps 工具故障（exit 2）：${error.message}`)
      return 2
    }
  }
  const applied = applyBaseline(results, baseline.entries)

  const totals = {
    members: results.length,
    files: results.reduce((n, r) => n + r.stats.files, 0),
    imports: results.reduce((n, r) => n + r.stats.imports, 0),
    externalImports: results.reduce((n, r) => n + r.stats.external, 0),
    undeclared: results.reduce((n, r) => n + r.undeclared.length, 0),
    undeclaredUses: results.reduce((n, r) => n + r.undeclared.reduce((k, u) => k + u.count, 0), 0),
    redundant: results.reduce((n, r) => n + r.redundant.length, 0),
    redundantTooling: results.reduce((n, r) => n + r.redundant.filter((x) => x.group === 'tooling').length, 0),
    redundantPlatform: results.reduce((n, r) => n + r.redundant.filter((x) => x.group === 'platform').length, 0),
    redundantUnused: results.reduce((n, r) => n + r.redundant.filter((x) => x.group === 'unused').length, 0),
    rejected: results.reduce((n, r) => n + r.stats.rejected, 0),
    baselinedUses: applied.known,
    freshUses: applied.fresh.length,
    staleEntries: applied.stale.length,
    elapsedMs: Math.round(performance.now() - started),
  }
  // 判定：**基线外**为零才算通过（这就是「防回流」）。
  const ok = applied.fresh.length === 0

  if (json) {
    io.out(JSON.stringify({
      ok,
      report: reportOnly,
      baseline: {
        file: baseline.file,
        enabled: useBaseline,
        entries: baseline.entries.length,
        known: applied.known,
        fresh: applied.fresh,
        stale: applied.stale.map(({ note, ...e }) => ({ ...e, note })),
      },
      totals,
      members: results.map((r) => ({
        name: r.name,
        dir: r.dir,
        declared: r.declared,
        stats: r.stats,
        undeclared: r.undeclared,
        redundant: r.redundant,
        normalization: verbose ? r.normalization : undefined,
      })),
    }, null, 2))
    return ok || reportOnly ? 0 : 1
  }

  for (const r of results) {
    const head = `${r.name}  (${r.dir})`
    if (r.undeclared.length === 0 && r.redundant.length === 0) {
      io.out(`${head}：声明 ${r.declared} 个，未声明 0，冗余 0`)
      continue
    }
    // 同一个包可能「有的处数在基线里、有的处数是新增的」：分开算，只把基线外那几处算红线。
    const freshPkgs = r.undeclared
      .map((u) => ({ ...u, uses: u.uses.filter((use) => !use.baselined) }))
      .filter((u) => u.uses.length > 0)
      .map((u) => ({ ...u, count: u.uses.length, files: new Set(u.uses.map((x) => x.file)).size }))
    const freshUsesHere = freshPkgs.reduce((n, u) => n + u.count, 0)
    const knownUsesHere = r.undeclared.reduce((n, u) => n + u.uses.filter((use) => use.baselined).length, 0)
    const knownPkgsHere = [...new Set(r.undeclared.filter((u) => u.uses.some((x) => x.baselined)).map((u) => u.package))]
    io.out(`\n${head}：声明 ${r.declared} 个；未声明 ${r.undeclared.length}（基线外 ${freshUsesHere} 处 / 基线内 ${knownUsesHere} 处），冗余 ${r.redundant.length}`)
    for (const u of freshPkgs.slice(0, maxPrint)) {
      io.err(`  ✗ 基线外新增未声明 ${u.package}（${u.count} 处 / ${u.files} 个文件）`)
      for (const use of u.uses.slice(0, 3)) {
        io.err(`      ${use.file}:${use.line}  ${use.kind === 'static' ? 'import' : use.kind} '${use.spec}'${use.config ? '（配置文件）' : ''}`)
      }
      if (u.uses.length > 3) io.err(`      …另 ${u.uses.length - 3} 处`)
    }
    if (freshPkgs.length > maxPrint) io.err(`  …另有 ${freshPkgs.length - maxPrint} 个基线外未声明包（--max-print 调大或看 --json）`)
    if (knownPkgsHere.length > 0) {
      io.out(`  · 基线内未声明（已知存量，owner=${baseline.entries.find((e) => e.package === knownPkgsHere[0])?.owner ?? 'ui-mainline'}，见 ${baseline.file}）：${knownPkgsHere.join(', ')}`)
    }
    const tooling = r.redundant.filter((x) => x.group === 'tooling')
    const platform = r.redundant.filter((x) => x.group === 'platform')
    const unused = r.redundant.filter((x) => x.group === 'unused')
    if (tooling.length > 0) {
      io.out(`  · 冗余（工具链，正常，不必清）：${tooling.map((x) => x.package).join(', ')}`)
    }
    if (platform.length > 0) {
      io.out(`  · 冗余（平台/原生侧消费，JS 不 import 但必须声明）：${platform.map((x) => x.package).join(', ')}`)
    }
    if (unused.length > 0) {
      io.out(`  · 冗余（候选清理，${unused.length} 个）：${unused.map((x) => `${x.package}@${x.field}`).join(', ')}`)
    }
    if (verbose) {
      for (const x of r.redundant) io.out(`      - ${x.package}（${x.field}）：${x.reason}`)
      for (const n of r.normalization.slice(0, 30)) io.out(`      ~ 子路径 ${n.spec} → 根包 ${n.pkg}  @ ${n.file}:${n.line}`)
    }
  }

  io.out(`\ncheck:undeclared-deps 扫描 ${totals.members} 个 workspace 成员 / ${totals.files} 个源码文件 / ${totals.imports} 条 import（外部 ${totals.externalImports} 条按包名比对），用时 ${(totals.elapsedMs / 1000).toFixed(2)}s`)
  if (useBaseline) {
    io.out(`  棘轮基线 ${baseline.file}：条目 ${baseline.entries.length} 条，命中 ${applied.known} 处，过期 ${applied.stale.length} 条`)
  } else {
    io.out('  棘轮基线：未启用（--no-baseline 或 --root 指向别的树）—— 所有未声明依赖都按新增判')
  }
  if (applied.stale.length > 0) {
    io.out(`⚠ 基线过期 ${applied.stale.length} 条（只提示，不改判定）：下面这些条目已经对不上现状，请删掉或下调 count，否则基线会腐化成永久豁免`)
    for (const s of applied.stale) io.out(`    ${s.rule} ${s.package} @ ${s.file}（owner=${s.owner}）：${s.note}`)
  }
  if (!ok) {
    io.err(reportOnly
      ? `check:undeclared-deps REPORT：基线外新增 ${applied.fresh.length} 处未声明依赖（存量 ${applied.known} 处在基线内）—— report 档不改判定只改退出码，exit 0`
      : `check:undeclared-deps FAIL：基线外新增 ${applied.fresh.length} 处未声明依赖（存量 ${applied.known} 处在基线内）（exit 1）`)
  } else {
    io.out(`check:undeclared-deps PASS：基线外无新增未声明依赖（基线内已知存量 ${applied.known} 处；冗余声明 ${totals.redundant} 个，其中工具链 ${totals.redundantTooling} 个）`)
  }
  return ok || reportOnly ? 0 : 1
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = main() } catch (error) { console.error(`check:undeclared-deps 工具故障（exit 2）：${error.stack ?? error}`); process.exitCode = 2 }
}
