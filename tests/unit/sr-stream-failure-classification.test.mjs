// [layer: unit | 依赖: 无（注入 fetchImpl；流式用真 ReadableStream，不是 mock 掉解析） | 耗时: <1s]
// 流式路径的失败分类不变式：**HTTP 非 2xx / 没有 body / 流里没有完成帧，一律不许被当成 done**，
// 且失败绝不推进续接点；而「旧 id 失效（SR 的 `previous_response_not_found`）仍必须可重建一次」。
//
// 背景：主代理怀疑流式 404 + null body 会被当 done。实跑结论是**不成立**（当前树 fail-closed），
// 这组用例把它固定下来，免得以后谁调换 settle/分支顺序时悄悄退化。
//
//   node --test tests/unit/sr-stream-failure-classification.test.mjs
import assert from 'node:assert/strict'
import path from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { installTsResolve } from '../helpers/dom-env.mjs'

installTsResolve()
const sr = await import(pathToFileURL(path.join(process.cwd(), 'src/services/api/responses/index.ts')).href)

const KEY = { accountId: 'a', endpointId: 'e', sessionId: 's', branchId: 'b' }
const FIRST = [{ role: 'user', content: '问' }]
/** `nextInputOf` = `[...full.input, { role: 'assistant', content: 回复正文 }]`，所以第二轮的
 *  历史必须逐字写成「首轮 input + 助手正文」才判成增量（这里正文为空串，见 STREAM-FAIL-01）。 */
const SECOND = [...FIRST, { role: 'assistant', content: '' }, { role: 'user', content: '问2' }]

const roundOf = (input = FIRST) => ({
  key: KEY,
  full: { model: 'm', input },
  delta: input.slice(-1),
  semantics: { model: 'm' },
  lineage: 'continue',
})

/** 真 ReadableStream 的 SSE 应答（走网关自己的读流/拆帧逻辑）。 */
const sseResponse = (frames) => {
  const encoder = new TextEncoder()
  return {
    ok: true,
    status: 200,
    body: new ReadableStream({
      start(controller) {
        for (const frame of frames) {
          controller.enqueue(encoder.encode(frame))
        }
        controller.close()
      },
    }),
    text: async () => '',
  }
}

/** 依次返回脚本化应答；最后一个重复使用。 */
const gatewayOf = (responses) => {
  const queue = [...responses]
  const sdk = new sr.ResponsesContinuationSdk({ enabled: true })
  const seen = []
  const gateway = new sr.ResponsesGateway({
    baseUrl: 'http://sr.test',
    sdk,
    fetchImpl: async () => {
      const next = queue.length > 1 ? queue.shift() : queue[0]
      seen.push(next.status)
      return next
    },
  })
  return { gateway, sdk, seen }
}

/** SR 的旧 id 失效应答体（判据是这条错误码，不是状态码本身）。 */
const NOT_FOUND = {
  ok: false,
  status: 404,
  body: null,
  text: async () => '{"error":{"code":"previous_response_not_found","message":"not found"}}',
}
const completed = ['event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_9"}}\n\n']

test('STREAM-FAIL-01 | 非 2xx 404（SR 失效码）→ 重建一次后成功：done 且立点', async () => {
  const { gateway, sdk, seen } = gatewayOf([sseResponse(completed), NOT_FOUND, sseResponse(completed)])

  // 首轮建点（只有真的有过续接点，404 才有「重建」可说）
  const first = await gateway.sendRound(roundOf(), { persisted: true })
  assert.equal(first.committed, true)

  // 第二轮命中旧 id 失效 → 去掉 id 重建一次 → 成功
  const result = await gateway.sendRound(roundOf(SECOND), { persisted: true })
  assert.equal(result.mode, 'full', '重建轮走全量')
  assert.equal(result.attempts[0].invalidated, true, '第一发必须被判成失效，而不是普通错误')
  assert.equal(result.status, 'done')
  assert.equal(result.committed, true)
  assert.deepEqual(seen, [200, 404, 200], '旧 id 失效必须真的重建一次')
})

test('STREAM-FAIL-02 | 首轮就 404（没有旧点可重建）：失败，绝不立点', async () => {
  const { gateway, sdk } = gatewayOf([NOT_FOUND])
  const result = await gateway.sendRound(roundOf())

  assert.equal(result.status, 'error')
  assert.equal(result.committed, false)
  assert.equal(sdk.inspect(KEY), undefined, '失败绝不推进缓存')
})

test('STREAM-FAIL-03 | 流式 500 + null body：error，不是 done，不留点', async () => {
  const { gateway, sdk } = gatewayOf([
    { ok: false, status: 500, body: null, text: async () => '{"error":{"message":"boom"}}' },
  ])
  const result = await gateway.sendRound(roundOf())

  assert.equal(result.status, 'error')
  assert.equal(result.attempts.at(-1).error?.code, 'http_500')
  assert.equal(result.committed, false)
  assert.equal(sdk.inspect(KEY), undefined)
})

test('STREAM-FAIL-04 | 200 但 body 为 null：no_body，不是 done', async () => {
  const { gateway, sdk } = gatewayOf([{ ok: true, status: 200, body: null, text: async () => '' }])
  const result = await gateway.sendRound(roundOf())

  assert.equal(result.status, 'error')
  assert.equal(result.attempts.at(-1).error?.code, 'no_body')
  assert.equal(result.committed, false)
  assert.equal(sdk.inspect(KEY), undefined)
})

test('STREAM-FAIL-05 | 200 但没有 body 属性（RN fetch 形状）：按网络/读流失败处理，不是 done', async () => {
  const { gateway, sdk } = gatewayOf([{ ok: true, status: 200, text: async () => '' }])
  const result = await gateway.sendRound(roundOf())

  assert.equal(result.status, 'error')
  assert.notEqual(result.attempts.at(-1).completed, true)
  assert.equal(result.committed, false)
  assert.equal(sdk.inspect(KEY), undefined)
})

test('STREAM-FAIL-06 | 对照：真 SSE 完成帧才算 done', async () => {
  const { gateway, sdk } = gatewayOf([sseResponse(completed)])
  const result = await gateway.sendRound(roundOf(), { persisted: true })

  assert.equal(result.status, 'done')
  assert.equal(result.responseId, 'resp_9')
  assert.equal(sdk.inspect(KEY)?.responseId, 'resp_9')
})

test('STREAM-FAIL-07 | 404 页面包含失效码字样，不补发完整历史', async () => {
  const { gateway, seen } = gatewayOf([sseResponse(completed), {
    ok: false, status: 404, body: null,
    text: async () => '<html>previous_response_not_found</html>',
  }])
  await gateway.sendRound(roundOf(), { persisted: true })
  const result = await gateway.sendRound(roundOf(SECOND), { deferCommit: true })
  assert.deepEqual(seen, [200, 404])
  assert.equal(result.attempts[0].invalidated, false)
  assert.equal(result.status, 'error')
})

test('STREAM-FAIL-08 | 非 JSON 完成帧不能成为成功回复', async () => {
  const { gateway } = gatewayOf([sseResponse(['event: response.completed\ndata: broken-json\n\n'])])
  const result = await gateway.sendRound(roundOf(), { deferCommit: true })
  assert.equal(result.status, 'error')
  assert.equal(result.attempts[0].completed, false)
})

test('STREAM-FAIL-09 | incomplete 保留部分正文，但宿主不能升级成成功', async () => {
  const { gateway, sdk } = gatewayOf([sseResponse([
    'data: {"type":"response.output_text.delta","delta":"partial"}\n\n',
    'data: {"type":"response.incomplete","response":{"id":"resp_partial"}}\n\n',
  ])])
  const result = await gateway.sendRound(roundOf(), { deferCommit: true })
  assert.equal(result.status, 'error')
  assert.equal(result.text, 'partial')
  assert.equal(result.attempts[0].error.code, 'response_incomplete')
  assert.deepEqual(gateway.commitPending(result.pending, { persisted: true, status: 'done' }), {
    committed: false, reason: 'not-done',
  })
  assert.equal(sdk.inspect(KEY), undefined)
})

test('STREAM-FAIL-11 | 已吐字后流内收到失效码，保留半句，不得自动补发', async () => {
  const { gateway, seen, sdk } = gatewayOf([sseResponse(completed), sseResponse([
    'data: {"type":"response.output_text.delta","delta":"partial"}\n\n',
    'data: {"type":"error","code":"previous_response_not_found","message":"previous response was not found"}\n\n',
  ])])
  await gateway.sendRound(roundOf(), { persisted: true })
  const result = await gateway.sendRound(roundOf(SECOND), { deferCommit: true })
  assert.deepEqual(seen, [200, 200])
  assert.equal(result.mode, 'incremental')
  assert.equal(result.status, 'error')
  assert.equal(result.text, 'partial')
  assert.equal(result.attempts[0].error.code, 'previous_response_not_found')
  assert.deepEqual(gateway.commitPending(result.pending, { persisted: true, status: 'error' }), {
    committed: false, reason: 'not-done',
  })
  assert.equal(sdk.inspect(KEY), undefined)
})

test('STREAM-FAIL-10 | 请求超时是 error，外部取消才是 stopped', async () => {
  const sdk = new sr.ResponsesContinuationSdk({ enabled: true })
  const gateway = new sr.ResponsesGateway({
    baseUrl: 'http://test.invalid', sdk, timeoutMs: 15,
    fetchImpl: async (_url, { signal }) => await new Promise((_resolve, reject) => {
      if (signal.aborted) reject(new Error('aborted'))
      else signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
    }),
  })
  const timedOut = await gateway.sendRound(roundOf(), { deferCommit: true })
  assert.equal(timedOut.status, 'error')
  assert.equal(timedOut.attempts[0].error.code, 'timeout')
  const cancel = new AbortController()
  cancel.abort()
  const stopped = await gateway.sendRound(roundOf(), { signal: cancel.signal, deferCommit: true })
  assert.equal(stopped.status, 'stopped')
})
