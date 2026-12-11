// [layer: unit | dependencies: in-process Responses gateway, no network]
import assert from 'node:assert/strict'
import test from 'node:test'
import { installChatEnv, loadTsModule } from '../helpers/dom-env.mjs'

installChatEnv()
const chat = await loadTsModule('src/features/chat/index.ts')
const { createChatCancellation, createChatRoundRegistry } = await loadTsModule('apps/mobile/src/shell/adapters/chatDeps.ts')
const { createStatelessResponsesRoundRequest } = await loadTsModule('apps/mobile/src/shell/adapters/responsesRoundRequest.ts')
const { createStatelessResponsesChatTransport } = await loadTsModule('apps/mobile/src/shell/adapters/responsesTransport.ts')
const { ResponsesGateway } = await loadTsModule('packages/responses-sdk/src/index.ts')
const { toMessageItems } = await loadTsModule('apps/mobile/src/presentation/chat/chatScreenModel.ts')

const frame = (type, value) => `data: ${JSON.stringify({ type, ...value })}\n\n`

test('old upload error remains on its branch while production Responses rounds succeed', async () => {
  const calls = []
  let stop = false
  let rejectAtGateway = false
  let ports
  const gateway = new ResponsesGateway({
    baseUrl: 'https://fixture.invalid/v1',
    fetchImpl: async (_url, init) => {
      calls.push(JSON.parse(init.body))
      if (stop) {
        chat.stopRound(ports, 'session')
        throw new DOMException('aborted', 'AbortError')
      }
      if (rejectAtGateway) return new Response(JSON.stringify({ error: { code: 'upload_failed', message: 'upload failed' } }), { status: 400 })
      return new Response(frame('response.output_text.delta', { delta: 'mock response' }) + frame('response.completed', { response: { id: 'mock-response' } }))
    },
  })
  const image = { id: 'missing', name: 'image.png', mimeType: 'image/png', size: 12, serverId: null }
  const oldError = { kind: 'upload', message: '上传失败', retryable: true }
  let session = { id: 'session', title: 'fixture', createdAt: 1, updatedAt: 1, rootMessageId: 'u1', messages: [
    { id: 'u1', role: 'user', content: 'historical image', files: [image], createdAt: 1, selectedChildId: 'a1' },
    { id: 'a1', parentId: 'u1', role: 'assistant', blocks: [{ type: 'text', text: 'prior answer' }], status: 'done', createdAt: 1, selectedChildId: 'u2' },
    { id: 'u-old', parentId: 'a1', role: 'user', content: 'old alternate', createdAt: 1 },
    { id: 'u2', parentId: 'a1', role: 'user', content: 'old question', createdAt: 1, selectedChildId: 'a-old' },
    { id: 'a-other', parentId: 'u2', role: 'assistant', blocks: [], status: 'done', createdAt: 1 },
    { id: 'a-old', parentId: 'u2', role: 'assistant', blocks: [], status: 'stopped', error: oldError, createdAt: 1 },
  ] }
  const build = createStatelessResponsesRoundRequest({ resolveEndpoint: async () => ({ id: 'openai', model: 'gpt-4o', protocol: 'openai', baseUrl: 'https://api.openai.com/v1', providerKind: 'openai' }), attachments: { readMeta: async () => undefined, readOriginal: async () => undefined } })
  let sequence = 0
  ports = {
    store: { loadSession: async () => session, saveSession: async (next) => { session = next } },
    registry: createChatRoundRegistry(), newCancellation: createChatCancellation,
    plan: { clock: { now: () => 100 }, ids: { next: () => `new-${++sequence}` }, settings: { read: () => ({ thinking: true, search: false }) }, model: { current: () => 'gpt-5.4' } },
    transport: createStatelessResponsesChatTransport({ prepare: async (round) => ({ gateway, request: await build(round) }) }),
  }
  assert.equal(toMessageItems(session).at(-1).error.code, 'chat-upload-error')
  const expectRound = (result, count, status = 'done') => {
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(calls.length, count)
    assert.equal(result.value.status, status)
    const current = toMessageItems(session).at(-1)
    assert.notEqual(current.error?.code, 'chat-upload-error')
    assert.deepEqual(session.messages.find(({ id }) => id === 'a-old').error, oldError)
    return result.value.reply.id
  }
  expectRound(await chat.regenerateRound(ports, { sessionId: 'session', messageId: 'a-old' }), 1)
  expectRound(await chat.editRound(ports, { sessionId: 'session', messageId: 'u2', content: 'edited text' }), 2)
  const send = (text, files = []) => chat.sendRound(ports, { session, text, files })
  stop = true
  const stopped = expectRound(await send('stop me'), 3, 'stopped')
  stop = false
  expectRound(await chat.regenerateRound(ports, { sessionId: 'session', messageId: stopped }), 4)
  expectRound(await send('continue with text'), 5)
  assert.ok(calls.every((body) => !JSON.stringify(body).includes('input_image')))
  rejectAtGateway = true
  expectRound(await send('gateway control'), 6, 'error')
  assert.equal(toMessageItems(session).at(-1).error.kind, 'http')
  rejectAtGateway = false
  expectRound(await send('new attachment control', [image]), 6, 'error')
  assert.match(toMessageItems(session).at(-1).error.message, /图片原件不可用/)
})
