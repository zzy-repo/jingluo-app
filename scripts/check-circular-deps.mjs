#!/usr/bin/env node
/**
 * check-circular-deps.mjs —— 循环依赖门禁（Issue #19 第 4 项）。
 *
 * 为什么单独成脚本：`check-module-boundaries.mjs` 里已有的 MOD-CYCLE 只看
 * `src/features/<a> ↔ <b>` 的 **feature 级**图；文件级的环（a.ts → b.ts → a.ts）它能看见的只是
 * 被压平后的模块边，成环的两个文件在同一个 feature 里时完全看不见。而真正让人没法拆模块的
 * 恰恰是文件级的环：一个环里的类型互引会让「先抽哪一个」变成无解问题。
 *
 * 口径：
 *   - 递归解析 import（相对路径 / 别名 @/ ~/ / workspace 包名，`.js` 说明符回退到 `.ts`），
 *     建**文件级**有向图（与边界门禁共用 scripts/lib/import-graph.mjs，不重复实现解析）
 *   - 检测任意长度的环：Tarjan 求强连通分量，再在每个分量里 BFS 出一条**具体的最短环**，
 *     所以输出是可直接读的 `a.ts → b.ts → c.ts → a.ts`，而不是「这几个文件互相可达」
 *   - 分严重度：**跨包/跨模块**的环（环里的文件属于不同模块）优先列出 —— 这种环会把两个模块的
 *     演进焊死，且无法用「模块内部重构」解开；同一模块内的环是模块内部治理问题
 *   - 排除 node_modules / dist / android / ios / .expo / build 等（见 import-graph 的 SKIP_DIRS）
 *   - type-only import 与 `export … from` 同样算边：它们同样要求两文件同步改动
 *
 * 用法：
 *   node scripts/check-circular-deps.mjs [--json] [--top [N]] [--root <dir>] [--max <N>] [--no-stats]
 *     --json   机器可读（CI / 报表用），stdout 只输出一个 JSON
 *     --top N  额外列出被依赖最多的文件（默认 15），用于识别隐性耦合中心
 *     --max N  最多打印 N 个环（默认全部），只影响输出，不影响退出码
 *
 * 退出码：0 无环；1 存在环；2 工具故障。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  buildGraph, findSCCs, cyclePath, cycleScope, topInbound, moduleOf, REPO_ROOT, formatMs,
} from './lib/import-graph.mjs'

/** 严重度：跨模块 > 同模块；同严重度里环越大越先（越大越难拆）。 */
const severity = (c) => (c.scope === 'cross-module' ? 0 : 1)

export const detectCycles = (graph) => {
  const sccs = findSCCs(graph.edges)
  const cycles = sccs.map((comp) => {
    const nodes = cyclePath(graph.edges, comp)
    const steps = []
    for (let i = 0; i < nodes.length - 1; i += 1) {
      const at = graph.edgeAt.get(`${nodes[i]}\u0000${nodes[i + 1]}`)
      steps.push({ from: nodes[i], to: nodes[i + 1], line: at?.line ?? 0, spec: at?.spec ?? '' })
    }
    return {
      scope: cycleScope(comp),
      modules: [...new Set(comp.map(moduleOf))].sort(),
      sccSize: comp.length,
      path: nodes,
      steps,
    }
  })
  return cycles.sort((a, b) => severity(a) - severity(b) || b.sccSize - a.sccSize || a.path.join('>').localeCompare(b.path.join('>')))
}

const fmtCycle = (c) => c.path.map((n) => n).join(' → ')

export const main = (args = process.argv.slice(2), io = { out: console.log, err: console.error }) => {
  const started = performance.now()
  const at = args.indexOf('--root')
  const root = at === -1 ? REPO_ROOT : path.resolve(args[at + 1] ?? '')
  const json = args.includes('--json')
  const maxAt = args.indexOf('--max')
  const maxCycles = maxAt === -1 ? Infinity : Number(args[maxAt + 1] ?? 0)
  const topAt = args.indexOf('--top')
  const wantTop = topAt !== -1
  const topN = wantTop ? Number(args[topAt + 1] ?? 15) || 15 : 15

  let graph
  try {
    graph = buildGraph(root)
  } catch (error) {
    io.err(`check:circular-deps 工具故障（exit 2）：${error.message}`)
    return 2
  }
  if (graph.stats.files === 0) {
    io.err(`check:circular-deps 工具故障（exit 2）：扫描范围为空（root=${root}），空转不等于无环`)
    return 2
  }

  const cycles = detectCycles(graph)
  const ms = performance.now() - started
  const top = wantTop ? topInbound(graph.edges, topN) : []
  const cross = cycles.filter((c) => c.scope === 'cross-module')
  const intra = cycles.filter((c) => c.scope === 'intra-module')

  if (json) {
    io.out(JSON.stringify({
      ok: cycles.length === 0,
      stats: { ...graph.stats, cycles: cycles.length, crossModule: cross.length, intraModule: intra.length, elapsedMs: Math.round(ms) },
      cycles: cycles.slice(0, maxCycles === Infinity ? undefined : maxCycles),
      top: wantTop ? top : undefined,
      unresolvedSamples: graph.unresolvedSamples,
    }, null, 2))
  } else {
    const print = (list, title) => {
      if (list.length === 0) return
      io.err(`\n${title}（${list.length} 个）：`)
      list.slice(0, maxCycles).forEach((c, i) => {
        io.err(`  [${i + 1}] ${fmtCycle(c)}`)
        io.err(`      模块：${c.modules.join(' / ')}；环内文件 ${c.sccSize} 个`)
        for (const s of c.steps) io.err(`      ${s.from}:${s.line}  import '${s.spec}'`)
      })
      if (list.length > maxCycles) io.err(`  …另有 ${list.length - maxCycles} 个未打印（--max 调大或看 --json）`)
    }
    print(cross, '跨包/跨模块的环（严重，优先修）')
    print(intra, '同一模块内的环')
    if (wantTop && top.length > 0) {
      io.out(`\n被依赖最多的文件（隐性耦合中心，前 ${top.length}）：`)
      top.forEach((t, i) => io.out(`  ${String(i + 1).padStart(2)}. ${t.rel}  ← ${t.importers} 个文件（模块 ${t.module}）`))
    }
    if (!args.includes('--no-stats')) {
      io.out(`check:circular-deps 扫描 ${graph.stats.files} 个源码文件 / ${graph.stats.internalEdges} 条仓库内依赖边（外部依赖 ${graph.stats.external} 条跳过），用时 ${formatMs(ms)}`)
      if (graph.stats.unresolved > 0) io.err(`  ⚠ ${graph.stats.unresolved} 条仓库内相对路径解析不到文件（多为 .css/.html 资源；样例见 --json 的 unresolvedSamples）`)
    }
    if (cycles.length > 0) {
      io.err(`\ncheck:circular-deps FAIL：${cycles.length} 个环（跨模块 ${cross.length} / 同模块 ${intra.length}）（exit 1）`)
    } else if (!args.includes('--no-stats')) {
      io.out('check:circular-deps PASS：无环')
    }
  }
  return cycles.length > 0 ? 1 : 0
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = main() } catch (error) { console.error(`check:circular-deps 工具故障（exit 2）：${error.stack ?? error}`); process.exitCode = 2 }
}
