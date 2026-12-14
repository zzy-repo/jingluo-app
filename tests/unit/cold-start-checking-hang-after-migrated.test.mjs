// [layer: unit | 依赖: node:sqlite + 纯内存替身 | 耗时: <3s]
//
// 已迁移/已正常使用用户后续冷启动卡在「正在检查本机数据」4~5 分钟彻底根治回归测试：
//   1. `createNativeLegacyBackupRestore` 注入 `objects`（CAS 内容寻址仓绑定）：自动恢复主库时附件直接落入 CAS，
//      `file_objects.storage_path` 一步到位非空，`detectPendingFileObjects` 为 0 行（消除二次启动重跑 S05 迁移）；
//   2. `wireBootFileObjectsMigration` 存量待迁行极速通道与零破坏契约：
//      - `captureMigrationCheckpoint` 走 `loadSessionsBatch` 批量读会话，且跳过重复打包附件原件二进制（`file_objects.bytes` 兼容期零改动）；
//      - `verifyMigrationCheckpoint` 走 `listBackupSets({ verifyBytes: true, onlyId: checkpointId })` 单集定向核验，
//        0 次读取磁盘上其它历史大备份集字节；
//      - `onBootFileObjectsProgress` 按真实待迁行数单调回报 `(0..N, N)` 推进启动进度条；
//      - 常规全量备份 `guard()` 与 `catalog.list()` 100% 保持严格逐字节原件核验与缺项失败关闭语义；
//   3. `canBypassLegacyWebViewRecheckForPopulatedDb`：无 `bridge_journal`/`bridge_stg_meta` 的已建会话主库安全跳过隐藏 WebView 重探，
//      而含未完成或被篡改桥接表的主库严格返回 `false` 交由门禁续跑或拦截；
//   4. 手动「重新检测旧版记录」（`retryPrimaryRecovery` → `consumeManualLegacyReprobePending`）一次性穿透短路，不削弱手动恢复能力；
//   5. 隔离恢复工作区幂等短路（`needsRecoveryWorkspaceReconcile` / `markRecoveryWorkspaceReconciled`）：保留 `hasRecoveryWorkspace === true`
//      不删 `ESTABLISHED_KEY`，合并成功后后续冷启动 0 次重开隔离库，再次进入隔离区时自动重置待合并位。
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
const sha256HexNode = async (bytes) => createHash('sha256').update(bytes).digest('hex')

const privateDirMod = await loadTsModule('packages/infrastructure/src/backup/private-dir-adapter.ts')
const dataProtectionMod = await loadTsModule('apps/mobile/src/shell/adapters/dataProtectionDeps.ts')
const productionAssemblyMod = await loadTsModule('apps/mobile/src/shell/adapters/productionAssembly.ts')
const backupRestoreNativeMod = await loadTsModule('apps/mobile/src/shell/adapters/legacyBackupRestoreNative.ts')
const migrationReceiptMod = await loadTsModule('apps/mobile/src/shell/adapters/nativeMigrationReceipt.ts')
const recoveryWorkspaceMod = await loadTsModule('apps/mobile/src/shell/adapters/recoveryWorkspace.ts')
const recoverySurfaceMod = await loadTsModule('apps/mobile/src/shell/adapters/legacyRecoverySurface.ts')
const dbSchemaMod = await loadTsModule('packages/infrastructure/src/storage/sqlite/dbSchema.ts')

const makeMemoryFilePort = () => {
  const files = new Map()
  const readReads = new Map()
  return {
    files,
    readReads,
    port: {
      async readBytes(path) {
        readReads.set(path, (readReads.get(path) ?? 0) + 1)
        const hit = files.get(path)
        if (!hit) {
          const err = new Error(`not found: ${path}`)
          err.kind = 'not_found'
          throw err
        }
        return new Uint8Array(hit)
      },
      async writeBytes(path, bytes) {
        files.set(path, new Uint8Array(bytes))
      },
      async remove(path) {
        files.delete(path)
      },
      async exists(path) {
        return files.has(path)
      },
      async list(dir) {
        const prefix = dir.replace(/\/+$/, '') + '/'
        const out = []
        for (const key of files.keys()) {
          if (key.startsWith(prefix)) {
            const rest = key.slice(prefix.length)
            if (!rest.includes('/')) out.push(key)
          }
        }
        return out
      },
    },
  }
}

const makeMemorySecureStore = () => {
  const map = new Map()
  return {
    async get(key) {
      return map.has(key) ? map.get(key) : null
    },
    async set(key, value) {
      map.set(key, value)
    },
    async remove(key) {
      map.delete(key)
    },
    async keys() {
      return [...map.keys()]
    },
  }
}

test('1. 2.0.2 自动备份恢复直写 CAS 内容寻址仓：恢复后 file_objects.storage_path 全部非空，0 行遗留 BLOB 待迁', async (t) => {
  const stageDriver = createNodeSqliteDriver()
  t.after(async () => {
    await stageDriver.close().catch(() => undefined)
  })
  const durable = createMemoryDurablePort()
  const casObjects = productionAssemblyMod.createMobileObjectBinding(
    { durableFiles: durable.port },
    { hash: sha256HexNode, now: () => 1700000000000, readScopeId: () => 'device-global' },
  )
  assert.ok(casObjects, 'durableFiles 注入后必须产出 CAS 绑定')

  let publishedStage = null
  const restorer = backupRestoreNativeMod.createNativeLegacyBackupRestore({
    directory: '/data/user/0/com.jingluo.app/databases',
    databaseName: 'jingluo-main.db',
    scopeId: 'device-global',
    objects: casObjects,
    freeBytes: async () => 512 * 1024 * 1024,
    openStage: async () =>
      new Proxy(stageDriver, {
        get(target, prop, receiver) {
          if (prop === 'close') return async () => undefined
          const val = Reflect.get(target, prop, receiver)
          return typeof val === 'function' ? val.bind(target) : val
        },
      }),
    native: {
      inspectBackupRestoreTarget: async () => 'absent',
      createBackupRestoreStage: async () => '.jingluo-restore-cas01.db',
      publishBackupRestoreStage: async (_targetPath, stageName) => {
        publishedStage = stageName
      },
      discardBackupRestoreStage: async () => undefined,
    },
  })

  const fileBytes = new TextEncoder().encode('legacy-attachment-payload-direct-to-cas')
  const stores = {
    sessions: [
      {
        id: 's-restored-1',
        title: '自动备份恢复含附件会话',
        rootMessageId: 'm-1',
        createdAt: 1700000000000,
        updatedAt: 1700000000000,
        messages: [
          {
            id: 'm-1',
            role: 'user',
            content: '附件直入 CAS',
            createdAt: 1700000000000,
            files: [
              {
                id: 'att-cas-1',
                name: 'note.txt',
                size: fileBytes.byteLength,
                isImage: false,
                mimeType: 'text/plain',
              },
            ],
          },
          {
            id: 'a-1',
            role: 'assistant',
            status: 'done',
            parentId: 'm-1',
            createdAt: 1700000000500,
            blocks: [{ type: 'text', text: '收到' }],
          },
        ],
      },
    ],
    sessionSummaries: [{ id: 's-restored-1', title: '自动备份恢复含附件会话', createdAt: 1700000000000, updatedAt: 1700000000000 }],
    files: [{ id: 'att-cas-1', name: 'note.txt', mimeType: 'text/plain', size: fileBytes.byteLength, blob: fileBytes }],
    appAssets: [],
  }
  const outcome = await restorer.restore({
    state: 'valid',
    setId: 'b-20261213T000000Z',
    backupTime: { epochMs: 1700000000000, iso: '2026-12-13T00:00:00.000Z', source: 'manifest-created-at' },
    counts: { sessions: 1, attachments: 1 },
    summary: { archiveSha256: 'a'.repeat(64), attachmentsSha256: 'b'.repeat(64) },
    source: {
      version: async () => 15,
      storeNames: async () => Object.keys(stores),
      readAll: async (name) => stores[name] ?? [],
      readOriginal: async (id) => (id === 'att-cas-1' ? fileBytes : undefined),
      close: async () => undefined,
    },
  })

  assert.equal(outcome.status, 'restored')
  assert.equal(publishedStage, '.jingluo-restore-cas01.db')

  const pending = await productionAssemblyMod.detectPendingFileObjects(stageDriver)
  assert.deepEqual(pending, { rows: 0, bytes: 0 }, '恢复完成时所有附件必须已带 storage_path，0 行待迁')
  const row = await (
    await stageDriver.prepare('SELECT storage_path, byte_length FROM file_objects WHERE attachment_id = ?')
  ).get(['att-cas-1'])
  assert.ok(typeof row?.storage_path === 'string' && row.storage_path.length > 0)
  assert.equal(row?.byte_length, fileBytes.byteLength)
})

test('2. 迁移保护点定向单集核验（onlyId）+ 跳过重复打包附件二进制 + loadSessionsBatch + 进度回报，且常规全量备份严格校验零削弱', async (t) => {
  const mem = makeMemoryFilePort()
  const rename = privateDirMod.createFilePortRename(mem.port)
  let clock = 1700000100000

  const sessionsData = Array.from({ length: 5 }, (_, idx) => ({
    id: `s-${idx + 1}`,
    title: `会话 ${idx + 1}`,
    rootMessageId: `m-${idx + 1}`,
    createdAt: clock + idx,
    updatedAt: clock + idx,
    messages: [
      {
        id: `m-${idx + 1}`,
        role: 'user',
        content: `消息 ${idx + 1}`,
        createdAt: clock + idx,
        files: idx === 0
          ? [{ id: 'att-heavy-1', name: 'heavy.bin', size: 4096, isImage: false, mimeType: 'application/octet-stream' }]
          : [],
      },
    ],
  }))

  let batchCalls = 0
  let singleCalls = 0
  let readOriginalCalls = 0
  let allowMissingOriginal = false
  const heavyBytes = new Uint8Array(4096).fill(0x5a)
  const heavySha = await sha256HexNode(heavyBytes)

  const wiring = dataProtectionMod.createMobileDataProtectionDeps({
    allowPlaintext: true,
    plaintextReason: 'unit-test-checkpoint-speed',
    files: mem.port,
    rename,
    dir: 'backups',
    scopeId: () => 'device-global',
    now: () => (clock += 1000),
    sha256Hex: sha256HexNode,
    revision: { read: async () => 'rev-1' },
    tombstones: { listDeletedSessionIds: async () => [] },
    sessionStore: {
      loadSessionSummaries: async () => sessionsData.map((s) => ({ id: s.id, title: s.title, updatedAt: s.updatedAt })),
      loadSessionsBatch: async (ids) => {
        batchCalls += 1
        const out = new Map()
        for (const id of ids) {
          const hit = sessionsData.find((s) => s.id === id)
          if (hit) out.set(id, hit)
        }
        return out
      },
      loadSession: async (id) => {
        singleCalls += 1
        return sessionsData.find((s) => s.id === id)
      },
      saveSession: async () => undefined,
      renameSession: async () => undefined,
      deleteSession: async () => undefined,
    },
    snapshot: {
      attachments: {
        readMeta: async (id) =>
          id === 'att-heavy-1'
            ? { id: 'att-heavy-1', name: 'heavy.bin', mimeType: 'application/octet-stream', size: heavyBytes.byteLength, sha256: heavySha }
            : undefined,
        readOriginal: async (id) => {
          readOriginalCalls += 1
          if (allowMissingOriginal) return undefined
          return id === 'att-heavy-1' ? heavyBytes : undefined
        },
        writeMeta: async () => undefined,
        writeOriginal: async () => undefined,
      },
      readDrafts: async () => [],
      readSettings: async () => ({ theme: 'dark' }),
      readAppAssets: async () => [],
      readMemories: async () => [],
    },
  })

  // 先创建 2 份含附件归档的常规历史全量备份集（模拟磁盘上已积攒多份历史备份）
  await wiring.guard(async () => 'backup-1')
  await wiring.guard(async () => 'backup-2')
  const beforeCatalog = await wiring.adapter.listBackupSets({ verifyBytes: false })
  assert.equal(beforeCatalog.sets.length, 2)
  const historicalArchivePaths = beforeCatalog.sets.flatMap((s) => [
    `backups/${s.id}.zip`,
    `backups/${s.id}.attachments.zip`,
  ])

  // 重置计数，模拟下次冷启动触发 S05 迁移保护点创建与定向校验
  batchCalls = 0
  singleCalls = 0
  readOriginalCalls = 0
  mem.readReads.clear()
  allowMissingOriginal = true

  const { checkpointId } = await wiring.captureMigrationCheckpoint()
  assert.ok(batchCalls >= 1, '必须优先走 loadSessionsBatch 批量加载会话')
  assert.equal(singleCalls, 0, '批量命中全部会话时零次退回逐条 loadSession')
  assert.equal(readOriginalCalls, 0, 'migration-checkpoint 必须跳过重打包附件二进制原件')

  mem.readReads.clear()
  const verifiedOk = await wiring.verifyMigrationCheckpoint(checkpointId)
  assert.equal(verifiedOk, true, '新建的迁移保护点定向单集校验必须通过')
  for (const oldPath of historicalArchivePaths) {
    assert.equal(
      mem.readReads.get(oldPath) ?? 0,
      0,
      `verifyMigrationCheckpoint 绝不能重读或重算无关历史备份归档 ${oldPath}`,
    )
  }
  assert.equal(await wiring.verifyMigrationCheckpoint('b-non-existent-999'), false)

  // 对照 1：常规全量备份 guard() 在缺原件时必须照旧严格失败关闭（零削弱！）
  await assert.rejects(
    () => wiring.guard(async () => 'must-fail'),
    /原件字节缺失|快照缺项/,
  )

  // 对照 2：用户打开备份列表 catalog.list() 照旧校验全目录所有备份集，且该 checkpoint 真实可见且 valid
  const fullCatalog = await wiring.catalog.list()
  assert.equal(fullCatalog.length, 3)
  assert.equal(fullCatalog.find((p) => p.id === checkpointId)?.valid, true)

  // 验证 wireBootFileObjectsMigration 进度回调按待迁行单调回报
  const driver = createNodeSqliteDriver()
  t.after(async () => {
    await driver.close().catch(() => undefined)
  })
  await dbSchemaMod.applySqliteSchema(driver, { now: () => 1700000200000 })
  const durable = createMemoryDurablePort()
  const cas = productionAssemblyMod.createMobileObjectBinding(
    { durableFiles: durable.port },
    { hash: sha256HexNode, now: () => 1700000200000, readScopeId: () => 'device-global' },
  )
  for (const id of ['att-p1', 'att-p2', 'att-p3']) {
    const payload = new TextEncoder().encode(`payload-${id}`)
    const sha = await sha256HexNode(payload)
    await (
      await driver.prepare(
        'INSERT INTO attachment_meta (id, name, size, is_image, mime_type, server_id, schema_version, payload) VALUES (?, ?, ?, 0, ?, NULL, 1, ?)',
      )
    ).run([id, `${id}.txt`, payload.byteLength, 'text/plain', JSON.stringify({ sha256: sha })])
    await (
      await driver.prepare(
        'INSERT INTO file_objects (attachment_id, sha256, byte_length, mime_type, bytes, storage_path, created_at) VALUES (?, ?, ?, ?, ?, NULL, ?)',
      )
    ).run([id, sha, payload.byteLength, 'text/plain', payload, 1700000200000])
  }

  const progressReports = []
  const migRes = await productionAssemblyMod.wireBootFileObjectsMigration({
    driver,
    store: cas.store,
    files: durable.port,
    scopeId: 'device-global',
    protection: {
      create: () => wiring.captureMigrationCheckpoint(),
      verify: (id) => wiring.verifyMigrationCheckpoint(id),
    },
    onProgress: (p) => progressReports.push(p),
  })
  assert.equal(migRes.migrated, 3)
  assert.equal(migRes.remaining, 0)
  assert.equal(progressReports[0]?.processedItems, 0)
  assert.equal(progressReports[0]?.totalItems, 3)
  assert.equal(progressReports.at(-1)?.processedItems, 3)
  assert.equal(progressReports.at(-1)?.totalItems, 3)
  for (let i = 1; i < progressReports.length; i += 1) {
    assert.ok(
      progressReports[i].processedItems >= progressReports[i - 1].processedItems,
      '启动附件核对进度必须单调不减',
    )
  }
})

test('3. 已建会话主库免 WebView 重探守卫与手动「重新检测旧版记录」穿透契约', async (t) => {
  const cleanPopulatedDb = createNodeSqliteDriver()
  const unfinishedBridgeDb = createNodeSqliteDriver()
  t.after(async () => {
    await cleanPopulatedDb.close().catch(() => undefined)
    await unfinishedBridgeDb.close().catch(() => undefined)
  })
  await dbSchemaMod.applySqliteSchema(cleanPopulatedDb, { now: () => 1700000300000 })
  await dbSchemaMod.applySqliteSchema(unfinishedBridgeDb, { now: () => 1700000300000 })

  // 正常直接使用/手动导入备份/隔离合并后的主库无 bridge_journal / bridge_stg_meta ⇒ 安全跳过隐藏 WebView 重探
  assert.equal(
    await migrationReceiptMod.canBypassLegacyWebViewRecheckForPopulatedDb(cleanPopulatedDb),
    true,
  )

  // 含未完成或被篡改 bridge_journal 的主库 ⇒ 绝不跳过门禁
  await unfinishedBridgeDb.exec('CREATE TABLE bridge_journal (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
  assert.equal(
    await migrationReceiptMod.canBypassLegacyWebViewRecheckForPopulatedDb(unfinishedBridgeDb),
    false,
  )

  // 手动点击「重新检测旧版记录」设置一次性穿透标志，消费一次后自动复位
  assert.equal(recoverySurfaceMod.consumeManualLegacyReprobePending(), false)
  let bootRetried = 0
  const controlStore = makeMemorySecureStore()
  const primaryStore = makeMemorySecureStore()
  const surface = recoverySurfaceMod.createLegacyRecoverySurface({
    isolatedWorkspace: false,
    retryBoot: () => {
      bootRetried += 1
    },
    controlStore,
    primaryStore,
    resolveNativeBackup: () => undefined,
  })
  await surface.retryPrimaryRecovery()
  assert.equal(bootRetried, 1)
  assert.equal(recoverySurfaceMod.consumeManualLegacyReprobePending(), true, '手动重探首次启动必须消费到 true')
  assert.equal(recoverySurfaceMod.consumeManualLegacyReprobePending(), false, '后续常规冷启动必须自动恢复秒开')
})

test('4. 隔离恢复工作区对账幂等短路（保留 ESTABLISHED_KEY 历史事实，消除每次冷启动重开隔离库）与静态接线契约', async () => {
  const control = makeMemorySecureStore()

  // 从未进过隔离区的设备：0 开销跳过
  assert.equal(await recoveryWorkspaceMod.hasRecoveryWorkspace(control), false)
  assert.equal(await recoveryWorkspaceMod.needsRecoveryWorkspaceReconcile(control), false)

  // 进入过隔离区：hasRecoveryWorkspace 与 needsRecoveryWorkspaceReconcile 均为 true
  await recoveryWorkspaceMod.selectRecoveryWorkspace(control, true)
  assert.equal(await recoveryWorkspaceMod.hasRecoveryWorkspace(control), true)
  assert.equal(await recoveryWorkspaceMod.needsRecoveryWorkspaceReconcile(control), true)

  // 切回主库但尚未标记 reconciled（例如合并中途失败）：仍需重试对账
  await recoveryWorkspaceMod.selectRecoveryWorkspace(control, false)
  assert.equal(await recoveryWorkspaceMod.hasRecoveryWorkspace(control), true)
  assert.equal(await recoveryWorkspaceMod.needsRecoveryWorkspaceReconcile(control), true)

  // 合并零失败完成后标记 reconciled：hasRecoveryWorkspace 仍保持 true（满足 #293），但后续冷启动不再重复开隔离库对账
  await recoveryWorkspaceMod.markRecoveryWorkspaceReconciled(control)
  assert.equal(await recoveryWorkspaceMod.hasRecoveryWorkspace(control), true)
  assert.equal(await recoveryWorkspaceMod.needsRecoveryWorkspaceReconcile(control), false)

  // 若后续再次落入隔离区产生新记录，自动清除 reconciled 位，下次切回主库重新合并
  await recoveryWorkspaceMod.selectRecoveryWorkspace(control, true)
  assert.equal(await recoveryWorkspaceMod.needsRecoveryWorkspaceReconcile(control), true)
  await recoveryWorkspaceMod.selectRecoveryWorkspace(control, false)
  assert.equal(await recoveryWorkspaceMod.needsRecoveryWorkspaceReconcile(control), true)

  // 校验根 package.json 版本号递增与 _layout.tsx 生产接线完整性
  const rootPkg = JSON.parse(readRepo('package.json'))
  assert.ok(rootPkg.androidVersionCode >= 58, 'androidVersionCode 必须递增至 >= 58')

  const layoutSrc = readRepo('apps/mobile/app/_layout.tsx')
  assert.match(layoutSrc, /canBypassLegacyWebViewRecheckForPopulatedDb/)
  assert.match(layoutSrc, /needsRecoveryWorkspaceReconcile/)
  assert.match(layoutSrc, /markRecoveryWorkspaceReconciled/)
  assert.match(layoutSrc, /consumeManualLegacyReprobePending/)
  assert.match(layoutSrc, /onBootFileObjectsProgress:\s*reportBootFileObjectsProgress/)
  assert.match(layoutSrc, /objects:\s*primaryCasObjects/)
})
