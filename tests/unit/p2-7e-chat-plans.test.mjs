// [layer: unit | dependencies: none | no build, browser, network or Android]
//
// P2-7e：pure/chatPlans.ts 的纯函数测试（不经 store、不装任何宿主替身）。
//   node --import ./tests/helpers/injected.mjs tests/unit/p2-7e-chat-plans.test.mjs
//
// 覆盖：
//   [1] createReply：读取顺序 = 设置 → id → 时间 → 模型（与抽取前 store 一致）
//   [2] planSend：新会话骨架 / 已有会话 parentId / files 白名单 / 调用顺序
//   [3] planRegenerate / planEdit：合法与拒绝分支、updatedAt、不改入参
//   [4] planContinue：缺省回填、保留已有值、清 stopReason/error、canContinue 由调用方注入
//   [5] planRetryUpload：仅 error.kind==='upload'
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { installChatHostStubs } from '../helpers/chat-host-stubs.mjs'

// 只为拿到「源码内部 .js 说明符 → .ts」的解析钩子；被测的 pure 模块本身不依赖任何宿主
installChatHostStubs()
const plans = await import('../../src/services/chat/pure/chatPlans.ts')

/** 记录每次注入口被调用的顺序；时间每次 +1，id 顺序编号 */
const makePorts = (over = {}) => {
  const calls = []
  let t = 1000
  let n = 0
  const ports = {
    clock: { now: () => (calls.push('clock'), (t += 1)) },
    ids: { next: () => (calls.push('id'), `id-${(n += 1)}`) },
    settings: { read: () => (calls.push('settings'), { thinking: true, search: false }) },
    model: { current: () => (calls.push('model'), 'model-x') },
    canContinue: (r) => r.status === 'stopped',
    ...over,
  }
  return { ports, calls }
}

const user = (id, content, parentId, selectedChildId, files = []) => ({
  id, role: 'user', content, files, createdAt: 1, parentId, selectedChildId,
})
const asst = (id, parentId, selectedChildId, over = {}) => ({
  id, role: 'assistant', createdAt: 2, model: null, prefix: true, status: 'done',
  blocks: [{ type: 'text', text: id }], parentId, selectedChildId, ...over,
})
const session = (messages, root = 'q1') => ({
  id: 's1', title: 't', createdAt: 1, updatedAt: 5, messages, rootMessageId: root,
})
const twoRounds = () =>
  session([
    user('q1', 'Q1', null, 'a1'),
    asst('a1', 'q1', 'q2'),
    user('q2', 'Q2', 'a1', 'a2'),
    asst('a2', 'q2', undefined),
  ])

test('[1] createReply 读取顺序：设置 → id → 时间 → 模型，快照字段齐全', () => {
  const { ports, calls } = makePorts()
  const reply = plans.createReply(ports)
  assert.deepEqual(calls, ['settings', 'id', 'clock', 'model'])
  assert.deepEqual(reply, {
    id: 'id-1', role: 'assistant', createdAt: 1001, model: 'model-x',
    thinking: true, search: false, prefix: true, status: 'pending', blocks: [],
  })
})

test('[2] planSend 新会话：骨架 / 根指针 / 顺序（时间 → 会话 id → 提问 id → 回复）', () => {
  const { ports, calls } = makePorts()
  const file = { id: 'f1', serverId: 'srv', name: 'a.txt', size: 3, isImage: false, mimeType: 'text/plain', blob: 'BLOB' }
  const plan = plans.planSend({ session: null, text: 'hi', files: [file] }, ports)
  assert.deepEqual(calls, ['clock', 'id', 'id', 'settings', 'id', 'clock', 'model'])
  assert.ok(plan.created, '新会话')
  assert.equal(plan.created.id, 'id-1')
  assert.deepEqual(plan.created.messages, [])
  assert.equal(plan.created.rootMessageId, null)
  assert.equal(plan.created.title, '')
  assert.equal(plan.created.createdAt, 1001)
  assert.equal(plan.session.id, 'id-1')
  assert.equal(plan.session.updatedAt, 1001)
  assert.equal(plan.question.id, 'id-2')
  assert.equal(plan.question.createdAt, 1001)
  assert.deepEqual(plan.question.files, [{ id: 'f1', serverId: 'srv', name: 'a.txt', size: 3, isImage: false, mimeType: 'text/plain' }])
  assert.equal('blob' in plan.question.files[0], false)
  assert.deepEqual(plan.history, [])
  assert.equal(plan.session.rootMessageId, plan.question.id)
  assert.deepEqual(plan.session.messages.map((m) => m.id), [plan.question.id, plan.reply.id])
  assert.equal(plan.prefix, undefined)
})

test('[2b] planSend 已有会话：parentId 取路径最后一条；入参不被改写', () => {
  const { ports } = makePorts()
  const s = twoRounds()
  const frozen = JSON.stringify(s)
  const plan = plans.planSend({ session: s, text: 'Q3', files: [] }, ports)
  assert.equal(plan.created, null)
  assert.equal(plan.history.length, 4)
  const q3 = plan.session.messages.find((m) => m.id === plan.question.id)
  assert.equal(q3.parentId, 'a2')
  assert.equal(plan.session.messages.find((m) => m.id === 'a2').selectedChildId, q3.id)
  assert.equal(plan.session.rootMessageId, 'q1')
  assert.equal(plan.session.updatedAt, 1001)
  assert.equal(JSON.stringify(s), frozen, '不改入参')
})

test('[3] planRegenerate：旧回答保留、新回答成为 selectedChildId；非法目标 → null', () => {
  const { ports, calls } = makePorts()
  const s = twoRounds()
  const plan = plans.planRegenerate(s, 'a1', ports)
  assert.deepEqual(calls, ['settings', 'id', 'clock', 'model', 'clock'], 'createReply 之后才取 updatedAt')
  assert.equal(plan.question.id, 'q1')
  assert.deepEqual(plan.history, [])
  assert.equal(plan.session.messages.length, 5)
  assert.equal(plan.session.messages.find((m) => m.id === 'q1').selectedChildId, plan.reply.id)
  assert.equal(plan.session.messages.find((m) => m.id === plan.reply.id).parentId, 'q1')
  assert.ok(plan.session.messages.some((m) => m.id === 'a1'))
  assert.equal(plan.session.updatedAt, 1002)
  // 缺省 messageId = 路径最后一条
  const last = plans.planRegenerate(s, undefined, makePorts().ports)
  assert.equal(last.question.id, 'q2')
  assert.deepEqual(last.history.map((m) => m.id), ['q1', 'a1'])
  // 拒绝：提问、越界、空会话
  assert.equal(plans.planRegenerate(s, 'q1', makePorts().ports), null)
  assert.equal(plans.planRegenerate(s, 'nope', makePorts().ports), null)
  assert.equal(plans.planRegenerate(session([], null), undefined, makePorts().ports), null)
})

test('[3b] planEdit：trim、沿用 files、同父新版本；拒绝分支不读任何注入口', () => {
  const file = { id: 'f', serverId: 's', name: 'n', size: 1, isImage: false, mimeType: '' }
  const s = session([user('q1', 'Q1', null, 'a1', [file]), asst('a1', 'q1', undefined)])
  const { ports, calls } = makePorts()
  const plan = plans.planEdit(s, 'q1', '  新  ', ports)
  assert.deepEqual(calls, ['id', 'clock', 'settings', 'id', 'clock', 'model', 'clock'])
  assert.equal(plan.question.content, '新')
  assert.equal(plan.question.files, s.messages[0].files, '沿用原 files')
  assert.equal(plan.session.rootMessageId, plan.question.id)
  assert.deepEqual(plan.history, [])
  assert.equal(plan.session.messages.find((m) => m.id === plan.question.id).parentId, null)
  // 仅附件：正文可空
  assert.equal(plans.planEdit(s, 'q1', '   ', makePorts().ports).question.content, '')
  // 无附件 + 空正文 → null；assistant / 不存在 → null
  const bare = twoRounds()
  const rejected = makePorts()
  assert.equal(plans.planEdit(bare, 'q1', '  ', rejected.ports), null)
  assert.equal(plans.planEdit(bare, 'a1', 'x', rejected.ports), null)
  assert.equal(plans.planEdit(bare, 'nope', 'x', rejected.ports), null)
  assert.deepEqual(rejected.calls, [])
  // 中间提问：挂在父回答下，历史只含之前
  const mid = plans.planEdit(bare, 'q2', 'Q2e', makePorts().ports)
  assert.deepEqual(mid.history.map((m) => m.id), ['q1', 'a1'])
  assert.equal(mid.session.messages.find((m) => m.id === 'a1').selectedChildId, mid.question.id)
})

test('[4] planContinue：缺省回填、保留已记录值、清错误；canContinue 由调用方注入', () => {
  const stopped = asst('a2', 'q2', undefined, {
    status: 'stopped', model: null, stopReason: 'max_tokens', stopDetails: { type: 'x' },
    error: { kind: 'network', message: 'm' },
  })
  const s = session([user('q1', 'Q1', null, 'a1'), asst('a1', 'q1', 'q2'), user('q2', 'Q2', 'a1', 'a2'), stopped])
  const { ports, calls } = makePorts()
  const plan = plans.planContinue(s, 'a2', ports)
  assert.deepEqual(calls, ['settings', 'model', 'clock'], '设置先读，模型缺省时才取，最后取时间')
  assert.equal(plan.reply.model, 'model-x')
  assert.equal(plan.reply.thinking, true)
  assert.equal(plan.reply.search, false)
  assert.equal(plan.reply.status, 'pending')
  assert.equal(plan.reply.stopReason, undefined)
  assert.equal(plan.reply.stopDetails, undefined)
  assert.equal(plan.reply.error, undefined)
  assert.equal(plan.prefix, stopped)
  assert.equal(plan.question.id, 'q2')
  assert.deepEqual(plan.history.map((m) => m.id), ['q1', 'a1'])
  assert.equal(plan.session.updatedAt, 1001)
  const merged = plan.session.messages.find((m) => m.id === 'a2')
  assert.equal(merged.parentId, 'q2', '保留树位置')
  // 已记录的值不被覆盖，也不取模型
  const kept = makePorts()
  const s2 = session(s.messages.map((m) => (m.id === 'a2' ? { ...m, model: 'm0', thinking: false, search: true } : m)))
  const p2 = plans.planContinue(s2, 'a2', kept.ports)
  assert.deepEqual([p2.reply.model, p2.reply.thinking, p2.reply.search], ['m0', false, true])
  assert.deepEqual(kept.calls, ['settings', 'clock'])
  // 拒绝：id 不符 / 非最后一条 / canContinue 为假
  const none = makePorts()
  assert.equal(plans.planContinue(s, 'q2', none.ports), null)
  assert.equal(plans.planContinue(s, 'a1', none.ports), null)
  assert.equal(plans.planContinue(s, 'a2', makePorts({ canContinue: () => false }).ports), null)
  assert.deepEqual(none.calls, [], '拒绝时不读设置/时间')
})

test('[5] planRetryUpload：仅 error.kind==="upload"；原地重置，无时间/随机数', () => {
  const failed = asst('a2', 'q2', undefined, { status: 'error', error: { kind: 'upload', message: 'u' } })
  const s = session([user('q1', 'Q1', null, 'a1'), asst('a1', 'q1', 'q2'), user('q2', 'Q2', 'a1', 'a2'), failed])
  const plan = plans.planRetryUpload(s, 'a2')
  assert.equal(plan.reply.status, 'pending')
  assert.equal(plan.reply.error, undefined)
  assert.equal(plan.reply.id, 'a2')
  assert.equal(plan.question.id, 'q2')
  assert.deepEqual(plan.history.map((m) => m.id), ['q1', 'a1'])
  assert.equal(plan.session.messages.length, 4)
  assert.equal(plan.session.updatedAt, s.updatedAt, '不改 updatedAt')
  assert.equal(plan.session.messages.find((m) => m.id === 'a2').parentId, 'q2')
  const other = session(s.messages.map((m) => (m.id === 'a2' ? { ...m, error: { kind: 'network', message: 'n' } } : m)))
  assert.equal(plans.planRetryUpload(other, 'a2'), null)
  assert.equal(plans.planRetryUpload(twoRounds(), 'a2'), null)
  assert.equal(plans.planRetryUpload(s, 'q2'), null)
  assert.equal(plans.planRetryUpload(s, 'nope'), null)
})
