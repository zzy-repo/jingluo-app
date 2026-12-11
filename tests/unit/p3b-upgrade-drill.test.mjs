// [layer: unit | 依赖: fake-indexeddb（缺失时本文件直接失败，不 skip） | 耗时: <10s]
// P3-b 升级演练（fake 版）：v12 → v15，四类场景 —— 成功 / 中途崩溃 / 状态文件损坏 / journal 与元数据不一致。
// fake-indexeddb 给的是**真 IDB 语义**（事务、keyPath、版本升级），但不是真机：强杀进程、掉电、磁盘满
// 在它上面都只是 EMU 级模拟，不能记成 PASS（见 evidence/w4-b-report.md 的演练矩阵）。
//   node --import ./tests/helpers/injected.mjs tests/unit/p3b-upgrade-drill.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installTsResolve } from '../helpers/dom-env.mjs'
import {
  createDrill,
  describeSource,
  freshFactory,
  gatherLaunch,
  killOnWriteAll,
  loadMigration,
  objectStores,
  readStore,
  seedEmptyV12,
  seedV12,
  unverifiedSnapshot,
} from '../helpers/p3b-idb.mjs'

installTsResolve()
const m = await loadMigration()
const { SAFE_MODE_REASONS } = await import('../../packages/core/src/data-protection/policy/restoreSafeMode.ts')

const SRC = 'chat-demo'
const DST = 'chat-demo-v15'

/** 场景场地：真 v12 库（合成数据）+ 目标 v15 + 全部端口替身。 */
const drillWithData = async () => {
  const factory = await freshFactory()
  await seedV12(factory, SRC)
  return { factory, drill: await createDrill({ factory, srcName: SRC, dstName: DST }) }
}

const launchOf = (drill, extra = {}) => gatherLaunch({
  journalStore: drill.journalStore,
  stateStore: drill.stateStore,
  checksum: drill.checksum,
  target: drill.target,
  source: drill.source,
  ...extra,
})

test('S1 成功：v12→v15 全量迁移，条数/主键/分支结构一致，journal 与状态文件都记 committed', async () => {
  const { factory, drill } = await drillWithData()
  try {
    const result = await m.migrator.runMigration(drill.deps)
    assert.equal(result.fromVersion, 12)
    assert.equal(result.toVersion, 15)
    assert.equal(result.endedAt > result.startedAt, true, '起止时间来自注入时钟，必须前进')
    assert.deepEqual(result.copied, { sessions: 3, sessionSummaries: 3, files: 2, appAssets: 1 }, '导入暂存区不迁移')

    // 目标库里真的有数据，且会话结构（同父多分支）没变形
    const targetSessions = await readStore(factory, DST, 'sessions')
    assert.equal(targetSessions.length, 3)
    const s1 = targetSessions.find((row) => row.id === 's1')
    assert.deepEqual(s1.messages.map((msg) => [msg.id, msg.parentId, msg.selectedChildId ?? null]), [
      ['m1', null, 'm2'],
      ['m2', 'm1', null],
      ['m3', 'm1', null],
    ], '分支两个子消息都保留，selectedChildId 不被改写')
    assert.deepEqual(await objectStores(factory, DST), ['appAssets', 'files', 'meta', 'sessionSummaries', 'sessions'])

    // 第二见证人（meta）已写
    const witness = await drill.target.witness()
    assert.equal(typeof witness.committedAt, 'string')
    assert.equal(witness.migratedFrom, '12')
    assert.equal(witness.hasData, true)

    // journal：一条尝试、成功、from→to、有起止时间
    const journal = await m.journal.readJournal(drill.journalStore)
    assert.equal(journal.kind, 'ok')
    assert.equal(journal.journal.entries.length, 1)
    const entry = journal.journal.entries[0]
    assert.equal(entry.outcome, 'succeeded')
    assert.equal(entry.phase, 'committed')
    assert.equal(entry.fromVersion, 12)
    assert.equal(entry.toVersion, 15)
    assert.equal(typeof entry.endedAt, 'number')

    // 状态文件：committed + 源指纹
    const state = await m.state.readStateFile(drill.stateStore, drill.checksum)
    assert.equal(state.kind, 'ok')
    assert.equal(state.file.phase, 'committed')
    assert.equal(state.file.fromVersion, 12)
    assert.equal(typeof state.file.sourceFingerprint, 'string')

    // 三方一致 → 正常启动
    const decision = m.launch.classifyLaunch(await launchOf(drill))
    assert.equal(decision.state, 'migrated')
    assert.equal(decision.action, 'open')
  } finally {
    await drill.close()
  }
})

test('S2 中途崩溃（复制到一半被杀、journal 补记也写不进）→ 判「迁移失败·可重跑」，源库完好、目标不被当完成', async () => {
  const { factory, drill } = await drillWithData()
  try {
    // 只允许 3 次 journal 写入（begin + backing-up + backup-verified），之后「磁盘写不进去」= 进程已死
    drill.journalStore.freeze(3)
    await assert.rejects(
      () => m.migrator.runMigration(drill.withDeps({ target: killOnWriteAll(drill.target, 'files') })),
      /PROCESS-KILLED|journal 补记也失败/,
    )
    drill.journalStore.thaw()

    // 落盘的是「走到 backup-verified、没有结局」的那条记录
    const journal = m.journal.parseJournal(drill.journalStore.raw(m.journal.JOURNAL_KEY))
    assert.equal(journal.kind, 'ok')
    assert.equal(journal.journal.entries.length, 1)
    assert.equal(journal.journal.entries[0].outcome, 'running')
    assert.equal(journal.journal.entries[0].phase, 'backup-verified')

    // 目标库没有被宣告提交；源库一条记录都没少
    const witness = await drill.target.witness()
    assert.equal(witness.committedAt, undefined, '没写 meta 就不能说已切换')
    assert.equal((await describeSource(drill.source)).recordCount, 11, '源库 11 条记录，迁移不许动它')

    // 下次启动：判「迁移失败」，只允许重试/恢复，绝不允许初始化空库
    const decision = m.launch.classifyLaunch(await launchOf(drill))
    assert.equal(decision.state, 'migration-failed')
    assert.equal(decision.action, 'resume')
    assert.deepEqual(decision.reasons, [m.state.MIGRATION_REASONS.journalUnfinished])
    assert.equal(decision.mayInitializeEmptyDatabase, false, '这一条就是「清库放行」的守卫')
    assert.equal(decision.mayClearExistingData, false)
    assert.ok(decision.recovery.options.includes('retry-migration'))

    // 重跑：上一次如实补记为 interrupted，本次成功；不产生重复记录
    const resumed = await m.migrator.runMigration(drill.deps)
    assert.equal(resumed.fromVersion, 12)
    const after = m.journal.parseJournal(drill.journalStore.raw(m.journal.JOURNAL_KEY))
    assert.equal(after.kind, 'ok')
    assert.equal(after.journal.entries.length, 2)
    assert.equal(after.journal.entries[0].outcome, 'failed')
    assert.equal(after.journal.entries[0].failure.code, 'interrupted')
    assert.equal(after.journal.entries[1].outcome, 'succeeded')
    assert.equal((await readStore(factory, DST, 'sessions')).length, 3, '重跑按主键 put，不产生第 4 条')
    assert.equal((await readStore(factory, DST, 'files')).length, 2)
    assert.equal(m.launch.classifyLaunch(await launchOf(drill)).state, 'migrated')
  } finally {
    await drill.close()
  }
})

test('S3 状态文件损坏（journal 与元数据都已提交）→ 拒启动、给恢复入口、一个字节都不动', async () => {
  const { factory, drill } = await drillWithData()
  try {
    await m.migrator.runMigration(drill.deps)
    const sessionsBefore = (await readStore(factory, DST, 'sessions')).length
    // 直接写坏状态文件（绕过写入端口），模拟截断/篡改
    drill.stateStore.poke(m.state.STATE_KEY, '{"schemaVersion":1,"phase":"committed"')

    const decision = m.launch.classifyLaunch(await launchOf(drill))
    assert.equal(decision.state, 'state-unknown')
    assert.equal(decision.action, 'refuse')
    assert.deepEqual(decision.reasons, [SAFE_MODE_REASONS.stateCorruptMetaCommitted])
    assert.equal(decision.mayInitializeEmptyDatabase, false, '状态文件损坏 + 清库 = 用户数据全丢')
    assert.equal(decision.recovery.readOnly, true)
    assert.ok(decision.recovery.options.includes('read-only-mode'))

    // 现状被保护：损坏文件原样留证、已提交数据与源数据都在
    assert.match(drill.stateStore.raw(m.state.STATE_KEY), /^\{"schemaVersion":1,"phase":"committed"$/)
    assert.equal((await readStore(factory, DST, 'sessions')).length, sessionsBefore)
    assert.equal((await describeSource(drill.source)).recordCount, 11)
  } finally {
    await drill.close()
  }
})

test('S4 journal 与存储元数据不一致（元数据说已切换、journal 最后一条是失败）→ 拒启动', async () => {
  const { factory, drill } = await drillWithData()
  try {
    await m.migrator.runMigration(drill.deps)
    const sessionsBefore = (await readStore(factory, DST, 'sessions')).length
    // 再跑一次，但这次操作前快照没通过验证 → DS02 要求中止，journal 记一条 failed
    await assert.rejects(
      () => m.migrator.runMigration(drill.withDeps({ snapshot: unverifiedSnapshot() })),
      /快照未通过验证|backup-failed/,
    )

    const journal = await m.journal.readJournal(drill.journalStore)
    assert.equal(journal.kind, 'ok')
    assert.equal(journal.journal.entries.at(-1).outcome, 'failed', '失败必须如实记录')

    const decision = m.launch.classifyLaunch(await launchOf(drill))
    assert.equal(decision.state, 'state-unknown')
    assert.equal(decision.action, 'refuse')
    assert.deepEqual(decision.reasons, [m.state.MIGRATION_REASONS.metaCommittedButJournalNotCommitted])
    assert.equal(decision.mayInitializeEmptyDatabase, false)
    // 拒启动没有破坏任何一边
    assert.equal((await readStore(factory, DST, 'sessions')).length, sessionsBefore)
    assert.equal((await describeSource(drill.source)).recordCount, 11)
  } finally {
    await drill.close()
  }
})

test('S5 空旧库无痕迹 → 首次安装；同样的场地灌了数据 → 发现旧数据（两条分支都不得清库）', async () => {
  const emptyFactory = await freshFactory()
  await seedEmptyV12(emptyFactory, SRC)
  const emptyDrill = await createDrill({ factory: emptyFactory, srcName: SRC, dstName: DST })
  try {
    const fresh = m.launch.classifyLaunch(await launchOf(emptyDrill))
    assert.equal(fresh.state, 'fresh-install')
    assert.equal(fresh.mayInitializeEmptyDatabase, true, '唯一允许初始化空库的分支')
  } finally {
    await emptyDrill.close()
  }

  const { drill } = await drillWithData()
  try {
    const legacy = m.launch.classifyLaunch(await launchOf(drill))
    assert.equal(legacy.state, 'legacy-data-found')
    assert.equal(legacy.action, 'migrate')
    assert.equal(legacy.mayInitializeEmptyDatabase, false)
  } finally {
    await drill.close()
  }
})

test('S6 journal 半截（写完迁移、写第 2 行时被杀）→ 拒启动，不把截断当「没迁移过」', async () => {
  const { factory, drill } = await drillWithData()
  try {
    await m.migrator.runMigration(drill.deps)
    const sessionsBefore = (await readStore(factory, DST, 'sessions')).length
    const text = drill.journalStore.raw(m.journal.JOURNAL_KEY)
    // 只砍掉最后一行的一部分，模拟「正在追加时被杀」：文件还在、内容不完整
    drill.journalStore.poke(m.journal.JOURNAL_KEY, `${text.slice(0, text.length - 15)}`)

    const decision = m.launch.classifyLaunch(await launchOf(drill))
    assert.equal(decision.action, 'refuse', '读不懂的 journal 一律拒启动')
    assert.deepEqual(decision.reasons, [m.state.MIGRATION_REASONS.journalCorrupt])
    assert.equal(decision.mayInitializeEmptyDatabase, false)
    assert.equal((await readStore(factory, DST, 'sessions')).length, sessionsBefore)
  } finally {
    await drill.close()
  }
})

test('S7 重复运行幂等：不重复写、不重复计数，journal 留两条成功尝试', async () => {
  const { factory, drill } = await drillWithData()
  try {
    await m.migrator.runMigration(drill.deps)
    const second = await m.migrator.runMigration(drill.deps)
    assert.deepEqual(second.copied, { sessions: 3, sessionSummaries: 3, files: 2, appAssets: 1 })
    assert.equal((await readStore(factory, DST, 'sessions')).length, 3)
    assert.equal((await readStore(factory, DST, 'sessionSummaries')).length, 3)
    const journal = await m.journal.readJournal(drill.journalStore)
    assert.equal(journal.journal.entries.length, 2)
    assert.deepEqual(journal.journal.entries.map((entry) => entry.outcome), ['succeeded', 'succeeded'])
    assert.equal((await describeSource(drill.source)).recordCount, 11, '源库不被清空（迁移不改旧库）')
  } finally {
    await drill.close()
  }
})
