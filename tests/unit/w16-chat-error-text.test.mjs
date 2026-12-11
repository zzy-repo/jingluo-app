// [layer: unit | 依赖: 无 | 耗时: <2s]
// W16：聊天失败卡片 —— 档位 → 文案 + 出口 + 技术详情折叠区（Issue #118 后续三项）。
//
// **本轮（错误反馈简化）改了断言口径**：正文从「逐字照抄基准 i18n」改成「给小白的一句人话」，
// 状态码 / 上游短码 / 上游原文 / 诊断文本一律折进「技术详情」。证据不许丢，只是不再摆在第一眼。
//
// 真机现象（改前）：
//   ① 卡片上只有一颗「重试」，没有出口 —— 基准那条红色提示条按失败档位给「打开设置 / 更换
//      API Key / 去充值 / 复制诊断信息」（`AssistantMessage.tsx:154-289`）；
//   ② `notice.upstream` 的折叠区没接 —— 用户看不到上游原文，排查时既没有黑话也没有原文；
//   ③ 错误码到人话只对了 401 / 403 / 429 三条，其余档位统统掉进兜底那句话。
//
// 本用例锁三件事：
//   A. 每一档的正文**逐字**等于基准 `src/i18n/zh.ts`（对表，注释里带基准行号）；
//   B. 每一档给的出口 / 诊断 / 折叠区**与基准表一致**（该给的给，不该给的一条都不多）；
//   C. 控制组：原文里的开发者话术（堆栈 / 状态码 / 内部码）绝不进正文。
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installEndpointsGlobals, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
// 被测模块现在要 import 内核的判定与诊断构造（`src/services/api/errors.ts` 会连带 apiConfig）——
// 构建期注入值必须先挂上，否则 `__API_ORIGIN__ is not defined`（Issue #408 的统一入口）。
installEndpointsGlobals()

const { humanizeChatError } = await loadTsModule(
  'apps/mobile/src/presentation/chat/chatErrorText.ts',
)

const RAW_CODE = 'chat-round-error'

test('目录下架指向聊天模型菜单，网关 502 保留重试文案和可选诊断 ID', () => {
  const requestId = 'a1234567-12ab-12ab-12ab-123456789012'
  const missing = humanizeChatError({ code: RAW_CODE, kind: 'http', status: 404, upstreamCode: 'model_not_found', message: 'HTTP 404' })
  assert.equal(missing.action, 'modelPicker')
  assert.equal(missing.description, '当前模型已不可用，请选择其他模型后重试。')
  assert.doesNotMatch(missing.diagnostics ?? '', /请求 ID/)
  const transient = humanizeChatError({ code: RAW_CODE, kind: 'http', status: 502, upstreamCode: 'upstream_error', message: 'HTTP 502', detail: `请求 ID：${requestId}` })
  assert.equal(transient.action, undefined)
  assert.equal(transient.description, '模型服务暂时不可用，请稍后重试。')
  assert.ok(transient.diagnostics?.includes(requestId))
})

/* ── A. 逐档对文案（本轮改写：正文 = 给小白的一句人话，证据全在折叠区） ───────────
 *
 * 断言口径与改前的区别：改前是「逐字等于基准 `src/i18n/zh.ts`」，正文里因此夹着
 * `（HTTP 400）`「上游」「字段」「诊断」这类词；本轮把技术部分搬进折叠区（`upstream` /
 * `diagnostics`），正文换成固定短句。所以这里改断言的是**新文案 + 新的三条硬口径**：
 *   ① 正文里不出现状态码 / 内部码 / 上游措辞；
 *   ② 出口只有三个落点（`models` 模型来源 / `settings` 数据管理 / `wallet` 钱包）；
 *   ③ 原来能看到的证据（状态码 / 上游短码 / 原文 / 诊断）**一条都不许丢**，只是折起来。
 */

test('401：正文一句话说「登录或换 Key」，出口指向模型来源，证据在折叠区', () => {
  const text = humanizeChatError({
    code: RAW_CODE,
    kind: 'http',
    status: 401,
    upstreamCode: 'invalid_api_key',
    // 真实上游原文里**没有** 401 这三个字符，判据只能靠 status
    message: 'Authentication Fails, Your api key: ****0000 is invalid',
  })
  assert.equal(text.tier, 'unauthorized')
  assert.equal(text.category, 'auth')
  assert.equal(text.title, '需要重新登录')
  assert.equal(text.description, 'Key 好像不对呢 (｡•́︿•̀｡)')
  assert.equal(text.action, 'models')
  assert.equal(text.quotaAction, true)
  // 折叠区（技术详情）：状态码 + 上游短码 + 原文
  assert.ok(text.upstream?.startsWith('HTTP 401 · code=invalid_api_key'), text.upstream)
  assert.ok(text.upstream?.includes('Authentication Fails'), text.upstream)
  // 诊断（报障用）
  assert.ok(text.diagnostics?.includes('HTTP 状态: 401'), text.diagnostics)
  assert.ok(text.diagnostics?.includes('上游 code: invalid_api_key'), text.diagnostics)
})

test('429 纯限流：只说「歇一下」，不给出口/诊断', () => {
  const text = humanizeChatError({
    code: RAW_CODE,
    kind: 'http',
    status: 429,
    message: 'Rate limit reached for requests',
  })
  assert.equal(text.tier, 'rateLimited')
  assert.equal(text.category, 'service')
  assert.equal(text.description, '你发得太快啦，我都跟不上了 (ᗒᗣᗕ)՞ 歇一下下再发嘛')
  assert.equal(text.action, undefined)
  assert.equal(text.diagnostics, undefined)
  assert.equal(text.upstream, undefined)
})

test('429 + insufficient_quota：判成额度不足，出口「去充值 / 兑换卡密」', () => {
  const text = humanizeChatError({
    code: RAW_CODE,
    kind: 'http',
    status: 429,
    upstreamCode: 'insufficient_quota',
    message: 'You exceeded your current quota, please check your plan and billing details.',
  })
  assert.equal(text.tier, 'insufficientBalance')
  assert.equal(text.description, '额度用完啦，我饿的没力气回答了 (╥﹏╥)')
  assert.equal(text.action, 'wallet')
  // 控制组：只给「去充值」，没有折叠区 —— 不许为了有折叠区而编内容
  assert.equal(text.upstream, undefined)
})

test('5xx：只说「服务器忙」，不解释上游', () => {
  const text = humanizeChatError({
    code: RAW_CODE,
    kind: 'http',
    status: 502,
    message: 'HTTP 502 Bad Gateway',
  })
  assert.equal(text.tier, 'serverBusy')
  assert.equal(text.description, '对方忙得团团转，这次没做完 (╥﹏╥) 点「重新生成」再试一次')
})

test('断网（没状态码）：说清「没发出去」，带诊断', () => {
  const text = humanizeChatError({
    code: RAW_CODE,
    kind: 'network',
    message: 'Failed to fetch',
  })
  assert.equal(text.tier, 'networkUnreachable')
  assert.equal(text.category, 'network')
  assert.equal(text.description, '坏了，我的网络好像坏掉了 ( ×_× )')
  assert.ok(text.diagnostics?.includes('环节: network'), text.diagnostics)
})

test('断流：说清「已收到的都在」，带诊断（断流最需要证据）', () => {
  const text = humanizeChatError({
    code: RAW_CODE,
    kind: 'interrupted',
    message: 'network error',
  })
  assert.equal(text.tier, 'streamInterrupted')
  assert.equal(text.description, '网络中途跑掉啦 (´；ω；`) 已经收到的都在，点「重新生成」再试一次')
  assert.ok(text.diagnostics !== undefined)
})

test('空响应：让用户「再试一次」', () => {
  const text = humanizeChatError({ code: RAW_CODE, kind: 'stream', apiCode: 'stream_empty' })
  assert.equal(text.tier, 'emptyStream')
  assert.equal(text.description, '对方这次什么都没说就走了 ( •̥́ ˍ •̀ू ) 点「重新生成」再叫它一次')
})

test('各档超时各有各的话（connect / first_token / idle / 空闲停住）', () => {
  assert.equal(
    humanizeChatError({ code: RAW_CODE, kind: 'http', apiCode: 'connect_timeout', message: 'x' })
      .description,
    '本轮请求超时，结果和费用尚未确认。再次生成可能产生新费用。'
  )
  assert.equal(
    humanizeChatError({
      code: RAW_CODE,
      kind: 'stream',
      apiCode: 'first_token_timeout',
      message: 'x',
    }).description,
    '本轮请求超时，结果和费用尚未确认。再次生成可能产生新费用。'
  )
  assert.equal(
    humanizeChatError({ code: RAW_CODE, kind: 'stream', apiCode: 'idle_timeout', message: 'x' })
      .description,
    '本轮请求超时，结果和费用尚未确认。再次生成可能产生新费用。'
  )
  const stalled = humanizeChatError({ code: RAW_CODE, kind: 'idle', message: 'x' })
  assert.equal(stalled.tier, 'idleStalled')
  assert.equal(stalled.description, '好像卡住啦 (｡•́︿•̀｡) 可以稍后点「重新生成」，我们再试一次')
})

test('上下文超限（413）：告诉用户「新建对话」，不给出口', () => {
  const text = humanizeChatError({
    code: RAW_CODE,
    kind: 'http',
    status: 413,
    message: 'Request too large',
  })
  assert.equal(text.tier, 'contextLimit')
  assert.equal(text.description, '我们聊得太多啦，我的小脑袋装不下了 (╥﹏╥)')
  assert.equal(text.action, undefined)
})

test('上游返回网页：指出「地址多半填错」并送到模型来源，摘要留在折叠区', () => {
  const text = humanizeChatError({
    code: RAW_CODE,
    kind: 'http',
    status: 200,
    apiCode: 'upstream_returned_html',
    detail: 'text/html; charset=utf-8 · <!doctype html><html><head><title>网关</title>',
  })
  assert.equal(text.tier, 'upstreamReturnedHtml')
  assert.equal(text.category, 'setup')
  assert.equal(text.description, '服务返回的内容不对，多半是地址填错了。到「模型来源」核对一下地址。')
  assert.equal(text.action, 'models')
  assert.ok(text.upstream?.includes('网关'), text.upstream)
  assert.ok(text.diagnostics !== undefined)
})

test('参数错：有字段证据才指「模型来源」，没有就只给结论 + 折叠区', () => {
  const withField = humanizeChatError({
    code: RAW_CODE,
    kind: 'http',
    status: 400,
    upstreamCode: 'invalid_parameter',
    message: '{"error":{"message":"messages[0].content: field required","type":"invalid_request_error"}}',
  })
  assert.equal(withField.tier, 'badRequest')
  // 改前是 'settings'（落到「数据管理」，那一页没有地址 / 模型输入框）；现在指向模型来源
  assert.equal(withField.action, 'models')
  assert.equal(withField.description, '有地方填错啦 (｡•́︿•̀｡)')
  assert.ok(withField.diagnostics !== undefined)

  const noField = humanizeChatError({
    code: RAW_CODE,
    kind: 'http',
    status: 400,
    message: 'Invalid request body',
  })
  assert.equal(noField.tier, 'badRequest')
  assert.equal(noField.description, '请求没有被接受。换个模型或稍后再试。')
  // 没有字段证据 = 没有「改哪一项」可指 → 不给出口（只留折叠区 + 诊断）
  assert.equal(noField.action, undefined)
  // 状态码仍然在折叠区，一个字没少
  assert.ok(noField.upstream?.includes('HTTP 400'), noField.upstream)
})

test('403 一类别：正文不解释上游，原因在折叠区', () => {
  const text = humanizeChatError({
    code: RAW_CODE,
    kind: 'http',
    status: 403,
    message: 'This token has no permission to access model gpt-4o',
  })
  assert.equal(text.tier, 'upstreamRejected')
  assert.equal(text.description, '这个服务不接受该请求。换个模型或稍后再试。')
  // 403 不是「设置填错」，这一档不给出口
  assert.equal(text.action, undefined)
  assert.ok(text.upstream?.includes('no permission'), text.upstream)
  assert.ok(text.diagnostics !== undefined)
})

test('模型不可用：指出「换一个模型」，出口指向模型来源', () => {
  const text = humanizeChatError({
    code: RAW_CODE,
    kind: 'http',
    status: 400,
    message: 'The supported API model names are deepseek-chat and deepseek-reasoner',
  })
  assert.equal(text.tier, 'modelInvalid')
  assert.equal(text.category, 'setup')
  assert.equal(text.description, '这个模型用不了。到「模型来源」换一个模型。')
  assert.equal(text.action, 'models')
})

test('内容拦截：只说「换个说法」', () => {
  const text = humanizeChatError({
    code: RAW_CODE,
    kind: 'http',
    status: 400,
    upstreamCode: 'content_filter',
    message: 'Output rejected by moderation',
  })
  assert.equal(text.tier, 'contentFilter')
  assert.equal(text.category, 'content')
  assert.equal(text.description, '这条被拦下来啦 (ᗒᗣᗕ)՞')
})

test('真未知（没有状态码 / 上游码 / 可读原话）：只说「稍后重试」', () => {
  const text = humanizeChatError({ code: RAW_CODE, message: '' })
  assert.equal(text.tier, 'unknown')
  assert.equal(text.description, '回答没有完成。稍后重试。')
  assert.equal(text.upstream, undefined)
})

/* ── A2. 全档控制组：正文没人看得懂的技术词，大类只落在五个值上 ───────────────── */

test('每一档的正文都不带技术词，且大类只有五种', () => {
  const CATEGORIES = new Set(['setup', 'auth', 'network', 'service', 'content'])
  /** 覆盖全部 20 档的代表性输入（顺序与 `ChatErrorTier` 的判定顺序一致） */
  const CASES = [
    { kind: 'http', apiCode: 'connect_timeout', message: 'x' },
    { kind: 'stream', apiCode: 'first_token_timeout', message: 'x' },
    { kind: 'stream', apiCode: 'idle_timeout', message: 'x' },
    { kind: 'idle', message: 'x' },
    { kind: 'stream', apiCode: 'stream_empty' },
    { kind: 'http', status: 200, apiCode: 'upstream_returned_html', detail: 'text/html' },
    { kind: 'interrupted', message: 'network error' },
    { kind: 'network', message: 'Failed to fetch' },
    { kind: 'http', status: 401, upstreamCode: 'invalid_api_key', message: 'api key invalid' },
    { kind: 'http', status: 429, upstreamCode: 'insufficient_quota', message: 'quota exceeded' },
    { kind: 'http', status: 429, message: 'rate limit' },
    { kind: 'http', status: 502, message: 'bad gateway' },
    { kind: 'http', status: 400, upstreamCode: 'content_filter', message: 'rejected by moderation' },
    { kind: 'http', status: 400, message: 'unknown model: gpt-4o' },
    { kind: 'http', status: 413, message: 'too large' },
    { kind: 'http', status: 400, upstreamCode: 'invalid_parameter', message: 'field required' },
    { kind: 'http', status: 403, message: 'no permission to access' },
    { kind: 'http', status: 400, message: 'Invalid request body' },
    { kind: 'http', status: 500, message: 'boom' },
    // 未分类但自证（有状态码、谁也认不出来）：走 `unclassified`
    { kind: 'http', status: 418, message: 'i am a teapot' },
    { message: '' },
  ]
  const seen = new Set()
  for (const input of CASES) {
    const text = humanizeChatError({ code: RAW_CODE, kind: 'http', ...input })
    seen.add(text.tier)
    assert.ok(CATEGORIES.has(text.category), `${text.tier} 的大类越界：${text.category}`)
    const body = `${text.title}\n${text.description}`
    for (const jargon of ['HTTP', '上游', '字段', '诊断', '状态码', '请求 ID', RAW_CODE]) {
      assert.ok(!body.includes(jargon), `${text.tier} 正文出现技术词「${jargon}」：${body}`)
    }
    assert.ok(!/\b\d{3}\b/.test(body), `${text.tier} 正文出现状态码：${body}`)
    // 正文要短：一句话说清（小白一眼能读完）
    assert.ok(text.description.length <= 60, `${text.tier} 正文太长（${text.description.length} 字）：${text.description}`)
  }
  // 19 档可达：`upstreamRefusal`（上游拒答内容）在本仓**没有判据来源**
  // （基准 `errors.ts` 有这个 condition，main 没有），档位与文案保留备用，此处不要求命中
  assert.equal(seen.size, 19, `19 档没走全，实际 ${seen.size}：${[...seen].sort().join(',')}`)
})

/* ── B. 上游给了人话：也进折叠区，不再顶掉正文 ───────────────────────────────── */

test('上游中文原话不覆盖正文，而是留在折叠区（改前的 readable 分支）', () => {
  const text = humanizeChatError({
    code: RAW_CODE,
    kind: 'http',
    status: 403,
    message: '当前模型已下线，请换一个模型',
  })
  // 这句原话命中「模型名不认」的判据（判据仍按原话走，与改前一致）
  assert.equal(text.tier, 'modelInvalid')
  // 正文固定：用户读到的是「该怎么办」，不是上游的措辞
  assert.equal(text.description, '这个模型用不了。到「模型来源」换一个模型。')
  // 原话一个字都没丢，展开技术详情就能看到
  assert.ok(text.upstream?.includes('当前模型已下线'), text.upstream)
})

/* ── C. 控制组：开发者话术绝不进正文（a55ac0e 已修的三条不许被改坏） ──────────── */

test('控制组：堆栈 / 内部码 / 状态码都留在折叠区，正文只有人话', () => {
  const cases = [
    { message: 'TypeError: Cannot read property "x" of undefined', status: 502 },
    { message: 'at Row (/src/features/chat/ChatWorkbench.tsx:812:19)', status: 500 },
    { message: `upstream said: ${RAW_CODE}`, status: 500 },
    { message: 'HTTP 401', status: 401 },
  ]
  for (const input of cases) {
    const text = humanizeChatError({ code: RAW_CODE, kind: 'http', ...input })
    const body = `${text.title}\n${text.description}`
    assert.ok(!body.includes(RAW_CODE), `正文出现内部码：${body}`)
    assert.ok(!/\bHTTP\s*\d{3}\b/.test(body), `正文出现状态码：${body}`)
    assert.ok(!body.includes('TypeError'), `正文出现堆栈：${body}`)
    assert.ok(!body.includes('.tsx'), `正文出现源码路径：${body}`)
    assert.ok(!/\bat\s+\S+\(/.test(body), `正文出现堆栈帧：${body}`)
  }
})

test('控制组：诊断纯文本保留合成上游原文', () => {
  const text = humanizeChatError({
    code: RAW_CODE,
    kind: 'http',
    status: 401,
    upstreamCode: 'invalid_api_key',
    message: 'Your api key: sk-live-abcdefghijklmnop is invalid',
  })
  assert.ok(text.diagnostics !== undefined)
  assert.ok(text.diagnostics?.endsWith('Your api key: sk-live-abcdefghijklmnop is invalid'), text.diagnostics)
})

/*
 * 真网关 401 的第二遍渲染（RN Web 上折叠区画不出来的那条链）：
 * 回复落定后界面按盘上会话**整段重灌**（`chatScreenCore.ts` 的 `snapshotLoaded`），
 * 重灌出来的 `ChatError` 里 `message` 没了，只剩 `status` + `upstreamCode`。
 * 折叠区以前只认原文，于是「HTTP 401 · code=INVALID_API_KEY」这条上游真给过的证据被整块吞掉
 * （`buildUpstreamSnippet` 在正文为空时提前返回 undefined）。
 */
test('落定重灌的 401（message 为空，只剩 status + upstreamCode）：折叠区照样给上游给过的那两行', () => {
  const text = humanizeChatError({
    code: RAW_CODE,
    kind: 'http',
    status: 401,
    upstreamCode: 'INVALID_API_KEY',
  })
  assert.equal(text.tier, 'unauthorized')
  assert.equal(text.upstream, 'HTTP 401 · code=INVALID_API_KEY')
})

test('控制组：什么都拿不到时折叠区不出现（不许为了有折叠区而编内容）', () => {
  const text = humanizeChatError({ code: RAW_CODE, kind: 'network' })
  assert.equal(text.upstream, undefined)
})
