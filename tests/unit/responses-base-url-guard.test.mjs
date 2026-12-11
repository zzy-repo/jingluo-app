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
