// [layer: unit | 依赖: node:sqlite + 内存宿主替身 | 耗时: <3s]
// 华为/鸿蒙手机会话保留加固与 2.0.2 → 2.0.3 覆盖升级卡死自愈专项回归套件：
//   1. 华为手机克隆 Keystore 损坏槽位自愈（secureStoreNative）+ SQLite 库内 bridge_journal 提交见证回退自愈（withSqliteBackedMigrationMarker）；
//   2. 鸿蒙容器/华为应用分身 canonicalPath 兼容、孤立 -wal 安全归并预检与跨 WebView 内核（app_hws_webview <-> app_webview）只读镜像契约；
//   3. 2.0.2 覆盖升级 verifyStartupSessionReadiness 单条历史坏会话容错放行（防一票否决锁死整库）与隔离恢复白名单边界；
//   4. 流式输出首段 160 字快速检查点落盘 + 退后台串联刷流式增量与 PRAGMA wal_checkpoint(PASSIVE) 归并；
//   5. 诊断包根因防掩盖（阻止次生 chatAssemblyUnavailable 覆盖真实启动 failureCode + platform/bootSummary 保真）与华为 octet-stream 归档唤起。
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'
import { createNodeSqliteDriver } from '../helpers/node-sqlite-driver.mjs'

installTsResolve()

const readRepoText = (relPath) => readFileSync(new URL(`../../${relPath}`, import.meta.url), 'utf8')

const { createNativeSecureStore } = await loadTsModule(
  'apps/mobile/src/infrastructure/platform/native/secureStoreNative.ts',
)
const {
  LEGACY_MIGRATION_MARKER_KEY,
  createLegacyMigrationMarkerStore,
} = await loadTsModule('apps/mobile/src/shell/adapters/legacyMigrationBridge.ts')
const {
  readVerifiedBridgeCommitFromExistingDb,
  withSqliteBackedMigrationMarker,
} = await loadTsModule('apps/mobile/src/shell/adapters/nativeMigrationReceipt.ts')
const { migrateLegacySourceToMainOnNative } = await loadTsModule(
  'apps/mobile/src/shell/adapters/migrationBridgeSqlite.ts',
)
const { boot, bridge } = await loadTsModule('packages/infrastructure/src/migration/index.ts')
const { applySqliteSchema } = await loadTsModule('packages/infrastructure/src/storage/sqlite/dbSchema.ts')
const { verifyStartupSessionReadiness } = await loadTsModule('apps/mobile/src/bootstrap/startupSequence.ts')
const {
  canUseRecoveryWorkspaceFor,
  openSelectedWorkspace,
} = await loadTsModule('apps/mobile/src/shell/adapters/recoveryWorkspace.ts')
const {
  FIRST_CHECKPOINT_CHARS,
  runRound,
} = await loadTsModule('src/features/chat/application/runRound.ts')
const { planSend } = await loadTsModule('src/services/chat/pure/chatPlans.ts')
const {
  flushBackgroundPersistenceFromEnvironment,
  registerWalCheckpointer,
} = await loadTsModule('apps/mobile/src/shell/rootLayoutWiring.ts')
const { buildSanitizedFeedbackPreview } = await loadTsModule(
  'apps/mobile/src/presentation/settings/feedbackDraftViewModel.ts',
)
const { EXTERNAL_IMPORT_MIME_TYPES } = await loadTsModule('apps/mobile/plugins/withMobileCapabilities.ts')

test('1. 华为手机克隆 Keystore 失效自愈 + 主库内 bridge_journal 提交见证回退自愈并重建 SecureStore 标记', async (t) => {
  // Part A: Keystore 跨机克隆残留不可解密槽位：get 报 corrupt，set 自动 deleteItemAsync 清槽重建
  const clonedCorruptSlots = new Set([
    'jingluo.secure.jingluo.legacy-migration.marker.v1',
    'jingluo.secure.jingluo.first-run.fresh-install.v1',
  ])
  const storage = new Map([['jingluo.secure.jingluo.legacy-migration.marker.v1', '<old-device-ciphertext>']])
  const ops = []
  const fakeKeystoreModule = {
    async getItemAsync(key) {
      ops.push(['get', key])
      if (clonedCorruptSlots.has(key)) {
        const err = new Error('javax.crypto.AEADBadTagException: Signature/MAC verification failed')
        err.name = 'KeyStoreDecryptError'
        throw err
      }
      return storage.get(key) ?? null
    },
    async setItemAsync(key, value) {
      ops.push(['set', key])
      if (clonedCorruptSlots.has(key)) {
        const err = new Error('android.security.keystore.KeyPermanentlyInvalidatedException: Key invalidated')
        err.name = 'KeyStoreEncryptError'
        throw err
      }
      storage.set(key, value)
    },
    async deleteItemAsync(key) {
      ops.push(['delete', key])
      clonedCorruptSlots.delete(key)
      storage.delete(key)
    },
  }

  const secureStore = createNativeSecureStore({ module: fakeKeystoreModule })
  await assert.rejects(
    () => secureStore.get(LEGACY_MIGRATION_MARKER_KEY),
    (err) => err?.name === 'SecureStoreError' && err.kind === 'corrupt',
  )
  // 直接覆写损坏槽位（如 freshInstallMarker.commit）时，set() 自动 deleteItemAsync 清槽后重试写成功
  await secureStore.set('jingluo.first-run.fresh-install.v1', '{"verdict":"legacy-absent"}')
  assert.equal(await secureStore.get('jingluo.first-run.fresh-install.v1'), '{"verdict":"legacy-absent"}')

  // Part B: 真实走迁移管线生成一份原手机已迁移完成的 jingluo-main.db（含会话、bridge_journal 与 bridge_stg_meta）
  const dbDriver = createNodeSqliteDriver()
  let closedCount = 0
  const reopenableDriver = {
    exec: (sql) => dbDriver.exec(sql),
    prepare: (sql) => dbDriver.prepare(sql),
    transaction: (work, sched) => dbDriver.transaction(work, sched),
    close: async () => { closedCount += 1 },
  }
  t.after(() => dbDriver.close())

  await applySqliteSchema(dbDriver, { now: () => 1_760_000_000_000 })
  const legacyStores = {
    sessions: [
      {
        id: 'cloned-session-1',
        title: '华为旧手机长篇创作',
        createdAt: 1_750_000_000_000,
        updatedAt: 1_750_000_100_000,
        rootMessageId: 'm-u1',
        messages: [
          { id: 'm-u1', role: 'user', content: '第一章大纲', createdAt: 1, parentId: null, childrenIds: ['m-a1'], selectedChildId: 'm-a1' },
          { id: 'm-a1', role: 'assistant', blocks: [{ type: 'text', text: '第一章正文内容' }], status: 'done', model: 'deepseek-chat', createdAt: 2, parentId: 'm-u1', childrenIds: [] },
        ],
      },
    ],
    files: [],
    attachmentTexts: [],
    sessionSummaries: [],
    sessionMemory: [],
  }
  const legacySource = {
    version: async () => 15,
    storeNames: async () => Object.keys(legacyStores),
    readAll: async (name) => legacyStores[name] ?? [],
    readOriginal: async () => undefined,
    close: async () => {},
  }
  const migOutcome = await migrateLegacySourceToMainOnNative({
    driver: dbDriver,
    source: legacySource,
    settings: { readAll: async () => ({}) },
    freeBytes: async () => 64 * 1024 * 1024,
    checksum: { sha256: async (b) => createHash('sha256').update(b).digest('hex') },
  })
  assert.equal(migOutcome.status, 'migrated', JSON.stringify(migOutcome))

  const witness = await readVerifiedBridgeCommitFromExistingDb(reopenableDriver)
  assert.notEqual(witness, null)
  assert.equal(witness.sourceVersion, 15)
  assert.equal(witness.targetSchemaVersion, boot.TARGET_SCHEMA_VERSION)
  assert.equal(witness.attemptId, migOutcome.attemptId)

  const rawMarkerStore = createLegacyMigrationMarkerStore({
    read: () => secureStore.get(LEGACY_MIGRATION_MARKER_KEY),
    write: (val) => secureStore.set(LEGACY_MIGRATION_MARKER_KEY, val),
    remove: () => secureStore.remove(LEGACY_MIGRATION_MARKER_KEY),
    now: () => 1_760_000_005_000,
  })

  // SecureStore 损坏时 rawMarkerStore 单独读必为 read-failed
  assert.equal((await rawMarkerStore.read()).status, 'read-failed')

  const resilientMarker = withSqliteBackedMigrationMarker({
    marker: rawMarkerStore,
    inspectTarget: async () => ({ status: 'has-sessions', sessionCount: 1, detail: '主库已核验' }),
    openExistingDriver: async () => reopenableDriver,
  })

  const healedRead = await resilientMarker.read()
  assert.equal(healedRead.status, 'migrated')
  assert.equal(healedRead.marker?.attemptId, migOutcome.attemptId)
  assert.equal(healedRead.marker?.sourceVersion, 15)
  assert.equal(closedCount, 1)
  // 确认 set 过程中触发了 delete 清坏槽并重写入新标记，第二次读直接命中修复后的 SecureStore（不再开库）
  assert.ok(ops.some(([kind]) => kind === 'delete'), '损坏槽位写前应自动调用 deleteItemAsync 清理')
  const secondRead = await resilientMarker.read()
  assert.equal(secondRead.status, 'migrated')
  assert.equal(closedCount, 1, 'SecureStore 标记自愈后下次读取零开库开销')

  // 负控：篡改库内 sourceFingerprint 后，绝不误采信损坏见证
  const tamperStmt = await dbDriver.prepare('UPDATE bridge_stg_meta SET value = ? WHERE key = ?')
  await tamperStmt.run(['b'.repeat(64), bridge.STAGING_META_KEYS.sourceFingerprint])
  assert.equal(await readVerifiedBridgeCommitFromExistingDb(reopenableDriver), null)
})

test('2. 鸿蒙容器与应用分身 canonical 路径兼容、孤立 WAL 归并预检与跨内核只读镜像静态契约', () => {
  const publicationKt = readRepoText(
    'apps/mobile/modules/jingluo-native/android/src/main/java/expo/modules/jingluonative/LegacyBackupPublication.kt',
  )
  const moduleKt = readRepoText(
    'apps/mobile/modules/jingluo-native/android/src/main/java/expo/modules/jingluonative/JingluoNativeModule.kt',
  )
  const mirrorKt = readRepoText(
    'apps/mobile/modules/jingluo-native/android/src/main/java/expo/modules/jingluonative/LegacyIdbCrossEngineMirror.kt',
  )
  const readerKt = readRepoText(
    'apps/mobile/modules/jingluo-native/android/src/main/java/expo/modules/jingluonative/LegacyIdbWebViewReader.kt',
  )

  // LegacyBackupPublication 不再硬比对未展开 file.path == path，统一按 canonicalPath 等价性与沙箱前缀核验
  assert.doesNotMatch(publicationKt, /require\(file\.path == path\)/)
  assert.doesNotMatch(publicationKt, /canonicalPath == file\.parentFile!!\.path/)
  assert.match(publicationKt, /actualCanonical == expectedCanonical && actualCanonical\.startsWith\(canonicalSandboxPrefix\)/)
  assert.match(publicationKt, /fun checkpointOrphanWalIfPresent\(/)
  assert.match(moduleKt, /LegacyBackupPublication\.checkpointOrphanWalIfPresent\(file\)/)

  // 跨内核镜像器严格双向覆盖 app_hws_webview <-> app_webview、跳过 LOCK、校验 canonicalDataPrefix 并在 teardown 必调 cleanup
  assert.match(mirrorKt, /"app_hws_webview"\s+to\s+"app_webview"/)
  assert.match(mirrorKt, /"app_webview"\s+to\s+"app_hws_webview"/)
  assert.match(mirrorKt, /if \(entry\.name == "LOCK"\) continue/)
  assert.match(mirrorKt, /target\.canonicalPath\.startsWith\(canonicalDataPrefix\)/)
  assert.match(readerKt, /LegacyIdbCrossEngineMirror\.tryPrepare\(context, origin, locationId\)/)
  assert.match(readerKt, /mirror\?\.cleanup\(\)/)
})

test('3. 2.0.2 覆盖升级单条坏历史会话不拖垮整库启动，且隔离恢复工作区容错控制位与扩展阻断码', async () => {
  // 模拟从 2.0.2 迁来 3 条会话，第 1 条存在不可反序列化异常，第 2、3 条完好
  const openedIds = []
  const sessionsPort = {
    list: async () => ({
      ok: true,
      value: [{ id: 'corrupt-old-0' }, { id: 'healthy-old-1' }, { id: 'healthy-old-2' }],
    }),
    open: async (id) => {
      openedIds.push(id)
      if (id === 'corrupt-old-0') return { ok: false, error: { code: 'corrupt-payload', message: 'bad json' } }
      return { ok: true, value: { id, title: '完好历史会话', messages: [] } }
    },
  }

  const ready = await verifyStartupSessionReadiness(
    sessionsPort,
    null,
    ['corrupt-old-0', 'healthy-old-1', 'healthy-old-2'],
  )
  assert.deepEqual(ready, { requestedSessionId: null, session: null })
  assert.deepEqual(openedIds, ['corrupt-old-0', 'healthy-old-1'])

  // 负控：所有候选全部损坏时依然严格失败关闭
  const allBroken = {
    list: async () => ({ ok: true, value: [{ id: 'bad-1' }, { id: 'bad-2' }] }),
    open: async () => ({ ok: false, error: { code: 'corrupt-payload', message: 'bad' } }),
  }
  await assert.rejects(
    () => verifyStartupSessionReadiness(allBroken, null, ['bad-1', 'bad-2']),
    /startup-session-unreadable/,
  )

  // openSelectedWorkspace：控制位 SecureStore.get 损坏抛错时，不阻断优先探测并打开主库
  const flakyControl = {
    get: async () => { throw new Error('AEADBadTagException on control read') },
    set: async () => {},
    remove: async () => {},
    keys: async () => [],
  }
  const bootRes = await openSelectedWorkspace({
    control: flakyControl,
    primary: async () => 'primary-ok',
    isolated: async () => 'isolated-fallback',
    onPrimaryFailure: () => false,
  })
  assert.deepEqual(bootRes, { value: 'primary-ok', isolated: false })

  // 扩展恢复白名单命中 2.0.2 升级高频穿透码，且严拒 version-too-new / unknown
  for (const allowed of [
    'first-run-marker-write-failed',
    'main-database-unverified',
    'backup-recovery-unverified',
    'sqlite-open-failed',
    'sqlite-pragma-failed',
    'sqlite-verify-failed',
  ]) {
    assert.equal(canUseRecoveryWorkspaceFor(allowed), true, `${allowed} 应允许进入隔离恢复兜底`)
  }
  for (const denied of ['unknown', 'version-too-new', 'legacy-store-present']) {
    assert.equal(canUseRecoveryWorkspaceFor(denied), false)
  }
})

test('4. 流式输出首段 160 字快速检查点落盘 + 退后台串联刷流式增量与 SQLite WAL 检查点', async () => {
  let clockMs = 5_000
  let idSeq = 0
  const savedSnapshots = []
  let activeFlusher = null
  const queue = []
  const waiters = []
  const push = (ev) => {
    const item = { value: ev, done: false }
    const waiter = waiters.shift()
    if (waiter) waiter(item)
    else queue.push(item)
  }
  const finish = () => {
    const item = { value: undefined, done: true }
    const waiter = waiters.shift()
    if (waiter) waiter(item)
    else queue.push(item)
  }

  const planPorts = {
    clock: { now: () => clockMs },
    ids: { next: () => `id-${++idSeq}` },
    model: { current: () => 'deepseek-chat' },
    settings: {
      read: () => ({ thinking: true, search: false }),
    },
  }
  const newCancellation = () => {
    let cancelled = false
    const listeners = []
    return {
      get cancelled() { return cancelled },
      onCancel(fn) { listeners.push(fn); return () => {} },
      cancel() { cancelled = true; for (const fn of listeners.splice(0)) fn() },
    }
  }

  const plan = planSend({ session: null, text: '开始创作', files: [] }, planPorts)
  const roundTask = runRound(
    {
      plan: planPorts,
      newCancellation,
      canContinue: () => false,
      store: {
        saveSession: async (s) => { savedSnapshots.push(structuredClone(s)) },
        saveRoundChanges: async (s) => { savedSnapshots.push(structuredClone(s)) },
      },
      registry: {
        begin: () => true,
        end: () => { activeFlusher = null },
        isActive: () => true,
        abort: () => false,
        abortAll: () => 0,
        registerCheckpointFlusher: (_sid, fn) => {
          activeFlusher = fn
          return () => { activeFlusher = null }
        },
      },
      transport: {
        stream: () => ({
          [Symbol.asyncIterator]: () => ({
            next: () => (queue.length > 0 ? Promise.resolve(queue.shift()) : new Promise((r) => waiters.push(r))),
          }),
        }),
      },
    },
    plan,
  )

  await new Promise((r) => setImmediate(r))
  assert.equal(savedSnapshots.length, 1, '提问与占位回复首次落盘')

  clockMs = 5_100
  push({ type: 'message_start', message: { id: 'r-1', model: 'deepseek-chat' } })
  push({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
  push({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '文'.repeat(FIRST_CHECKPOINT_CHARS + 5) } })
  await new Promise((r) => setImmediate(r))
  assert.equal(savedSnapshots.length, 2, '首段满 160 字无需等满 800 字或 1.5s 即刻触发首条增量检查点')

  // 再发 30 字（未满下一轮 800 字阈值），验证退后台串联刷盘顺序：先 flushCheckpoints -> 后 wal_checkpoint
  push({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '尾'.repeat(30) } })
  await new Promise((r) => setImmediate(r))
  assert.equal(savedSnapshots.length, 2)

  const sequenceOrder = []
  registerWalCheckpointer(async () => {
    sequenceOrder.push(`wal-checkpoint-after-saves-${savedSnapshots.length}`)
  })
  await flushBackgroundPersistenceFromEnvironment({
    ports: {
      features: {
        chat: {
          registry: {
            flushCheckpoints: async () => {
              sequenceOrder.push('flush-checkpoints-start')
              await activeFlusher?.()
              sequenceOrder.push(`flush-checkpoints-done-${savedSnapshots.length}`)
            },
          },
        },
      },
    },
  })
  registerWalCheckpointer(null)

  assert.equal(savedSnapshots.length, 3, '退后台立即把末尾 30 字刷进 SQLite')
  assert.deepEqual(sequenceOrder, [
    'flush-checkpoints-start',
    'flush-checkpoints-done-3',
    'wal-checkpoint-after-saves-3',
  ])

  push({ type: 'content_block_stop', index: 0 })
  push({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null } })
  push({ type: 'message_stop' })
  finish()
  const outcome = await roundTask
  assert.equal(outcome.ok, true)
})

test('5. 诊断包根因防掩盖（chatAssemblyUnavailable 不覆盖真实启动错误码）与华为 octet-stream 备份唤起', () => {
  // 还原 2.0.2 -> 2.0.3 故障现场：startup 记下了真实阻断码 main-database-unverified，下一帧 UI 记下了次生 chatAssemblyUnavailable
  const maskedBugJson = JSON.stringify({
    schemaVersion: 1,
    events: [{ code: 'chatAssemblyUnavailable', utcMinute: '2026-12-12T12:00Z' }],
    startup: [{ outcome: 'blocked', stage: 'assemble', failureCode: 'main-database-unverified' }],
  })
  const preview = buildSanitizedFeedbackPreview({
    appVersion: '2.0.3',
    platform: 'android',
    bootSummary: { outcome: 'unavailable', code: 'main-database-unverified' },
    capabilityStatus: 'shell=unavailable (read-only)',
    recentBugText: maskedBugJson,
    redactText: (text) => text,
  })
  assert.equal(preview.recentErrorCode, 'main-database-unverified')
  assert.equal(preview.platform, 'android')
  assert.match(preview.bootStatus, /unavailable · code=main-database-unverified/)

  // 对照：正常启动后（无 startup failureCode）发生的真实运行时事件仍原样输出
  const runtimeBugJson = JSON.stringify({
    schemaVersion: 1,
    events: [{ code: 'accountSessionExpired', utcMinute: '2026-12-12T12:05Z' }],
    startup: [{ outcome: 'ready', stage: 'enter-ui' }],
  })
  const runtimePreview = buildSanitizedFeedbackPreview({
    appVersion: '2.0.3',
    platform: 'android',
    capabilityStatus: 'all-available',
    recentBugText: runtimeBugJson,
    redactText: (text) => text,
  })
  assert.equal(runtimePreview.recentErrorCode, 'accountSessionExpired')

  // 华为微信 / 文件管理转发 .jlenc 或二进制流归档时的 MIME 已登记
  assert.ok(EXTERNAL_IMPORT_MIME_TYPES.includes('application/octet-stream'))
})
