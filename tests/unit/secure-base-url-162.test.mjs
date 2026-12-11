// [layer: unit | 依赖: 无（纯函数，不发网络请求、不装 RN） | 耗时: <5s]
//
// #162（#129 拆出）：内置渠道 / 消费网关地址的 HTTPS 明文传输守卫 —— **负向对照**必须真跑：
// 构造 http 非回环地址 → 守卫拒绝；https → 放行；回环明文 → 按基准豁免；
// Web 页面 origin 是 http（8095 开发机）而配置的上游是 https → 不被误伤（判上游协议，不判前端 origin）。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/secure-base-url-162.test.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'
import { chatBaseUrl } from '../../scripts/lib/endpoints.mjs'

installTsResolve()

const guard = await loadTsModule('src/services/ours/secureBaseUrl.ts')
const base = await loadTsModule('apps/mobile/src/shell/consumeBase.ts')
const endpoints = JSON.parse(readFileSync('config/endpoints.json', 'utf8'))
// 端点地址只从 scripts/lib/endpoints.mjs 取（check:endpoints：测试里不写地址字面量）。
// 「仓库里真有过的那个明文 ours 地址」= 配置的 chatBaseUrl；强制成 http:// 以保证负向对照不依赖配置当前写的协议。
const PLAINTEXT_OURS = chatBaseUrl.replace(/^https:/i, 'http:')
assert.match(PLAINTEXT_OURS, /^http:\/\/(?!127\.0\.0\.1|localhost|\[::1\])/i, '测试前提：该地址是非回环明文')

test('[1] https → 放行', () => {
  assert.deepEqual(guard.inspectSecureBaseUrl('https://api.example.test'), { ok: true, url: 'https://api.example.test' })
  assert.equal(guard.inspectSecureBaseUrl('https://example.test:8443/staging').ok, true)
})

test('[1] 负向对照：非回环明文 http → 拒绝（含仓库里真有过的那个 ours 地址与内网地址）', () => {
  for (const url of [PLAINTEXT_OURS, 'http://api.example.test', 'http://192.168.1.5:8080', 'http://10.0.0.2', 'HTTP://Example.COM']) {
    const verdict = guard.inspectSecureBaseUrl(url)
    assert.equal(verdict.ok, false, url)
    assert.equal(verdict.reason, 'insecure', url)
    assert.throws(() => guard.assertSecureBaseUrl(url), guard.InsecureBaseUrlError, url)
  }
})

test('[1] 本机回环明文 → 按基准豁免；带路径 / 伪装成回环的主机不豁免', () => {
  for (const url of ['http://127.0.0.1:8095', 'http://localhost:3000', 'http://[::1]:8080', 'http://127.0.0.1']) {
    assert.equal(guard.inspectSecureBaseUrl(url).ok, true, url)
  }
  for (const url of ['http://127.0.0.1.evil.test', 'http://localhost.evil.test:80', 'http://evil.test/127.0.0.1', 'http://127.0.0.1@evil.test']) {
    assert.equal(guard.inspectSecureBaseUrl(url).ok, false, `不得被当成回环：${url}`)
  }
})

test('[1] 空串 / 非法 / 非 http(s) → empty / invalid；空串不抛（交给调用方的「没配置」分支）', () => {
  assert.equal(guard.inspectSecureBaseUrl('').reason, 'empty')
  assert.equal(guard.inspectSecureBaseUrl('   ').reason, 'empty')
  for (const url of ['not a url', 'ftp://example.test', 'javascript:alert(1)', '//example.test']) {
    assert.equal(guard.inspectSecureBaseUrl(url).reason, 'invalid', url)
  }
  assert.equal(guard.assertSecureBaseUrl(''), '')
  assert.throws(() => guard.assertSecureBaseUrl('ftp://example.test'), guard.InsecureBaseUrlError)
})

test('[1] allowInsecure 只是参数位：显式 true 才放行非回环明文，缺省 / false 不放', () => {
  assert.equal(guard.inspectSecureBaseUrl(PLAINTEXT_OURS, { allowInsecure: true }).ok, true)
  assert.equal(guard.inspectSecureBaseUrl(PLAINTEXT_OURS, { allowInsecure: false }).ok, false)
  assert.equal(guard.inspectSecureBaseUrl(PLAINTEXT_OURS, {}).ok, false)
})

// ── [2] 壳的基址解析：守卫判「配置的上游」，不判 Web 页面 origin
test('[2] 原生：配置 https → 返回配置地址；配置明文非回环 → 启动即抛', () => {
  assert.equal(base.resolveSecureConsumeBaseUrl({ host: 'native', configuredBaseUrl: 'https://api.example.test' }), 'https://api.example.test')
  assert.throws(
    () => base.resolveSecureConsumeBaseUrl({ host: 'native', configuredBaseUrl: PLAINTEXT_OURS }),
    (error) => error instanceof guard.InsecureBaseUrlError && error.reason === 'insecure',
  )
})

test('[2] Web：页面 origin 是 http（开发机同源反代）+ 上游 https → 放行并返回 origin（不被误伤）', () => {
  assert.equal(
    base.resolveSecureConsumeBaseUrl({ host: 'web', configuredBaseUrl: 'https://api.example.test', webOrigin: 'http://100.113.135.55:8095' }),
    'http://100.113.135.55:8095',
  )
})

test('[2] 负向对照：Web 页面 origin 是 https，但配置的上游是明文非回环 → 仍然拒绝（判的是上游协议）', () => {
  assert.throws(
    () => base.resolveSecureConsumeBaseUrl({ host: 'web', configuredBaseUrl: PLAINTEXT_OURS, webOrigin: 'https://app.example.test' }),
    guard.InsecureBaseUrlError,
  )
})

test('[2] Web 取不到 origin（null / "null" / 空）→ 回落配置地址；本机回环明文上游放行', () => {
  for (const webOrigin of [null, undefined, '', 'null']) {
    assert.equal(base.resolveSecureConsumeBaseUrl({ host: 'web', configuredBaseUrl: 'https://api.example.test', webOrigin }), 'https://api.example.test')
  }
  assert.equal(base.resolveSecureConsumeBaseUrl({ host: 'native', configuredBaseUrl: 'http://127.0.0.1:18292' }), 'http://127.0.0.1:18292')
})

test('[2] 配置缺失（空串）不抛、保持空串（下游按「没配置」处理，不替它编地址）', () => {
  assert.equal(base.resolveSecureConsumeBaseUrl({ host: 'native', configuredBaseUrl: '' }), '')
})

// ── [3] 接线：守卫不能被悄悄拆掉；仓库当前配置本身能通过守卫
test('[3] config/endpoints.json 的 consume.baseUrl 本身通过守卫（8095 / 真机路径不被误伤）', () => {
  assert.equal(guard.inspectSecureBaseUrl(endpoints.consume.baseUrl).ok, true, endpoints.consume.baseUrl)
})

test('[3] _layout 的基址解析走 resolveSecureConsumeBaseUrl，且不再直接把配置 / origin 当结果返回', () => {
  const layout = readFileSync('apps/mobile/app/_layout.tsx', 'utf8')
  assert.match(layout, /import \{ resolveSecureConsumeBaseUrl \} from '\.\.\/src\/shell\/consumeBase\.js'/)
  const body = layout.slice(layout.indexOf('const resolveConsumeBaseUrl = (): string => {'))
  const fn = body.slice(0, body.indexOf('\n}\n'))
  assert.match(fn, /return resolveSecureConsumeBaseUrl\(/)
  assert.doesNotMatch(fn, /return endpointsConfig\.consume\.baseUrl/)
})
