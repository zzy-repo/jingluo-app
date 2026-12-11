// `@jingluo/build-config` 的**独立验证**（Issue #19 验收项 1 / 3 / 4）。
//
// 本包只有配置、没有代码，所以「测试」验的是**配置本身能不能用**：
//
//   1. 导出的两个 tsconfig 预设是合法 JSONC，且 `tsconfig/package.json → ./base.json` 的 extends
//      链路能解析到真实文件（预设写错 / 断链当场红）；
//   2. 本包的 `tsconfig.check.json`（`pnpm typecheck` 的靶子）extends 的正是导出面里的那个预设，
//      且它的 include 指向真实文件 —— 否则「`tsc -p` 退出码 0」可能什么都没编译；
//   3. `oxlint.json` 合法，且规则集与根 `.oxlintrc.json` **逐条等价**（101 == 101）；
//   4. `exports` 三条都指向包内真实文件、不含内部实现路径（禁 deep import）。
//
// 运行：`node --test`（本包 `pnpm test`）。

import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
/** 仓库根（packages/build-config/ → ../..） */
const ROOT = path.resolve(HERE, '../..')

const readText = (relativePath) => readFileSync(path.join(HERE, relativePath), 'utf8')

/**
 * 本仓的 tsconfig / oxlintrc 都是 JSONC（整行 `//` 注释）。
 * 只剥「行首（允许前导空白）的 `//` 注释」与块注释 —— 文件里的 `https://` 这类行内内容不受影响。
 */
const parseJsonc = (text) => JSON.parse(text.replace(/^\s*\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, ''))

/** 导出面里声明的那三条子路径（多一条少一条都要在测试里显式改，不给「顺手加一个」留缝）。 */
const EXPORT_SUBPATHS = ['./oxlint.json', './tsconfig/base.json', './tsconfig/package.json']

/** 根 `.oxlintrc.json` 的规则条数（上次实测 101；共享副本必须与它严格相等）。 */
const ROOT_LINT_RULE_COUNT = 101

test('tsconfig/base.json 与 tsconfig/package.json 都是合法 JSONC，且 base 不带 include/files/exclude', () => {
  const base = parseJsonc(readText('tsconfig/base.json'))
  const preset = parseJsonc(readText('tsconfig/package.json'))

  // base：全仓共享 compilerOptions，逐条对齐根 tsconfig.json（Issue #19 第 1 项：按现有实际配置对齐）。
  assert.equal(typeof base.compilerOptions, 'object')
  assert.equal(base.compilerOptions.strict, true)
  assert.equal(base.compilerOptions.module, 'NodeNext')
  assert.equal(base.compilerOptions.moduleResolution, 'NodeNext')
  assert.equal(base.compilerOptions.target, 'ESNext')
  assert.equal(base.compilerOptions.noEmit, true)
  for (const key of ['include', 'exclude', 'files', 'extends', 'references']) {
    assert.ok(!(key in base), `base.json 不许带 ${key}：它会打断继承方的口径（见 base.json 头注释）`)
  }

  // package 预设：在 base 之上只固定产物形态（源码包 → noEmit，且不落 declaration / composite）。
  assert.equal(preset.extends, './base.json')
  assert.equal(preset.compilerOptions.noEmit, true)
  for (const key of ['declaration', 'declarationMap', 'sourceMap', 'composite', 'incremental']) {
    assert.equal(preset.compilerOptions[key], false, `package.json 预设必须把 ${key} 关掉`)
  }
})

test('extends 链路可解析：tsconfig/package.json → ./base.json 指向包内真实文件，链长 2 且无环', () => {
  const chain = []
  const visited = new Set()
  let current = path.join(HERE, 'tsconfig/package.json')

  while (current) {
    const key = current.toLowerCase()
    assert.ok(!visited.has(key), `extends 出现环：${current}`)
    visited.add(key)

    assert.ok(existsSync(current), `extends 目标不存在：${current}`)
    const config = parseJsonc(readFileSync(current, 'utf8'))
    chain.push(path.relative(HERE, current).replace(/\\/g, '/'))

    const next = config.extends
    if (next === undefined) {
      current = undefined
      break
    }
    // 本包只走相对路径（包名写法需要 workspace 链接，本轮禁止 install）。
    assert.ok(next.startsWith('.'), `extends 必须是相对路径（实际：${next}）`)
    current = path.resolve(path.dirname(current), next)
  }

  assert.deepEqual(chain, ['tsconfig/package.json', 'tsconfig/base.json'])
})

test('tsconfig.check.json（`pnpm typecheck` 的靶子）extends 导出面里的预设，且 include 指向真实文件', () => {
  const check = parseJsonc(readText('tsconfig.check.json'))

  assert.equal(check.extends, './tsconfig/package.json')
  assert.ok(!('compilerOptions' in check), '不要覆盖预设的 compilerOptions：要验的就是预设的原样内容')

  assert.ok(Array.isArray(check.include) && check.include.length > 0, 'include 必须非空，否则 tsc 什么都不编译')
  for (const pattern of check.include) {
    assert.ok(existsSync(path.join(HERE, pattern)), `tsconfig.check.json 的 include 目标不存在：${pattern}`)
  }

  const pkg = JSON.parse(readText('package.json'))
  assert.equal(pkg.scripts.typecheck, 'tsc -p tsconfig.check.json --noEmit')
  assert.equal(pkg.scripts.test, 'node --test')
})

test('exports 收口：三条子路径各指向包内真实文件，且不含内部实现', () => {
  const pkg = JSON.parse(readText('package.json'))

  assert.deepEqual(
    Object.keys(pkg.exports).sort(),
    [...EXPORT_SUBPATHS].sort(),
    '导出面就这三条：两个 tsconfig 预设 + oxlint.json',
  )
  assert.ok(!('.' in pkg.exports), '本包没有 JS 入口，不许开 `.`')

  for (const [subpath, target] of Object.entries(pkg.exports)) {
    assert.equal(typeof target, 'string', `exports["${subpath}"] 必须是字符串路径`)
    assert.ok(existsSync(path.join(HERE, target)), `exports["${subpath}"] → ${target} 不存在`)
    assert.ok(!target.startsWith('./src/'), `exports["${subpath}"] 指向了内部实现目录 src/`)
  }

  // 反向断言：包内没有运行时代码。唯一的 .ts 是 typecheck 的探针，不属于导出面。
  assert.ok(existsSync(path.join(HERE, 'verify/minimal.ts')), 'typecheck 探针文件必须在')
  assert.ok(!EXPORT_SUBPATHS.some((subpath) => subpath.includes('verify')), '探针文件不许进 exports')
})

test('oxlint.json 合法，规则集与根 .oxlintrc.json 完全一致（101 === 101）', () => {
  const rootLint = parseJsonc(readFileSync(path.join(ROOT, '.oxlintrc.json'), 'utf8'))
  const sharedLint = parseJsonc(readText('oxlint.json'))

  // 条数：先说清「复制了多少」，再逐键比对。
  assert.equal(Object.keys(rootLint.rules).length, ROOT_LINT_RULE_COUNT)
  assert.equal(Object.keys(sharedLint.rules).length, ROOT_LINT_RULE_COUNT)

  assert.deepEqual(Object.keys(sharedLint.rules).sort(), Object.keys(rootLint.rules).sort(), '规则名集合必须一致')
  assert.deepEqual(sharedLint.rules, rootLint.rules, '规则取值（error / off / 选项）必须逐条一致，不许加减严')

  // plugins / categories / env 是「全仓口径」，同样必须等价。
  assert.deepEqual(sharedLint.plugins, rootLint.plugins)
  assert.deepEqual(sharedLint.categories, rootLint.categories)
  assert.deepEqual(sharedLint.env, rootLint.env)

  // 故意没搬的两项（见 oxlint.json 头注释）：$schema 是相对根的路径，ignorePatterns 是根 Web 树专用豁免。
  assert.ok(!('$schema' in sharedLint), '共享规则不许带 $schema（根里写的 ./node_modules/... 从 packages/ 出发解析不到）')
  assert.ok(!('ignorePatterns' in sharedLint), '共享规则不许带 ignorePatterns（src/services/memory/** 是根树专用）')
  assert.deepEqual(rootLint.ignorePatterns, ['src/services/memory/**'])
})
