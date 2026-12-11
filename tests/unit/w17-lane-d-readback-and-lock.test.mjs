// [layer: unit | 依赖: node:sqlite（真库文件 jingluo-main.db）+ D 线真端口 | 耗时: <15s]
//
// D 线（3/3）：**读回校验失败 ⇒ 绝不写完成标记** + journal 存储的原子性 + 跨进程租约。
//
//   [8] 正文被改（读回内容与旧库不一致）⇒ `failed`，journal 里**没有** succeeded；
//       主库那几行确实已经写入（诚实记录：本轮不回滚），但下一次仍判「没迁完」，不会假完成。
//   [9] 原件哈希对不上（字节被换）⇒ 同上：`readback-original-sha256` 失败，不写完成标记。
//  [10] journal 存储本身：整份覆盖（永远一行）、读不到返回 undefined、列被改坏必须抛。
//  [11] 跨进程租约：同一个库文件上两个连接抢同一把锁，只有一个进去；释放后可接手；租约过期可接手。
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'

import { installTsResolve } from '../helpers/dom-env.mjs'
import { createNodeSqliteDriver } from '../helpers/node-sqlite-driver.mjs'
import { ATT_BYTES, ATT_ID, createBridgeEnv, until, untilAcquire } from '../helpers/sqlite-bridge-host-env.mjs'

installTsResolve()

test('[8] 读回正文与旧库不一致：failed，且绝不写完成标记', async () => {
  const env = await createBridgeEnv({ seedMain: true })
  try {
    // 只在**读回**时把 a-m2 的正文换掉：合并判定、写入都正常，只有读回校验会炸。
    const tamperedReadBack = {
      ...env.ports.readBack,
      loadSession: async (id) => {
        const session = await env.ports.readBack.loadSession(id)
        if (session === undefined || id !== 'old-a') {
          return session
        }
        return {
          ...session,
          messages: session.messages.map((message) =>
            message.id === 'a-m2'
              ? { ...message, blocks: [{ type: 'text', text: '被换过的回答（读回校验必须抓住）' }] }
              : message,
          ),
        }
      },
    }

    const outcome = await env.migrate({ readBack: tamperedReadBack })
    assert.equal(outcome.status, 'failed', JSON.stringify(outcome, null, 2))
    assert.equal(outcome.code, 'apply-failed')
    assert.equal((await env.journalOf()).status.migrated, false, '读回失败 ⇒ journal 里不许出现 succeeded')

    const bridge = await env.bridgeCounts()
    assert.ok(bridge.stagedMeta >= 1, 'staging 见证人在（这一轮确实走到了搬运）')

    // 诚实记录本仓现状（已写进报告的待决项）：搬运事务已提交，本轮**不回滚**这些行。
    assert.equal(await env.countOf('sessions'), 4, '主库行已提交（读回失败不回滚）；关键是没写完成标记')

    // 再跑一次（读回仍坏）：仍然 failed，仍然没有完成标记 —— 不会「坏着算迁完」。
    const again = await env.migrate({ readBack: tamperedReadBack })
    assert.equal(again.status, 'failed', JSON.stringify(again, null, 2))
    assert.equal((await env.journalOf()).status.migrated, false)

    // 读回恢复正常后再跑：前面两轮其实已经把主库那几行写进去了（只是不敢写完成标记），
    // 所以这一轮走的是「先探主库 + 读回」的恢复路径 —— already-migrated + 补标记，不重复搬运。
    const healthy = await env.migrate()
    assert.equal(healthy.status, 'already-migrated', JSON.stringify(healthy, null, 2))
    assert.equal(healthy.recovered, true)
    assert.equal(healthy.journalRepaired, true, '读回恢复正常后必须把完成标记补上')
    assert.equal((await env.journalOf()).status.migrated, true)
  } finally {
    await env.remove()
  }
})

test('[9] 原件字节被换（sha256 对不上）：failed，且绝不写完成标记', async () => {
  const env = await createBridgeEnv({ seedMain: true })
  try {
    const switchedBytes = new Uint8Array(ATT_BYTES.byteLength).fill(0x41)
    const tamperedReadBack = {
      ...env.ports.readBack,
      loadFileBytes: async (id) => (id === ATT_ID ? switchedBytes : await env.ports.readBack.loadFileBytes(id)),
    }

    const outcome = await env.migrate({ readBack: tamperedReadBack })
    assert.equal(outcome.status, 'failed', JSON.stringify(outcome, null, 2))
    assert.equal(outcome.code, 'apply-failed')
    assert.match(outcome.message, /读回|sha256|附件/i, `错误信息要指出是哪类校验失败：${outcome.message}`)
    assert.equal((await env.journalOf()).status.migrated, false, '原件摘要对不上 ⇒ 不许写完成标记')

    // 恢复真读回后再跑：走恢复路径，探主库 + 读回通过后补标记。
    const healthy = await env.migrate()
    assert.equal(healthy.status, 'already-migrated', JSON.stringify(healthy, null, 2))
    assert.equal(healthy.recovered, true, '必须重新读回校验通过才允许判已迁移')
    assert.equal((await env.journalOf()).status.migrated, true)
  } finally {
    await env.remove()
  }
})

test('[10] journal 存储：整份覆盖（永远一行）、缺失返回 undefined、文本列被改坏必须抛', async () => {
  const env = await createBridgeEnv()
  try {
    const store = env.ports.journalStore
    assert.equal(await store.read('bridge-journal'), undefined, '没有记录时必须返回 undefined（不是空串）')

    await store.write('bridge-journal', '{"entries":[]}\n')
    assert.equal(await store.read('bridge-journal'), '{"entries":[]}\n')
    assert.equal((await env.bridgeCounts()).journalRows, 1)

    // 整份覆盖：写第二遍仍然是一行，内容逐字节换成新的（不是追加、不是两行）。
    await store.write('bridge-journal', '{"entries":[{"attemptId":"x"}]}')
    assert.equal(await store.read('bridge-journal'), '{"entries":[{"attemptId":"x"}]}')
    assert.equal((await env.bridgeCounts()).journalRows, 1, 'journal 是整份覆盖，永远只有一行')

    await assert.rejects(() => store.write('', 'x'), /键不能为空/)

    // 列被外部改坏（不是 TEXT）：必须抛，不许把损坏伪装成合法文本返回。
    await env.driver.exec(`UPDATE bridge_journal SET text = X'00ff' WHERE key = 'bridge-journal'`)
    await assert.rejects(() => store.read('bridge-journal'), /不是 TEXT|损坏/)
  } finally {
    await env.remove()
  }
})

test('[11] 跨进程租约：两个连接抢同一把锁只进一个，释放/过期后可接手', async () => {
  const env = await createBridgeEnv()
  const second = createNodeSqliteDriver(new DatabaseSync(env.dbPath))
  try {
    await second.exec('PRAGMA busy_timeout = 2000')
    const bridge = env.modules.bridge

    const lockA = bridge.createSqliteLeaseLock({ driver: env.driver, owner: 'proc-a', waitMs: 0 })
    const releaseA = await lockA.acquire()
    assert.equal((await env.bridgeCounts()).lockRows, 1, '抢到之后锁行必须在库里（跨进程可见）')

    // 另一个连接（= 另一个进程）抢：必须被挡住。
    const lockB = bridge.createSqliteLeaseLock({ driver: second, owner: 'proc-b', waitMs: 0 })
    await assert.rejects(() => lockB.acquire(), /另一个实例正在进行迁移/)

    // 释放（合同是同步 release：删除是 fire-and-forget）后，另一个进程应当能接手。
    releaseA()
    const lockC = bridge.createSqliteLeaseLock({ driver: second, owner: 'proc-c', waitMs: 2000, pollMs: 25 })
    const releaseC = await lockC.acquire()
    releaseC()
    assert.equal(await until(async () => (await env.bridgeCounts()).lockRows === 0, { timeoutMs: 3000 }), true,
      '释放后锁行必须被删掉（fire-and-forget 的删除要真的落盘）')

    // 租约过期：模拟「持有者被 kill、没来得及释放」。
    const lockD = bridge.createSqliteLeaseLock({ driver: env.driver, owner: 'proc-d', leaseMs: 60, waitMs: 0 })
    await lockD.acquire()
    const lockE = bridge.createSqliteLeaseLock({ driver: second, owner: 'proc-e', leaseMs: 60, waitMs: 0 })
    await assert.rejects(() => lockE.acquire(), /另一个实例正在进行迁移/, '租约没过期时不许抢')
    // 租约到期后必须能接手（等终态，不靠固定 sleep）。
    const releaseE = await untilAcquire(lockE, { timeoutMs: 3000 })
    releaseE()

    // 合成端口（进程内队列 + 跨进程租约）：同进程两个调用方是排队，不是互相抛错。
    const composed = bridge.createSqliteMigrationLock({ driver: env.driver, owner: 'proc-f', waitMs: 1000, pollMs: 20 })
    const releaseFirst = await composed.acquire()
    const pending = composed.acquire()
    releaseFirst()
    const releaseSecond = await pending
    releaseSecond()

    // 抢不到时 migrate 必须整体失败（不许「拿不到锁也硬跑」）。
    const held = bridge.createSqliteLeaseLock({ driver: second, owner: 'proc-g', leaseMs: 5000, waitMs: 0 })
    await held.acquire()
    const blocked = bridge.createSqliteMigrationLock({ driver: env.driver, owner: 'proc-h', waitMs: 0 })
    await assert.rejects(() => env.migrate({ lock: blocked }), /另一个实例正在进行迁移/)
    assert.equal(await env.countOf('sessions'), 0, '没抢到锁 ⇒ 主库一条都不许写')
  } finally {
    await second.close()
    await env.remove()
  }
})
