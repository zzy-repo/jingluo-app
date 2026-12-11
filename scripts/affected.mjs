#!/usr/bin/env node
/**
 * affected.mjs —— 增量验证（Issue #19 第 7 项）。
 *
 * 要回答的问题：**这次改了哪些包、它们各自该跑什么**。
 * 现在 monorepo 有两套验证口径：根 `type` / `test`（网页壳）与 `pnpm -r run typecheck|test`
 * （各 workspace 包）。改一个 `packages/design-tokens/tokens.ts` 就要全量跑一遍所有包，
 * 成本随时间线性上涨，于是没人跑 —— 这正是「门禁存在但零触发点」的老问题。
 *
 * 算法（三步，全部复用仓库既有真源，不另立口径）：
 *   1. **变更文件**：`git diff --name-only <base>...HEAD`（默认 base = `origin/main`）
 *      ∪ 工作区未提交改动（`git diff --name-only HEAD`）∪ 未跟踪文件
 *      （`git ls-files --others --exclude-standard`）。
 *      为什么要并入工作区：本地开发时「还没 commit」才是常态，只认 committed 范围会让
 *      `--base HEAD~1` 在你刚改完文件时输出空列表（本仓库第 4 条实测实验就是这种情形）。
 *   2. **文件 → 包**：`apps/<x>/**` → 该成员；`packages/<x>/**` → 该成员；其余（根 `src/`、
 *      `scripts/`、`config/`、`tests/`…）→ `root`（根 package.json = 网页壳 `deepseek-app`）。
 *   3. **反向传播**：用 `scripts/lib/import-graph.mjs` 建的文件级 import 图压缩成包级图
 *      （一条仓库内边 `A 的文件 → B 的文件` 且 A≠B 即 `A 依赖 B`），再沿**反向边**做 BFS：
 *      改了 B ⇒ 所有**依赖 B 的包**（dependents）都 affected，递归到底。
 *      （实验证据：改 `packages/app-config` 后 `apps/mobile` 与 `root` 一起被标记 —— 它们 import 它。）
 *
 * 任务映射：包有 `typecheck` 就跑 `typecheck`、有 `test` 就跑 `test`；
 * 根包没有 `typecheck` 脚本（它叫 `type`：`tsc -p tsconfig.json`），按别名映射，见 TASK_ALIASES。
 *
 * ⚠ 已知环境问题（pnpm 12，别踩第二次）：
 *   本机 `pnpm run <x>` 一律先报
 *     Error: ERR_PNPM_VERIFY_DEPS_BEFORE_RUN
 *       × Your node_modules are out of sync with your lockfile … "pnpm" field in package.json …
 *   这是 pnpm 12 要求把 `pnpm.patchedDependencies` 从 package.json 迁到 pnpm-workspace.yaml 导致的
 *   校验（本仓库两处都写了，但 lockfile 里的 importers 元数据仍是旧形状）。本轮禁止 install，
 *   所以 `--run` 统一带 `--config.verify-deps-before-run=false` 绕过这次**安装前校验**：
 *   它只关掉「跑脚本前先校验依赖树」，不改依赖、不改 lockfile、不影响真正要跑的 tsc/node --test。
 *   实测：不带 flag → ERR_PNPM_VERIFY_DEPS_BEFORE_RUN（exit 1）；带 flag → `$ tsc -p tsconfig.json
 *   --noEmit` 正常执行（exit 0）。`pnpm install` 修好 lockfile 之后可以删掉这个 flag。
 *
 * 用法：
 *   node scripts/affected.mjs [--base <ref>] [--json] [--run] [--root <dir>] [--no-worktree]
 *     --base <ref>   对比基准，默认 origin/main（本地也可 `--base HEAD~1`、`--base <sha>`）
 *     --json         机器可读（stdout 只有一个 JSON）
 *     --run          直接执行各包的验证任务（串行；任一失败 → exit 1）
 *     --no-worktree  只认 committed 范围（默认并入未提交改动）
 *     --root         指向另一棵树（测试夹具）
 *
 * 退出码：0 计算成功（`--run` 时要求全部任务通过）；1 有任务失败；2 工具故障（git/ref 不可用）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import { buildGraph, SKIP_DIRS, REPO_ROOT, toPosix } from './lib/import-graph.mjs'

/** 根成员的标识（不是 workspace 包，但一定会被算进 affected）。 */
export const ROOT_ID = 'root'
/** 根包的脚本别名：它没有 `typecheck`，类型检查叫 `type`。 */
export const TASK_ALIASES = {
  typecheck: ['typecheck', 'type'],
  test: ['test'],
}
/** 不算「源码变更」的路径片段（与 import-graph 的 SKIP_DIRS 同源，另加纯文本产物）。 */
const IGNORE_TOP = new Set(['node_modules', 'dist', 'coverage', '.git'])

const isFile = (p) => { try { return fs.statSync(p).isFile() } catch { return false } }
const isDir = (p) => { try { return fs.statSync(p).isDirectory() } catch { return false } }
const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'))

/** git 包装：失败抛带命令行的错误（由 main 统一转成 exit 2）。 */
const git = (args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })

/** 成员清单：workspace（apps/* + packages/*）+ 根。 */
export const collectMembers = (root = REPO_ROOT) => {
  const members = []
  for (const group of ['apps', 'packages']) {
    const dir = path.join(root, group)
    if (!isDir(dir)) continue
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || SKIP_DIRS.has(entry.name)) continue
      const pkgFile = path.join(dir, entry.name, 'package.json')
      if (!isFile(pkgFile)) continue
      let pkg
      try { pkg = readJson(pkgFile) } catch { continue }
      members.push({
        id: toPosix(`${group}/${entry.name}`),
        dir: toPosix(`${group}/${entry.name}`),
        name: typeof pkg.name === 'string' && pkg.name ? pkg.name : `${group}/${entry.name}`,
        scripts: pkg.scripts ?? {},
        isRoot: false,
      })
    }
  }
  const rootPkg = isFile(path.join(root, 'package.json')) ? readJson(path.join(root, 'package.json')) : {}
  members.push({
    id: ROOT_ID,
    dir: '.',
    name: typeof rootPkg.name === 'string' && rootPkg.name ? rootPkg.name : ROOT_ID,
    scripts: rootPkg.scripts ?? {},
    isRoot: true,
  })
  return members
}

/** 仓库相对路径 → 成员 id。不在任何成员目录下的（src/、scripts/、config/…）归根。 */
export const memberOfFile = (rel, members) => {
  for (const m of members) {
    if (m.isRoot) continue
    if (rel === m.dir || rel.startsWith(`${m.dir}/`)) return m.id
  }
  return ROOT_ID
}

/** 该成员该跑什么：按 TASK_ALIASES 在 package.json scripts 里找第一个存在的别名。 */
export const tasksFor = (member) => {
  const out = []
  for (const [task, aliases] of Object.entries(TASK_ALIASES)) {
    const script = aliases.find((a) => typeof member.scripts[a] === 'string')
    if (script) out.push({ task, script, command: member.isRoot ? `pnpm run ${script}` : `pnpm -r --filter ${member.name} run ${script}` })
  }
  return out
}

/** 取变更文件（committed ∪ worktree ∪ untracked），已按 SKIP 目录过滤。 */
export const changedFiles = (root, base, { includeWorktree = true } = {}) => {
  const run = (args) => git(args, root).split('\n').map((s) => s.trim()).filter(Boolean)
  const committed = run(['diff', '--name-only', `${base}...HEAD`])
  const worktree = includeWorktree ? run(['diff', '--name-only', 'HEAD']).filter((f) => !committed.includes(f)) : []
  const untracked = includeWorktree ? run(['ls-files', '--others', '--exclude-standard']) : []
  const skip = (rel) => rel.split('/').some((seg) => IGNORE_TOP.has(seg))
  const all = [...new Set([...committed, ...worktree, ...untracked])].filter((rel) => !skip(rel))
  return { committed, worktree, untracked, all }
}

/**
 * 包级依赖图（从文件级图压缩）+ 反向边。
 * 返回 { depends: Map<id, Set<id>>, dependents: Map<id, Set<id>>, edges: [{from,to,file,line,spec}] }
 */
export const packageGraph = (graph, members) => {
  const depends = new Map()
  const dependents = new Map()
  const edges = []
  for (const file of graph.files) {
    const from = memberOfFile(file.rel, members)
    for (const imp of file.imports) {
      if (imp.resolution !== 'internal' || !imp.target) continue
      const to = memberOfFile(imp.target, members)
      if (to === from) continue
      if (!depends.has(from)) depends.set(from, new Set())
      if (!dependents.has(to)) dependents.set(to, new Set())
      depends.get(from).add(to)
      dependents.get(to).add(from)
      edges.push({ from, to, file: file.rel, line: imp.line, spec: imp.spec })
    }
  }
  return { depends, dependents, edges }
}

/** affected 计算：直接变更 ∪ 反向传播（依赖它的包，递归）。 */
export const computeAffected = ({ changed, members, dependents }) => {
  const byId = new Map(members.map((m) => [m.id, m]))
  const direct = new Map()
  for (const rel of changed.all) {
    const id = memberOfFile(rel, members)
    if (!direct.has(id)) direct.set(id, [])
    direct.get(id).push(rel)
  }
  const affected = new Map()
  for (const [id, files] of direct) {
    affected.set(id, { id, reason: '直接变更', via: [], files: files.sort() })
  }
  // BFS：沿反向边（A 依赖 B ⇒ B 变更要标记 A）
  const queue = [...affected.keys()]
  const seen = new Set(queue)
  while (queue.length > 0) {
    const current = queue.shift()
    for (const dependent of [...(dependents.get(current) ?? [])].sort()) {
      if (seen.has(dependent)) continue
      seen.add(dependent)
      const upstream = affected.get(current)
      affected.set(dependent, {
        id: dependent,
        reason: `依赖 ${current}（传播）`,
        via: [...(upstream?.via ?? []), current].slice(-4),
        files: [],
      })
      queue.push(dependent)
    }
  }
  const rows = [...affected.values()]
    .map((a) => {
      const member = byId.get(a.id)
      return {
        ...a,
        name: member?.name ?? a.id,
        dir: member?.dir ?? a.id,
        fileCount: a.files.length,
        tasks: member ? tasksFor(member) : [],
      }
    })
    .sort((a, b) => (a.id === ROOT_ID ? 1 : b.id === ROOT_ID ? -1 : b.id.localeCompare(a.id)))
  return { rows, directCount: direct.size }
}

/** 定位 pnpm CLI：corepack 的 pnpm.js（本机实测路径就是这样）→ 仓库内 pnpm → PATH 上的 pnpm。 */
export const resolvePnpm = (root = REPO_ROOT) => {
  if (process.env.PNPM_CLI && isFile(process.env.PNPM_CLI)) return { cmd: process.execPath, pre: [process.env.PNPM_CLI], label: process.env.PNPM_CLI }
  const candidates = [
    path.join(path.dirname(process.execPath), 'node_modules', 'corepack', 'dist', 'pnpm.js'),
    path.join(root, 'node_modules', 'pnpm', 'bin', 'pnpm.cjs'),
  ]
  for (const c of candidates) if (isFile(c)) return { cmd: process.execPath, pre: [c], label: c }
  return { cmd: 'pnpm', pre: [], label: 'pnpm (PATH)' }
}

const fmt = (rows, out) => {
  out('包'.padEnd(26) + '任务'.padEnd(22) + '原因')
  out('─'.repeat(78))
  for (const r of rows) {
    const tasks = r.tasks.length > 0 ? r.tasks.map((t) => t.script).join(', ') : '（无 typecheck/test 脚本）'
    out(`${r.name.padEnd(24)}  ${tasks.padEnd(20)}  ${r.reason}${r.fileCount ? `（${r.fileCount} 个文件）` : ''}`)
  }
}

export const main = (args = process.argv.slice(2), io = { out: console.log, err: console.error }) => {
  const started = performance.now()
  const at = (name) => { const i = args.indexOf(name); return i === -1 ? null : (args[i + 1] ?? null) }
  const rootAt = at('--root')
  const root = rootAt ? path.resolve(rootAt) : REPO_ROOT
  const base = at('--base') ?? 'origin/main'
  const json = args.includes('--json')
  const run = args.includes('--run')
  const includeWorktree = !args.includes('--no-worktree')

  let changed
  let baseSha
  try {
    baseSha = git(['rev-parse', '--short', base], root).trim()
    changed = changedFiles(root, base, { includeWorktree })
  } catch (error) {
    io.err(`affected 工具故障（exit 2）：无法读取 git 变更（base=${base}）：${(error.stderr ?? error.message ?? '').toString().trim()}`)
    io.err('  提示：确认该 ref 存在（git rev-parse --verify <ref>），或用 --base HEAD~1 / --base <sha>')
    return 2
  }

  let members
  let graph
  try {
    members = collectMembers(root)
    graph = buildGraph(root)
  } catch (error) {
    io.err(`affected 工具故障（exit 2）：${error.stack ?? error}`)
    return 2
  }
  if (members.length <= 1) {
    io.err(`affected 工具故障（exit 2）：没有找到任何 workspace 成员（root=${root}）`)
    return 2
  }

  const pkgGraph = packageGraph(graph, members)
  const { rows, directCount } = computeAffected({ changed, members, dependents: pkgGraph.dependents })

  if (run) {
    const pnpm = resolvePnpm(root)
    const results = []
    for (const row of rows) {
      for (const task of row.tasks) {
        // 已知问题：pnpm 12 的 VERIFY_DEPS_BEFORE_RUN。见文件头「⚠ 已知环境问题」。
        const argv = [...pnpm.pre, '--config.verify-deps-before-run=false']
        if (row.id === ROOT_ID) argv.push('run', task.script)
        else argv.push('-r', '--filter', row.name, 'run', task.script)
        io.out(`\n▶ ${row.name}  ${task.script}  （${pnpm.label} ${argv.slice(pnpm.pre.length + 1).join(' ')}）`)
        const startedAt = performance.now()
        try {
          execFileSync(pnpm.cmd, argv, { cwd: root, stdio: 'inherit', env: process.env })
          results.push({ member: row.name, task: task.script, status: 'passed', ms: Math.round(performance.now() - startedAt) })
        } catch (error) {
          results.push({ member: row.name, task: task.script, status: 'failed', code: error.status ?? null, ms: Math.round(performance.now() - startedAt) })
        }
      }
    }
    const failed = results.filter((r) => r.status === 'failed')
    if (json) {
      io.out(JSON.stringify({ base, baseSha, ok: failed.length === 0, results }, null, 2))
    } else {
      io.out('')
      for (const r of results) io.out(`  ${r.status === 'passed' ? '✓' : '✗'} ${r.member}  ${r.task}  ${r.ms}ms${r.code != null ? ` (exit ${r.code})` : ''}`)
    }
    return failed.length === 0 ? 0 : 1
  }

  if (json) {
    io.out(JSON.stringify({
      ok: true,
      base,
      baseSha,
      changed: {
        total: changed.all.length,
        committed: changed.committed.length,
        worktree: changed.worktree.length,
        untracked: changed.untracked.length,
        files: changed.all,
      },
      packages: {
        directCount,
        total: rows.length,
        packageEdges: pkgGraph.edges.length,
      },
      affected: rows.map((r) => ({
        id: r.id,
        name: r.name,
        dir: r.dir,
        reason: r.reason,
        via: r.via,
        files: r.files,
        fileCount: r.fileCount,
        tasks: r.tasks.map((t) => ({ task: t.task, script: t.script, command: t.command })),
      })),
      elapsedMs: Math.round(performance.now() - started),
    }, null, 2))
    return 0
  }

  io.out(`base: ${base} (${baseSha})`)
  io.out(`变更文件 ${changed.all.length} 个（committed ${changed.committed.length} / 工作区 ${changed.worktree.length} / 未跟踪 ${changed.untracked.length}）`)
  const directRows = rows.filter((r) => r.fileCount > 0)
  io.out(`直接变更的包（${directCount}）：${directRows.map((r) => `${r.name}[${r.fileCount}]`).join(', ') || '（无）'}`)
  io.out(`包级依赖边 ${pkgGraph.edges.length} 条（${[...new Set(pkgGraph.edges.map((e) => `${e.from}→${e.to}`))].slice(0, 8).join(', ')}${pkgGraph.edges.length > 8 ? ' …' : ''}）`)
  io.out(`\nAffected（${rows.length}）：`)
  fmt(rows, io.out)
  if (rows.some((r) => r.tasks.length === 0)) {
    io.out('\n注：没有 typecheck/test 脚本的包只标记 affected、没有任务可跑（补脚本后自动纳入，不用改本脚本）。')
  }
  if (changed.all.length === 0) io.out(`\n无变更（base=${base} 与工作区一致）`)
  io.out(`\naffected 用时 ${((performance.now() - started) / 1000).toFixed(2)}s`)
  return 0
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = main() } catch (error) { console.error(`affected 工具故障（exit 2）：${error.stack ?? error}`); process.exitCode = 2 }
}
