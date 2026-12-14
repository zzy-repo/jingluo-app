// [layer: unit | 依赖: node:sqlite + 纯内存替身 | 耗时: <3s]
//
// 2.0.2 旧版升级首启主动继承选择机制、华为系列「本机装配未完成，输入已关闭」（isolated-merge-failed & restored-from-backup）与三大迁移痛点回归测试：
//   1. 首启主动选择闭环（`createLegacyInheritChoiceStore` + `shouldPromptLegacyInheritChoice`）：
//      首次安装/覆盖升级及此前被旧包暂置入隔离区的设备均弹出选择卡片，已迁移/已有会话/已选 `skip` 零打扰秒过；
//   2. 选择继承但未拿到旧信息（`absent` 或 `unreadable`）时，`reportLegacyInheritMissToBackend` 自动构造诊断包
//      直连 `POST /api/v1/feedback` 入库，且超时有界（绝不阻塞用户转正进入正常主库聊天）；
//   3. 大库流式封存检查点（`legacy-import/checkpoint-v1.json`）断点续传：中途在主库落定前中断后，
//      第二次启动 `prepareOversizeLegacyStartup` 0 次 `native.open` 直接 0ms 复用已校验 `.blob` 原件与快照，并在 `clean()` 后彻底清空；
//   4. 峰值空间门槛与报错透明化：原生帧/跨内核镜像余量降为 16 MiB，主库已暂存原件字节抵扣（保留 24 MiB 物理余量底线），
//      以及 `insufficient-space`（含 `observedBytes` / `limitBytes`）跨层透传提取；
//   5. 任意厂商定制主进程 WebView 根目录（`^app_[a-z0-9]+_webview$` 及 `app_xwalkcore` / `app_tbs` / `app_ucmsdk`）识别与镜像放行，
//      抽屉展开时首页隐藏恢复横幅消除双层叠影，新增词条通过零误导承诺扫描；
//   6. 真机工单 `assemble:isolated-merge-failed` 1:1 复现回归：真实 `createNativeSecureStore`（无 `listKeys`）下
//      `mergeIsolatedWorkspaceIntoPrimary` 零异常合入会话，并自动捞回无索引历史模型 Key、自定义渠道 Key 与多账号登录索引；
//   7. `createIndexedNativeSecureStore` 写同步索引、历史键回填与华为 Keystore 硬件不可用平滑内存降级；
//   8. 华为 2.0.2 自动备份恢复（`legacy_backup_recovery_v1` / `restored-from-backup`）叠加 `probe-failed` 时，
//      主库见证与 `_layout.tsx` 装配豁免确保 F15 `classifyLaunch` 命中 `migrated` 而绝不反杀进只读模式。
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

import { inlineModule, installEndpointsGlobals, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'
import { createMemoryDurablePort } from '../helpers/memory-durable-port.mjs'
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

const inheritChoiceMod = await loadTsModule('apps/mobile/src/shell/adapters/legacyInheritChoice.ts')
const stageErrorMod = await loadTsModule('apps/mobile/src/shell/adapters/legacyStageError.ts')
const nativeStageMod = await loadTsModule('apps/mobile/src/shell/adapters/legacyIdbNativeStage.ts')
const startupAuditMod = await loadTsModule('apps/mobile/src/shell/adapters/legacyIdbStartupAudit.ts')
const migrationSqliteMod = await loadTsModule('apps/mobile/src/shell/adapters/migrationBridgeSqlite.ts')
const rescueEvidenceMod = await loadTsModule('apps/mobile/src/shell/startupRescueEvidence.ts')
const recoverySurfaceMod = await loadTsModule('apps/mobile/src/shell/adapters/legacyRecoverySurface.ts')
const recoveryWorkspaceMod = await loadTsModule('apps/mobile/src/shell/adapters/recoveryWorkspace.ts')
const secureStoreNativeMod = await loadTsModule('apps/mobile/src/infrastructure/platform/native/secureStoreNative.ts')
const settingsMaintenanceMod = await loadTsModule('apps/mobile/src/presentation/settings/useSettingsMaintenance.ts')
const productionAssemblyMod = await loadTsModule('apps/mobile/src/shell/adapters/productionAssembly.ts')
const dbSchemaMod = await loadTsModule('packages/infrastructure/src/storage/sqlite/dbSchema.ts')
const repoMod = await loadTsModule('packages/infrastructure/src/storage/sqlite/repository.ts')
const launchMod = await loadTsModule('packages/infrastructure/src/migration/boot/launch.ts')
const compactionCopyMod = await loadTsModule('apps/mobile/src/presentation/chat/compactionCopy.ts')
const testIdsMod = await loadTsModule('packages/ui-native/src/testIDs.ts')
const { zh } = await loadTsModule('src/i18n/zh.ts')
const { en } = await loadTsModule('src/i18n/en.ts')

const packet = (unit, data) => [
  {
    unit,
    part: 0,
    end: true,
    data: Buffer.from(JSON.stringify(data)).toString('base64'),
  },
]

const createFakeExpoSecureModule = () => {
  const storage = new Map()
  return {
    storage,
    module: {
      getItemAsync: async (k) => (storage.has(k) ? storage.get(k) : null),
      setItemAsync: async (k, v) => {
        storage.set(k, v)
      },
      deleteItemAsync: async (k) => {
        storage.delete(k)
      },
    },
  }
}

test('1. 首启主动选择存储与 shouldPromptLegacyInheritChoice 门禁决策表（含旧隔离区升级选择权）', async () => {
  let rawCell = null
  const store = inheritChoiceMod.createLegacyInheritChoiceStore({
    read: async () => rawCell,
    write: async (val) => {
      rawCell = val
    },
    remove: async () => {
      rawCell = null
    },
    now: () => 1_765_000_123_000,
  })

  assert.equal(await store.read(), null)

  // 首次进入新版：未记录选择、无迁移收据、主库 absent -> 必须弹窗让用户选择
  assert.equal(
    inheritChoiceMod.shouldPromptLegacyInheritChoice({
      recordedChoice: null,
      migrationMigrated: false,
      freshInstallConfirmed: false,
      targetStatus: 'absent',
      isolatedSelected: false,
    }),
    true,
  )

  // 此前被旧包暂置入隔离工作区（isolatedSelected: true）但尚未做过选择且主库未建库 -> 升级后同样弹出选择卡片赋予转正出口
  assert.equal(
    inheritChoiceMod.shouldPromptLegacyInheritChoice({
      recordedChoice: null,
      migrationMigrated: false,
      freshInstallConfirmed: false,
      targetStatus: 'absent',
      isolatedSelected: true,
    }),
    true,
  )

  // 持久化写入 skip 后再读取，损坏数据自动回退 null
  const saved = await store.write('skip')
  assert.equal(saved.choice, 'skip')
  assert.equal((await store.read())?.choice, 'skip')

  // 已做过显式选择（skip 或 inherit）-> 不再弹窗
  for (const choice of ['skip', 'inherit']) {
    assert.equal(
      inheritChoiceMod.shouldPromptLegacyInheritChoice({
        recordedChoice: choice,
        migrationMigrated: false,
        freshInstallConfirmed: false,
        targetStatus: 'absent',
        isolatedSelected: true,
      }),
      false,
    )
  }

  // 老用户已完成迁移 / 主库已有会话 / 已有新装收据且主库 empty -> 全部零打扰放行
  assert.equal(
    inheritChoiceMod.shouldPromptLegacyInheritChoice({
      recordedChoice: null,
      migrationMigrated: true,
      freshInstallConfirmed: false,
      targetStatus: 'empty',
      isolatedSelected: false,
    }),
    false,
  )
  assert.equal(
    inheritChoiceMod.shouldPromptLegacyInheritChoice({
      recordedChoice: null,
      migrationMigrated: false,
      freshInstallConfirmed: false,
      targetStatus: 'has-sessions',
      isolatedSelected: false,
    }),
    false,
  )
  assert.equal(
    inheritChoiceMod.shouldPromptLegacyInheritChoice({
      recordedChoice: null,
      migrationMigrated: false,
      freshInstallConfirmed: true,
      targetStatus: 'empty',
      isolatedSelected: false,
    }),
    false,
  )

  rawCell = '{"corrupt":true}'
  assert.equal(await store.read(), null)
  await store.clear()
  assert.equal(rawCell, null)
})

test('2. 选择继承但未拿到旧信息（absent / unreadable）自动直连 POST /api/v1/feedback 上报且超时不阻塞', async () => {
  const capturedRequests = []
  const mockNetwork = {
    fetchJson: async (req) => {
      capturedRequests.push(req)
      return {
        status: 200,
        headers: { 'content-type': 'application/json' },
        data: { ok: true, id: `fb-${capturedRequests.length}` },
      }
    },
    openSse: () => {
      throw new Error('unexpected sse')
    },
  }

  const absentRes = await inheritChoiceMod.reportLegacyInheritMissToBackend({
    network: mockNetwork,
    baseUrl: 'https://api.jingluo.test',
    appVersion: '2.0.3',
    versionCode: 57,
    platform: 'android',
    missKind: 'absent',
    subStage: 'legacy-gate',
    backupStatus: 'none',
    now: () => 1_765_000_000_000,
  })
  assert.equal(absentRes.submitted, true)
  assert.equal(absentRes.receiptId, 'fb-1')
  assert.equal(capturedRequests.length, 1)
  assert.equal(capturedRequests[0].url, 'https://api.jingluo.test/api/v1/feedback')
  assert.equal(capturedRequests[0].method, 'POST')
  assert.ok(Buffer.byteLength(capturedRequests[0].body, 'utf8') < 180 * 1024)
  const absentPayload = JSON.parse(capturedRequests[0].body)
  assert.equal(absentPayload.category, 'bug')
  assert.match(absentPayload.content, /\[auto-legacy-inherit-miss\].*kind=absent/)

  const unreadableRes = await inheritChoiceMod.reportLegacyInheritMissToBackend({
    network: mockNetwork,
    baseUrl: 'https://api.jingluo.test',
    appVersion: '2.0.3',
    versionCode: 57,
    platform: 'android',
    missKind: 'unreadable',
    failureCode: 'legacy-store-probe-failed-backup-unknown',
    subStage: 'legacy-gate',
    rescueEvidence: {
      nativeBridgeCode: 'identity-uncertain',
      gatePhase: 'probe-failed',
    },
    now: () => 1_765_000_005_000,
  })
  assert.equal(unreadableRes.submitted, true)
  assert.equal(unreadableRes.receiptId, 'fb-2')
  const unreadablePayload = JSON.parse(capturedRequests[1].body)
  assert.match(unreadablePayload.content, /kind=unreadable/)
  assert.equal(unreadablePayload.diagnostics.bootStatus, 'legacy-inherit-miss:unreadable')

  const hungNetwork = {
    fetchJson: () => new Promise(() => {}),
    openSse: () => {
      throw new Error('unexpected')
    },
  }
  const t0 = Date.now()
  const timeoutRes = await inheritChoiceMod.reportLegacyInheritMissToBackend({
    network: hungNetwork,
    baseUrl: 'https://api.jingluo.test',
    missKind: 'absent',
    maxBlockingMs: 40,
  })
  const elapsed = Date.now() - t0
  assert.equal(timeoutRes.submitted, false)
  assert.ok(elapsed < 500, `超时保护必须在毫秒级释放 UI，实际耗时 ${elapsed}ms`)
})

test('3. 大库封存检查点（legacy-import/checkpoint-v1.json）断点续传：第二次启动 0 次 WebView 打开即秒级恢复，clean() 后彻底清空', async () => {
  const durable = createMemoryDurablePort()
  const files = durable.port
  const richFilePort = {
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
  }

  const attachmentBytes = Buffer.from('jingluo-202-large-novel-attachment-payload-bytes')
  const units = [
    packet('database', {
      dbName: 'chat-demo',
      version: 15,
      storeNames: ['sessions', 'sessionSummaries', 'files', 'appAssets'],
    }),
    packet('store', { name: 'sessions', keyPath: 'id' }),
    packet('row', {
      name: 'sessions',
      row: {
        id: 'sess-breakpoint-1',
        title: '十万字长篇设定集',
        createdAt: 1700000001000,
        updatedAt: 1700000002000,
        messages: [{ id: 'm1', role: 'user', content: '测试断点续传不丢一字', timestamp: 1700000001500 }],
      },
    }),
    packet('store', { name: 'sessionSummaries', keyPath: 'id' }),
    packet('row', {
      name: 'sessionSummaries',
      row: { id: 'sess-breakpoint-1', title: '十万字长篇设定集', createdAt: 1700000001000, updatedAt: 1700000002000 },
    }),
    packet('store', { name: 'files', keyPath: 'id' }),
    packet('row', {
      name: 'files',
      row: {
        id: 'file-att-1',
        name: 'worldbook.txt',
        mimeType: 'text/plain',
        size: attachmentBytes.byteLength,
        createdAt: 1700000001200,
      },
    }),
    packet('blob-meta', {
      name: 'files',
      key: 'file-att-1',
      field: 'blob',
      bytes: attachmentBytes.byteLength,
      mime: 'text/plain',
    }),
    [
      {
        unit: 'blob',
        part: 0,
        end: true,
        data: attachmentBytes.toString('base64'),
      },
    ],
    packet('store', { name: 'appAssets', keyPath: 'key' }),
  ]
  const frames = units.flat().map((u, seq) => JSON.stringify({ kind: 'legacy-idb-stage-v1', ok: true, seq, units: [u] }))
  const wire = frames.join('')
  const sourceDescriptor = { dbName: 'chat-demo', origin: 'https://localhost', locationId: 'app-webview-default' }

  let nativeOpenCalls = 0
  const firstRun = await startupAuditMod.prepareOversizeLegacyStartup(
    {
      open: async () => {
        nativeOpenCalls += 1
        return JSON.stringify({
          ok: true,
          stageHandle: '22222222-3333-4444-5555-666666666666',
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
    sourceDescriptor,
    richFilePort,
    undefined,
    undefined,
    {
      openDriver: async () => createNodeSqliteDriver(),
      deleteTempDatabase: async () => {},
    },
  )

  assert.equal(nativeOpenCalls, 1)
  assert.equal(firstRun.resumedFromCheckpoint, false)
  assert.equal(firstRun.sealedOriginalBytes, attachmentBytes.byteLength)
  assert.equal(await files.exists(startupAuditMod.LEGACY_SEALED_CHECKPOINT_PATH), true, '封存完成后必须落盘断点检查点')

  const secondRun = await startupAuditMod.prepareOversizeLegacyStartup(
    {
      open: async () => {
        nativeOpenCalls += 1
        throw new Error('命中有效封存检查点时严禁重新拉起隐藏 WebView')
      },
      pull: async () => {
        throw new Error('不应再次拉取帧')
      },
      release: async () => true,
    },
    sourceDescriptor,
    richFilePort,
    undefined,
    undefined,
    {
      openDriver: async () => {
        throw new Error('命中检查点时无需再开临时 SQLite 库')
      },
      deleteTempDatabase: async () => {},
    },
  )

  assert.equal(nativeOpenCalls, 1, '断点续传必须 0 次调用 native.open')
  assert.equal(secondRun.resumedFromCheckpoint, true)
  assert.equal(secondRun.recordCount, firstRun.recordCount)
  assert.equal(secondRun.sealedOriginalBytes, attachmentBytes.byteLength)

  const restoredSessions = await secondRun.source.readAll('sessions')
  assert.equal(restoredSessions.length, 1)
  assert.equal(restoredSessions[0].title, '十万字长篇设定集')
  const stagedLogicalPath = await secondRun.logicalPathOf('file-att-1')
  assert.ok(typeof stagedLogicalPath === 'string' && stagedLogicalPath.startsWith('legacy-import/'))
  const restoredBytes = await files.readBytes(stagedLogicalPath)
  assert.equal(restoredBytes.byteLength, attachmentBytes.byteLength)
  const restoredHash = await secondRun.source.hashOriginal('file-att-1')
  assert.equal(restoredHash?.sha256, sha256HexNode(attachmentBytes))

  await secondRun.clean()
  assert.equal(await files.exists(startupAuditMod.LEGACY_SEALED_CHECKPOINT_PATH), false)
  assert.deepEqual(durable.keysUnder('legacy-import'), [])
})

test('4. 峰值空间抵扣（保留 24 MiB 物理底线）与 insufficient-space 跨层字节提取', async () => {
  const MiB = 1024 * 1024

  const probeWithCredit = migrationSqliteMod.nativeAvailableDiskSpace(() => 40 * MiB, undefined, 90 * MiB)
  assert.equal(await probeWithCredit(), 130 * MiB)

  const probeBelowFloor = migrationSqliteMod.nativeAvailableDiskSpace(() => 18 * MiB, undefined, 90 * MiB)
  assert.equal(await probeBelowFloor(), 18 * MiB)

  assert.throws(
    () =>
      nativeStageMod.parseLegacyNativeStageReceipt(
        JSON.stringify({
          ok: false,
          code: 'insufficient-space',
          observedBytes: 11 * MiB,
          limitBytes: 16 * MiB,
          detail: 'usableSpace below 16 MiB stage floor',
        }),
      ),
    (err) => {
      assert.ok(err instanceof stageErrorMod.LegacyInsufficientSpaceError)
      const gap = stageErrorMod.extractLegacyInsufficientSpace(err)
      assert.deepEqual(gap, { availableBytes: 11 * MiB, requiredBytes: 16 * MiB })
      return true
    },
  )

  const evidence = rescueEvidenceMod.sanitizeStartupRescueEvidence({
    nativeBridgeCode: 'insufficient-space',
    observedBytes: 9 * MiB,
    limitBytes: 16 * MiB,
  })
  assert.equal(evidence.nativeBridgeCode, 'insufficient-space')
  assert.equal(evidence.observedBytes, 9 * MiB)
  assert.equal(evidence.limitBytes, 16 * MiB)

  const extractedFromWrapped = stageErrorMod.extractLegacyInsufficientSpace({
    code: 'legacy-store-unreadable',
    rescueEvidence: evidence,
  })
  assert.deepEqual(extractedFromWrapped, { availableBytes: 9 * MiB, requiredBytes: 16 * MiB })
})

test('5. 定制 WebView 主根目录动态识别、16 MiB 原生余量门槛、抽屉防叠影与 i18n 零误导扫描', async () => {
  const rootPkg = JSON.parse(readRepo('package.json'))
  assert.ok(rootPkg.androidVersionCode >= 57, 'androidVersionCode 必须 >= 57 以立即绕过 vc56 隔离区冷却锁')

  const evidenceKt = readRepo(
    'apps/mobile/modules/jingluo-native/android/src/main/java/expo/modules/jingluonative/LegacyIdbEvidence.kt',
  )
  const mirrorKt = readRepo(
    'apps/mobile/modules/jingluo-native/android/src/main/java/expo/modules/jingluonative/LegacyIdbCrossEngineMirror.kt',
  )
  const stageKt = readRepo(
    'apps/mobile/modules/jingluo-native/android/src/main/java/expo/modules/jingluonative/LegacyIdbNativeStage.kt',
  )
  const readerKt = readRepo(
    'apps/mobile/modules/jingluo-native/android/src/main/java/expo/modules/jingluonative/LegacyIdbWebViewReader.kt',
  )

  assert.match(evidenceKt, /VENDOR_PRIMARY_WEBVIEW_REGEX\s*=\s*Regex\("\^app_\[a-z0-9\]\+_webview\$"\)/)
  assert.match(evidenceKt, /"app_xwalkcore",\s*"app_tbs",\s*"app_ucmsdk"/)
  assert.match(mirrorKt, /MIN_MIRROR_FREE_BYTES\s*=\s*16L\s*\*\s*1024\s*\*\s*1024/)
  assert.match(stageKt, /MIN_STAGE_FREE_BYTES\s*=\s*16L\s*\*\s*1024\s*\*\s*1024/)
  assert.match(readerKt, /const val CODE_INSUFFICIENT_SPACE\s*=\s*"insufficient-space"/)

  const homeScreen = readRepo('apps/mobile/app/index.tsx')
  const drawerGlass = readRepo('apps/mobile/src/presentation/chat/ChatDrawer.tsx')
  const drawerClassic = readRepo('apps/mobile/src/presentation/chat/ChatDrawerClassic.tsx')
  assert.match(homeScreen, /!persistentSidebar\s*&&\s*!drawer\.mounted\s*\?[\s\S]*<LegacyRecoveryBanner\s+surface="home"/)
  assert.match(drawerGlass, /<LegacyRecoveryBanner\s+surface="drawer"/)
  assert.match(drawerClassic, /<LegacyRecoveryBanner\s+surface="drawer"/)
  assert.ok(
    drawerGlass.indexOf('<LegacyRecoveryBanner') > drawerGlass.indexOf('const topOverlay = (') &&
      drawerGlass.indexOf('<LegacyRecoveryBanner') < drawerGlass.indexOf('const bottomOverlay = ('),
  )
  assert.ok(drawerClassic.indexOf('<LegacyRecoveryBanner') < drawerClassic.lastIndexOf('<SectionList'))

  const surface = recoverySurfaceMod.createLegacyRecoverySurface({
    isolatedWorkspace: false,
    inheritMissReported: 'absent',
    retryBoot: () => {},
    controlStore: { get: async () => null, set: async () => {}, delete: async () => {} },
    primaryStore: { get: async () => null, set: async () => {}, delete: async () => {} },
    resolveNativeBackup: () => null,
  })
  assert.equal(surface.inheritMissReported, 'absent')

  const idValues = Object.values(testIdsMod.LEGACY_INHERIT_IDS)
  assert.equal(new Set(idValues).size, idValues.length)
  const requiredKeys = [
    'legacy.inheritChoiceTitle',
    'legacy.inheritChoiceBody',
    'legacy.inheritConfirmAction',
    'legacy.inheritSkipAction',
    'legacy.keepForegroundHint',
    'legacy.spaceBlockedTitle',
    'legacy.spaceBlockedDetail',
    'legacy.spaceRetryAction',
    'legacy.spaceSkipAction',
    'legacy.isolatedBannerTitle',
    'legacy.isolatedBannerBody',
    'legacy.isolatedBannerAutoReportedBody',
    'legacy.isolatedBannerRetryAction',
    'legacy.absentAutoReportedBanner',
  ]
  for (const key of requiredKeys) {
    assert.equal(typeof zh[key], 'string', `zh 缺少 ${key}`)
    assert.ok(zh[key].length > 0)
    assert.equal(typeof en[key], 'string', `en 缺少 ${key}`)
    assert.ok(en[key].length > 0)
    assert.deepEqual(compactionCopyMod.scanMisleadingClaims(zh[key]), [], `zh[${key}] 触发误导词扫描`)
    assert.deepEqual(compactionCopyMod.scanMisleadingClaims(en[key]), [], `en[${key}] 触发误导词扫描`)
  }
})

test('6. 真机工单 assemble:isolated-merge-failed 1:1 复现：裸 createNativeSecureStore（无 listKeys）下合并会话与无索引历史凭证零崩溃', async (t) => {
  const primaryDriver = createNodeSqliteDriver()
  const isolatedDriver = createNodeSqliteDriver()
  t.after(async () => {
    await primaryDriver.close()
    await isolatedDriver.close()
  })
  await dbSchemaMod.applySqliteSchema(primaryDriver, { now: () => 1700000000000 })
  await dbSchemaMod.applySqliteSchema(isolatedDriver, { now: () => 1700000000000 })

  // 在隔离库写入用户在 vc56 临时空间期间产生的新聊天记录与自定义模型渠道设置
  const isolatedRepo = repoMod.createSqliteSessionRepository(isolatedDriver)
  await isolatedRepo.saveSession({
    id: 'hw-iso-session-1',
    title: '隔离区期间创作的章节',
    createdAt: 1700000010000,
    updatedAt: 1700000020000,
    rootMessageId: 'm-iso-1',
    messages: [
      {
        id: 'm-iso-1',
        role: 'user',
        content: '这章千万不能丢',
        files: [],
        createdAt: 1700000015000,
        parentId: null,
        selectedChildId: null,
      },
    ],
  })
  const insSetting = await isolatedDriver.prepare(
    'INSERT INTO settings (key, value, is_default, updated_at, schema_version) VALUES (?, ?, 0, ?, 1)',
  )
  await insSetting.run(['models.selection', JSON.stringify({ sourceId: 'custom-relay-1', modelId: 'deepseek-chat' }), 1700000018000])

  // 使用【真实的 createNativeSecureStore 且故意不传 listKeys】1:1 还原 vc56 崩溃现场！
  const fakeExpo = createFakeExpoSecureModule()
  const barePrimaryCreds = secureStoreNativeMod.createNativeSecureStore({
    module: fakeExpo.module,
    prefix: 'jingluo.secure',
  })
  const bareIsolatedCreds = secureStoreNativeMod.createNativeSecureStore({
    module: fakeExpo.module,
    prefix: recoveryWorkspaceMod.RECOVERY_WORKSPACE_CREDENTIAL_PREFIX,
  })

  // 确认裸实例调用 .keys() 确实会抛 SecureStoreError('unavailable')
  await assert.rejects(() => bareIsolatedCreds.keys(), /cannot enumerate keys/)

  // 模拟用户在 vc56 隔离区配置的官方 Key、自定义中转 Key 与登录账号会话
  await bareIsolatedCreds.set('jingluo.models.credential.deepseek', 'ds-user-token-from-isolated')
  await bareIsolatedCreds.set('jingluo.models.credential.custom-relay-1', 'relay-token-from-isolated')
  await bareIsolatedCreds.set('jingluo.acct.v1.index', JSON.stringify(['acct-iso']))
  await bareIsolatedCreds.set('jingluo.acct.v1.session.acct-iso', '{"token":"iso-jwt"}')
  // 主区已有一个老账号索引，验证双账号索引自动并集不丢失
  await barePrimaryCreds.set('jingluo.acct.v1.index', JSON.stringify(['acct-primary']))

  const report = await recoveryWorkspaceMod.mergeIsolatedWorkspaceIntoPrimary({
    primaryDriver,
    isolatedDriver,
    primaryCredentials: barePrimaryCreds,
    isolatedCredentials: bareIsolatedCreds,
  })

  assert.equal(report.mergedSessions, 1, '隔离区聊天会话必须 100% 合入主库')
  assert.ok(report.mergedCredentialKeys >= 4, '即使无 listKeys 索引也必须捞回已知渠道、自定义渠道与登录态')

  const primaryRepo = repoMod.createSqliteSessionRepository(primaryDriver)
  const mergedSession = await primaryRepo.loadSession('hw-iso-session-1')
  assert.equal(mergedSession?.title, '隔离区期间创作的章节')
  assert.equal(mergedSession?.messages[0]?.content, '这章千万不能丢')
  assert.equal(await barePrimaryCreds.get('jingluo.models.credential.deepseek'), 'ds-user-token-from-isolated')
  assert.equal(await barePrimaryCreds.get('jingluo.models.credential.custom-relay-1'), 'relay-token-from-isolated')
  assert.equal(await barePrimaryCreds.get('jingluo.acct.v1.session.acct-iso'), '{"token":"iso-jwt"}')
  assert.deepEqual(JSON.parse(await barePrimaryCreds.get('jingluo.acct.v1.index')), ['acct-iso', 'acct-primary'])

  // 同时验证设置页「重置模型 Key」在无 listKeys 的裸 SecureStore 下同样零崩溃清干净
  let erasedCustom = false
  const dangerous = settingsMaintenanceMod.createSettingsDangerousHandlers({
    container: {
      ports: {
        secureStore: barePrimaryCreds,
        features: {
          models: {
            catalog: { list: async () => [{ sourceId: 'custom-relay-1' }] },
            credentials: {
              erase: async (sourceId) => {
                erasedCustom = sourceId === 'custom-relay-1'
                await barePrimaryCreds.remove(`jingluo.models.credential.${sourceId}`)
              },
            },
          },
        },
      },
    },
    resetPreferences: () => undefined,
  })
  await dangerous.resetKey()
  assert.equal(erasedCustom, true)
  assert.equal(await barePrimaryCreds.get('jingluo.models.credential.deepseek'), null)
  assert.equal(await barePrimaryCreds.get('jingluo.models.credential.custom-relay-1'), null)

  // 同时核验 isolated-merge-failed 等装配错误码已进入恢复白名单，且 _layout.tsx 已全面切换为 createIndexedNativeSecureStore
  assert.equal(recoveryWorkspaceMod.canUseRecoveryWorkspaceFor('isolated-merge-failed'), true)
  assert.equal(recoveryWorkspaceMod.canUseRecoveryWorkspaceFor('environment-assembly-failed'), true)
  assert.equal(recoveryWorkspaceMod.canUseRecoveryWorkspaceFor('secure-store-unavailable'), true)
  const layoutSrc = readRepo('apps/mobile/app/_layout.tsx')
  assert.ok(!layoutSrc.includes('createNativeSecureStore('), '_layout.tsx 生产装配必须全面使用 createIndexedNativeSecureStore')
  assert.match(layoutSrc, /createIndexedNativeSecureStore\(/)
})

test('7. createIndexedNativeSecureStore 写同步索引、vc56 无索引键自动回填与华为 Keystore 硬件故障平滑内存降级', async () => {
  const fakeExpo = createFakeExpoSecureModule()
  // 先用老版裸 store 写入历史键（无 __jingluo_key_index_v1__）
  const legacyBare = secureStoreNativeMod.createNativeSecureStore({
    module: fakeExpo.module,
    prefix: 'jingluo.secure',
  })
  await legacyBare.set('jingluo.models.credential.openai', 'legacy-oa-token')

  // 升级后由 createIndexedNativeSecureStore 接管同一前缀
  const indexed = secureStoreNativeMod.createIndexedNativeSecureStore({
    module: fakeExpo.module,
    prefix: 'jingluo.secure',
  })
  await indexed.set('jingluo.models.credential.custom-v57', 'new-v57-token')
  const keys = await indexed.keys()
  assert.deepEqual(keys, [
    'jingluo.models.credential.custom-v57',
    'jingluo.models.credential.openai',
  ])
  assert.ok(!keys.includes(secureStoreNativeMod.NATIVE_SECURE_KEY_INDEX_SLOT))

  await indexed.remove('jingluo.models.credential.openai')
  assert.deepEqual(await indexed.keys(), ['jingluo.models.credential.custom-v57'])

  // 模拟鸿蒙容器 / 手机克隆后硬件 Keystore 彻底不可用（isAvailableAsync 返回 false）
  let degradedSignal = null
  const brokenHardwareStore = secureStoreNativeMod.createIndexedNativeSecureStore({
    module: {
      isAvailableAsync: async () => false,
      getItemAsync: async () => {
        throw new Error('KeyStoreException')
      },
      setItemAsync: async () => {
        throw new Error('KeyStoreException')
      },
      deleteItemAsync: async () => {
        throw new Error('KeyStoreException')
      },
    },
    onDegraded: (reason) => {
      degradedSignal = reason
    },
  })
  await brokenHardwareStore.set('boot.test.slot', 'alive-in-memory')
  assert.equal(await brokenHardwareStore.get('boot.test.slot'), 'alive-in-memory')
  assert.deepEqual(await brokenHardwareStore.keys(), ['boot.test.slot'])
  assert.equal(degradedSignal, 'secureStoreHardwareFallback')
})

test('8. 华为 2.0.2 自动备份恢复（legacy_backup_recovery_v1）叠加 WebView probe-failed 时 F15 状态机直达 migrated 稳态而非只读恢复态', async (t) => {
  const driver = createNodeSqliteDriver()
  t.after(async () => {
    await driver.close()
  })
  await dbSchemaMod.applySqliteSchema(driver, { now: () => 1700000000000 })
  await driver.exec(`CREATE TABLE legacy_backup_recovery_v1 (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    set_id TEXT NOT NULL,
    archive_sha256 TEXT NOT NULL,
    attachments_sha256 TEXT,
    captured_at INTEGER NOT NULL,
    session_count INTEGER NOT NULL
  )`)
  const stmt = await driver.prepare('INSERT INTO legacy_backup_recovery_v1 VALUES (1, ?, ?, NULL, ?, ?)')
  await stmt.run(['b-202', 'a'.repeat(64), 1700000099000, 12])

  const slot = productionAssemblyMod.createDefaultSqliteSlotPorts(driver)
  const witness = await slot.witness()
  assert.equal(witness.hasData, true)
  assert.equal(witness.committedAt, '1700000099000')

  // 验证 _layout.tsx 为 restored-from-backup 与 legacy-absent-verified 均注入了 createAbsentLegacyIdbSlotPorts
  const layoutSrc = readRepo('apps/mobile/app/_layout.tsx')
  assert.match(
    layoutSrc,
    /gatePath\s*===\s*'fresh-install-record'\s*\|\|\s*gatePath\s*===\s*'legacy-absent-verified'\s*\|\|\s*gatePath\s*===\s*'restored-from-backup'/,
  )

  const absentSlot = productionAssemblyMod.createAbsentLegacyIdbSlotPorts(12)
  const sourceSnap = await absentSlot.sourceSnapshot()
  const decision = launchMod.classifyLaunch({
    state: { kind: 'absent' },
    journal: { kind: 'absent' },
    witness,
    source: sourceSnap,
  })
  assert.equal(decision.state, 'migrated')
  assert.equal(decision.recovery.readOnly, false)
})

test('9. 迁移失败兜底不再错标成 skip：支持同版本横幅重试、跨版本自动续迁及空库误标 skip 自愈', async () => {
  let rawCell = null
  const store = inheritChoiceMod.createLegacyInheritChoiceStore({
    read: async () => rawCell,
    write: async (val) => {
      rawCell = val
    },
    remove: async () => {
      rawCell = null
    },
    now: () => 1_765_000_999_000,
  })

  // 1) 回写带 reason/buildId 的兜底失败记录
  const fallbackRec = await store.write('inherit', { reason: 'fallback', buildId: '2.0.3·58' })
  assert.equal(fallbackRec.choice, 'inherit')
  assert.equal(fallbackRec.reason, 'fallback')
  assert.equal(fallbackRec.buildId, '2.0.3·58')
  assert.deepEqual(await store.read(), fallbackRec)

  // 同构建冷启动：走 open-fallback-banner（秒进首页 + 显示重试横幅），绝不写成 skip
  const sameBuild = await inheritChoiceMod.resolveEmptyTargetInheritRecovery({
    savedRecord: fallbackRec,
    sqliteSettledSkip: false,
    migrationMigrated: false,
    freshInstallConfirmed: false,
    hasBackupRecovery: false,
    isolatedSelected: false,
    targetStatus: 'empty',
    currentBuildId: '2.0.3·58',
    hasLegacyOnDisk: async () => {
      throw new Error('should not inspect disk on fallback state')
    },
  })
  assert.equal(sameBuild.action, 'open-fallback-banner')

  // 跨构建升级：自动重进迁移门禁
  const upgraded = await inheritChoiceMod.resolveEmptyTargetInheritRecovery({
    savedRecord: fallbackRec,
    sqliteSettledSkip: false,
    migrationMigrated: false,
    freshInstallConfirmed: false,
    hasBackupRecovery: false,
    isolatedSelected: false,
    targetStatus: 'empty',
    currentBuildId: '2.0.3·59',
    hasLegacyOnDisk: async () => false,
  })
  assert.equal(upgraded.action, 'auto-retry-inherit')

  // 2) 老版本 Bug 写坏的 skip（无 reason='user'），空库且磁盘确实仍有旧库/自动备份 -> 自愈清除并重新弹出继承提示
  const legacyPoisonedSkip = await store.write('skip')
  assert.equal(legacyPoisonedSkip.reason, undefined)
  let diskProbed = 0
  const poisonedHit = await inheritChoiceMod.resolveEmptyTargetInheritRecovery({
    savedRecord: legacyPoisonedSkip,
    sqliteSettledSkip: true,
    migrationMigrated: false,
    freshInstallConfirmed: false,
    hasBackupRecovery: false,
    isolatedSelected: false,
    targetStatus: 'empty',
    currentBuildId: '2.0.3·58',
    hasLegacyOnDisk: async () => {
      diskProbed += 1
      return true
    },
  })
  assert.equal(diskProbed, 1)
  assert.equal(poisonedHit.action, 'clear-poisoned-skip-and-prompt')

  // 磁盘无任何旧库残留时，封存为真实用户 skip
  const poisonedAbsent = await inheritChoiceMod.resolveEmptyTargetInheritRecovery({
    savedRecord: legacyPoisonedSkip,
    sqliteSettledSkip: false,
    migrationMigrated: false,
    freshInstallConfirmed: false,
    hasBackupRecovery: false,
    isolatedSelected: false,
    targetStatus: 'empty',
    currentBuildId: '2.0.3·58',
    hasLegacyOnDisk: async () => false,
  })
  assert.equal(poisonedAbsent.action, 'seal-user-skip')

  // 3) 真实用户明确选择的 skip（reason='user'）零打扰跳过，不触发磁盘检查
  const explicitUserSkip = await store.write('skip', { reason: 'user', buildId: '2.0.3·58' })
  const userSkipRes = await inheritChoiceMod.resolveEmptyTargetInheritRecovery({
    savedRecord: explicitUserSkip,
    sqliteSettledSkip: true,
    migrationMigrated: false,
    freshInstallConfirmed: false,
    hasBackupRecovery: false,
    isolatedSelected: false,
    targetStatus: 'empty',
    currentBuildId: '2.0.3·58',
    hasLegacyOnDisk: async () => {
      throw new Error('must not re-probe explicit user skip')
    },
  })
  assert.equal(userSkipRes.action, 'normal')

  // 4) 主库已有会话时，直接 normal 放行
  const populated = await inheritChoiceMod.resolveEmptyTargetInheritRecovery({
    savedRecord: legacyPoisonedSkip,
    sqliteSettledSkip: true,
    migrationMigrated: false,
    freshInstallConfirmed: false,
    hasBackupRecovery: false,
    isolatedSelected: false,
    targetStatus: 'has-sessions',
    currentBuildId: '2.0.3·58',
    hasLegacyOnDisk: async () => true,
  })
  assert.equal(populated.action, 'normal')
})
