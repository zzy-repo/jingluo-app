#!/usr/bin/env node
// [layer: gate | 依赖: 无 | 耗时: <2s]
//
// 移动壳跨层 import 棘轮门禁（P0）
//
//   node scripts/check-mobile-imports.mjs                    # 与基线比对，超出即红
//   node scripts/check-mobile-imports.mjs --report           # 只打表，不判定（写报告用）
//   node scripts/check-mobile-imports.mjs --write-baseline   # 重写基线（人工确认后才可执行）
//
// 为什么需要它：仓库现有门禁对 `apps/mobile` 的覆盖是空的 ——
//   · `check-architecture.mjs` 的 `CONFIG.srcDir` 是 `src`；
//   · `check-module-boundaries.mjs` 只扫 `src/features`；
//   · `check-circular-deps.mjs` 只查 `src/**`；
//   · `tsc -p tsconfig.json` 的 include 只有 `src` + `rspack.config.ts`。
// 于是 `apps/mobile` 反向穿透到旧 `src/` 的 import 没有任何判据，解耦进度无法自证、也无法防止倒退。
//
// 口径（与 docs/gate-baseline-snapshot-20261202.md 完全一致）：
//   · 扫描 apps/mobile 下 .ts/.tsx/.js/.mjs/.jsx（跳过 node_modules/dist/.expo/coverage/android/ios）；
//   · 取每条**相对** import 说明符，按真实路径解析（`.js`→`.ts/.tsx` 回退、目录→`index.*`）；
//   · 只统计解析结果落在根 `src/` 的边 —— 解析回 apps/mobile 自身的相对 import 不算跨层；
//   · `深引` = 目标文件不是 `index.*`（即绕过桶直接抓内部实现）。
//
// 退出码：0 通过 / 1 超出配额（棘轮被顶破）/ 2 扫描自身不可信（不能拿它当证据）
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')
const APP_DIR = path.join(ROOT, 'apps', 'mobile')
const BASELINE_FILE = path.join(HERE, 'mobile-imports-baseline.json')
const SOURCE_EXT = ['.ts', '.tsx', '.js', '.mjs', '.jsx']
const SKIP_DIRS = new Set(['node_modules', 'dist', '.expo', '.git', 'coverage', 'android', 'ios'])

/**
 * 配额作用域 = 四个切片的文件所有权。顺序有意义：
 * `shell/adapters` 必须先于 `shell` 匹配，`routes` 先于兜底。
 */
const SCOPES = [
  { id: 'routes', prefix: 'apps/mobile/app/', exclude: ['apps/mobile/app/_layout.tsx'] },
  { id: 'presentation', prefix: 'apps/mobile/src/presentation/' },
  { id: 'shell-adapters', prefix: 'apps/mobile/src/shell/adapters/' },
  { id: 'shell-core', prefix: 'apps/mobile/src/shell/' },
  { id: 'bootstrap', prefix: 'apps/mobile/src/bootstrap/' },
  { id: 'dev', prefix: 'apps/mobile/src/dev/' },
  { id: 'other', prefix: '' },
]

const IMPORT_RE =
  /(?:^|[\s;{(])(?:import\s+(?:[^'"]*?\sfrom\s+)?|export\s+[^'"]*?\sfrom\s+|require\s*\(\s*|import\s*\(\s*)['"]([^'"]+)['"]/gm

const fail = (message) => {
  console.error(`check-mobile-imports：扫描不可信 —— ${message}`)
  process.exit(2)
}

const toPosix = (value) => value.split(path.sep).join('/')

const walk = (dir, out = []) => {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch (error) {
    fail(`无法读取目录 ${dir}（${error.message}）`)
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(full, out)
    } else if (SOURCE_EXT.includes(path.extname(entry.name))) {
      out.push(full)
    }
  }
  return out
}

/** 把相对说明符解析成仓库内真实文件；解析不到返回 null（外部包 / 路径别名） */
const resolveSpecifier = (importerAbs, specifier) => {
  if (!specifier.startsWith('.')) return null
  const base = path.resolve(path.dirname(importerAbs), specifier)
  const candidates = []
  const push = (value) => {
    if (!candidates.includes(value)) candidates.push(value)
  }
  push(base)
  if (base.endsWith('.js')) {
    push(`${base.slice(0, -3)}.ts`)
    push(`${base.slice(0, -3)}.tsx`)
  }
  for (const ext of SOURCE_EXT) push(`${base}${ext}`)
  for (const ext of SOURCE_EXT) push(path.join(base, `index${ext}`))
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue
    try {
      if (statSync(candidate).isFile()) return candidate
    } catch {
      continue
    }
  }
  return null
}

const scopeOf = (relPath) => {
  for (const scope of SCOPES) {
    if (scope.exclude && scope.exclude.includes(relPath)) continue
    if (scope.prefix === '' || relPath.startsWith(scope.prefix)) return scope.id
  }
  return 'other'
}

const collect = () => {
  if (!existsSync(APP_DIR)) fail(`找不到 ${APP_DIR}`)
  const files = walk(APP_DIR)
  if (files.length < 100) fail(`只扫到 ${files.length} 个文件，明显不对（期望 200+）`)

  const scopes = new Map(
    SCOPES.map((scope) => [scope.id, { edges: 0, deep: 0, importers: new Set() }]),
  )
  const edges = []
  let unresolved = 0

  for (const absFile of files) {
    const relFile = toPosix(path.relative(ROOT, absFile))
    const scope = scopeOf(relFile)
    const source = readFileSync(absFile, 'utf8')
    IMPORT_RE.lastIndex = 0
    let match = IMPORT_RE.exec(source)
    while (match !== null) {
      const specifier = match[1]
      if (specifier.startsWith('.')) {
        const resolved = resolveSpecifier(absFile, specifier)
        if (resolved === null) {
          unresolved += 1
        } else {
          const relTarget = toPosix(path.relative(ROOT, resolved))
          if (relTarget.startsWith('src/')) {
            const deep = !path.basename(relTarget).startsWith('index.')
            edges.push({ from: relFile, to: relTarget, deep, scope })
            const bucket = scopes.get(scope)
            bucket.edges += 1
            if (deep) bucket.deep += 1
            bucket.importers.add(relFile)
          }
        }
      }
      match = IMPORT_RE.exec(source)
    }
  }

  if (unresolved > edges.length) {
    fail(`未解析的相对 import 比跨层边还多（${unresolved} vs ${edges.length}），解析器可能失配`)
  }

  const totals = {
    files: files.length,
    edges: edges.length,
    deep: edges.filter((edge) => edge.deep).length,
    importers: new Set(edges.map((edge) => edge.from)).size,
    targets: new Set(edges.map((edge) => edge.to)).size,
  }
  const scopeTotals = {}
  for (const [id, bucket] of scopes) {
    scopeTotals[id] = { edges: bucket.edges, deep: bucket.deep, importers: bucket.importers.size }
  }
  return { totals, scopes: scopeTotals, unresolved }
}

const main = () => {
  const args = process.argv.slice(2)
  const writeBaseline = args.includes('--write-baseline')
  const reportOnly = args.includes('--report')
  const { totals, scopes, unresolved } = collect()

  if (writeBaseline) {
    const payload = {
      $comment:
        'apps/mobile → 根 src 跨层 import 棘轮基线。只允许下降；新增跨层 import 必须同时删掉等量既有条目。',
      baselineRef: 'origin/main，实测口径见 docs/gate-baseline-snapshot-20261202.md',
      totals,
      scopes,
    }
    writeFileSync(BASELINE_FILE, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
    console.log(`已写入基线：${toPosix(path.relative(ROOT, BASELINE_FILE))}`)
    console.log(
      `  跨层边 ${totals.edges} / 深引 ${totals.deep} / 方 ${totals.importers} / 目标 ${totals.targets}`,
    )
    return
  }

  if (!existsSync(BASELINE_FILE)) fail(`缺少基线文件 ${toPosix(path.relative(ROOT, BASELINE_FILE))}`)
  const baseline = JSON.parse(readFileSync(BASELINE_FILE, 'utf8'))
  const regressions = []
  const rows = []

  const compareTotal = (label, now, was) => {
    const delta = now - was
    rows.push(`  ${label.padEnd(14)} ${String(was).padStart(5)} → ${String(now).padStart(5)}  (${delta >= 0 ? '+' : ''}${delta})`)
    if (delta > 0) regressions.push(`${label} 从 ${was} 涨到 ${now}`)
  }

  console.log(`check-mobile-imports：扫描 ${totals.files} 个文件 / 未解析相对 import ${unresolved} 条`)
  console.log('总量（基线 → 现在）：')
  if (reportOnly) {
    rows.push(`  ${'跨层边'.padEnd(14)} ${String(totals.edges).padStart(5)}`)
    rows.push(`  ${'深引边'.padEnd(14)} ${String(totals.deep).padStart(5)}`)
    rows.push(`  ${'import 方'.padEnd(14)} ${String(totals.importers).padStart(5)}`)
    rows.push(`  ${'被引根文件'.padEnd(14)} ${String(totals.targets).padStart(5)}`)
  } else {
    compareTotal('跨层边', totals.edges, baseline.totals.edges)
    compareTotal('深引边', totals.deep, baseline.totals.deep)
    compareTotal('import 方', totals.importers, baseline.totals.importers)
    compareTotal('被引根文件', totals.targets, baseline.totals.targets)
  }
  rows.forEach((row) => console.log(row))

  console.log('按配额作用域（边 / 深引）：')
  for (const scope of SCOPES) {
    const now = scopes[scope.id] ?? { edges: 0, deep: 0 }
    const was = baseline.scopes?.[scope.id] ?? { edges: 0, deep: 0 }
    console.log(
      `  ${scope.id.padEnd(15)} ${String(was.edges).padStart(4)}→${String(now.edges).padStart(4)}`
        + `   深 ${String(was.deep).padStart(4)}→${String(now.deep).padStart(4)}`,
    )
    if (!reportOnly) {
      if (now.edges > was.edges) regressions.push(`${scope.id} 跨层边 ${was.edges}→${now.edges}`)
      if (now.deep > was.deep) regressions.push(`${scope.id} 深引 ${was.deep}→${now.deep}`)
    }
  }

  if (reportOnly) {
    console.log('\n（--report：只打表，不判定）')
    return
  }
  if (regressions.length > 0) {
    console.error('\ncheck-mobile-imports：跨层耦合倒退')
    regressions.forEach((item) => console.error(`  · ${item}`))
    console.error('新增跨层 import 必须在同一改动里删掉等量既有条目。')
    process.exit(1)
  }
  console.log('\ncheck-mobile-imports：通过（只减不增）')
}

main()
