// [layer: unit | 依赖: 无 | 耗时: <2s]
// W16：HTTP 失败的**结构化细节**必须一路走到错误卡（Issue #118 后续的唯一卡点）。
//
// 真机现象（改前，七档实测）：真网关真 401 / mock 401 / mock 402 / mock 502+html
// **四种 HTTP 失败全部渲染成 `unclassified`**，卡上只有一颗「重试」；唯一保住的是断网的
// `kind: 'network'`（它只靠 `kind` 判，不靠状态码）。
//
// 断点不在判定表、也不在消费侧：`classifyFailure`（`pure/streamOutcome.ts`）落盘的
// `reply.error` 上 `status` / `upstreamCode` / `code` / `detail` 一个都不少，
// `humanizeChatError` 那张档位表也早就写好了 —— 断在中间的折算：
// `chatScreenModel.toChatError` 把整条 `AssistantMessage.error` 压成
// `{code: 'chat-round-error HTTP 401 invalid_api_key', retryable, message}` 三个字段，
// `status` / `upstreamCode` / `kind` / `detail` 全被丢掉。而基准的真实 401 报错体是
// `Authentication Fails, Your api key: ****0000 is invalid` —— 里面**没有** `401` 这三个字符，
// 所以「把状态码拼进 code 串」等于什么都没给，档位只能落到兜底那句「未知错误」。
//
// 本用例锁的就是这条数据通路（`盘上回复 → 界面消息 → 错误卡`），外加三条控制组：
//   · 断网（`kind: 'network'`）仍判 `networkUnreachable`（别把改前唯一好的那档弄坏）；
//   · 成功路径不挂错误（没有错误卡）；
//   · 用例层拒绝（没有结构化字段的 `ChatError`）仍走兜底，不因缺字段而抛。
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installEndpointsGlobals, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
// `chatErrorText` 会 import 内核的判定与诊断构造（`src/services/api/errors.ts` 连带 apiConfig），
// 构建期注入值必须先挂上，否则 `__API_ORIGIN__ is not defined`（同 `w16-chat-error-text`）
installEndpointsGlobals()

const model = await loadTsModule('apps/mobile/src/presentation/chat/chatScreenModel.ts')
const { humanizeChatError } = await loadTsModule('apps/mobile/src/presentation/chat/chatErrorText.ts')

/** 「失败一条回复」的会话：结构照盘上真实形状（parentId / selectedChildId / blocks） */
const failedSession = (error) => ({
  id: 's1',
  title: '示例会话',
  createdAt: 1_000,
  updatedAt: 2_000,
  rootMessageId: 'u1',
  messages: [
    { id: 'u1', role: 'user', content: '你好', files: [], createdAt: 1_000, parentId: null, selectedChildId: 'a1' },
    {
      id: 'a1',
      role: 'assistant',
      createdAt: 1_100,
      model: 'deepseek-chat',
      prefix: '',
      status: 'error',
      blocks: [],
      parentId: 'u1',
      selectedChildId: null,
      error,
    },
  ],
})

/** 盘上那条失败回复 → 界面消息 → 错误卡（线上真正的两条边） */
const cardOf = (error) => {
  const items = model.toMessageItems(failedSession(error))
  const shown = items.at(-1).error
  assert.ok(shown, '失败回复必须把失败原因挂到自己身上')
  return { shown, card: humanizeChatError(shown) }
}

/* ── ① 真网关真 401（原文里没有 401 这三个字符）→ 换 Key + 查看额度 + 复制诊断 ── */

test('401：结构化细节过了折算还在，档位判成 unauthorized（不是 unclassified）', () => {
  const { shown, card } = cardOf({
    kind: 'http',
    message: 'Authentication Fails, Your api key: ****0000 is invalid',
    status: 401,
    upstreamCode: 'invalid_api_key',
  })

  // 折算这一步（断点所在）四个字段一个都不能少
  assert.equal(shown.status, 401, 'status 必须在折算时透传（档位表靠它，不靠原文关键词）')
  assert.equal(shown.upstreamCode, 'invalid_api_key', 'upstreamCode 必须透传（折叠区靠它）')
  assert.equal(shown.kind, 'http', 'kind 必须透传')
  assert.equal(shown.code, 'chat-round-error', '`code` 是用例层错误码，不再把状态码拼进字符串')

  // 档位 + 三档出口（判据 2）
  assert.equal(card.tier, 'unauthorized')
  assert.equal(card.title, '需要重新登录')
  assert.equal(card.description, 'Key 好像不对呢 (｡•́︿•̀｡)')
  // 出口收敛成三个阶段里唯一的一个落点：换 Key 在「模型来源」（改前叫 'apiKey'，落到数据管理）
  assert.equal(card.action, 'models', '出口「去模型来源」')
  assert.equal(card.quotaAction, true, '出口「查看额度」（#374：不动 Key 也能核对账号）')
  assert.ok(card.diagnostics, '出口「复制诊断信息」')

  // 折叠区（判据 3）
  assert.ok(card.upstream?.includes('HTTP 401 · code=invalid_api_key'), card.upstream)
})

/* ── ② 402 额度不足：`insufficient_quota` 是分水岭（429/402 单看状态码会串档） ── */

test('402 + insufficient_quota：档位 insufficientBalance，出口「去充值 / 兑换卡密」', () => {
  const { card } = cardOf({
    kind: 'http',
    message: 'You exceeded your current quota, please check your plan and billing details',
    status: 402,
    upstreamCode: 'insufficient_quota',
  })
  assert.equal(card.tier, 'insufficientBalance')
  assert.equal(card.action, 'wallet')
})

/* ── ③ 502 + text/html：请求层判死的 `upstream_returned_html` 要原样喂进档位表 ── */

test('502 + 上游返回网页：档位 upstreamReturnedHtml，折叠区带响应摘要', () => {
  const { card } = cardOf({
    kind: 'stream',
    message: '<!doctype html><html><body>502 Bad Gateway</body></html>',
    status: 502,
    code: 'upstream_returned_html',
    detail: 'content-type: text/html; charset=utf-8；正文前 200 字：<!doctype html>…',
  })
  assert.equal(card.tier, 'upstreamReturnedHtml', '靠 `apiCode` 判档，不靠 message 里有没有 html 字样')
  assert.ok(card.upstream?.includes('HTTP 502'), card.upstream)
  assert.ok(card.upstream?.includes('text/html'), card.upstream)
  assert.ok(card.diagnostics?.includes('HTTP 状态: 502'), card.diagnostics)
})

/* ── 控制组 A：断网（改前唯一好使的那档）不许被弄坏 ── */

test('控制组：断网仍判 networkUnreachable（没有状态码、只有 kind）', () => {
  const { card } = cardOf({ kind: 'network', message: 'Failed to fetch' })
  assert.equal(card.tier, 'networkUnreachable')
  assert.equal(card.title, '网络断了')
})

/* ── 控制组 B：成功路径不挂错误 ── */

test('控制组：成功的回复不带 error，界面不画错误卡', () => {
  const items = model.toMessageItems({
    ...failedSession(undefined),
    messages: [
      { id: 'u1', role: 'user', content: '你好', files: [], createdAt: 1_000, parentId: null, selectedChildId: 'a1' },
      {
        id: 'a1',
        role: 'assistant',
        createdAt: 1_100,
        model: 'deepseek-chat',
        prefix: '',
        status: 'done',
        blocks: [{ type: 'text', text: '你好呀' }],
        parentId: 'u1',
        selectedChildId: null,
      },
    ],
  })
  assert.equal(items.at(-1).status, 'done')
  assert.equal(items.at(-1).error, null, '成功那条不许挂错误')
})

/* ── 控制组 C：用例层拒绝（只有 {code, retryable, message}）照旧走兜底档，不抛 ──
 * 档位是 unclassified，但标题用该 code 的专属文案（chat-round-busy 有映射，见 chatErrorText.ts:380）：
 * 「上一条还在收尾」比通用兜底「回答没有完成」更准确 —— 兜底档指的是排版兜底，不是文案兜底。 */

test('控制组：没有结构化字段的失败（用例层拒绝）仍能出一张人话卡', () => {
  const card = humanizeChatError({ code: 'chat-round-busy', retryable: false, message: '' })
  assert.equal(card.tier, 'unclassified')
  assert.equal(card.title, '上一条还在收尾')
})
