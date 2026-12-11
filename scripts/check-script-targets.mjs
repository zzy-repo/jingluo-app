#!/usr/bin/env node
/**
 * `package.json` 脚本目标自检（#81）。
 *
 * 缺陷形态：`"check:ui-layers": "node scripts/check-ui-layer-boundaries.mjs"` 这条命令先进了 main，
 * 脚本实现（615 行）还停在一个没合并的分支上 —— `pnpm check:ui-layers` 一跑就 `ERR_MODULE_NOT_FOUND`，
 * 而 `package.json` 的命令清单是「门禁齐备」的直接读物，于是「这一类检查已受检」变成不成立的结论。
 *
 * 本脚本只做一件事：把每条 `node <path>` 里的 `<path>` 拿出来，断言文件真的存在。
 * 覆盖根 `package.json` 与各 workspace 包里声明了 `node <path>` 的脚本（`apps/*`、`packages/*`）。
 *
 * 不算目标的情况：
 *   - `node -e` / `node --test` / `node --version` 之类的选项或内联代码；
 *   - 带通配符的路径（`deploy/dl-release/test/*.test.mjs`）：由 vitest/node --test 自己解析，
 *     静态无法判定「这些文件此刻存在」，因此**显式跳过并计数**，不假装覆盖。
 *
 * 退出码：0 全通过 / 1 有脚本目标不存在 / 2 用法或环境错误。
 * 用法：`node scripts/check-script-targets.mjs`
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')

/** 参与扫描的 package.json：根 + apps/* + packages/* */
const packageFiles = [path.join(ROOT, 'package.json')]
for (const group of ['apps', 'packages']) {
  const dir = path.join(ROOT, group)
  if (!fs.existsSync(dir)) continue
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const candidate = path.join(dir, entry.name, 'package.json')
    if (fs.existsSync(candidate)) packageFiles.push(candidate)
  }
}

/** 抽出一条命令里所有 `node <path>` 的目标路径（保持出现顺序、去重） */
const TARGET_RE = /(?:^|[|&;]\s*|\s)node\s+((?!-)[^\s|&;]+)/g

const failures = []
let checked = 0
const skipped = []

for (const file of packageFiles) {
  let pkg
  try {
    pkg = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (error) {
    failures.push({ file, script: '-', target: `package.json 解析失败：${error.message}` })
    continue
  }
  const pkgDir = path.dirname(file)
  for (const [name, command] of Object.entries(pkg.scripts ?? {})) {
    if (typeof command !== 'string') continue
    TARGET_RE.lastIndex = 0
    let hit
    while ((hit = TARGET_RE.exec(command)) !== null) {
      const raw = hit[1].replace(/^['"]|['"]$/g, '')
      if (raw.startsWith('-')) continue // node --test / -e / --version ……
      if (/[*?{}[\]]/.test(raw)) {
        skipped.push(`${path.relative(ROOT, file)}#${name} → ${raw}（通配符，交由运行器解析）`)
        continue
      }
      checked += 1
      const absolute = path.resolve(pkgDir, raw)
      if (fs.existsSync(absolute)) continue
      failures.push({
        file: path.relative(ROOT, file).split(path.sep).join('/'),
        script: name,
        target: raw,
      })
    }
  }
}

if (failures.length > 0) {
  console.error(`[script-targets] ${failures.length} 条脚本指向的文件不存在：`)
  for (const failure of failures) {
    const where = failure.file === '-' ? '' : `${failure.file}#${failure.script}`
    console.error(`  ${where}  →  ${failure.target}`)
  }
  console.error(
    `[script-targets] 已检查 ${checked} 条 node 目标` +
      (skipped.length > 0 ? `；跳过 ${skipped.length} 条通配符目标` : ''),
  )
  process.exit(1)
}

console.log(
  `[script-targets] OK：${checked} 条 node 脚本目标全部存在（扫了 ${packageFiles.length} 个 package.json）` +
    (skipped.length > 0 ? `；跳过 ${skipped.length} 条通配符目标` : ''),
)
