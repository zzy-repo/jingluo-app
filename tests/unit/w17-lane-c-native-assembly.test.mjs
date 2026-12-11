// [layer: unit | 依赖: node:sqlite（真 SQLite）+ 内存提取结果（无 IDB）+ 内存 staging | 耗时: <5s]
//
// C 线（1/5）：**原生宿主的装配入口**。
//
// 这条用例守的是「原生能不能跑起来」这件事本身：
//
//   [1] 四态仍在，且**不碰** `IDBFactory` / `localStorage`：旧数据只经一份提取结果进来；
//   [2] 已迁移：第二次调用是 `already-migrated`，不长行；
//   [3] 磁盘不足：`refused`，主库一条都不写，旧数据仍可读（源库保留）；
//   [4] 读回校验不通过：`failed`，主库事务回滚（不是「搬了一半还说成功」）。
//
// 第 [1] 条还包含一条静态断言：这三个文件的源码里不许出现 `IDBFactory` / `localStorage`
// —— 光靠「用例里没传」证明不了装配层不会自己去开 IDB（Web 版就是自己开的）。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

import { installTsResolve } from '../helpers/dom-env.mjs'
import { createNativeEnv, legacyData, NATIVE_FILE_BYTES, NATIVE_FILE_SHA256, S1, S2 } from '../helpers/native-migration-env.mjs'

installTsResolve()

const NATIVE_RUNTIME = 'packages/infrastructure/src/migration/bridge/nativeRuntime.ts'
const MERGED_APPLY = 'packages/infrastructure/src/migration/bridge/mergedApply.ts'
const READ_BACK = 'packages/infrastructure/src/migration/bridge/readBack.ts'

test('[1] 原生装配：不经 IDBFactory / localStorage 完成迁移，四态可判定', async () => {
  const env = await createNativeEnv()
  const runtime = await env.createRuntime()
  const outcome = await env.modules.nativeRuntime.migrateLegacySourceToMain(runtime)

  assert.equal(outcome.status, 'migrated', `结局必须是 migrated：${JSON.stringify(outcome)}`)
  assert.equal(outcome.applied.sessions, 2)
  assert.equal(outcome.applied.messages, 2)
  assert.equal(outcome.applied.messageAttachments, 1)
  assert.equal(outcome.applied.fileObjects, 1)
  assert.equal(outcome.merge.tombstonesChecked, true, '给了 scopeId 就必须真的查过墓碑')
  assert.equal(outcome.merge.sessions.inserted, 2, '两份旧会话都是新插入')
  assert.equal(outcome.readBack.ok, true, `读回校验必须通过：${JSON.stringify(outcome.readBack)}`)

  // 读路径读回来的就是旧库那份（含未知字段、拆表后补回的 blocks / files）
  assert.deepEqual(await env.repo.loadSession('s1'), S1)
  assert.deepEqual(await env.repo.loadSession('s2'), S2)

  // 附件原件逐字节相同
  const bytes = await env.readBack.loadFileBytes('att1')
  assert.deepEqual([...bytes], [...NATIVE_FILE_BYTES])
  assert.equal(await env.checksum.sha256(bytes), NATIVE_FILE_SHA256)

  // 全流程没读过 localStorage / IDBFactory：它们在这个进程里根本不存在。
  assert.equal(typeof globalThis.indexedDB, 'undefined', '原生用例里不该有 indexedDB')
  assert.equal(typeof globalThis.localStorage, 'undefined', 'Node 里没有 localStorage，装配层也不能假设它有')
  // 静态断言只看**代码**（注释里提这些词是解释「为什么不用」，不算引用）。
  const codeOnly = (text) =>
    text
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split('\n')
      .filter((line) => !line.trim().startsWith('//'))
      .join('\n')
  for (const file of [NATIVE_RUNTIME, MERGED_APPLY, READ_BACK]) {
    const code = codeOnly(readFileSync(file, 'utf8'))
    assert.equal(code.includes('IDBFactory'), false, `${file} 的代码不得引用 IDBFactory`)
    assert.equal(code.includes('localStorage'), false, `${file} 的代码不得引用 localStorage`)
    assert.equal(code.includes('indexedDB'), false, `${file} 的代码不得引用 indexedDB`)
  }
})

test('[2] 已迁移：第二次调用是 already-migrated，行数不变', async () => {
  const env = await createNativeEnv()
  const first = await env.modules.nativeRuntime.migrateLegacySourceToMain(await env.createRuntime())
  assert.equal(first.status, 'migrated')
  const before = await env.counts()

  const second = await env.modules.nativeRuntime.migrateLegacySourceToMain(await env.createRuntime())
  assert.equal(second.status, 'already-migrated', `第二次必须是 already-migrated：${JSON.stringify(second)}`)
  assert.equal(second.recovered, false, '正常 noop 不是「恢复」路径')
  assert.deepEqual(await env.counts(), before)
})

test('[3] 磁盘不足：refused，主库一条不写，源数据仍可读', async () => {
  const env = await createNativeEnv({ freeBytes: 1 })
  const outcome = await env.modules.nativeRuntime.migrateLegacySourceToMain(await env.createRuntime())
  assert.equal(outcome.status, 'refused', `结局必须是 refused：${JSON.stringify(outcome)}`)
  assert.equal(outcome.code, 'insufficient-space')
  assert.equal(await env.countOf('sessions'), 0, '拒绝时主库不许有任何写入')
  assert.equal(await env.countOf('messages'), 0)

  // 源侧仍然一条不少（拿不到 IDB 的原生宿主，源就是这份提取结果）
  assert.equal((await env.source.readAll('sessions')).length, 2)
  assert.deepEqual([...(await env.source.readOriginal('att1'))], [...NATIVE_FILE_BYTES])
})

test('[4] 读回校验不通过：failed，且绝不写「迁移完成」', async () => {
  const env = await createNativeEnv()
  // 读回端口「读不出会话」：模拟主库写进去了但读路径坏掉（比如 message_key 分隔符拼错）。
  const brokenReadBack = { ...env.readBack, loadSession: async () => undefined }
  const outcome = await env.modules.nativeRuntime.migrateLegacySourceToMain(
    await env.createRuntime({ readBack: brokenReadBack }),
  )
  assert.equal(outcome.status, 'failed', `结局必须是 failed：${JSON.stringify(outcome)}`)
  assert.equal(outcome.code, 'apply-failed')
  assert.match(outcome.message, /读回校验不通过/)
  // 已提交的写入不回滚（回滚要求「写」与「读回」在同一个事务里，而仓储读路径必须等提交后才完整）；
  // 这里守的是**更关键的那条**：没有完成标记，所以这一轮不算完成，下次启动会重新校验。
  assert.equal(await env.countOf('sessions'), 2, '写入本身是完整的（不是「搬了一半」）')
  const journal = await env.modules.bridge.readBridgeJournal(env.journal)
  assert.equal(journal.kind, 'ok')
  assert.equal(env.modules.bridge.bridgeCompletionStatus(journal.journal).migrated, false)

  // 读回端口仍然坏着：第二次启动**探到记录都在**，但重新读回校验不过 ⇒ 不许补完成标记。
  const stillBroken = await env.modules.nativeRuntime.migrateLegacySourceToMain(
    await env.createRuntime({ readBack: brokenReadBack }),
  )
  assert.notEqual(stillBroken.status, 'already-migrated', `不许盖章：${JSON.stringify(stillBroken)}`)
  const journalAfter = await env.modules.bridge.readBridgeJournal(env.journal)
  assert.equal(
    env.modules.bridge.bridgeCompletionStatus(journalAfter.journal).migrated,
    false,
    '读回校验没过就绝不许写「迁移完成」',
  )

  // 读回端口修好之后：探主库 → 重新读回 → 补标记，且不重复导入。
  const recovered = await env.modules.nativeRuntime.migrateLegacySourceToMain(await env.createRuntime())
  assert.equal(recovered.status, 'already-migrated', JSON.stringify(recovered))
  assert.equal(recovered.recovered, true)
  assert.equal(recovered.journalRepaired, true)
  assert.equal(await env.countOf('sessions'), 2, '恢复路径不长行')
  const sealed = await env.modules.bridge.readBridgeJournal(env.journal)
  assert.equal(env.modules.bridge.bridgeCompletionStatus(sealed.journal).migrated, true)
})

test('[5] 旧数据形状（3 会话）也能整体迁完：断言不是「只搬了第一条」', async () => {
  const env = await createNativeEnv({
    legacy: legacyData({ sessions: [S1, S2, { id: 's3', title: '空白分支', createdAt: 1700000300, updatedAt: 1700000400, messages: [] }] }),
  })
  const outcome = await env.modules.nativeRuntime.migrateLegacySourceToMain(await env.createRuntime())
  assert.equal(outcome.status, 'migrated')
  assert.equal(outcome.applied.sessions, 3)
  assert.deepEqual(
    (await env.repo.loadSessionSummaries()).map((summary) => summary.id).sort(),
    ['s1', 's2', 's3'],
  )
})
