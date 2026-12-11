// [layer: unit | 纯 Node，零浏览器，不发网络请求 | 耗时: <1s]
//
// P3-e2：脱敏泄漏修复的细节断言（P3-e 合同只判「泄漏/不泄漏」，这里钉输出形态、误报、payload、幂等）。
//   log    = redact()            日志 / meta 字符串值
//   report = scrubReportText()   错误页「复制诊断信息」
//   export = redactExportText()  反馈导出文件
//   node --import ./tests/helpers/injected.mjs tests/unit/p3e2-redaction-leaks.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fixtureUrl, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve({
  stubs: [[/collector\.js$/, fixtureUrl('domain08-09/collector-stub.mjs')]],
})
const { redact, redactUrl, safeString, scrubReportText } = await loadTsModule(
  'src/services/diagnostics/redact.ts'
)
const { redactExportText } = await loadTsModule('src/services/diagnostics/export.ts')

// 文本入口共用的「泄漏样本 → 期望输出」（日志 / 错误页口径）
const TEXT_CASES = [
  ['access_token=ACCSECRET456&x=1', 'access_token=***&x=1'],
  ['apikey=APIKEYSECRET789 ok', 'apikey=*** ok'],
  ['API_KEY=UPPERSECRET1', 'API_KEY=***'],
  ['password=hunter2SECRET', 'password=***'],
  ['{"password":"hunter2SECRET","a":1}', '{"password":"***","a":1}'],
  ['jwt eyJhbGciOiJ.eyJzdWIiOiJ.SflKxwRJSMeKK end', 'jwt [TOKEN] end'],
  ['contact zhangsan.secret@example.com please', 'contact [EMAIL] please'],
  ['open C:\\Users\\zhangsan\\Documents\\plan.txt', 'open [PATH]/plan.txt'],
  ['open C:/Users/zhangsan/Documents/plan.txt.', 'open [PATH]/plan.txt.'],
  ['read /home/zhangsan/.ssh/id_rsa', 'read [PATH]'],
  ['read /Users/zhangsan/Library/notes/a.md', 'read [PATH]/a.md'],
  ['pick content://media/external/doc-SECRETID88/x.jpg', 'pick [PATH]/x.jpg'],
  ['pick file:///storage/emulated/0/zhangsan/a.txt', 'pick [PATH]/a.txt'],
  ['dir C:\\Program Files (x86)\\Zhang San\\app\\run.log', 'dir [PATH]/run.log'],
  ['json "C:\\\\Users\\\\zhangsan\\\\a.txt"', 'json "[PATH]/a.txt"'],
  ['cwd:/home/zhangsan', 'cwd:[PATH]'],
]
for (const [name, redactor] of [['log', redact], ['report', scrubReportText]]) {
  test(`${name}: 泄漏样本 → 约定占位符（前后对照）`, () => {
    for (const [input, expected] of TEXT_CASES) assert.equal(redactor(input), expected, input)
  })
}

test('log: URL query 里的 api_key= 被打码，其余参数保留', () => {
  assert.equal(
    redact('GET https://api.example.com/v1?api_key=URLSECRET1&a=1'),
    'GET https://api.example.com/v1?api_key=***&a=1'
  )
})

test('report: 完整 URL 仍收敛成 host/***（query 里的 api_key 不出现）', () => {
  const out = scrubReportText('GET https://api.example.com/v1?api_key=URLSECRET1&a=1')
  assert.equal(out, 'GET https://api.example.com/***')
})

test('export: 6 类路径只替换目录，保留文件名', () => {
  const cases = [
    ['open C:\\Users\\zhangsan\\Documents\\plan.txt', 'open [PATH]/plan.txt'],
    ['open C:/Users/zhangsan/Documents/plan.txt', 'open [PATH]/plan.txt'],
    ['read /home/zhangsan/.ssh/id_rsa.pub', 'read [PATH]/id_rsa.pub'],
    ['read /Users/zhangsan/Library/notes', 'read [PATH]'],
    ['pick content://media/external/doc-SECRETID88/x.jpg', 'pick [PATH]/x.jpg'],
    ['pick file:///storage/emulated/0/zhangsan/a.txt', 'pick [PATH]/a.txt'],
  ]
  for (const [input, expected] of cases) assert.equal(redactExportText(input), expected, input)
})

// ── messages/content 载荷：日志 / 错误页入口也不许带出会话正文 ──
test('log/report: JSON 会话载荷从键处起整段省略，前面的上下文保留', () => {
  const body = 'POST /v1/chat failed {"model":"m","messages":[{"role":"user","content":"CHATBODYSECRET"}]}'
  for (const redactor of [redact, scrubReportText]) {
    const out = redactor(body)
    assert.equal(out, 'POST /v1/chat failed {"model":"m" [Private payload omitted]')
    assert.ok(!out.includes('CHATBODYSECRET'))
  }
  assert.ok(!redact('x {"content":"CHATBODYSECRET2"}').includes('CHATBODYSECRET2'))
  assert.ok(!redact("x {'prompt': 'CHATBODYSECRET3'}").includes('CHATBODYSECRET3'))
})

test('log/report: 载荷键不是整词 / 不带引号冒号时不误伤', () => {
  for (const text of [
    'header {"content-type":"application/json"}',
    'TypeError: reading content of undefined',
    'field "contentLength":12',
    'prompt user to retry',
  ]) {
    assert.equal(redact(text), text, text)
  }
})

// ── 误报：普通文本逐字不变 ──
const BENIGN = [
  'a@b', 'mail a@b.', 'user@localhost', 'npm react@18.2.0', 'icon@2x.png', 'v1.2.3 build 20260101',
  'GET /v1/chat/completions status=200', 'https://example.com/home/zhang/Users/x', 'src/home/foo/bar.ts',
  './home/a/b', '../Users/x/y.txt', 'GET /home/index.html', 'a/Users/b/c', 'time 10:30:00', 'ratio 1:/2',
  'password is required', 'token expired', 'passwords=3 secretary=1', 'ts=1732051200000',
]
for (const [name, redactor] of [['log', redact], ['export', redactExportText]]) {
  test(`${name}: 误报 — 普通文本（邮箱 / 路径 / 版本号 / 相对路径 / URL path）逐字不变`, () => {
    for (const text of BENIGN) {
      // export 的既有邮箱正则（本 WP 不改）把 icon@2x.png 当邮箱；URL 在 export 里另有 path 保留规则
      if (name === 'export' && (text.startsWith('https://') || text === 'icon@2x.png')) continue
      assert.equal(redactor(text), text, text)
    }
  })
}

test('report: 误报 — 普通文本逐字不变（URL 除外，错误页本就压成 host/***）', () => {
  for (const text of BENIGN.filter((t) => !t.startsWith('https://'))) {
    assert.equal(scrubReportText(text), text, text)
  }
})

test('redactUrl: 普通 URL path 不被路径规则改写', () => {
  assert.equal(redactUrl('https://example.com/home/zhang?x=1'), '/home/zhang')
  assert.equal(redactUrl('https://example.com/v1/chat?api_key=K1'), '/v1/chat')
})

// ── 幂等 / 非敏感字段不变 / 循环嵌套不抛错 ──
test('三入口: 新规则幂等，文本只变一次', () => {
  for (const [input] of TEXT_CASES) {
    for (const redactor of [redact, scrubReportText, redactExportText]) {
      const once = redactor(input)
      assert.equal(redactor(once), once, input)
    }
  }
})

test('三入口: 循环引用 / 嵌套结构序列化后脱敏不抛错且无泄漏', () => {
  const root = { user: 'C:\\Users\\zhangsan\\a.txt', mail: 'leak@example.com', pwd: 'password=P4SS' }
  root.self = root
  root.list = [root, { deep: 'access_token=DEEPTOK' }]
  const seen = new WeakSet()
  // 循环引用无法 JSON 化：用 replacer 把已见对象丢掉，得到含全部字符串叶子的文本
  const text = JSON.stringify(root, (_k, v) => {
    if (v && typeof v === 'object') {
      if (seen.has(v)) return undefined
      seen.add(v)
    }
    return v
  })
  assert.doesNotThrow(() => safeString(root))
  for (const redactor of [redact, scrubReportText, redactExportText]) {
    const out = redactor(text)
    for (const secret of ['zhangsan', 'leak@example.com', 'P4SS', 'DEEPTOK']) {
      assert.ok(!out.includes(secret), `${secret} -> ${out}`)
    }
  }
})
