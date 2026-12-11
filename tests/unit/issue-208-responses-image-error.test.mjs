// [layer: unit | 依赖: 内存 HTTP 失败替身，不启动网络或浏览器 | 耗时: <1s]
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const { ResponsesGateway } = await loadTsModule('src/services/api/responses/index.ts')
const { NetworkError } = await loadTsModule('src/services/net/port.ts')
const { createResponsesFetch } = await loadTsModule('apps/mobile/src/shell/adapters/responsesFetch.ts')
const { createStatelessResponsesChatTransport } = await loadTsModule('apps/mobile/src/shell/adapters/responsesTransport.ts')
const { runRound } = await loadTsModule('src/features/chat/application/runRound.ts')
const { planSend } = await loadTsModule('src/services/chat/pure/chatPlans.ts')
const { humanizeChatError } = await loadTsModule('apps/mobile/src/presentation/chat/chatErrorText.ts')

const status = 400
const privateText = 'fixture-private-upstream-message'
const privateToken = 'fixture_private_token'
const failRound = async (bodyText) => {
  let attempts = 0
  const gateway = new ResponsesGateway({
    baseUrl: 'https://responses.invalid',
    fetchImpl: createResponsesFetch({
      readAuthorization: () => privateToken,
      network: {
        async fetchStream() {
          attempts += 1
          throw new NetworkError('http-status', 'upstream-not-ok', { status, bodyText })
        },
      },
    }),
  })
  let sdkError
  const transport = createStatelessResponsesChatTransport({
    prepare: async () => ({
      gateway: {
        async sendStatelessRound(request, options) {
          const result = await gateway.sendStatelessRound(request, options)
          sdkError = result.attempts.at(-1)?.error
          return result
        },
      },
      request: { model: 'fixture', input: [{ role: 'user', content: [
        { type: 'input_image', image_url: 'data:image/png;base64,AA==' },
      ] }] },
    }),
  })
  let nextId = 0
  let saved
  const plan = {
    clock: { now: () => 1000 },
    ids: { next: () => `fixture-id-${++nextId}` },
    settings: { read: () => ({ thinking: false, search: false }) },
    model: { current: () => 'fixture' },
  }
  const result = await runRound({
    store: { saveSession: async (session) => { saved = session } },
    registry: { begin: () => true, end: () => {} },
    transport,
    newCancellation: () => ({ cancelled: false, onCancel: () => () => {} }),
    plan,
    canContinue: () => false,
  }, planSend({ session: null, text: 'fixture image round', files: [] }, plan))

  assert.equal(attempts, 1)
  assert.equal(result.ok, true)
  assert.equal(result.value.status, 'error')
  const error = result.value.reply.error
  const card = humanizeChatError({ code: 'chat-round-error', retryable: true, ...error })
  assert.ok(saved)
  assert.equal(sdkError.code, 'http_400', 'SDK code is distinct from the upstream code')
  assert.doesNotMatch(JSON.stringify([sdkError, saved, error, card]), /fixture.private.(?:upstream.message|token)/)
  return { error, card }
}

test('#208 Responses HTTP 400: real upstream invalid_image and safe field label reach technical details', async () => {
  const { error, card } = await failRound(JSON.stringify({ error: {
    // The code occurs after the SDK excerpt. It must come from the structured HTTP envelope.
    message: `${privateText} ${privateToken} ${'x'.repeat(450)}`,
    type: 'invalid_request_error',
    code: 'invalid_image',
    param: 'input[0].content[1].image_url',
  } }))

  assert.deepEqual(error, { kind: 'http', status, message: 'HTTP 400', upstreamCode: 'invalid_image', detail: 'param: image_url' })
  assert.match(card.upstream, /code=invalid_image/)
  assert.match(card.upstream, /param: image_url/)
  assert.match(card.diagnostics, /上游 code: invalid_image/)
})

test('#208 Responses HTTP 400: allowed code does not enable arbitrary parameter text', async () => {
  const { error, card } = await failRound(JSON.stringify({ error: {
    code: 'invalid_image', param: `input[0].content[1].image_url.${privateToken}`, message: privateText,
  } }))
  assert.deepEqual(error, { kind: 'http', status, message: 'HTTP 400', upstreamCode: 'invalid_image' })
  assert.doesNotMatch(card.diagnostics, /param:/)
})

for (const [name, bodyText] of [
  ['unknown code (even if machine-shaped)', JSON.stringify({ error: {
    code: privateToken, type: 'invalid_image', param: 'image_url', message: privateText,
  } })],
  ['wrong source fields', JSON.stringify({ code: 'invalid_image', error: { type: 'invalid_image', param: 'image_url' } })],
  ['wrong types', JSON.stringify({ error: { code: ['invalid_image'], param: { key: 'image_url' } } })],
  ['non-JSON', `<html>${privateText} ${privateToken} invalid_image</html>`],
]) {
  test(`#208 Responses HTTP 400: ${name} remains unknown and redacted`, async () => {
    const { error, card } = await failRound(bodyText)
    assert.deepEqual(error, { kind: 'http', status, message: 'HTTP 400' })
    assert.match(card.diagnostics, /上游 code: unknown/)
    assert.doesNotMatch(card.diagnostics, /http_400|invalid_image|param:/)
  })
}
