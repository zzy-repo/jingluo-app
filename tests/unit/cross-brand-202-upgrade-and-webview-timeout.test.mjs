// [layer: unit | 依赖: node:sqlite + 内存宿主替身 | 耗时: <3s]
//
// 全品牌 Android 机型 2.0.2 → 2.0.3 覆盖升级通关加固与 WebView 超时/防降频专项回归测试：
//   1. 超时预算延长（快读 60s / 流式 10min / 2 MiB 直走流式 / Activity 挂载等待 5s）与防国产 ROM 降频契约
//      （MIN_VISIBLE_ALPHA = 0.01f、RENDERER_PRIORITY_IMPORTANT、流式批次滑动续期 renewStagedDeadline）；
//   2. 小于 2 MiB 普通库首轮快读遇到 timeout / render-process-gone / load-failed / 外层定时器超时时，
//      经 onStagedFallbackCandidate 无缝切入 10 分钟流式游标重试（且不污染 onOversize 既有契约）；
//   3. 2.0.2 首次覆盖升级无 WebView 残留（装过未聊或清过缓存）的时间戳死角消解，且有旧自动备份时仍优先恢复备份；
//   4. 主库后半段故障与全会话不可读在 openSelectedWorkspace 保护圈内前置拦截并安全降级至可写临时工作区。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

import { installEndpointsGlobals, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
installEndpointsGlobals()

const readRepoText = (relPath) => readFileSync(new URL(`../../${relPath}`, import.meta.url), 'utf8')

const readOnly = await loadTsModule('apps/mobile/src/shell/adapters/legacyIdbReadOnly.ts')
const wiring = await loadTsModule('apps/mobile/src/shell/adapters/legacyIdbReadOnlyWiring.ts')
const bootProbe = await loadTsModule('apps/mobile/src/shell/adapters/legacyReadBootProbe.ts')
const nativeStage = await loadTsModule('apps/mobile/src/shell/adapters/legacyIdbNativeStage.ts')
const firstRun = await loadTsModule('apps/mobile/src/shell/firstRunChoice.ts')
const recovery = await loadTsModule('apps/mobile/src/shell/adapters/recoveryWorkspace.ts')
const rootWiring = await loadTsModule('apps/mobile/src/shell/rootLayoutWiring.ts')
const stageErr = await loadTsModule('apps/mobile/src/shell/startupStageError.ts')

const CERT = 'e'.repeat(64)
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
  locations: [
    {
      locationId: 'app-webview-default',
      insideOwnDataDir: true,
      exists: true,
      isDirectory: true,
      readable: true,
      idbDirs: [{ name: 'https_localhost_0.indexeddb.leveldb', leveldbFiles: 4, totalBytes }],
    },
    {
      locationId: 'app-webview-root',
      insideOwnDataDir: true,
      exists: false,
      isDirectory: false,
      readable: false,
      idbDirs: [],
    },
    {
      locationId: 'app-webview-process-suffixed',
      insideOwnDataDir: true,
      exists: false,
      isDirectory: false,
      readable: false,
      idbDirs: [],
    },
  ],
})

const makeAbsentUpgradeEvidence = () => ({
  available: true,
  reportsScanLimits: true,
  packageName: PKG,
  certSha256: CERT,
  firstInstallTimeMs: 1_700_000_000_000,
  lastUpdateTimeMs: 1_700_500_000_000,
  // 模拟升级启动瞬间系统 WebView 刷新了顶层 app_webview mtime，或用户曾清空网页缓存
  appWebviewExists: true,
  appWebviewLastModifiedMs: 1_700_600_000_000,
  locations: readOnly.LEGACY_IDB_KNOWN_LOCATION_IDS.map((locationId) => ({
    locationId,
    insideOwnDataDir: true,
    exists: false,
    isDirectory: false,
    readable: false,
    idbDirs: [],
  })),
})

test('1. 超时预算全面延长（快读 60s / 流式 10min / 2 MiB 直入流式 / 挂载等待 5s）与防国产 ROM 降频静态契约', () => {
  assert.equal(readOnly.LEGACY_IDB_DEFAULT_LIMITS.timeoutMs, 60_000)
  assert.equal(nativeStage.LEGACY_STAGED_OPEN_TIMEOUT_MS, 10 * 60_000)
  assert.equal(wiring.LEGACY_IDB_PREFER_STAGED_BYTES, 2 * 1024 * 1024)

  const readerKt = readRepoText(
    'apps/mobile/modules/jingluo-native/android/src/main/java/expo/modules/jingluonative/LegacyIdbWebViewReader.kt',
  )
  // 延长冷启动 Activity 挂载等待至 5000ms，并在快读通道扣除 waitedMs 防止晚于 JS 外层定时器释放 busy 锁
  assert.match(readerKt, /ACTIVITY_ATTACH_WAIT_MS\s*=\s*5000L/)
  assert.match(readerKt, /effectiveTimeoutMs\s*=\s*if\s*\(stage\s*!=\s*null\)\s*timeoutMs\s*else\s*\(timeoutMs\s*-\s*waitedMs\)\.coerceAtLeast\(1000L\)/)

  // 非零极微透明度 + RENDERER_PRIORITY_IMPORTANT 防小米澎湃 / ColorOS / OriginOS 后台降频节流
  assert.doesNotMatch(readerKt, /alpha\s*=\s*0f/)
  assert.match(readerKt, /MIN_VISIBLE_ALPHA\s*=\s*0\.01f/)
  assert.match(readerKt, /alpha\s*=\s*MIN_VISIBLE_ALPHA/)
  assert.match(readerKt, /setRendererPriorityPolicy\(WebView\.RENDERER_PRIORITY_IMPORTANT,\s*false\)/)
  assert.match(readerKt, /dispatchWindowVisibilityChanged\(View\.VISIBLE\)/)

  // 流式通道每收到一批有效帧自动滑动续期 deadline，总硬上限 30 分钟
  assert.match(readerKt, /STAGED_HARD_MAX_MS\s*=\s*30\s*\*\s*60_000L/)
  assert.match(readerKt, /private fun renewStagedDeadline\(\)/)
  assert.match(readerKt, /renewStagedDeadline\(\)/)
})

test('2. 小于 2 MiB 普通库首轮快读超时或渲染进程被杀时自动切入 10 分钟流式通道重试，且不污染 onOversize', async () => {
  for (const transientCode of ['timeout', 'render-process-gone', 'load-failed']) {
    const oversizeCalls = []
    let fallbackCandidate = undefined
    const access = wiring.createLegacyIdbReadOnlyAccessFromNative({
      native: {
        evidence: async () => makeFoundEvidence(512 * 1024),
        read: async () => ({
          ok: false,
          code: transientCode,
          detail: `native-${transientCode}`,
          attached: true,
          durationMs: 58_000,
        }),
      },
      expected: { packageName: PKG, signingCertSha256: CERT, origins: [ORIGIN] },
      exchange: null,
      webViewOrigin: ORIGIN,
      preferStagedAboveBytes: wiring.LEGACY_IDB_PREFER_STAGED_BYTES,
      onOversize: (src) => oversizeCalls.push(src),
      onStagedFallbackCandidate: (src) => {
        fallbackCandidate ??= src
      },
      timeout: { after: () => ({ cancel: () => {} }) },
    })

    const rawProbe = bootProbe.createLegacyReadProbePort(access)
    let stagedPreparedCount = 0
    const resilientProbe = bootProbe.withSealedOversizeProbe(rawProbe, async () => {
      if (!fallbackCandidate) return undefined
      stagedPreparedCount += 1
      return { version: 15, recordCount: 7 }
    })

    const outcome = await resilientProbe.probe()
    assert.equal(oversizeCalls.length, 0, `${transientCode} 不得误触发 onOversize`)
    assert.deepEqual(fallbackCandidate, {
      dbName: readOnly.LEGACY_IDB_DB_NAME,
      origin: ORIGIN,
      locationId: 'app-webview-default',
    })
    assert.equal(stagedPreparedCount, 1)
    assert.deepEqual(outcome, {
      status: 'ok',
      version: 15,
      recordCount: 7,
      reason: 'sealed-staged-source',
    })
  }

  // 外层 JS 定时器先到点（timeout）时同样触发 onStagedFallbackCandidate 切入流式通道
  let outerTimeoutCandidate = undefined
  let timerStep = 0
  const preciseTimeoutAccess = wiring.createLegacyIdbReadOnlyAccessFromNative({
    native: {
      evidence: async () => makeFoundEvidence(300 * 1024),
      read: () => new Promise(() => {}),
    },
    expected: { packageName: PKG, signingCertSha256: CERT, origins: [ORIGIN] },
    exchange: null,
    webViewOrigin: ORIGIN,
    onStagedFallbackCandidate: (src) => {
      outerTimeoutCandidate = src
    },
    timeout: {
      after: (_ms, onTimeout) => {
        timerStep += 1
        if (timerStep === 3) setImmediate(onTimeout)
        return { cancel: () => {} }
      },
    },
  })
  const outerProbe = bootProbe.withSealedOversizeProbe(
    bootProbe.createLegacyReadProbePort(preciseTimeoutAccess),
    async () => (outerTimeoutCandidate ? { version: 15, recordCount: 3 } : undefined),
  )
  const outerRes = await outerProbe.probe()
  assert.equal(outerRes.status, 'ok')
  assert.equal(outerRes.recordCount, 3)
})

test('3. 2.0.2 首次覆盖升级空记录消解时间戳死锁，且存在旧自动备份时严格优先恢复备份', async () => {
  const makeKv = () => {
    const map = new Map()
    return {
      read: async () => map.get('k') ?? null,
      write: async (v) => { map.set('k', v) },
      remove: async () => { map.delete('k') },
      now: () => 1_760_000_000_000,
    }
  }

  // 场景 A：主库 absent + 无旧版自动备份（status = 'absent'）+ 全部已知 WebView 目录 checked-absent → 首次验证后放行建空库，二次启动直接命中标记
  const freshMarkerA = firstRun.createFreshInstallMarkerStore(makeKv())
  let targetAStatus = 'absent'
  const targetA = { inspect: async () => ({ status: targetAStatus, sessionCount: null, detail: targetAStatus }) }
  const backupNone = { inspect: async () => ({ status: 'absent', capturedAt: null, detail: '无备份', source: null }) }
  const accessA = wiring.createLegacyIdbReadOnlyAccessFromNative({
    native: { evidence: async () => makeAbsentUpgradeEvidence() },
    expected: { packageName: PKG, signingCertSha256: CERT, origins: [ORIGIN] },
    exchange: null,
    webViewOrigin: ORIGIN,
    priorInstallEstablished: async () => {
      const [pin, tState] = await Promise.all([freshMarkerA.read(), targetA.inspect()])
      if (pin.status === 'confirmed' && pin.marker?.initializationPending !== true) return true
      if (tState.status === 'has-sessions' || tState.status === 'empty') return true
      if (tState.status === 'absent') {
        const bState = await backupNone.inspect()
        if (bState.status === 'absent') return true
      }
      return false
    },
    timeout: { after: () => ({ cancel: () => {} }) },
  })
  const gateA = await firstRun.runFirstRunGatedBoot({
    target: targetA,
    probe: bootProbe.createLegacyReadProbePort(accessA),
    freshInstall: freshMarkerA,
    backup: backupNone,
    now: () => 1_760_000_000_000,
    io: {
      open: async () => ({ id: 'fresh-upgraded-driver' }),
      initSchema: async () => {
        targetAStatus = 'empty'
      },
    },
  })
  assert.equal(gateA.kind, 'opened')
  assert.equal(gateA.path, 'legacy-absent-verified')

  const gateASecond = await firstRun.runFirstRunGatedBoot({
    target: targetA,
    probe: bootProbe.createLegacyReadProbePort(accessA),
    freshInstall: freshMarkerA,
    backup: backupNone,
    now: () => 1_760_000_001_000,
    io: {
      open: async () => ({ id: 'fresh-upgraded-driver-2' }),
      initSchema: async () => {},
    },
  })
  assert.equal(gateASecond.kind, 'opened')
  assert.equal(gateASecond.path, 'fresh-install-record')

  // 场景 B：主库 absent + WebView 已被清理但存在有效旧版自动备份（status = 'available'）→ 不抢跑建空库，交给 runBackupRestoreBoot 恢复！
  const freshMarkerB = firstRun.createFreshInstallMarkerStore(makeKv())
  const targetAbsent = { inspect: async () => ({ status: 'absent', sessionCount: null, detail: '无主库' }) }
  let restoredCalled = false
  const backupValid = {
    inspect: async () => ({
      status: 'available',
      capturedAt: 1_755_000_000_000,
      detail: '发现旧版自动备份',
      source: 'manifest-created-at',
    }),
  }
  const restorePort = {
    restore: async ({ capturedAt }) => {
      restoredCalled = true
      return { status: 'restored', capturedAt, sessionCount: 12, omittedAfterBackup: null }
    },
  }
  const accessB = wiring.createLegacyIdbReadOnlyAccessFromNative({
    native: { evidence: async () => makeAbsentUpgradeEvidence() },
    expected: { packageName: PKG, signingCertSha256: CERT, origins: [ORIGIN] },
    exchange: null,
    webViewOrigin: ORIGIN,
    priorInstallEstablished: async () => {
      const [pin, tState] = await Promise.all([freshMarkerB.read(), targetAbsent.inspect()])
      if (pin.status === 'confirmed' && pin.marker?.initializationPending !== true) return true
      if (tState.status === 'has-sessions' || tState.status === 'empty') return true
      if (tState.status === 'absent') {
        const bState = await backupValid.inspect()
        if (bState.status === 'absent') return true
      }
      return false
    },
    timeout: { after: () => ({ cancel: () => {} }) },
  })
  const gateB = await firstRun.runFirstRunGatedBoot({
    target: targetAbsent,
    probe: bootProbe.createLegacyReadProbePort(accessB),
    freshInstall: freshMarkerB,
    backup: backupValid,
    now: () => 1_760_000_000_000,
    io: {
      open: async () => ({ id: 'should-not-open-empty' }),
      initSchema: async () => {},
    },
  })
  assert.equal(gateB.kind, 'refused')
  assert.equal(gateB.offersBackupRestore, true)
  const restored = await firstRun.runBackupRestoreBoot({
    decision: gateB.decision,
    restore: restorePort,
  })
  assert.equal(restored.kind, 'restored')
  assert.equal(restored.sessionCount, 12)
  assert.equal(restoredCalled, true)
})

test('4. 主库后半段故障与全会话损坏前置在 openSelectedWorkspace 内安全回退至临时可用工作区', async () => {
  // 模拟主库所有会话均损坏不可读
  const brokenEnv = {
    ports: {
      features: {
        sessions: {
          store: {
            loadSessionSummaries: async () => [{ id: 'broken-1' }, { id: 'broken-2' }],
            loadSession: async () => {
              throw new Error('SyntaxError: corrupt JSON in sessions.payload')
            },
          },
        },
      },
    },
  }

  let thrownError = null
  try {
    await rootWiring.verifyPrimaryEnvironmentSessionReadiness(brokenEnv, ['broken-1'])
  } catch (err) {
    thrownError = err
  }
  assert.notEqual(thrownError, null)
  assert.equal(thrownError.code, 'startup-session-unreadable')
  assert.equal(stageErr.errorSubStageOf(thrownError), 'verify-ready')
  assert.equal(recovery.canUseRecoveryWorkspaceFor(thrownError.code), true)

  // 验证 openSelectedWorkspace 捕获该错误并无损降级至隔离恢复工作区
  const controlMap = new Map()
  const controlStore = {
    get: async (k) => controlMap.get(k) ?? null,
    set: async (k, v) => { controlMap.set(k, v) },
    remove: async (k) => { controlMap.delete(k) },
    keys: async () => [...controlMap.keys()],
  }
  const selected = await recovery.openSelectedWorkspace({
    control: controlStore,
    primary: async () => {
      await rootWiring.verifyPrimaryEnvironmentSessionReadiness(brokenEnv)
      return 'primary-env'
    },
    isolated: async () => 'writable-isolated-env',
    onPrimaryFailure: (err) => recovery.canUseRecoveryWorkspaceFor(err?.code ?? ''),
  })
  assert.deepEqual(selected, { value: 'writable-isolated-env', isolated: true })

  // 验证新增的后半段主库故障码均允许回退，而版本过新与未知错误仍严格阻断
  for (const allowedCode of [
    'sqlite-schema-failed',
    'sqlite-revision-failed',
    'file-objects-migration-failed',
    'pending-import-settle-failed',
    'native-bridge-verify-failed',
    'native-bridge-marker-missing',
    'startup-session-list-unreadable',
    'startup-session-unreadable',
    'startup-migrated-sessions-missing',
    'startup-data-unreadable',
  ]) {
    assert.equal(recovery.canUseRecoveryWorkspaceFor(allowedCode), true, `${allowedCode} 应支持隔离恢复兜底`)
  }
  for (const deniedCode of ['unknown', 'version-too-new', 'legacy-store-present', 'legacy-store-unreadable-other']) {
    assert.equal(recovery.canUseRecoveryWorkspaceFor(deniedCode), false)
  }
})
