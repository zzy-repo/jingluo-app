import assert from 'node:assert/strict'
import { register } from 'node:module'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

// 断言的期望值不在这里抄地址（check:endpoints）：直接取 config/endpoints.json 的真源。
// 左边 `appConfig.getConsumeConfig()` 走的是构建期注入（__ENDPOINTS__）→ @jingluo/app-config，
// 右边走的是 scripts/lib/endpoints.mjs 直接读盘 —— 两边相等才证明注入链路真的接上了。
import { consume as consumeFromConfig, pay as payFromConfig } from '../../scripts/lib/endpoints.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..', '..')

// Compatible with Node 22.14+ (uses module.register instead of 22.15+ registerHooks)
register(
  `data:text/javascript,${encodeURIComponent(`
    import { existsSync } from 'node:fs'
    import { fileURLToPath, pathToFileURL } from 'node:url'
    export async function resolve(specifier, context, nextResolve) {
      if (specifier.startsWith('.') && specifier.endsWith('.js') && context.parentURL) {
        const candidate = fileURLToPath(new URL(specifier, context.parentURL)).replace(/\\.js$/, '.ts')
        if (existsSync(candidate)) {
          return { url: pathToFileURL(candidate).href, shortCircuit: true }
        }
      }
      return nextResolve(specifier, context)
    }
  `)}`,
)

const appConfig = await import(pathToFileURL(path.join(ROOT, 'packages/app-config/src/index.ts')).href)

const EMPTY_CONSUME = {
  baseUrl: '',
  apiV1Prefix: '',
  gatewayPrefix: '',
  timeoutMs: { read: 0, write: 0, redeem: 0 },
}

const EMPTY_PAY = {
  baseUrl: '',
  timeoutMs: { read: 0, write: 0 },
}

const withEndpoints = (value, fn) => {
  const prev = globalThis.__ENDPOINTS__
  if (value === undefined) {
    delete globalThis.__ENDPOINTS__
  } else {
    globalThis.__ENDPOINTS__ = value
  }
  try {
    fn()
  } finally {
    if (prev === undefined) {
      delete globalThis.__ENDPOINTS__
    } else {
      globalThis.__ENDPOINTS__ = prev
    }
  }
}

test('preloaded __ENDPOINTS__ exposes consume and pay from config/endpoints.json', () => {
  assert.equal(typeof appConfig.getConsumeConfig, 'function', 'getConsumeConfig must be exported')
  assert.equal(typeof appConfig.getPayConfig, 'function', 'getPayConfig must be exported')

  const consume = appConfig.getConsumeConfig()
  const pay = appConfig.getPayConfig()

  assert.equal(consume.baseUrl, consumeFromConfig.baseUrl)
  assert.equal(consume.apiV1Prefix, '/api/v1')
  assert.equal(consume.gatewayPrefix, '/v1')
  assert.deepEqual(consume.timeoutMs, { read: 10000, write: 20000, redeem: 30000 })

  assert.equal(pay.baseUrl, payFromConfig.baseUrl)
  assert.deepEqual(pay.timeoutMs, { read: 10000, write: 20000 })
})

test('getConsumeConfig() and getPayConfig() return injected values', () => {
  const injected = {
    chatBaseUrl: 'https://chat.example.test',
    inviteBaseUrl: 'https://invite.example.test',
    feedbackUrl: 'https://feedback.example.test',
    legacyHosts: [],
    dlPrimaryBase: 'https://dl1.example.test',
    dlFallbackBase: 'https://dl2.example.test',
    consume: {
      baseUrl: 'https://consume.custom.test',
      apiV1Prefix: '/api/v1',
      gatewayPrefix: '/v1',
      timeoutMs: { read: 12000, write: 25000, redeem: 45000 },
    },
    pay: {
      baseUrl: 'https://pay.custom.test',
      timeoutMs: { read: 8000, write: 16000 },
    },
  }

  withEndpoints(injected, () => {
    assert.deepEqual(appConfig.getConsumeConfig(), injected.consume)
    assert.deepEqual(appConfig.getPayConfig(), injected.pay)
    assert.deepEqual(appConfig.getAppConfig().endpoints.consume, injected.consume)
    assert.deepEqual(appConfig.getAppConfig().endpoints.pay, injected.pay)
  })
})

test('missing consume/pay or missing __ENDPOINTS__ returns explicit empty defaults', () => {
  withEndpoints(undefined, () => {
    assert.deepEqual(appConfig.getConsumeConfig(), EMPTY_CONSUME)
    assert.deepEqual(appConfig.getPayConfig(), EMPTY_PAY)
  })

  withEndpoints({ chatBaseUrl: 'https://chat.example.test' }, () => {
    assert.deepEqual(appConfig.getConsumeConfig(), EMPTY_CONSUME)
    assert.deepEqual(appConfig.getPayConfig(), EMPTY_PAY)
  })

  withEndpoints(
    {
      consume: {
        baseUrl: '',
        apiV1Prefix: 123,
        timeoutMs: { read: 'bad', write: Number.NaN, redeem: 15000 },
      },
      pay: {
        baseUrl: 'https://pay.partial.test',
        timeoutMs: null,
      },
    },
    () => {
      assert.deepEqual(appConfig.getConsumeConfig(), {
        baseUrl: '',
        apiV1Prefix: '',
        gatewayPrefix: '',
        timeoutMs: { read: 0, write: 0, redeem: 15000 },
      })
      assert.deepEqual(appConfig.getPayConfig(), {
        baseUrl: 'https://pay.partial.test',
        timeoutMs: { read: 0, write: 0 },
      })
    },
  )
})
