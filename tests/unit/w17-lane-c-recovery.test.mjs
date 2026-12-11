// [layer: unit | 依赖: node:sqlite（真 SQLite）+ 内存提取结果 | 耗时: <5s]
//
// C 线（4/5）：**中断恢复 + 互斥**。
//
// 两个必须处理的现场：
//
//   [1] 「主库已提交、外部完成标记（journal succeeded）还没写就退出」——
//       下一次启动必须**先探主库记录**再补标记，绝不盲目再导一遍。
//       这里把 journal 换成一条 `running`，主库保持上次搬完的样子，然后重启迁移：
//       结局必须是 `already-migrated` + `recovered: true` + 补写成功记录，**且行数一行不多**。
//   [2] 「staging 已提交、主库没搬完」—— 允许重放（判重让重放幂等），这次要真的搬完。
//   [3] 并发：两条迁移任务同时进来时必须串行（进程内共用一把锁），
//       一条 migrated、一条 already-migrated，行数不翻倍。
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installTsResolve } from '../helpers/dom-env.mjs'
import { createNativeEnv, T0 } from '../helpers/native-migration-env.mjs'

installTsResolve()

const migrate = (env, runtime) => env.modules.nativeRuntime.migrateLegacySourceToMain(runtime)

test('[1] 主库已提交但完成标记没写：重启后先探主库、补标记，不重复导入', async () => {
  const env = await createNativeEnv()
  const first = await migrate(env, await env.createRuntime())
  assert.equal(first.status, 'migrated', JSON.stringify(first))
  const before = await env.counts()

  // 造出「进程在写完主库之后、写完成标记之前被杀」：journal 退回到一条 running。
  const read = await env.modules.bridge.readBridgeJournal(env.journal)
  assert.equal(read.kind, 'ok')
  const committedEntry = read.journal.entries[read.journal.entries.length - 1]
  assert.equal(env.modules.bridge.bridgeCompletionStatus(read.journal).migrated, true)

  await env.modules.bridge.writeBridgeJournal(env.journal, {
    ...env.modules.bridge.emptyBridgeJournal(),
    entries: [
      {
        attemptId: 'attempt-crashed',
        seq: 1,
        sourceVersion: committedEntry.sourceVersion,
        targetVersion: committedEntry.targetVersion,
        startedAt: T0,
        outcome: 'running',
        phase: 'committing',
        sourceFingerprint: committedEntry.sourceFingerprint,
      },
    ],
  })
  const interrupted = await env.modules.bridge.readBridgeJournal(env.journal)
  assert.equal(
    env.modules.bridge.bridgeCompletionStatus(interrupted.journal).migrated,
    false,
    '前置条件：这份 journal 现在看起来「没迁完」',
  )

  const restarted = await migrate(env, await env.createRuntime())
  assert.equal(restarted.status, 'already-migrated', `必须是 already-migrated：${JSON.stringify(restarted)}`)
  assert.equal(restarted.recovered, true, '必须走「探主库」的恢复路径，而不是普通 noop')
  assert.equal(restarted.journalRepaired, true, '必须补写完成记录')
  assert.deepEqual(await env.counts(), before, '不许重复导入：行数一行都不能变')

  const repaired = await env.modules.bridge.readBridgeJournal(env.journal)
  const status = env.modules.bridge.bridgeCompletionStatus(repaired.journal)
  assert.equal(status.migrated, true, '补写之后必须判为已迁移')
  const lastEntry = repaired.journal.entries[repaired.journal.entries.length - 1]
  assert.equal(lastEntry.attemptId, 'attempt-crashed', '就地结束那条 running，而不是另起一条新尝试')
  assert.equal(lastEntry.outcome, 'succeeded')
  assert.equal(lastEntry.phase, 'committed')
})

test('[2] staging 已提交但主库没搬完：允许重放并真的搬完', async () => {
  const env = await createNativeEnv()
  // 第一次让「探测主库」直接失败：判定阶段就停，主库一条不写、staging 停在已提交。
  const brokenProbe = {
    ...env.probe,
    existingSessions: async () => {
      throw new Error('主库探测失败（模拟中断）')
    },
  }
  const failed = await migrate(env, await env.createRuntime({ probe: brokenProbe }))
  assert.equal(failed.status, 'failed', JSON.stringify(failed))
  assert.equal(await env.countOf('sessions'), 0, '判定失败 ⇒ 主库一条不留')

  const staged = await env.staging.port.readMeta('committed_at')
  assert.ok(typeof staged === 'string' && staged.length > 0, '前置条件：staging 已提交（见证人在）')

  const resumed = await migrate(env, await env.createRuntime())
  assert.equal(resumed.status, 'migrated', `重放必须成功：${JSON.stringify(resumed)}`)
  assert.equal(await env.countOf('sessions'), 2)
  const s1 = await env.repo.loadSession('s1')
  assert.equal(s1.messages.length, 2, '重放后消息齐全，不是「搬了一半」')
})

test('[3] 两条迁移并发：串行（一行不多、一条 migrated 一条 already-migrated）', async () => {
  const env = await createNativeEnv()
  let inFlight = 0
  let maxInFlight = 0
  const watchedProbe = {
    ...env.probe,
    existingSessions: async (ids) => {
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      try {
        // 只让出一次微任务（不 sleep）：够让并发的第二次调用插进来 ⇒ 能观察到重叠。
        await Promise.resolve()
        return await env.probe.existingSessions(ids)
      } finally {
        inFlight -= 1
      }
    },
  }
  const [left, right] = await Promise.all([
    migrate(env, await env.createRuntime({ probe: watchedProbe })),
    migrate(env, await env.createRuntime({ probe: watchedProbe })),
  ])
  const statuses = [left.status, right.status].sort()
  assert.deepEqual(statuses, ['already-migrated', 'migrated'], `两次结局：${JSON.stringify([left, right])}`)
  assert.equal(maxInFlight, 1, `判定读现状不得并发（实测最大并发 ${maxInFlight}）`)
  const counts = await env.counts()
  assert.equal(counts.sessions, 2, '会话不许翻倍')
  assert.equal(counts.messages, 2, '消息不许翻倍')
})

test('[4] 账号 scope 被整体擦除：refused，一个字都不写', async () => {
  const env = await createNativeEnv({ scopeErased: true })
  const outcome = await migrate(env, await env.createRuntime())
  assert.equal(outcome.status, 'refused', JSON.stringify(outcome))
  assert.match(outcome.message, /擦除/)
  assert.equal(await env.countOf('sessions'), 0)
})
