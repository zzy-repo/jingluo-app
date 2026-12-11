// `@jingluo/design-tokens` 的**最小 smoke test**（Issue #19 第 2 项）。
//
// 它守的不是「算法对不对」（那是 tests/unit/w8-15-design-tokens-ast.test.mjs 的活：真 CSS 逐条比对），
// 而是**包的导出面**：声明过的入口、子路径、运行时导出、类型导出，缺一个就红 ——
// 这样「包能被具名引用」不是靠 `exports` 写对了就自称成立，而是有断言。
//
// 运行：`node --test exports.test.ts`（本包 `pnpm test`），或仓库根 `pnpm ws:test`。

import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { registerHooks } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const readText = (name: string): string => readFileSync(path.join(HERE, name), 'utf8')

// Node 只剥离类型、不改写说明符：源码里写 `./tokens.js`（TS NodeNext 的硬要求），磁盘上只有 `tokens.ts`。
// 这个 hook 把同目录的 `.js` 说明符落到 `.ts`，口径与 tests/helpers/dom-env.mjs 一致。
// 必须在**动态** import 之前装好：静态 import 会被提升到 hook 之前求值。
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('.') && specifier.endsWith('.js')) {
      const candidate = path.resolve(HERE, `${specifier.slice(0, -3)}.ts`)
      if (existsSync(candidate)) {
        return { url: pathToFileURL(candidate).href, shortCircuit: true }
      }
    }
    return nextResolve(specifier, context)
  },
})

const index = await import('./index.ts')
const tokens = await import('./tokens.ts')
const webVars = await import('./webVars.ts')
const presentation = await import('./presentation.ts')
const palette = await import('./palette.ts')

/** `"."` 入口必须导出的运行时名字（类型导出在运行时不存在，单独用源码文本断言）。 */
const INDEX_RUNTIME_EXPORTS = [
  'DEFAULT_SELECTOR',
  'colorVariables',
  'cssVariableEntries',
  'darkTokens',
  'generateCssVariables',
  'generateWebStylesheet',
  'lightTokens',
  'presentation',
  'presentationColors',
  'sharedVariables',
  'sheetTopGap',
  'darkPalette',
  'lightPalette',
  'paletteByMode',
  'tokensByMode',
].sort()

/** `"."` 入口必须再导出的类型名字。 */
const INDEX_TYPE_EXPORTS = [
  'ControlHeights',
  'CssVariableEntry',
  'DesignTokens',
  'MotionTokens',
  'PaletteColors',
  'RadiusScale',
  'SemanticColors',
  'SpacingScale',
  'TextStyle',
  'ThemeMode',
  'TypographyTokens',
]

/** 每个子路径必须导出的运行时名字。 */
const SUBPATH_RUNTIME_EXPORTS: Record<string, string[]> = {
  './palette': ['darkPalette', 'lightPalette', 'paletteByMode'],
  './tokens': ['darkTokens', 'lightTokens', 'tokensByMode'],
  './webVars': [
    'DEFAULT_SELECTOR',
    'colorVariables',
    'cssVariableEntries',
    'generateCssVariables',
    'generateWebStylesheet',
    'sharedVariables',
  ],
  './presentation': ['presentation', 'presentationColors', 'sheetTopGap'],
}

test('`.` 入口的运行时导出面与声明一致（不多不少）', () => {
  assert.deepEqual(Object.keys(index).sort(), INDEX_RUNTIME_EXPORTS)
})

test('`.` 入口再导出了全部公开类型名', () => {
  const source = readText('index.ts')
  for (const name of INDEX_TYPE_EXPORTS) {
    // 只认 `export type { ... }` / `export { ... }` 里的名字：谁把某一行删了、改名了，这里就红。
    assert.match(
      source,
      new RegExp(`export (?:type )?\\{[^}]*\\b${name}\\b[^}]*\\}`, 's'),
      `index.ts 没有再导出类型 ${name}`,
    )
  }
})

test('子路径模块可独立 import，且每个导出都能从 `.` 取到（`. ⊇ 子路径`）', () => {
  const subpathModules: Record<string, Record<string, unknown>> = {
    './palette': palette,
    './tokens': tokens,
    './webVars': webVars,
    './presentation': presentation,
  }
  for (const [subpath, module] of Object.entries(subpathModules)) {
    assert.deepEqual(
      Object.keys(module).sort(),
      [...(SUBPATH_RUNTIME_EXPORTS[subpath] ?? [])].sort(),
      `${subpath} 的运行时导出面与第 4 个断言里的清单不一致`,
    )
    for (const name of Object.keys(module)) {
      assert.ok(name in index, `${subpath} 导出了 ${name}，但 \`.\` 没有再导出它`)
    }
  }
})

test('package.json 的 exports 子路径覆盖实际文件结构，且每条都指向真实文件', () => {
  const pkg = JSON.parse(readText('package.json')) as {
    exports: Record<string, string | { types?: string; default?: string }>
  }
  assert.deepEqual(
    Object.keys(pkg.exports).filter((key) => key !== './package.json').sort(),
    ['.', './palette', './presentation', './tokens', './webVars'].sort(),
  )
  for (const [subpath, entry] of Object.entries(pkg.exports)) {
    if (subpath === './package.json') {
      continue
    }
    // 两种形态都合法：字符串直指 .ts（types 与实现同一份文件，避免
    // 「包里有类型、没实现」的第二份真源），或 { types, default } 双层。
    if (typeof entry === 'string') {
      assert.ok(existsSync(path.join(HERE, entry)), `exports["${subpath}"] → ${entry} 不存在`)
      continue
    }
    for (const field of ['types', 'default'] as const) {
      const target = entry[field]
      assert.ok(target, `exports["${subpath}"] 缺 ${field}`)
      assert.ok(existsSync(path.join(HERE, target)), `exports["${subpath}"].${field} → ${target} 不存在`)
    }
  }
})

test('行为抽查：两档 token 结构一致，CSS 生成器产出既有变量名', () => {
  assert.deepEqual(Object.keys(tokens.lightTokens).sort(), Object.keys(tokens.darkTokens).sort())
  assert.equal(tokens.tokensByMode.light, tokens.lightTokens)
  assert.equal(tokens.tokensByMode.dark, tokens.darkTokens)

  const stylesheet = webVars.generateWebStylesheet()
  assert.match(stylesheet, /^:root \{/m)
  assert.match(stylesheet, /^body\[data-ds-dark-theme\] \{/m)
  assert.match(stylesheet, /^ {2}--dsw-alias-bg-base: .+;$/m)
  assert.equal(webVars.generateCssVariables(tokens.darkTokens, 'body'), webVars.generateCssVariables(tokens.darkTokens, 'body'))

  // sheetTopGap：不越界（上界 sheetTopMax、下界 sheetTopMin），空高度不返回负数。
  const gap = presentation.sheetTopGap(400, 0)
  assert.ok(gap >= presentation.presentation.sheetTopMin && gap <= presentation.presentation.sheetTopMax, `sheetTopGap(400) = ${gap} 越界`)
  assert.equal(presentation.sheetTopGap(0, 0), 0)
})
