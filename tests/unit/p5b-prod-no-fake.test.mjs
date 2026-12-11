// [layer: unit | 纯 Node（文件扫描 + 端口调用），零浏览器零网络 | 耗时: <2s]
//
// P5-b：生产入口去 Fake + 平台库隔离 + 文档收口。
//
// 守四件事（Phase 5 把 `app/_layout.tsx` 里 5 个 `createFake*Port()` 摘掉之后）：
//   ① 生产入口真的不再 import 测试替身：扫 `apps/mobile/app/**` 与 `apps/mobile/src/**`
//      （排除 `*.test.*`），任何 `createFake*` / `*Fake` 说明符或 `@jingluo/testing` 绑定都算红。
//      这条是**门禁的补盲**：`check-mono-boundaries.mjs` 的 `MONO-NO-FAKE-IN-PROD` 对着相对
//      说明符会先走 `MONO-CROSS-PKG-REL` 分支 `continue`，所以
//      `../../../src/infrastructure/platform/appUpdatePortFake.js` 这种写法它抓不到 —— 实测 0 命中，
//      而 `_layout.tsx` 当时引用了 5 个。别把「门禁没红」当成「没问题」。
//   ② 摘掉 Fake 之后不是「什么都不做」，而是**明确不可用**：四个 unavailable 端口的
//      `capability()` 自报 `blocked/not-implemented`，每个方法都抛（绝不返回 `{ ok: true }`、
//      空串、假 id、脚本化状态）。「假装成功」是最坏的一种降级，用户点了没反应界面却显示正常。
//   ③ `lifecycle` 走的是**真实现**（RN `AppState`），不是「也降级成不unavailable」敷衍过去：
//      快照可读、立即回调一次、退订生效；宿主没有 AppState 时才 blocked（不返回「前台 + 在线」）。
//   ④ 文档与 exports 收口：三个包的 README 各写清 owner / 公开 API / 数据归属 / 依赖白名单 /
//      测试映射；`packages/*/package.json` 的 exports 不写 `"./*"` 通配（否则包退化成可任意深层导入）。
//
// 为什么值得单独一个文件：这些失效方式全是「静默」的 —— Fake 挂回生产入口不报错（行为对得上合同）、
// 文档漏一节不报错、exports 加通配不报错。只有把扫描面、端口行为和文档标题同时钉住才拦得住。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const toPosix = (value) => value.split(path.sep).join('/')

/* ── 扫描工具 ─────────────────────────────────────────────────────────────── */

const walk = (dir, out = []) => {
  let entries
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'dist') {
      continue
    }
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      walk(full, out)
    } else {
      out.push(full)
    }
  }
  return out
}

/**
 * 注释剥离后只留代码。
 *
 * 必须剥：本仓的注释大量提到 `createFake*Port()` / `@jingluo/testing`（解释「为什么不许用」），
 * 不剥会把「写清了禁令的注释」判成违规，逼着人删注释。
 */
const stripComments = (source) => {
  let out = ''
  let index = 0
  let quote = ''
  while (index < source.length) {
    const ch = source[index]
    const next = source[index + 1]
    if (quote !== '') {
      out += ch
      if (ch === '\\' && index + 1 < source.length) {
        out += next
        index += 2
        continue
      }
      if (ch === quote || (ch === '\n' && quote !== '`')) {
        quote = ''
      }
      index += 1
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch
      out += ch
      index += 1
      continue
    }
    if (ch === '/' && next === '*') {
      const end = source.indexOf('*/', index + 2)
      const stop = end === -1 ? source.length : end + 2
      out += source.slice(index, stop).replace(/[^\n]/g, '')
      index = stop
      continue
    }
    if (ch === '/' && next === '/') {
      while (index < source.length && source[index] !== '\n') {
        index += 1
      }
      continue
    }
    out += ch
    index += 1
  }
  return out
}

const SPECIFIER_RE = /\b(?:from|import|require)\s*\(?\s*['"]([^'"]+)['"]/g
const NAMED_BINDINGS_RE = /\bimport\s+(?:type\s+)?\{([\s\S]*?)\}\s*from\s*['"]/g

const specifiersOf = (code) => [...code.matchAll(SPECIFIER_RE)].map((match) => match[1])

const bindingsOf = (code) => {
  const names = []
  for (const match of code.matchAll(NAMED_BINDINGS_RE)) {
    for (const part of match[1].split(',')) {
      const name = part.trim().split(/\s+as\s+/)[0].trim()
      if (name !== '') {
        names.push(name)
      }
    }
  }
  return names
}

/** 说明符判据：`*Fake` 文件名 / 含 Fake 的深层路径 / `@jingluo/testing` 包名 */
const isForbiddenSpecifier = (specifier) =>
  /(^|\/)[A-Za-z0-9_-]*Fake[A-Za-z0-9_-]*(\.[a-z]+)?$/.test(specifier) ||
  specifier === '@jingluo/testing' ||
  specifier.startsWith('@jingluo/testing/')

/** 绑定名判据：`createFakeXxx` / 任何以 Fake 结尾的符号 */
const isForbiddenBinding = (name) => name.startsWith('createFake') || name.endsWith('Fake')

/* ── ① 生产入口不 import 测试替身 ─────────────────────────────────────────── */

const PRODUCTION_ROOTS = ['apps/mobile/app', 'apps/mobile/src']

const productionSourcesOf = () => {
  const files = []
  for (const rel of PRODUCTION_ROOTS) {
    for (const abs of walk(path.join(ROOT, rel))) {
      if (!/\.(ts|tsx)$/.test(abs)) {
        continue
      }
      if (/\.test\.(ts|tsx)$/.test(abs)) {
        continue
      }
      files.push(abs)
    }
  }
  return files
}

test('P5-b ①：apps/mobile 生产代码不 import 任何测试替身（createFake* / *Fake / @jingluo/testing）', () => {
  const files = productionSourcesOf()
  // 防「扫了个空目录」的假绿：扫描面必须真的有内容，且必须包含曾经挂着 5 个 Fake 的那个文件
  assert.ok(files.length > 50, `扫描面太小（${files.length} 个文件），先检查 ROOT / 目录名是否写错`)
  const rels = files.map((abs) => toPosix(path.relative(ROOT, abs)))
  assert.ok(rels.includes('apps/mobile/app/_layout.tsx'), '关键文件 _layout.tsx 必须在扫描面里')

  const violations = []
  for (const abs of files) {
    const rel = toPosix(path.relative(ROOT, abs))
    const code = stripComments(fs.readFileSync(abs, 'utf8'))
    for (const specifier of specifiersOf(code)) {
      if (isForbiddenSpecifier(specifier)) {
        violations.push(`${rel} → import '${specifier}'`)
      }
    }
    for (const name of bindingsOf(code)) {
      if (isForbiddenBinding(name)) {
        violations.push(`${rel} → 绑定 ${name}`)
      }
    }
  }
  assert.deepEqual(violations, [], `生产代码里出现了测试替身（Phase 5 病灶 4 回潮）：\n${violations.join('\n')}`)
})

test('P5-b ①b：_layout.tsx 的平台端口来自生产入口（换源不是删空）', () => {
  const layout = fs.readFileSync(path.join(ROOT, 'apps/mobile/app/_layout.tsx'), 'utf8')
  const code = stripComments(layout)
  // 正向：接线还在，只是换了来源 —— 否则「删掉 5 个 import」这种最省事的做法也能让 ① 变绿
  assert.match(code, /createProductionPlatformPorts\s*\(/, '_layout.tsx 必须通过 createProductionPlatformPorts 装配平台端口')
  assert.match(code, /adapters:\s*PlatformPorts/, 'adapters 必须仍声明为 PlatformPorts（结构仍然受合同约束）')
  assert.match(code, /AppState/, 'lifecycle 端口必须接 RN AppState（真实现），不是降级成 unavailable')
  // 反向：一个 createFake 都不许剩
  assert.doesNotMatch(code, /createFake/)
})

/* ── ② 四个 unavailable 端口：不返回成功 ───────────────────────────────────── */

const productionPorts = await loadTsModule('apps/mobile/src/shell/adapters/productionPorts.ts')
const { CLIPBOARD_AUDIO_PORT } = await loadTsModule('apps/mobile/src/infrastructure/platform/clipboardAudioPort.ts')
const { CHECKOUT_PORT } = await loadTsModule('apps/mobile/src/infrastructure/platform/checkoutPort.ts')
const { DEVICE_IDENTITY_PORT } = await loadTsModule('apps/mobile/src/infrastructure/platform/deviceIdentityPort.ts')
const { APP_UPDATE_PORT } = await loadTsModule('apps/mobile/src/infrastructure/platform/appUpdatePort.ts')
const { LIFECYCLE_PORT } = await loadTsModule('apps/mobile/src/infrastructure/platform/lifecyclePort.ts')

const UNAVAILABLE_CASES = [
  { key: 'clipboardAudio', factory: 'createUnavailableClipboardAudioPort', portName: CLIPBOARD_AUDIO_PORT },
  { key: 'checkout', factory: 'createUnavailableCheckoutPort', portName: CHECKOUT_PORT },
  { key: 'deviceIdentity', factory: 'createUnavailableDeviceIdentityPort', portName: DEVICE_IDENTITY_PORT },
  { key: 'appUpdate', factory: 'createUnavailableAppUpdatePort', portName: APP_UPDATE_PORT },
]

/** 每个方法一份「看起来合法」的入参：让调用真的走到端口的判定，而不是被参数校验拦下 */
const sampleArgs = (method) => {
  switch (method) {
    case 'openPayPage':
      return [{ orderId: 'order-1', url: 'https://pay.example.com/checkout?o=order-1' }]
    case 'verifyPayment':
      return [{ orderId: 'order-1', clientClaim: 'paid' }]
    case 'apply':
      return [
        {
          channel: 'stable',
          version: '9.9.9',
          versionCode: 9999,
          url: 'https://dl.example.com/app.apk',
          sha256: 'a'.repeat(64),
          size: 1024,
        },
      ]
    case 'check':
      return [{ channel: 'stable' }]
    case 'writeText':
      return ['要复制的文本']
    case 'playCue':
      return ['copy-done']
    default:
      return []
  }
}

test('P5-b ②：unavailable 端口的每个方法都不返回成功（code=not-implemented 或抛错）', async () => {
  for (const testCase of UNAVAILABLE_CASES) {
    const create = productionPorts[testCase.factory]
    assert.equal(typeof create, 'function', `${testCase.factory} 必须导出`)
    const port = create()

    // capability() 必须如实自报 blocked + not-implemented（界面据此显示「不可用 + 原因」）
    const capability = port.capability()
    const faces = testCase.key === 'clipboardAudio' ? [capability.clipboard, capability.audio] : [capability]
    for (const face of faces) {
      assert.equal(face.status, 'blocked', `${testCase.key}.capability() 必须 blocked`)
      assert.equal(face.reason, 'not-implemented', `${testCase.key}.capability() 的原因码必须是 not-implemented`)
      assert.ok(face.detail.length > 0, `${testCase.key}.capability() 必须给一句可展示的原因`)
    }

    const methods = Object.keys(port).filter((name) => name !== 'capability')
    assert.ok(methods.length > 0, `${testCase.key} 没有任何方法，用例会变成空转`)
    for (const method of methods) {
      let outcome
      let failure = null
      try {
        outcome = await port[method](...sampleArgs(method))
      } catch (error) {
        failure = error
      }
      if (failure !== null) {
        assert.equal(failure.name, 'CapabilityError', `${testCase.key}.${method} 抛的必须是 CapabilityError`)
        assert.equal(
          failure.capability?.reason,
          'not-implemented',
          `${testCase.key}.${method} 的能力原因码必须是 not-implemented`
        )
        assert.equal(failure.port, testCase.portName, `${testCase.key}.${method} 的端口名必须是合约里的常量`)
        continue
      }
      // 不抛的写法只有一种能接受：显式 not-ok 结果。`{ ok: true }` / 空值一律红。
      assert.equal(outcome?.ok, false, `${testCase.key}.${method} 返回了成功 —— 这是「假成功」，Phase 5 明令禁止`)
      assert.equal(
        outcome?.code,
        'not-implemented',
        `${testCase.key}.${method} 的失败码必须是 not-implemented（实际 ${String(outcome?.code)}）`
      )
    }
  }
})

test('P5-b ②b：本地端口名常量与合约常量逐字一致（省 import 不等于省校验）', () => {
  assert.deepEqual(productionPorts.UNAVAILABLE_PORT_NAMES, {
    clipboardAudio: CLIPBOARD_AUDIO_PORT,
    checkout: CHECKOUT_PORT,
    deviceIdentity: DEVICE_IDENTITY_PORT,
    appUpdate: APP_UPDATE_PORT,
  })
  assert.deepEqual(
    [...productionPorts.UNAVAILABLE_PORT_KEYS],
    UNAVAILABLE_CASES.map((testCase) => testCase.key),
    '新增 unavailable 端口必须同步登记到 UNAVAILABLE_PORT_KEYS'
  )
})

/* ── ③ lifecycle 是真实现，不是「也降级」 ──────────────────────────────────── */

test('P5-b ③：lifecycle 端口接的是真实现（AppState 宿主），宿主缺席才 blocked', () => {
  const lifecycle = productionPorts.createProductionLifecyclePort({ currentState: () => 'active' })
  // 连通性恒 'unknown'（未装 NetInfo）→ degraded；重点是**不是 blocked**：前后台真能用
  assert.equal(lifecycle.capability().status, 'degraded')
  assert.equal(lifecycle.capability().reason, 'not-implemented')

  const snapshot = lifecycle.snapshot()
  assert.equal(snapshot.visibility, 'foreground')
  assert.equal(snapshot.connectivity, 'unknown')
  assert.equal(snapshot.connectivityProvesService, false, '连通性不许被当成「服务可用」')

  // 订阅语义：立即回调一次当前快照，退订后不再打扰
  const seen = []
  const unsubscribe = lifecycle.subscribe((next) => seen.push(next))
  assert.equal(seen.length, 1, 'subscribe 必须立即回调一次')
  assert.equal(seen[0].visibility, 'foreground')
  unsubscribe()

  // 宿主没有 AppState：端口 blocked，绝不返回「前台 + 在线」这种猜出来的默认值
  const withoutHost = productionPorts.createProductionLifecyclePort(null)
  assert.equal(withoutHost.capability().status, 'blocked')
  assert.throws(() => withoutHost.snapshot(), (error) => error.name === 'CapabilityError')

  // 端口名用合约常量（本文件没有另写一份）
  assert.equal(LIFECYCLE_PORT, 'lifecyclePort')
})

/* ── ④ 文档收口 + exports 纪律 ───────────────────────────────────────────── */

const DOC_PACKAGES = ['contracts', 'core', 'infrastructure']
const REQUIRED_SECTIONS = ['Owner', '公开 API', '数据归属', '依赖白名单', '测试映射']

test('P5-b ④：contracts / core / infrastructure 的 README 各有五个必填小节', () => {
  for (const name of DOC_PACKAGES) {
    const readmePath = path.join(ROOT, 'packages', name, 'README.md')
    assert.ok(fs.existsSync(readmePath), `packages/${name}/README.md 不存在（D08 要求写清归属与边界）`)
    const readme = fs.readFileSync(readmePath, 'utf8')
    const headings = [...readme.matchAll(/^##\s+(.+)$/gm)].map((match) => match[1].trim())
    for (const section of REQUIRED_SECTIONS) {
      assert.ok(
        headings.some((heading) => heading.startsWith(section)),
        `packages/${name}/README.md 缺少「${section}」小节（现有小节：${headings.join(' / ')}）`
      )
    }
  }
})

test('P5-b ④b：packages/*/package.json 的 exports 不含 "./*" 通配', () => {
  const packagesDir = path.join(ROOT, 'packages')
  const dirs = fs
    .readdirSync(packagesDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
  assert.ok(dirs.length >= 4, `packages/ 下只找到 ${dirs.length} 个目录，扫描面不对`)

  const checked = []
  for (const name of dirs) {
    const manifestPath = path.join(packagesDir, name, 'package.json')
    if (!fs.existsSync(manifestPath)) {
      continue
    }
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    const exports = manifest.exports
    assert.ok(exports !== undefined, `packages/${name}/package.json 没有 exports（包边界必须显式）`)
    const keys = Object.keys(exports)
    assert.ok(!keys.includes('./*'), `packages/${name}/package.json 写了 "./*" 通配：包会退化成可任意深层导入`)
    checked.push(name)
  }
  for (const name of DOC_PACKAGES) {
    assert.ok(checked.includes(name), `packages/${name}/package.json 没有被检查到`)
  }
})
