// [layer: unit | 依赖: 无（纯 Node，零浏览器，不发网络请求） | 耗时: <1s] 说明见 tests/README.md
// P2-1 解环守卫：src/services/api ↔ src/i18n ↔ src/services/settings ↔ api/speech 的文件级环不得复发。
//
//   node --test tests/unit/p2-no-cycle-api-i18n.test.mjs
//
// 原环（refactor-deliverables/audit/modules.md §3 D04）：
//   api/client.ts:2 → i18n/index.ts:2 → services/settings.ts:2 → api/speech.ts:2 → api/client.ts
//   以及模块级双向边 i18n/index.ts:1 → api/internalBuild.ts 与 api/client.ts:2 → i18n。
//
// 覆盖：
//   [1] 检测器不是空跑（负向自证）：构造的小图里能找出环，也能放过无环图
//   [2] 解析器不是空跑（负向自证）：能解析 import/export-from/side-effect import，并做 .js→.ts 映射
//   [3] 真实仓库：client / i18n/index / settings / speech 四个文件都不在任何非平凡强连通分量里
//   [4] 真实仓库：src/i18n 下没有任何文件静态依赖 src/services/api（api ↔ i18n 双向边已断）
//   [5] 兼容：旧导出路径（api/speech 的 TtsVoice、api/internalBuild 的 INTERNAL_BUILD）仍在
//
// 限制：只看静态 import / export … from；`import()` 动态导入不计入（i18n 对 diagnostics/collector 的
// 懒加载是有意保留的，见 i18n/index.ts 注释）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync, existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const SRC = path.join(ROOT, 'src')

/** 从源码文本取出静态导入的相对说明符（import … from / export … from / import 'x'） */
export const parseSpecifiers = (text) => {
  const stripped = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
  const out = []
  const fromRe = /(?:^|[\n;])\s*(?:import|export)\s+(?:type\s+)?[^'"\n;]*?\sfrom\s*['"]([^'"]+)['"]/g
  const multiRe = /(?:^|[\n;])\s*(?:import|export)\s+(?:type\s+)?\{[^}]*\}\s*from\s*['"]([^'"]+)['"]/g
  const sideRe = /(?:^|[\n;])\s*import\s*['"]([^'"]+)['"]/g
  for (const re of [fromRe, multiRe, sideRe]) {
    for (const m of stripped.matchAll(re)) out.push(m[1])
  }
  return [...new Set(out)]
}

const walk = (dir, acc = []) => {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name)
    if (statSync(full).isDirectory()) walk(full, acc)
    else if (/\.(ts|tsx)$/.test(name) && !name.endsWith('.d.ts')) acc.push(full)
  }
  return acc
}

const toRel = (file) => path.relative(ROOT, file).split(path.sep).join('/')

/** 相对说明符 → 仓库内文件（.js→.ts/.tsx 映射；目录取 index） */
const resolveSpecifier = (fromFile, spec) => {
  if (!spec.startsWith('.')) return null
  const base = path.resolve(path.dirname(fromFile), spec)
  const candidates = [
    base.replace(/\.js$/, '.ts'),
    base.replace(/\.js$/, '.tsx'),
    `${base}.ts`,
    `${base}.tsx`,
    path.join(base, 'index.ts'),
    path.join(base, 'index.tsx'),
  ]
  const hit = candidates.find((c) => existsSync(c) && statSync(c).isFile())
  return hit ? toRel(hit) : null
}

const buildGraph = () => {
  const graph = new Map()
  for (const file of walk(SRC)) {
    const deps = new Set()
    for (const spec of parseSpecifiers(readFileSync(file, 'utf8'))) {
      const target = resolveSpecifier(file, spec)
      if (target) deps.add(target)
    }
    graph.set(toRel(file), deps)
  }
  return graph
}

/** Tarjan：返回所有「非平凡」强连通分量（≥2 个节点，或带自环的单节点） */
export const cyclicComponents = (graph) => {
  let index = 0
  const stack = []
  const onStack = new Set()
  const idx = new Map()
  const low = new Map()
  const result = []
  const visit = (v) => {
    idx.set(v, index)
    low.set(v, index)
    index += 1
    stack.push(v)
    onStack.add(v)
    for (const w of graph.get(v) ?? []) {
      if (!graph.has(w)) continue
      if (!idx.has(w)) {
        visit(w)
        low.set(v, Math.min(low.get(v), low.get(w)))
      } else if (onStack.has(w)) {
        low.set(v, Math.min(low.get(v), idx.get(w)))
      }
    }
    if (low.get(v) === idx.get(v)) {
      const comp = []
      let w
      do {
        w = stack.pop()
        onStack.delete(w)
        comp.push(w)
      } while (w !== v)
      if (comp.length > 1 || graph.get(v)?.has(v)) result.push(comp.sort())
    }
  }
  for (const v of graph.keys()) if (!idx.has(v)) visit(v)
  return result
}

test('[1] 检测器负向自证：构造的 4 点环能被找出，无环图放行', () => {
  const ring = new Map([
    ['a', new Set(['b'])],
    ['b', new Set(['c'])],
    ['c', new Set(['d'])],
    ['d', new Set(['a'])],
    ['e', new Set(['a'])],
  ])
  assert.deepEqual(cyclicComponents(ring), [['a', 'b', 'c', 'd']])
  const chain = new Map([
    ['a', new Set(['b'])],
    ['b', new Set(['c'])],
    ['c', new Set()],
  ])
  assert.deepEqual(cyclicComponents(chain), [])
  const selfLoop = new Map([['x', new Set(['x'])]])
  assert.deepEqual(cyclicComponents(selfLoop), [['x']])
})

test('[2] 解析器负向自证：能读出各种静态导入写法，忽略注释与动态导入', () => {
  const text = [
    "import { a } from './a.js'",
    "import type { B } from '../b.js'",
    "import { translate, type T } from '../../i18n/index.js'",
    "export { c } from './c.js'",
    "export type { D } from './d.js'",
    "import './side.js'",
    "import {\n  e,\n  f,\n} from './multi.js'",
    "// import { z } from './commented.js'",
    "/* import { y } from './block.js' */",
    "const lazy = () => import('./dynamic.js')",
    "import { Capacitor } from '@capacitor/core'",
  ].join('\n')
  const got = parseSpecifiers(text).sort()
  assert.deepEqual(
    got,
    ['../../i18n/index.js', '../b.js', './a.js', './c.js', './d.js', './multi.js', './side.js', '@capacitor/core'].sort()
  )
})

test('[2b] 解析器对真实文件有效：speech.ts 能解析出对 client.ts 的边（.js→.ts 映射）', () => {
  const graph = buildGraph()
  assert.ok(graph.size > 100, `src 下应有大量 ts/tsx 文件，实际 ${graph.size}`)
  const speechDeps = graph.get('src/services/api/speech.ts')
  assert.ok(speechDeps?.has('src/services/api/client.ts'), 'speech.ts → client.ts 边应被解析到')
  assert.ok(graph.get('src/services/api/client.ts')?.has('src/i18n/index.ts'), 'client.ts → i18n/index.ts 边应被解析到')
})

test('[3] 真实仓库：client / i18n/index / settings / speech 不在任何环里', () => {
  const graph = buildGraph()
  const watched = [
    'src/services/api/client.ts',
    'src/i18n/index.ts',
    'src/services/settings.ts',
    'src/services/api/speech.ts',
  ]
  for (const f of watched) assert.ok(graph.has(f), `${f} 应存在于图中`)
  const comps = cyclicComponents(graph)
  const offenders = comps.filter((comp) => comp.some((f) => watched.includes(f)))
  assert.deepEqual(offenders, [], `这些文件仍处于环中：${JSON.stringify(offenders)}`)
})

test('[4] 真实仓库：src/i18n 不静态依赖 src/services/api（api ↔ i18n 双向边已断）', () => {
  const graph = buildGraph()
  const bad = []
  for (const [file, deps] of graph) {
    if (!file.startsWith('src/i18n/')) continue
    for (const dep of deps) if (dep.startsWith('src/services/api/')) bad.push(`${file} → ${dep}`)
  }
  assert.deepEqual(bad, [])
  // 反向边（api → i18n）是允许的：client.ts 用 translate 生成错误文案
  assert.ok(graph.get('src/services/api/client.ts')?.has('src/i18n/index.ts'))
})

test('[5] 兼容：旧导出路径仍然可用', () => {
  const speech = readFileSync(path.join(SRC, 'services/api/speech.ts'), 'utf8')
  assert.match(speech, /export type \{ TtsVoice \} from '\.\.\/ttsVoice\.js'/)
  const internal = readFileSync(path.join(SRC, 'services/api/internalBuild.ts'), 'utf8')
  assert.match(internal, /export \{ INTERNAL_BUILD \} from '\.\.\/internalBuildFlag\.js'/)
})
