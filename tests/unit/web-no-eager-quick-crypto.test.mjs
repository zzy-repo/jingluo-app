// [layer: unit | 依赖: 无（纯静态扫描） | 耗时: <1s]
// 事故：集成 feat/v1-merge-core 后 Web 构建整页白屏（pageerror: `Cannot read properties of undefined (reading 'getEnforcing')`）。
// 根因：`react-native-quick-crypto` 顶层会触达 NitroModules（TurboModuleRegistry.getEnforcing），Web 宿主一 import 就抛；
// 而 `app/_layout.tsx` 把 `quickCryptoNative` 静态 import 进了 Web 也会执行的模块图。
// 守卫：只有 quickCryptoNative.ts 自己允许静态 import 这个包；`_layout.tsx` 只能动态 import 它（且只在原生装配函数里）。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const webAssemblyBody = (source) => {
  const start = source.search(/^const assembleWebEnvironment\s*=/m)
  assert.ok(start >= 0, '找不到 Web 装配函数')
  // 模块顶层声明不缩进；不把后续相邻的原生装配函数算入 Web。
  const declaration = source.slice(start).split(/\r?\n(?=(?:export\s+)?(?:const|function|class)\s)/)[0]
  assert.match(declaration, /=>\s*\{/)
  assert.match(declaration, /^\}\s*$/m, '找不到 Web 装配函数的结束行')
  return declaration
}

const assertWebCryptoIsolated = (source) => {
  assert.doesNotMatch(webAssemblyBody(source), /quickCryptoNative|react-native-quick-crypto/, 'Web 装配函数不得触达 quickCryptoNative')
}

const read = (rel) => readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8')

test('_layout.tsx 不静态 import quickCryptoNative（Web 白屏守卫）', () => {
  const layout = read('apps/mobile/app/_layout.tsx')
  assert.doesNotMatch(layout, /^import .*quickCryptoNative/m, '静态 import 会让 Web 在模块求值时抛 getEnforcing')
  assert.match(layout, /await import\('\.\.\/src\/infrastructure\/platform\/native\/quickCryptoNative\.js'\)/, '原生路径里必须动态 import')
  assertWebCryptoIsolated(layout)
})

test('Web 装配拒绝自身动态加载原生加密，但不误扫相邻的原生函数', () => {
  const safe = `const assembleWebEnvironment = async () => {
  return {}
}
const assembleNativeRecoveryWorkspace = async () => import('./quickCryptoNative.js')`
  assert.doesNotThrow(() => assertWebCryptoIsolated(safe))
  assert.throws(() => assertWebCryptoIsolated(safe.replace('return {}', "return import('./quickCryptoNative.js')")), /Web 装配函数不得触达/)
})

// #171 验收实测（HTTPS 预览，真实 Chromium）：「聊天记录与备份」页在 Web 上「界面加载失败 … getEnforcing」——
// `useProtectionArchive.ts` 静态 import 了 quickCryptoNative，路由模块图一求值就抛。
// 守卫：整个 apps/mobile 里**没有任何文件**静态 import quickCryptoNative（只允许 `await import(...)`），
// 表现层只能读 `nativeCryptoHostRegistry`（不 import 平台库）。
import { readdirSync, statSync } from 'node:fs'
import { join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

/** `join()` 在 Windows 上产出 `\`，下面的排除项与 offender 记录都按 posix 比，免得平台间判定不一致。 */
const toPosix = (value) => value.split(sep).join('/')

const walkTs = (dir, out = []) => {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'dist' || name === 'android' || name === 'ios' || name.startsWith('.')) continue
    const full = join(dir, name)
    if (statSync(full).isDirectory()) walkTs(full, out)
    else if (/\.(ts|tsx)$/.test(name)) out.push(full)
  }
  return out
}

test('apps/mobile 里没有任何文件静态 import quickCryptoNative / react-native-quick-crypto（除 quickCryptoNative 自己）', () => {
  // 用 fileURLToPath 而不是 URL.pathname：后者在 Windows 上给出 `/D:/…`，与 join/readdir 叠成 `D:\D:\…`。
  const root = fileURLToPath(new URL('../../apps/mobile/', import.meta.url))
  const files = walkTs(root)
  assert.ok(files.length > 100, `扫描面太小：${files.length}`)
  const offenders = []
  for (const file of files) {
    if (toPosix(file).endsWith('/native/quickCryptoNative.ts')) continue
    const src = readFileSync(file, 'utf8')
    if (/^\s*(import|export)\b[^;\n]*from\s*['"][^'"]*quickCryptoNative(\.js)?['"]/m.test(src)) offenders.push(`${file}（静态 import quickCryptoNative）`)
    if (/^\s*import\b[^;\n]*from\s*['"]react-native-quick-crypto['"]/m.test(src)) offenders.push(`${file}（静态 import react-native-quick-crypto）`)
  }
  assert.deepEqual(offenders, [], 'Web 路由模块图里的静态 import 会让页面整页加载失败（getEnforcing）')
})

test('负向对照：检测正则能抓到静态 import，且放过动态 import', () => {
  const re = /^\s*(import|export)\b[^;\n]*from\s*['"][^'"]*quickCryptoNative(\.js)?['"]/m
  assert.ok(re.test("import { createQuickCryptoHost } from '../../infrastructure/platform/native/quickCryptoNative.js'\n"))
  assert.equal(re.test("const m = await import('../src/infrastructure/platform/native/quickCryptoNative.js')\n"), false)
})

test('归档加密读登记处：原生装配里登记宿主（这条钉的是 `_layout` 侧）', () => {
  // Issue #199：原来还断言 `presentation/data-protection/useProtectionArchive.ts` 用 `getNativeCryptoHost`
  // —— 那个 hook 随「聊天记录与备份」整屏页一起删除了，断言的对象已不存在，故只保留 `_layout` 这一半
  // （原生装配必须登记宿主，否则任何读登记处的加密路径在 Hermes 上都会退回 WebCrypto）。
  const layout = read('apps/mobile/app/_layout.tsx')
  const native = layout.slice(layout.indexOf('const assembleNativeEnvironment'))
  assert.match(native, /registerNativeCryptoHost\(nativeCryptoHost\)/, '原生装配必须登记宿主（否则原生归档加密退回 WebCrypto，Hermes 上必败）')
})
