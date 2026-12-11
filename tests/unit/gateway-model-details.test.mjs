import assert from 'node:assert/strict'
import test from 'node:test'
import { installChatEnv } from '../helpers/dom-env.mjs'

installChatEnv()
const { readModelDetails } = await import('../../src/services/api/modelPayload.ts')
const { createNativeNetProbe, createWebNetProbe } = await import('../../src/services/net/probe.ts')
const { createManagedModelDirectory } = await import('../../src/services/net/managedModelDirectory.ts')
const { NetworkError } = await import('../../src/services/net/port.ts')
const { select } = await import('../../src/features/models/application/select.ts')

const input = { baseUrl: 'https://gateway.example.invalid', apiKey: 'synthetic-key' }
const json = (body, status = 200) => Response.json(body, { status })

const model = {
  id: 'model-a', display_name: 'Model A', supports_image_input: false,
  reasoning: { control: 'effort', supports_disable: false, transports: ['responses'] },
  pricing: { currency: 'USD', unit: 'per_million_tokens', input: 0, output: 1, cache_read: 0.5, cache_write: 2 },
  billing_multiplier: 1.5,
}

const setupWeb = (responses, options = { modelDetails: true }) => {
  const urls = []
  const probe = createWebNetProbe({
    ...options,
    headers: ({ apiKey }) => ({ Authorization: `Bearer ${apiKey}` }),
    fetch: async (url, init) => {
      urls.push(new URL(url).search)
      assert.equal(init.method, 'GET')
      assert.equal(init.headers.Authorization, 'Bearer synthetic-key')
      assert.ok(responses.length, 'unexpected request')
      return responses.shift()
    },
  })
  return { probe, urls }
}

test('requests detailed models and preserves the standard list and independent billing multiplier', async () => {
  const { probe, urls } = setupWeb([json({ data: [model] })])
  const result = await probe.probe(input)
  assert.deepEqual(urls, ['?detail=full'])
  assert.deepEqual(result.models, ['model-a'])
  assert.equal(result.billingMultipliers.get('model-a'), 1.5)
  assert.deepEqual(result.modelDetails.get('model-a'), {
    id: 'model-a', displayName: 'Model A', supportsImageInput: false,
    reasoning: { control: 'effort', supportsDisable: false, transports: ['responses'] },
    pricing: { currency: 'USD', unit: 'per_million_tokens', input: 0, output: 1, cacheRead: 0.5, cacheWrite: 2 },
  })
})

test('discards duplicate and invalid metadata without coercion', () => {
  const result = readModelDetails({ data: [model, { id: 'model-a' }, { id: 'bad', supports_image_input: 'true', pricing: { input: -1 } }] })
  assert.equal(result.size, 0)
})

test('Codex compatibility error falls back exactly once on native and Web', async () => {
  const unsupported = { error: { type: 'invalid_request_error' } }
  const standard = { data: [{ id: 'fallback' }] }
  const web = setupWeb([json(unsupported, 400), json(standard)])
  const nativeUrls = []
  const native = createNativeNetProbe({
    modelDetails: true,
    http: { get: async ({ url }) => {
      const query = new URL(url).search
      nativeUrls.push(query)
      return query ? { status: 400, data: unsupported } : { status: 200, data: standard }
    } },
  })
  for (const [probe, urls] of [[web.probe, web.urls], [native, nativeUrls]]) {
    const result = await probe.probe(input)
    assert.deepEqual(urls, ['?detail=full', ''])
    assert.deepEqual(result, { ok: true, status: 200, models: ['fallback'] })
  }
})

test('a 503 api_error is reported as retryable without silently falling back', async () => {
  const { probe, urls } = setupWeb([json({ error: { type: 'api_error', message: 'try again' } }, 503)])
  assert.deepEqual(await probe.probe(input), { ok: false, status: 503, models: [], reason: 'http', message: 'try again', retryable: true })
  assert.deepEqual(urls, ['?detail=full'])
})

test('other 400 responses and ordinary model probes do not trigger fallback', async () => {
  const detailed = setupWeb([json({ error: { type: 'different_error' } }, 400)])
  assert.equal((await detailed.probe.probe(input)).status, 400)
  assert.deepEqual(detailed.urls, ['?detail=full'])
  const standard = setupWeb([json({ error: { type: 'invalid_request_error' } }, 400)], {})
  assert.equal((await standard.probe.probe(input)).status, 400)
  assert.deepEqual(standard.urls, [''])
})

test('the production directory uses the injected network, reuses successes and reloads on key or scope change', async () => {
  const calls = []
  let key = 'synthetic-first'
  let scope = 1
  let unavailable = false
  let responseData = { data: [model] }
  const read = createManagedModelDirectory({
    readScope: () => scope,
    readModelApiKey: async () => key,
    baseUrl: `${input.baseUrl}/v1/`,
    network: { fetchStream: async ({ url, headers }) => {
      calls.push(headers.Authorization)
      assert.equal(url, `${input.baseUrl}/v1/models?detail=full`)
      if (unavailable) {
        throw new NetworkError('http-status', 'unavailable', {
          status: 503, bodyText: JSON.stringify({ error: { type: 'api_error' } }),
        })
      }
      return { status: 200, headers: {}, body: json(responseData).body, hadBody: true }
    } },
  })
  const [first, second] = await Promise.all([read(), read()])
  assert.equal(first, second)
  assert.deepEqual(first.options, ['model-a'])
  assert.equal(calls.length, 1)
  assert.equal(first.status, 'ready')
  key = 'synthetic-second'
  await read({ onCached: () => assert.fail('cache must not cross keys') })
  assert.equal(calls.at(-1), 'Bearer synthetic-second')
  scope++
  await read({ onCached: () => assert.fail('cache must not cross account epochs') })
  assert.equal(calls.length, 3)
  unavailable = true
  const cached = []
  const failed = await read({ refresh: true, onCached: (value) => cached.push(value.options) })
  assert.equal(failed.status, 'failed')
  assert.equal(failed.retryable, true)
  assert.equal((await read({ onCached: (value) => cached.push(value.options) })).retryable, true)
  assert.deepEqual(cached, [['model-a'], ['model-a']])
  assert.equal(calls.length, 5)
  unavailable = false
  responseData = {}
  assert.equal((await read()).status, 'failed')
  responseData = { data: [] }
  assert.deepEqual(await read(), { options: [], status: 'ready', modelDetails: undefined, billingMultipliers: undefined })
  key = null
  assert.deepEqual(await read(), { options: [], status: 'unconfigured' })
})

test('managed selection accepts the authenticated canonical ID and keeps the address locked', async () => {
  const saved = []
  const deps = {
    catalog: { get: async (sourceId) => ({ sourceId, locked: true, defaults: { baseUrl: input.baseUrl, model: 'default' }, userFields: [] }) },
    selection: { save: async (selection) => saved.push(selection) },
    readManagedModelIds: async (sourceId) => sourceId === 'builtin' ? ['gateway/model-a'] : [],
  }
  await select(deps, { sourceId: 'builtin', model: 'gateway/model-a' })
  assert.deepEqual(saved, [{ sourceId: 'builtin', baseUrl: input.baseUrl, model: 'gateway/model-a', explicitModel: true }])
  await assert.rejects(select(deps, { sourceId: 'builtin', model: 'fake' }), { code: 'field-not-allowed' })
  await assert.rejects(select(deps, { sourceId: 'builtin', model: 'gateway/model-a', baseUrl: 'https://override.invalid' }), { code: 'field-not-allowed' })
  await assert.rejects(select(deps, { sourceId: 'other', model: 'gateway/model-a' }), { code: 'field-not-allowed' })
})
