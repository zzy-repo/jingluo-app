// [layer: unit | 依赖: node:sqlite（真库文件 jingluo-main.db）+ D 线真端口 | 耗时: <15s]
//
// D 线（2/3）：**三个中断点**在真库上必须能续跑，且不许重复。
//
//   [5] 写 staging 写了一半就被杀（第 2 批事务失败）：已提交的批次留着、没有 committed_at、
//       主库一条不写；下一次启动接着写、跑完，行数不翻倍。
//   [6] staging 已提交（见证人在）、主库还没搬（判定阶段就停了）：下一次必须**重放并真的搬完**。
//   [7] 主库已提交、完成标记（journal succeeded）没写：下一次必须**先探主库 + 重新读回**，
//       然后就地补标记 —— 不许盲目再导入一遍（重导会按 upsert 覆盖用户这期间的改动）。
//
// 三处的判据都不是「返回值好看」，而是**真库文件里的行数 + 读路径内容 + journal 落盘状态**。
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installTsResolve } from '../helpers/dom-env.mjs'
import { LEGACY_B, NEW_B, OLD_A, createBridgeEnv, normalizeForCompare } from '../helpers/sqlite-bridge-host-env.mjs'

installTsResolve()

test('[5] staging 写了一半被杀：已落盘批次保留、无见证人；续跑跑完且不重复', async () => {
  const env = await createBridgeEnv({ seedMain: true })
  try {
    let txCalls = 0
    const flakyStaging = {
      ...env.ports.staging,
      transaction: async (work) => {
        txCalls += 1
        if (txCalls === 2) {
          throw new Error('进程在写 staging 第 2 批时被杀（模拟）')
        }
        return await env.ports.staging.transaction(work)
      },
    }

    const failed = await env.migrate({ staging: flakyStaging })
    assert.equal(failed.status, 'failed', JSON.stringify(failed, null, 2))

    const half = await env.bridgeCounts()
    assert.ok(half.stagedRows > 0, '前置条件：第 1 批 staging 行必须已经落盘（这就是「写了一半」）')
    assert.equal(half.stagedMeta, 0, '没有 committed_at 见证人 ⇒ 这一轮不算提交')
    assert.equal(await env.countOf('sessions'), 2, '主库一行都不许写（只有 2.0.3 那两条）')

    // 下一次启动：接着写。
    const resumed = await env.migrate()
    assert.equal(resumed.status, 'migrated', JSON.stringify(resumed, null, 2))
    assert.equal(resumed.readBack.ok, true)

    assert.deepEqual(await env.ports.repository.loadSession('old-a'), normalizeForCompare(OLD_A), '续跑后旧会话必须整份在')
    assert.deepEqual(await env.ports.repository.loadSession('shared-b'), normalizeForCompare(NEW_B))
    const copy = resumed.merge.sessionDecisions.find((d) => d.sourceId === 'shared-b')
    assert.equal(copy.kind, 'copy')
    assert.deepEqual(
      await env.ports.repository.loadSession(copy.targetId),
      normalizeForCompare({ ...LEGACY_B, id: copy.targetId }),
    )
    assert.equal(await env.countOf('sessions'), 4, 'old-a + new-c + 2.0.3 的 shared-b + 旧 shared-b 副本')

    // 第三遍：不许再动。
    const again = await env.migrate()
    assert.equal(again.status, 'already-migrated', JSON.stringify(again, null, 2))
    assert.equal(await env.countOf('sessions'), 4)
    const bridge = await env.bridgeCounts()
    assert.ok(bridge.stagedMeta >= 1, '续跑成功后必须有 committed_at 见证人')
    assert.equal(bridge.journalRows, 1, 'journal 只有一行（整份覆盖，不是事件追加）')
  } finally {
    await env.remove()
  }
})

test('[6] staging 已提交、主库还没搬：下一次重放必须真的搬完', async () => {
  const env = await createBridgeEnv({ seedMain: true })
  try {
    // 第一次让「探主库」直接抛：合并判定阶段就停 —— staging 已提交，主库一条不写。
    const brokenProbe = {
      ...env.ports.probe,
      existingSessions: async () => {
        throw new Error('主库探测失败（模拟中断）')
      },
    }
    const failed = await env.migrate({ probe: brokenProbe })
    assert.equal(failed.status, 'failed', JSON.stringify(failed, null, 2))

    const committedAt = await env.ports.staging.readMeta('committed_at')
    assert.equal(typeof committedAt, 'string', '前置条件：staging 已提交（见证人在）')
    assert.equal(await env.countOf('sessions'), 2, '判定失败 ⇒ 主库一条不留')

    const resumed = await env.migrate()
    assert.equal(resumed.status, 'migrated', JSON.stringify(resumed, null, 2))
    assert.equal(await env.countOf('sessions'), 4)
    const oldA = await env.ports.repository.loadSession('old-a')
    assert.deepEqual(oldA, normalizeForCompare(OLD_A), '重放后内容必须齐全（不是「搬了一半」）')
    assert.equal(oldA.messages.length, 2)
    assert.equal(oldA.messages[1].blocks.length, 2, '块顺序与未知块都要原样往返')

    const journal = await env.journalOf()
    assert.equal(journal.status.migrated, true, '跑完必须写完成标记')
    assert.ok(journal.journal.entries.length >= 2, 'journal 要留下两轮尝试（失败那轮 + 重放那轮）')
  } finally {
    await env.remove()
  }
})

test('[7] 主库已提交但完成标记没写：先探主库 + 读回，再就地补标记，行数一行不多', async () => {
  const env = await createBridgeEnv({ seedMain: true })
  try {
    const first = await env.migrate()
    assert.equal(first.status, 'migrated', JSON.stringify(first, null, 2))
    const before = await env.counts()
    const beforeSessions = {}
    for (const row of await (await env.driver.prepare('SELECT id FROM sessions ORDER BY id')).all()) {
      beforeSessions[row.id] = await env.ports.repository.loadSession(row.id)
    }

    // 造出「进程写完主库、写完完成标记之前被杀」：journal 退回到一条 running。
    const read = await env.modules.bridge.readBridgeJournal(env.ports.journalStore)
    assert.equal(read.kind, 'ok')
    const committedEntry = read.journal.entries[read.journal.entries.length - 1]
    assert.equal(env.modules.bridge.bridgeCompletionStatus(read.journal).migrated, true)

    await env.modules.bridge.writeBridgeJournal(env.ports.journalStore, {
      ...env.modules.bridge.emptyBridgeJournal(),
      entries: [
        {
          attemptId: 'attempt-crashed',
          seq: 1,
          sourceVersion: committedEntry.sourceVersion,
          targetVersion: committedEntry.targetVersion,
          startedAt: committedEntry.startedAt,
          outcome: 'running',
          phase: 'committing',
          sourceFingerprint: committedEntry.sourceFingerprint,
        },
      ],
    })
    assert.equal((await env.journalOf()).status.migrated, false, '前置条件：这份 journal 现在看起来「没迁完」')

    const restarted = await env.migrate()
    assert.equal(restarted.status, 'already-migrated', JSON.stringify(restarted, null, 2))
    assert.equal(restarted.recovered, true, '必须走「探主库 + 读回」的恢复路径，而不是普通 noop')
    assert.equal(restarted.journalRepaired, true, '必须补写完成记录')

    assert.deepEqual(await env.counts(), before, '不许重复导入：行数一行都不能变')
    const afterSessions = {}
    for (const row of await (await env.driver.prepare('SELECT id FROM sessions ORDER BY id')).all()) {
      afterSessions[row.id] = await env.ports.repository.loadSession(row.id)
    }
    assert.deepEqual(afterSessions, beforeSessions, '恢复路径不许改动任何一条会话的内容')

    const repaired = await env.journalOf()
    assert.equal(repaired.status.migrated, true)
    const lastEntry = repaired.journal.entries[repaired.journal.entries.length - 1]
    assert.equal(lastEntry.attemptId, 'attempt-crashed', '就地结束那条 running，而不是另起一条新尝试')
    assert.equal(lastEntry.outcome, 'succeeded')
    assert.equal(lastEntry.phase, 'committed')
  } finally {
    await env.remove()
  }
})
