// [layer: unit | 纯 Node，零浏览器，不发网络请求 | 耗时: <1s]
//
// P3-e 脱敏合同：对 diagnostics 脱敏实现钉住「什么必须脱、什么不许动」。
// 三个文本入口（边界不同，已知缺口不同）：
//   log    = redact()              日志 / meta 字符串值
//   report = scrubReportText()     错误页「复制诊断信息」
//   export = redactExportText()    反馈导出文件
// P3-e2：P3-e 登记的 known-defect 已全部修复并转为正式断言（泄漏样本必须被脱敏），
// KNOWN_DEFECTS 清空；以后任何入口再泄漏样本表里的任一样本，对应用例直接红。
//   node --import ./tests/helpers/injected.mjs tests/unit/p3e-redaction-contract.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fixtureUrl, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'
import { BENIGN_SAMPLES, SECRET_SAMPLES, checkContract } from '../fixtures/p3e/redaction-samples.mjs'

installTsResolve({
  stubs: [[/collector\.js$/, fixtureUrl('domain08-09/collector-stub.mjs')]],
})
const { redact, safeString, scrubReportText } = await loadTsModule(
  'src/services/diagnostics/redact.ts'
)
const { buildFeedbackExport, redactExportText } = await loadTsModule(
  'src/services/diagnostics/export.ts'
)
const { sanitizeMeta } = await loadTsModule('src/services/diagnostics/fields.ts')

// P3-e2：已无已知缺口（清单只减不增，且已减到空）
const KNOWN_DEFECTS = { log: [], report: [], export: [] }
const TARGETS = { log: redact, report: scrubReportText, export: redactExportText }

for (const [name, redactor] of Object.entries(TARGETS)) {
  const known = new Set(KNOWN_DEFECTS[name])
  for (const sample of SECRET_SAMPLES) {
    const expectLeak = known.has(sample.id)
    test(`${name}: ${sample.id}${expectLeak ? ' [known-defect: 现状泄漏]' : ''}`, () => {
      const out = redactor(sample.text)
      const leaks = sample.secrets.some((secret) => out.includes(secret))
      assert.equal(leaks, expectLeak, `${name}/${sample.id} -> ${JSON.stringify(out)}`)
    })
  }
  test(`${name}: 整表检查器 unexpectedLeaks/fixedDefects 均为空`, () => {
    assert.deepEqual(checkContract(redactor, KNOWN_DEFECTS[name]), {
      unexpectedLeaks: [],
      fixedDefects: [],
    })
  })
}

// ── 负控：故意不脱敏 / 只脱一半的 redactor，合同必须变红 ──
test('负控: 恒等 redactor（完全不脱敏）→ 全部样本都是 unexpectedLeaks', () => {
  const { unexpectedLeaks } = checkContract((text) => text, [])
  assert.deepEqual(unexpectedLeaks, SECRET_SAMPLES.map((s) => s.id))
})

test('负控: 只脱 sk- 的 redactor → 其余样本红，sk- 样本绿', () => {
  const half = (text) => text.replace(/sk-[A-Za-z0-9_-]+/g, 'sk-***')
  const { unexpectedLeaks } = checkContract(half, [])
  assert.ok(unexpectedLeaks.includes('bearer') && unexpectedLeaks.includes('email'))
  assert.ok(!unexpectedLeaks.includes('api-key-sk'))
})

test('负控: 清单里登记一个已脱敏样本 → fixedDefects 非空（清单只减不增）', () => {
  assert.deepEqual(checkContract(redact, ['api-key-sk']).fixedDefects, ['api-key-sk'])
})

// ── 幂等 / 不误伤 ──
for (const [name, redactor] of Object.entries(TARGETS)) {
  test(`${name}: 脱敏幂等（二次脱敏输出不变）`, () => {
    for (const sample of SECRET_SAMPLES) {
      const once = redactor(sample.text)
      assert.equal(redactor(once), once, sample.id)
    }
  })
  test(`${name}: 非敏感文本逐字不变`, () => {
    for (const text of BENIGN_SAMPLES) assert.equal(redactor(text), text)
  })
}

// ── 结构化输入：嵌套 / 数组 / 循环引用不抛错，且密钥不被带出 ──
const circular = () => {
  const root = { name: 'x', list: [1, { deep: 'sk-CIRCULARSECRETabcdefghij1234' }] }
  root.self = root
  root.list.push(root)
  return root
}
const nested = {
  a: { b: [{ c: 'Bearer NESTEDSECRET1' }, ['sk-NESTEDKEYabcdefghijklmnop99']] },
}

test('结构化: 嵌套对象 / 数组经 safeString→redact 不抛错且无密钥', () => {
  const out = redact(safeString(nested))
  assert.ok(!out.includes('NESTEDSECRET1') && !out.includes('NESTEDKEYabcdefghijklmnop99'))
})

test('结构化: 循环引用 safeString/redact/scrub/export 均不抛错且无密钥', () => {
  const text = safeString(circular())
  for (const redactor of Object.values(TARGETS)) {
    assert.ok(!redactor(text).includes('CIRCULARSECRET'))
  }
})

test('结构化: sanitizeMeta 对循环 / 嵌套 / 数组 / 抛错 getter 不抛错', () => {
  const hostile = new Proxy({}, { ownKeys: () => { throw new Error('boom') } })
  for (const input of [circular(), nested, [circular()], hostile, null, 'str', 42]) {
    assert.doesNotThrow(() => sanitizeMeta(input))
    for (const value of Object.values(sanitizeMeta(input))) {
      assert.ok(['string', 'number', 'boolean'].includes(typeof value))
    }
  }
})

test('结构化: sanitizeMeta 丢密钥键 / 对象值，保留非敏感字段，字符串值被脱敏', () => {
  const out = sanitizeMeta({
    stage: 'net.request', durationMs: 12, apiKey: 'sk-KEYVALUEabcdefghijklmnop12',
    token: 'TOK', nested: { x: 1 }, reason: 'timeout token=INLINESECRET',
  })
  assert.equal(out.stage, 'net.request')
  assert.equal(out.durationMs, 12)
  assert.ok(!('apiKey' in out) && !('token' in out) && !('nested' in out))
  assert.ok(!JSON.stringify(out).includes('INLINESECRET'))
})

// ── 会话正文不应被带出（导出整文件层）──
test('导出: 日志里的 messages/content/prompt 载荷、邮箱、token 都不进导出文件', () => {
  const logs = [
    { t: 1, kind: 'event', level: 'info', msg: '{"messages":[{"role":"user","content":"CHATBODYSECRET"}]}' },
    { t: 2, kind: 'event', level: 'info', msg: 'prompt: CHATBODYSECRET2' },
    { t: 3, kind: 'event', level: 'info', msg: 'mail leak@example.com token=EXPTOKEN9', meta: { stage: 'x', content: 'CHATBODYSECRET3' } },
  ]
  const snapshot = {
    schemaVersion: 1,
    app: { version: '1.0.0', versionCode: 1, platform: 'web', buildType: 'standard' },
    device: {}, client: { clientId: 'CLIENTIDSECRET', sessionId: 's' }, logs,
  }
  const { text } = buildFeedbackExport(snapshot, { category: 'bug' }, { now: new Date(0) })
  for (const secret of ['CHATBODYSECRET', 'CHATBODYSECRET2', 'CHATBODYSECRET3', 'leak@example.com', 'EXPTOKEN9', 'CLIENTIDSECRET']) {
    assert.ok(!text.includes(secret), secret)
  }
})
