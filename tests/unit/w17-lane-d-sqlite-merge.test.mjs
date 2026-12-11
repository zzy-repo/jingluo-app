// [layer: unit | 依赖: node:sqlite（真库文件 jingluo-main.db）+ D 线真端口 | 耗时: <15s]
//
// D 线（1/3）：**已经用过 2.0.3 的用户**在真库上会发生什么。
//
// 现场：旧壳（v15 IDB）里有会话 old-a 与 shared-b；2.0.3 期间用户在主库里新建了
// shared-b（同 id、不同内容）与 new-c。跑完迁移必须同时满足：
//
//   [1] 旧 A 整份在、2.0.3 的 shared-b 原样保留（既有内容优先）、冲突内容落到**确定性副本** id、
//       new-c 一根手指都没被碰；附件原件进 `file_objects`，sha256 与旧账目登记值一致。
//   [2] 跑两次结果**完全一致**（第二遍 `already-migrated`，行数/内容逐字段不变），
//       并且「关掉连接、在同一个库文件上重开」（= 进程重启）之后仍然一致。
//   [3] 墓碑在案：被删的旧会话不复活，其它照迁；第二遍也不复活。
//   [4] scope 已整体擦除（注销）：拒绝迁移，一个字节都不写。
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installTsResolve } from '../helpers/dom-env.mjs'
import {
  ATT_BYTES,
  ATT_ID,
  ATT_SHA,
  LEGACY_B,
  normalizeForCompare,
  NEW_B,
  NEW_C,
  OLD_A,
  createBridgeEnv,
  sha256Hex,
} from '../helpers/sqlite-bridge-host-env.mjs'

installTsResolve()

/** 主库里所有会话的 id（排序后）+ 每条的读路径内容：用来证明「跑两次一模一样」。 */
const snapshotSessions = async (env) => {
  const rows = await (await env.driver.prepare('SELECT id FROM sessions ORDER BY id')).all()
  const sessions = {}
  for (const row of rows) {
    sessions[row.id] = normalizeForCompare(await env.ports.repository.loadSession(row.id))
  }
  return { counts: await env.counts(), ids: rows.map((row) => row.id), sessions }
}

test('[1] 旧 A 与新 B 都在：同 id 冲突落确定性副本，附件进 file_objects 且 sha256 对得上', async () => {
  const env = await createBridgeEnv({ seedMain: true })
  try {
    const outcome = await env.migrate()
    assert.equal(outcome.status, 'migrated', JSON.stringify(outcome, null, 2))
    assert.equal(outcome.readBack.ok, true, JSON.stringify(outcome.readBack, null, 2))

    // 旧库独有的会话：整份（含未来字段、null、块顺序、分支来源）都在。
    assert.deepEqual(await env.ports.repository.loadSession('old-a'), normalizeForCompare(OLD_A))
    // 2.0.3 新建的同 id 会话：既有内容优先，一个字段都不许被旧数据覆盖。
    assert.deepEqual(await env.ports.repository.loadSession('shared-b'), normalizeForCompare(NEW_B))
    // 2.0.3 独有、旧库完全没有的会话：不碰。
    assert.deepEqual(await env.ports.repository.loadSession('new-c'), normalizeForCompare(NEW_C))

    // 冲突 → 确定性副本 id（`<id>#legacy-s-<digest16>`），内容 = 旧库那一份。
    const copyDecision = outcome.merge.sessionDecisions.find((d) => d.sourceId === 'shared-b')
    assert.equal(copyDecision.kind, 'copy')
    assert.notEqual(copyDecision.targetId, 'shared-b')
    assert.match(copyDecision.targetId, /^shared-b#legacy-s-[0-9a-f]{16}$/)
    // 副本内容 = 旧库那一份，只有 id 换成了确定性副本 id。
    assert.deepEqual(
      await env.ports.repository.loadSession(copyDecision.targetId),
      normalizeForCompare({ ...LEGACY_B, id: copyDecision.targetId }),
    )
    assert.equal(outcome.merge.sessions.copied, 1)

    // 附件：原件进主库 file_objects，登记 sha256 = 旧账目值，字节读回逐字节相同。
    const fileRow = await (
      await env.driver.prepare(
        'SELECT sha256, byte_length, mime_type, bytes FROM file_objects WHERE attachment_id = ?',
      )
    ).get([ATT_ID])
    assert.notEqual(fileRow, undefined, `file_objects 里没有 ${ATT_ID}`)
    assert.equal(fileRow.sha256, ATT_SHA)
    assert.equal(Number(fileRow.byte_length), ATT_BYTES.byteLength)
    assert.equal(fileRow.mime_type, 'text/plain')
    assert.ok(fileRow.bytes instanceof Uint8Array && fileRow.bytes.byteLength === ATT_BYTES.byteLength,
      '兼容窗口（无内容寻址仓）路径下原件字节必须落在 bytes 列')

    const bytes = await env.ports.readBack.loadFileBytes(ATT_ID)
    assert.deepEqual([...bytes], [...ATT_BYTES])
    assert.equal(sha256Hex(bytes), ATT_SHA, '读回来的字节摘要必须与旧库内容寻址 id 里的 sha256 一致')

    // 内容寻址 id 自证：id 里的 sha256 就是字节的 sha256（旧库 `attachment-<sha256>` 形态）。
    assert.equal(ATT_ID, `attachment-${sha256Hex(ATT_BYTES)}`)
  } finally {
    await env.remove()
  }
})

test('[2] 跑两次完全一致：第二遍 already-migrated，行数与内容不变（含关连接重开 = 进程重启）', async () => {
  const env = await createBridgeEnv({ seedMain: true })
  try {
    const first = await env.migrate()
    assert.equal(first.status, 'migrated', JSON.stringify(first, null, 2))
    const before = await snapshotSessions(env)

    const second = await env.migrate()
    assert.equal(second.status, 'already-migrated', JSON.stringify(second, null, 2))
    assert.deepEqual(await snapshotSessions(env), before, '第二遍之后主库必须逐字段不变')

    // 「进程重启」：关掉这条连接，在同一个库文件上开一套新端口再跑一遍。
    const reopened = await env.restart()
    try {
      const third = await reopened.migrate()
      assert.equal(third.status, 'already-migrated', JSON.stringify(third, null, 2))
      assert.deepEqual(await snapshotSessions(reopened), before, '重启后重跑必须仍然逐字段不变')
      const bridge = await reopened.bridgeCounts()
      assert.ok(bridge.journalRows >= 1, 'journal 必须有记录（完成标记的唯一落点）')
    } finally {
      await reopened.close()
    }
  } finally {
    await env.remove()
  }
})

test('[3] 墓碑在案：被删的旧会话不复活，其它照迁；第二遍也不复活', async () => {
  const env = await createBridgeEnv({ seedMain: true, tombstoned: ['old-a'] })
  try {
    const outcome = await env.migrate()
    assert.equal(outcome.status, 'migrated', JSON.stringify(outcome, null, 2))
    assert.equal(outcome.merge.tombstonesChecked, true, '真墓碑表读通了，tombstonesChecked 必须是 true')
    assert.equal(outcome.merge.scopeErased, false)
    assert.equal(outcome.merge.sessions.skippedTombstoned, 1)
    assert.equal(
      outcome.merge.sessionDecisions.find((d) => d.sourceId === 'old-a').kind,
      'skip-tombstoned',
    )
    assert.equal(await env.ports.repository.loadSession('old-a'), undefined, '墓碑在案的会话不许被迁回来')

    // 其它照迁（冲突的同 id 会话仍然落副本）。
    assert.deepEqual(await env.ports.repository.loadSession('shared-b'), normalizeForCompare(NEW_B))
    assert.equal(outcome.merge.sessions.copied, 1)

    const before = await snapshotSessions(env)
    const again = await env.migrate()
    assert.equal(again.status, 'already-migrated', JSON.stringify(again, null, 2))
    assert.deepEqual(await snapshotSessions(env), before)
    assert.equal(await env.ports.repository.loadSession('old-a'), undefined, '第二遍也不许复活')
  } finally {
    await env.remove()
  }
})

test('[4] scope 已被整体擦除：拒绝迁移，主库一个字节都不写', async () => {
  const env = await createBridgeEnv({ seedMain: true, scopeErased: true })
  try {
    const before = await env.counts()
    const outcome = await env.migrate()
    assert.equal(outcome.status, 'refused', JSON.stringify(outcome, null, 2))
    assert.match(outcome.message, /作用域已被整体擦除/)
    assert.deepEqual(await env.counts(), before, '拒绝时主库行数必须完全不变')
    const bridge = await env.bridgeCounts()
    assert.equal(bridge.stagedRows, 0, '拒绝时连 staging 都不该写')
    assert.equal(bridge.stagedMeta, 0, '拒绝时不该有 committed_at 见证人')
  } finally {
    await env.remove()
  }
})
