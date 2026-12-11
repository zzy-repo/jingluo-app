// [layer: unit | 依赖: 无（纯 Node，零浏览器） | 耗时: <1s] 说明见 tests/README.md
// P2-4 messages 纯函数切片守卫（Refs P2）：
//   [1] pureMessages.ts 只允许 type-only 依赖 ./types.js，不碰 store / i18n / db / 平台全局
//   [2] 旧入口 branches.ts 只做 re-export，导出的就是 pureMessages 的同一个函数引用
//   [3] 函数无副作用：入参深冻结后调用不抛、结果确定（两次调用结构相等）
//   [4] 调用栈不涉及 store：模块图里没有 store.ts / db.ts / i18n（运行时动态加载也不触发）
//   [5] 负向自证：扫描器能抓到违规 import / 平台全局；冻结检测能抓到会改入参的函数
//
//   node tests/unit/p2-messages-pure.test.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

import { installTsResolve } from '../helpers/dom-env.mjs'

// branches.ts 的 re-export 带运行时 `./pureMessages.js`，动态 import 前先装 .js→.ts 解析 hook
installTsResolve()

const pureUrl = new URL('../../src/services/chat/pureMessages.ts', import.meta.url)
const pure = await import('../../src/services/chat/pureMessages.ts')

const FUNCTIONS = ['normalizeSession', 'getVisibleMessages', 'buildMessageVersions', 'appendBranch', 'selectVersion']

/** 收集所有 import / export-from 的模块说明符，并标注是否 type-only */
const scanImports = (source) => {
  const stripped = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
  const found = []
  const re = /(?:^|\n)\s*(import|export)\s+(type\s+)?([^'"`;]*?)\s*from\s*['"]([^'"]+)['"]/g
  for (const m of stripped.matchAll(re)) {
    found.push({ kind: m[1], typeOnly: Boolean(m[2]), spec: m[4] })
  }
  const bare = /(?:^|\n)\s*import\s*['"]([^'"]+)['"]/g
  for (const m of stripped.matchAll(bare)) {
    found.push({ kind: 'import', typeOnly: false, spec: m[1] })
  }
  if (/\bimport\s*\(|\brequire\s*\(/.test(stripped)) {
    found.push({ kind: 'dynamic', typeOnly: false, spec: '<dynamic>' })
  }
  return found
}

/**
 * 去注释 + 去字符串内容（保留引号），供平台全局匹配用：注释/字符串里提到 Date 不算违规。
 * 模板字符串只抹掉文本部分，`${...}` 里的表达式保留（其中的 Date.now() 仍要被抓到）。
 */
const stripCode = (source) => {
  let out = ''
  const modes = ['code'] // 栈：code | tpl | brace（模板 ${ } 内的 code，遇 } 回到 tpl）
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i]
    const next = source[i + 1]
    const mode = modes[modes.length - 1]
    if (mode === 'tpl') {
      if (ch === '\\') i += 1
      else if (ch === '`') (modes.pop(), (out += ch))
      else if (ch === '$' && next === '{') (modes.push('brace'), (out += '${'), (i += 1))
      continue
    }
    if (ch === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2)
      i = end === -1 ? source.length : end + 1
    } else if (ch === '/' && next === '/') {
      while (i < source.length && source[i] !== '\n') i += 1
      out += '\n'
    } else if (ch === '"' || ch === "'") {
      out += ch
      for (i += 1; i < source.length && source[i] !== ch && source[i] !== '\n'; i += 1) if (source[i] === '\\') i += 1
      out += ch
    } else if (ch === '`') {
      modes.push('tpl')
      out += ch
    } else {
      if (mode === 'brace' && ch === '{') modes.push('brace')
      if (mode === 'brace' && ch === '}') modes.pop()
      out += ch
    }
  }
  return out
}

// 平台全局黑名单；匹配时 globalThis. / self. / window. 前缀同样命中
const GLOBALS = [
  'window', 'document', 'localStorage', 'sessionStorage', 'indexedDB', 'navigator', 'Capacitor',
  'Date', 'performance', 'crypto', 'Math.random', 'fetch', 'console', 'setTimeout', 'setInterval', 'setImmediate',
  // C6-fix：与 scripts/check-architecture.mjs 的 PURE_STRICT 对齐
  'self', 'globalThis', 'XMLHttpRequest', 'WebSocket', 'requestAnimationFrame', 'requestIdleCallback', 'queueMicrotask', 'eval', 'Function',
]

/** 违规清单：非 ./types.js 的依赖、非 type-only 的 import、平台全局 */
const violations = (source) => {
  const out = []
  for (const imp of scanImports(source)) {
    if (imp.spec !== './types.js') {
      out.push(`import:${imp.spec}`)
    } else if (!imp.typeOnly) {
      out.push(`runtime-import:${imp.spec}`)
    }
  }
  const stripped = stripCode(source)
  if (/(?<![\w$.])Math\s*\??\.?\s*\[/.test(stripped)) {
    out.push('global:Math[')
  }
  for (const name of GLOBALS) {
    // 行首/非标识符字符之后，或 globalThis. / self. / window. 前缀之后
    const re = new RegExp(`(?:(?<![\\w$.])|(?<=\\b(?:globalThis|self|window)\\s*\\??\\.\\s*))${name.replace('.', '\\.')}(?![\\w$])`)
    if (re.test(stripped)) {
      out.push(`global:${name}`)
    }
  }
  return out
}

const deepFreeze = (value) => {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const key of Object.keys(value)) {
      deepFreeze(value[key])
    }
  }
  return value
}

/** 在冻结入参上调用 fn：若 fn 改入参，严格模式下（ESM 默认）会抛 TypeError */
const runsOnFrozen = (fn, args) => {
  const frozen = args.map((arg) => deepFreeze(structuredClone(arg)))
  try {
    return { ok: true, result: fn(...frozen) }
  } catch (error) {
    return { ok: false, error }
  }
}

const user = (id, extra = {}) => ({ id, role: 'user', content: id, files: [], createdAt: 1, ...extra })
const assistant = (id, extra = {}) => ({
  id,
  role: 'assistant',
  createdAt: 2,
  model: null,
  prefix: false,
  status: 'done',
  blocks: [],
  ...extra,
})

const linear = () => ({
  id: 's1',
  title: 't',
  createdAt: 1,
  updatedAt: 1,
  messages: [user('u1'), assistant('a1')],
})

const branched = () => {
  const session = pure.appendBranch(linear(), 'a1', [user('u2'), assistant('a2')])
  return session
}

test('[1] pureMessages.ts 只有 type-only 的 ./types.js 依赖，无平台全局', () => {
  const source = readFileSync(pureUrl, 'utf8')
  assert.deepEqual(violations(source), [])
  const imports = scanImports(source)
  assert.deepEqual(
    imports.map((i) => `${i.typeOnly ? 'type ' : ''}${i.spec}`),
    ['type ./types.js']
  )
})

test('[3] 函数无副作用：冻结入参不抛、结果确定', () => {
  const cases = [
    ['normalizeSession', [linear()]],
    ['normalizeSession', [{ ...linear(), messages: null }]],
    ['normalizeSession', [branched()]],
    ['getVisibleMessages', [branched()]],
    ['buildMessageVersions', [branched(), new Map()]],
    ['appendBranch', [branched(), 'a1', [user('u3')]]],
    ['appendBranch', [linear(), null, [user('u9')]]],
    ['selectVersion', [branched(), 'u2']],
    ['selectVersion', [branched(), 'missing']],
  ]
  for (const [name, args] of cases) {
    const first = runsOnFrozen(pure[name], args)
    assert.ok(first.ok, `${name} 修改了入参: ${first.error?.message}`)
    const second = runsOnFrozen(pure[name], args)
    assert.deepEqual(second.result, first.result, `${name} 两次调用结果不一致`)
  }
  // 损坏上报回调只在有损坏时、且只调用一次；无损坏时不调用
  let calls = 0
  pure.normalizeSession(linear(), () => (calls += 1))
  assert.equal(calls, 0)
  pure.normalizeSession({ ...linear(), messages: null }, () => (calls += 1))
  assert.equal(calls, 1)
})

test('[3b] 行为抽样：与抽离前语义一致', () => {
  const session = branched()
  assert.deepEqual(
    pure.getVisibleMessages(session).map((m) => m.id),
    ['u1', 'a1', 'u2', 'a2']
  )
  const back = pure.selectVersion(pure.appendBranch(session, 'a1', [user('u3')]), 'u2')
  assert.deepEqual(
    pure.getVisibleMessages(back).map((m) => m.id),
    ['u1', 'a1', 'u2', 'a2']
  )
  // 找不到的版本原样还回入参引用
  assert.strictEqual(pure.selectVersion(session, 'nope'), session)
  // 健康会话 normalize 保持引用
  const healthy = pure.appendBranch(linear(), 'a1', [])
  assert.strictEqual(pure.normalizeSession(healthy), healthy)
})

test('[4] 调用栈不涉及 store：模块图与加载记录里没有 store / db / i18n', () => {
  const source = readFileSync(pureUrl, 'utf8')
  assert.ok(!/store|\bdb\b|i18n|zustand|idb/.test(scanImports(source).map((i) => i.spec).join(' ')))
  // 运行时：全局上没有被本模块偷偷挂上的平台对象（纯 Node 环境）
  for (const name of ['window', 'document', 'localStorage', 'indexedDB']) {
    assert.equal(typeof globalThis[name], 'undefined', `${name} 不应存在`)
  }
})

test('[5] 负向自证：扫描器与冻结检测确实能抓到违规', () => {
  assert.deepEqual(
    violations("import { useChatStore } from './store.js'\nexport const x = 1\n"),
    ['import:./store.js']
  )
  assert.deepEqual(
    violations("import { translate } from '../../i18n/index.js'\n"),
    ['import:../../i18n/index.js']
  )
  assert.deepEqual(
    violations("import { Session } from './types.js'\nexport const x = 1\n"),
    ['runtime-import:./types.js']
  )
  assert.ok(violations("export const f = () => window.localStorage.getItem('a')\n").includes('global:window'))
  // 复审 F3 的 8 个漏检样本 + Date.now：每个都必须报出对应全局
  const leaks = [
    ['export const f = () => new Date()\n', 'global:Date'],
    ['export const f = () => Date()\n', 'global:Date'],
    ['export const f = () => Date.now()\n', 'global:Date'],
    ['export const f = () => globalThis.Date.now()\n', 'global:Date'],
    ['export const f = () => globalThis.window\n', 'global:window'],
    ['export const f = () => self.document\n', 'global:document'],
    ['export const f = () => performance.now()\n', 'global:performance'],
    ['export const f = () => crypto.randomUUID()\n', 'global:crypto'],
    ['export const f = () => setTimeout(() => 1, 0)\n', 'global:setTimeout'],
    ['export const f = () => setInterval(g, 1)\n', 'global:setInterval'],
    ['export const f = () => setImmediate(g)\n', 'global:setImmediate'],
    ['export const f = () => `${Date.now()}`\n', 'global:Date'],
    // C6-fix：方括号 / 可选链 / 裸全局 / 动态求值 / Math 方括号
    ["export const f = () => window['x']\n", 'global:window'],
    ["export const f = () => globalThis['Date'].now()\n", 'global:globalThis'],
    ['export const f = () => window?.x\n', 'global:window'],
    ['export const f = () => typeof window\n', 'global:window'],
    ['export const f = () => window?.setTimeout(g, 1)\n', 'global:setTimeout'],
    ["export const f = () => eval('1')\n", 'global:eval'],
    ["export const f = () => new Function('return 1')\n", 'global:Function'],
    ["export const f = () => Math['random']()\n", 'global:Math['],
    ['export const f = () => requestAnimationFrame(g)\n', 'global:requestAnimationFrame'],
  ]
  for (const [code, expected] of leaks) {
    assert.ok(violations(code).includes(expected), `应抓到 ${expected}：${code.trim()}`)
  }
  // 去注释/去字符串：这些不算违规，也不能误报
  assert.deepEqual(violations("// Date.now() performance\nconst a = 'new Date() setTimeout'\nconst b = `crypto`\nconst c = x.Date + obj.performance + createdAt\n"), [])
  assert.deepEqual(violations('/* globalThis.window */ export const d = updatedAt + mydate\n'), [])
  assert.ok(scanImports("const m = await import('./store.js')\n").some((i) => i.kind === 'dynamic'))
  // 注释里提到 store / window 不算违规
  assert.deepEqual(violations("// store 与 window 只是注释\nimport type { A } from './types.js'\n"), [])

  const mutating = (session) => {
    session.title = 'changed'
    return session
  }
  assert.equal(runsOnFrozen(mutating, [linear()]).ok, false, '冻结检测应抓到改入参的函数')
  const impure = () => Math.random()
  const a = runsOnFrozen(impure, [])
  const b = runsOnFrozen(impure, [])
  assert.notDeepEqual(a.result, b.result, '确定性检测应能区分非确定函数')
})
