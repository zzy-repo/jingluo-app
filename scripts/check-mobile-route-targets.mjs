#!/usr/bin/env node
/**
 * 移动壳路由目标门禁（#53）。
 *
 * 为什么需要它：`apps/mobile/app.config.ts` 开着 `experiments.typedRoutes: true`，但 typed routes
 * 的声明文件 `.expo/types/router.d.ts` **只有 Metro dev server 启动时才生成**（见
 * `@expo/cli/build/src/start/server/type-generation/startTypescriptTypeGeneration.js`）。
 * CI 检出里既没有 `.expo/`（gitignore）、也没有任何步骤生成它，于是 `apps/mobile/tsconfig.json`
 * 的 `include` 里那条 `.expo/types/**\/*.ts` 恒为空 —— `Href` 退化成 `string`，写错路由**零报错**。
 *
 * 实测（本机，无 `.expo`）：
 *   $ sed -i "s|router.push('/login')|router.push('/logn')|" apps/mobile/app/(main)/wallet.tsx
 *   $ pnpm --filter @jingluo/mobile run typecheck      # exit 0 —— 门禁空转
 * 把 `.expo/types/router.d.ts` 补上后同一条命令 exit 1。也就是说「写错路由会不会红」完全取决于
 * 一个 CI 里不存在的生成物。本脚本用**纯文本扫描**把这条防线补回来：不依赖 expo CLI、不联网、
 * 不生成任何文件，直接拿 `app/` 目录树当唯一真源，校验每个导航目标是否落在真实路由上。
 *
 * 覆盖的调用点：
 *   - `router.push('/x')` / `router.replace(...)` / `router.navigate(...)` / `router.dismissTo(...)`
 *   - 本地导航包装 `go('/x')`（app/index.tsx；#53 复验：包装函数会让上面那类正则看不见字面量）
 *   - `<Link href="/x">`、`<Redirect href="/x">`
 *   - `{ pathname: '/x' }`（对象形态的 Href）
 *   相对路径（`./`、`../`）、外链（`http(s)://`、`mailto:`、`tel:`）与非字面量（变量、函数调用）
 *   一律跳过 —— 静态扫描只能对字面量负责，跳过是**显式**的，不是放过。
 *
 * 退出码：0 全通过 / 1 有路由目标不存在 / 2 用法或环境错误。
 * 用法：`node scripts/check-mobile-route-targets.mjs`（根 package.json 的 `check:mobile-routes`）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')
const APP_DIR = path.join(ROOT, 'apps', 'mobile', 'app')
const SCAN_DIRS = [APP_DIR, path.join(ROOT, 'apps', 'mobile', 'src')]
const SOURCE_EXT = new Set(['.ts', '.tsx'])

if (!fs.existsSync(APP_DIR)) {
  console.error(`[mobile-routes] 找不到路由目录：${path.relative(ROOT, APP_DIR)}`)
  process.exit(2)
}

/** 递归收集源码文件（不跟符号链接，跳过 node_modules / .expo / artifacts 等生成物） */
const SKIP_DIR = new Set(['node_modules', '.expo', 'artifacts', 'dist', '.git'])
const walk = (dir, out = []) => {
  let entries
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (SKIP_DIR.has(entry.name)) continue
      walk(full, out)
    } else if (SOURCE_EXT.has(path.extname(entry.name))) {
      out.push(full)
    }
  }
  return out
}

/**
 * 把 `app/` 下的文件路径折成路由段数组。
 * `app/(main)/settings/account.tsx` → `['(main)', 'settings', 'account']`
 * `app/index.tsx` → `[]`（根路由 `/`）
 * `app/(screen)/preview/[page].tsx` → `['(screen)', 'preview', '[page]']`
 */
const toSegments = (file) => {
  const rel = path
    .relative(APP_DIR, file)
    .split(path.sep)
    .join('/')
    .replace(/\.(tsx|ts)$/, '')
  const parts = rel.split('/')
  const last = parts[parts.length - 1]
  if (last === 'index') parts.pop()
  else parts[parts.length - 1] = last
  return parts
}

/** 路由文件里 `_layout` / `+` 前缀（`+not-found` 等）按 expo 口径处理：`_layout` 不是路由 */
const ROUTES = [] // { segments: string[], display: string }
for (const file of walk(APP_DIR)) {
  const base = path.basename(file).replace(/\.(tsx|ts)$/, '')
  if (base.startsWith('_')) continue // _layout / _sitemap 之类不是可导航目标
  const segments = toSegments(file)
  ROUTES.push({ segments, display: '/' + segments.join('/') })
}

/**
 * 一条路由可以有两个地址形态：分组保留（`/(main)/settings/account`）与分组折叠（`/settings/account`）。
 * 导航目标两种写法都合法，因此两种都收。
 */
const VARIANTS = ROUTES.map((route) => {
  const foldGroups = route.segments.filter((seg) => !/^\(.*\)$/.test(seg))
  const keepAll = route.segments
  return [keepAll, foldGroups]
})

/** `[page]` → 动态段；`[...rest]` / `[[...rest]]` 也是动态段 */
const isDynamic = (segment) => /^\[.*\]$/.test(segment)

/** 目标里的 `${...}` 已经不在了（下面统一折成 `*`），`*` 视作动态段 */
const matches = (targetSegments, routeSegments) => {
  if (targetSegments.length !== routeSegments.length) return false
  for (let i = 0; i < routeSegments.length; i += 1) {
    const target = targetSegments[i]
    const route = routeSegments[i]
    if (isDynamic(route)) continue
    if (target === '*') continue
    if (target !== route) return false
  }
  return true
}

const resolveTarget = (raw) => {
  const cleaned = raw.split('?')[0].split('#')[0].trim()
  if (cleaned === '') return { kind: 'skip', why: 'empty' }
  if (/^(https?:)?\/\//i.test(cleaned)) return { kind: 'skip', why: 'external' }
  if (/^(mailto|tel|sms):/i.test(cleaned)) return { kind: 'skip', why: 'scheme' }
  if (cleaned.startsWith('./') || cleaned.startsWith('../') || cleaned === '.') {
    return { kind: 'skip', why: 'relative' }
  }
  if (!cleaned.startsWith('/')) return { kind: 'skip', why: 'non-absolute' }
  const body = cleaned.replace(/^\//, '')
  const segments = body === '' ? [] : body.split('/')
  // 模板字面量里的 `${...}` 已在抽取阶段折成 `*`，这里只认它
  if (segments.some((seg) => seg.includes('${'))) return { kind: 'skip', why: 'template' }
  const ok = VARIANTS.some((variants) => variants.some((routeSegments) => matches(segments, routeSegments)))
  return ok ? { kind: 'ok' } : { kind: 'missing', target: cleaned }
}

/**
 * 注释里的示例不算调用点（实测踩过一次：`SettingsScreen.tsx` 的 JSDoc 里写着
 * `router.push('/settings/xxx')` 作说明，被误报成死链）。逐行剥离注释：
 * 块注释按行跟踪状态，行注释在引号外才切；`http://` 里的 `//` 不切。
 */
const stripLineComment = (line) => {
  let quote = null
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]
    if (quote !== null) {
      if (ch === '\\') i += 1
      else if (ch === quote) quote = null
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch
      continue
    }
    if (ch === '/' && line[i + 1] === '/') return line.slice(0, i)
  }
  return line
}

const stripComments = (source) => {
  let inBlock = false
  return source.split(/\r?\n/).map((line) => {
    const trimmed = line.trim()
    if (inBlock) {
      if (trimmed.includes('*/')) inBlock = false
      return ''
    }
    if (trimmed.startsWith('/*')) {
      if (!trimmed.includes('*/')) inBlock = true
      return ''
    }
    if (trimmed.startsWith('//') || trimmed.startsWith('*')) return ''
    return stripLineComment(line)
  })
}

const PATTERNS = [
  // router.push('/x') / replace / navigate / dismissTo —— 兼容单双引号与模板字面量
  { re: /\brouter\s*\.\s*(?:push|replace|navigate|dismissTo)\s*\(\s*(['"`])([^'"`]*)\1/g, group: 2 },
  // 本地导航包装 `go('/x')`（apps/mobile/app/index.tsx 的 `const go = (href: Href) => router.push(href)`）：
  // 它把字面量藏在包装函数后面，上面那条 router.* 正则看不到 —— 笔误 `go('/setting')` 本地与 CI 双零报错（#53 复验）。
  // 只认「前面不是标识符 / 点」的裸 `go(`，不误吃 `foo.go(` / `ago(`。
  { re: /(?<![\w$.])go\s*\(\s*(['"`])([^'"`]*)\1/g, group: 2 },
  // <Link href="/x"> / <Redirect href="/x">
  { re: /\bhref\s*=\s*(['"])([^'"]*)\1/g, group: 2 },
  // href={{ pathname: '/x', ... }} 与 { pathname: '/x' }
  { re: /\bpathname\s*:\s*(['"`])([^'"`]*)\1/g, group: 2 },
]

const failures = []
const skipped = { external: 0, relative: 0, 'non-absolute': 0, template: 0, empty: 0, scheme: 0 }
let checked = 0

for (const dir of SCAN_DIRS) {
  for (const file of walk(dir)) {
    const lines = stripComments(fs.readFileSync(file, 'utf8'))
    lines.forEach((line, index) => {
      for (const { re, group } of PATTERNS) {
        re.lastIndex = 0
        let hit
        while ((hit = re.exec(line)) !== null) {
          // 模板字面量：`/preview/${page.id}` → `/preview/*`
          const raw = hit[group].replace(/\$\{[^}]*\}/g, '*')
          const verdict = resolveTarget(raw)
          if (verdict.kind === 'ok') checked += 1
          else if (verdict.kind === 'skip') skipped[verdict.why] += 1
          else {
            checked += 1
            failures.push({
              file: path.relative(ROOT, file).split(path.sep).join('/'),
              line: index + 1,
              target: verdict.target,
            })
          }
        }
      }
    })
  }
}

const skipSummary = Object.entries(skipped)
  .filter(([, count]) => count > 0)
  .map(([why, count]) => `${why}=${count}`)
  .join(' ')

if (failures.length > 0) {
  console.error(`[mobile-routes] ${failures.length} 个导航目标不在 app/ 路由树上：`)
  for (const failure of failures) {
    console.error(`  ${failure.file}:${failure.line}  →  ${failure.target}`)
  }
  console.error(
    `[mobile-routes] 已检查 ${checked} 条字面量目标，路由树 ${ROUTES.length} 条。` +
      (skipSummary ? `（跳过：${skipSummary}）` : ''),
  )
  process.exit(1)
}

console.log(
  `[mobile-routes] OK：${checked} 条字面量导航目标全部落在 app/ 路由树上（路由树 ${ROUTES.length} 条）` +
    (skipSummary ? `；跳过 ${skipSummary}` : ''),
)
