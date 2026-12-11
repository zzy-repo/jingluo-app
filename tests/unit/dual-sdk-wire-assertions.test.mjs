// [layer: unit | dependencies: none | no build, browser, network or Android]
//
// 双跳证据断言器的自测：只验证断言器本身的判定力，**不代表任何真实客户端通过**
// （provenance 是调用方声明，不是证明）。真实客户端 E2E 见 tests/support/dual-sdk-wire-assertions.mjs 头部注释。
//
//   node --test tests/unit/dual-sdk-wire-assertions.test.mjs
//   node tests/run-layer.mjs unit --only dual-sdk-wire-assertions
//
// 正例：首轮 / 增量轮（附件不重发）/ 下游 messages 逐条对齐（含 system + assistant 与顺序）。
// 负例：缺 previous_response_id、指错轮、旧附件回灌、本轮附件没发、下游丢附件、附件重复、附件串轮、
//       user 历史重复、user 历史乱序、第二跳未转换、未声明来源、合成未放行、role 错位、文本不符、
//       条数不符、要求完整序列却只给 turns。
import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  PROVENANCE,
  ProvenanceError,
  assertDownstreamHistory,
  assertDualHopEvidence,
  assertFullMessageSequence,
  assertIncrementalTurn,
} from '../support/dual-sdk-wire-assertions.mjs'

// ---- 合成 fixture（FAKE_* 仅为断言器自测，非真实附件）----
const TURN1_PROMPT = '第一轮：这张图里是什么？'
const TURN1_IMAGE = 'iVBORw0KGgoAAAANSUhEUg__FAKE_IMG_1'
const TURN2_PROMPT = '第二轮：按刚才的结论继续'
const TURN2_PDF = 'JVBERi0xLjQK__FAKE_PDF_2'
const SYSTEM_TEXT = '你是助手，回答要简短'

const clientTurn1 = {
  model: 'sr-alias',
  stream: true,
  input: [
    {
      role: 'user',
      content: [
        { type: 'input_text', text: TURN1_PROMPT },
        { type: 'input_image', image_url: `data:image/png;base64,${TURN1_IMAGE}`, detail: 'auto' },
      ],
    },
  ],
}

const clientTurn2 = {
  model: 'sr-alias',
  stream: true,
  previous_response_id: 'resp_fake_1',
  input: [
    {
      role: 'user',
      content: [
        { type: 'input_text', text: TURN2_PROMPT },
        { type: 'input_file', filename: 'two.pdf', file_data: `data:application/pdf;base64,${TURN2_PDF}` },
      ],
    },
  ],
}

const downstreamTurn2 = {
  model: 'sr-alias',
  messages: [
    { role: 'system', content: SYSTEM_TEXT },
    {
      role: 'user',
      content: [
        { type: 'text', text: TURN1_PROMPT },
        { type: 'image_url', image_url: { url: `data:image/png;base64,${TURN1_IMAGE}`, detail: 'auto' } },
      ],
    },
    { role: 'assistant', content: '第一轮回答' },
    {
      role: 'user',
      content: [
        { type: 'text', text: TURN2_PROMPT },
        { type: 'file', file: { filename: 'two.pdf', file_data: `data:application/pdf;base64,${TURN2_PDF}` } },
      ],
    },
  ],
  stream: true,
  stream_options: { include_usage: true },
}

const expectedTurn1 = {
  turn: 1,
  turns: [{ userText: TURN1_PROMPT, attachments: [{ text: TURN1_IMAGE, marker: 'FAKE_IMG_1' }] }],
}

const expectedTurn2 = {
  turn: 2,
  previousResponseId: 'resp_fake_1',
  clientHistoryMode: 'delta',
  turns: [
    { userText: TURN1_PROMPT, attachments: [{ text: TURN1_IMAGE, marker: 'FAKE_IMG_1' }] },
    { userText: TURN2_PROMPT, attachments: [{ text: TURN2_PDF, marker: 'FAKE_PDF_2' }] },
  ],
}

const expectedTurn2Full = {
  ...expectedTurn2,
  requireFullSequence: true,
  messages: [
    { role: 'system', text: SYSTEM_TEXT },
    { role: 'user', text: TURN1_PROMPT },
    { role: 'assistant', text: '第一轮回答' },
    { role: 'user', text: TURN2_PROMPT },
  ],
}

const synthetic = { provenance: PROVENANCE.SYNTHETIC, allowSynthetic: true }

test('首轮：整链断言通过；合成证据 claim=assertion-self-test-only、只覆盖 user 片段', () => {
  const downstreamTurn1 = {
    model: 'sr-alias',
    stream: true,
    messages: [{ role: 'system', content: SYSTEM_TEXT }, downstreamTurn2.messages[1]],
  }
  const report = assertDualHopEvidence({
    ...synthetic,
    clientRequest: clientTurn1,
    downstreamRequest: downstreamTurn1,
    expected: expectedTurn1,
  })
  assert.equal(report.claim, 'assertion-self-test-only')
  assert.equal(report.declaredRealClient, false)
  assert.equal(report.checks.incremental.skipped, true)
  assert.equal(report.historyCompleteness, 'partial-user-fragments')
  assert.equal(report.checks.history.attachments, 1)
})

test('增量轮：previous_response_id 正确、旧附件不回灌、附件保序恰好一次', () => {
  const report = assertDualHopEvidence({
    ...synthetic,
    clientRequest: clientTurn2,
    downstreamRequest: downstreamTurn2,
    expected: expectedTurn2,
  })
  assert.equal(report.checks.correlation.model, 'sr-alias')
  assert.equal(report.checks.incremental.previousResponseId, 'resp_fake_1')
  assert.equal(report.checks.history.turns, 2)
  assert.equal(report.checks.history.attachments, 2)
})

test('完整历史：expected.messages 逐条对齐 system/assistant/顺序后才是 full-message-sequence', () => {
  const report = assertDualHopEvidence({
    ...synthetic,
    clientRequest: clientTurn2,
    downstreamRequest: downstreamTurn2,
    expected: expectedTurn2Full,
  })
  assert.equal(report.historyCompleteness, 'full-message-sequence')
  assert.deepEqual(report.checks.sequence.roles, ['system', 'user', 'assistant', 'user'])
  assert.equal(report.checks.sequence.count, 4)
})

test('provenance 只是声明：declaredRealClient=true 也不构成证明', () => {
  const report = assertDualHopEvidence({
    provenance: PROVENANCE.REAL,
    clientRequest: clientTurn2,
    downstreamRequest: downstreamTurn2,
    expected: expectedTurn2Full,
  })
  assert.equal(report.declaredRealClient, true)
  assert.equal(report.claim, 'declared-real-client')
  assert.equal(report.provenance.kind, 'caller-declared')
  assert.equal(report.provenance.provesRealClient, false)
})

test('负例：缺 previous_response_id → previous-id', () => {
  const { previous_response_id: _drop, ...noPrev } = clientTurn2
  assert.throws(() => assertIncrementalTurn({ clientRequest: noPrev, expected: expectedTurn2 }), /\[dual-hop:previous-id\]/)
})

test('负例：previous_response_id 指错轮次 → previous-id', () => {
  assert.throws(
    () =>
      assertIncrementalTurn({
        clientRequest: { ...clientTurn2, previous_response_id: 'resp_fake_0' },
        expected: expectedTurn2,
      }),
    /\[dual-hop:previous-id\]/,
  )
})

test('负例：增量轮仍携带旧轮附件正文 → incremental-stale-attachment', () => {
  const leaky = {
    ...clientTurn2,
    input: [
      {
        role: 'user',
        content: [
          { type: 'input_text', text: TURN2_PROMPT },
          { type: 'input_image', image_url: `data:image/png;base64,${TURN1_IMAGE}` },
        ],
      },
    ],
  }
  assert.throws(
    () => assertIncrementalTurn({ clientRequest: leaky, expected: expectedTurn2 }),
    /\[dual-hop:incremental-stale-attachment\]/,
  )
})

test('负例：本轮附件根本没发给 SR → incremental-missing-attachment', () => {
  const dropped = { ...clientTurn2, input: [{ role: 'user', content: [{ type: 'input_text', text: TURN2_PROMPT }] }] }
  assert.throws(
    () => assertIncrementalTurn({ clientRequest: dropped, expected: expectedTurn2 }),
    /\[dual-hop:incremental-missing-attachment\]/,
  )
})

test('负例：下游丢附件 → attachment-count（0 次）', () => {
  const lost = structuredClone(downstreamTurn2)
  lost.messages[3].content[1].file.file_data = 'data:application/pdf;base64,AAAA_OTHER'
  assert.throws(() => assertDownstreamHistory({ downstreamRequest: lost, expected: expectedTurn2 }), /\[dual-hop:attachment-count\]/)
})

test('负例：下游附件重复 → attachment-count（2 次）', () => {
  const duplicated = structuredClone(downstreamTurn2)
  duplicated.messages.push({ role: 'user', content: `重复：${TURN2_PDF}` })
  assert.throws(
    () => assertDownstreamHistory({ downstreamRequest: duplicated, expected: expectedTurn2 }),
    /\[dual-hop:attachment-count\]/,
  )
})

test('负例：附件被拖到别的轮次 → attachment-turn', () => {
  const misplaced = structuredClone(downstreamTurn2)
  misplaced.messages[1].content.push({ type: 'file', file: { filename: 'two.pdf', file_data: `data:application/pdf;base64,${TURN2_PDF}` } })
  misplaced.messages[3].content.pop()
  assert.throws(
    () => assertDownstreamHistory({ downstreamRequest: misplaced, expected: expectedTurn2 }),
    /\[dual-hop:attachment-turn\]/,
  )
})

test('负例：下游历史重复某一轮 user 原文 → history-user-count', () => {
  const repeated = structuredClone(downstreamTurn2)
  repeated.messages.splice(2, 0, { role: 'user', content: TURN1_PROMPT })
  assert.throws(
    () => assertDownstreamHistory({ downstreamRequest: repeated, expected: expectedTurn2 }),
    /\[dual-hop:history-user-count\]/,
  )
})

test('负例：下游历史轮序错乱 → history-order', () => {
  const swapped = structuredClone(downstreamTurn2)
  swapped.messages[1].content[0].text = TURN2_PROMPT
  swapped.messages[3].content[0].text = TURN1_PROMPT
  assert.throws(
    () => assertDownstreamHistory({ downstreamRequest: swapped, expected: expectedTurn2 }),
    /\[dual-hop:history-order\]/,
  )
})

test('负例：system/assistant 位置错位（user 片段全对也不算过）→ sequence-role', () => {
  const swappedRoles = structuredClone(downstreamTurn2)
  swappedRoles.messages[2].role = 'user'
  swappedRoles.messages[2].content = '第一轮回答'
  assert.throws(
    () => assertFullMessageSequence({ downstreamRequest: swappedRoles, expected: expectedTurn2Full }),
    /\[dual-hop:sequence-role\]/,
  )
})

test('负例：assistant 文本不符 → sequence-text', () => {
  const wrongAnswer = structuredClone(downstreamTurn2)
  wrongAnswer.messages[2].content = '被截断的回答'
  assert.throws(
    () => assertFullMessageSequence({ downstreamRequest: wrongAnswer, expected: expectedTurn2Full }),
    /\[dual-hop:sequence-text\]/,
  )
})

test('负例：下游多塞一条消息 → sequence-length', () => {
  const extra = structuredClone(downstreamTurn2)
  extra.messages.push({ role: 'assistant', content: '多出来的一条' })
  assert.throws(
    () => assertFullMessageSequence({ downstreamRequest: extra, expected: expectedTurn2Full }),
    /\[dual-hop:sequence-length\]/,
  )
})

test('负例：requireFullSequence 但没给 messages → history-partial', () => {
  assert.throws(
    () =>
      assertDualHopEvidence({
        ...synthetic,
        clientRequest: clientTurn2,
        downstreamRequest: downstreamTurn2,
        expected: { ...expectedTurn2, requireFullSequence: true },
      }),
    /\[dual-hop:history-partial\]/,
  )
})

test('负例：第二跳没发生（下游仍是 Responses 形状）→ downstream-shape', () => {
  assert.throws(
    () =>
      assertDualHopEvidence({
        ...synthetic,
        clientRequest: clientTurn2,
        downstreamRequest: clientTurn2,
        expected: expectedTurn2,
      }),
    /\[dual-hop:downstream-shape\]/,
  )
})

test('负例：未声明证据来源 → ProvenanceError', () => {
  assert.throws(
    () => assertDualHopEvidence({ clientRequest: clientTurn2, downstreamRequest: downstreamTurn2, expected: expectedTurn2 }),
    ProvenanceError,
  )
})

test('负例：合成 fixture 未显式放行 → ProvenanceError', () => {
  assert.throws(
    () =>
      assertDualHopEvidence({
        provenance: PROVENANCE.SYNTHETIC,
        clientRequest: clientTurn2,
        downstreamRequest: downstreamTurn2,
        expected: expectedTurn2,
      }),
    /\[dual-hop:provenance\]/,
  )
})
