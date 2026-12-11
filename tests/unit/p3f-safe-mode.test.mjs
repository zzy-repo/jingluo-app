// [layer: unit | 依赖: 无 | 耗时: <1s]
// P3-f 安全模式检测（纯函数，注入读取端口，不接线启动流程）。reason 命名与产品迁移状态机
// （feat/910 系 src/services/storage/migration/state.ts reconcileWitnesses 的 blocked.detail）兼容。
// 每条「应拒启动」的用例配一条「应放行」的负控，防止恒真/恒假实现蒙混。
//   node --import ./tests/helpers/injected.mjs tests/unit/p3f-safe-mode.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installTsResolve } from '../helpers/dom-env.mjs'

installTsResolve()
const { detectInconsistentState, SAFE_MODE_REASONS } = await import('../../packages/core/src/data-protection/policy/restoreSafeMode.ts')

const snap = (id, over = {}) => ({ snapshotId: id, generation: 1, createdAt: 1, operation: 'x', state: 'committed',
  protected: false, sessions: 1, files: 0, objects: 1, missing: 0, bytes: 1, valid: true, invalidReasons: [], ...over })
const run = (w) => detectInconsistentState({
  readStateFile: async () => w.file ?? { kind: 'absent' },
  readSqliteWitness: async () => w.sqlite ?? {},
  readIdbConsistency: async () => w.idb ?? { sessionIds: [], summaryIds: [], missingFileRefs: 0 },
  listSnapshots: async () => w.snaps ?? [],
})
const ok = (file, sqlite) => run({ file, sqlite })

test('状态文件损坏 + 元数据已提交 → 安全模式（产品同名 reason）', async () => {
  const r = await ok({ kind: 'corrupt' }, { committedAt: '123' })
  assert.equal(r.safeMode, true)
  assert.deepEqual(r.reasons, ['state-file-corrupt-and-sqlite-meta-committed'])
  assert.equal(r.reasons[0], SAFE_MODE_REASONS.stateCorruptMetaCommitted)
  assert.equal((await ok({ kind: 'corrupt' }, {})).safeMode, false, '负控：元数据未提交时不拒启动')
})

test('状态已 committed 但元数据缺失且库里没数据 → 安全模式；库里有数据则放行（finish-commit）', async () => {
  const bad = await ok({ kind: 'ok', phase: 'committed' }, { hasData: false })
  assert.deepEqual(bad.reasons, ['state-file-committed-but-sqlite-meta-missing'])
  assert.equal(bad.safeMode, true)
  assert.equal((await ok({ kind: 'ok', phase: 'committed' }, { hasData: true })).safeMode, false)
})

test('状态文件缺失/损坏且 SQLite 读不了 → 安全模式；可读则放行', async () => {
  assert.deepEqual((await ok({ kind: 'absent' }, { unavailable: true })).reasons, ['state-file-missing-and-sqlite-unreadable'])
  assert.deepEqual((await ok({ kind: 'corrupt' }, { unavailable: true })).reasons, ['state-file-corrupt-and-sqlite-unreadable'])
  assert.equal((await ok({ kind: 'absent' }, {})).safeMode, false)
})

test('进度记录与元数据矛盾：phase≠committed 但元数据已提交；指纹吻合的 verified 放行', async () => {
  const r = await ok({ kind: 'ok', phase: 'migrating' }, { committedAt: '1' })
  assert.deepEqual(r.reasons, ['state-file-migrating-but-sqlite-meta-committed'])
  const fine = await ok({ kind: 'ok', phase: 'verified', sourceFingerprint: 'fp' }, { committedAt: '1', migratedFrom: 'fp' })
  assert.equal(fine.safeMode, false)
  const mism = await ok({ kind: 'ok', phase: 'verified', sourceFingerprint: 'fp' }, { committedAt: '1', migratedFrom: 'other' })
  assert.equal(mism.safeMode, true)
})

test('状态 committed 而库不可用/不存在 → sqlite-unavailable-after-commit（元数据已提交但数据缺失）', async () => {
  assert.deepEqual((await ok({ kind: 'ok', phase: 'committed' }, { absent: true })).reasons, ['sqlite-unavailable-after-commit'])
  assert.equal((await ok({ kind: 'ok', phase: 'committed' }, { committedAt: '1' })).safeMode, false)
})

test('IDB：摘要存在但会话缺失 → 安全模式；缺图引用是合法状态，不算不一致', async () => {
  const bad = await run({ idb: { sessionIds: ['a'], summaryIds: ['a', 'b'], missingFileRefs: 0 } })
  assert.equal(bad.safeMode, true)
  assert.deepEqual(bad.reasons, ['summary-without-session'])
  const legit = await run({ idb: { sessionIds: ['a', 'b'], summaryIds: ['a', 'b'], missingFileRefs: 3 } })
  assert.equal(legit.safeMode, false)
  assert.deepEqual(legit.reasons, [])
  const idxLost = await run({ idb: { sessionIds: ['a', 'b'], summaryIds: ['a'], missingFileRefs: 0 } })
  assert.equal(idxLost.safeMode, false, '摘要可由会话重建，只记 warning')
  assert.deepEqual(idxLost.warnings, ['session-without-summary'])
})

test('读取端口抛错 → 失败关闭进入安全模式；不吞异常成「正常」', async () => {
  const r = await detectInconsistentState({ readStateFile: async () => { throw new Error('io') } })
  assert.equal(r.safeMode, true)
  assert.deepEqual(r.reasons, ['witness-read-failed:state-file'])
  const r2 = await detectInconsistentState({ readIdbConsistency: async () => { throw new Error('io') } })
  assert.deepEqual(r2.reasons, ['witness-read-failed:idb'])
})

test('restorable：仅已提交、有效、非空的快照，新→旧；无端口时为空；快照读取失败不改变 safeMode', async () => {
  const snaps = [snap('a', { generation: 1 }), snap('b', { generation: 3 }), snap('bad', { generation: 4, valid: false }),
    snap('empty', { generation: 5, objects: 0, sessions: 0 }), snap('stg', { generation: 6, state: 'staging' })]
  const r = await run({ file: { kind: 'corrupt' }, sqlite: { committedAt: '1' }, snaps })
  assert.deepEqual(r.restorable, ['b', 'a'])
  assert.deepEqual((await detectInconsistentState({})).restorable, [])
  const r3 = await detectInconsistentState({ listSnapshots: async () => { throw new Error('io') } })
  assert.equal(r3.safeMode, false)
  assert.deepEqual(r3.warnings, ['snapshot-list-failed'])
})

test('全部正常：不进安全模式，也不读取写端口（只有读端口，没有任何写方法被调用）', async () => {
  const calls = []
  const spy = (name, value) => async () => { calls.push(name); return value }
  const r = await detectInconsistentState({
    readStateFile: spy('file', { kind: 'ok', phase: 'committed' }), readSqliteWitness: spy('sqlite', { committedAt: '1' }),
    readIdbConsistency: spy('idb', { sessionIds: ['a'], summaryIds: ['a'], missingFileRefs: 0 }), listSnapshots: spy('list', []),
  })
  assert.deepEqual(r, { safeMode: false, reasons: [], warnings: [], restorable: [] })
  assert.deepEqual(calls.sort(), ['file', 'idb', 'list', 'sqlite'])
})
