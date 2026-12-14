// [layer: unit | 依赖: 纯 Node + 内存替身 | 耗时: <2s]
//
// 荣耀 MagicOS / 定制 WebView 旧版 2.0.2 升级落入隔离恢复工作区（isolated-recovery-workspace）全链路会话恢复回归测试：
//   1. 诊断盲区修复：`legacy-store-{probe-failed,unreadable,version-unknown,capability-blocked}-backup-unknown`
//      纳入 `isLegacyProbeFailure` 白名单，且 `_layout.tsx` `recordPrimaryFailure` 完整透传 `subStage`，不再塌缩成 `code=unknown`；
//   2. 隔离工作区重探解锁：版本升级（build-upgrade，vc55 → vc56）、用户手动点击「立即重试恢复原记录」（manual）
//      以及未迁移 2.0.2 老用户（`jingluo-main.db` 尚不存在 `target.status === 'absent'`）不套用 5s/6s 紧缩重探超时；
//   3. 超 64 MiB 旧版 2.0.2 无压缩 STORE 自动备份（`b-*.zip` / `b-*.attachments.zip`）在 `legacyBackupRead` 返回 `null` 时，
//      自动通过 `legacyBackupReadChunk` 分块拼装并完成 SHA-256 校验与主库恢复，彻底消除 `archive-missing` → `backup-unknown`；
//   4. 荣耀 `app_hihonor_webview` / `app_honor_webview` 一等主目录识别、任意 `app_*webview*` 跨目录镜像、`db-would-be-created` 镜像触发、
//      以及 `page-error` 自动降级 10 分钟流式游标读取通道；
//   5. 设置 → 数据管理物理逃生舱（`createLegacyRecoverySurface`）：过滤列出 `b-*.zip` 主备份、一键原生流式导出分享、一键清退避重试，
//      且新增中英文 i18n 词条通过 `scanMisleadingClaims` 零误导承诺扫描。
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, linkSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'

import { inlineModule, installEndpointsGlobals, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'
import { createNodeSqliteDriver } from '../helpers/node-sqlite-driver.mjs'

installTsResolve({
  stubs: {
    'expo-sqlite': inlineModule('export {}'),
    'expo-file-system': inlineModule('export {}'),
  },
})
installEndpointsGlobals()

const readRepo = (rel) => readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8')
const sha256HexNode = (bytes) => createHash('sha256').update(bytes).digest('hex')
const encoder = new TextEncoder()

const rescueEvidence = await loadTsModule('apps/mobile/src/shell/startupRescueEvidence.ts')
const startupDiagMod = await loadTsModule('apps/mobile/src/shell/startupFeedbackDiagnostics.ts')
const recentBugDiagMod = await loadTsModule('apps/mobile/src/shell/recentBugDiagnostics.ts')
const firstRunChoiceMod = await loadTsModule('apps/mobile/src/shell/firstRunChoice.ts')
const legacyBackupArchiveMod = await loadTsModule('apps/mobile/src/shell/adapters/legacyBackupArchive.ts')
const recovery = await loadTsModule('apps/mobile/src/shell/adapters/recoveryWorkspace.ts')
const recoverySurfaceMod = await loadTsModule('apps/mobile/src/shell/adapters/legacyRecoverySurface.ts')
const backupRestoreMod = await loadTsModule('apps/mobile/src/shell/adapters/legacyBackupRestoreNative.ts')
const backupBootMod = await loadTsModule('apps/mobile/src/shell/adapters/legacyBackupBootPort.ts')
const backupNativeMod = await loadTsModule('apps/mobile/src/shell/adapters/legacyBackupArchiveNative.ts')
const nativeHandlesMod = await loadTsModule('apps/mobile/modules/jingluo-native/src/JingluoNativeHandles.ts')
const readOnly = await loadTsModule('apps/mobile/src/shell/adapters/legacyIdbReadOnly.ts')
const wiring = await loadTsModule('apps/mobile/src/shell/adapters/legacyIdbReadOnlyWiring.ts')
const bootProbe = await loadTsModule('apps/mobile/src/shell/adapters/legacyReadBootProbe.ts')
const compactionCopy = await loadTsModule('apps/mobile/src/presentation/chat/compactionCopy.ts')
const { zh } = await loadTsModule('src/i18n/zh.ts')
const { en } = await loadTsModule('src/i18n/en.ts')

const crcTable = (() => {
  const table = new Uint32Array(256)
  for (let index = 0; index < 256; index += 1) {
    let crc = index
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0)
    }
    table[index] = crc >>> 0
  }
  return table
})()

const crc32 = (bytes) => {
  let crc = 0xffffffff
  for (const byte of bytes) {
    crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 0xff]
  }
  return (crc ^ 0xffffffff) >>> 0
}

const concat = (chunks) => {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0)
  const out = new Uint8Array(total)
  let at = 0
  for (const chunk of chunks) {
    out.set(chunk, at)
    at += chunk.length
  }
  return out
}

const buildStoreZip = (files) => {
  const locals = []
  const centrals = []
  let offset = 0
  for (const file of files) {
    const nameBytes = encoder.encode(file.path)
    const data = typeof file.bytes === 'string' ? encoder.encode(file.bytes) : file.bytes
    const crc = crc32(data)
    const local = new Uint8Array(30)
    const lv = new DataView(local.buffer)
    lv.setUint32(0, 0x04034b50, true)
    lv.setUint16(4, 20, true)
    lv.setUint16(6, 0, true)
    lv.setUint16(8, 0, true)
    lv.setUint16(10, 0, true)
    lv.setUint16(12, 0x0021, true)
    lv.setUint32(14, crc, true)
    lv.setUint32(18, data.length, true)
    lv.setUint32(22, data.length, true)
    lv.setUint16(26, nameBytes.length, true)
    lv.setUint16(28, 0, true)

    const central = new Uint8Array(46)
    const cv = new DataView(central.buffer)
    cv.setUint32(0, 0x02014b50, true)
    cv.setUint16(4, 20, true)
    cv.setUint16(6, 20, true)
    cv.setUint16(8, 0, true)
    cv.setUint16(10, 0, true)
    cv.setUint16(12, 0, true)
    cv.setUint16(14, 0x0021, true)
    cv.setUint32(16, crc, true)
    cv.setUint32(20, data.length, true)
    cv.setUint32(24, data.length, true)
    cv.setUint16(28, nameBytes.length, true)
    cv.setUint16(30, 0, true)
    cv.setUint16(32, 0, true)
    cv.setUint16(34, 0, true)
    cv.setUint16(36, 0, true)
    cv.setUint32(38, 0, true)
    cv.setUint32(42, offset, true)

    const localChunk = concat([local, nameBytes, data])
    locals.push(localChunk)
    centrals.push(concat([central, nameBytes]))
    offset += localChunk.length
  }
  const directory = concat(centrals)
  const eocd = new Uint8Array(22)
  const ev = new DataView(eocd.buffer)
  ev.setUint32(0, 0x06054b50, true)
  ev.setUint16(8, files.length, true)
  ev.setUint16(10, files.length, true)
  ev.setUint32(12, directory.length, true)
  ev.setUint32(16, offset, true)
  return concat([...locals, directory, eocd])
}

const createMapSecureStore = (initial = {}) => {
  const map = new Map(Object.entries(initial))
  return {
    map,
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

test('1. 诊断盲区闭环：legacy-store-*-backup-unknown 完整保留错误码与 subStage，不再塌缩为 unknown', async () => {
  const phases = ['probe-failed', 'unreadable', 'version-unknown', 'capability-blocked']
  for (const phase of phases) {
    const code = `legacy-store-${phase}-backup-unknown`
    assert.equal(rescueEvidence.isLegacyProbeFailure(code), true, `${code} 必须纳入旧库探测失败白名单`)
  }

  const store = createMapSecureStore()
  const recorder = startupDiagMod.createStartupFeedbackDiagnostics(() => Date.parse('2026-12-13T06:19:10Z'))
  await recorder.attach(store)
  await recorder.record({
    outcome: 'blocked',
    stage: 'assemble',
    subStage: 'legacy-gate',
    failureCode: 'legacy-store-probe-failed-backup-unknown',
    retry: false,
    buildVersion: '2.0.3',
    buildNumber: '56',
    legacyProbe: {
      nativeReason: 'webview-load-failed',
      nativeBridgeCode: 'timeout',
      nativeStage: 'webview-exchange',
      gatePhase: 'probe-failed',
      gateTrace: ['check-migration-marker', 'probe-legacy-store'],
      backupStatus: 'unknown',
      targetStatus: 'absent',
    },
  })
  const entries = recorder.entries()
  assert.equal(entries.length, 1)
  assert.equal(entries[0].failureCode, 'legacy-store-probe-failed-backup-unknown')
  assert.equal(entries[0].subStage, 'legacy-gate')
  assert.equal(entries[0].legacyProbe?.backupStatus, 'unknown')
})

test('2. 隔离恢复工作区重探上下文与解锁契约：区分 cooldown-expired / build-upgrade / manual，且 vc56 立即绕过 vc55 退避', async () => {
  const pkg = JSON.parse(readRepo('package.json'))
  assert.ok(pkg.androidVersionCode >= 56, 'androidVersionCode 必须递增至 >=56 以自动绕过 vc55 隔离冷却')

  const control = createMapSecureStore()
  let nowMs = 1_797_142_757_000
  let buildId = '2.0.3·55'
  const observedReasons = []
  let shouldHeal = false

  const runOpen = () =>
    recovery.openSelectedWorkspace({
      control,
      primary: async () => {
        throw Object.assign(new Error('initial stall'), { code: 'legacy-store-probe-failed-backup-unknown' })
      },
      isolated: async () => 'isolated-env',
      onPrimaryFailure: (err) => recovery.canUseRecoveryWorkspaceFor(err?.code ?? ''),
      reprobePrimary: {
        buildId,
        now: () => nowMs,
        attempt: async (ctx) => {
          observedReasons.push(ctx?.reason)
          if (!shouldHeal) {
            throw Object.assign(new Error('reprobe failed'), { code: 'legacy-store-probe-failed-backup-unknown' })
          }
          return 'primary-env'
        },
        onFailure: (err) => recovery.canUseRecoveryWorkspaceFor(err?.code ?? ''),
      },
    })

  // 首启失败进入隔离态
  assert.deepEqual(await runOpen(), { value: 'isolated-env', isolated: true })

  // 同版本 31 分钟后冷却到期重探 → reason = 'cooldown-expired'
  nowMs += 31 * 60_000
  assert.deepEqual(await runOpen(), { value: 'isolated-env', isolated: true })
  assert.deepEqual(observedReasons, ['cooldown-expired'])

  // 仅 1 分钟后（仍在 2 小时冷却期内），用户点击手动重试清除了退避锁 → reason = 'manual'
  nowMs += 60_000
  await recovery.clearRecoveryReprobeCooldown(control)
  assert.deepEqual(await runOpen(), { value: 'isolated-env', isolated: true })
  assert.deepEqual(observedReasons, ['cooldown-expired', 'manual'])

  // 再次进入冷却期后，用户覆盖安装 vc56 → 立即重探且 reason = 'build-upgrade'
  nowMs += 30_000
  buildId = '2.0.3·56'
  shouldHeal = true
  assert.deepEqual(await runOpen(), { value: 'primary-env', isolated: false })
  assert.deepEqual(observedReasons, ['cooldown-expired', 'manual', 'build-upgrade'])
  assert.equal(await recovery.readRecoveryWorkspaceSelected(control), false)

  // 静态核验 _layout.tsx：未迁移老用户（target.status === 'absent'）及 build-upgrade/manual 均放开完整迁移预算，且透传 subStage
  const layout = readRepo('apps/mobile/app/_layout.tsx')
  assert.match(layout, /const targetAbsentOnReprobe\s*=/)
  assert.match(layout, /ctx\?\.reason === 'build-upgrade' \|\| ctx\?\.reason === 'manual'/)
  assert.match(layout, /\.\.\.\(subStage === undefined \? \{\} : \{ subStage \}\)/)
})

test('3. 超 64 MiB 旧版 2.0.2 STORE 自动备份分块读取：whole-read 返回 null 时经 readChunk 无损还原并校验通过', async () => {
  const setId = 'b-20261212T100000000Z'
  const session = {
    id: 'honor-s1',
    title: '荣耀旧版重要对话',
    pinned: true,
    current_message_id: 2,
    inserted_at: '2026-12-12T09:50:00.000Z',
    updated_at: '2026-12-12T09:59:00.000Z',
    messages: [
      {
        id: 1,
        parent_id: null,
        role: 'USER',
        status: 'FINISHED',
        thinking_enabled: false,
        search_enabled: false,
        accumulated_token_usage: 0,
        inserted_at: '2026-12-12T09:50:00.000Z',
        fragments: [{ type: 'REQUEST', content: '帮我保存好这段剧情设定' }],
      },
      {
        id: 2,
        parent_id: 1,
        role: 'ASSISTANT',
        status: 'FINISHED',
        thinking_enabled: false,
        search_enabled: false,
        accumulated_token_usage: 42,
        inserted_at: '2026-12-12T09:50:05.000Z',
        fragments: [{ type: 'RESPONSE', content: '没问题，已为你完整记录。' }],
      },
    ],
  }
  // 构造跨越多个 4 MiB 分块边界（约 9 MiB）的 STORE 归档，模拟原生 read() 因超限返回 null、仅 readChunk 可读的场景
  const largeImageBytes = new Uint8Array(9 * 1024 * 1024 + 12345)
  largeImageBytes[0] = 0x89
  largeImageBytes[1] = 0x50
  largeImageBytes[2] = 0x4e
  largeImageBytes[3] = 0x47
  largeImageBytes[largeImageBytes.length - 1] = 0x7f

  const mainZip = buildStoreZip([
    { path: 'manifest.json', bytes: JSON.stringify({ export_format_version: 3 }) },
    { path: 'chat_sessions/honor-s1.json', bytes: JSON.stringify(session) },
    {
      path: 'chat_session_index.json',
      bytes: JSON.stringify([
        {
          id: session.id,
          title: session.title,
          pinned: session.pinned,
          message_count: 2,
          inserted_at: session.inserted_at,
          updated_at: session.updated_at,
        },
      ]),
    },
    { path: 'chat_sessions/honor-s1_files/cover.png', bytes: largeImageBytes },
  ])
  const archiveSha = sha256HexNode(mainZip)
  const manifestBytes = encoder.encode(
    JSON.stringify({
      backup_format_version: 1,
      id: setId,
      created_at_utc: '2026-12-12T10:00:00.000Z',
      archive: { name: `${setId}.zip`, size_bytes: mainZip.length, sha256: archiveSha },
      attachments: null,
      data_summary: { sessions: 1, attachments: 0 },
      verified: true,
      origin: 'auto',
    }),
  )

  const filesOnDisk = new Map([
    [`${setId}.manifest.json`, manifestBytes],
    [`${setId}.zip`, mainZip],
  ])
  const chunkCalls = []

  const fakeNativeRuntime = {
    legacyFilesDir: async () => '/data/user/0/com.jingluo.app/files',
    legacyBackupList: async () =>
      [...filesOnDisk.entries()].map(([name, buf]) => ({
        name,
        sizeBytes: buf.byteLength,
        mtimeMs: 1_797_100_000_000,
      })),
    // 模拟 Kotlin LegacyBackupArchiveReader.read 对 >64MB 归档返回 null（仅小清单文件直读成功）
    legacyBackupRead: async (_dir, name) => (name.endsWith('.zip') ? null : filesOnDisk.get(name) ?? null),
    legacyBackupReadChunk: async (_dir, name, offset, length) => {
      chunkCalls.push({ name, offset, length })
      const buf = filesOnDisk.get(name)
      if (!buf || offset < 0 || offset >= buf.byteLength) {
        return new Uint8Array(0)
      }
      return buf.slice(offset, Math.min(buf.byteLength, offset + length))
    },
    legacyBackupSha256: async (_dir, name) => {
      const buf = filesOnDisk.get(name)
      return buf ? sha256HexNode(buf) : null
    },
  }

  const handles = nativeHandlesMod.loadJingluoNativeHandles(fakeNativeRuntime)
  assert.equal(typeof handles.legacyBackup?.readChunk, 'function')
  assert.ok(mainZip.byteLength > backupNativeMod.LEGACY_BACKUP_READ_CHUNK_BYTES * 2)

  let restoredSessions = null
  const bootPort = backupBootMod.createLegacyBackupBootPort(handles.legacyBackup, {
    restore: async (verified) => {
      restoredSessions = await verified.source.readAll('sessions')
      return {
        status: 'restored',
        capturedAt: verified.backupTime.epochMs,
        sessionCount: restoredSessions.length,
      }
    },
  })

  const inspected = await bootPort.inspect()
  assert.equal(inspected.status, 'available', '超限备份经 readChunk 分块读取后必须判定为 available 而非 unknown')
  assert.ok(chunkCalls.length >= 3, '9MB+ 备份必须经多次 4MB 分块拼装完成')
  assert.equal(chunkCalls[0].offset, 0, '首块必须从 offset=0 开始读取')

  const restoreOutcome = await inspected.restore.restore({ capturedAt: inspected.capturedAt })
  assert.deepEqual(restoreOutcome, {
    status: 'restored',
    capturedAt: Date.parse('2026-12-12T10:00:00.000Z'),
    sessionCount: 1,
  })
  assert.equal(restoredSessions?.[0]?.id, 'honor-s1')
  assert.equal(restoredSessions?.[0]?.title, '荣耀旧版重要对话')
})

test('4. 荣耀 WebView 多主目录识别、任意 app_*webview* 跨目录镜像与 page-error 流式降级兜底', async () => {
  const CERT = 'd'.repeat(64)
  const PKG = 'com.jingluo.app'
  const ORIGIN = 'https://localhost'

  let stagedFallbackSource = null
  const access = wiring.createLegacyIdbReadOnlyAccessFromNative({
    native: {
      evidence: async () => ({
        available: true,
        reportsScanLimits: true,
        packageName: PKG,
        certSha256: CERT,
        firstInstallTimeMs: 1_700_000_000_000,
        lastUpdateTimeMs: 1_797_000_000_000,
        appWebviewExists: true,
        appWebviewLastModifiedMs: 1_750_000_000_000,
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
            idbDirs: active
              ? [{ name: 'https_localhost_0.indexeddb.leveldb', leveldbFiles: 5, totalBytes: 512 * 1024 }]
              : [],
          }
        }),
      }),
      read: async () => ({
        ok: false,
        code: 'page-error',
        detail: 'transient page error during fast getAll()',
        attached: true,
        durationMs: 900,
      }),
    },
    expected: { packageName: PKG, signingCertSha256: CERT, origins: [ORIGIN] },
    exchange: null,
    webViewOrigin: ORIGIN,
    onStagedFallbackCandidate: (source) => {
      stagedFallbackSource = source
    },
    timeout: { after: () => ({ cancel: () => {} }) },
  })

  const sealedProbe = bootProbe.withSealedOversizeProbe(
    bootProbe.createLegacyReadProbePort(access),
    async () => (stagedFallbackSource ? { version: 15, recordCount: 6 } : undefined),
  )
  const probeResult = await sealedProbe.probe()
  assert.deepEqual(stagedFallbackSource, {
    dbName: 'chat-demo',
    origin: ORIGIN,
    locationId: 'app-webview-default',
  })
  assert.deepEqual(probeResult, {
    status: 'ok',
    version: 15,
    recordCount: 6,
    reason: 'sealed-staged-source',
  })

  // 静态核验原生 Kotlin：荣耀 WebView 主目录、动态跨目录镜像、db-would-be-created 镜像重试与 nonNegativeLong(offset=0)
  const evidenceKt = readRepo(
    'apps/mobile/modules/jingluo-native/android/src/main/java/expo/modules/jingluonative/LegacyIdbEvidence.kt',
  )
  const mirrorKt = readRepo(
    'apps/mobile/modules/jingluo-native/android/src/main/java/expo/modules/jingluonative/LegacyIdbCrossEngineMirror.kt',
  )
  const readerKt = readRepo(
    'apps/mobile/modules/jingluo-native/android/src/main/java/expo/modules/jingluonative/LegacyIdbWebViewReader.kt',
  )
  const moduleKt = readRepo(
    'apps/mobile/modules/jingluo-native/android/src/main/java/expo/modules/jingluonative/JingluoNativeModule.kt',
  )

  assert.match(evidenceKt, /"app_hihonor_webview"/)
  assert.match(evidenceKt, /"app_honor_webview"/)
  assert.match(mirrorKt, /fun discoverCandidatePairs\(/)
  assert.match(mirrorKt, /"app_hihonor_webview"\s+to\s+"app_webview"/)
  assert.match(readerKt, /status\.startsWith\("db-would-be-created:"\)/)
  assert.match(moduleKt, /AsyncFunction\("legacyBackupReadChunk"\)/)
  assert.match(moduleKt, /nonNegativeLong\(offset,\s*"offset"\)/)
  assert.match(moduleKt, /AsyncFunction\("legacyBackupExportToCache"\)/)
})

test('5. 数据管理物理逃生舱（legacyRecoverySurface）与新增中英文词条诚实性校验', async () => {
  const controlStore = createMapSecureStore({
    'jingluo.isolated-recovery-v1.reprobe-backoff': JSON.stringify({
      failedAt: 1_797_142_757_000,
      consecutiveFailures: 2,
      buildId: '2.0.3·55',
    }),
  })
  const primaryStore = createMapSecureStore({
    [backupRestoreMod.LEGACY_FAILED_AUTO_BACKUP_KEY]: JSON.stringify({
      capturedAt: 1_797_100_000_000,
      failedAt: 1_797_142_757_000,
      buildId: '2.0.3·55',
      reason: 'backup-unknown',
    }),
  })
  let retried = 0
  const sharedCalls = []

  const handles = nativeHandlesMod.loadJingluoNativeHandles({
    legacyFilesDir: async () => '/data/user/0/com.jingluo.app/files',
    legacyBackupList: async () => [
      { name: 'status.json', sizeBytes: 120, mtimeMs: 1_797_100_000_000 },
      { name: 'b-20261210T010000000Z.manifest.json', sizeBytes: 420, mtimeMs: 1_797_000_000_000 },
      { name: 'b-20261210T010000000Z.zip', sizeBytes: 12 * 1024 * 1024, mtimeMs: 1_797_000_000_000 },
      { name: 'b-20261212T080000000Z.attachments.zip', sizeBytes: 5 * 1024 * 1024, mtimeMs: 1_797_100_000_000 },
      { name: 'b-20261212T080000000Z.zip', sizeBytes: 78 * 1024 * 1024, mtimeMs: 1_797_100_000_000 },
      { name: 'b-20261212T090000000Z.zip.part', sizeBytes: 1024, mtimeMs: 1_797_110_000_000 },
    ],
    legacyBackupRead: async () => null,
    legacyBackupSha256: async () => null,
    legacyBackupExportToCache: async (_dir, name) => ({
      uri: `file:///data/user/0/com.jingluo.app/cache/legacy-backup-exports/${name}`,
      name,
      sizeBytes: 78 * 1024 * 1024,
    }),
  })

  const surface = recoverySurfaceMod.createLegacyRecoverySurface({
    isolatedWorkspace: true,
    retryBoot: () => {
      retried += 1
    },
    controlStore,
    primaryStore,
    resolveNativeBackup: () => handles.legacyBackup,
    shareFile: async (payload) => {
      sharedCalls.push(payload)
      return true
    },
  })

  const listed = await surface.listLegacyAutoBackups()
  assert.deepEqual(
    listed.map((item) => item.name),
    ['b-20261212T080000000Z.zip', 'b-20261210T010000000Z.zip'],
    '仅列出正式主备份 b-*.zip（排除 attachments.zip / manifest / status / .part）且按最新时间倒序排列',
  )

  const exported = await surface.exportLegacyAutoBackup()
  assert.deepEqual(exported, {
    shared: true,
    fileName: 'b-20261212T080000000Z.zip',
    sizeBytes: 78 * 1024 * 1024,
  })
  assert.equal(sharedCalls.length, 1)
  assert.match(sharedCalls[0].uri, /file:\/\/\/.*b-20261212T080000000Z\.zip$/)

  await surface.retryPrimaryRecovery()
  assert.equal(retried, 1)
  assert.equal(await controlStore.get(recovery.RECOVERY_REPROBE_BACKOFF_KEY), null)
  assert.equal(await primaryStore.get(backupRestoreMod.LEGACY_FAILED_AUTO_BACKUP_KEY), null)

  const addedKeys = [
    'isolatedRecoveryTitle',
    'isolatedRecoveryDescription',
    'isolatedRecoveryRetryAction',
    'legacyAutoBackupExportLabel',
    'legacyAutoBackupExportDescription',
    'legacyAutoBackupExportAction',
    'legacyAutoBackupExportBusy',
    'legacyAutoBackupExportDoneShared',
    'legacyAutoBackupExportDoneCached',
  ]
  for (const key of addedKeys) {
    assert.equal(typeof zh[key], 'string', `zh.ts 缺少 ${key}`)
    assert.equal(typeof en[key], 'string', `en.ts 缺少 ${key}`)
    assert.deepEqual(compactionCopy.scanMisleadingClaims(zh[key]), [], `zh.${key} 不可含虚假/绝对化承诺词`)
    assert.deepEqual(compactionCopy.scanMisleadingClaims(en[key]), [], `en.${key} 不可含虚假/绝对化承诺词`)
  }
})

test('6. 华为自动备份恢复兜底、未知异常不锁冷却、detailCode 透传与工单诊断可见性', async (t) => {
  const setId = 'b-20261213T080000000Z'
  const capturedAt = Date.parse('2026-12-13T08:00:00.000Z')
  const session = {
    id: 'huawei-s1',
    title: '华为平板旧版会话',
    pinned: false,
    current_message_id: 2,
    inserted_at: '2026-12-13T07:50:00.000Z',
    updated_at: '2026-12-13T07:59:00.000Z',
    messages: [
      {
        id: 1,
        parent_id: null,
        role: 'USER',
        status: 'FINISHED',
        thinking_enabled: false,
        search_enabled: false,
        accumulated_token_usage: 0,
        inserted_at: '2026-12-13T07:50:00.000Z',
        fragments: [{ type: 'REQUEST', content: '确认自动备份恢复不会因磁盘读数 null 失败' }],
      },
      {
        id: 2,
        parent_id: 1,
        role: 'ASSISTANT',
        status: 'FINISHED',
        thinking_enabled: false,
        search_enabled: false,
        accumulated_token_usage: 21,
        inserted_at: '2026-12-13T07:50:05.000Z',
        fragments: [{ type: 'RESPONSE', content: '已走 Kotlin usableSpace 兜底完成恢复。' }],
      },
    ],
  }
  const mainZip = buildStoreZip([
    { path: 'manifest.json', bytes: JSON.stringify({ export_format_version: 3 }) },
    { path: 'chat_sessions/huawei-s1.json', bytes: JSON.stringify(session) },
    {
      path: 'chat_session_index.json',
      bytes: JSON.stringify([
        {
          id: session.id,
          title: session.title,
          pinned: session.pinned,
          message_count: 2,
          inserted_at: session.inserted_at,
          updated_at: session.updated_at,
        },
      ]),
    },
  ])
  const archiveSha = sha256HexNode(mainZip)
  const manifestBytes = encoder.encode(
    JSON.stringify({
      backup_format_version: 1,
      id: setId,
      created_at_utc: '2026-12-13T08:00:00.000Z',
      archive: { name: `${setId}.zip`, size_bytes: mainZip.length, sha256: archiveSha },
      attachments: null,
      data_summary: { sessions: 1, attachments: 0 },
      verified: true,
      origin: 'auto',
    }),
  )
  const files = new Map([
    [`${setId}.manifest.json`, manifestBytes],
    [`${setId}.zip`, mainZip],
  ])
  const backup = await legacyBackupArchiveMod.readLegacyBackupSet({
    dir: {
      list: async () =>
        [...files.entries()].map(([name, bytes]) => ({
          name,
          sizeBytes: bytes.byteLength,
          mtimeMs: capturedAt,
        })),
      read: async (name) => files.get(name) ?? null,
    },
    digest: sha256HexNode,
  })
  assert.equal(backup.state, 'valid')

  const folder = mkdtempSync(path.join(tmpdir(), 'jingluo-huawei-backup-'))
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  const mainPath = path.join(folder, 'jingluo-main.db')
  const stageName = '.jingluo-restore-huawei.db'
  const stagePath = path.join(folder, stageName)
  const native = {
    inspectBackupRestoreTarget: async () => (existsSync(mainPath) ? 1 : 'absent'),
    createBackupRestoreStage: async () => stageName,
    publishBackupRestoreStage: async () => {
      linkSync(stagePath, mainPath)
    },
    discardBackupRestoreStage: async () => rmSync(stagePath, { force: true }),
  }

  let storedFailedRaw = null
  const failedBackupStore = {
    read: async () => storedFailedRaw,
    write: async (value) => {
      storedFailedRaw = value
    },
    remove: async () => {
      storedFailedRaw = null
    },
  }
  const nowMs = capturedAt + 60_000

  // (a) 裸 Node 下 expo-file-system 返回 null；不传 freeBytes 且无 fallback 时返回 backup-import-unknown，
  // 且绝不写入 6 小时冷却记录（避免临时环境异常锁死自动恢复）。
  const restoreWithoutFallback = backupRestoreMod.createNativeLegacyBackupRestore({
    directory: folder,
    databaseName: 'jingluo-main.db',
    native,
    scopeId: 'device',
    openStage: async ({ databaseName }) => createNodeSqliteDriver(new DatabaseSync(path.join(folder, databaseName))),
    failedBackupStore,
    buildId: '2.0.3·56',
    now: () => nowMs,
  })
  assert.deepEqual(await restoreWithoutFallback.restore(backup), {
    status: 'failed',
    reason: 'backup-import-unknown',
  })
  assert.equal(storedFailedRaw, null, 'backup-import-unknown 不可触发 6 小时冷却写入')
  assert.equal(await restoreWithoutFallback.shouldAttemptAutoRestore(capturedAt), true)

  // (b) 确定性损坏（backup-session-count-mismatch）仍写入冷却锁。
  const mismatchedBackup = {
    ...backup,
    counts: { ...backup.counts, sessions: 99 },
  }
  const restoreMismatch = backupRestoreMod.createNativeLegacyBackupRestore({
    directory: folder,
    databaseName: 'jingluo-main.db',
    native,
    scopeId: 'device',
    openStage: async ({ databaseName }) => createNodeSqliteDriver(new DatabaseSync(path.join(folder, databaseName))),
    fallbackUsableSpaceBytes: async () => 128 * 1024 * 1024,
    failedBackupStore,
    buildId: '2.0.3·56',
    now: () => nowMs,
  })
  assert.deepEqual(await restoreMismatch.restore(mismatchedBackup), {
    status: 'failed',
    reason: 'backup-session-count-mismatch',
  })
  assert.notEqual(storedFailedRaw, null, '确定性数量不一致仍须记录冷却避免无限重试坏归档')
  assert.equal(await restoreMismatch.shouldAttemptAutoRestore(capturedAt), false)

  // (c) 传入 fallbackUsableSpaceBytes（模拟 Kotlin filesDir.usableSpace）时，即便 expo-file-system 为 null 也能无损恢复并清除冷却记录。
  let fallbackCalled = 0
  const restoreWithFallback = backupRestoreMod.createNativeLegacyBackupRestore({
    directory: folder,
    databaseName: 'jingluo-main.db',
    native,
    scopeId: 'device',
    openStage: async ({ databaseName }) => createNodeSqliteDriver(new DatabaseSync(path.join(folder, databaseName))),
    fallbackUsableSpaceBytes: async () => {
      fallbackCalled += 1
      return 128 * 1024 * 1024
    },
    failedBackupStore,
    buildId: '2.0.3·56',
    now: () => nowMs,
  })
  const okOutcome = await restoreWithFallback.restore(backup)
  assert.equal(okOutcome.status, 'restored')
  assert.equal(okOutcome.sessionCount, 1)
  assert.ok(fallbackCalled >= 1, '必须调用 fallbackUsableSpaceBytes 兜底磁盘余量')
  assert.equal(storedFailedRaw, null, '恢复成功后应清理旧失败记录')

  // (d) runBackupRestoreBoot 在保持 code='backup-restore-failed' 兼容的同时透传 detailCode。
  const offerDecision = {
    action: 'offer-restore-from-backup',
    backupCapturedAt: capturedAt,
  }
  const refusedFailed = await firstRunChoiceMod.runBackupRestoreBoot({
    decision: offerDecision,
    restore: {
      restore: async () => ({ status: 'failed', reason: 'backup-publish-failed' }),
    },
  })
  assert.equal(refusedFailed.kind, 'refused')
  assert.equal(refusedFailed.code, 'backup-restore-failed')
  assert.equal(refusedFailed.detailCode, 'backup-publish-failed')

  const refusedThrew = await firstRunChoiceMod.runBackupRestoreBoot({
    decision: offerDecision,
    restore: {
      restore: async () => {
        throw new Error('boom')
      },
    },
  })
  assert.equal(refusedThrew.kind, 'refused')
  assert.equal(refusedThrew.code, 'backup-restore-failed')
  assert.equal(refusedThrew.detailCode, 'backup-restore-threw')

  // (e) recentSanitizedEvents 在 startup 事件中携带脱敏诊断标签（sub/isolated/reason/bridge/target/backup）。
  const diagStore = createMapSecureStore()
  await startupDiagMod.startupFeedbackDiagnostics.attach(diagStore)
  await startupDiagMod.startupFeedbackDiagnostics.record({
    outcome: 'blocked',
    stage: 'assemble',
    subStage: 'legacy-gate',
    failureCode: 'legacy-store-probe-failed-backup-available',
    retry: false,
    isolated: true,
    buildVersion: '2.0.3',
    buildNumber: '56',
    legacyProbe: {
      nativeReason: 'webview-load-failed',
      nativeBridgeCode: 'timeout',
      nativeStage: 'webview-exchange',
      gatePhase: 'probe-failed',
      gateTrace: ['check-migration-marker', 'probe-legacy-store'],
      backupStatus: 'available',
      targetStatus: 'absent',
    },
  })
  const startupEvents = recentBugDiagMod.recentBugDiagnostics
    .recentSanitizedEvents(30)
    .filter((item) => item.source === 'startup')
  const latestStartup = startupEvents[startupEvents.length - 1]
  assert.ok(latestStartup, '应包含 startup 脱敏诊断事件')
  assert.match(latestStartup.message, /assemble:legacy-store-probe-failed-backup-available/)
  assert.match(latestStartup.message, /\bsub=legacy-gate\b/)
  assert.match(latestStartup.message, /\bisolated=true\b/)
  assert.match(latestStartup.message, /\breason=webview-load-failed\b/)
  assert.match(latestStartup.message, /\bbridge=timeout\b/)
  assert.match(latestStartup.message, /\btarget=absent\b/)
  assert.match(latestStartup.message, /\bbackup=available\b/)

  // (f) 静态核验 Kotlin 发布容错、_layout 接入与 jingluo-native React Android 编译依赖。
  const publicationKt = readRepo(
    'apps/mobile/modules/jingluo-native/android/src/main/java/expo/modules/jingluonative/LegacyBackupPublication.kt',
  )
  const layout = readRepo('apps/mobile/app/_layout.tsx')
  const nativeGradle = readRepo('apps/mobile/modules/jingluo-native/android/build.gradle')

  assert.match(publicationKt, /error\.errno == OsConstants\.EPERM/)
  assert.match(publicationKt, /error\.errno == OsConstants\.EOPNOTSUPP/)
  assert.match(publicationKt, /check\(absent\(file\)\)/)
  assert.match(publicationKt, /staging\.renameTo\(file\)/)
  assert.match(publicationKt, /OsConstants\.EINVAL/)
  assert.match(layout, /fallbackUsableSpaceBytes:\s*nativeHandles\.legacyUsableSpaceBytes/)
  assert.match(layout, /app\.boot\.backup_restore_failed/)
  assert.match(layout, /app\.boot\.backup_restore_skipped/)
  assert.match(nativeGradle, /com\.facebook\.react:react-android/)
})
