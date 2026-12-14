// [layer: unit | 依赖: node:sqlite + node:crypto | 耗时: <3s]
//
// 旧版升级迁移全链路加速与 60%「正在准备迁移旧版记录」进度可见性验证：
//   1. nativeRuntime.migrate() 消除 planBridgeMigration -> runBridgeMigration 双跑全库导出与二次重哈希；
//   2. 封存流式通道（prepareSealedLegacyUnits）批量 putMetaBatch + readMetaPrefix 单条 SQL 投影 + 首轮导出复用已校验原件摘要（对账期仍真盘重读防篡改）；
//   3. sqliteStaging 多行批量 putRows + 一次性预计算 canonicalJson 消费 + 有界 2 MiB 字节预算游标 iterateRows（兼顾超大单行防 OOM 与 memoryDriver 回退）；
//   4. reconcileStaged 单遍流式提取会话树签名/分支签名/文件 ID，消除 3N 次单键 SQL 与 3 遍全库大 JSON 反序列化（坏数据自动回退逐键诊断）；
//   5. targetApply 跨会话外键拓扑多行批量 INSERT（sessions / messages / message_blocks / message_attachments / session_memory）；
//   6. canonicalStableJson 单遍直出与 canonicalJson(stableValueOf(v)) 全边界逐字节等价；
//   7. migrating（60%→66%）细粒度进度单调插值与 StartupProgress 文案渲染。
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { performance } from 'node:perf_hooks'
import { test } from 'node:test'

import { transformJsx } from '../fixtures/domain06-07/jsx-transform.mjs'
import { installEndpointsGlobals, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'
import { createMemoryDurablePort } from '../helpers/memory-durable-port.mjs'
import { createNodeSqliteDriver } from '../helpers/node-sqlite-driver.mjs'

installTsResolve()
installEndpointsGlobals()

const readRepo = (rel) => readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8')
const sha256HexNode = (bytes) => createHash('sha256').update(bytes).digest('hex')

const bridge = await loadTsModule('packages/infrastructure/src/migration/bridge/index.ts')
const canonicalMod = await loadTsModule('packages/infrastructure/src/migration/canonical.ts')
const schema = await loadTsModule('packages/infrastructure/src/storage/sqlite/dbSchema.ts')
const memoryDriverMod = await loadTsModule('packages/infrastructure/src/storage/sqlite/memoryDriver.ts')
const contentStoreMod = await loadTsModule('packages/infrastructure/src/filesystem/content-store.ts')
const businessStage = await loadTsModule('apps/mobile/src/shell/adapters/legacyIdbBusinessStage.ts')
const startupProgress = await loadTsModule('apps/mobile/src/bootstrap/startupProgress.ts')

const wrapCountingDriver = (driver, simulatedBridgeDelayMs = 0) => {
  const counts = { exec: 0, run: 0, all: 0, get: 0, findRowPayload: 0, stagingInsertRun: 0, targetInsertRun: 0 }
  const delay = () =>
    simulatedBridgeDelayMs > 0 ? new Promise((resolve) => setTimeout(resolve, simulatedBridgeDelayMs)) : Promise.resolve()
  const wrapStmt = (stmt) => ({
    sql: stmt.sql,
    run: async (params) => {
      counts.run += 1
      if (stmt.sql.includes('INSERT OR REPLACE INTO bridge_stg_rows')) counts.stagingInsertRun += 1
      if (
        stmt.sql.includes('INSERT INTO sessions') ||
        stmt.sql.includes('INSERT INTO messages') ||
        stmt.sql.includes('INSERT INTO message_blocks') ||
        stmt.sql.includes('INSERT INTO message_attachments') ||
        stmt.sql.includes('INSERT OR REPLACE INTO session_memory')
      ) {
        counts.targetInsertRun += 1
      }
      await delay()
      return stmt.run(params)
    },
    all: async (params) => {
      counts.all += 1
      await delay()
      return stmt.all(params)
    },
    get: async (params) => {
      counts.get += 1
      if (stmt.sql.includes('SELECT payload FROM bridge_stg_rows WHERE staging_table = ? AND row_key = ?')) {
        counts.findRowPayload += 1
      }
      await delay()
      return stmt.get(params)
    },
  })
  return {
    counts,
    driver: {
      ...driver,
      exec: async (sql) => {
        counts.exec += 1
        await delay()
        return driver.exec(sql)
      },
      prepare: async (sql) => wrapStmt(await driver.prepare(sql)),
      transaction: (work, sched) =>
        driver.transaction(
          (scope) =>
            work({
              exec: async (sql) => {
                counts.exec += 1
                await delay()
                return scope.exec(sql)
              },
              prepare: async (sql) => wrapStmt(await scope.prepare(sql)),
            }),
          sched,
        ),
      close: () => driver.close(),
    },
  }
}

const buildStoryDataset = ({ sessionCount = 120, messagesPerSession = 20 }) => {
  const sessions = []
  const summaries = []
  const memories = []
  for (let s = 0; s < sessionCount; s += 1) {
    const sid = `sess-${String(s).padStart(4, '0')}`
    const messages = []
    let prevId = null
    for (let m = 0; m < messagesPerSession; m += 1) {
      const mid = `m-${m}`
      const nextId = m + 1 < messagesPerSession ? `m-${m + 1}` : null
      if (m % 2 === 0) {
        messages.push({
          id: mid,
          role: 'user',
          content: `第 ${s} 卷第 ${m} 章剧情推进设定：角色在雾港码头检视旧航图与潮汐怀表。`,
          createdAt: 1_700_000_000_000 + s * 1000 + m,
          parentId: prevId,
          selectedChildId: nextId,
        })
      } else {
        messages.push({
          id: mid,
          role: 'assistant',
          status: 'done',
          createdAt: 1_700_000_000_000 + s * 1000 + m,
          parentId: prevId,
          selectedChildId: nextId,
          blocks: [
            { type: 'thinking', text: `推演第 ${s}-${m} 幕人物动机、伏笔回收与场景光影细节……` },
            { type: 'text', text: `海雾漫过青石阶梯，怀表内侧镌刻的坐标在煤油灯下显出暗红色的轮廓（节 ${s}-${m}）。` },
          ],
        })
      }
      prevId = mid
    }
    const branchOf = s > 0 && s % 10 === 0 ? { sessionId: `sess-${String(s - 1).padStart(4, '0')}`, messageId: 'm-3' } : null
    sessions.push({
      id: sid,
      title: `长篇剧本卷 ${s}`,
      createdAt: 1_700_000_000_000 + s * 1000,
      updatedAt: 1_700_000_000_500 + s * 1000,
      rootMessageId: 'm-0',
      ...(branchOf ? { branchOf } : {}),
      messages,
    })
    summaries.push({
      id: sid,
      title: `长篇剧本卷 ${s}`,
      createdAt: 1_700_000_000_000 + s * 1000,
      updatedAt: 1_700_000_000_500 + s * 1000,
      ...(branchOf ? { branchOf } : {}),
    })
    memories.push(
      {
        id: `${sid}:story-memory:protagonist`,
        sessionId: sid,
        key: 'story-memory:protagonist',
        content: `主角持有潮汐怀表（卷 ${s}）`,
        updatedAtMs: 1_700_000_000_600 + s,
      },
      {
        id: `${sid}:story-memory:world`,
        sessionId: sid,
        key: 'story-memory:world',
        content: `雾港潮汐每十二时辰逆转一次（卷 ${s}）`,
        updatedAtMs: 1_700_000_000_700 + s,
      },
    )
  }
  return { sessions, summaries, memories }
}

test('1. nativeRuntime.migrate 仅执行 1 次快照导出（消除 plan+run 双倍导出）且全链路批量 SQL 大幅削减跨桥往返', async (t) => {
  const rawDriver = createNodeSqliteDriver()
  t.after(() => rawDriver.close())
  await schema.applySqliteSchema(rawDriver, { now: () => 1_700_100_000_000 })

  const { sessions, summaries, memories } = buildStoryDataset({ sessionCount: 120, messagesPerSession: 20 })
  // 120 会话 × 20 消息 = 2,400 条消息、2,400 个块、240 条故事记忆
  let sessionReadAllCalls = 0
  const storesData = {
    sessions,
    sessionSummaries: summaries,
    files: [],
    appAssets: [],
    attachments: [],
    attachmentTexts: [],
    sessionMemory: memories,
  }

  const source = {
    version: async () => 15,
    storeNames: async () => Object.keys(storesData),
    readAll: async (name) => {
      if (name === 'sessions') sessionReadAllCalls += 1
      return storesData[name] ?? []
    },
    readOriginal: async () => undefined,
    close: async () => undefined,
  }
  const settings = {
    readAll: async () => ({
      'chat-demo:locale': 'zh-CN',
      'chat-demo:reading-font-size': 'large',
    }),
  }

  const { driver, counts } = wrapCountingDriver(rawDriver, 0)
  const progressEvents = []
  const started = performance.now()
  const runtime = await bridge.createSqliteNativeBridgeRuntime({
    driver,
    source,
    settings,
    freeBytes: async () => 512 * 1024 * 1024,
    scopeId: 'perf-bench-scope',
    checksum: { sha256: async (bytes) => sha256HexNode(bytes) },
    onTargetProgress: (event) => progressEvents.push(event),
  })
  const outcome = await bridge.migrateLegacySourceToMain(runtime)
  const elapsedMs = performance.now() - started

  assert.equal(outcome.status, 'migrated', JSON.stringify(outcome))
  assert.equal(outcome.applied.sessions, 120)
  assert.equal(outcome.applied.messages, 2400)
  assert.equal(outcome.applied.blocks, 2400)
  assert.equal(outcome.applied.memoryRows, 240)
  assert.equal(outcome.readBack.ok, true)

  // 验证 1：消除双跑 exportLegacySnapshot —— sessions 只读 1 次（优化前 plan + run 读 2 次）
  assert.equal(sessionReadAllCalls, 1, `sessions 应当只导出读取 1 次，实际 ${sessionReadAllCalls} 次`)

  // 验证 2：reconcileStaged 单遍流式提取 —— 对账期零次单键 SELECT payload ... WHERE row_key = ?（优化前 3×120 + 120 = 480 次）
  assert.equal(counts.findRowPayload, 0, `对账期不应再发起逐行 findRow 点查，实际 ${counts.findRowPayload} 次`)

  // 验证 3：sqliteStaging.putRows 多行批量插入 —— 480+ 行暂存仅需个位数批次 SQL（优化前 480+ 次）
  assert.ok(counts.stagingInsertRun <= 12, `staging 行写入 SQL 次数应 <= 12，实际 ${counts.stagingInsertRun}`)

  // 验证 4：targetApply 跨会话拓扑批量插入 —— 120 会话 + 2,400 消息 + 2,400 块 + 240 记忆（共 5,160 行）
  // 优化前需 5,160 次独立 INSERT，优化后 <= 200 次（削减 > 96%）
  assert.ok(counts.targetInsertRun <= 200, `主库批量 INSERT 次数应 <= 200（原 5,160 次），实际 ${counts.targetInsertRun}`)

  // 验证 5：migrating 阶段（60%→66%）细粒度进度单调推进，不再死卡在 0.60
  const migratingEvents = progressEvents.filter((e) => e.phase === 'migrating')
  assert.ok(migratingEvents.length >= 10, `migrating 阶段应持续发出细粒度进度事件，实际 ${migratingEvents.length} 条`)
  let snap = startupProgress.advanceStartupProgress(startupProgress.initialStartupProgress, { phase: 'migrating' })
  assert.equal(snap.position, 0.6)
  for (const ev of migratingEvents) {
    const next = startupProgress.advanceStartupProgress(snap, ev)
    assert.ok(next.position >= snap.position, `进度条位置必须单调不退：${snap.position} -> ${next.position}`)
    snap = next
  }
  assert.ok(snap.position > 0.64 && snap.position <= 0.66, `migrating 结束时进度条应推进至 ~0.66，实际 ${snap.position}`)
  assert.ok(elapsedMs < 5000, `120 会话/2400 消息端到端迁移+全量对账+7 项读回耗时异常: ${elapsedMs.toFixed(1)}ms`)
})

test('2. 封存流式通道（prepareSealedLegacyUnits）批量读写元数据、首轮导出免重读大附件，且对账阶段仍拦截磁盘篡改', async (t) => {
  const tempDriver = createNodeSqliteDriver()
  const mainDriver = createNodeSqliteDriver()
  t.after(() => {
    tempDriver.close()
    mainDriver.close()
  })
  await schema.applySqliteSchema(mainDriver, { now: () => 1_700_200_000_000 })
  const { driver: countedTempDriver, counts: tempCounts } = wrapCountingDriver(tempDriver, 0)
  const tempStaging = await bridge.createSqliteStaging(countedTempDriver)

  const basePort = createMemoryDurablePort().port
  let stagedHashFileCalls = 0
  let casHashFileCalls = 0
  const files = {
    ...basePort,
    async hashFile(path) {
      if (path.startsWith('legacy-import/')) stagedHashFileCalls += 1
      else casHashFileCalls += 1
      const bytes = await basePort.readBytes(path)
      return { byteLength: bytes.byteLength, sha256: sha256HexNode(bytes) }
    },
    async openNewWriter(path) {
      const chunks = []
      return {
        async write(b) { chunks.push(b) },
        async close() { await basePort.writeBytes(path, Buffer.concat(chunks)) },
        async discard() { await basePort.remove(path).catch(() => undefined) },
      }
    },
  }

  const packet = (unit, data) => {
    const encoded = Buffer.from(unit === 'blob' ? data : JSON.stringify(data))
    return [{ unit, part: 0, end: true, data: encoded.toString('base64') }]
  }

  const storeNames = ['sessions', 'sessionSummaries', 'files', 'appAssets']
  const blobPayload = Buffer.alloc(256 * 1024, 0x5a)
  const units = [
    packet('database', { dbName: 'chat-demo', version: 15, storeNames }),
    packet('setting', { key: 'chat-demo:theme-preference', value: 'dark' }),
    packet('store', { name: 'sessions', keyPath: 'id' }),
  ]
  for (let i = 0; i < 180; i += 1) {
    units.push(
      packet('row', {
        name: 'sessions',
        row: {
          id: `s-${i}`,
          title: `会话 ${i}`,
          createdAt: 100 + i,
          updatedAt: 200 + i,
          rootMessageId: 'u1',
          messages: [{ id: 'u1', role: 'user', content: '附件测试', createdAt: 101 + i, ...(i === 0 ? { files: [{ id: 'f-1', name: 'doc.bin', size: blobPayload.length, mimeType: 'application/octet-stream' }] } : {}) }],
        },
      }),
    )
  }
  units.push(packet('store', { name: 'sessionSummaries', keyPath: 'id' }))
  for (let i = 0; i < 180; i += 1) {
    units.push(packet('row', { name: 'sessionSummaries', row: { id: `s-${i}`, title: `会话 ${i}`, createdAt: 100 + i, updatedAt: 200 + i } }))
  }
  units.push(packet('store', { name: 'files', keyPath: 'id' }))
  units.push(packet('row', { name: 'files', row: { id: 'f-1' } }))
  units.push(packet('blob-meta', { name: 'files', key: 'f-1', field: 'blob', mime: 'application/octet-stream', bytes: blobPayload.length }))
  units.push(packet('blob', blobPayload))
  units.push(packet('store', { name: 'appAssets', keyPath: 'key' }))

  const frames = units.flat().map((u, seq) => JSON.stringify({ kind: 'legacy-idb-stage-v1', ok: true, seq, units: [u] }))
  const fullWire = frames.join('')
  const attempt = '11111111-2222-3333-4444-555555555555'
  const wireHash = createHash('sha256')

  const prepared = await businessStage.prepareSealedLegacyUnits(
    {
      files,
      staging: tempStaging,
      attempt,
      source: { dbName: 'chat-demo', origin: 'https://localhost', locationId: 'app-webview-default' },
      digest: { update: (f) => wireHash.update(f), finish: () => wireHash.digest('hex') },
      native: {
        async open() {
          return JSON.stringify({
            ok: true,
            stageHandle: attempt,
            stageDigest: sha256HexNode(Buffer.from(fullWire)),
            batches: frames.length,
            bytes: Buffer.byteLength(fullWire),
            stageProtocol: 'units-v1',
            messages: [],
          })
        },
        async pull(_, seq) { return frames[seq] },
        async release() { return true },
      },
    },
    { sha256: async (b) => sha256HexNode(b) },
  )

  // 360+ 个流式单元：批量 putMetaBatch + 单条 readMetaPrefix，不再发 360 次 INSERT + 360 次 SELECT
  assert.equal(stagedHashFileCalls, 1, 'stageLegacyOriginalPaths 落盘校验调用 1 次暂存原件 hashFile')
  assert.ok(tempCounts.run <= 8, `360+ 个单元批量写入 meta 仅需 <= 8 次 run，实际 ${tempCounts.run}`)
  assert.equal(tempCounts.get, 1, `读取封存单元应走 1 次 readMeta(manifest) + 1 次 readMetaPrefix(all)，单键 get 仅 1 次，实际 ${tempCounts.get}`)

  const cas = contentStoreMod.createContentAddressedStore({
    files,
    now: () => 1_700_200_000_000,
    hash: async (b) => sha256HexNode(b),
  })
  const contentBinding = { store: cas, scopeId: 'sealed-speed-scope' }
  const runtime = await bridge.createSqliteNativeBridgeRuntime({
    driver: mainDriver,
    source: prepared.source,
    settings: prepared.settings,
    freeBytes: async () => 512 * 1024 * 1024,
    scopeId: contentBinding.scopeId,
    objects: contentBinding,
    stagedObjects: { ...contentBinding, logicalPathOf: prepared.logicalPathOf },
    checksum: { sha256: async (b) => sha256HexNode(b) },
  })
  const migrated = await runtime.migrate()
  assert.equal(migrated.status, 'migrated', JSON.stringify(migrated))
  // 暂存原件在首轮导出直接复用刚落盘验证过的摘要（0 次额外 hashFile）+ 消除二次导出（0 次），reconcileStaged 对账期执行 1 次真盘重读校验 => 累计 2 次（优化前 4 次）
  assert.equal(stagedHashFileCalls, 2, `暂存原件磁盘 hashFile 次数应从 4 次降至 2 次（落盘校验 + 对账真盘复核），实际 ${stagedHashFileCalls}`)
  assert.ok(casHashFileCalls >= 1, '目标内容仓入仓与读回校验照常执行不削弱')

  // 安全红线：若在 prepareSealedLegacyUnits 之后、迁移提交之前磁盘上的暂存原件字节被篡改，对账期真盘重读必须 100% 检出并失败关闭！
  const tamperMainDriver = createNodeSqliteDriver()
  t.after(() => tamperMainDriver.close())
  await schema.applySqliteSchema(tamperMainDriver, { now: () => 1_700_200_000_000 })
  const wireHash2 = createHash('sha256')
  const attempt2 = '22222222-3333-4444-5555-666666666666'
  const prepared2 = await businessStage.prepareSealedLegacyUnits(
    {
      files,
      staging: tempStaging,
      attempt: attempt2,
      source: { dbName: 'chat-demo', origin: 'https://localhost', locationId: 'app-webview-default' },
      digest: { update: (f) => wireHash2.update(f), finish: () => wireHash2.digest('hex') },
      native: {
        async open() {
          return JSON.stringify({
            ok: true,
            stageHandle: attempt2,
            stageDigest: sha256HexNode(Buffer.from(fullWire)),
            batches: frames.length,
            bytes: Buffer.byteLength(fullWire),
            stageProtocol: 'units-v1',
            messages: [],
          })
        },
        async pull(_, seq) { return frames[seq] },
        async release() { return true },
      },
    },
    { sha256: async (b) => sha256HexNode(b) },
  )
  const sealedPath = await prepared2.logicalPathOf('f-1')
  const corruptedBytes = Buffer.alloc(blobPayload.length, 0xee)
  await basePort.writeBytes(sealedPath, corruptedBytes)

  const tamperRuntime = await bridge.createSqliteNativeBridgeRuntime({
    driver: tamperMainDriver,
    source: prepared2.source,
    settings: prepared2.settings,
    freeBytes: async () => 512 * 1024 * 1024,
    scopeId: contentBinding.scopeId,
    objects: contentBinding,
    stagedObjects: { ...contentBinding, logicalPathOf: prepared2.logicalPathOf },
    checksum: { sha256: async (b) => sha256HexNode(b) },
  })
  const tamperedOutcome = await tamperRuntime.migrate()
  assert.equal(tamperedOutcome.status, 'failed')
  assert.equal(tamperedOutcome.code, 'reconcile-failed')
})

test('3. sqliteStaging 有界字节预算游标与 memoryDriver 回退：多条 3 MiB 超大行不并批撑爆内存，memoryDriver 读写完全兼容', async (t) => {
  // 1) 真 SQLite 下验证 > 2 MiB 的大行在 iterateRows 中每次独立拉取 1 行（不把多条大行塞进同一条 SELECT IN）
  const rawDriver = createNodeSqliteDriver()
  t.after(() => rawDriver.close())
  const observedPayloadBatchSizes = []
  const hookedDriver = {
    ...rawDriver,
    prepare: async (sql) => {
      const stmt = await rawDriver.prepare(sql)
      return {
        ...stmt,
        all: async (params) => {
          if (sql.includes('SELECT row_key, payload FROM bridge_stg_rows WHERE staging_table = ? AND row_key IN')) {
            observedPayloadBatchSizes.push((params?.length ?? 1) - 1)
          }
          return stmt.all(params)
        },
      }
    },
  }
  const staging = await bridge.createSqliteStaging(hookedDriver)
  const bigBody = '鲸'.repeat(1024 * 1024) // ~3 MiB UTF-8
  await staging.transaction(async (tx) => {
    await tx.putRows('sessions', [
      { id: 'big-1', body: bigBody },
      { id: 'big-2', body: bigBody },
      { id: 'small-1', body: 'a' },
      { id: 'small-2', body: 'b' },
      { id: 'small-3', body: 'c' },
    ])
  })
  const seenIds = []
  for await (const row of staging.iterateRows('sessions')) {
    seenIds.push(row.id)
  }
  assert.deepEqual(seenIds, ['big-1', 'big-2', 'small-1', 'small-2', 'small-3'])
  // big-1 (~3 MiB) 单独 1 行一批，big-2 (~3 MiB) 单独 1 行一批，small-1..3 合为 3 行一批
  assert.deepEqual(observedPayloadBatchSizes, [1, 1, 3])

  // 2) memoryDriver（不支持多组 VALUES 与 length(payload) 函数）透明回退验证
  const memDriver = memoryDriverMod.createMemorySqliteDriver()
  t.after(() => memDriver.close())
  await schema.applySqliteSchema(memDriver, { now: () => 100 })
  const memStaging = await bridge.createSqliteStaging(memDriver)
  await memStaging.transaction(async (tx) => {
    await tx.putRows('sessions', [
      { id: 's1', title: '内存驱动回退 1', createdAt: 10, updatedAt: 20, messages: [{ id: 'm1', role: 'user', content: 'hi', createdAt: 11 }] },
      { id: 's2', title: '内存驱动回退 2', createdAt: 30, updatedAt: 40, messages: [{ id: 'm2', role: 'assistant', status: 'done', createdAt: 31, blocks: [{ type: 'text', text: 'ok' }, { type: 'thinking', text: 't' }] }] },
    ])
    await tx.putMetaBatch([
      ['legacy-unit/a/1', '{"kind":"setting"}'],
      ['legacy-unit/a/2', '{"kind":"row"}'],
      ['other/key', 'ignored'],
    ])
  })
  const prefixMap = await memStaging.readMetaPrefix('legacy-unit/a/')
  assert.equal(prefixMap.size, 2)
  const memIterated = []
  for await (const r of memStaging.iterateRows('sessions')) memIterated.push(r.id)
  assert.deepEqual(memIterated, ['s1', 's2'])
  const appliedOnMem = await bridge.applyStagedToTarget({
    driver: memDriver,
    staging: memStaging,
    checksum: { sha256: async (b) => sha256HexNode(b) },
    now: () => 100,
  })
  assert.equal(appliedOnMem.sessions, 2)
  assert.equal(appliedOnMem.messages, 2)
  assert.equal(appliedOnMem.blocks, 2)
})

test('4. canonicalStableJson 与 canonicalJson(stableValueOf(v)) 全边界逐字节恒等，且 StartupProgress 正确渲染 migrating 细粒度文案', () => {
  const samples = [
    undefined,
    null,
    true,
    false,
    0,
    -0,
    42,
    -3.14159,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    '',
    '鲸落\u001f"引号"\n换行',
    [1, undefined, () => {}, Symbol('s'), null, 'ok', { b: 2, a: 1, skip: undefined }],
    {
      z: 'last',
      a: 'first',
      undef: undefined,
      fn: () => 'ignored',
      sym: Symbol('ignored'),
      date: new Date('2026-12-12T00:00:00.000Z'),
      customToJson: { toJSON: (key) => ({ fromKey: key, ok: true, drop: undefined }) },
      nested: { d: [undefined, { y: 1, x: 2 }], c: -0 },
    },
  ]
  for (const sample of samples) {
    const legacyOut = canonicalMod.canonicalJson(bridge.stableValueOf(sample))
    const fastOut = bridge.canonicalStableJson(sample)
    assert.equal(fastOut, legacyOut)
  }
  const circular = { name: 'loop' }
  circular.self = circular
  assert.throws(() => bridge.canonicalStableJson(circular), TypeError)

  // StartupProgress migrating 阶段静态文案向后兼容 + 细粒度计数渲染验证
  const source = readRepo('apps/mobile/src/presentation/rescue/StartupProgress.tsx')
  const compiled = stripTypeScriptTypes(
    transformJsx(source.replace(/^import [^\r\n]+\r?\n/gm, '').replace('export const StartupProgress', 'const StartupProgress')).replace(/^.*\n/, ''),
  )
  const jsx = (type, props) => ({ type, props })
  const render = new Function(
    'scope',
    `with (scope) { ${compiled}; return StartupProgress }`,
  )({
    __jsx: jsx,
    __jsxs: jsx,
    View: 'View',
    Text: 'Text',
    StyleSheet: { create: (s) => s },
    startupProgressRatio: startupProgress.startupProgressRatio,
  })
  const plainMigrating = startupProgress.advanceStartupProgress(startupProgress.initialStartupProgress, {
    phase: 'migrating',
  })
  const [, plainLabel] = render({ snapshot: plainMigrating, reducedMotion: true }).props.children
  assert.equal(plainLabel.props.children, '正在准备迁移旧版记录')

  const detailedMigrating = startupProgress.advanceStartupProgress(plainMigrating, {
    phase: 'migrating',
    processedItems: 9,
    totalItems: 18,
  })
  const [, detailedLabel] = render({ snapshot: detailedMigrating, reducedMotion: true }).props.children
  assert.equal(detailedLabel.props.children, '正在准备迁移旧版记录（已整理 9 / 18 项）')
  assert.ok(detailedMigrating.position > 0.62 && detailedMigrating.position < 0.64)
})

test('5. 仅提供 hashOriginal 但未传 stagedObjects 的流式备份源，仍将原件写入 staging 且通过 CAS 迁移与读回校验', async (t) => {
  const mainDriver = createNodeSqliteDriver()
  t.after(() => mainDriver.close())
  await schema.applySqliteSchema(mainDriver, { now: () => 1000 })

  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4])
  const pngSha = sha256HexNode(pngBytes)
  const fileId = 'att-stream-1'
  const sessionRow = {
    id: 'sess-stream-1',
    title: '流式自动备份恢复',
    createdAt: 1000,
    updatedAt: 2000,
    rootMessageId: 'u-1',
    messages: [
      {
        id: 'u-1',
        role: 'user',
        content: 'pic',
        createdAt: 1000,
        parentId: null,
        selectedChildId: 'a-1',
        files: [{ id: fileId, fileName: 'pic.png', mimeType: 'image/png', size: pngBytes.byteLength }],
      },
      {
        id: 'a-1',
        role: 'assistant',
        createdAt: 1100,
        parentId: 'u-1',
        model: null,
        thinking: false,
        search: false,
        prefix: false,
        status: 'done',
        blocks: [{ type: 'text', text: 'ok' }],
      },
    ],
  }
  const source = {
    version: async () => 15,
    storeNames: async () => ['sessions', 'sessionSummaries', 'files'],
    readAll: async (table) => {
      if (table === 'sessions') return [sessionRow]
      if (table === 'sessionSummaries') return [{ id: sessionRow.id, title: sessionRow.title, createdAt: 1000, updatedAt: 2000, fileIds: [fileId] }]
      if (table === 'files') return [{ id: fileId }]
      return []
    },
    readOriginal: async (id) => (id === fileId ? pngBytes : undefined),
    hashOriginal: async (id) => (id === fileId ? { sha256: pngSha, byteLength: pngBytes.byteLength } : undefined),
    close: async () => {},
  }

  const durableFiles = createMemoryDurablePort().port
  const contentStore = contentStoreMod.createContentAddressedStore({
    files: durableFiles,
    now: () => 1000,
    hash: async (b) => sha256HexNode(b),
  })
  const runtime = await bridge.createSqliteNativeBridgeRuntime({
    driver: mainDriver,
    source,
    settings: { readAll: async () => ({}) },
    freeBytes: async () => 512 * 1024 * 1024,
    scopeId: 'device-scope',
    objects: { store: contentStore, scopeId: 'device-scope' },
    checksum: { sha256: async (b) => sha256HexNode(b) },
    tombstones: false,
  })
  const outcome = await runtime.migrate()
  assert.equal(outcome.status, 'migrated', outcome.status === 'migrated' ? '' : outcome.message)
  assert.equal(outcome.applied.fileObjects, 1)
  assert.equal(outcome.readBack.ok, true)
})
