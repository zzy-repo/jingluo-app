// [layer: support | dependencies: none | no build, browser, network or Android]
//
// 双跳（dual-hop）线证据断言：第一跳是客户端 SDK → SR 的 Responses 请求体（有 `input`），
// 第二跳是 SR → 标准 Mock 实际收到的 Chat Completions 请求体（有 `messages`）。只断言调用方喂进来的证据：
//
//   assertDualHopEvidence({
//     provenance: PROVENANCE.REAL,      // 调用方**声明**来源；见下方「provenance 是声明不是证明」
//     clientRequest,                    // 已脱敏的第一跳 body
//     downstreamRequest,                // 已脱敏的第二跳 body
//     expected: {
//       turn: 2,
//       previousResponseId: 'resp_abc',                 // 增量轮必须匹配
//       clientHistoryMode: 'delta',                     // 可选：旧轮 userText 也不得回灌
//       requireFullSequence: true,                      // 可选：不给 messages 就直接判失败
//       turns: [                                        // 按轮序的 user 原文 + 附件原文
//         { userText: '第一轮问题', attachments: [{ text: '<附件原文>', marker: 'UNIQUE-A' }] },
//         { userText: '第二轮问题', attachments: [] },
//       ],
//       messages: [                                     // 可选：下游 messages 逐条对齐（含 assistant/system 与顺序）
//         { role: 'system', text: '你是助手', match: 'contains' },
//         { role: 'user', text: '第一轮问题' },           // match 默认 exact（对 chatMessageTexts 的合并文本）
//         { role: 'assistant', text: '第一轮回答' },
//         { role: 'user', text: '第二轮问题' },
//       ],
//     },
//   })
//
// 判定力：两跳形状 / 同一轮关联 / previous_response_id / 旧附件不回灌 / 下游历史与附件保序恰好一次 /
// 可选的下游 messages 逐条（role + 文本 + 顺序）对齐。失败信息统一带 `[dual-hop:<code>]`。
//
// provenance 是**声明**不是证明：断言器只能记录调用方说了什么，无法证明 body 真的来自真实客户端。
// 报告里 `provenance.kind='caller-declared'`、`provenance.provesRealClient=false`，真实性只能靠
// 抓包来源 / CI 记录 / issue 证据链保证；合成 fixture 未显式 allowSynthetic 时直接抛 ProvenanceError。
//
// 历史完整性只有对照 `expected.messages` 时才是“完整”；只给 turns 时报告
// `historyCompleteness='partial-user-fragments'`（不覆盖 assistant/system 与顺序）。
import assert from 'node:assert/strict'

export const PROVENANCE = Object.freeze({ REAL: 'real-client', SYNTHETIC: 'synthetic' })

export class ProvenanceError extends Error {
  constructor(message) {
    super(message)
    this.name = 'ProvenanceError'
  }
}

const fail = (code, message) => assert.fail(`[dual-hop:${code}] ${message}`)

const preview = (value) =>
  typeof value === 'string' && value.length > 40 ? `${value.slice(0, 20)}…${value.slice(-12)}` : String(value)

function indicesOf(haystack, needle) {
  if (typeof needle !== 'string' || needle.length === 0) fail('bad-needle', 'needle 必须是非空字符串')
  const hits = []
  let from = 0
  for (;;) {
    const at = haystack.indexOf(needle, from)
    if (at < 0) return hits
    hits.push(at)
    from = at + needle.length
  }
}

/** 第一跳必须是 Responses 形状，第二跳必须是 Chat 形状——否则“双跳”没发生。 */
export function assertHopShapes({ clientRequest, downstreamRequest }) {
  assert.ok(clientRequest && typeof clientRequest === 'object', '[dual-hop:client-shape] 第一跳 body 缺失')
  assert.ok('input' in clientRequest, '[dual-hop:client-shape] 第一跳 body 没有 input：不是 Responses 请求')
  assert.ok(!('messages' in clientRequest), '[dual-hop:client-shape] 第一跳 body 含 chat messages：取错了对象')
  assert.ok(downstreamRequest && typeof downstreamRequest === 'object', '[dual-hop:downstream-shape] 第二跳 body 缺失')
  assert.ok(
    Array.isArray(downstreamRequest.messages),
    '[dual-hop:downstream-shape] 第二跳 body 没有 messages 数组：不是 Chat Completions 请求',
  )
  assert.ok(
    !('input' in downstreamRequest),
    '[dual-hop:downstream-shape] 第二跳 body 仍是 Responses 形状（有 input）：第二跳没有发生转换',
  )
}

function responsesUserTexts(clientRequest) {
  const input = clientRequest.input
  const items = Array.isArray(input) ? input : [{ role: 'user', content: input }]
  const out = []
  for (const item of items) {
    if (!item || typeof item !== 'object') continue
    if (item.type && item.type !== 'message') continue
    const content = item.content
    if (typeof content === 'string') {
      out.push({ role: item.role ?? 'user', text: content })
      continue
    }
    if (!Array.isArray(content)) continue
    const text = content
      .filter((part) => part && part.type === 'input_text' && typeof part.text === 'string')
      .map((part) => part.text)
      .join('\n')
    if (text) out.push({ role: item.role ?? 'user', text })
  }
  return out
}

/** 下游每条消息的 role + 合并文本（多个 text part 以 \n 连接；非文本 part 不进 text）。 */
function chatMessageTexts(downstreamRequest) {
  return (downstreamRequest.messages ?? []).map((message) => {
    const content = message?.content
    if (typeof content === 'string') return { role: message.role, text: content }
    if (!Array.isArray(content)) return { role: message?.role, text: '' }
    return {
      role: message?.role,
      text: content
        .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
        .map((part) => part.text)
        .join('\n'),
    }
  })
}

function normalizeTurns(expected) {
  const turns = expected?.turns
  if (!Array.isArray(turns) || turns.length === 0) {
    fail('expected-turns', 'expected.turns 必填：按轮序给出 { userText, attachments }')
  }
  turns.forEach((turn, index) => {
    if (!turn || typeof turn.userText !== 'string' || turn.userText.length === 0) {
      fail('expected-turns', `第 ${index + 1} 轮缺少 userText`)
    }
  })
  const turn = Number(expected?.turn ?? turns.length)
  assert.equal(
    turn,
    turns.length,
    `[dual-hop:expected-turns] expected.turn (${turn}) 与 turns.length (${turns.length}) 不一致`,
  )
  return turns
}

function attachmentNeedles(attachment) {
  const needles = [attachment?.text, attachment?.marker].filter((v) => typeof v === 'string' && v.length > 0)
  if (needles.length === 0) fail('attachment-needle', '附件必须给出 text（原文）或 marker（独特标记）')
  return needles
}

/** 同一轮关联：模型、stream、当前轮提示词必须落进下游最后一条 user 消息，且只出现一次。 */
export function assertSameTurnCorrelation({ clientRequest, downstreamRequest, expected }) {
  assertHopShapes({ clientRequest, downstreamRequest })

  const wantModel = expected?.downstreamModel ?? clientRequest.model
  assert.ok(wantModel, '[dual-hop:model] 取不到第一跳请求的 model')
  assert.equal(downstreamRequest.model, wantModel, `[dual-hop:model] 第二跳 model=${downstreamRequest.model} ≠ 期望 ${wantModel}`)

  if (typeof clientRequest.stream === 'boolean') {
    assert.equal(downstreamRequest.stream, clientRequest.stream, '[dual-hop:stream] 两跳 stream 不一致，无法确认是同一次请求')
  }

  const userTexts = responsesUserTexts(clientRequest).filter((message) => message.role === 'user')
  const prompt = userTexts.length ? userTexts[userTexts.length - 1].text : ''
  assert.ok(prompt, '[dual-hop:correlation] 第一跳 body 里找不到当前轮 input_text')

  const lastUser = [...chatMessageTexts(downstreamRequest)].reverse().find((message) => message.role === 'user')
  assert.ok(lastUser, '[dual-hop:correlation] 第二跳 body 里没有 user 消息')
  assert.ok(lastUser.text.includes(prompt), `[dual-hop:correlation] 下游最后一条 user 消息不含当前轮提示词：${preview(prompt)}`)

  const hits = indicesOf(JSON.stringify(downstreamRequest), prompt).length
  assert.equal(hits, 1, `[dual-hop:correlation] 当前轮提示词在下游出现 ${hits} 次（期望恰好 1 次）：${preview(prompt)}`)

  return { model: wantModel, promptLength: prompt.length }
}

/** 增量轮：previous_response_id 正确，且不得携带旧轮附件正文/独特标记。 */
export function assertIncrementalTurn({ clientRequest, expected }) {
  assert.ok(clientRequest && typeof clientRequest === 'object', '[dual-hop:client-shape] 第一跳 body 缺失')
  const turns = normalizeTurns(expected)
  const turn = turns.length
  if (turn <= 1) return { skipped: true, reason: 'first-turn-has-no-previous-response-id' }

  const want = expected?.previousResponseId
  assert.ok(typeof want === 'string' && want.length > 0, '[dual-hop:expected] 增量轮必须提供 expected.previousResponseId')
  assert.equal(
    clientRequest.previous_response_id,
    want,
    `[dual-hop:previous-id] 上一轮关联错误：previous_response_id=${JSON.stringify(clientRequest.previous_response_id)} ≠ ${want}`,
  )

  const wire = JSON.stringify(clientRequest)
  const stale = []
  turns.slice(0, turn - 1).forEach((previous, index) => {
    for (const attachment of previous.attachments ?? []) {
      for (const needle of attachmentNeedles(attachment)) {
        const found = indicesOf(wire, needle).length
        if (found > 0) stale.push({ turn: index + 1, needle: preview(needle), count: found })
      }
    }
    if (expected?.clientHistoryMode === 'delta' && indicesOf(wire, previous.userText).length > 0) {
      stale.push({ turn: index + 1, needle: preview(previous.userText), count: 1, kind: 'user-text' })
    }
  })
  if (stale.length > 0) {
    fail('incremental-stale-attachment', `增量轮第一跳 body 仍携带旧轮内容（应只发本轮）：${JSON.stringify(stale)}`)
  }

  const current = turns[turn - 1]
  for (const attachment of current.attachments ?? []) {
    const missing = attachmentNeedles(attachment).filter((needle) => indicesOf(wire, needle).length === 0)
    assert.equal(
      missing.length,
      0,
      `[dual-hop:incremental-missing-attachment] 第 ${turn} 轮附件没出现在第一跳 body 里：${JSON.stringify(missing.map(preview))}`,
    )
  }

  return { turn, previousResponseId: want }
}

/** 下游 user 历史与附件原文：按轮序、恰好一次、附件落在所属轮窗口内。 */
export function assertDownstreamHistory({ downstreamRequest, expected }) {
  assert.ok(Array.isArray(downstreamRequest?.messages), '[dual-hop:downstream-shape] 第二跳 body 没有 messages 数组')
  const turns = normalizeTurns(expected)
  const wire = JSON.stringify(downstreamRequest)

  const userAt = turns.map((turn, index) => {
    const hits = indicesOf(wire, turn.userText)
    if (hits.length !== 1) {
      fail('history-user-count', `第 ${index + 1} 轮 user 原文在下游出现 ${hits.length} 次（期望恰好 1 次）：${preview(turn.userText)}`)
    }
    return hits[0]
  })
  for (let index = 1; index < userAt.length; index += 1) {
    if (!(userAt[index] > userAt[index - 1])) {
      fail('history-order', `下游历史轮序错乱：第 ${index + 1} 轮 user 原文出现在第 ${index} 轮之前`)
    }
  }

  const placed = []
  let previousAnchor = -1
  turns.forEach((turn, index) => {
    const lower = userAt[index]
    const upper = index + 1 < userAt.length ? userAt[index + 1] : Number.POSITIVE_INFINITY
    for (const attachment of turn.attachments ?? []) {
      const hits = attachmentNeedles(attachment).map((needle) => {
        const found = indicesOf(wire, needle)
        if (found.length !== 1) {
          fail('attachment-count', `第 ${index + 1} 轮附件原文/标记在下游出现 ${found.length} 次（期望恰好 1 次）：${preview(needle)}`)
        }
        return found[0]
      })
      const anchor = Math.min(...hits)
      if (!(anchor > lower && anchor < upper)) {
        fail(
          'attachment-turn',
          `第 ${index + 1} 轮附件不在本轮下游窗口内（可能被拖到别的轮次或丢失）：${preview(attachment.text ?? attachment.marker)}`,
        )
      }
      if (anchor <= previousAnchor) {
        fail('attachment-order', `下游附件顺序与期望轮序不一致：${preview(attachment.text ?? attachment.marker)}`)
      }
      previousAnchor = anchor
      placed.push({ turn: index + 1, at: anchor, name: attachment.name ?? null })
    }
  })

  return { turns: turns.length, attachments: placed.length, userAt }
}

/**
 * 下游 messages 逐条对齐（role + 文本 + 顺序），用于覆盖 assistant/system 与整体顺序。
 * 未提供 expected.messages 时返回 compared=false，调用方不得据此声称“完整历史已验证”。
 * 文本对照对象是 chatMessageTexts 的合并文本；`match:'exact'`（默认）或 `'contains'`。
 */
export function assertFullMessageSequence({ downstreamRequest, expected }) {
  const spec = expected?.messages
  if (!Array.isArray(spec) || spec.length === 0) {
    return { compared: false, reason: 'expected.messages 未提供，仅校验 user 片段与附件' }
  }
  const actual = chatMessageTexts(downstreamRequest)
  assert.equal(
    actual.length,
    spec.length,
    `[dual-hop:sequence-length] 下游 messages ${actual.length} 条 ≠ 期望 ${spec.length} 条（完整历史必须逐条对齐）`,
  )
  spec.forEach((want, index) => {
    const role = want?.role
    assert.ok(typeof role === 'string' && role.length > 0, `[dual-hop:sequence-role] 第 ${index + 1} 条期望缺少 role`)
    assert.equal(actual[index].role, role, `[dual-hop:sequence-role] 第 ${index + 1} 条下游 role=${actual[index].role} ≠ 期望 ${role}`)
    const text = typeof want.text === 'string' ? want.text : ''
    if ((want.match ?? 'exact') === 'contains') {
      assert.ok(
        actual[index].text.includes(text),
        `[dual-hop:sequence-text] 第 ${index + 1} 条（${role}）不含期望片段：${preview(text)}`,
      )
      return
    }
    assert.equal(
      actual[index].text,
      text,
      `[dual-hop:sequence-text] 第 ${index + 1} 条（${role}）文本不一致：${preview(actual[index].text)} ≠ ${preview(text)}`,
    )
  })
  return { compared: true, count: spec.length, roles: spec.map((entry) => entry.role) }
}

function provenanceClaim(provenance, allowSynthetic) {
  if (provenance === PROVENANCE.REAL) return PROVENANCE.REAL
  if (provenance !== PROVENANCE.SYNTHETIC) {
    throw new ProvenanceError(
      `[dual-hop:provenance] 证据来源未声明（got ${JSON.stringify(provenance)}）：真实客户端 E2E 传 "real-client"`,
    )
  }
  if (!allowSynthetic) {
    throw new ProvenanceError(
      '[dual-hop:provenance] 合成 fixture 不能作为真实客户端通过：真实 E2E 请传 provenance="real-client"；' +
        '只自测断言器本身请显式 allowSynthetic=true',
    )
  }
  return PROVENANCE.SYNTHETIC
}

/** 一次跑完四段断言；报告只含强弱标记，不含正文。 */
export function assertDualHopEvidence({
  provenance,
  clientRequest,
  downstreamRequest,
  expected,
  allowSynthetic = false,
}) {
  const claim = provenanceClaim(provenance, allowSynthetic)
  const declaredRealClient = claim === PROVENANCE.REAL
  const report = {
    claim: declaredRealClient ? 'declared-real-client' : 'assertion-self-test-only',
    declaredRealClient,
    provenance: {
      value: provenance,
      kind: 'caller-declared',
      provesRealClient: false,
      note: 'provenance 只是调用方声明，断言器无法证明 body 来自真实客户端；真实性靠抓包来源/CI 记录/issue 证据链',
    },
    turn: Number(expected?.turn ?? expected?.turns?.length ?? 1),
  }
  report.checks = {
    correlation: assertSameTurnCorrelation({ clientRequest, downstreamRequest, expected }),
    incremental: assertIncrementalTurn({ clientRequest, expected }),
    history: assertDownstreamHistory({ downstreamRequest, expected }),
    sequence: assertFullMessageSequence({ downstreamRequest, expected }),
  }
  report.historyCompleteness = report.checks.sequence.compared ? 'full-message-sequence' : 'partial-user-fragments'
  if (expected?.requireFullSequence === true && !report.checks.sequence.compared) {
    fail('history-partial', 'expected.requireFullSequence=true，但没给 expected.messages：完整历史（含 assistant/system 与顺序）未验证')
  }
  return report
}
