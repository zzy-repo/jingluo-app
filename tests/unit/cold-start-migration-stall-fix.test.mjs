// [layer: unit | 依赖: node:sqlite + 内存宿主替身 | 耗时: <2s]
//
// 冷启动重复等待近 1 分钟（停在 60%「正在准备迁移旧版记录」）根治回归测试：
//   1. Staged 流式兜底可用时，首轮一次性内存快读预算从 60s（原生 58s）收紧至 8s（原生 6s），
//      超时即切入带实时进度的 Staged 通道，且未接 Staged 时保持 60s 默认预算不变；
//   2. 已激活隔离恢复工作区（previouslySelected === true）时，冷启动 reprobePrimary 启用同版本指数退避
//      （30min → 2h → 8h → 24h）与有界探测超时（快读 5s / Staged 6s），避免用户每次杀后台重开都被阻塞近 1 分钟；
//      应用版本升级（buildId 变更）或冷却到期后立即重探，恢复成功后无损合并隔离记录并清除退避锁；
//   3. 本地旧版自动备份恢复（createNativeLegacyBackupRestore）完整透传 onTargetPhase / onTargetProgress
//      细粒度进度，并对确定性损坏/会话数不匹配备份记录 6 小时同版本冷却退避（新备份或版本升级自动放行）。
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

import { installEndpointsGlobals, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'
import { createMemoryDurablePort } from '../helpers/memory-durable-port.mjs'
import { createNodeSqliteDriver } from '../helpers/node-sqlite-driver.mjs'

installTsResolve()
installEndpointsGlobals()

const readRepo = (rel) => readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8')
const sha256HexNode = (bytes) => createHash('sha256').update(bytes).digest('hex')

const readOnly = await loadTsModule('apps/mobile/src/shell/adapters/legacyIdbReadOnly.ts')
const wiring = await loadTsModule('apps/mobile/src/shell/adapters/legacyIdbReadOnlyWiring.ts')
const bootProbe = await loadTsModule('apps/mobile/src/shell/adapters/legacyReadBootProbe.ts')
const startupAudit = await loadTsModule('apps/mobile/src/shell/adapters/legacyIdbStartupAudit.ts')
const recovery = await loadTsModule('apps/mobile/src/shell/adapters/recoveryWorkspace.ts')
const backupRestoreModule = await loadTsModule('apps/mobile/src/shell/adapters/legacyBackupRestoreNative.ts')

const CERT = 'c'.repeat(64)
const PKG = 'com.example.deepseekchat'
const ORIGIN = 'https://localhost'

const makeFoundEvidence = (totalBytes = 512 * 1024) => ({
  available: true,
  reportsScanLimits: true,
  packageName: PKG,
  certSha256: CERT,
  firstInstallTimeMs: 1_700_000_000_000,
  lastUpdateTimeMs: 1_700_500_000_000,
  appWebviewExists: true,
  appWebviewLastModifiedMs: 1_700_100_000_000,
  locations: readOnly.LEGACY_IDB_KNOWN_LOCATION_IDS.map((id) => {
    const active = id === 'app-webview-default'
    return {
      locationId: id,
      insideOwnDataDir: true,
      inspected: true,
      truncated: false,
      exists: active,
      isDirectory: active,
      readable: active,
      idbDirs: active ? [{ name: 'https_localhost_0.indexeddb.leveldb', leveldbFiles: 4, totalBytes }] : [],
    }
  }),
})

const createMapSecureStore = (initial = {}) => {
  const map = new Map(Object.entries(initial))
  return {
    get: async (key) => map.get(key) ?? null,
    set: async (key, value) => {
      map.set(key, value)
    },
    remove: async (key) => {
      map.delete(key)
    },
    keys: async () => [...map.keys()],
  }
}

test('1. Staged 流式兜底可用时首轮快读预算收紧至 8s（原生 6s），无 Staged 时保持 60s（原生 58s）且支持显式覆盖', async () => {
  assert.equal(readOnly.LEGACY_IDB_DEFAULT_LIMITS.timeoutMs, 60_000)
  assert.equal(wiring.LEGACY_IDB_STAGED_FAST_READ_TIMEOUT_MS, 8_000)

  // 1A. 已接 onStagedFallbackCandidate：外层 JS exchange 定时 8000ms、原生 WebView 6000ms，超时立即切流式通道
  const stagedNativeRequests = []
  const stagedTimerBudgets = []
  let fallbackCandidate = null
  const stagedBackedAccess = wiring.createLegacyIdbReadOnlyAccessFromNative({
    native: {
      evidence: async () => makeFoundEvidence(400 * 1024),
      read: async (req) => {
        stagedNativeRequests.push(req)
        return { ok: false, code: 'timeout', detail: 'fast-read-6s-timeout', attached: true, durationMs: 6_000 }
      },
    },
    expected: { packageName: PKG, signingCertSha256: CERT, origins: [ORIGIN] },
    exchange: null,
    webViewOrigin: ORIGIN,
    onStagedFallbackCandidate: (src) => {
      fallbackCandidate = src
    },
    timeout: {
      after: (ms) => {
        stagedTimerBudgets.push(ms)
        return { cancel: () => {} }
      },
    },
  })

  const probe = bootProbe.withSealedOversizeProbe(
    bootProbe.createLegacyReadProbePort(stagedBackedAccess),
    async () => (fallbackCandidate ? { version: 15, recordCount: 9 } : undefined),
  )
  const probed = await probe.probe()
  assert.equal(stagedNativeRequests.length, 1)
  assert.equal(stagedNativeRequests[0].timeoutMs, 6_000, '原生快读超时应从 58s 收紧至 6s')
  assert.equal(stagedTimerBudgets.at(-1), 8_000, '外层 JS 交换超时应同步收紧至 8s')
  assert.deepEqual(probed, { status: 'ok', version: 15, recordCount: 9, reason: 'sealed-staged-source' })

  // 1B. 未接 onStagedFallbackCandidate：完整保留 60000ms（原生 58000ms）默认预算
  const nonStagedRequests = []
  const nonStagedAccess = wiring.createLegacyIdbReadOnlyAccessFromNative({
    native: {
      evidence: async () => makeFoundEvidence(400 * 1024),
      read: async (req) => {
        nonStagedRequests.push(req)
        return { ok: false, code: 'timeout', detail: 'no-staged', attached: true, durationMs: 58_000 }
      },
    },
    expected: { packageName: PKG, signingCertSha256: CERT, origins: [ORIGIN] },
    exchange: null,
    webViewOrigin: ORIGIN,
    timeout: { after: () => ({ cancel: () => {} }) },
  })
  const nonStagedOutcome = await nonStagedAccess.read()
  assert.equal(nonStagedOutcome.state, 'unknown')
  assert.equal(nonStagedRequests[0].timeoutMs, 58_000)

  // 1C. 冷启动隔离重探（reprobeMode）显式传入 5000ms 时优先覆盖（原生 3000ms）
  const reprobeRequests = []
  const reprobeAccess = wiring.createLegacyIdbReadOnlyAccessFromNative({
    native: {
      evidence: async () => makeFoundEvidence(256 * 1024),
      read: async (req) => {
        reprobeRequests.push(req)
        return { ok: false, code: 'timeout', detail: 'reprobe-fast-timeout', attached: true, durationMs: 3_000 }
      },
    },
    expected: { packageName: PKG, signingCertSha256: CERT, origins: [ORIGIN] },
    exchange: null,
    webViewOrigin: ORIGIN,
    onStagedFallbackCandidate: () => {},
    limits: { timeoutMs: recovery.RECOVERY_REPROBE_FAST_READ_TIMEOUT_MS },
    timeout: { after: () => ({ cancel: () => {} }) },
  })
  await reprobeAccess.read()
  assert.equal(reprobeRequests[0].timeoutMs, 3_000)

  // 1D. prepareOversizeLegacyStartup 支持 openTimeoutMs 有界收紧
  let observedStagedOpenTimeout = null
  const files = createMemoryDurablePort().port
  const packet = (unit, data) => ({
    unit,
    part: 0,
    end: true,
    data: Buffer.from(JSON.stringify(data)).toString('base64'),
  })
  const units = [
    packet('database', { dbName: 'chat-demo', version: 15, storeNames: ['sessions', 'sessionSummaries', 'files', 'appAssets'] }),
    packet('store', { name: 'sessions', keyPath: 'id' }),
    packet('store', { name: 'sessionSummaries', keyPath: 'id' }),
    packet('store', { name: 'files', keyPath: 'id' }),
    packet('store', { name: 'appAssets', keyPath: 'key' }),
  ]
  const frames = units.map((u, seq) => JSON.stringify({ kind: 'legacy-idb-stage-v1', ok: true, seq, units: [u] }))
  const wire = frames.join('')
  await startupAudit.prepareOversizeLegacyStartup(
    {
      open: async (opts) => {
        observedStagedOpenTimeout = opts.timeoutMs
        return JSON.stringify({
          ok: true,
          stageHandle: '11111111-2222-3333-4444-555555555555',
          stageDigest: sha256HexNode(Buffer.from(wire)),
          batches: frames.length,
          bytes: Buffer.byteLength(wire),
          stageProtocol: 'units-v1',
          messages: [],
        })
      },
      pull: async (_h, seq) => frames[seq],
      release: async () => true,
    },
    { dbName: 'chat-demo', origin: ORIGIN, locationId: 'app-webview-default' },
    {
      ...files,
      openNewWriter: async (p) => ({
        write: async (b) => files.writeBytes(p, b),
        close: async () => {},
        discard: async () => files.remove(p),
      }),
      hashFile: async (p) => {
        const b = await files.readBytes(p)
        return { byteLength: b.byteLength, sha256: sha256HexNode(b) }
      },
    },
    undefined,
    undefined,
    {
      openTimeoutMs: recovery.RECOVERY_REPROBE_STAGED_OPEN_TIMEOUT_MS,
      openDriver: async () => createNodeSqliteDriver(),
      deleteTempDatabase: async () => {},
    },
  )
  assert.equal(observedStagedOpenTimeout, recovery.RECOVERY_REPROBE_STAGED_OPEN_TIMEOUT_MS)
})

test('2. 隔离恢复工作区冷启动重探防阻塞：同版本冷却期内秒进隔离库，版本升级或冷却到期自动重探自愈', async () => {
  assert.equal(recovery.computeRecoveryReprobeCooldownMs(1), 30 * 60_000)
  assert.equal(recovery.computeRecoveryReprobeCooldownMs(2), 2 * 60 * 60_000)
  assert.equal(recovery.computeRecoveryReprobeCooldownMs(3), 8 * 60 * 60_000)
  assert.equal(recovery.computeRecoveryReprobeCooldownMs(4), 24 * 60 * 60_000)

  const control = createMapSecureStore()
  let nowMs = 1_770_000_000_000
  let buildId = '2.0.4·55'
  let primaryCalls = 0
  let reprobeCalls = 0
  let skippedEvents = 0
  let primaryHealed = false
  let recoveredMerged = false

  const boot = () =>
    recovery.openSelectedWorkspace({
      control,
      primary: async () => {
        primaryCalls += 1
        throw Object.assign(new Error('probe timeout'), { code: 'legacy-store-probe-failed-backup-available' })
      },
      isolated: async () => 'isolated-ready',
      onPrimaryFailure: (err) => recovery.canUseRecoveryWorkspaceFor(err?.code ?? ''),
      reprobePrimary: {
        buildId,
        now: () => nowMs,
        attempt: async () => {
          reprobeCalls += 1
          if (!primaryHealed) {
            throw Object.assign(new Error('still failing'), { code: 'legacy-store-probe-failed-backup-available' })
          }
          return 'primary-healed'
        },
        onFailure: (err) => recovery.canUseRecoveryWorkspaceFor(err?.code ?? ''),
        onRecovered: async () => {
          recoveredMerged = true
        },
        onSkipped: () => {
          skippedEvents += 1
        },
      },
    })

  // 第 1 次启动：主库失败，落入隔离工作区并写入第 1 档退避（30 分钟）
  const launch1 = await boot()
  assert.deepEqual(launch1, { value: 'isolated-ready', isolated: true })
  assert.equal(primaryCalls, 1)
  assert.equal(reprobeCalls, 0)
  const backoff1 = await recovery.readRecoveryReprobeBackoff(control)
  assert.equal(backoff1?.consecutiveFailures, 1)
  assert.equal(backoff1?.buildId, '2.0.4·55')

  // 第 2 次启动（用户正常使用后杀后台，5 分钟后重新打开）：同版本冷却期内零重探秒开隔离库！
  nowMs += 5 * 60_000
  const launch2 = await boot()
  assert.deepEqual(launch2, { value: 'isolated-ready', isolated: true })
  assert.equal(reprobeCalls, 0, '冷却期内绝不再次同步阻塞跑主库探针')
  assert.equal(skippedEvents, 1)

  // 第 3 次启动（31 分钟后冷却到期）：允许重探 1 次；仍失败则退避升级到第 2 档（2 小时）
  nowMs += 26 * 60_000
  const launch3 = await boot()
  assert.deepEqual(launch3, { value: 'isolated-ready', isolated: true })
  assert.equal(reprobeCalls, 1)
  const backoff2 = await recovery.readRecoveryReprobeBackoff(control)
  assert.equal(backoff2?.consecutiveFailures, 2)

  // 第 4 次启动（再过 60 分钟，处于 2 小时冷却期内）：依旧直接秒进隔离库
  nowMs += 60 * 60_000
  const launch4 = await boot()
  assert.deepEqual(launch4, { value: 'isolated-ready', isolated: true })
  assert.equal(reprobeCalls, 1)
  assert.equal(skippedEvents, 2)

  // 第 5 次启动（仅 1 分钟后，但用户安装了新版 APK 2.0.5·56）：立即绕过冷却重探自愈，合并后清除隔离锁与退避记录！
  nowMs += 60_000
  buildId = '2.0.5·56'
  primaryHealed = true
  const launch5 = await boot()
  assert.deepEqual(launch5, { value: 'primary-healed', isolated: false })
  assert.equal(reprobeCalls, 2)
  assert.equal(recoveredMerged, true)
  assert.equal(await recovery.readRecoveryWorkspaceSelected(control), false)
  assert.equal(await recovery.readRecoveryReprobeBackoff(control), null)
})

test('3. 本地旧版自动备份恢复透传细粒度迁移进度，且确定性坏备份进入同版本冷却退避（避免每次重开卡在 60% 迁移页）', async (t) => {
  const stageDrivers = []
  t.after(async () => {
    for (const d of stageDrivers) await d.close().catch(() => undefined)
  })

  let failedJson = null
  let nowMs = 1_775_000_000_000
  const phases = []
  const progresses = []
  let targetState = 'absent'

  const makeRestorer = (currentBuild = '2.0.4·55') =>
    backupRestoreModule.createNativeLegacyBackupRestore({
      directory: '/data/user/0/com.example.deepseekchat/files/SQLite',
      databaseName: 'jingluo-main.db',
      scopeId: 'device-scope',
      buildId: currentBuild,
      now: () => nowMs,
      onTargetPhase: (phase) => phases.push(phase),
      onTargetProgress: (p) => progresses.push(p),
      failedBackupStore: {
        read: async () => failedJson,
        write: async (val) => {
          failedJson = val
        },
        remove: async () => {
          failedJson = null
        },
      },
      freeBytes: async () => 128 * 1024 * 1024,
      openStage: async () => {
        const d = createNodeSqliteDriver()
        stageDrivers.push(d)
        return d
      },
      native: {
        inspectBackupRestoreTarget: async () => targetState,
        createBackupRestoreStage: async () => '.jingluo-restore-teststage1.db',
        publishBackupRestoreStage: async () => {
          targetState = { capturedAt: 1_750_000_000_000, sessionCount: 1, restoredCount: 1 }
        },
        discardBackupRestoreStage: async () => {},
      },
    })

  const makeBackupFixture = (declaredSessionCount) => {
    const stores = {
      sessions: [
        {
          id: 'bak-s1',
          title: '备份对话',
          createdAt: 1000,
          updatedAt: 2000,
          messages: [
            { id: 'u1', role: 'user', content: '你好', createdAt: 1000 },
            { id: 'a1', role: 'assistant', status: 'done', createdAt: 1500, parentId: 'u1', blocks: [{ type: 'text', text: '世界' }] },
          ],
        },
      ],
      sessionSummaries: [{ id: 'bak-s1', title: '备份对话', createdAt: 1000, updatedAt: 2000 }],
      files: [],
      appAssets: [],
    }
    return {
      state: 'valid',
      setId: 'b-20260601T000000000Z',
      backupTime: { epochMs: 1_750_000_000_000, iso: '2026-06-01T00:00:00.000Z', source: 'manifest-created-at' },
      counts: { sessions: declaredSessionCount, attachments: 0 },
      summary: { archiveSha256: 'f'.repeat(64), attachmentsSha256: null },
      source: {
        version: async () => 15,
        storeNames: async () => Object.keys(stores),
        readAll: async (name) => stores[name] ?? [],
        readOriginal: async () => undefined,
        close: async () => {},
      },
    }
  }

  // 3A. 损坏/清单条数失配的备份：首次尝试失败后写入退避，同版本 6 小时内不再重复解压导入
  const restorerV1 = makeRestorer('2.0.4·55')
  assert.equal(await restorerV1.shouldAttemptAutoRestore(1_750_000_000_000), true)
  const failedRes = await restorerV1.restore(makeBackupFixture(99))
  assert.deepEqual(failedRes, { status: 'failed', reason: 'backup-session-count-mismatch' })
  assert.equal(await restorerV1.shouldAttemptAutoRestore(1_750_000_000_000), false, '已知坏备份在冷却期内必须跳过自动恢复')

  // 若出现更新时间的自动备份或应用版本升级，立即允许尝试自动恢复
  assert.equal(await restorerV1.shouldAttemptAutoRestore(1_750_000_999_000), true)
  const restorerV2 = makeRestorer('2.0.5·56')
  assert.equal(await restorerV2.shouldAttemptAutoRestore(1_750_000_000_000), true)

  // 3B. 正常备份恢复：全程上报 migrating（带细粒度 processedItems/totalItems）→ applying → readback，并清空失败记录
  phases.length = 0
  progresses.length = 0
  const okRes = await restorerV2.restore(makeBackupFixture(1))
  assert.equal(okRes.status, 'restored')
  assert.ok(
    progresses.some((p) => p.phase === 'migrating' && p.processedItems > 0 && p.totalItems > 0),
    '自动备份恢复必须透传准备迁移阶段的细粒度项计数，不再卡在无括号纯文本',
  )
  assert.ok(phases.includes('applying') && phases.includes('readback'), '自动备份恢复必须推进 applying 与 readback 阶段')
  assert.equal(failedJson, null, '恢复成功后自动清理历史失败退避记录')
})

test('4. _layout.tsx 生产装配静态契约：快读/流式有界重探、备份恢复进度透传与退避门卫完整接线', () => {
  const layout = readRepo('apps/mobile/app/_layout.tsx')
  assert.match(layout, /failedBackupStore:\s*kvOf\(LEGACY_FAILED_AUTO_BACKUP_KEY\)/)
  assert.match(layout, /await backupRestore\.shouldAttemptAutoRestore\(gate\.backupCapturedAt\)/)
  assert.match(layout, /RECOVERY_REPROBE_FAST_READ_TIMEOUT_MS/)
  assert.match(layout, /RECOVERY_REPROBE_STAGED_OPEN_TIMEOUT_MS/)
  assert.match(layout, /buildId:\s*readInstallIdentity\(\)/)
  assert.match(layout, /const reprobeProgress:\s*StartupProgressReporter/)
})
