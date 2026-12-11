// [layer: unit | 依赖: 无]
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
const { parseDualSdkLab, requireDualSdkLabUrl, restrictDualSdkLabNetwork, isDualSdkLabResponsesEndpoint } =
  await loadTsModule('apps/mobile/src/shell/adapters/dualSdkLab.ts')
const origin = 'http://127.0.0.1:8999'

test('lab startup is explicit; both SDK switches are independent', () => {
  assert.equal(parseDualSdkLab(undefined, 'https://example.invalid', '1', '1'), undefined)
  for (const responses of ['0', '1']) for (const attachment of ['0', '1']) {
    assert.deepEqual(parseDualSdkLab('1', origin, responses, attachment), {
      origin, responses: responses === '1', attachment: attachment === '1',
    })
  }
  for (const invalid of ['https://127.0.0.1:8999', 'http://localhost:8999', 'http://127.0.0.1:65536', `${origin}/v1`]) {
    assert.throws(() => parseDualSdkLab('1', invalid, '1', '1'))
  }
  assert.throws(() => parseDualSdkLab('1', origin, 'yes', '0'))
})

test('both network entrypoints reject outside origin before touching the underlying port', async () => {
  const calls = []
  const delegate = async (request) => { calls.push(request); return null }
  const port = restrictDualSdkLabNetwork({ fetchStream: delegate, fetchJson: delegate }, origin)
  for (const url of ['https://example.invalid/v1', 'http://127.0.0.1:8000/v1', 'http://user@127.0.0.1:8999/v1', '/v1']) {
    await assert.rejects(port.fetchStream({ url }), /dual-sdk-lab-blocked/)
    await assert.rejects(port.fetchJson({ url }), /dual-sdk-lab-blocked/)
  }
  assert.equal(calls.length, 0)
  const request = { url: `${origin}/v1/responses`, method: 'POST', body: '{}' }
  await port.fetchStream(request)
  assert.deepEqual(calls, [request])
  assert.equal(requireDualSdkLabUrl(origin, `${origin}/v1/models`), `${origin}/v1/models`)
})

test('Responses lab allowlist cannot enable other sources or protocols', () => {
  const lab = parseDualSdkLab('1', origin, '1', '0')
  const endpoint = { id: 'thirdparty', protocol: 'openai', baseUrl: `${origin}/` }
  assert.equal(isDualSdkLabResponsesEndpoint(lab, endpoint), true)
  assert.equal(isDualSdkLabResponsesEndpoint(undefined, endpoint), false)
  assert.equal(isDualSdkLabResponsesEndpoint({ ...lab, responses: false }, endpoint), false)
  assert.equal(isDualSdkLabResponsesEndpoint(lab, { ...endpoint, id: 'builtin' }), false)
  assert.equal(isDualSdkLabResponsesEndpoint(lab, { ...endpoint, protocol: 'anthropic' }), false)
  assert.equal(isDualSdkLabResponsesEndpoint(lab, { ...endpoint, baseUrl: `${origin}/v1` }), false)
})
