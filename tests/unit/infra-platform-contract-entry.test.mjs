// [layer: unit | 纯 Node（fs 静态读源码，零浏览器零网络） | 耗时: <3s]
//
// 解耦切片 decouple/s3-infra-platform-contracts 的机械验收：`src/infrastructure/platform/`
// 的**契约入口**必须真的只装契约。
//
// 为什么需要这个文件：`index.ts` 是「契约 + Web 实现 + Fake + core」的混合桶，一句值导入
// `import { createWebClipboardAudioPort } from '.../platform/index.js'` 就会把 `window`/`document`
// 拖进依赖图（RN 上直接炸）。拆成 `contracts.ts` 之后，必须有一条**会真的变红**的检查守住它，
// 而不是靠下一个人记得。
//
// 三条检查 + 两组负向对照（没有负向对照的静态检查只是在证明"脚本会读文件"）：
//   1. `contracts.ts` 的传递闭包里没有 `*Web.ts` / `*Fake.ts` / `native/**`；
//   2. 同一闭包里没有宿主全局（window / document / localStorage / sessionStorage / indexedDB）；
//   3. `src/**` 对 `platform/index.js` 的引用只允许 `import type`（值导入一律判违规）。
//   负向对照 A：同一套闭包扫描对 `index.ts` 必须**报红**（证明扫描真的跟到了 export *）；
//   负向对照 B：违规分类函数对合成的值导入源码必须报违规、对 `import type` 源码必须放行。
import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const PLATFORM_DIR = path.join(ROOT, 'apps', 'mobile', 'src', 'infrastructure', 'platform')
const CONTRACTS_ENTRY = path.join(PLATFORM_DIR, 'contracts.ts')
const BARREL_ENTRY = path.join(ROOT, 'tests', 'fixtures', 'platform-fakes', 'index.ts')

/** 契约入口必须覆盖的本地端口模块（capability 已收口至 @jingluo/contracts/capability） */
const EXPECTED_CONTRACT_MODULES = [
  'appUpdatePort.ts',
  'backNavigationPort.ts',
  'checkoutPort.ts',
  'clipboardAudioPort.ts',
  'dataProtectionPort.ts',
  'deviceIdentityPort.ts',
  'lifecyclePort.ts',
].map((name) => path.join(PLATFORM_DIR, name))

/** 实现类模块：契约闭包里出现任何一个都算违规 */
const IMPL_MODULE = /(?:Web|Fake|Native)\.tsx?$|\/native\/|[\\/]native[\\/]/

/** 宿主全局（只列"导入即执行环境绑定 / 直接取宿主对象"的那些） */
const HOST_GLOBALS = ['window', 'document', 'localStorage', 'sessionStorage', 'indexedDB']

/** 去掉注释（保留字符串/模板字面量原文，因为 specifier 就在里面） */
const stripComments = (source) => {
  let out = ''
  let i = 0
  const n = source.length
  while (i < n) {
    const two = source.slice(i, i + 2)
    const ch = source[i]
    if (two === '//') {
      const end = source.indexOf('\n', i)
      i = end === -1 ? n : end
    } else if (two === '/*') {
      const end = source.indexOf('*/', i + 2)
      i = end === -1 ? n : end + 2
    } else if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch
      const start = i
      i += 1
      while (i < n) {
        if (source[i] === '\\') {
          i += 2
          continue
        }
        if (source[i] === quote) {
          i += 1
          break
        }
        i += 1
      }
      out += source.slice(start, i)
    } else {
      out += ch
      i += 1
    }
  }
  return out
}

/** 去掉注释与字符串/模板字面量，避免把"注释里提到的 localStorage"判成真用法 */
const stripCommentsAndStrings = (source) => {
  let out = ''
  let i = 0
  const n = source.length
  while (i < n) {
    const two = source.slice(i, i + 2)
    const ch = source[i]
    if (two === '//') {
      const end = source.indexOf('\n', i)
      i = end === -1 ? n : end
    } else if (two === '/*') {
      const end = source.indexOf('*/', i + 2)
      i = end === -1 ? n : end + 2
    } else if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch
      i += 1
      while (i < n) {
        if (source[i] === '\\') {
          i += 2
          continue
        }
        if (source[i] === quote) {
          i += 1
          break
        }
        i += 1
      }
    } else {
      out += ch
      i += 1
    }
  }
  return out
}

const hostGlobalsIn = (source) => {
  const code = stripCommentsAndStrings(source)
  return HOST_GLOBALS.filter((name) => new RegExp(`\\b${name}\\b`).test(code))
}

/** 收集一个源码文件里的相对 specifier（含 `export ... from` / `import()` / 副作用 import） */
const relativeSpecifiers = (source) => {
  const code = stripComments(source)
  const specs = new Set()
  const patterns = [
    /\bfrom\s*['"]([^'"]+)['"]/g,
    /\bimport\s*['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ]
  for (const pattern of patterns) {
    for (const match of code.matchAll(pattern)) {
      const spec = match[1]
      if (spec.startsWith('.')) specs.add(spec)
    }
  }
  return [...specs]
}

/** `.js` → `.ts`/`.tsx`、目录 → `index.ts`，与仓库 TS 的 ESM 写法对齐 */
const resolveSpecifier = async (fromFile, spec) => {
  const base = path.resolve(path.dirname(fromFile), spec)
  const candidates = [
    base.replace(/\.js$/, '.ts'),
    base.replace(/\.js$/, '.tsx'),
    base,
    path.join(base, 'index.ts'),
  ]
  for (const candidate of candidates) {
    try {
      const text = await readFile(candidate, 'utf8')
      return { file: candidate, source: text }
    } catch {
      /* 试下一个 */
    }
  }
  return null
}

/** 从入口出发把相对 import 图走完（只跟仓库内文件，裸包名不算） */
const collectClosure = async (entry) => {
  const seen = new Map()
  const queue = [entry]
  const unresolved = []
  while (queue.length > 0) {
    const file = queue.shift()
    if (seen.has(file)) continue
    const source = await readFile(file, 'utf8')
    seen.set(file, source)
    for (const spec of relativeSpecifiers(source)) {
      const resolved = await resolveSpecifier(file, spec)
      if (resolved === null) {
        unresolved.push({ from: file, spec })
        continue
      }
      if (!seen.has(resolved.file)) {
        seen.set(resolved.file, resolved.source)
        queue.push(resolved.file)
      }
    }
  }
  return { modules: seen, unresolved }
}

const relativeToRoot = (file) => path.relative(ROOT, file).replaceAll(path.sep, '/')

/** 闭包里违反"只装契约"的模块（空数组 = 通过） */
const contractViolations = (modules) =>
  [...modules.keys()]
    .filter((file) => IMPL_MODULE.test(path.relative(PLATFORM_DIR, file)))
    .map(relativeToRoot)

/** 闭包里碰宿主全局的模块：`[{ file, globals }]` */
const hostGlobalViolations = (modules) =>
  [...modules.entries()]
    .map(([file, source]) => ({ file: relativeToRoot(file), globals: hostGlobalsIn(source) }))
    .filter((entry) => entry.globals.length > 0)

/**
 * 把一个 specifier 所在的**整条 import/export 语句**切出来（仓库不带分号，不能用 `;` 划界：
 * 按 `;` 切会把上面一条 `import type` 和下面一条值导入粘成一条，于是值导入被当成 type-only 放行）。
 * 做法：从 specifier 位置往回找最近的一处行首 `import` / `export`。
 */
const statementAt = (code, specifierIndex) => {
  const before = code.slice(0, specifierIndex)
  const startPattern = /(?:^|\n)[ \t]*(?:import|export)\b/g
  let lastStart = 0
  for (const match of before.matchAll(startPattern)) {
    lastStart = match.index + (match[0].startsWith('\n') ? 1 : 0)
  }
  const endPattern = new RegExp(`['"][^'"]*infrastructure\\/platform\\/index\\.js['"]`)
  const rest = code.slice(specifierIndex)
  const endMatch = endPattern.exec(rest)
  const end = endMatch === null ? code.length : specifierIndex + endMatch[0].length
  return code.slice(lastStart, end)
}

/** 扫一个源码文件里所有指向混合桶的引用：`[{ statement, specifier, index }]` */
const barrelReferences = (code) => {
  const refs = []
  const specPattern = /['"]([^'"]*infrastructure\/platform\/index\.js)['"]/g
  for (const match of code.matchAll(specPattern)) {
    refs.push({
      specifier: match[1],
      index: match.index,
      statement: statementAt(code, match.index),
    })
  }
  return refs
}

/**
 * 对一个 `import`/`export` 语句判定：引的是不是混合桶、是不是值导入。
 * 返回 `null`（无关 / 合法的 type-only）或一条违规描述。
 */
const classifyBarrelImport = (statement, specifier) => {
  if (!/(^|\/)infrastructure\/platform\/index\.js$/.test(specifier)) return null
  // `import type { ... }` 编译期擦除，安全
  if (/^\s*import\s+type\b/.test(statement)) return null
  // `import { type A, type B } from ...` 逐项 type 同样编译期擦除
  const namedMatch = /^\s*import\s*\{([^}]*)\}/.exec(statement)
  if (namedMatch !== null) {
    const items = namedMatch[1]
      .split(',')
      .map((item) => item.trim())
      .filter((item) => item.length > 0)
    if (items.length > 0 && items.every((item) => item.startsWith('type '))) return null
  }
  return `值导入混合桶：${statement.replace(/\s+/g, ' ').trim()}`
}

const walkTsFiles = async (dir) => {
  const out = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...(await walkTsFiles(full)))
    else if (/\.tsx?$/.test(entry.name)) out.push(full)
  }
  return out
}

test('contracts.ts 的传递闭包里没有任何 Web / Fake / native 实现模块', async () => {
  const { modules, unresolved } = await collectClosure(CONTRACTS_ENTRY)
  assert.deepEqual(unresolved, [], '契约闭包里存在解析不出来的相对引用')
  assert.deepEqual(
    contractViolations(modules),
    [],
    '契约入口把实现模块带进来了（值导入照样会拉进包体）',
  )
})

test('contracts.ts 的传递闭包里没有任何宿主全局', async () => {
  const { modules } = await collectClosure(CONTRACTS_ENTRY)
  assert.deepEqual(
    hostGlobalViolations(modules),
    [],
    '契约入口的闭包里出现了 window / document / localStorage 一类宿主绑定',
  )
})

test('contracts.ts 覆盖全部 8 个契约模块（新增契约模块必须同时登进契约入口）', async () => {
  const { modules } = await collectClosure(CONTRACTS_ENTRY)
  const reached = new Set([...modules.keys()].map((file) => path.resolve(file)))
  const missing = EXPECTED_CONTRACT_MODULES.filter((file) => !reached.has(path.resolve(file)))
  assert.deepEqual(missing.map(relativeToRoot), [], '契约入口漏掉了这些契约模块')
})

test('负向对照 A：同一套扫描对 index.ts 必须报红（证明扫描真的跟到了 export *）', async () => {
  const { modules } = await collectClosure(BARREL_ENTRY)
  const impls = contractViolations(modules)
  const hostUsers = hostGlobalViolations(modules)
  assert.ok(
    impls.length > 0,
    '混合桶 index.ts 的闭包里居然没有任何 *Web.ts —— 扫描没跟到 export *，这条检查等于没写',
  )
  assert.ok(
    hostUsers.length > 0,
    '混合桶 index.ts 的闭包里居然没有任何宿主全局 —— 扫描没跟到实现模块',
  )
})

test('负向对照 B：宿主全局探测器对合成源码必须报红、对注释必须放行', () => {
  assert.deepEqual(hostGlobalsIn('const store = window.localStorage'), ['window', 'localStorage'])
  assert.deepEqual(
    hostGlobalsIn('// 注释里提到 window / document 不算\nconst x = 1'),
    [],
    '注释里的宿主全局被当真了 —— 探测器会把文档写成违规',
  )
  assert.deepEqual(hostGlobalsIn("const s = 'window.document'"), [], '字符串里的词被当真了')
})

test('负向对照 C：混合桶值导入分类器对合成语句必须报违规、对 type-only 必须放行', () => {
  const spec = '../infrastructure/platform/index.js'
  assert.equal(classifyBarrelImport('import type { AppUpdatePort } from ...', spec), null)
  assert.equal(
    classifyBarrelImport(`import type { ClipboardAudioPort } from '${spec}'`, spec),
    null,
  )
  assert.equal(classifyBarrelImport(`import { type A, type B } from '${spec}'`, spec), null)
  assert.notEqual(
    classifyBarrelImport(`import { createWebClipboardAudioPort } from '${spec}'`, spec),
    '契约入口不应放行值导入',
  )
  assert.notEqual(
    classifyBarrelImport(`import { createWebAppUpdatePort } from '${spec}'`, spec),
    '值导入必须判违规',
  )
})

test('负向对照 D：无分号源码里「type-only 在前、值导入在后」必须只放过前者', () => {
  const spec = '../infrastructure/platform/index.js'
  const code = [
    `import type { ClipboardAudioPort } from '${spec}'`,
    'const x = 1',
    `import { createWebBackNavigationPort } from '${spec}'`,
    'void createWebBackNavigationPort',
  ].join('\n')
  const refs = barrelReferences(code)
  assert.equal(refs.length, 2, '两条引用都得被发现')
  const verdicts = refs.map((ref) => classifyBarrelImport(ref.statement, ref.specifier))
  assert.equal(verdicts[0], null, '第一条是 import type，应放行')
  assert.notEqual(verdicts[1], null, '第二条是值导入，必须判违规（不能被上一条 type 导入带过）')
})

test('src/** 对 platform/index.js 的引用里没有值导入', async () => {
  const files = await walkTsFiles(path.join(ROOT, 'src'))
  const violations = []
  for (const file of files) {
    if (path.resolve(file) === path.resolve(BARREL_ENTRY)) continue
    const source = await readFile(file, 'utf8')
    const code = stripComments(source)
    for (const ref of barrelReferences(code)) {
      const violation = classifyBarrelImport(ref.statement, ref.specifier)
      if (violation !== null) violations.push(`${relativeToRoot(file)}: ${violation}`)
    }
  }
  assert.deepEqual(violations, [], 'src 里又出现对混合桶的值导入了')
})

test('两个原本经混合桶取值的调用方已改到契约入口 / 具体实现文件（根侧原件随老 Web 壳退役）', async () => {
  // 剪贴板：`src/utils/clipboard.ts` 只剩与宿主无关的纯函数（复制上限判定），`copyText` 壳
  // 已搬到 `apps/mobile/src/presentation/chat/chatClipboard.ts`（该文件头注释逐字说明）。
  // 新壳的取法与原根侧调用方同构：契约入口取类型、具体 Web 实现取构造函数 —— 都不经混合桶。
  const clipboard = await readFile(
    path.join(ROOT, 'apps', 'mobile', 'src', 'presentation', 'chat', 'chatClipboard.ts'),
    'utf8',
  )
  assert.match(clipboard, /from '\.\.\/\.\.\/infrastructure\/platform\/contracts\.js'/)
  assert.match(clipboard, /from '\.\.\/\.\.\/infrastructure\/platform\/clipboardAudioPortWeb\.js'/)

  // 应用更新：`src/services/appUpdate.ts` 随老 Web 壳整文件删除（030b9149），实现侧现在只剩
  // `apps/mobile/src/infrastructure/platform/native/appUpdateNative.ts`，它经**端口入口**取契约，
  // 不再从混合桶（`platform/index.js`）拿值。
  const nativeUpdate = await readFile(
    path.join(ROOT, 'apps', 'mobile', 'src', 'infrastructure', 'platform', 'native', 'appUpdateNative.ts'),
    'utf8',
  )
  assert.match(nativeUpdate, /from '\.\.\/appUpdatePort\.js'/)
  assert.doesNotMatch(nativeUpdate, /from '\.\.\/index\.js'/, '实现侧又绕回混合桶取过值')
})
