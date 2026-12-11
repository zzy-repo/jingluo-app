// [layer: unit | dependencies: none | no build, browser, network or Android]
//
// guard WP：scripts/check-ui-layer-boundaries.mjs 的负控（Issue #18 门禁部分）。
//
//   node --test tests/unit/guard-ui-layer-boundaries.test.mjs
//
// 为什么必须有这一层：静态门禁最坏的形态是「跑起来、永远是绿的、没人发现它其实一条都没查」。
// 所以每条规则都用临时目录里**构造出来的必违规文件**证明它真的会变红（exit 1，且输出里带
// `file:line  RULE-ID`），再用「干净的 / 合法的」样例证明它不误报；
// 适配器豁免有正反两控（同一个 expo import 放进 *Port*.ts 绿、放进 use*.ts 红）；
// 扫描范围异常（目录缺失 / ViewModel 数量骤降）按工具故障 exit 2，失败关闭而不是静默变绿。
// 最后对真实仓库跑一次：只要求「扫到的文件集非空 + 命中只可能是这三条规则」，**不**要求 exit 0
// ——现在 apps/mobile 里有一批存量红点正由 ui-split / ui-clean 清理，要求全绿等于让守卫不允许
// 代码处于「正在被清理」的真实状态。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const gate = await import(pathToFileURL(path.join(ROOT, 'scripts', 'check-ui-layer-boundaries.mjs')).href)
const { main, RULES } = gate

const PRES = 'apps/mobile/src/presentation'
const APP = 'apps/mobile/app'
const UI_NATIVE = 'packages/ui-native/src'
const PLATFORM_INFRA = 'apps/mobile/src/infrastructure/platform'

// 干净树：presentation 6 个（其中 3 个 *ViewModel.ts、1 个适配器、1 个端口文件）、app 2 个、
// ui-native 2 个，刚好越过 CONFIG.min 的下限（presentation ≥5 / ViewModel ≥3 / app ≥2 / ui-native ≥2）。
// ui-native 根必须存在：UI-PLATFORM-API 有一半的扫描面在那里，缺了它就是空转跑绿。
const CLEAN = {
  [`${PRES}/chat/ChatWorkbench.tsx`]: "import { chatViewModel } from './chatViewModel.js'\nexport const ChatWorkbench = chatViewModel\n",
  [`${PRES}/chat/chatViewModel.ts`]: 'export const chatViewModel = (nowMs: number) => ({ nowMs })\n',
  [`${PRES}/accounts/loginViewModel.ts`]: 'export const loginViewModel = (email: string) => ({ email })\n',
  [`${PRES}/models/modelsViewModel.ts`]: 'export const modelsViewModel = (ids: string[]) => ids.length\n',
  [`${PRES}/accounts/expoSecureStoreKv.ts`]: 'export const kv = { get: async () => null }\n',
  [`${PRES}/chat/chatScreenPorts.ts`]: 'export interface ChatScreenPorts { save(name: string): Promise<void> }\n',
  [`${APP}/index.tsx`]: "import { ChatWorkbench } from '../src/presentation/chat/ChatWorkbench.js'\nexport default ChatWorkbench\n",
  [`${APP}/_layout.tsx`]: 'export default () => null\n',
  [`${UI_NATIVE}/components/Button.tsx`]: "import { Pressable } from 'react-native'\nexport const Button = Pressable\n",
  [`${UI_NATIVE}/theme/tokens.ts`]: 'export const tokens = { space: { md: 8 } }\n',
}

const fixtures = []
const makeTree = (overrides = {}) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-layers-guard-'))
  fixtures.push(dir)
  for (const [file, text] of Object.entries({ ...CLEAN, ...overrides })) {
    if (text === null) continue
    const abs = path.join(dir, file)
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    fs.writeFileSync(abs, text)
  }
  return dir
}

// 进程内调用 main（沙箱/CI 里不依赖 child_process），out 汇总 stdout+stderr
const run = (dir, extra = []) => {
  const lines = []
  const code = main(['--root', dir, ...extra], { out: (l) => lines.push(l), err: (l) => lines.push(l) })
  return { code, out: lines.join('\n') }
}

/** 断言：exit 1，且输出里有 `<file>:<line>  <rule>` */
const assertRed = (dir, rule, where, extra = []) => {
  const { code, out } = run(dir, extra)
  assert.equal(code, 1, `应为 exit 1（${where}）：\n${out}`)
  assert.ok(out.includes(`${where}  ${rule}`), `缺少 "${where}  ${rule}"：\n${out}`)
  return out
}

const assertGreen = (dir, why) => {
  const { code, out } = run(dir)
  assert.equal(code, 0, `${why} ↓\n${out}`)
  assert.match(out, /check:ui-layers PASS/)
  return out
}

process.on('exit', () => {
  for (const dir of fixtures) fs.rmSync(dir, { recursive: true, force: true })
})

const WORKBENCH = `${PRES}/chat/ChatWorkbench.tsx`
const VM = `${PRES}/chat/chatViewModel.ts`

test('[0] 规则清单与干净样例（适配器文件不含违规写法则不需要豁免）→ exit 0', () => {
  assert.deepEqual(RULES.map((r) => r.id), ['UI-PRES-LEAK', 'UI-VM-PURE', 'UI-ROUTE-NO-STORE', 'UI-PLATFORM-API', 'UI-PLATFORM-CAPABILITY'])
  const out = assertGreen(makeTree(), '干净样例必须绿')
  assert.match(out, /规则 5 条；扫描 10 个文件（presentation 6，ViewModel 3，app 2，ui-native 2，platform 0）/)
  assert.match(out, /各规则命中（含基线内）：\{"UI-PRES-LEAK":0,"UI-VM-PURE":0,"UI-ROUTE-NO-STORE":0,"UI-PLATFORM-API":0,"UI-PLATFORM-CAPABILITY":0\}/)
  assert.match(out, /适配器豁免 0 处/)
  assert.match(out, /平台适配层豁免 0 处/)
})

// ───────────────────────── UI-PRES-LEAK ─────────────────────────
test('[1] UI-PRES-LEAK：presentation 直接 import 五个平台模块（含子路径 / require / 动态 import）逐个变红', () => {
  const cases = [
    ["import * as FileSystem from 'expo-file-system'", 'expo-file-system'],
    ["import * as FS from 'expo-file-system/legacy'", 'expo-file-system'],
    ["import * as DocumentPicker from 'expo-document-picker'", 'expo-document-picker'],
    ["import * as Sharing from 'expo-sharing'", 'expo-sharing'],
    ["import { getItemAsync } from 'expo-secure-store'", 'expo-secure-store'],
    ["import type { DB } from 'expo-sqlite'", 'type-only 同样算'],
    ["const db = require('expo-sqlite')", 'require 同样算'],
    ["const load = () => import('expo-file-system')", '字面量动态 import 同样算'],
  ]
  for (const [line, label] of cases) {
    assertRed(makeTree({ [WORKBENCH]: `${line}\nexport const ChatWorkbench = 1\n` }), 'UI-PRES-LEAK', `${WORKBENCH}:1`)
    assert.ok(label)
  }
})

test('[2] UI-PRES-LEAK：presentation 直接用 fetch( / localStorage / indexedDB 变红（行号准确）', () => {
  const cases = [
    ['const r = await fetch(url)', 'fetch('],
    ['const t = localStorage.getItem("k")', 'localStorage'],
    ['const t = indexedDB.open("k")', 'indexedDB'],
  ]
  for (const [code, label] of cases) {
    const out = assertRed(makeTree({ [WORKBENCH]: `export const x = 1\n${code}\n` }), 'UI-PRES-LEAK', `${WORKBENCH}:2`)
    assert.ok(out.includes(label), `${label} 应出现在输出里：\n${out}`)
  }
})

test('[3] UI-PRES-LEAK 不误报：注释 / 字符串 / refetch( / 端口对象上的 .fetch( / 属性访问', () => {
  const clean = [
    "// import * as FS from 'expo-file-system' —— 只写在注释里\nexport const a = 1",
    "/* expo-sqlite / indexedDB / localStorage 都是注释 */\nexport const a = 1",
    "export const a = 'fetch( localStorage indexedDB expo-sharing'",
    'export const a = `fetch(${1})`',
    'export const reload = () => { refetch(); prefetch(); a.fetch(1); psp.fetch(url) }',
    'export const a = obj.localStorage + obj.indexedDB',
    "import { ChatScreenPorts } from './chatScreenPorts.js'\nexport type P = ChatScreenPorts",
  ]
  for (const code of clean) assertGreen(makeTree({ [WORKBENCH]: `${code}\n` }), `误报：${code}`)
})

test('[4] UI-PRES-LEAK 适配器豁免：同一个 expo import —— *Port*.ts / *Adapter*.ts 绿，use*.ts / *Store.ts / *.tsx 红', () => {
  const body = "import * as FileSystem from 'expo-file-system'\nexport const write = (p: string) => FileSystem.writeAsStringAsync(p, '')\n"
  // 适配器实现文件：允许（但豁免必须显式打到 stdout，不能静默）
  for (const file of [`${PRES}/settings/ArchiveStorageAdapter.ts`, `${PRES}/settings/ArchivePort.ts`]) {
    const out = assertGreen(makeTree({ [file]: body }), `适配器 ${file} 应豁免`)
    assert.match(out, /适配器豁免 1 处/)
    assert.ok(out.includes(file), `豁免清单必须点名 ${file}：\n${out}`)
  }
  // 形状差不多的普通文件一律不豁免：钩子 / 小写 ports.ts / *Store.ts / 视图
  for (const file of [
    `${PRES}/settings/useDataManagement.ts`,
    `${PRES}/settings/ports.ts`,
    `${PRES}/accounts/secureSessionStore.ts`,
    `${PRES}/settings/DataManagement.tsx`,
  ]) {
    assertRed(makeTree({ [file]: body }), 'UI-PRES-LEAK', `${file}:1`)
  }
})

// ───────────────────────── UI-VM-PURE ─────────────────────────
test('[5] UI-VM-PURE：ViewModel 里的 react-native / expo / Platform.OS / Date.now / Math.random / fetch( 逐个变红', () => {
  const cases = [
    ["import { View } from 'react-native'", 1, 'react-native'],
    ["import * as Expo from 'expo'", 1, 'expo'],
    // expo-* 前缀也归 'expo'（expo-secure-store / expo-modules-core 同样不许进 ViewModel）
    ["import { Platform } from 'expo-modules-core'", 1, 'expo-modules-core'],
    ['export const os = Platform.OS', 1, 'Platform.OS'],
    ['export const os = Platform?.OS', 1, 'Platform.OS'],
    ['export const t = Date.now()', 1, 'Date.now'],
    ['export const r = Math.random()', 1, 'Math.random'],
    ['export const f = () => fetch(url)', 1, 'fetch('],
  ]
  for (const [code, line, label] of cases) {
    const out = assertRed(makeTree({ [VM]: `${code}\nexport const v = 1\n` }), 'UI-VM-PURE', `${VM}:${line}`)
    assert.ok(out.includes(label), `${label} 应出现在输出里：\n${out}`)
  }
})

test('[6] UI-VM-PURE 只管 *ViewModel.ts：同样写法放在屏幕/普通模块里不算这条（另由别的规则管）', () => {
  const code = "import { Platform } from 'react-native'\nexport const t = Date.now()\n"
  assertGreen(makeTree({ [`${PRES}/chat/ChatWorkbench.tsx`]: code }), '非 ViewModel 不应命中 UI-VM-PURE')
  assertGreen(makeTree({ [`${PRES}/chat/chatScreenModel.ts`]: code }), '非 ViewModel 不应命中 UI-VM-PURE')
  // 纯函数 ViewModel 的合法写法（时间由事件携带、随机数由端口传入）也必须绿
  assertGreen(makeTree({ [VM]: 'export const v = (nowMs: number, rnd: () => number) => ({ nowMs, r: rnd() })\n' }), 'ViewModel 合法写法应绿')
})

// ───────────────────────── UI-ROUTE-NO-STORE ─────────────────────────
test('[7] UI-ROUTE-NO-STORE：app/** 里四种真实写法的 container.ports.features 都变红', () => {
  const cases = [
    'const s = container.ports.features.sessions.store',
    'const s = container?.ports.features.sessions.store',
    'const s = environment.ports.features.sessions.store',
    'const s = runtime.container?.ports.features.settings.store',
    'const models = container.ports.features.models',
  ]
  for (const code of cases) {
    assertRed(makeTree({ [`${APP}/index.tsx`]: `export const f = () => {\n  ${code}\n}\n` }), 'UI-ROUTE-NO-STORE', `${APP}/index.tsx:2`)
  }
})

test('[8] UI-ROUTE-NO-STORE 不误报：注释、字符串、单个端口（clock / generateSessionTitle）不判红', () => {
  const clean = [
    '// 这里以前是 const s = container.ports.features.sessions.store，已交回屏幕\nexport const f = () => 1',
    "export const doc = 'container.ports.features.sessions.store 是装配层的写法'",
    'export const now = () => container.ports.clock.now()',
    'export const gen = () => container.ports.generateSessionTitle(1)',
  ]
  for (const code of clean) assertGreen(makeTree({ [`${APP}/index.tsx`]: `${code}\n` }), `误报：${code}`)
})

// ───────────────────────── 工具故障 / 真实仓库 ─────────────────────────
test('[9] 扫描范围异常按工具故障 exit 2：缺 app/ 目录、ViewModel 数量骤降都不许静默变绿', () => {
  const noApp = makeTree({ [`${APP}/index.tsx`]: null, [`${APP}/_layout.tsx`]: null })
  const r1 = run(noApp)
  assert.equal(r1.code, 2, `缺 app/ 应 exit 2：\n${r1.out}`)
  assert.match(r1.out, /app\//)

  const fewVm = makeTree({
    [`${PRES}/chat/chatViewModel.ts`]: null,
    [`${PRES}/accounts/loginViewModel.ts`]: null,
    [`${PRES}/accounts/RegisterScreen.tsx`]: 'export const RegisterScreen = 1\n',
    [`${PRES}/accounts/TwoFactorScreen.tsx`]: 'export const TwoFactorScreen = 1\n',
  })
  const r2 = run(fewVm)
  assert.equal(r2.code, 2, `ViewModel 骤降应 exit 2：\n${r2.out}`)
  assert.match(r2.out, /ViewModel/)
})

test('[10] 真实仓库：扫描集非空，命中只可能是这五条规则，退出码不许是工具故障 2', () => {
  const { code, out } = run(ROOT)
  assert.ok(code === 0 || code === 1, `真实仓库只能 0/1，收到 ${code}：\n${out}`)
  const stats = out.match(/扫描 (\d+) 个文件（presentation (\d+)，ViewModel (\d+)，app (\d+)，ui-native (\d+)，platform (\d+)）/)
  assert.ok(stats, `缺少统计行（守卫可能在空转）：\n${out}`)
  const ids = RULES.map((r) => r.id)
  const hitRules = [...out.matchAll(/^\S+:\d+\s+(\S+)\s+/gm)].map((m) => m[1])
  for (const id of hitRules) assert.ok(ids.includes(id), `出现了未知规则号 ${id}：\n${out}`)
  if (code === 1) assert.ok(hitRules.length > 0, 'exit 1 必须有具体命中行')
})

// ───────────────────────── UI-PLATFORM-API ─────────────────────────
const BACK_HANDLER_BODY = "import { BackHandler } from 'react-native'\nexport const useFoo = () => BackHandler.addEventListener('hardwareBackPress', () => true)\n"

test('[11] UI-PLATFORM-API 合规模板：适配器（*Port.ts）与平台适配层（infrastructure/platform/**）里同一写法 → 0 finding，且豁免点名到 stdout', () => {
  // 口径 1：基名以 Port 结尾（区分大小写）→ 豁免，但豁免必须点名（不许静默消失）。
  // 注意：导入 + 调用点共 2 处命中，全部进豁免清单 —— 这正是「豁免生效」的证据。
  const portFile = `${PRES}/settings/BackGesturePort.ts`
  const r1 = run(makeTree({ [portFile]: BACK_HANDLER_BODY }))
  assert.equal(r1.code, 0, `*Port.ts 必须豁免：\n${r1.out}`)
  assert.ok(!r1.out.includes(' UI-PLATFORM-API '), `适配器文件不该出现违规行：\n${r1.out}`)
  assert.match(r1.out, /适配器豁免 2 处/)
  assert.ok(r1.out.includes(`${portFile}:1 BackHandler`) && r1.out.includes(`${portFile}:2 BackHandler`), `豁免清单必须点名到行：\n${r1.out}`)

  // 口径 3：目录口径 —— apps/mobile/src/infrastructure/platform/** 是平台适配层（按设计就碰 BackHandler）
  const infraFile = `${PLATFORM_INFRA}/backGesture.ts`
  const r2 = run(makeTree({ [infraFile]: BACK_HANDLER_BODY }))
  assert.equal(r2.code, 0, `平台适配层必须豁免：\n${r2.out}`)
  assert.match(r2.out, /平台适配层豁免 2 处/)
  assert.ok(r2.out.includes(`${infraFile}:2 BackHandler`), `平台适配层豁免清单必须点名：\n${r2.out}`)

  // 反向：同样写法放在普通屏幕 / 非 Port 名字的钩子 / 小写 ports.ts 里依然判红（豁免没有溢出）
  for (const file of [`${PRES}/settings/FooScreen.tsx`, `${PRES}/settings/useBackGesture.ts`, `${PRES}/settings/ports.ts`]) {
    assert.equal(run(makeTree({ [file]: BACK_HANDLER_BODY })).code, 1, `${file} 不该被豁免（小写 ports / 全局豁免是错的）`)
  }
})

test('[12] UI-PLATFORM-API 违规模板：FooScreen.tsx 的 import + BackHandler.addEventListener → 恰好 2 条 finding；`export *` 自 shell/adapters 单独 1 条', () => {
  const file = `${PRES}/settings/FooScreen.tsx`
  const out = assertRed(makeTree({ [file]: BACK_HANDLER_BODY }), 'UI-PLATFORM-API', `${file}:1`)
  const hits = [...out.matchAll(/^\S+:\d+\s+UI-PLATFORM-API\s+/gm)]
  assert.equal(hits.length, 2, `应该恰好 2 条（import 1 + 调用点 1）：\n${out}`)
  assert.ok(out.includes(`${file}:2  UI-PLATFORM-API`), `调用点行号必须准确：\n${out}`)
  assert.match(out, /FAIL：基线外新增 2 处违规/)

  // 子规则：presentation 里的 `export *` re-export 壳（import 侧只有相对路径，import 规则看不见它）
  const shell = `${PRES}/accounts/ShellKvPass.ts`
  const r2 = run(makeTree({ [shell]: "export * from '../../shell/adapters/expoSecureStoreKv.js'\n" }))
  assert.equal(r2.code, 1, `export * 自 shell/adapters 必须判红：\n${r2.out}`)
  assert.ok(r2.out.includes(`${shell}:1  UI-PLATFORM-API`), r2.out)
  assert.ok(r2.out.includes('把适配器实现整体转出去'), r2.out)

  // 子规则不误报：普通的相对导出 / 具名再导出不判红（具名 re-export 是已知未覆盖，见下一条用例）
  const ok = run(makeTree({ [`${PRES}/chat/index.ts`]: "export * from './ChatWorkbench.js'\n" }))
  assert.equal(ok.code, 0, `普通 export * 不该判红：\n${ok.out}`)
})

test('[13] UI-PLATFORM-API 假红模板：注释/字符串里写 BackHandler → 0 条；并如实断言「别名导入当前漏报」', () => {
  // blankCommentsAndStrings（本脚本用 check-architecture 的 codeOnly，同口径）抹掉注释与字面量内容：
  // 注释里写「不许用 BackHandler」、文案里写 'Share.share' 都不算违规。
  const commentOnly = [
    '// 不许用 BackHandler，也不要 Alert.alert( —— 只写在注释里',
    '/* Share.share / Linking.openURL 都是宿主能力 */',
    "export const note = 'BackHandler / Share.share / ToastAndroid 都是宿主能力，文案里出现不算违规'",
    "export const tpl = `Alert.alert(${1})`",
    'export const onBack = (p: { onHardwareBack(): void }) => p.onHardwareBack()',
  ].join('\n')
  const r = run(makeTree({ [`${PRES}/settings/FooScreen.tsx`]: `${commentOnly}\n` }))
  assert.equal(r.code, 0, `注释与字符串不该判红：\n${r.out}`)
  assert.match(r.out, /"UI-PLATFORM-API":0/)

  // 已知漏报（记账，不假装完备）：别名 / 二次赋值把符号藏起来后，调用点规则认不出。
  //   1. `import * as RN` 的 import 子句里没有宿主符号 → import 规则不命中；
  //   2. `const A = RN.Alert` 之后是 `A.alert(` → 调用点规则只认字面写法，也不命中。
  const alias = "import * as RN from 'react-native'\nconst A = RN.Alert\nconst { BackHandler: hardwareBack } = RN\nexport const confirm = () => A.alert('t', 'm')\nexport const exit = () => hardwareBack.exitApp()\n"
  const r2 = run(makeTree({ [`${PRES}/settings/AliasScreen.tsx`]: alias }))
  assert.equal(r2.code, 0, `别名导入当前是「已知漏报」（见 scripts/check-ui-layer-boundaries.mjs 文件头），若哪天补上了就把这条改成断言判红：\n${r2.out}`)
  assert.match(r2.out, /"UI-PLATFORM-API":0/)
})

test('[14] 反向断言：扫仓库自身，UI-PLATFORM-API 的命中数（含基线）必须 > 0 —— 否则是死规则', () => {
  // 这条是「规则真的扫到了东西」的唯一证据：命中数 0 说明 import 类读错了文本（比如读了
  // blankCommentsAndStrings 之后的文本，说明符被抹空）或扫描根配错 —— 那种门禁永远是绿的。
  const baselineFile = path.join(ROOT, 'scripts', 'baselines', 'ui-layer-boundaries.json')
  const { code, out } = run(ROOT, ['--baseline', baselineFile])
  assert.ok(code === 0 || code === 1, `真实仓库只能 0/1，收到 ${code}：\n${out}`)
  const m = out.match(/各规则命中（含基线内）：(\{[^\n]*\})/)
  assert.ok(m, `缺少统计行（守卫可能在空转）：\n${out}`)
  const perRule = JSON.parse(m[1])
  assert.ok(perRule['UI-PLATFORM-API'] > 0, `UI-PLATFORM-API 在真实仓库里必须命中 >0，否则规则没扫到东西：\n${out}`)
  // 基线是启用状态：命中要么落在「基线内」，要么落在违规行里，不会被静默吞掉
  assert.match(out, /棘轮基线 scripts\/baselines\/ui-layer-boundaries\.json：条目 (\d+) 条，命中 \d+ 处/)
  const known = Number(out.match(/基线内（已知存量，见 [^）]*）：(\d+) 处/)?.[1] ?? 0)
  const total = Object.values(perRule).reduce((a, b) => a + b, 0)
  assert.ok(known <= total, `基线内命中 ${known} 处不应超过总命中 ${total} 处：\n${out}`)
  if (code === 0) assert.equal(known, total, `exit 0 时全部命中都必须在基线内（否则有命中被吞或基线口径漏了）：\n${out}`)
})
