import assert from 'node:assert/strict'
import { test } from 'node:test'
import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
const { createStatelessResponsesRoundRequest } = await loadTsModule(
  'apps/mobile/src/shell/adapters/responsesRoundRequest.ts',
)
const { ResponsesGateway } = await loadTsModule('packages/responses-sdk/src/index.ts')

const ask = (history = [], files = [], model = 'local-model') => ({
  context: { history, question: { id: 'current', role: 'user', content: 'Now?', files } },
  switches: { model, thinking: false, search: false },
})
const frame = (type, data) => `event: ${type}\r\ndata: ${JSON.stringify({ type, ...data })}\r\n\r\n`
const delta = (text) => frame('response.output_text.delta', { delta: text })
const completed = frame('response.completed', { response: { id: 'never-reused' } })
const chunks = (...parts) => new ReadableStream({
  start(controller) {
    for (const part of parts) controller.enqueue(new TextEncoder().encode(part))
    controller.close()
  },
})
const testGateway = (bodyOf, sent = []) => new ResponsesGateway({
  baseUrl: 'https://not-contacted.invalid',
  fetchImpl: async (_url, init) => {
    sent.push(JSON.parse(init.body))
    return { ok: true, status: 200, body: bodyOf() }
  },
})

const user = (content, files) => ({ id: 'earlier', role: 'user', content, files })

test('production resends assembled local history and attachment text without continuation identity', async () => {
  const reads = []
  const logs = []
  const available = { id: 'att:one', name: 'notes.txt', parserVersion: 'specific' }
  const missing = { id: 'att:two', name: 'missing.txt' }
  const sent = []
  const builder = createStatelessResponsesRoundRequest({
    compaction: { readScopeId: () => assert.fail('no local session: no epochs to read') },
    readCustomPrompt: () => 'Local instructions',
    attachments: {
      async readParseProgress(id, version) {
        reads.push([id, version])
        return id === available.id ? { done: true, text: 'Local parsed attachment' } : undefined
      },
    },
    log: (event, detail) => logs.push([event, detail]),
  })
  const gateway = testGateway(() => chunks(completed), sent)
  const first = await builder(ask())
  const result = await gateway.sendStatelessRound({ ...first, previous_response_id: 'stale', store: true })
  const second = await builder(ask([user('Earlier?', [available])], [missing]))
  await gateway.sendStatelessRound(second, { deferCommit: true })

  assert.equal(first.store, false)
  assert.equal(result.status, 'done')
  assert.equal(result.committed, false)
  assert.equal(result.pending, undefined)
  assert.equal(result.responseId, undefined)
  assert.equal(sent.length, 2)
  assert.deepEqual(sent.map(({ store, stream }) => [store, stream]), [[false, true], [false, true]])
  assert.ok(sent.every((body) => !('previous_response_id' in body)))
  assert.equal(sent[1].instructions, 'Local instructions')
  assert.deepEqual(sent[1].input, [
    { role: 'user', content: '【附件：notes.txt】\nLocal parsed attachment\n\nEarlier?' },
    { role: 'user', content: 'Now?' },
  ])
  assert.deepEqual(reads[0], [available.id, available.parserVersion])
  assert.equal(reads[1][0], missing.id)
  assert.ok(logs.some(([event, detail]) => event === 'attachment-text-missing' && detail.reason === 'record-missing'))
  assert.doesNotMatch(JSON.stringify(sent), /att:|file_id|image_url|serverId/)
})

test('missing model fails explicitly before building or sending a payload', async () => {
  await assert.rejects(createStatelessResponsesRoundRequest({})(ask([], [], ' ')), /responses-model-unavailable/)
})

test('a current image fails explicitly without reading or leaking a provider file ID', async () => {
  const builder = createStatelessResponsesRoundRequest({
    resolveEndpoint: async () => ({ protocol: 'openai', id: 'builtin', baseUrl: 'https://other.invalid/v1' }),
    attachments: {
      readParseProgress: () => assert.fail('images do not read document text'),
      readMeta: () => assert.fail('unsupported source cannot read local images'),
      readOriginal: () => assert.fail('unsupported source cannot read local images'),
    },
  })
  for (const image of [{ isImage: true }, { mimeType: 'image/png' }]) {
    await assert.rejects(
      builder(ask([], [{ ...image, id: 'img', name: 'img.png', serverId: 'private-file-id' }])),
      (error) => /不支持发送图片/.test(error.message) && !error.message.includes('private-file-id'),
    )
  }
})

const { imageMimeOf, supportsResponsesImages } = await loadTsModule('apps/mobile/src/shell/adapters/responsesImages.ts')
const { readPickedResponsesImage } = await loadTsModule('apps/mobile/src/shell/adapters/responsesImagePicker.ts')

test('picked browser bytes are bounded and sniffed without fetching picker URI', async () => {
  const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0YQAAAAASUVORK5CYII=', 'base64')
  const photo = { uri: 'https://not-contacted.invalid/private', size: 0, mimeType: 'application/octet-stream' }
  const file = new Blob([bytes])
  const prepared = await readPickedResponsesImage({ ...photo, file }, true)
  assert.equal(prepared.mimeType, 'image/png')
  assert.deepEqual(prepared.bytes, new Uint8Array(bytes))
  for (const mimeType of ['image/*', 'image/x-png; charset=binary']) {
    const providerImage = await readPickedResponsesImage({ ...photo, file, mimeType }, true)
    assert.equal(providerImage.mimeType, 'image/png')
  }
  const jpegWithTail = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0xff, 0xd9, 0x00, 0x00, 0x4d, 0x50])
  assert.equal(imageMimeOf(new Uint8Array(jpegWithTail)), 'image/jpeg')
  const preparedJpeg = await readPickedResponsesImage({ ...photo, mimeType: 'image/jpeg', file: new Blob([jpegWithTail]) }, true)
  assert.equal(preparedJpeg.mimeType, 'image/jpeg')
  const truncatedJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46])
  assert.equal(imageMimeOf(new Uint8Array(truncatedJpeg)), undefined)
  await assert.rejects(readPickedResponsesImage({ ...photo, mimeType: 'image/jpeg', file: new Blob([truncatedJpeg]) }, true), { reason: 'corrupt' })
  await assert.rejects(readPickedResponsesImage({ ...photo, file }, false), { reason: 'no-capability' })
  await assert.rejects(readPickedResponsesImage({ ...photo, file, mimeType: 'image/jpeg' }, true), { reason: 'corrupt' })
  await assert.rejects(readPickedResponsesImage({ ...photo, file, size: 21 * 1024 ** 2 }, true), { reason: 'too-large' })
  await assert.rejects(readPickedResponsesImage(photo, true), { reason: 'corrupt' })
})

const managedImageTarget = { sourceId: 'builtin', protocol: 'openai', baseUrl: 'https://api.nekoai.com.cn/v1', model: 'deepseek-v4.1-flash' }

test('image eligibility is constrained to proven host/model or explicit protocol-compatible capability', () => {
  assert.equal(supportsResponsesImages(managedImageTarget), true)
  for (const change of [
    { baseUrl: 'https://api.nekoai.com.cn.attacker.invalid/v1' },
    { baseUrl: 'https://api.nekoai.com.cn/v1/custom' },
    { baseUrl: 'http://api.nekoai.com.cn/v1' },
    { sourceId: 'thirdparty' },
    { model: 'deepseek-v4.1-flash-lite' },
    { model: '' },
    { protocol: 'anthropic', vision: true },
  ]) assert.equal(supportsResponsesImages({ ...managedImageTarget, ...change }), false)
  assert.equal(supportsResponsesImages({ sourceId: 'thirdparty', protocol: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' }), true)
  assert.equal(supportsResponsesImages({ sourceId: 'thirdparty', protocol: 'openai', baseUrl: 'https://proxy.invalid/v1', model: 'gpt-4o-mini' }), false)
  // Managed source tri-state: explicit true allows, explicit false denies, undeclared (undefined) falls back to verified default model.
  assert.equal(supportsResponsesImages({ ...managedImageTarget, managed: true, vision: true }), true)
  assert.equal(supportsResponsesImages({ ...managedImageTarget, managed: true, vision: false }), false)
  assert.equal(supportsResponsesImages({ ...managedImageTarget, managed: true, vision: undefined }), true)
  assert.equal(supportsResponsesImages({ sourceId: 'builtin', protocol: 'openai', baseUrl: 'https://gateway.example.invalid/v1', model: 'deepseek-v4.1-flash', managed: true }), true)
  assert.equal(supportsResponsesImages({ sourceId: 'builtin', protocol: 'openai', baseUrl: 'https://gateway.example.invalid/v1', model: 'text-only-model', managed: true }), false)
})

test('even a supported source will not forward a legacy file ID or resolve it locally', async () => {
  const image = { id: `att:${'a'.repeat(64)}`, name: 'file.png', mimeType: 'image/png', serverId: 'private-provider-id' }
  const builder = createStatelessResponsesRoundRequest({
    resolveEndpoint: async () => ({ ...managedImageTarget, id: managedImageTarget.sourceId }),
    attachments: {
      readParseProgress: () => assert.fail('images do not read document text'),
      readMeta: () => assert.fail('legacy image cannot resolve local metadata'),
      readOriginal: () => assert.fail('legacy image cannot resolve local originals'),
    },
  })
  await assert.rejects(builder(ask([], [image])), (error) => /原件不可用/.test(error.message) && !error.message.includes(image.serverId))
  const history = await builder(ask([user('Earlier?', [image])]))
  assert.deepEqual(history.input[0], { role: 'user', content: 'Earlier?' })
  assert.doesNotMatch(JSON.stringify(history), /private-provider-id|file_id|image_url/)
})

const incomplete = frame('response.incomplete', { response: { incomplete_details: { reason: 'max_output_tokens' } } })
const failed = frame('response.failed', { response: { error: { code: 'provider_failed' } } })
const doneSentinel = 'data: [DONE]\r\n\r\n'
for (const [name, suffix, code] of [
  ['EOF or output_text.done alone', frame('response.output_text.done', {}), undefined],
  ['legacy sentinel even if later bytes claim completion', doneSentinel + completed, undefined],
  ['incomplete', incomplete, 'response_incomplete'],
  ['failed', failed, 'provider_failed'],
  ['malformed terminal', 'event: response.completed\r\ndata: broken json\r\n\r\n', undefined],
]) {
  test(`stateless ${name} preserves partial text but does not succeed`, async () => {
    const gateway = testGateway(() => chunks(delta('partial'), suffix))
    const result = await gateway.sendStatelessRound({ model: 'model', input: [] })
    assert.equal(result.status, 'error')
    assert.equal(result.text, 'partial')
    assert.equal(result.attempts.length, 1)
    assert.equal(result.attempts[0].error?.code, code)
  })
}

test('explicit cancellation and timeout settle even when the injected body stays open', async () => {
  for (const userCancelled of [false, true]) {
    const external = new AbortController()
    const gateway = new ResponsesGateway({
      baseUrl: 'https://not-contacted.invalid',
      timeoutMs: userCancelled ? 1000 : 20,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        body: new ReadableStream({ start: (out) => out.enqueue(new TextEncoder().encode(
          delta('partial') + (userCancelled ? delta('must not be emitted') + completed : ''),
        )) }),
      }),
    })
    const result = await gateway.sendStatelessRound({ model: 'model', input: [] }, {
      signal: external.signal,
      onEvent: () => { if (userCancelled) external.abort() },
    })
    assert.equal(result.status, userCancelled ? 'stopped' : 'error')
    assert.equal(result.text, 'partial')
    assert.equal(result.attempts[0].error?.code, userCancelled ? undefined : 'timeout')
  }
})

test('default Responses URL does not duplicate an existing /v1', async () => {
  for (const [baseUrl, expected] of [
    ['https://not-contacted.invalid/', 'https://not-contacted.invalid/v1/responses'],
    ['https://not-contacted.invalid/v1/', 'https://not-contacted.invalid/v1/responses'],
    ['https://not-contacted.invalid/prefix/v1/', 'https://not-contacted.invalid/prefix/v1/responses'],
  ]) {
    const gateway = new ResponsesGateway({
      baseUrl,
      fetchImpl: async (url) => {
        assert.equal(url, expected)
        return { ok: true, status: 200, body: chunks(completed) }
      },
    })
    assert.equal((await gateway.sendStatelessRound({ model: 'model', input: [] })).status, 'done')
  }
})

test('data mentioning [DONE] is preserved; handles split CRLF and CR-only lines', async () => {
  const text = 'Literal [DONE] in output'
  const encoded = delta(text)
  const split = encoded.indexOf('\r') + 1
  const gateway = testGateway(() => chunks(encoded.slice(0, split), encoded.slice(split), completed.replaceAll('\r\n', '\r')))
  const events = []
  const result = await gateway.sendStatelessRound({ model: 'model', input: [] }, { onEvent: (event) => events.push(event) })
  assert.equal(result.status, 'done')
  assert.equal(result.text, text)
  assert.equal(events.filter((event) => event.type === 'message_stop').length, 1)
})

const phasedBudgets = { headersMs: 40, firstProgressMs: 40, idleMs: 40, roundMs: 300 }
const basicRequest = { model: 'model', input: [] }

test('phased Responses distinguishes withheld headers from a heartbeat-only stream', async () => {
  const noHeaders = new ResponsesGateway({
    baseUrl: 'https://not-contacted.invalid',
    fetchImpl: () => new Promise(() => {}),
  })
  const withoutHeaders = await noHeaders.sendStatelessRound(basicRequest, { timeouts: phasedBudgets })
  assert.equal(withoutHeaders.attempts[0].error?.code, 'timeout_headers')

  const heartbeat = testGateway(() => new ReadableStream({
    start(out) { out.enqueue(new TextEncoder().encode(': heartbeat\r\n\r\n')) },
  }))
  const result = await heartbeat.sendStatelessRound(basicRequest, { timeouts: phasedBudgets })
  assert.equal(result.attempts[0].error?.code, 'timeout_first_progress')
})

test('phased Responses retains partial text on idle, records timing, and rechecks expiry on foreground', async () => {
  const events = []
  let resume
  let unsubscribed = false
  let now = Date.now()
  const wallClock = Date.now
  Date.now = () => now
  try {
    const gateway = testGateway(() => new ReadableStream({
      start(out) { out.enqueue(new TextEncoder().encode(delta('partial'))) },
    }))
    const result = await gateway.sendStatelessRound(basicRequest, {
      timeouts: phasedBudgets,
      subscribeForeground(check) {
        resume = check
        return () => { unsubscribed = true }
      },
      onTiming(event) {
        events.push(event.phase)
        if (event.phase === 'first-progress') queueMicrotask(() => {
          now += phasedBudgets.idleMs + 1
          resume()
        })
      },
    })
    assert.equal(result.status, 'error')
    assert.equal(result.text, 'partial')
    assert.equal(result.attempts[0].error?.code, 'timeout_idle')
    assert.deepEqual(events, ['outbound', 'headers', 'first-progress'])
    assert.equal(unsubscribed, true)
  } finally {
    Date.now = wallClock
  }
})

test('phase timeout budgets must be finite and positive', async () => {
  const gateway = testGateway(() => chunks(completed))
  for (const phase of ['headersMs', 'firstProgressMs', 'idleMs', 'roundMs']) {
    for (const value of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      await assert.rejects(
        gateway.sendStatelessRound({ model: 'model', input: [] }, { timeouts: { headersMs: 100, firstProgressMs: 100, idleMs: 100, roundMs: 100, [phase]: value } }),
        { name: 'RangeError', message: `responses-sdk: timeouts.${phase} must be a finite positive number` },
      )
    }
  }
})

test('foreground disposer failure does not replace a completed result', async () => {
  const gateway = testGateway(() => chunks(completed))
  const result = await gateway.sendStatelessRound({ model: 'model', input: [] }, {
    subscribeForeground: () => () => { throw new Error('disposer failed') },
  })
  assert.equal(result.status, 'done')
  assert.equal(result.text, '')
})

const budgets = { headersMs: 20, firstProgressMs: 20, idleMs: 20, roundMs: 150 }
test('phase deadlines distinguish withheld headers, heartbeat and partial idle', async () => {
  for (const phase of ['headers', 'first', 'idle']) {
    const timing = []
    const gateway = new ResponsesGateway({ baseUrl: 'https://unused.invalid', fetchImpl: async () => {
      if (phase === 'headers') return new Promise(() => {})
      return { ok: true, status: 200, body: new ReadableStream({ start(c) {
        c.enqueue(new TextEncoder().encode(phase === 'idle' ? delta('partial') : ': heartbeat\n\n'))
      } }) }
    } })
    const result = await gateway.sendStatelessRound({ model: 'm', input: [] }, { timeouts: budgets, onTiming: e => timing.push(e) })
    assert.equal(result.attempts[0].error.code, phase === 'headers' ? 'timeout_headers' : phase === 'first' ? 'timeout_first_progress' : 'timeout_idle')
    assert.equal(result.text, phase === 'idle' ? 'partial' : '')
    assert.equal(timing.filter(e => e.phase === 'first-progress').length, phase === 'idle' ? 1 : 0)
  }
})

test('foreground expiry settles once and timing observers cannot break a request', async () => {
  let foreground
  let disposed = 0
  const gateway = new ResponsesGateway({ baseUrl: 'https://unused.invalid', fetchImpl: () => new Promise(() => {}) })
  const result = gateway.sendStatelessRound({ model: 'm', input: [] }, { timeouts: budgets,
    onTiming: () => { throw new Error('observer') }, subscribeForeground: cb => { foreground = cb; return () => { disposed++ } } })
  await new Promise(resolve => setTimeout(resolve, 25))
  foreground()
  assert.equal((await result).attempts[0].error.code, 'timeout_headers')
  assert.equal(disposed, 1)
})

 test("explicit gateway total deadline is not overridden by longer phase budgets", async () => {
  let sent = 0
  const gateway = new ResponsesGateway({ baseUrl: "https://unused.invalid", timeoutMs: 20, fetchImpl: () => { sent++; return new Promise(() => {}) } })
  const result = await gateway.sendStatelessRound({ model: "m", input: [] }, { timeouts: { headersMs: 30000, firstProgressMs: 45000, idleMs: 35000, roundMs: 300000 } })
  assert.equal(result.attempts[0].error.code, "timeout_round")
  assert.equal(sent, 1)
})

test("explicit per-round timeout budget wins over the gateway fallback", async () => {
  const gateway = new ResponsesGateway({ baseUrl: "https://unused.invalid", timeoutMs: 100, fetchImpl: () => new Promise(() => {}) })
  const result = await gateway.sendStatelessRound({ model: "m", input: [] }, { timeouts: { headersMs: 15, firstProgressMs: 30, idleMs: 20, roundMs: 40 } })
  assert.equal(result.attempts[0].error.code, "timeout_headers")
})

test('round budget starts before synchronous preparation and prevents expired outbound', async () => {
  let sent = 0
  const sdk = { prepare: () => {
    const until = Date.now() + 35
    while (Date.now() < until) {}
    return { mode: 'full', reason: 'disabled', body: { model: 'm', input: [] }, handle: {} }
  } }
  const gateway = new ResponsesGateway({ baseUrl: 'https://unused.invalid', timeoutMs: 20, sdk,
    fetchImpl: () => { sent++; return new Promise(() => {}) } })
  const result = await gateway.sendRound({ key: { accountId: 'a', endpointId: 'e', sessionId: 's', branchId: 'b' },
    full: { model: 'm', input: [] }, delta: [], semantics: { model: 'm' }, lineage: 'continue' },
    { deferCommit: true, timeouts: { headersMs: 100, firstProgressMs: 100, idleMs: 100, roundMs: 100 } })
  assert.equal(result.attempts[0].error.code, 'timeout_round')
  assert.equal(sent, 0)
})

test('continuation recovery cannot reset an expired logical round deadline', async () => {
  let sent = 0
  const prepared = { mode: 'incremental', reason: 'enabled', body: { model: 'm', input: [], previous_response_id: 'old' }, handle: {} }
  const sdk = { prepare: () => prepared, recoverAfterInvalid: () => {
    const until = Date.now() + 35
    while (Date.now() < until) {}
    return { ...prepared, mode: 'full' }
  } }
  const gateway = new ResponsesGateway({ baseUrl: 'https://unused.invalid', timeoutMs: 20, sdk,
    fetchImpl: async () => { sent++; return { ok: false, status: 404, text: async () => JSON.stringify({ error: { code: 'previous_response_not_found', message: 'Previous response not found' } }), body: null } } })
  const result = await gateway.sendRound({ key: { accountId: 'a', endpointId: 'e', sessionId: 's', branchId: 'b' },
    full: { model: 'm', input: [] }, delta: [], semantics: { model: 'm' }, lineage: 'continue' },
    { deferCommit: true, timeouts: { headersMs: 100, firstProgressMs: 100, idleMs: 100, roundMs: 100 } })
  assert.equal(result.attempts.length, 2)
  assert.equal(result.attempts[1].error.code, 'timeout_round')
  assert.equal(sent, 1)
})
