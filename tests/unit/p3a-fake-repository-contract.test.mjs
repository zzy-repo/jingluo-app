// [layer: unit | 依赖: 无（不碰 IndexedDB） | 耗时: <3s]
// P3-a：同一套合同跑在“内存 fake”上，证明套件不绑定 IDB；并用故意写错的 fake 做负控（套件必须变红）。
//   node --import ./tests/helpers/injected.mjs tests/unit/p3a-fake-repository-contract.test.mjs
// fake 本体、能力声明（含 summaryOrder='unspecified'）与已知缺陷登记都在 tests/helpers/fake-repository.mjs
// —— 原来写在本文件里，其它 WP 没法复用，也 import 不了（会连带注册这 33 条用例），见 T4 G8。
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { FAKE_CAPABILITIES, FAKE_KNOWN_DEFECTS, makeFakeBackend } from '../helpers/fake-repository.mjs'
import { evaluateRepositoryContract, runRepositoryContract } from '../helpers/repository-contract.mjs'

// 内存 fake 与 IDB 一样“整会话替换后不清理旧附件”，所以也登记同一个已知缺陷；缺陷不是套件的一部分。
runRepositoryContract('Fake(memory)', makeFakeBackend(undefined, { knownDefects: FAKE_KNOWN_DEFECTS }), { test })
const failedIds = async (makeRepo) => (await evaluateRepositoryContract(makeRepo)).filter((r) => r.status === 'fail').map((r) => r.id)

test('已修复缺陷的 fake（保存时清理不再被引用的附件、不登记 KD）：整套全绿，KD 用例反向生效', async () => {
  const results = await evaluateRepositoryContract(makeFakeBackend('fixed'))
  assert.deepEqual(results.filter((r) => r.status === 'fail'), [])
  assert.equal(results.filter((r) => r.status === 'pass').length, results.length)
})

test('负控：丢字段（selectedChildId/未知字段）→ 往返用例变红', async () => {
  const failed = await failedIds(makeFakeBackend('drop-fields', { knownDefects: FAKE_KNOWN_DEFECTS }))
  assert.ok(failed.includes('ROUNDTRIP-TREE') && failed.includes('ROUNDTRIP-UNKNOWN-FIELDS'), `实际红：${failed}`)
})

test('负控：删除会话不清理附件 → 附件清理用例变红', async () => {
  const failed = await failedIds(makeFakeBackend('leak-files', { knownDefects: FAKE_KNOWN_DEFECTS }))
  assert.ok(failed.includes('DELETE-FILE-CLEANUP'), `实际红：${failed}`)
})

test('负控：load 不存在的 id 返回空对象 → 空库/不存在用例变红', async () => {
  const failed = await failedIds(makeFakeBackend('empty-object', { knownDefects: FAKE_KNOWN_DEFECTS }))
  assert.ok(failed.includes('EMPTY-STORE') && failed.includes('LOAD-MISSING'), `实际红：${failed}`)
})

test('负控：读写共享引用 / 摘要带 messages / 非原子保存 / 截断大会话 / 取消置顶残留键', async () => {
  const expectRed = { alias: 'ISOLATION', 'fat-summary': 'SUMMARIES-SHAPE', 'non-atomic': 'SAVE-ATOMIC', truncate: 'LARGE-SESSION', 'pin-undefined-key': 'PIN' }
  for (const [fault, id] of Object.entries(expectRed)) {
    const failed = await failedIds(makeFakeBackend(fault, { knownDefects: FAKE_KNOWN_DEFECTS }))
    assert.ok(failed.includes(id), `${fault} 应使 ${id} 变红，实际红：${failed}`)
  }
})

test('负控：后端实现已修复缺陷却仍登记 KD，或缺陷存在却没登记 → KD 用例变红', async () => {
  assert.ok((await failedIds(makeFakeBackend(undefined, { knownDefects: [] }))).includes('KD-FILE-ORPHAN-ON-REPLACE'))
  assert.ok((await failedIds(makeFakeBackend('fixed', { knownDefects: FAKE_KNOWN_DEFECTS }))).includes('KD-FILE-ORPHAN-ON-REPLACE'))
})

test('能力声明门控：revision-check 后端跳过后写覆盖特征用例；缺字段的 capabilities 被拒', async () => {
  const gated = await evaluateRepositoryContract(makeFakeBackend(undefined, {
    caps: { ...FAKE_CAPABILITIES, writeConflict: 'revision-check', revision: true },
    knownDefects: FAKE_KNOWN_DEFECTS,
  }))
  assert.deepEqual(gated.filter((r) => r.status === 'skip').map((r) => r.id).sort(),
    ['LWW-DELETE-VS-SAVE', 'LWW-LOST-UPDATE', 'LWW-PIN-VS-SAVE', 'LWW-SAVE-SAVE'])
  const bad = await evaluateRepositoryContract(makeFakeBackend(undefined, { caps: { transactions: true } }))
  assert.ok(bad.every((r) => r.status === 'fail'))
})
