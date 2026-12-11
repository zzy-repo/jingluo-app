// [layer: unit | dependencies: none | no build, browser, network or Android]
//
// guard WP：scripts/check-architecture.mjs 的负控。
//
//   node --import ./tests/helpers/injected.mjs tests/unit/guard-check-architecture.test.mjs
//
// 每条规则用临时目录里构造的违规样例证明会变红（exit 1，输出 `file:line  RULE-ID`），
// 干净样例变绿；allowlist 的「超限 / 过期 / 缺理由 / 通配」各有一条负控；
// 扫描范围异常（pure 文件过少、相对 import 解析不到、缺 src）按工具故障 exit 2；
// 最后对真实仓库跑一次，要求 exit 0。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const arch = await import(pathToFileURL(path.join(ROOT, 'scripts', 'check-architecture.mjs')).href)
const { main } = arch

const CLEAN = {
  'src/services/limits.ts': 'export const LIMITS = { a: 1 }\n',
  'src/services/svc.ts': "import { LIMITS } from './limits.js'\nexport const s = LIMITS.a\n",
  'src/services/chat/db.ts': 'export const loadFile = () => 1\n',
  'src/services/chat/pure/a.ts': "import { LIMITS } from '../../limits.js'\nexport const a = LIMITS.a\n",
  'src/services/chat/pure/b.ts': 'export const b = 1\n',
  'src/services/chat/pure/c.ts': "export const c = 'window. in a string is text, import (x) too'\n",
  'src/services/chat/pure/d.ts': "import type { K } from '../../../i18n/index.js'\nexport const d: K = 'k'\n",
  // CONFIG.pureFiles 显式清单里的纯文件（不在 pure/ 目录下）
  'src/services/chat/pureMessages.ts': 'export const m = 1\n',
  'src/services/chat/pureSessions.ts': 'export const ps = 1\n',
  'src/services/contracts/api.ts': 'export type Api = { id: string }\n',
  'src/services/contracts/chat.ts': "import type { Api } from './api.js'\nexport type Chat = Api\n",
  'src/i18n/index.ts': "export type K = string\nexport const translate = (k: K) => k\n",
  'src/components/Ok.tsx': "import { s } from '../services/svc.js'\nexport const Ok = s\n",
  'src/app/App.tsx': "import { Ok } from '../components/Ok.js'\nexport const App = Ok\n",
}

const fixtures = []
/** 在临时目录里建树：CLEAN + overrides（值为 null 表示删除该文件） */
const makeTree = (overrides = {}) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'arch-guard-'))
  fixtures.push(dir)
  for (const [file, text] of Object.entries({ ...CLEAN, ...overrides })) {
    if (text === null) continue
    const abs = path.join(dir, file)
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    fs.writeFileSync(abs, text)
  }
  return dir
}

// 进程内调用 main（沙箱/CI 里不依赖 child_process）；out 汇总 stdout+stderr
const exec = (args) => {
  const lines = []
  const code = main(args, { out: (l) => lines.push(l), err: (l) => lines.push(l) })
  return { code, out: lines.join('\n') }
}
const run = (dir, extra = []) => exec(['--root', dir, ...extra])

const allowFile = (dir, entries, caps) => {
  const file = path.join(dir, 'allowlist.json')
  fs.writeFileSync(file, JSON.stringify({ entries, caps }))
  return ['--allowlist', file]
}

/** 断言：exit 1，且输出里有 `<file>:<line>  <rule>` */
const assertRed = (dir, rule, where, extra = []) => {
  const { code, out } = run(dir, extra)
  assert.equal(code, 1, `应为 exit 1：\n${out}`)
  assert.ok(out.includes(`${where}  ${rule}`), `缺少 "${where}  ${rule}"：\n${out}`)
}

process.on('exit', () => {
  for (const dir of fixtures) fs.rmSync(dir, { recursive: true, force: true })
})

const A = 'src/services/chat/pure/a.ts'

test('[0] 干净样例（含 i18n 类型导入豁免、字符串里的 window./import (）→ exit 0', () => {
  const { code, out } = run(makeTree())
  assert.equal(code, 0, out)
  assert.match(out, /check:architecture PASS/)
  assert.match(out, /i18n 类型导入豁免 1 条/)
})

test('[1] ARCH-PURE-IMPORT：pure/ 里的平台/框架/上层 import 逐个变红', () => {
  const bad = [
    ["import React from 'react'", 'react'],
    ["import { openDB } from 'idb'", 'idb'],
    ["import { Capacitor } from '@capacitor/core'", '@capacitor'],
    ["import { useS } from '../store.js'", 'store'],
    ["import { translate } from '../../../i18n/index.js'", 'i18n 值导入'],
    ["import type from '../../../i18n/index.js'", 'import type 默认绑定绕过'],
    ["export * from '../../../polyfills/legacy.js'", 'polyfills'],
    ["import { x } from './impl.web.js'", '平台适配后缀'],
    ["import { App } from '../../../app/App.js'", '上层 app'],
    ["import type { P } from 'react-native'", 'type-only 也算'],
  ]
  for (const [line, label] of bad) {
    const dir = makeTree({
      [A]: `${line}\nexport const a = 1\n`,
      'src/polyfills/legacy.ts': 'export const p = 1\n',
      'src/services/chat/pure/impl.web.ts': 'export const x = 1\n',
      'src/services/chat/store.ts': 'export const useS = 1\n',
    })
    assertRed(dir, 'ARCH-PURE-IMPORT', `${A}:1`)
    assert.ok(label)
  }
})

test('[2] ARCH-PURE-IMPORT：kernel/ 目录同样受约束', () => {
  const dir = makeTree({ 'src/services/kernel/k.ts': "import React from 'react'\nexport const k = 1\n" })
  assertRed(dir, 'ARCH-PURE-IMPORT', 'src/services/kernel/k.ts:1')
})

test('[3] ARCH-PURE-GLOBAL：pure/ 里的全局平台 API 变红', () => {
  for (const code of ['const w = window.innerWidth', "localStorage.getItem('k')", 'const g = globalThis.x', 'const n = navigator.onLine']) {
    assertRed(makeTree({ [A]: `export const a = 1\n${code}\n` }), 'ARCH-PURE-GLOBAL', `${A}:2`)
  }
})

test('[4] ARCH-PURE-CLOSURE：pure/ 的传递依赖里出现违规同样变红', () => {
  assertRed(makeTree({ 'src/services/limits.ts': "import React from 'react'\nexport const LIMITS = { a: 1 }\n" }), 'ARCH-PURE-CLOSURE', 'src/services/limits.ts:1')
  assertRed(makeTree({ 'src/services/limits.ts': 'export const LIMITS = { a: document.title }\n' }), 'ARCH-PURE-CLOSURE', 'src/services/limits.ts:1')
})

test('[5] ARCH-CYCLE：普通 import / type-only / re-export / 动态字面量 / 自环都算环', () => {
  const cases = {
    plain: ["import { t } from './svc2.js'\nexport const s = t\n", "import { s } from './svc.js'\nexport const t = s\n"],
    typeOnly: ["import type { T } from './svc2.js'\nexport const s = 1\n", "import type { S } from './svc.js'\nexport type T = S\n"],
    reexport: ["export * from './svc2.js'\n", "export { s } from './svc.js'\n"],
    dynamic: ["export const s = () => import('./svc2.js')\n", "import './svc.js'\nexport const t = 1\n"],
  }
  for (const [name, [one, two]] of Object.entries(cases)) {
    const dir = makeTree({ 'src/services/svc.ts': one, 'src/services/svc2.ts': two })
    assertRed(dir, 'ARCH-CYCLE', 'src/services/svc.ts:1')
    assert.ok(name)
  }
  assertRed(makeTree({ 'src/services/svc.ts': "import './svc.js'\nexport const s = 1\n" }), 'ARCH-CYCLE', 'src/services/svc.ts:1')
})

test('[6] ARCH-DYNAMIC：非字面量 import()/require() 变红；字面量与字符串文案不误报', () => {
  assertRed(makeTree({ 'src/services/svc.ts': 'export const s = (n: string) => import(n)\n' }), 'ARCH-DYNAMIC', 'src/services/svc.ts:1')
  assertRed(makeTree({ 'src/services/svc.ts': "export const s = () => import('./a' + 'b')\n" }), 'ARCH-DYNAMIC', 'src/services/svc.ts:1')
  assertRed(makeTree({ 'src/services/svc.ts': 'const r = require(name)\nexport const s = r\n' }), 'ARCH-DYNAMIC', 'src/services/svc.ts:1')
  const ok = makeTree({ 'src/services/svc.ts': "export const s = 'Choose how to import (merge)'\nexport const l = () => import('./limits.js')\n" })
  assert.equal(run(ok).code, 0)
})

test('[7] ARCH-CONTRACTS-INBOUND：contracts 反向依赖上层 / 平台库变红', () => {
  assertRed(makeTree({ 'src/services/contracts/chat.ts': "import { LIMITS } from '../limits.js'\nexport const c = LIMITS\n" }), 'ARCH-CONTRACTS-INBOUND', 'src/services/contracts/chat.ts:1')
  assertRed(makeTree({ 'src/services/contracts/chat.ts': "import React from 'react'\nexport const c = React\n" }), 'ARCH-CONTRACTS-INBOUND', 'src/services/contracts/chat.ts:1')
  assertRed(makeTree({ 'src/services/contracts/api.ts': "export type { Chat } from '../../components/Ok.js'\n" }), 'ARCH-CONTRACTS-INBOUND', 'src/services/contracts/api.ts:1')
})

test('[8] ARCH-SVC-NO-UI：services 依赖 app / components / styles 变红', () => {
  for (const target of ['../components/Ok.js', '../app/App.js']) {
    assertRed(makeTree({ 'src/services/svc.ts': `import { x } from '${target}'\nexport const s = x\n` }), 'ARCH-SVC-NO-UI', 'src/services/svc.ts:1')
  }
})

test('[8b] ARCH-BIZ-NO-UI：业务层（features/services/infrastructure）反向 import presentation / apps/mobile 变红', () => {
  // Issue #13：UI 只依赖业务，业务不依赖 UI。三处业务目录 × 两类上层目标，逐格证明会红。
  const ui = {
    'src/presentation/sessions/index.ts': 'export const createSessionsScreen = () => 1\n',
    'apps/mobile/src/presentation/sessions/index.ts': 'export const useSessionsScreen = () => 1\n',
  }
  const biz = { 'src/features/leak.ts': '../presentation/sessions/index.js', 'src/services/leak.ts': '../presentation/sessions/index.js', 'src/infrastructure/leak.ts': '../presentation/sessions/index.js' }
  for (const [file, target] of Object.entries(biz)) {
    assertRed(makeTree({ ...ui, [file]: `import { createSessionsScreen } from '${target}'\nexport const l = createSessionsScreen\n` }), 'ARCH-BIZ-NO-UI', `${file}:1`)
  }
  // 业务层 import 移动端壳同样违规（这条堵的是「UI 逻辑住在 apps/mobile，业务再去拿」）。
  assertRed(
    makeTree({ ...ui, 'src/features/leak.ts': "import { useSessionsScreen } from '../../apps/mobile/src/presentation/sessions/index.js'\nexport const l = useSessionsScreen\n" }),
    'ARCH-BIZ-NO-UI',
    'src/features/leak.ts:1'
  )
})

test('[9] ARCH-UI-NO-INFRA：components/app 直接依赖 DB / 网络 / 原生桥变红', () => {
  const infra = {
    'src/services/api/client.ts': 'export const probe = 1\n',
    'src/services/ours/transport.ts': 'export const httpTransport = 1\n',
  }
  const lines = ["import { loadFile } from '../services/chat/db.js'", "import { probe } from '../services/api/client.js'", "import { httpTransport } from '../services/ours/transport.js'", "import { Capacitor } from '@capacitor/core'", "import { openDB } from 'idb'"]
  for (const line of lines) {
    assertRed(makeTree({ ...infra, 'src/components/Ok.tsx': `${line}\nexport const Ok = 1\n` }), 'ARCH-UI-NO-INFRA', 'src/components/Ok.tsx:1')
  }
  assertRed(makeTree({ 'src/app/App.tsx': "import { loadFile } from '../services/chat/db.js'\nexport const App = loadFile\n" }), 'ARCH-UI-NO-INFRA', 'src/app/App.tsx:1')
})

const DB_IMPORT = { 'src/components/Ok.tsx': "import { loadFile } from '../services/chat/db.js'\nexport const Ok = loadFile\n" }
const ENTRY = { rule: 'ARCH-UI-NO-INFRA', file: 'src/components/Ok.tsx', detail: 'src/services/chat/db.ts', max: 1, reason: '旧代码存量，迁移后删除' }
const GOV = 'scripts/check-architecture.mjs:0'

test('[10] allowlist：登记的存量放行并计数；新增违规 / 超上限 / 过期 / 缺理由 / 通配 都变红', () => {
  const dir = makeTree(DB_IMPORT)
  const ok = run(dir, allowFile(dir, [ENTRY], { 'ARCH-UI-NO-INFRA': 1 }))
  assert.equal(ok.code, 0, ok.out)
  assert.match(ok.out, /allowlist 放行 1 处/)

  // 新增一处未登记的违规：不能靠已有条目放行
  const more = makeTree({ 'src/components/Ok.tsx': `${DB_IMPORT['src/components/Ok.tsx']}import { openDB } from 'idb'\n` })
  assertRed(more, 'ARCH-UI-NO-INFRA', 'src/components/Ok.tsx:3', allowFile(more, [ENTRY], { 'ARCH-UI-NO-INFRA': 1 }))

  // 条目数超过上限（上限只能减）
  assertRed(dir, 'ARCH-ALLOWLIST', GOV, allowFile(dir, [ENTRY], { 'ARCH-UI-NO-INFRA': 0 }))
  // 过期条目：违规已修，条目必须删
  const fixed = makeTree()
  assertRed(fixed, 'ARCH-ALLOWLIST', GOV, allowFile(fixed, [ENTRY], { 'ARCH-UI-NO-INFRA': 1 }))
  // 缺理由 / 通配 / 重复
  assertRed(dir, 'ARCH-ALLOWLIST', GOV, allowFile(dir, [{ ...ENTRY, reason: '' }], { 'ARCH-UI-NO-INFRA': 1 }))
  assertRed(dir, 'ARCH-ALLOWLIST', GOV, allowFile(dir, [{ ...ENTRY, file: 'src/components/**' }], { 'ARCH-UI-NO-INFRA': 1 }))
  assertRed(dir, 'ARCH-ALLOWLIST', GOV, allowFile(dir, [ENTRY, ENTRY], { 'ARCH-UI-NO-INFRA': 2 }))
})

test('[11] 失败关闭：扫描范围异常 / 解析不到 / 缺 src → exit 2（不是静默通过）', () => {
  const fewPure = makeTree({ [A]: null, 'src/services/chat/pure/b.ts': null, 'src/services/chat/pure/c.ts': null, 'src/services/chat/pure/d.ts': null })
  assert.equal(run(fewPure).code, 2)
  const noContracts = makeTree({ 'src/services/contracts/chat.ts': null })
  assert.equal(run(noContracts).code, 2)
  const unresolved = makeTree({ 'src/services/svc.ts': "import { x } from './nope.js'\nexport const s = x\n" })
  const r = run(unresolved)
  assert.equal(r.code, 2)
  assert.match(r.out, /nope\.js/)
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'arch-guard-'))
  fixtures.push(empty)
  assert.equal(run(empty).code, 2)
})

test('[12] 修复违规样例后恢复通过（负控可逆，证明红不是样例本身坏了）', () => {
  const dir = makeTree({ [A]: "import React from 'react'\nexport const a = 1\n" })
  assert.equal(run(dir).code, 1)
  fs.writeFileSync(path.join(dir, A), 'export const a = 1\n')
  assert.equal(run(dir).code, 0)
})

test('[13] 真实仓库：check:architecture exit 0，且 allowlist 数量与上限一致、每条都写明了命中次数', () => {
  const r = exec([])
  assert.equal(r.code, 0, r.out)
  assert.match(r.out, /check:architecture PASS/)
  assert.match(r.out, /规则 11 条/) // Issue #13 新增 ARCH-BIZ-NO-UI：10 → 11
  // 条目额度：每条必须写明 max（正整数），且各规则条目数正好用满上限（9/9，只减不增；
  // W8-01 删掉了 pureSessions.ts 的 ARCH-PURE-NONDET 条目，日界改为注入，故 10 → 9）
  // W8-01 删 ARCH-PURE-NONDET、W8-02/W8-03 删掉全部 9 条 ARCH-UI-NO-INFRA：存量豁免 10 → 0。
  // 上限只能减不能增，所以钉死 0：新增违规不得靠加条目放行。
  assert.equal(arch.ALLOWLIST.length, 0, '存量豁免必须清零')
  assert.equal(arch.ALLOWLIST.reduce((n, e) => n + e.max, 0), 0)
  assert.deepEqual(arch.ALLOW_MAX, { 'ARCH-UI-NO-INFRA': 0 })
})

// ───────────── C6-fix：纯度守卫（非确定性 / 平台全局 / 显式纯文件清单）─────────────
const NONDET = [
  ['new Date', 'export const t = new Date(1)'],
  ['Date()', 'export const t = Date()'],
  ['Date.now', 'export const t = Date.now()'],
  ['Math.random', 'export const t = Math.random()'],
  ['Math[random]', "export const t = Math['random']()"],
  ['performance', 'export const t = performance.now()'],
  ['crypto', 'export const t = crypto.randomUUID()'],
  ['setTimeout', 'export const t = setTimeout(() => 1, 0)'],
  ['setInterval', 'export const t = setInterval(() => 1, 5)'],
  ['setImmediate', 'export const t = setImmediate(() => 1)'],
  ['globalThis.Date', 'export const t = globalThis.Date.now()'],
  ['globalThis[Date]', "export const t = globalThis['Date'].now()"],
  ['self.setTimeout', 'export const t = self.setTimeout(() => 1, 0)'],
  ['window?.setTimeout', 'export const t = window?.setTimeout(() => 1, 0)'],
  ['eval', "export const t = eval('1')"],
  ['new Function', "export const t = new Function('return 1')"],
  ['Function(', "export const t = Function('return 1')"],
  ['模板 ${} 内', 'export const t = `${Date.now()}`'],
]
const GLOBALS_BAD = [
  ['裸 window', 'export const t = typeof window'],
  ['window["x"]', "export const t = window['innerWidth']"],
  ['window?.x', 'export const t = window?.innerWidth'],
  ['globalThis[...]', "export const t = globalThis['localStorage']"],
  ['裸 document', 'export const t = [document]'],
  ['fetch', 'export const t = fetch'],
  ['globalThis.fetch', 'export const t = globalThis.fetch'],
]
const PURE_TARGETS = ['src/services/chat/pure/b.ts', 'src/services/chat/pureMessages.ts', 'src/services/chat/pureSessions.ts']

test('[14] ARCH-PURE-NONDET：时钟/随机/定时器/eval 在 pure/ 与显式纯文件清单里逐个变红', () => {
  for (const file of PURE_TARGETS) {
    for (const [label, code] of NONDET) {
      const dir = makeTree({ [file]: `${code}\n` })
      const { code: exit, out } = run(dir)
      assert.equal(exit, 1, `${file} ${label} 应变红：\n${out}`)
      assert.match(out, new RegExp(`${file}:1  ARCH-PURE-(NONDET|GLOBAL)`), `${file} ${label}：\n${out}`)
      // 不经全局对象前缀的写法必须归到 NONDET；globalThis/self/window 前缀至少被 GLOBAL 或 NONDET 拦下
      if (!/^(globalThis|self|window)/.test(label)) assert.ok(out.includes(`${file}:1  ARCH-PURE-NONDET`), `${file} ${label} 应为 NONDET：\n${out}`)
    }
  }
})

test('[15] ARCH-PURE-GLOBAL：裸全局 / 方括号 / 可选链 / fetch 变红（含显式纯文件清单）', () => {
  for (const file of PURE_TARGETS) {
    for (const [label, code] of GLOBALS_BAD) {
      const dir = makeTree({ [file]: `${code}\n` })
      const { code: exit, out } = run(dir)
      assert.equal(exit, 1, `${file} ${label} 应变红：\n${out}`)
      assert.ok(out.includes(`${file}:1  ARCH-PURE-GLOBAL`), `${file} ${label}：\n${out}`)
    }
  }
})

test('[16] 纯度守卫不误报：注释 / 字符串 / 正则字面量 / 属性名 / 注入参数里的同名词', () => {
  const clean = [
    '// Date.now() window setTimeout\n/* new Date() globalThis */\nexport const a = 1',
    "export const a = 'Date.now() window[x] new Function'\nexport const b = \"setTimeout eval\"",
    'export const a = `Date.now() window ${1 + 1} Math.random`',
    "export const a = /['\"]window/.test('x')\nexport const b = 2",
    'export const a = { createdAt: 1, updatedAt: 2 }\nexport const b = a.createdAt + mydate + isDated',
    'export const f = (now: () => number, setTimer: (fn: () => void, ms: number) => void) => setTimer(() => now(), 1)',
    'export const a = x.performance + obj.crypto + o.Date + o.window',
    "export const a = 'x'\n// 以下是 Datetime、selfie、windowing\nexport const Dated = a, selfish = 1",
  ]
  for (const code of clean) {
    for (const file of PURE_TARGETS) {
      const dir = makeTree({ [file]: `${code}\n` })
      const { code: exit, out } = run(dir)
      assert.equal(exit, 0, `${file} 误报：${code}\n${out}`)
    }
  }
})

test('[17] 模板字符串 ${} 里的违规仍抓到，且违规行号不被前面的多行字符串/注释带偏', () => {
  const dir = makeTree({ [A]: "/* a\nb */\nexport const t = `line\n${Date.now()}`\n" })
  assertRed(dir, 'ARCH-PURE-NONDET', `${A}:4`)
})

test('[18] 显式纯文件清单：文件缺失 → exit 2（失败关闭）；非 pure 文件里的 Date 不受该规则约束', () => {
  const missing = makeTree({ 'src/services/chat/pureSessions.ts': null })
  const r = run(missing)
  assert.equal(r.code, 2)
  assert.match(r.out, /pureSessions\.ts/)
  const ok = makeTree({ 'src/services/svc.ts': 'export const s = Date.now()\n' })
  assert.equal(run(ok).code, 0)
})

test('[19] 纯度 allowlist：登记后放行；超上限、过期、新增同类命中仍红', () => {
  const file = 'src/services/chat/pureSessions.ts'
  const entry = { rule: 'ARCH-PURE-NONDET', file, detail: 'Date', max: 1, reason: '本地时区取日界，后续改注入' }
  const dir = makeTree({ [file]: 'export const t = new Date(1).setHours(0)\n' })
  assert.equal(run(dir, allowFile(dir, [entry], { 'ARCH-PURE-NONDET': 1 })).code, 0)
  assertRed(dir, 'ARCH-ALLOWLIST', GOV, allowFile(dir, [entry], { 'ARCH-PURE-NONDET': 0 }))
  // 同文件新增另一类（Math.random）不能靠 Date 条目放行
  const more = makeTree({ [file]: 'export const t = new Date(1).setHours(0)\nexport const r = Math.random()\n' })
  assertRed(more, 'ARCH-PURE-NONDET', `${file}:2`, allowFile(more, [entry], { 'ARCH-PURE-NONDET': 1 }))
  // 违规已修 → 条目过期
  const fixed = makeTree()
  assertRed(fixed, 'ARCH-ALLOWLIST', GOV, allowFile(fixed, [entry], { 'ARCH-PURE-NONDET': 1 }))
})

// ───────────── review-p2-unified-rereview：allowlist 从「文件+规则」升级为「文件+规则+最多命中次数」─────────────
test('[20] allowlist 额度：同文件同规则的第二次命中不得被一条 max=1 的条目一起放行', () => {
  const file = 'src/services/chat/pureSessions.ts'
  const entry = { rule: 'ARCH-PURE-NONDET', file, detail: 'Date', max: 1, reason: '本地时区取日界，后续改注入' }
  const caps = { 'ARCH-PURE-NONDET': 1 }
  // 1 处命中：额度正好用满 → 绿
  const one = makeTree({ [file]: 'export const t = new Date(1).setHours(0)\n' })
  assert.equal(run(one, allowFile(one, [entry], caps)).code, 0)
  // 同文件再叠 3 处同类命中：旧口径（按文件+规则放行）会全部放行 → 现在必须红，且只放行额度内那 1 处
  const four = makeTree({ [file]: 'export const t = new Date(1)\nexport const a = Date.now()\nexport const b = Date.now()\nexport const c = Date.now()\n' })
  const r = run(four, allowFile(four, [entry], caps))
  assert.equal(r.code, 1, `3 处超额命中必须红：\n${r.out}`)
  for (const line of [2, 3, 4]) assert.ok(r.out.includes(`${file}:${line}  ARCH-PURE-NONDET`), `第 ${line} 行必须报红：\n${r.out}`)
  assert.ok(!r.out.includes(`${file}:1  ARCH-PURE-NONDET`), `额度内第 1 处仍应放行：\n${r.out}`)
  // 声明次数与实际吻合（4 处 → max=4）才放行：证明拦的是「次数」而不是同类一律禁
  assert.equal(run(four, allowFile(four, [{ ...entry, max: 4 }], caps)).code, 0)
})

test('[21] allowlist 次数治理：缺 max / 非正整数 / 声明次数虚高 都变红', () => {
  const dir = makeTree(DB_IMPORT)
  const caps = { 'ARCH-UI-NO-INFRA': 1 }
  const base = { rule: 'ARCH-UI-NO-INFRA', file: 'src/components/Ok.tsx', detail: 'src/services/chat/db.ts', reason: '旧存量' }
  assertRed(dir, 'ARCH-ALLOWLIST', GOV, allowFile(dir, [base], caps)) // 缺 max
  assertRed(dir, 'ARCH-ALLOWLIST', GOV, allowFile(dir, [{ ...base, max: 1.5 }], caps)) // 非正整数
  assertRed(dir, 'ARCH-ALLOWLIST', GOV, allowFile(dir, [{ ...base, max: 3 }], caps)) // 声明 3 处、实际 1 处
  assert.match(run(dir, allowFile(dir, [{ ...base, max: 3 }], caps)).out, /实际只有 1 处/)
})
