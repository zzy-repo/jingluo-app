// [layer: unit | 依赖: node:sqlite（真 SQLite）+ 内存提取结果 + 内存 staging | 耗时: <5s]
//
// C 线（2/5）：**新旧记录合并**（冲突判定）。
//
// 背景：`targetApply` 对同 id 的会话是 UPDATE。原生宿主没有「目标库里的 id 都是上一轮迁移自己写的」
// 这个前提 —— 用户可能在 2.0.3 上已经用过、删过。这条用例把每种判定逐一钉住：
//
//   [1] 同 id 不同内容 → 保留用户现有那条，旧数据落**确定性副本 id**，子会话的分支来源跟着指向副本；
//   [2] 同 id 同内容 → 复用（不写），消息不翻倍；
//   [3] 附件同 id 不同字节 → 保留用户原件，旧原件落副本 id，消息里的附件引用一起改过去；
//   [4] 墓碑在案 → 不复活（连它的窗口记忆一起不写）；
//   [5] 同一输入重复 apply → 行数不变（幂等，副本 id 可重复计算）；
//   [6] 副本 id 上已有不同内容 → **失败关闭**（不猜以谁为准）。
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installTsResolve } from '../helpers/dom-env.mjs'
import {
  createNativeEnv,
  legacyData,
  NATIVE_FILE_BYTES,
  NATIVE_FILE_SHA256,
  S1,
  S2,
  T0,
} from '../helpers/native-migration-env.mjs'

installTsResolve()

/** 用户在 2.0.3 上已有的一条会话（与旧库同 id，内容不同）。 */
const USER_S1 = {
  id: 's1',
  title: '用户自己在 2.0.3 建的对话',
  createdAt: T0 + 900000,
  updatedAt: T0 + 900001,
  messages: [{ id: 'u1', role: 'user', content: '2.0.3 里的新内容', createdAt: T0 + 900001, files: [] }],
}

// 副本 id 必须能被任一方**独立重算**：摘要口径是 `sessionContentOf`（两侧共用）。
const copyIdOfLegacyS1 = async (env) =>
  env.modules.merge.legacyCopyIdOf(
    'session',
    's1',
    await env.modules.merge.contentDigestOf(env.checksum, env.modules.merge.sessionContentOf(S1)),
  )

test('[1] 同 id 不同内容：保留现有，旧数据落确定性副本，分支来源指向副本', async () => {
  const env = await createNativeEnv({ preexisting: [{ session: USER_S1 }] })
  const copyId = await copyIdOfLegacyS1(env)
  const outcome = await env.modules.nativeRuntime.migrateLegacySourceToMain(await env.createRuntime())
  assert.equal(outcome.status, 'migrated', JSON.stringify(outcome))
  assert.equal(outcome.merge.sessions.copied, 1)
  assert.equal(outcome.merge.sessions.inserted, 1, 's2 没有冲突，按原 id 插入')

  // 用户现有那条**一个字都没动**
  assert.deepEqual(await env.repo.loadSession('s1'), USER_S1)
  // 旧那份在副本 id 上，内容与旧库一致（消息、块、附件引用都在），只有主键换成了副本 id
  assert.deepEqual(await env.repo.loadSession(copyId), { ...S1, id: copyId })
  // 子会话（s2）分支来源指向副本，而不是用户那条同 id 会话
  const s2 = await env.repo.loadSession('s2')
  assert.deepEqual(s2.branchOf, { sessionId: copyId, messageId: 'm1' })

  const decision = outcome.merge.sessionDecisions.find((item) => item.sourceId === 's1')
  assert.equal(decision.kind, 'copy')
  assert.equal(decision.targetId, copyId)
})

test('[2] 同 id 同内容：复用，不重写、消息不翻倍', async () => {
  const env = await createNativeEnv({ preexisting: [{ session: S1 }] })
  const before = await env.counts()
  // 「同内容」按**读路径**口径：目标库里那条会话读回来是什么样（主库把附件规范化成
  // `attachment_meta` 的列），旧库这条消息挂的是当年那份引用快照 —— 合并只比附件 id（见 `sessionContentOf`）。
  const seeded = await env.repo.loadSession('s1')
  const outcome = await env.modules.nativeRuntime.migrateLegacySourceToMain(await env.createRuntime())
  assert.equal(outcome.status, 'migrated', JSON.stringify(outcome))
  assert.equal(outcome.merge.sessions.reused, 1)
  assert.equal(outcome.merge.sessions.copied, 0)
  const after = await env.counts()
  assert.equal(after.sessions, before.sessions + 1, '只有 s2 是新增')
  assert.equal(after.messages, before.messages, 's1 的消息一条都不该被重写')
  // 「复用」= 不重写会话内容。附件元数据可能补上 sha256（目标库原先只有元数据、没有字节），
  // 那是「补字节」的必然结果，不属于重写会话。
  const reused = await env.repo.loadSession('s1')
  assert.equal(reused.title, seeded.title)
  assert.deepEqual(reused.futureSessionField, seeded.futureSessionField)
  assert.deepEqual(
    reused.messages.map((message) => [message.id, message.content, message.createdAt]),
    seeded.messages.map((message) => [message.id, message.content, message.createdAt]),
  )
})

test('[3] 附件同 id 不同字节：保留用户原件，旧原件落副本并被消息引用', async () => {
  const userSession = {
    id: 'u1',
    title: '用户的图片对话',
    createdAt: T0 + 800000,
    updatedAt: T0 + 800001,
    messages: [
      {
        id: 'um1',
        role: 'user',
        content: '看这张',
        createdAt: T0 + 800001,
        files: [{ id: 'att1', name: 'mine.png', size: 3, isImage: true, mimeType: 'image/png' }],
      },
    ],
  }
  const userBytes = new Uint8Array([9, 9, 9])
  const env = await createNativeEnv({
    preexisting: [{ session: userSession, files: [{ id: 'att1', blob: new Blob([userBytes.buffer.slice(0)]) }] }],
  })
  const outcome = await env.modules.nativeRuntime.migrateLegacySourceToMain(await env.createRuntime())
  assert.equal(outcome.status, 'migrated', JSON.stringify(outcome))
  assert.equal(outcome.merge.attachments.copied, 1)

  const copyAttId = env.modules.merge.legacyCopyIdOf('attachment', 'att1', NATIVE_FILE_SHA256)
  const decision = outcome.merge.attachmentDecisions.find((item) => item.sourceId === 'att1')
  assert.equal(decision.kind, 'copy')
  assert.equal(decision.targetId, copyAttId)

  // 用户原件字节没被覆盖
  assert.deepEqual([...(await env.readBack.loadFileBytes('att1'))], [9, 9, 9])
  // 旧原件在副本 id 上，且旧会话消息里的引用已经改到副本上（不改就是「附件丢了」）
  assert.deepEqual([...(await env.readBack.loadFileBytes(copyAttId))], [...NATIVE_FILE_BYTES])
  const migrated = await env.repo.loadSession('s1')
  assert.equal(migrated.messages[0].files[0].id, copyAttId)
  assert.equal(migrated.messages[0].files[0].name, 'a.png')
})

test('[4] 墓碑在案：不复活，连其窗口记忆一起不写', async () => {
  const env = await createNativeEnv({
    tombstoned: ['s2'],
    legacy: legacyData({
      sessionMemory: [
        { id: 's1:derived:v1', sessionId: 's1', key: 'derived:v1', content: '[]', updatedAtMs: T0 + 12 },
        { id: 's2:pinned:u1', sessionId: 's2', content: '这条不该被迁回去', updatedAtMs: T0 + 13 },
      ],
    }),
  })
  const outcome = await env.modules.nativeRuntime.migrateLegacySourceToMain(await env.createRuntime())
  assert.equal(outcome.status, 'migrated', JSON.stringify(outcome))
  assert.equal(outcome.merge.sessions.skippedTombstoned, 1)
  assert.equal(await env.repo.loadSession('s2'), undefined, '被删除的会话不许被旧快照装回来')
  assert.ok(await env.repo.loadSession('s1'))

  const decisions = outcome.merge.sessionDecisions.find((item) => item.sourceId === 's2')
  assert.equal(decisions.kind, 'skip-tombstoned')
  const memory = await (await env.driver.prepare('SELECT session_id FROM session_memory ORDER BY session_id')).all()
  assert.deepEqual(memory.map((row) => row.session_id), ['s1'], '墓碑会话的记忆也不许写')
})

test('[5] 同一输入重复 apply：行数不变（幂等）', async () => {
  const env = await createNativeEnv({ preexisting: [{ session: USER_S1 }] })
  const runtime = await env.createRuntime()
  const first = await env.modules.nativeRuntime.migrateLegacySourceToMain(runtime)
  assert.equal(first.status, 'migrated', JSON.stringify(first))

  const before = await env.counts()
  const again = await env.modules.mergedApply.applyMergedStagedToTarget({
    driver: env.driver,
    staging: env.staging.port,
    checksum: env.checksum,
    now: () => T0,
    probe: env.probe,
    scopeId: 'account-1',
  })
  const after = await env.counts()
  assert.deepEqual(after, before, '重跑不得长出任何新行')
  assert.equal(again.merge.sessions.inserted, 0)
  assert.equal(again.merge.sessions.copied, 0)
  assert.equal(again.merge.sessions.reused, 2, '两条旧会话都已在目标库（一条在副本 id 上）')
  assert.deepEqual(await env.repo.loadSession('s1'), USER_S1, '用户那条仍然不许被碰')
})

test('[6] 副本 id 上已有不同内容：失败关闭，不覆盖', async () => {
  const env = await createNativeEnv()
  const copyId = await copyIdOfLegacyS1(env)
  const intruder = {
    id: copyId,
    title: '占住副本 id 的另一条会话',
    createdAt: T0 + 700000,
    updatedAt: T0 + 700001,
    messages: [{ id: 'x1', role: 'user', content: '别覆盖我', createdAt: T0 + 700001, files: [] }],
  }
  const env2 = await createNativeEnv({ preexisting: [{ session: USER_S1 }, { session: intruder }] })
  const outcome = await env2.modules.nativeRuntime.migrateLegacySourceToMain(await env2.createRuntime())
  assert.equal(outcome.status, 'failed', `必须失败关闭：${JSON.stringify(outcome)}`)
  assert.match(outcome.message, /合并副本 id/)
  assert.deepEqual(await env2.repo.loadSession(copyId), intruder, '占用者那条不许被覆盖')
  assert.equal(await env2.countOf('messages') >= 2, true, '主库保留原有行（事务回滚）')
})
