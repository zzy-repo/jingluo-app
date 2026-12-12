// [layer: unit | 依赖: 无（纯 Node，零网络零磁盘写入） | 耗时: <1s]
//
// `scripts/lib/endpointsSchema.mjs` 的 `validateConsumeAndPay` 与 `validateEndpoints` 联动校验单测。
// 覆盖：HTTPS 强制、consume/pay 物理分离（含 :443 归一化）、禁止路径/查询/凭据/尾斜杠、
// 禁止 140.210.13.146 / :60013 / legacyHosts、前缀严格相等、timeoutMs 正整数校验。
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { validateConsumeAndPay, validateEndpoints } from '../../scripts/lib/endpointsSchema.mjs'

const makeValidConfig = (overrides = {}) => {
  const base = {
    chatBaseUrl: 'https://chat.example.test',
    inviteBaseUrl: 'https://chat.example.test:8443',
    feedbackUrl: 'https://chat.example.test:8444/feedback',
    legacyHosts: ['123.207.199.196', 'legacy.example.test'],
    allowedHosts: ['chat.example.test'],
    allowedPorts: [443, 8443, 8444],
    download: {
      primaryBase: 'https://dl-primary.example.test',
      fallbackBase: 'https://dl-fallback.example.test',
    },
    consume: {
      baseUrl: 'https://consume.example.test',
      apiV1Prefix: '/api/v1',
      gatewayPrefix: '/v1',
      timeoutMs: { read: 10000, write: 20000, redeem: 30000 },
    },
    pay: {
      baseUrl: 'https://pay.example.test',
      timeoutMs: { read: 10000, write: 20000 },
    },
  }
  const mergeService = (key) => {
    if (!(key in overrides)) return base[key]
    const override = overrides[key]
    if (!override || typeof override !== 'object' || Array.isArray(override)) return override
    const mergedTimeout =
      'timeoutMs' in override
        ? override.timeoutMs && typeof override.timeoutMs === 'object' && !Array.isArray(override.timeoutMs)
          ? { ...base[key].timeoutMs, ...override.timeoutMs }
          : override.timeoutMs
        : base[key].timeoutMs
    return { ...base[key], ...override, timeoutMs: mergedTimeout }
  }
  return {
    ...base,
    ...overrides,
    consume: mergeService('consume'),
    pay: mergeService('pay'),
  }
}

test('合法的独立 HTTPS consume + pay 配置返回空错误数组', () => {
  const cfg = makeValidConfig()
  assert.deepEqual(validateConsumeAndPay(cfg), [])
  assert.deepEqual(validateEndpoints(cfg), [])

  const withExplicitPort = makeValidConfig({
    consume: { baseUrl: 'https://consume.example.test:8443' },
  })
  assert.deepEqual(validateConsumeAndPay(withExplicitPort), [])
})

test('consume 或 pay 缺失 / 非纯对象时报错且不抛异常', () => {
  assert.ok(validateConsumeAndPay(null).length > 0)
  assert.ok(validateConsumeAndPay([]).length > 0)

  for (const bad of [undefined, null, 'https://x.test', 123, []]) {
    const missingConsume = makeValidConfig({ consume: bad })
    const cProblems = validateConsumeAndPay(missingConsume)
    assert.ok(cProblems.some((p) => p.includes('consume')), `expected consume problem for ${JSON.stringify(bad)}`)

    const missingPay = makeValidConfig({ pay: bad })
    const pProblems = validateConsumeAndPay(missingPay)
    assert.ok(pProblems.some((p) => p.includes('pay')), `expected pay problem for ${JSON.stringify(bad)}`)
  }
})

test('同主机 + https + pay.sharedUpstream=true 通过', () => {
  const same = makeValidConfig({
    consume: { baseUrl: 'https://apia.example.test' },
    pay: { baseUrl: 'https://apia.example.test', sharedUpstream: true },
  })
  assert.deepEqual(validateConsumeAndPay(same), [])
  // :443 归一化后仍视为同主机，同样需要声明
  const withPort = makeValidConfig({
    consume: { baseUrl: 'https://apia.example.test:443' },
    pay: { baseUrl: 'https://apia.example.test', sharedUpstream: true },
  })
  assert.deepEqual(validateConsumeAndPay(withPort), [])
})

test('同主机 + https 但未声明 sharedUpstream 判红（含 false / 字符串 "true"）', () => {
  for (const decl of [{}, { sharedUpstream: false }, { sharedUpstream: 'true' }, { sharedUpstream: 1 }]) {
    const problems = validateConsumeAndPay(makeValidConfig({
      consume: { baseUrl: 'https://apia.example.test' },
      pay: { baseUrl: 'https://apia.example.test', ...decl },
    }))
    assert.ok(problems.some((p) => p.includes('sharedUpstream')), JSON.stringify(decl))
  }
})

test('同主机 + http:// 即使声明 sharedUpstream 也必须红', () => {
  const problems = validateConsumeAndPay(makeValidConfig({
    consume: { baseUrl: 'http://apia.example.test' },
    pay: { baseUrl: 'http://apia.example.test', sharedUpstream: true },
  }))
  assert.ok(problems.some((p) => p.includes('必须走 https')))
  assert.ok(problems.some((p) => p.includes('同主机时两者必须都是 https')))
  // 只有一端是 http 且恰好字符串不同 → 由 https 规则红
  const mixed = validateConsumeAndPay(makeValidConfig({
    consume: { baseUrl: 'https://apia.example.test' },
    pay: { baseUrl: 'http://apia.example.test', sharedUpstream: true },
  }))
  assert.ok(mixed.some((p) => p.includes('pay.baseUrl 必须走 https')))
})

test('不同主机 + https 通过（无需 sharedUpstream）', () => {
  assert.deepEqual(validateConsumeAndPay(makeValidConfig({
    consume: { baseUrl: 'https://consume.example.test' },
    pay: { baseUrl: 'https://pay.example.test' },
  })), [])
})

test('同主机声明 sharedUpstream 不放宽其它规则：废弃主机 / legacyHosts / 带路径仍红', () => {
  const legacy = validateConsumeAndPay(makeValidConfig({
    consume: { baseUrl: 'https://legacy.example.test' },
    pay: { baseUrl: 'https://legacy.example.test', sharedUpstream: true },
  }))
  assert.ok(legacy.some((p) => p.includes('legacyHosts')))
  const withPath = validateConsumeAndPay(makeValidConfig({
    consume: { baseUrl: 'https://apia.example.test/x' },
    pay: { baseUrl: 'https://apia.example.test/x', sharedUpstream: true },
  }))
  assert.ok(withPath.some((p) => p.includes('不许带路径')))
})

test('强制 https:// 协议，拒绝 http:// 与非法/缺失 URL', () => {
  for (const badUrl of ['http://consume.example.test', 'ftp://consume.example.test', 'not-a-url', '', null]) {
    const badConsume = makeValidConfig({ consume: { baseUrl: badUrl } })
    const cProblems = validateConsumeAndPay(badConsume)
    assert.ok(cProblems.some((p) => p.includes('consume.baseUrl')), `consume ${String(badUrl)} should fail`)

    const badPay = makeValidConfig({ pay: { baseUrl: badUrl } })
    const pProblems = validateConsumeAndPay(badPay)
    assert.ok(pProblems.some((p) => p.includes('pay.baseUrl')), `pay ${String(badUrl)} should fail`)
  }
})

test('拒绝末尾斜杠、路径、查询串、片段或凭据', () => {
  const badUrls = [
    'https://consume.example.test/',
    'https://consume.example.test/api',
    'https://consume.example.test?a=1',
    'https://consume.example.test?',
    'https://consume.example.test#frag',
    'https://consume.example.test#',
    'https://user:pass@consume.example.test',
    'https://user@consume.example.test',
  ]
  for (const badUrl of badUrls) {
    const cProblems = validateConsumeAndPay(makeValidConfig({ consume: { baseUrl: badUrl } }))
    assert.ok(cProblems.some((p) => p.includes('consume.baseUrl')), `consume ${badUrl} should fail`)

    const pProblems = validateConsumeAndPay(makeValidConfig({ pay: { baseUrl: badUrl } }))
    assert.ok(pProblems.some((p) => p.includes('pay.baseUrl')), `pay ${badUrl} should fail`)
  }
})

test('拒绝已废弃主机 140.210.13.146、端口 :60013 及 legacyHosts 中任一主机', () => {
  const banned = [
    'https://140.210.13.146',
    'https://pay.example.test:60013',
    'https://123.207.199.196',
    'https://LEGACY.EXAMPLE.TEST',
  ]
  for (const badUrl of banned) {
    const cProblems = validateConsumeAndPay(makeValidConfig({ consume: { baseUrl: badUrl } }))
    assert.ok(cProblems.some((p) => p.includes('consume.baseUrl')), `consume banned ${badUrl} should fail`)

    const pProblems = validateConsumeAndPay(makeValidConfig({ pay: { baseUrl: badUrl } }))
    assert.ok(pProblems.some((p) => p.includes('pay.baseUrl')), `pay banned ${badUrl} should fail`)
  }
})

test('拒绝错误的 consume.apiV1Prefix 或 consume.gatewayPrefix', () => {
  for (const bad of ['/api/v2', '/api/v1/', 'api/v1', '', undefined, 123]) {
    const problems = validateConsumeAndPay(makeValidConfig({ consume: { apiV1Prefix: bad } }))
    assert.ok(problems.some((p) => p.includes('apiV1Prefix')), `apiV1Prefix=${String(bad)} should fail`)
  }
  for (const bad of ['/v2', '/v1/', 'v1', '', undefined, null]) {
    const problems = validateConsumeAndPay(makeValidConfig({ consume: { gatewayPrefix: bad } }))
    assert.ok(problems.some((p) => p.includes('gatewayPrefix')), `gatewayPrefix=${String(bad)} should fail`)
  }
})

test('拒绝缺失、0、负数、小数或非数字的 timeoutMs 字段', () => {
  assert.ok(validateConsumeAndPay(makeValidConfig({ consume: { timeoutMs: null } })).some((p) => p.includes('consume.timeoutMs')))
  assert.ok(validateConsumeAndPay(makeValidConfig({ pay: { timeoutMs: 'fast' } })).some((p) => p.includes('pay.timeoutMs')))

  const badTimeouts = [undefined, null, 0, -1, 1.5, '10000', Number.NaN, Number.POSITIVE_INFINITY]
  for (const key of ['read', 'write', 'redeem']) {
    for (const bad of badTimeouts) {
      const problems = validateConsumeAndPay(makeValidConfig({ consume: { timeoutMs: { [key]: bad } } }))
      assert.ok(
        problems.some((p) => p.includes(`consume.timeoutMs.${key}`)),
        `consume.timeoutMs.${key}=${String(bad)} should fail`,
      )
    }
  }
  for (const key of ['read', 'write']) {
    for (const bad of badTimeouts) {
      const problems = validateConsumeAndPay(makeValidConfig({ pay: { timeoutMs: { [key]: bad } } }))
      assert.ok(
        problems.some((p) => p.includes(`pay.timeoutMs.${key}`)),
        `pay.timeoutMs.${key}=${String(bad)} should fail`,
      )
    }
  }
})

test('validateEndpoints 会自动调用并合并 validateConsumeAndPay 的错误', () => {
  const broken = makeValidConfig({
    consume: { baseUrl: 'http://consume.example.test' },
  })
  const problems = validateEndpoints(broken)
  assert.ok(problems.some((p) => p.includes('consume.baseUrl')))
})

test('pay.cardShopUrl 校验仅放行 checkoutAllowedHosts 内的合法 HTTPS URL', () => {
  const validWithShop = makeValidConfig({
    pay: {
      checkoutAllowedHosts: ['wzyp.cn'],
      cardShopUrl: 'https://wzyp.cn/shop/DIWOOHLR',
    },
  })
  assert.deepEqual(validateConsumeAndPay(validWithShop), [])

  for (const badShop of ['', 'http://wzyp.cn/shop/DIWOOHLR', 'https://other.example/shop', 'https://user@wzyp.cn/shop']) {
    const problems = validateConsumeAndPay(
      makeValidConfig({
        pay: {
          checkoutAllowedHosts: ['wzyp.cn'],
          cardShopUrl: badShop,
        },
      }),
    )
    assert.ok(problems.some((p) => p.includes('pay.cardShopUrl')), `cardShopUrl=${badShop} should fail`)
  }
})
