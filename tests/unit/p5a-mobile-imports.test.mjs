// [layer: unit | 依赖: 无（纯 Node + 读文件，不跑 RN/Expo） | 耗时: <1s]
//
// P5-A：移动端「相对 import 归零」切片。
//
// 为什么要有它：`MONO-CROSS-PKG-REL` 的基线从 282 降到 229 是一次**人肉批量替换**的结果 ——
// 换错一个说明符（少了 `/index.ts`、写成 `@jingluo/core` 而少了子路径）不会让门禁变红（门禁只看
// 「相对路径有没有逃出包根」，改坏了的包名照样「不逃出」），只会在真机/打包时才炸。所以这里补三条
// 断言，把「批量替换的结果」钉住：
//   [1] apps/mobile 里**指向 packages/ 的相对 import** 归零。Phase 6 补齐包 exports 之后，冻结清单
//       已经是空表（不是按模式放行的白名单：多一条就红，遗留下一次又出现会被这条直接抓住）；
//   [2] 更硬的零断言：这 10 条的目标子路径，在其包的 `exports` 表里**确实没有**——
//       也就是说「凡是包已经声明的子路径，apps/mobile 一律已改成包名」，真有漏改的立刻红；
//   [3] `DEBT_BASELINE['MONO-CROSS-PKG-REL']` 必须等于门禁 `scan()` 的实测命中数
//       —— 防基线虚高（有人改好了却不降基线，债务台账失真）与虚低（漏登记，门禁空转）。
// 另外两条守「换引用方式」的副作用面：
//   [4] apps/mobile 里每个 `@jingluo/*` 说明符都能被运行期映射解析；tsc 要么有显式 paths，
//       要么可经 workspace:* 依赖解析到拥有该精确 export 的包（禁止依赖或 exports 通配）；
//       两条通道缺一都会造成 ERR_MODULE_NOT_FOUND / TS2307；
//   [5] apps/mobile/package.json 无通配依赖，workspace packages 的 exports 也不使用通配符。
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'

import { ROOT, resolveWorkspacePackage } from '../helpers/dom-env.mjs'
import { DEBT_BASELINE, scan, stripComments } from '../../scripts/check-mono-boundaries.mjs'

const MOBILE = 'apps/mobile'
const toPosix = (p) => p.split(path.sep).join('/')
const IMPORT_SPECIFIER = /\b(?:from|import|require)\s*\(?\s*['"]([^'"]+)['"]/g

const walk = (dir, out) => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'coverage') continue
    const abs = path.join(dir, entry.name)
    if (entry.isDirectory()) walk(abs, out)
    else if (/\.(ts|tsx)$/.test(entry.name)) out.push(abs)
  }
  return out
}

/** apps/mobile 下每个「相对说明符 → 规范化目标（仓库相对 posix）」的实际引用。 */
const mobileRelativeImports = () => {
  const rows = []
  for (const abs of walk(path.join(ROOT, MOBILE), [])) {
    const rel = toPosix(path.relative(ROOT, abs))
    const code = stripComments(readFileSync(abs, 'utf8'))
    IMPORT_SPECIFIER.lastIndex = 0
    let match
    while ((match = IMPORT_SPECIFIER.exec(code)) !== null) {
      const spec = match[1]
      if (!spec.startsWith('.')) continue
      rows.push({ file: rel, spec, target: toPosix(path.normalize(path.join(path.dirname(rel), spec))) })
    }
  }
  return rows
}

/**
 * 冻结清单：目标**已搬进 packages/**、但该包的 `exports` 表还没开放这条子路径（或该目录根本没有
 * package.json）的相对 import。这两类都只能改 `packages/**` 才能收口 —— 不在本切片的写域里，
 * 所以逐条登记、只减不增（**不是**按模式放行的白名单：多一条就红）。
 */
// Phase 6 起这张表是**空的**：原本冻结的 10 条 —— ui-native 的 ./settings（3）、./update（2）、
// ./theme/themePreference（1），以及整包没有 package.json 的 design-tokens（4）—— 已在 Phase 6
// 补齐 exports / 建包时全部改成包名。表留着空跑，闸门仍在（多一条即红）。
const BLOCKED = []

/** 包名 → package.json manifest，包含 workspace dependency 与显式 exports。 */
const workspacePackageManifests = () => {
  const table = new Map()
  const packagesDir = path.join(ROOT, 'packages')
  for (const name of readdirSync(packagesDir, { withFileTypes: true })) {
    if (!name.isDirectory()) continue
    const manifest = path.join(packagesDir, name.name, 'package.json')
    if (!existsSync(manifest)) continue
    table.set(`@jingluo/${name.name}`, JSON.parse(readFileSync(manifest, 'utf8')))
  }
  return table
}

/** 包 exports 表里声明的精确入口目标。 */
const declaredExports = () => {
  const table = new Map()
  for (const [name, manifest] of workspacePackageManifests()) {
    if (manifest.exports !== undefined) table.set(`packages/${name.slice('@jingluo/'.length)}`, Object.values(manifest.exports))
  }
  return table
}

test('[1] apps/mobile 指向 packages/ 的相对 import 归零（白名单为空，多一条即红）', () => {
  const intoPackages = mobileRelativeImports().filter((r) => r.target.startsWith('packages/'))
  const actual = intoPackages.map((r) => `${r.file}\u0000${r.target}`).sort()
  const expected = BLOCKED.map(([file, target]) => `${file}\u0000${target}`).sort()
  assert.deepEqual(
    actual,
    expected,
    'apps/mobile 里指向 packages/ 的相对 import 与冻结清单不一致：多出来的说明符说明目标已被包导出、应改包名；' +
      '少了的请同步收紧 BLOCKED（只减不增）',
  )
  assert.equal(intoPackages.length, 0, '冻结清单条数必须与实测一致（Phase 6 起应为 0）')
})

test('[2] 零断言：凡是包 exports 已声明的子路径，apps/mobile 一律不再用相对 import', () => {
  const declared = declaredExports()
  const offenders = []
  for (const row of mobileRelativeImports()) {
    if (!row.target.startsWith('packages/')) continue
    const [pkgRoot, ...rest] = row.target.split('/')
    const pkg = `${pkgRoot}/${rest[0]}`
    const target = `./${rest.slice(1).join('/')}`
    const values = declared.get(pkg) ?? []
    // 相对 import 写的是 NodeNext 的 `.js`，exports 指向 `.ts`：两侧换成同一口径再比。
    const asTs = target.replace(/\.js$/, '.ts')
    const asIndexTs = target.replace(/\.js$/, '/index.ts')
    if (values.includes(asTs) || values.includes(asIndexTs)) {
      offenders.push(`${row.file} → ${row.target}（${pkg} 已声明该子路径）`)
    }
  }
  assert.deepEqual(offenders, [], '这些相对 import 的目标子路径已在包 exports 里声明，必须改成包名')
})

test('[3] DEBT_BASELINE 与门禁实测一致（防基线虚高 / 虚低）', () => {
  const result = scan(ROOT)
  assert.equal(result.fault, undefined, '门禁扫描不应故障')
  const measured = result.violations.filter((v) => v.rule === 'MONO-CROSS-PKG-REL').length
  assert.equal(
    DEBT_BASELINE['MONO-CROSS-PKG-REL'],
    measured,
    `MONO-CROSS-PKG-REL 基线 ${DEBT_BASELINE['MONO-CROSS-PKG-REL']} 与实测 ${measured} 不一致：` +
      '改好了就把基线下调，漏登记就补，不要留空转的余量',
  )
})

test('[4] apps/mobile 每个 @jingluo/* 说明符由运行期与 tsc resolver 解析', () => {
  const specifiers = new Set()
  for (const abs of walk(path.join(ROOT, MOBILE), [])) {
    const code = stripComments(readFileSync(abs, 'utf8'))
    IMPORT_SPECIFIER.lastIndex = 0
    let match
    while ((match = IMPORT_SPECIFIER.exec(code)) !== null) {
      if (match[1].startsWith('@jingluo/')) specifiers.add(match[1])
    }
  }
  assert.ok(specifiers.size > 0, 'apps/mobile 应当已经在用 @jingluo/* 包名')

  // 通道 ①：`node --test` 侧（tests/helpers/dom-env.mjs:resolveWorkspacePackage）
  const unresolved = [...specifiers].filter((spec) => resolveWorkspacePackage(spec) === null).sort()
  assert.deepEqual(unresolved, [], '这些包名 resolveWorkspacePackage() 解析不到（运行期会 ERR_MODULE_NOT_FOUND）')

  // 通道 ②：tsc 侧（apps/mobile/tsconfig.json 的 paths，含通配）
  const tsconfig = readFileSync(path.join(ROOT, MOBILE, 'tsconfig.json'), 'utf8')
  const keys = [...tsconfig.matchAll(/"(@jingluo\/[^"]+)":\s*\[/g)].map((m) => m[1])
  const pathsCover = (spec) =>
    keys.some((key) => {
      if (key === spec) return true
      const star = key.indexOf('*')
      return star !== -1 && spec.startsWith(key.slice(0, star)) && spec.endsWith(key.slice(star + 1))
    })
  const mobileManifest = JSON.parse(readFileSync(path.join(ROOT, MOBILE, 'package.json'), 'utf8'))
  const manifests = workspacePackageManifests()
  const hasWorkspaceExactExport = (spec) => {
    const parts = spec.split('/')
    const packageName = `${parts[0]}/${parts[1]}`
    const subpath = parts.slice(2).join('/')
    if (!subpath || subpath.includes('*')) return false
    const manifest = manifests.get(packageName)
    if (!manifest || mobileManifest.dependencies?.[packageName] !== 'workspace:*') return false
    const exportKey = `./${subpath}`
    const target = manifest.exports?.[exportKey]
    return !exportKey.includes('*') && typeof target === 'string' && !target.includes('*')
  }
  const uncovered = [...specifiers].filter(
    (spec) => !pathsCover(spec) && !hasWorkspaceExactExport(spec),
  ).sort()
  assert.deepEqual(
    uncovered,
    [],
    '这些包名既无匹配的 tsconfig paths，也无 workspace:* 依赖和精确 package export（tsc 会 TS2307）',
  )
})

test('[5] workspace dependencies 与 exports 不使用通配符', () => {
  const manifest = JSON.parse(readFileSync(path.join(ROOT, MOBILE, 'package.json'), 'utf8'))
  const names = [...Object.keys(manifest.dependencies ?? {}), ...Object.keys(manifest.devDependencies ?? {})]
  assert.deepEqual(names.filter((name) => name.includes('*')), [], 'apps/mobile 不许使用通配包依赖')
  const wildcardExports = []
  for (const [packageName, packageManifest] of workspacePackageManifests()) {
    for (const [key, target] of Object.entries(packageManifest.exports ?? {})) {
      if (key.includes('*') || (typeof target === 'string' && target.includes('*'))) {
        wildcardExports.push(`${packageName}: ${key} -> ${String(target)}`)
      }
    }
  }
  assert.deepEqual(wildcardExports, [], 'workspace package exports 必须是显式精确子路径，不得使用通配符')
})
