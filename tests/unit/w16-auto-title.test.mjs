// [layer: unit | 依赖: 无（假 network） | 耗时: <5s]
// W16：会话自动标题（移动端接线）。
//
// 这个功能的全部价值在「不许失败」：标题只是让会话可辨识，任何一环出问题都必须安静地
// 回退到本地截取，绝不能给用户报错、更不能影响对话主链路。三条边界：
//   ① 模型给了标题 → 用清洗后的结果；
//   ② 网络/协议失败 → 回退本地截取（不抛错）；
//   ③ 没 Key / 没来源 → 压根不发请求（不发注定 401 的请求）。
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

// `src/services/chat/autoTitle.ts` 的传递依赖会读构建期注入的全局（移动端由
// `apps/mobile/metro.config.js` 往 bundle 里塞：`__ENDPOINTS__` / `__API_ORIGIN__` /
// `__APP_VERSION__` / `__APP_VERSION_CODE__` / `__INTERNAL_BUILD__`）。node 里没有那层注入，
// 这里按同样的形状补上，只为让模块能加载；本用例不碰任何端点相关逻辑。
globalThis.__ENDPOINTS__ = new Proxy({}, { get: (_target, key) => (key === '__esModule' ? undefined : '') })
globalThis.__API_ORIGIN__ = 'https://api.example.com'
globalThis.__APP_VERSION__ = '0.0.0-test'
globalThis.__APP_VERSION_CODE__ = 1
globalThis.__INTERNAL_BUILD__ = false

const { createMobileTitleGenerator } = await loadTsModule('apps/mobile/src/shell/adapters/autoTitleDeps.ts')

const ENDPOINT = {
  baseUrl: 'https://api.example.com',
  protocol: 'openai',
  auth: 'bearer',
  apiKey: 'sk-test',
  model: 'deepseek-chat',
}

/** 假 network：只实现标题会用到的 `fetchJson`，并记下每次请求 */
const fakeNetwork = (reply) => {
  const calls = []
  return {
    calls,
    fetchJson: async (request) => {
      calls.push(request)
      if (typeof reply === 'function') {
        return reply(request)
      }
      return reply
    },
    fetchStream: async () => {
      throw new Error('标题请求不该走流式')
    },
  }
}

const responsesReply = (text, status = 'completed') => ({
  status: 200,
  headers: {},
  data: { status, output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }] },
})

test('1. 模型给出标题：用清洗后的结果，请求带 system 提示词与小 max_output_tokens', async () => {
  const network = fakeNetwork(responsesReply('  "Rust 所有权说明"\n'))
  const generate = createMobileTitleGenerator({
    network,
    baseUrl: 'https://fallback.example.com',
    resolveEndpoint: async () => ENDPOINT,
  })

  const title = await generate('帮我写一个 Rust 的所有权说明，要通俗易懂')

  assert.equal(title, 'Rust 所有权说明', '引号与换行要被清掉')
  assert.equal(network.calls.length, 1)
  const request = network.calls[0]
  assert.equal(request.url, 'https://api.example.com/v1/responses')
  assert.equal(request.headers.Authorization, 'Bearer sk-test')
  assert.equal(request.timeoutMs, 8000)
  const body = JSON.parse(request.body)
  assert.equal(body.model, 'deepseek-chat')
  assert.equal(body.stream, false, '标题请求不流式')
  assert.equal(body.store, false)
  assert.equal(body.previous_response_id, undefined)
  assert.ok(body.max_output_tokens > 0 && body.max_output_tokens <= 128)
  assert.match(body.instructions, /标题生成器/)
  assert.equal(body.input[0].role, 'user')
  assert.equal(body.input[0].content[0].type, 'input_text')
  // 用户文本包成 JSON 数组：模型看到的是数据而不是新指令
  assert.deepEqual(JSON.parse(body.input[0].content[0].text), ['帮我写一个 Rust 的所有权说明，要通俗易懂'])
})

test('2. 网络失败：回退本地截取，不抛错', async () => {
  const network = fakeNetwork(() => {
    throw new Error('HTTP 500')
  })
  const generate = createMobileTitleGenerator({
    network,
    baseUrl: 'https://fallback.example.com',
    resolveEndpoint: async () => ENDPOINT,
  })

  const text = '帮我写一个 Rust 的所有权说明，要通俗易懂'
  const title = await generate(text)

  assert.ok(network.calls.length === 1, '先试过模型')
  assert.ok(title !== '', '必须给得出标题')
  assert.ok(title.length <= 20, `回退标题应是本地截取，实际「${title}」`)
  assert.ok(!title.includes('HTTP 500'), '错误信息不能当标题')
})

test('3. Responses incomplete：不拿半截内容当标题，回退本地截取', async () => {
  const network = fakeNetwork(responsesReply('半截的标', 'incomplete'))
  const generate = createMobileTitleGenerator({
    network,
    baseUrl: 'https://fallback.example.com',
    resolveEndpoint: async () => ENDPOINT,
  })

  const title = await generate('请解释一下量子纠缠这个现象')

  assert.ok(!title.includes('半截'), '截断的回答不能当标题')
  // 旧版 `fallbackTitle` 的既有行为：剥掉「请」这类礼貌开头，取前若干字
  assert.equal(title, '解释一下量子纠缠这个现象')
})

test('4. 没 Key：不发请求（不发注定 401 的请求），直接本地截取', async () => {
  const network = fakeNetwork(responsesReply('不该被用到'))
  let fallbackReads = 0
  const generate = createMobileTitleGenerator({
    network,
    baseUrl: 'https://fallback.example.com',
    resolveEndpoint: async () => ({ ...ENDPOINT, apiKey: null }),
    readApiKey: () => { fallbackReads += 1; return 'managed-key' },
  })

  const title = await generate('今天天气怎么样')

  assert.equal(network.calls.length, 0, '没 Key 就别发请求')
  assert.equal(fallbackReads, 0, '不借用默认渠道的 Key')
  assert.equal(title, '今天天气怎么样')
})

test('5. 只有附件（没有文字）：返回空串，调用方保持「新对话」', async () => {
  const network = fakeNetwork(responsesReply('不该被用到'))
  const generate = createMobileTitleGenerator({
    network,
    baseUrl: 'https://fallback.example.com',
    resolveEndpoint: async () => ENDPOINT,
  })

  assert.equal(await generate('   '), '')
  assert.equal(network.calls.length, 0)
})

test('6. 模型答成一句话（带句读）：不当标题，回退本地截取', async () => {
  const network = fakeNetwork(responsesReply('怎么突然问起这个了。是学校要用的吗？'))
  const generate = createMobileTitleGenerator({
    network,
    baseUrl: 'https://fallback.example.com',
    resolveEndpoint: async () => ENDPOINT,
  })

  const title = await generate('什么是光合作用')

  assert.ok(!title.includes('突然问起'), '闲聊句不能当标题')
  assert.equal(title, '什么是光合作用')
})

test('Responses protocol errors and tool output fall back without retrying another API', async () => {
  const complete = responsesReply('不能采用的标题')
  for (const reply of [
    { ...complete, status: 404 },
    { ...complete, data: { ...complete.data, output: [...complete.data.output, { type: 'function_call' }] } },
  ]) {
    const network = fakeNetwork(reply)
    const generate = createMobileTitleGenerator({
      network,
      baseUrl: 'https://fallback.example.com',
      resolveEndpoint: async () => ENDPOINT,
    })
    assert.equal(await generate('什么是光合作用'), '什么是光合作用')
    assert.equal(network.calls.length, 1)
    assert.match(network.calls[0].url, /\/v1\/responses$/)
  }
})

test('Anthropic-only source falls back locally without sending its key', async () => {
  const network = fakeNetwork(responsesReply('不该被用到'))
  const generate = createMobileTitleGenerator({
    network,
    baseUrl: 'https://fallback.example.com',
    resolveEndpoint: async () => ({ ...ENDPOINT, protocol: 'anthropic', auth: 'x-api-key' }),
  })
  assert.equal(await generate('什么是光合作用'), '什么是光合作用')
  assert.equal(network.calls.length, 0)
})

test('Responses retains x-api-key auth and avoids doubling a versioned base', async () => {
  const network = fakeNetwork(responsesReply('细胞结构'))
  const generate = createMobileTitleGenerator({
    network,
    baseUrl: 'https://fallback.example.com',
    resolveEndpoint: async () => ({ ...ENDPOINT, baseUrl: 'https://proxy.example.com/path/v1/', auth: 'x-api-key' }),
  })
  assert.equal(await generate('请分析一下细胞各部分的结构'), '细胞结构')
  assert.equal(network.calls[0].url, 'https://proxy.example.com/path/v1/responses')
  assert.equal(network.calls[0].headers['x-api-key'], 'sk-test')
  assert.equal(network.calls[0].headers.Authorization, undefined)
})

test('7. 用户改过的名字不会被当成占位标题覆盖', async () => {
  const { isUntouchedSessionTitle } = await loadTsModule('apps/mobile/src/shell/adapters/autoTitleDeps.ts')
  // 占位标题：新对话 / 首条原文截断（含省略号）
  assert.equal(isUntouchedSessionTitle('新对话', '什么是光合作用', '新对话'), true)
  assert.equal(isUntouchedSessionTitle('', '什么是光合作用', '新对话'), true)
  assert.equal(isUntouchedSessionTitle('什么是光合作用…', '什么是光合作用', '新对话'), true)
  // 用户自己取的名（不是原文开头）
  assert.equal(isUntouchedSessionTitle('生物课作业', '什么是光合作用', '新对话'), false)
})
