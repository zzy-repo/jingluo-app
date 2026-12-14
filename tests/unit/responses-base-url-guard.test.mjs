// [layer: unit | dependencies: none | no network]
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
const { checkSendGuard } = await loadTsModule('apps/mobile/src/presentation/chat/sendGuard.ts')
const { PROVIDER_SPECS } = await loadTsModule('src/services/api/providers.ts')

const input = { authenticated: true, updateRequired: false, apiKey: 'sk-test-fixture-key-123456789012345', model: 'test-model', spec: PROVIDER_SPECS[0] }

test('Responses Base URL accepts a version prefix but rejects a full endpoint', () => {
  for (const suffix of ['', '/v1', '/proxy/v1/']) {
    assert.equal(checkSendGuard({ ...input, baseUrl: `https://gateway.invalid${suffix}` }).ok, true)
  }
  for (const suffix of ['/responses', '/v1/responses', '/proxy/v1/responses/']) {
    const verdict = checkSendGuard({ ...input, baseUrl: `https://gateway.invalid${suffix}` })
    assert.equal(verdict.ok, false)
    assert.equal(verdict.code, 'base_url_endpoint_path')
  }
})

test('Managed source blocks calling delisted models and empty server model lists', () => {
  const allowed = checkSendGuard({
    ...input,
    baseUrl: 'https://api.nekoai.com.cn',
    managedSource: true,
    model: 'deepseek-v4.1-flash',
    managedAvailableModels: ['deepseek-v4.1-flash', 'deepseek-v4.1'],
  })
  assert.equal(allowed.ok, true)

  const delisted = checkSendGuard({
    ...input,
    baseUrl: 'https://api.nekoai.com.cn',
    managedSource: true,
    model: 'old-removed-model',
    managedAvailableModels: ['deepseek-v4.1-flash'],
  })
  assert.equal(delisted.ok, false)
  assert.equal(delisted.code, 'model_unavailable')
  assert.equal(delisted.action, 'modelPicker')

  const allRemoved = checkSendGuard({
    ...input,
    baseUrl: 'https://api.nekoai.com.cn',
    managedSource: true,
    model: 'deepseek-v4.1-flash',
    managedAvailableModels: [],
  })
  assert.equal(allRemoved.ok, false)
  assert.equal(allRemoved.code, 'model_unavailable')
  assert.equal(allRemoved.action, 'modelPicker')

  // 探测失败（null）时不误杀正常模型
  const probeFailed = checkSendGuard({
    ...input,
    baseUrl: 'https://api.nekoai.com.cn',
    managedSource: true,
    model: 'deepseek-v4.1-flash',
    managedAvailableModels: null,
  })
  assert.equal(probeFailed.ok, true)
})
