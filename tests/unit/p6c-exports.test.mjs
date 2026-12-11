// [layer: unit | 依赖: 无（纯静态扫描 + 读 package.json，不跑 RN/Expo/打包） | 耗时: <1s]
//
// P6-C：Monorepo 解耦 Phase 6「补齐缺失的包 exports + 跨包相对 import 清零」切片。
//
// 为什么单独一条：这一刀的产出是两份**声明**（`packages/design-tokens` 新建 package.json；`packages/ui-native`
// 新增 `./settings` / `./update` / `./theme/themePreference`）加一次 15 条的批量替换。三类错误 tsc 都看不见：
//   ① exports 指向一个不存在的文件 —— tsc 只检查 program 里真有引用的模块，没人 import 的子路径就是死链接
//      （`@jingluo/x/y` 报 TS2307 要等到真的有人写那一行，而那时已经找不到是谁改坏的）；
//   ② 漏改一条相对 import —— 门禁 `MONO-CROSS-PKG-REL` 只认「有没有用相对路径逃出包根」，少改一条照样
//      「不逃出」，基线却已经按下调后的值记账，债务台账从此与代码脱钩；
//   ③ 基线虚高 / 虚低 —— 台账与实测不等时，下一个「债务清零」切片就是在扫一个假余额。
// 所以钉四条：目标文件存在 / 相对 import 归零 / 基线 == 实测 / 包 exports 不含 `"./*"` 通配。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/p6c-exports.test.mjs
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'

import { ROOT, resolveWorkspacePackage } from '../helpers/dom-env.mjs'
import { DEBT_BASELINE, scan, stripComments } from '../../scripts/check-mono-boundaries.mjs'

const MOBILE = 'apps/mobile'
const toPosix = (p) => p.split(path.sep).join('/')
const manifestOf = (pkg) => JSON.parse(readFileSync(path.join(ROOT, 'packages', pkg, 'package.json'), 'utf8'))
/** `[[子路径, 目标（包根相对）], …]`；没写 exports 的包返回空表。 */
const exportsOf = (pkg) => Object.entries(manifestOf(pkg).exports ?? {})

/** 本切片新开的 ui-native 子路径：三条口径写死在这里，改目标或改名必须同步改清单。 */
const UI_NATIVE_NEW = {
  './settings': './src/settings/SettingsDialogShell.tsx',
  './update': './src/update/index.ts',
  './theme/themePreference': './src/theme/themePreference.ts',
}

test('[1] 每个新增 export 的目标文件真的存在（design-tokens 全表 + ui-native 三条新子路径）', () => {
  const missing = []
  for (const pkg of ['design-tokens', 'ui-native']) {
    for (const [subpath, target] of exportsOf(pkg)) {
      if (typeof target !== 'string' || target.includes('*')) {
        missing.push(`${pkg} ${subpath} → ${String(target)}（不是确定目标）`)
      } else if (!existsSync(path.join(ROOT, 'packages', pkg, target.replace(/^\.\//, '')))) {
        missing.push(`${pkg} ${subpath} → ${target}（磁盘上没有这个文件）`)
      }
    }
  }
  assert.deepEqual(missing, [], 'exports 是死链接：写进 package.json 的子路径必须指向真实存在的文件')

  // design-tokens 是本切片新建的包：三份真源 + 根入口必须都在 exports 里，且声明 private / type: module。
  const designTokens = manifestOf('design-tokens')
  // main 在 fork 之后给 design-tokens 加了 `./palette`（调色板真源）与 `./package.json`：集合 = v1 的四条 + 这两条
  assert.deepEqual(Object.keys(designTokens.exports).sort(), ['.', './package.json', './palette', './presentation', './tokens', './webVars'])
  assert.equal(designTokens.name, '@jingluo/design-tokens')
  assert.equal(designTokens.private, true, 'packages/* 一律 private（不发布、不进 registry）')
  assert.equal(designTokens.type, 'module', '源码是裸 ESM + NodeNext，必须声明 type: module')

  // ui-native 那三条的目标逐字比对：`./update` 走 barrel（index.ts），其余两条走单文件。
  assert.deepEqual(
    Object.fromEntries(exportsOf('ui-native').filter(([subpath]) => subpath in UI_NATIVE_NEW)),
    UI_NATIVE_NEW,
  )
})

test('[2] apps/mobile 里指向 packages/ 的相对 import 归零', () => {
  const offenders = []
  const files = readdirSync(path.join(ROOT, MOBILE), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.tsx?$/.test(entry.name) && !toPosix(entry.parentPath).includes('node_modules'))
  for (const entry of files) {
    const file = toPosix(path.relative(ROOT, path.join(entry.parentPath, entry.name)))
    const code = stripComments(readFileSync(path.join(ROOT, file), 'utf8'))
    for (const [, spec] of code.matchAll(/\b(?:from|import|require)\s*\(?\s*['"](\.[^'"]*)['"]/g)) {
      const target = toPosix(path.normalize(path.join(path.dirname(file), spec)))
      if (target.startsWith('packages/')) {
        offenders.push(`${file} → ${spec}（${target}）`)
      }
    }
  }
  assert.deepEqual(offenders, [], '跨包一律走 @jingluo/<包名>/<子路径>：相对路径逃出 app 根去够 packages/ 会被门禁拦')
})

test('[3] DEBT_BASELINE 与门禁实测相等（防基线虚高 / 虚低）', () => {
  const result = scan(ROOT)
  assert.equal(result.fault, undefined, '门禁扫描不应故障')
  const measured = result.violations.filter((violation) => violation.rule === 'MONO-CROSS-PKG-REL').length
  assert.equal(
    DEBT_BASELINE['MONO-CROSS-PKG-REL'],
    measured,
    `基线 ${DEBT_BASELINE['MONO-CROSS-PKG-REL']} 与实测 ${measured} 不一致：` +
      '改好了就下调基线，漏登记就补登记，不要留空转的余量',
  )
})

test('[4] 包 exports 不含 "./*" 通配（含新建的 design-tokens 与扩表的 ui-native）', () => {
  // 覆盖面按 apps/mobile 的 tsconfig paths 反推：凡本 app 按包名消费的包，exports 都必须逐条列子路径。
  const tsconfig = readFileSync(path.join(ROOT, MOBILE, 'tsconfig.json'), 'utf8')
  const packages = [...new Set([...tsconfig.matchAll(/"@jingluo\/([a-z0-9-]+)[/"\]]/g)].map((match) => match[1]))].sort()
  assert.ok(packages.length >= 3, `至少要覆盖三个包（design-tokens / ui-native / 其余被消费的包），实际 ${packages.length}`)
  assert.ok(packages.includes('design-tokens') && packages.includes('ui-native'), `清单里必须有本切片这两个包：${packages}`)

  const wildcards = []
  for (const pkg of packages) {
    for (const [subpath, target] of exportsOf(pkg)) {
      if (subpath.includes('*') || String(target).includes('*')) {
        wildcards.push(`${pkg} ${subpath} → ${String(target)}`)
      }
    }
  }
  assert.deepEqual(wildcards, [], '包 exports 不许写 "./*"：通配会把包边界退化成可以任意深层穿透的目录')
})

test('[5] design-tokens / ui-native 的新说明符在运行期解析通道上能落地', () => {
  for (const spec of [
    '@jingluo/design-tokens',
    '@jingluo/design-tokens/tokens',
    '@jingluo/design-tokens/presentation',
    '@jingluo/design-tokens/webVars',
    '@jingluo/ui-native/settings',
    '@jingluo/ui-native/update',
    '@jingluo/ui-native/theme/themePreference',
  ]) {
    assert.notEqual(resolveWorkspacePackage(spec), null, `${spec} 在 resolveWorkspacePackage() 里解析不到（运行期会 ERR_MODULE_NOT_FOUND）`)
  }
})
