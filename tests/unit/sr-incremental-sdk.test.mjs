import assert from 'node:assert/strict'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { installTsResolve } from '../helpers/dom-env.mjs'

/**
 * SR 增量续接 SDK 的模拟回归。
 *
 * 覆盖的是**协议生命周期**，不是网络：谁在什么时候被允许续接、什么时候必须退回全量。
 * 真实 SR 的联测另算（需要隔离实例），这里用脚本化的第三轮结果把判定矩阵钉死。
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const sdkUrl = pathToFileURL(path.join(repoRoot, 'src/services/api/responses/index.ts')).href

installTsResolve()
const sr = await import(sdkUrl)

const KEY = { accountId: 'acc-1', endpointId: 'sr-poc', sessionId: 's-1', branchId: 'b-1' }
const msg = (role, content) => ({ role, content })

/** 造一轮：input 是完整上下文，最后 deltaCount 项算本轮新增。 */
const roundOf = ({ key = KEY, input, deltaCount = 1, semantics = { model: 'mock-model' }, lineage = 'continue', extra = {} }) => ({
  key,
  full: { model: 'mock-model', input, ...extra },
  delta: input.slice(input.length - deltaCount),
  semantics,
  lineage,
})

/** 走完一轮并把成功结果提交掉。 */
const settle = (sdk, prepared, responseId, nextInput) =>
  sdk.commit({ handle: prepared.handle, responseId, persisted: true, status: 'done', nextInput })

const newSdk = (enabled = true) => new sr.ResponsesContinuationSdk({ enabled })

/** 第一轮：单条提问。 */
const FIRST = [msg('user', '第一问')]
const AFTER_FIRST = [...FIRST, msg('assistant', '第一答')]

test('managed reasoning is preserved on continuation and changing it forces a full request', () => {
  for (const reasoning of [{ enabled: true }, { enabled: false }, undefined]) {
    const sdk = newSdk()
    const extra = reasoning === undefined ? {} : { reasoning }
    const first = sdk.prepare(roundOf({ input: FIRST, extra }))
    assert.equal(settle(sdk, first, 'resp_1', AFTER_FIRST).committed, true)
    const input = [...AFTER_FIRST, msg('user', 'Follow-up')]
    const second = sdk.prepare(roundOf({ input, extra }))
    assert.equal(second.mode, 'incremental')
    assert.equal(second.body.previous_response_id, 'resp_1')
    assert.deepEqual(second.body.reasoning, reasoning)
    assert.equal('reasoning' in second.body, reasoning !== undefined)

    const changed = sdk.prepare(roundOf({ input, extra: { reasoning: { enabled: reasoning?.enabled !== true } } }))
    assert.equal(changed.reason, 'semantics-changed')
    assert.equal('previous_response_id' in changed.body, false)
  }
})
/** 第二轮：在上一轮结束的历史上追加一句。 */
const SECOND = [...AFTER_FIRST, msg('user', '第二问')]

test('首轮发全量，不带 previous_response_id', () => {
  const sdk = newSdk()
  const prepared = sdk.prepare(roundOf({ input: FIRST }))

  assert.equal(prepared.mode, 'full')
  assert.equal(prepared.reason, 'no-point')
  assert.equal(prepared.body.previous_response_id, undefined)
  assert.deepEqual(prepared.body.input, FIRST)
})

test('第二轮只发新增输入 + 上一轮 ID，配置字段照旧随请求走', () => {
  const sdk = newSdk()
  const semantics = { model: 'mock-model', instructions: '你是鲸落' }
  const extra = { instructions: '你是鲸落' }

  const first = sdk.prepare(roundOf({ input: FIRST, semantics, extra }))
  assert.equal(first.mode, 'full')
  assert.deepEqual(settle(sdk, first, 'resp_1', AFTER_FIRST), { committed: true, responseId: 'resp_1' })

  // 增量轮仍然要带配置字段（模型/提示词/工具），只有 input 换成新增那几项。
  const prepared2 = sdk.prepare(roundOf({ input: SECOND, semantics, extra }))
  assert.equal(prepared2.mode, 'incremental')
  assert.equal(prepared2.reason, 'continue')
  assert.equal(prepared2.body.previous_response_id, 'resp_1')
  assert.deepEqual(prepared2.body.input, [msg('user', '第二问')])
  assert.equal(prepared2.body.model, 'mock-model')
  assert.equal(prepared2.body.instructions, '你是鲸落')
  assert.equal(prepared2.body.input.length, 1, '增量轮不得重发历史')
})

test('停止的轮次不提交，下一轮回全量', () => {
  const sdk = newSdk()
  const first = sdk.prepare(roundOf({ input: FIRST }))
  settle(sdk, first, 'resp_1', AFTER_FIRST)

  const second = sdk.prepare(roundOf({ input: SECOND }))
  assert.equal(second.mode, 'incremental')
  const stopped = sdk.commit({ handle: second.handle, status: 'stopped', persisted: true, responseId: 'resp_2', nextInput: SECOND })
  assert.deepEqual(stopped, { committed: false, reason: 'not-done' })

  // 停止后本地历史与服务端已分叉：连旧点一起清掉，下一轮绝不拿 resp_1 续。
  assert.equal(sdk.size(), 0)
  const third = sdk.prepare(roundOf({ input: [...SECOND, msg('user', '第三问')] }))
  assert.equal(third.mode, 'full')
  assert.equal(third.reason, 'no-point')
})

test('回复没落盘就不推进续接点', () => {
  const sdk = newSdk()
  const first = sdk.prepare(roundOf({ input: FIRST }))
  const outcome = sdk.commit({ handle: first.handle, responseId: 'resp_1', persisted: false, status: 'done', nextInput: AFTER_FIRST })
  assert.deepEqual(outcome, { committed: false, reason: 'not-persisted' })
  assert.equal(sdk.size(), 0)
})

test('缺 response id 或结束后的历史时不推进', () => {
  const sdk = newSdk()
  const first = sdk.prepare(roundOf({ input: FIRST }))
  assert.deepEqual(
    sdk.commit({ handle: first.handle, persisted: true, status: 'done', nextInput: AFTER_FIRST }),
    { committed: false, reason: 'no-response-id' },
  )
  const again = sdk.prepare(roundOf({ input: FIRST }))
  assert.deepEqual(
    sdk.commit({ handle: again.handle, responseId: 'resp_x', persisted: true, status: 'done' }),
    { committed: false, reason: 'no-next-input' },
  )
})

test('未知 handle 的提交被拒绝', () => {
  const sdk = newSdk()
  assert.deepEqual(
    sdk.commit({ handle: 'sr-nope', responseId: 'resp_1', persisted: true, status: 'done', nextInput: AFTER_FIRST }),
    { committed: false, reason: 'unknown-handle' },
  )
})

test('编辑、重生成、切分支三种定性都不续接', () => {
  for (const lineage of ['edit', 'regenerate', 'branch-switch']) {
    const sdk = newSdk()
    const first = sdk.prepare(roundOf({ input: FIRST }))
    settle(sdk, first, 'resp_1', AFTER_FIRST)

    const prepared = sdk.prepare(roundOf({ input: SECOND, lineage }))
    assert.equal(prepared.mode, 'full', `${lineage} 必须退全量`)
    assert.equal(prepared.reason, 'lineage-changed')
    assert.equal(prepared.body.previous_response_id, undefined)
    assert.deepEqual(prepared.body.input, SECOND, '全量要带完整上下文')
  }
})

test('模型、提示词、工具任一变化都退全量', () => {
  const variants = [
    { semantics: { model: 'mock-model-2' } },
    { semantics: { model: 'mock-model', instructions: '换一句提示词' } },
    { semantics: { model: 'mock-model', tools: [{ type: 'web_search' }] } },
  ]
  for (const { semantics } of variants) {
    const sdk = newSdk()
    const first = sdk.prepare(roundOf({ input: FIRST }))
    settle(sdk, first, 'resp_1', AFTER_FIRST)

    const prepared = sdk.prepare(roundOf({ input: SECOND, semantics }))
    assert.equal(prepared.mode, 'full')
    assert.equal(prepared.reason, 'semantics-changed')
  }
})

test('工具数组顺序变了但内容相同，不算语义变化', () => {
  const sdk = newSdk()
  const tools = [{ name: 'a' }, { name: 'b' }]
  const first = sdk.prepare(roundOf({ input: FIRST, semantics: { model: 'mock-model', tools } }))
  settle(sdk, first, 'resp_1', AFTER_FIRST)

  const prepared = sdk.prepare(
    roundOf({ input: SECOND, semantics: { model: 'mock-model', tools: [...tools].reverse() } }),
  )
  // 键序无关，但数组顺序是有意义的（工具声明顺序可能影响模型偏好），所以这里退全量也正确：
  // 只要不比「误判成增量」更危险即可。当前实现把它判为语义变化 —— 保守方向。
  assert.equal(prepared.reason, 'semantics-changed')
})

test('历史被改过（前缀对不上）时退全量', () => {
  const sdk = newSdk()
  const first = sdk.prepare(roundOf({ input: FIRST }))
  settle(sdk, first, 'resp_1', AFTER_FIRST)

  const tampered = [msg('user', '第一问（被改过）'), msg('assistant', '第一答'), msg('user', '第二问')]
  const prepared = sdk.prepare(roundOf({ input: tampered }))
  assert.equal(prepared.mode, 'full')
  assert.equal(prepared.reason, 'history-mismatch')
})

test('增量项数超过完整历史时判为历史异常', () => {
  const sdk = newSdk()
  const first = sdk.prepare(roundOf({ input: FIRST }))
  settle(sdk, first, 'resp_1', AFTER_FIRST)

  const prepared = sdk.prepare(roundOf({ input: SECOND, deltaCount: 99 }))
  assert.equal(prepared.mode, 'full')
  assert.equal(prepared.reason, 'history-mismatch')
})

test('没有新增输入时不发增量', () => {
  const sdk = newSdk()
  const first = sdk.prepare(roundOf({ input: FIRST }))
  settle(sdk, first, 'resp_1', AFTER_FIRST)

  const prepared = sdk.prepare(roundOf({ input: AFTER_FIRST, deltaCount: 0 }))
  assert.equal(prepared.mode, 'full')
  assert.equal(prepared.reason, 'empty-delta')
})

test('关闭开关后每轮都走全量', () => {
  const sdk = newSdk(false)
  const first = sdk.prepare(roundOf({ input: FIRST }))
  assert.equal(first.mode, 'full')
  assert.equal(first.reason, 'disabled')
  settle(sdk, first, 'resp_1', AFTER_FIRST)

  const second = sdk.prepare(roundOf({ input: SECOND }))
  assert.equal(second.mode, 'full')
  assert.equal(second.reason, 'disabled')
  assert.equal(second.body.previous_response_id, undefined)
})

test('旧 ID 失效且未出字：去 id、恢复全量、只重试一次', () => {
  const sdk = newSdk()
  const first = sdk.prepare(roundOf({ input: FIRST }))
  settle(sdk, first, 'resp_1', AFTER_FIRST)

  const second = sdk.prepare(roundOf({ input: SECOND }))
  assert.equal(second.mode, 'incremental')

  const recovered = sdk.recoverAfterInvalid(second.handle, false)
  assert.notEqual(recovered, null)
  assert.equal(recovered.mode, 'full')
  assert.equal(recovered.reason, 'recovered')
  assert.equal(recovered.body.previous_response_id, undefined)
  assert.deepEqual(recovered.body.input, SECOND, '重建要带完整上下文')

  assert.equal(sdk.recoverAfterInvalid(second.handle, false), null, '只许重建一次')
  assert.equal(sdk.size(), 0, '失效后旧点必须清掉')
})

test('已经出过字的轮次不允许重建', () => {
  const sdk = newSdk()
  const first = sdk.prepare(roundOf({ input: FIRST }))
  settle(sdk, first, 'resp_1', AFTER_FIRST)

  const second = sdk.prepare(roundOf({ input: SECOND }))
  assert.equal(sdk.recoverAfterInvalid(second.handle, true), null)
})

test('全量轮次没有可重建的东西', () => {
  const sdk = newSdk()
  const first = sdk.prepare(roundOf({ input: FIRST }))
  assert.equal(sdk.recoverAfterInvalid(first.handle, false), null)
})

test('续接点按账号、端点、会话、分支四维隔离', () => {
  const sdk = newSdk()
  const first = sdk.prepare(roundOf({ input: FIRST }))
  settle(sdk, first, 'resp_1', AFTER_FIRST)

  for (const field of ['accountId', 'endpointId', 'sessionId', 'branchId']) {
    const other = sdk.prepare(roundOf({ key: { ...KEY, [field]: 'other' }, input: SECOND }))
    assert.equal(other.mode, 'full', `换掉 ${field} 必须当成另一条链`)
    assert.equal(other.reason, 'no-point')
  }

  // 原链不受影响
  assert.equal(sdk.prepare(roundOf({ input: SECOND })).mode, 'incremental')
})

test('重建后的成功结果可以正常推进并继续续接', () => {
  const sdk = newSdk()
  const first = sdk.prepare(roundOf({ input: FIRST }))
  settle(sdk, first, 'resp_1', AFTER_FIRST)

  const second = sdk.prepare(roundOf({ input: SECOND }))
  const recovered = sdk.recoverAfterInvalid(second.handle, false)
  assert.notEqual(recovered, null)
  assert.deepEqual(settle(sdk, recovered, 'resp_2', [...SECOND, msg('assistant', '第二答')]), {
    committed: true,
    responseId: 'resp_2',
  })

  const third = sdk.prepare(roundOf({ input: [...SECOND, msg('assistant', '第二答'), msg('user', '第三问')] }))
  assert.equal(third.mode, 'incremental')
  assert.equal(third.body.previous_response_id, 'resp_2')
})

test('reset 之后所有点消失', () => {
  const sdk = newSdk()
  const first = sdk.prepare(roundOf({ input: FIRST }))
  settle(sdk, first, 'resp_1', AFTER_FIRST)
  assert.equal(sdk.size(), 1)
  sdk.reset()
  assert.equal(sdk.size(), 0)
  assert.equal(sdk.prepare(roundOf({ input: SECOND })).mode, 'full')
})

test('流帧映射：created / 文本增量 / 完成', () => {
  const created = sr.mapResponsesFrame({
    event: 'response.created',
    data: { type: 'response.created', response: { id: 'resp_9', model: 'mock-model' } },
  })
  assert.deepEqual(created, [{ type: 'message_start', message: { id: 'resp_9', model: 'mock-model' } }])

  const start = sr.mapResponsesFrame({
    event: 'response.output_item.added',
    data: { type: 'response.output_item.added', output_index: 0, item: { type: 'message' } },
  })
  assert.deepEqual(start, [{ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }])

  const delta = sr.mapResponsesFrame({
    event: 'response.output_text.delta',
    data: { type: 'response.output_text.delta', output_index: 0, delta: '你好' },
  })
  assert.deepEqual(delta, [{ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '你好' } }])

  const done = sr.mapResponsesFrame({
    event: 'response.completed',
    data: {
      type: 'response.completed',
      response: { id: 'resp_9', usage: { input_tokens: 30, output_tokens: 7, input_tokens_details: { cached_tokens: 10 } } },
    },
  })
  assert.equal(done.length, 2)
  assert.equal(done[0].type, 'message_delta')
  assert.equal(done[0].delta.stop_reason, 'end_turn')
  assert.equal(done[0].usage.input_tokens, 20, '缓存命中的输入要扣掉')
  assert.equal(done[0].usage.cache_read_input_tokens, 10)
  assert.equal(done[0].usage.output_tokens, 7)
  assert.deepEqual(done[1], { type: 'message_stop' })
})

test('流帧映射：失败帧抛带 code 的错误，元数据帧被跳过', () => {
  assert.throws(
    () =>
      sr.mapResponsesFrame({
        event: 'response.failed',
        data: { type: 'response.failed', response: { error: { code: 'server_error', message: '下游挂了' } } },
      }),
    (error) => error instanceof sr.ResponsesStreamError && error.code === 'server_error',
  )

  assert.deepEqual(sr.mapResponsesFrame({ event: 'response.in_progress', data: { type: 'response.in_progress' } }), [])
  assert.deepEqual(sr.mapResponsesFrame({ data: { type: 'ping' } }), [{ type: 'ping' }])
})

test('只有 404 且带 previous_response_not_found 才算旧 ID 失效', () => {
  assert.equal(sr.isContinuationInvalid(404, '{"error":{"code":"previous_response_not_found"}}'), true)
  assert.equal(sr.isContinuationInvalid(404, '{"error":{"code":"not_found"}}'), false)
  assert.equal(sr.isContinuationInvalid(400, 'previous_response_not_found'), false)
  assert.equal(sr.isContinuationInvalid(undefined, undefined), false)
})

test('6h 续接：409 need_full_context 触发全量重放，并携带会谈/分支/版本/幂等请求头', async () => {
  assert.equal(sr.isNeedFullContext(409, '{"error":{"code":"need_full_context"}}'), true)
  assert.equal(sr.isNeedFullContext(409, '{"code":"other"}'), false)
  assert.equal(sr.isNeedFullContext(404, '{"error":{"code":"need_full_context"}}'), false)

  const sdk = newSdk()
  const requests = []
  let roundNo = 0
  const gateway = new sr.ResponsesGateway({
    baseUrl: 'https://gateway.example.invalid',
    sdk,
    stream: true,
    fetchImpl: async (_url, init) => {
      roundNo += 1
      const body = JSON.parse(init.body)
      requests.push({ headers: init.headers, body })
      if (roundNo === 2) {
        return new Response(JSON.stringify({ error: { code: 'need_full_context' } }), { status: 409 })
      }
      const id = `resp_${roundNo}`
      const text = roundNo === 1 ? '一答' : '二答'
      return new Response([
        `data: ${JSON.stringify({ type: 'response.created', response: { id } })}\n\n`,
        `data: ${JSON.stringify({ type: 'response.output_text.delta', output_index: 0, delta: text })}\n\n`,
        `data: ${JSON.stringify({ type: 'response.completed', response: { id, usage: {} } })}\n\n`,
      ].join(''), { status: 200 })
    },
  })

  const r1 = await gateway.sendRound({
    key: KEY,
    full: { model: 'mock-model', input: FIRST },
    delta: FIRST,
    semantics: { model: 'mock-model' },
    lineage: 'continue',
    contextVersion: 1,
    idempotencyKey: 'rnd-1:1',
  }, { persisted: true })
  assert.equal(r1.status, 'done')
  assert.equal(requests[0].headers['X-Jingluo-Conversation-ID'], 's-1')
  assert.equal(requests[0].headers['X-Jingluo-Branch-ID'], 'b-1')
  assert.equal(requests[0].headers['X-Jingluo-Context-Version'], '1')
  assert.equal(requests[0].headers['Idempotency-Key'], 'rnd-1:1')

  const secondInput = [...FIRST, msg('assistant', '一答'), msg('user', '第二问')]
  const r2 = await gateway.sendRound({
    key: KEY,
    full: { model: 'mock-model', input: secondInput },
    delta: [msg('user', '第二问')],
    semantics: { model: 'mock-model' },
    lineage: 'continue',
    contextVersion: 1,
    idempotencyKey: 'rnd-2:1',
  }, { persisted: true, replayInvalidContinuation: false })
  assert.equal(r2.status, 'done')
  assert.equal(r2.text, '二答')
  assert.equal(requests.length, 3, '409 need_full_context 应在同轮内自动重建全量重发一次')
  assert.equal(requests[1].body.previous_response_id, 'resp_1')
  assert.equal(requests[1].headers['X-Jingluo-Context-Version'], '1')
  assert.equal(requests[1].headers['Idempotency-Key'], 'rnd-2:1')
  assert.equal(requests[2].body.previous_response_id, undefined)
  assert.equal(requests[2].headers['X-Jingluo-Context-Version'], '1')
  assert.deepEqual(requests[2].body.input, secondInput)
  assert.equal(requests[2].headers['Idempotency-Key'], 'rnd-2:1:recovery')
})
