// [layer: unit | 依赖: 无（注入 fetchImpl，非流式 JSON 应答） | 耗时: <2s]
// 延后提交（deferCommit）的协议回归：把「persisted 只能猜」变成「落盘之后才断言」。
//
// 覆盖：正常兑现 / 两轮乱序 / 跨 scope 互不干扰 / 取消（未落盘）不立点 /
//       一次性与不可伪造 / 老调用方零改动。
//
// node --test tests/unit/sr-deferred-commit.test.mjs
import assert from 'node:assert/strict'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { installTsResolve } from '../helpers/dom-env.mjs'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
installTsResolve()
const sr = await import(pathToFileURL(path.join(repoRoot, 'src/services/api/responses/index.ts')).href)

const KEY = { accountId: 'acc-1', endpointId: 'sr-poc', sessionId: 's-1', branchId: 'b-1' }
const OTHER = { ...KEY, sessionId: 's-2' }
const msg = (role, content) => ({ role, content })

const FIRST = [msg('user', '第一问')]
// 假应答的正文固定为 `答`：网关用它算 nextInput（本轮结束后的完整历史），
// 所以后面构造的「下一轮历史」必须逐字用同一个助手正文，否则会被判 history-mismatch。
const AFTER_FIRST = [...FIRST, msg('assistant', '答')]
const SECOND = [...AFTER_FIRST, msg('user', '第二问')]
const AFTER_SECOND = [...SECOND, msg('assistant', '答')]
const THIRD = [...AFTER_SECOND, msg('user', '第三问')]

const roundOf = ({ key = KEY, input, deltaCount = 1 }) => ({
  key,
  full: { model: 'mock-model', input },
  delta: input.slice(input.length - deltaCount),
  semantics: { model: 'mock-model' },
  lineage: 'continue',
})

/** 非流式应答：网关从 `{id, output_text, status:'completed'}` 里取 id / 正文 / 终态。 */
const makeGateway = (ids = ['resp_1', 'resp_2', 'resp_3']) => {
  const queue = [...ids]
  const sdk = new sr.ResponsesContinuationSdk({ enabled: true })
  const calls = []
  const gateway = new sr.ResponsesGateway({
    baseUrl: 'http://sr.test',
    stream: false,
    sdk,
    fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body)
      const id = queue.shift()
      calls.push({ id, previous: body.previous_response_id, inputLength: body.input.length })
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ id, output_text: '答', status: 'completed' }),
      }
    },
  })
  return { gateway, sdk, calls }
}

test('DEFER-01 | 延后提交：sendRound 不立点，落盘后 commitPending 才写', async () => {
  const { gateway, sdk } = makeGateway()
  const result = await gateway.sendRound(roundOf({ input: FIRST }), { deferCommit: true })

  assert.equal(result.status, 'done')
  assert.equal(result.committed, false, '延后提交时 committed 不具意义')
  assert.equal(result.pending !== undefined, true, '必须交出一次性句柄')
  assert.equal(sdk.inspect(KEY), undefined, '还没兑现：不许有续接点')

  const outcome = gateway.commitPending(result.pending, { persisted: true, status: 'done' })
  assert.deepEqual(outcome, { committed: true, responseId: 'resp_1' })

  // 点真写进去了：下一轮走增量
  const next = await gateway.sendRound(roundOf({ input: SECOND }), { deferCommit: true })
  assert.equal(next.mode, 'incremental')
  assert.equal(next.reason, 'continue')
})

test('DEFER-02 | 两轮乱序：先跑的后兑现 → stale-pending，且不覆盖新点', async () => {
  const { gateway, sdk } = makeGateway()
  // 第一轮先兑现，第二轮才有得续；第三轮与第四轮做乱序
  const r1 = await gateway.sendRound(roundOf({ input: FIRST }), { deferCommit: true })
  gateway.commitPending(r1.pending, { persisted: true, status: 'done' })

  const r2 = await gateway.sendRound(roundOf({ input: SECOND }), { deferCommit: true })
  assert.equal(r2.mode, 'incremental')

  // r2 还没兑现就又跑了一轮（r3）：r3 的号更大，先兑现它成功
  const r3 = await gateway.sendRound(roundOf({ input: THIRD }), { deferCommit: true })
  assert.deepEqual(gateway.commitPending(r3.pending, { persisted: true, status: 'done' }), {
    committed: true,
    responseId: 'resp_3',
  })

  // 现在才轮到更早的 r2：链上已经有 r3 的点了，写它就是把链往回拽 → 拒绝
  assert.deepEqual(gateway.commitPending(r2.pending, { persisted: true, status: 'done' }), {
    committed: false,
    reason: 'stale-pending',
  })
  assert.equal(sdk.inspect(KEY)?.responseId, 'resp_3', '新点不许被旧轮次覆盖')
})

test('DEFER-03 | 乱序：更晚的一轮先兑现成功，更早的 pending 一律 stale-pending', async () => {
  const { gateway, sdk } = makeGateway()
  const r1 = await gateway.sendRound(roundOf({ input: FIRST }), { deferCommit: true })
  const r2 = await gateway.sendRound(roundOf({ input: SECOND }), { deferCommit: true })

  // r2 先兑现成功（它编号更大，就是「更新的那个」）
  assert.deepEqual(gateway.commitPending(r2.pending, { persisted: true, status: 'done' }), {
    committed: true,
    responseId: 'resp_2',
  })
  // 随后 r1 才兑现：旧点，拒绝；已写下的 r2 点不动
  assert.deepEqual(gateway.commitPending(r1.pending, { persisted: true, status: 'done' }), {
    committed: false,
    reason: 'stale-pending',
  })
  assert.equal(sdk.inspect(KEY)?.responseId, 'resp_2')
})

test('DEFER-04 | 跨 scope 互不干扰：两条链各自的 pending 都能正常兑现', async () => {
  const { gateway, sdk } = makeGateway()
  const keyA = await gateway.sendRound(roundOf({ input: FIRST }), { deferCommit: true })
  const keyB = await gateway.sendRound(roundOf({ key: OTHER, input: FIRST }), { deferCommit: true })

  assert.deepEqual(gateway.commitPending(keyA.pending, { persisted: true, status: 'done' }), {
    committed: true,
    responseId: 'resp_1',
  })
  assert.deepEqual(gateway.commitPending(keyB.pending, { persisted: true, status: 'done' }), {
    committed: true,
    responseId: 'resp_2',
  })
  assert.equal(sdk.inspect(KEY)?.responseId, 'resp_1')
  assert.equal(sdk.inspect(OTHER)?.responseId, 'resp_2')
})

test('DEFER-05 | 取消 / 未落盘：pending 照样作废，且不立点（走既有拒绝语义）', async () => {
  const { gateway, sdk } = makeGateway()

  // 取消：终态不是 done → 既有 'not-done'（点被删）
  const cancelled = await gateway.sendRound(roundOf({ input: FIRST }), { deferCommit: true })
  assert.deepEqual(gateway.commitPending(cancelled.pending, { persisted: false, status: 'stopped' }), {
    committed: false,
    reason: 'not-done',
  })
  assert.equal(sdk.inspect(KEY), undefined)
  // 句柄一次性：取消之后也不能再拿来兑现
  assert.deepEqual(gateway.commitPending(cancelled.pending, { persisted: true, status: 'done' }), {
    committed: false,
    reason: 'spent-pending',
  })

  // 落盘失败：终态 done 但 persisted:false → 既有 'not-persisted'（同样不立点）
  const failed = await gateway.sendRound(roundOf({ input: FIRST }), { deferCommit: true })
  assert.deepEqual(gateway.commitPending(failed.pending, { persisted: false, status: 'done' }), {
    committed: false,
    reason: 'not-persisted',
  })
  assert.equal(sdk.inspect(KEY), undefined)
})

test('DEFER-06 | 一次性 + 不可伪造 + 与 persisted 互斥', async () => {
  const { gateway } = makeGateway()
  const result = await gateway.sendRound(roundOf({ input: FIRST }), { deferCommit: true })
  gateway.commitPending(result.pending, { persisted: true, status: 'done' })

  // 同一个句柄第二次
  assert.deepEqual(gateway.commitPending(result.pending, { persisted: true, status: 'done' }), {
    committed: false,
    reason: 'spent-pending',
  })
  // 自造句柄 / 别的网关实例签发的句柄
  assert.deepEqual(gateway.commitPending({ id: 'forged-1' }, { persisted: true, status: 'done' }), {
    committed: false,
    reason: 'unknown-pending',
  })
  // 延后提交与"当场断言"互斥
  await assert.rejects(
    () => gateway.sendRound(roundOf({ input: SECOND }), { deferCommit: true, persisted: true }),
    /互斥/
  )
})

test('DEFER-07 | 当场模式只接受明确的落盘确认，省略则不立续接点', async () => {
  const { gateway, sdk } = makeGateway()
  const result = await gateway.sendRound(roundOf({ input: FIRST }), { persisted: true })

  assert.equal(result.committed, true, '当场提交，与改动前一致')
  assert.equal(result.pending, undefined)
  assert.equal(sdk.inspect(KEY)?.responseId, 'resp_1')

  const second = await gateway.sendRound(roundOf({ input: SECOND }))
  assert.equal(second.status, 'done')
  assert.equal(second.committed, false)
  assert.equal(second.commitReason, 'not-persisted')
  assert.equal(sdk.inspect(KEY), undefined)
})

/** 受控出站：fetch 挂起，由测试决定谁先回来（用来造「慢的先发、快的后发」）。 */
const makeControlledGateway = () => {
  const sdk = new sr.ResponsesContinuationSdk({ enabled: true })
  const inflight = []
  const calls = []
  const gateway = new sr.ResponsesGateway({
    baseUrl: 'http://sr.test',
    stream: false,
    sdk,
    fetchImpl: (_url, init) =>
      new Promise((resolve) => {
        calls.push(JSON.parse(init.body))
        inflight.push({
          resolve: (payload) =>
            resolve({ ok: true, status: 200, text: async () => JSON.stringify(payload) }),
        })
      }),
  })
  return { gateway, sdk, inflight, calls }
}

const waitFor = async (done, tries = 200) => {
  for (let i = 0; i < tries; i += 1) {
    if (done()) {
      return
    }
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
  throw new Error('等待出站超时')
}

test('DEFER-08 | 句柄按对象身份判定：跨 gateway（双方都有 seq=1 的轮次）与浅拷贝一律拒', async () => {
  const a = makeGateway(['resp_a'])
  const b = makeGateway(['resp_b'])
  const pa = (await a.gateway.sendRound(roundOf({ input: FIRST }), { deferCommit: true })).pending
  const pb = (await b.gateway.sendRound(roundOf({ input: FIRST }), { deferCommit: true })).pending

  // 两个实例各自的第一轮，句柄 id 可能长得一模一样 —— 身份不同就不认
  assert.deepEqual(a.gateway.commitPending(pb, { persisted: true, status: 'done' }), {
    committed: false,
    reason: 'unknown-pending',
  })
  assert.deepEqual(b.gateway.commitPending(pa, { persisted: true, status: 'done' }), {
    committed: false,
    reason: 'unknown-pending',
  })
  // 伪造拷贝：同 id、不同对象（旧实现按 id 查表时这一条会通过）
  assert.deepEqual(a.gateway.commitPending({ ...pa }, { persisted: true, status: 'done' }), {
    committed: false,
    reason: 'unknown-pending',
  })

  // 三次拒绝都没有消耗原对象
  assert.deepEqual(a.gateway.commitPending(pa, { persisted: true, status: 'done' }), {
    committed: true,
    responseId: 'resp_a',
  })
  assert.deepEqual(b.gateway.commitPending(pb, { persisted: true, status: 'done' }), {
    committed: true,
    responseId: 'resp_b',
  })
})

test('DEFER-09 | 编号在出站前：慢的先发轮次后回来 → 旧点，不许清掉新链', async () => {
  const { gateway, sdk, inflight } = makeControlledGateway()

  const slow = gateway.sendRound(roundOf({ input: FIRST }), { deferCommit: true }) // 先发，占更小的号
  await waitFor(() => inflight.length === 1)
  const fast = gateway.sendRound(roundOf({ input: SECOND }), { deferCommit: true }) // 后发
  await waitFor(() => inflight.length === 2)

  // 后发的先回（成功）：兑现，链上立点 resp_2
  inflight[1].resolve({ id: 'resp_2', output_text: '答', status: 'completed' })
  const fastResult = await fast
  assert.deepEqual(gateway.commitPending(fastResult.pending, { persisted: true, status: 'done' }), {
    committed: true,
    responseId: 'resp_2',
  })

  // 先发的现在才回来：即便它自己成功，也是旧点 —— 拒绝，且新点原样保留
  inflight[0].resolve({ id: 'resp_1', output_text: '答', status: 'completed' })
  const slowResult = await slow
  assert.deepEqual(gateway.commitPending(slowResult.pending, { persisted: true, status: 'done' }), {
    committed: false,
    reason: 'stale-pending',
  })
  assert.equal(sdk.inspect(KEY)?.responseId, 'resp_2', '旧轮次不许清掉/覆盖新链')
})

test('DEFER-10 | 反序完成 · 较晚的一轮失败：失败轮按既有语义删点，更早的轮次仍不许把链推回去', async () => {
  const { gateway, sdk, inflight } = makeControlledGateway()

  const slow = gateway.sendRound(roundOf({ input: FIRST }), { deferCommit: true })
  await waitFor(() => inflight.length === 1)
  const fast = gateway.sendRound(roundOf({ input: SECOND }), { deferCommit: true })
  await waitFor(() => inflight.length === 2)

  // 后发的先回，但本轮失败（终态不是 completed）
  inflight[1].resolve({ id: 'resp_2', output_text: '半句', status: 'failed' })
  const fastResult = await fast
  assert.equal(fastResult.status, 'error')
  assert.deepEqual(
    gateway.commitPending(fastResult.pending, { persisted: true, status: fastResult.status }),
    { committed: false, reason: 'not-done' }
  )
  assert.equal(sdk.inspect(KEY), undefined, '失败轮次按既有语义删点')

  // 先发的回来了：更早的轮次不能把已经作废的链重新立起来
  inflight[0].resolve({ id: 'resp_1', output_text: '答', status: 'completed' })
  const slowResult = await slow
  assert.deepEqual(gateway.commitPending(slowResult.pending, { persisted: true, status: 'done' }), {
    committed: false,
    reason: 'stale-pending',
  })
  assert.equal(sdk.inspect(KEY), undefined)
})

test('DEFER-11 | 互斥在首行拒绝：一次 fetch 都不发', async () => {
  const { gateway, calls } = makeGateway()
  await assert.rejects(
    () => gateway.sendRound(roundOf({ input: FIRST }), { deferCommit: true, persisted: true }),
    /互斥/
  )
  assert.equal(calls.length, 0, '拒绝必须发生在出站之前')
})
