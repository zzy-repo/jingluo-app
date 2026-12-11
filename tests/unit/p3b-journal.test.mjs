// [layer: unit | 依赖: 无 | 耗时: <1s]
// P3-b：迁移 journal 的读写合同 + 状态文件校验 + journal/状态/存储元数据三方收敛（纯逻辑，不用 IDB）。
// 每条「必须拒」的判定都配一条「必须放行」的负控，防止实现退化成恒真/恒假。
//   node --import ./tests/helpers/injected.mjs tests/unit/p3b-journal.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installTsResolve } from '../helpers/dom-env.mjs'
import { loadMigration, memoryTextStore, sha256Checksum } from '../helpers/p3b-idb.mjs'

installTsResolve()
const { journal: J, state: S, types: T } = await loadMigration()

const checksum = sha256Checksum()

/** 造一份 journal：n 条成功的 committed 尝试。 */
const committedJournal = (attemptId = 'a1', fromVersion = 12) => {
  let book = J.emptyJournal()
  const begun = J.beginAttempt(book, { attemptId, fromVersion, toVersion: 15, at: 1000 })
  book = J.finishAttempt(begun.journal, attemptId, { outcome: 'succeeded', phase: 'committed', at: 2000 })
  return book
}

test('一次尝试 = 一条可读记录：起止时间、from→to、结果、失败原因都在', () => {
  const begun = J.beginAttempt(J.emptyJournal(), { attemptId: 'a1', fromVersion: 12, toVersion: 15, at: 1000 })
  assert.equal(begun.entry.outcome, 'running')
  assert.equal(begun.entry.endedAt, undefined, 'running 记录没有结束时间')
  assert.equal(begun.entry.phase, 'preflight')

  const ok = J.finishAttempt(begun.journal, 'a1', { outcome: 'succeeded', phase: 'committed', at: 2000 })
  assert.deepEqual(ok.entries[0], {
    attemptId: 'a1',
    seq: 1,
    fromVersion: 12,
    toVersion: 15,
    startedAt: 1000,
    endedAt: 2000,
    outcome: 'succeeded',
    phase: 'committed',
  })

  const bad = J.finishAttempt(begun.journal, 'a1', {
    outcome: 'failed',
    phase: 'failed',
    at: 3000,
    failure: { code: 'verify-failed', message: '条数对不上', at: 3000 },
  })
  assert.equal(bad.entries[0].outcome, 'failed')
  assert.equal(bad.entries[0].failure.code, 'verify-failed')
  assert.equal(bad.entries[0].failure.message, '条数对不上')
  assert.equal(bad.entries[0].endedAt, 3000)
})

test('序列化 → 解析往返一致（含失败原因）', () => {
  let book = J.emptyJournal()
  const begun = J.beginAttempt(book, { attemptId: 'a1', fromVersion: 13, toVersion: 15, at: 10 })
  book = J.finishAttempt(begun.journal, 'a1', {
    outcome: 'failed',
    phase: 'failed',
    at: 20,
    failure: { code: 'copy-failed', message: '写 files 失败', at: 20 },
  })
  book = J.beginAttempt(book, { attemptId: 'a2', fromVersion: 13, toVersion: 15, at: 30 }).journal
  const read = J.parseJournal(J.serializeJournal(book))
  assert.equal(read.kind, 'ok')
  assert.deepEqual(read.journal.entries, book.entries)
})

test('最后一行被截断（写 journal 时被杀）→ 判损坏，且不返回半截结果', () => {
  const text = J.serializeJournal(committedJournal())
  const truncated = text.slice(0, text.length - 12)
  const read = J.parseJournal(truncated)
  assert.equal(read.kind, 'corrupt')
  assert.match(read.detail, /line-not-json/)
})

test('头版本/引擎版本不认识、seq 不递增、字段缺失 → 一律损坏', () => {
  const header = (over) => JSON.stringify({ schemaVersion: 1, engineVersion: 1, kind: 'header', ...over })
  assert.equal(J.parseJournal(header({ schemaVersion: 2 })).detail, 'header-schema-unsupported')
  assert.equal(J.parseJournal(header({ engineVersion: 9 })).detail, 'header-engine-unsupported')
  assert.equal(J.parseJournal('').detail, 'empty-file')
  assert.equal(J.parseJournal('{not json').detail, 'header-not-json')

  const line = (over) => JSON.stringify({
    attemptId: 'a1', seq: 1, fromVersion: 12, toVersion: 15, startedAt: 1, outcome: 'running', phase: 'preflight', ...over,
  })
  const twoSame = `${header({})}\n${line({})}\n${line({})}\n`
  assert.equal(J.parseJournal(twoSame).detail, 'entry-seq-not-increasing:3')
  const missing = `${header({})}\n${JSON.stringify({ attemptId: 'a1', seq: 1 })}\n`
  assert.equal(J.parseJournal(missing).detail, 'entry-invalid:2')
  const badFailure = `${header({})}\n${JSON.stringify({
    attemptId: 'a1', seq: 1, fromVersion: 12, toVersion: 15, startedAt: 1, outcome: 'failed', phase: 'failed', failure: { code: 'nope', message: 'x', at: 1 },
  })}\n`
  assert.equal(J.parseJournal(badFailure).detail, 'entry-invalid:2', '未知失败码也算损坏（宁可拒，不猜）')
})

test('journal 有界：超过保留窗口只丢最旧的尝试', async () => {
  let book = J.emptyJournal()
  for (let i = 1; i <= T.JOURNAL_RETENTION + 8; i += 1) {
    book = J.beginAttempt(book, { attemptId: `a${i}`, fromVersion: 12, toVersion: 15, at: i }).journal
  }
  const store = memoryTextStore()
  await J.writeJournal(store, book)
  const read = J.parseJournal(store.raw(J.JOURNAL_KEY))
  assert.equal(read.kind, 'ok')
  assert.equal(read.journal.entries.length, T.JOURNAL_RETENTION)
  assert.equal(read.journal.entries.at(-1).attemptId, `a${T.JOURNAL_RETENTION + 8}`)
  assert.equal(read.journal.entries[0].attemptId, 'a9', '丢的是最旧的 8 条')
})

test('终态不可推进、不可重复结束（防止把失败改成成功）', () => {
  const book = committedJournal('a1')
  assert.throws(() => J.advanceAttempt(book, 'a1', 'copying'), /已终结/)
  assert.throws(() => J.finishAttempt(book, 'a1', { outcome: 'failed', phase: 'failed', at: 5 }), /已终结/)
  assert.throws(() => J.advanceAttempt(book, 'nope', 'copying'), /未知 attemptId/)
})

test('journal 缺失 = 没迁移过；有内容但读不懂 = 损坏（两者必须分得开）', async () => {
  const store = memoryTextStore()
  assert.deepEqual(await J.readJournal(store), { kind: 'absent' })
  store.poke(J.JOURNAL_KEY, 'garbage')
  assert.equal((await J.readJournal(store)).kind, 'corrupt')
})

test('状态文件：写入→读取一致；任何字段被篡改都判损坏（校验和）', async () => {
  const store = memoryTextStore()
  await S.writeStateFile(store, checksum, {
    phase: 'committed',
    seq: 2,
    attemptId: 'a1',
    fromVersion: 12,
    toVersion: 15,
    updatedAt: 2000,
    sourceFingerprint: 'fp',
  })
  const ok = await S.readStateFile(store, checksum)
  assert.equal(ok.kind, 'ok')
  assert.equal(ok.file.phase, 'committed')
  assert.equal(ok.file.seq, 2)

  const tampered = JSON.parse(store.raw(S.STATE_KEY))
  tampered.phase = 'idle'
  store.poke(S.STATE_KEY, JSON.stringify(tampered))
  const bad = await S.readStateFile(store, checksum)
  assert.equal(bad.kind, 'corrupt')
  assert.equal(bad.detail, 'checksum-mismatch')

  store.poke(S.STATE_KEY, '{半截')
  assert.equal((await S.readStateFile(store, checksum)).detail, 'not-json')

  const missing = memoryTextStore()
  assert.equal((await S.readStateFile(missing, checksum)).kind, 'absent')
})

test('三方收敛：已提交且元数据已提交/库里有数据 → 一致；journal 说完成而库里没有证据 → 不一致', async () => {
  const journal = { kind: 'ok', journal: committedJournal() }
  const absentState = { kind: 'absent' }
  const consistent = S.reconcileJournalAndWitness({ journal, state: absentState, witness: { committedAt: '2000', hasData: true } })
  assert.equal(consistent.consistent, true)

  const dataStronger = S.reconcileJournalAndWitness({ journal, state: absentState, witness: { hasData: true } })
  assert.equal(dataStronger.consistent, true, '库里有数据比一行元数据更强（#924 结论）')

  const noEvidence = S.reconcileJournalAndWitness({ journal, state: absentState, witness: {} })
  assert.equal(noEvidence.consistent, false)
  assert.deepEqual(noEvidence.reasons, [S.MIGRATION_REASONS.journalCommittedButMetaMissing])
})

test('三方收敛：元数据说已切换但 journal 最后一条是失败 → 不一致（不猜哪边对）', () => {
  const begun = J.beginAttempt(J.emptyJournal(), { attemptId: 'a2', fromVersion: 12, toVersion: 15, at: 10 })
  const failed = J.finishAttempt(begun.journal, 'a2', { outcome: 'failed', phase: 'failed', at: 20, failure: { code: 'backup-failed', message: 'x', at: 20 } })
  const verdict = S.reconcileJournalAndWitness({
    journal: { kind: 'ok', journal: failed },
    state: { kind: 'absent' },
    witness: { committedAt: '1', hasData: true },
  })
  assert.deepEqual(verdict.reasons, [S.MIGRATION_REASONS.metaCommittedButJournalNotCommitted])
  assert.equal(verdict.resumable, false, '矛盾不能靠重跑了事')
})

test('三方收敛：上次尝试没写完结局 → 可重跑（resumable），但仍算不一致', () => {
  const book = J.beginAttempt(J.emptyJournal(), { attemptId: 'a3', fromVersion: 12, toVersion: 15, at: 10 }).journal
  const verdict = S.reconcileJournalAndWitness({ journal: { kind: 'ok', journal: book }, state: { kind: 'absent' }, witness: {} })
  assert.equal(verdict.consistent, false)
  assert.deepEqual(verdict.reasons, [S.MIGRATION_REASONS.journalUnfinished])
  assert.equal(verdict.resumable, true)
})

test('三方收敛：journal 损坏 / 存储元数据读不了 → 一律不一致（失败关闭）', () => {
  const corrupt = S.reconcileJournalAndWitness({ journal: { kind: 'corrupt', detail: 'x' }, state: { kind: 'absent' }, witness: {} })
  assert.deepEqual(corrupt.reasons, [S.MIGRATION_REASONS.journalCorrupt])

  const unreadable = S.reconcileJournalAndWitness({
    journal: { kind: 'absent' },
    state: { kind: 'absent' },
    witness: { unavailable: true, unavailableReason: 'QuotaExceededError' },
  })
  assert.deepEqual(unreadable.reasons, [S.MIGRATION_REASONS.storageUnreadable])
})
