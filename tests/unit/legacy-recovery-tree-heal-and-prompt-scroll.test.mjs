// [layer: unit | 依赖: node:sqlite | 耗时: <2s]
//
// 升级后会话自愈恢复、老用户覆盖升级身份判定、消息树断链/截断自愈、诊断包保真与自定义提示词弹层滚动防抢占回归测试：
//   1. 隔离工作区重探自愈（reprobePrimary）与跨库幂等合并（mergeIsolatedWorkspaceIntoPrimary：会话 + CAS 附件 + attachment_texts + session_memory + 凭证优先级）；
//   2. 已建立 2.0 安装老用户覆盖升级（priorInstallEstablished + 全布局 checked-absent）目录身份确认放行，以及鸿蒙容器沙箱内软链接契约（LegacyIdbEvidence.kt）；
//   3. 迁移期与已落库老会话消息树断链自愈（selectedChildId 为空、中间消息 parentId 悬空重挂前驱、rootMessageId 为空、已落库截断 __activeHistoryTipV1 自动识别并回退全树）；
//   4. 帮助反馈诊断包首启失败码保留（不被后续 ready/isolated 覆盖）与 GET/HEAD 304 Not Modified 条件缓存命中记为 net_response；
//   5. ChatSettingsSheet 自定义提示词多行输入框触摸防 PanResponder 手势抢占与软键盘高度收敛契约。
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
const sha256HexNode = async (bytes) => createHash('sha256').update(bytes).digest('hex')

const recoveryWorkspace = await loadTsModule('apps/mobile/src/shell/adapters/recoveryWorkspace.ts')
const readOnly = await loadTsModule('apps/mobile/src/shell/adapters/legacyIdbReadOnly.ts')
const wiring = await loadTsModule('apps/mobile/src/shell/adapters/legacyIdbReadOnlyWiring.ts')
const productionAssembly = await loadTsModule('apps/mobile/src/shell/adapters/productionAssembly.ts')
const schema = await loadTsModule('packages/infrastructure/src/storage/sqlite/dbSchema.ts')
const repositoryModule = await loadTsModule('packages/infrastructure/src/storage/sqlite/repository.ts')
const migrationSqlite = await loadTsModule('apps/mobile/src/shell/adapters/migrationBridgeSqlite.ts')
const pureMessages = await loadTsModule('src/services/chat/pureMessages.ts')
const feedbackVm = await loadTsModule('apps/mobile/src/presentation/settings/feedbackDraftViewModel.ts')
const mobileDiagnostics = await loadTsModule('apps/mobile/src/shell/adapters/mobileDiagnostics.ts')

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

const createPrefixedStore = (backing, prefix) => ({
  get: (key) => backing.get(`${prefix}.${key}`),
  set: (key, value) => backing.set(`${prefix}.${key}`, value),
  remove: (key) => backing.remove(`${prefix}.${key}`),
  keys: async () =>
    (await backing.keys())
      .filter((k) => k.startsWith(`${prefix}.`))
      .map((k) => k.slice(prefix.length + 1)),
})

test('1. 隔离工作区重探自愈：reprobePrimary 成功后无损合并隔离库会话/附件/全文/记忆与不冲突凭证并解除永久锁死', async (t) => {
  const primaryDriver = createNodeSqliteDriver()
  const isolatedDriver = createNodeSqliteDriver()
  t.after(async () => {
    await primaryDriver.close()
    await isolatedDriver.close()
  })

  await schema.applySqliteSchema(primaryDriver)
  await recoveryWorkspace.prepareRecoveryWorkspaceSchema(isolatedDriver)

  const sharedDurable = createMemoryDurablePort()
  const primaryObjects = productionAssembly.createMobileObjectBinding(
    { durableFiles: sharedDurable.port },
    { hash: sha256HexNode, now: () => 1_700_000_000_000, readScopeId: () => 'primary-scope' },
  )
  const isolatedObjects = productionAssembly.createMobileObjectBinding(
    { durableFiles: sharedDurable.port },
    { hash: sha256HexNode, now: () => 1_700_000_000_000, readScopeId: () => 'isolated-scope' },
  )

  const primaryRepo = repositoryModule.createSqliteSessionRepository(primaryDriver, {
    objects: primaryObjects,
    hasher: sha256HexNode,
    now: () => 1_700_000_000_000,
  })
  const isolatedRepo = repositoryModule.createSqliteSessionRepository(isolatedDriver, {
    objects: isolatedObjects,
    hasher: sha256HexNode,
    now: () => 1_700_000_001_000,
  })

  // 主库原有老会话 + 同 ID 但内容不同的历史会话（验证冲突绝不覆盖，派生 -recovered）
  await primaryRepo.saveSession({
    id: 'legacy-chat-1',
    title: '升级前的百轮老对话',
    createdAt: 1000,
    updatedAt: 2000,
    rootMessageId: 'u1',
    messages: [
      { id: 'u1', role: 'user', content: '旧问题', files: [], createdAt: 1000, parentId: null, selectedChildId: 'a1' },
      { id: 'a1', role: 'assistant', status: 'done', createdAt: 1500, parentId: 'u1', selectedChildId: null, blocks: [{ type: 'text', text: '旧回答' }] },
    ],
  })
  await primaryRepo.saveSession({
    id: 'shared-id',
    title: '主库里的原版同 ID 会话',
    createdAt: 1100,
    updatedAt: 2100,
    rootMessageId: 'pm1',
    messages: [{ id: 'pm1', role: 'user', content: '主库正文', files: [], createdAt: 1100, parentId: null, selectedChildId: null }],
  })

  // 隔离库中用户在误入隔离期间新建的带附件会话 + 冲突 ID 会话
  const isolatedBlobBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x01, 0x02, 0x03, 0x04])
  await isolatedRepo.saveSession(
    {
      id: 'iso-chat-new',
      title: '隔离期间新建会话',
      createdAt: 3000,
      updatedAt: 3500,
      rootMessageId: 'iu1',
      messages: [
        {
          id: 'iu1',
          role: 'user',
          content: '帮我看这张图',
          createdAt: 3000,
          parentId: null,
          selectedChildId: 'ia1',
          files: [{ id: 'att-iso-1', name: 'note.png', mimeType: 'image/png', size: isolatedBlobBytes.byteLength }],
        },
        { id: 'ia1', role: 'assistant', status: 'done', createdAt: 3200, parentId: 'iu1', selectedChildId: null, blocks: [{ type: 'text', text: '已识别图片' }] },
      ],
    },
    [{ id: 'att-iso-1', blob: new Blob([isolatedBlobBytes], { type: 'image/png' }), mimeType: 'image/png' }],
  )
  await isolatedRepo.saveSession({
    id: 'shared-id',
    title: '隔离库里的冲突同 ID 会话',
    createdAt: 3100,
    updatedAt: 3600,
    rootMessageId: 'im1',
    messages: [{ id: 'im1', role: 'user', content: '隔离库正文', files: [], createdAt: 3100, parentId: null, selectedChildId: null }],
  })

  // 隔离库写入附件解析全文与会话摘要记忆
  const insertText = await isolatedDriver.prepare(
    'INSERT INTO attachment_texts (attachment_id, parser_version, status, char_count, content, updated_at, schema_version) VALUES (?, ?, ?, ?, ?, ?, ?)',
  )
  await insertText.run(['att-iso-1', 'ocr-v1', 'ok', 12, 'OCR 提取文本内容', 3500, 1])
  const insertMem = await isolatedDriver.prepare(
    'INSERT INTO session_memory (session_id, memory_key, content, derived_summary, vector, updated_at, schema_version) VALUES (?, ?, ?, ?, ?, ?, ?)',
  )
  await insertMem.run(['iso-chat-new', 'pinned:summary', '隔离期记忆原文', '隔离期记忆摘要', null, 3500, 1])

  // 底层 SecureStore：主库已有原登录 Token，隔离库新增了第三方 API Key + 另一个登录尝试
  const rawSecure = createMapSecureStore({
    'auth.token': 'primary-original-jwt',
  })
  const control = createPrefixedStore(rawSecure, recoveryWorkspace.RECOVERY_WORKSPACE_CONTROL_PREFIX)
  const isolatedCreds = createPrefixedStore(rawSecure, recoveryWorkspace.RECOVERY_WORKSPACE_CREDENTIAL_PREFIX)
  await recoveryWorkspace.selectRecoveryWorkspace(control, true)
  await isolatedCreds.set('auth.token', 'isolated-temp-jwt')
  await isolatedCreds.set('provider.custom.key', 'sk-custom-third-party')

  const primaryCreds = {
    get: (k) => rawSecure.get(k),
    set: (k, v) => rawSecure.set(k, v),
    remove: (k) => rawSecure.remove(k),
    keys: async () =>
      (await rawSecure.keys()).filter(
        (k) =>
          !k.startsWith(`${recoveryWorkspace.RECOVERY_WORKSPACE_CONTROL_PREFIX}.`) &&
          !k.startsWith(`${recoveryWorkspace.RECOVERY_WORKSPACE_CREDENTIAL_PREFIX}.`),
      ),
  }

  assert.equal(await recoveryWorkspace.readRecoveryWorkspaceSelected(control), true)

  let mergeReport = null
  const opened = await recoveryWorkspace.openSelectedWorkspace({
    control,
    primary: async () => 'primary-env',
    isolated: async () => 'isolated-env',
    onPrimaryFailure: (err) => recoveryWorkspace.canUseRecoveryWorkspaceFor(err?.code ?? ''),
    reprobePrimary: {
      attempt: async () => 'primary-env-healed',
      onFailure: (err) => recoveryWorkspace.canUseRecoveryWorkspaceFor(err?.code ?? ''),
      onRecovered: async () => {
        mergeReport = await recoveryWorkspace.mergeIsolatedWorkspaceIntoPrimary({
          primaryDriver,
          isolatedDriver,
          primaryObjects,
          isolatedObjects,
          primaryCredentials: primaryCreds,
          isolatedCredentials: isolatedCreds,
          hasher: sha256HexNode,
          now: () => 1_700_000_002_000,
        })
      },
    },
  })

  assert.deepEqual(opened, { value: 'primary-env-healed', isolated: false })
  assert.equal(await recoveryWorkspace.readRecoveryWorkspaceSelected(control), false, '恢复成功后必须自动清除隔离锁')
  assert.equal(await recoveryWorkspace.hasRecoveryWorkspace(control), true, '保留 established 供历史审计')
  assert.deepEqual(mergeReport, {
    mergedSessions: 1,
    skippedIdenticalSessions: 0,
    forkedConflictingSessions: 1,
    mergedAttachments: 1,
    mergedCredentialKeys: 1,
  })

  // 主库原有会话、隔离库新建会话、冲突派生会话三者全部完整可读
  const sLegacy = await primaryRepo.loadSession('legacy-chat-1')
  const sIso = await primaryRepo.loadSession('iso-chat-new')
  const sPrimaryShared = await primaryRepo.loadSession('shared-id')
  const sForkedShared = await primaryRepo.loadSession('shared-id-recovered')
  assert.equal(sLegacy?.messages.length, 2)
  assert.equal(sIso?.messages.length, 2)
  assert.equal(sPrimaryShared?.messages[0]?.content, '主库正文')
  assert.equal(sForkedShared?.messages[0]?.content, '隔离库正文')

  // 附件字节、解析全文与会话记忆均迁入主库
  const mergedBlob = await primaryRepo.loadFile('att-iso-1')
  assert.ok(mergedBlob, '隔离库附件原件应合入主库 CAS')
  assert.deepEqual(new Uint8Array(await mergedBlob.arrayBuffer()), isolatedBlobBytes)

  const textRow = await (
    await primaryDriver.prepare('SELECT content FROM attachment_texts WHERE attachment_id = ?')
  ).get(['att-iso-1'])
  assert.equal(textRow?.content, 'OCR 提取文本内容')

  const memRow = await (
    await primaryDriver.prepare('SELECT content, derived_summary FROM session_memory WHERE session_id = ?')
  ).get(['iso-chat-new'])
  assert.equal(memRow?.content, '隔离期记忆原文')
  assert.equal(memRow?.derived_summary, '隔离期记忆摘要')

  // 主库原登录 Token 绝不被隔离库覆盖，隔离库新配的渠道 Key 无损补齐
  assert.equal(await primaryCreds.get('auth.token'), 'primary-original-jwt')
  assert.equal(await primaryCreds.get('provider.custom.key'), 'sk-custom-third-party')

  // 二次重复合并严格幂等，零重复派生
  const secondReport = await recoveryWorkspace.mergeIsolatedWorkspaceIntoPrimary({
    primaryDriver,
    isolatedDriver,
    primaryObjects,
    isolatedObjects,
    primaryCredentials: primaryCreds,
    isolatedCredentials: isolatedCreds,
    hasher: sha256HexNode,
    now: () => 1_700_000_003_000,
  })
  assert.deepEqual(secondReport, {
    mergedSessions: 0,
    skippedIdenticalSessions: 2,
    forkedConflictingSessions: 0,
    mergedAttachments: 0,
    mergedCredentialKeys: 0,
  })
})

test('2. 2.0 老用户覆盖升级目录身份确认（priorInstallEstablished）与鸿蒙容器沙箱内软链接放行契约', async () => {
  const CERT = 'b'.repeat(64)
  const PKG = 'com.example.deepseekchat'
  const ORIGIN = 'https://localhost'

  const makeAllAbsentAfterUpgradeRaw = () => ({
    available: true,
    reportsScanLimits: true,
    packageName: PKG,
    certSha256: CERT,
    // 典型覆盖升级 + 升级后才首次打开某个内置 WebView 页面导致 appWebviewLastModifiedMs > lastUpdateTimeMs
    firstInstallTimeMs: 1_700_000_000_000,
    lastUpdateTimeMs: 1_700_500_000_000,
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

  // 未建立过 2.0 安装时保持严格失败关闭（identity-uncertain → unknown）
  const unestablishedPort = wiring.createLegacyIdbReadOnlyAccessFromNative({
    native: { evidence: async () => makeAllAbsentAfterUpgradeRaw() },
    expected: { packageName: PKG, signingCertSha256: CERT, origins: [ORIGIN] },
    exchange: null,
    webViewOrigin: ORIGIN,
    priorInstallEstablished: async () => false,
    timeout: { after: () => ({ cancel: () => {} }) },
  })
  const unestablishedRes = await unestablishedPort.read()
  assert.equal(unestablishedRes.state, 'unknown')
  assert.equal(unestablishedRes.reason, 'identity-uncertain')

  // 已建立过 2.0 安装（已有 v2 marker 或 jingluo-main.db）且全布局 checked-absent → 确认 absent 正常放行主库
  const establishedPort = wiring.createLegacyIdbReadOnlyAccessFromNative({
    native: { evidence: async () => makeAllAbsentAfterUpgradeRaw() },
    expected: { packageName: PKG, signingCertSha256: CERT, origins: [ORIGIN] },
    exchange: null,
    webViewOrigin: ORIGIN,
    priorInstallEstablished: async () => true,
    timeout: { after: () => ({ cancel: () => {} }) },
  })
  const establishedRes = await establishedPort.read()
  assert.equal(establishedRes.state, 'absent')

  // 若多主根布局（如华为 app_hws_webview 附加的第二个 app-webview-default 根）存在不可读，即使 priorInstallEstablished=true 也严禁误判 absent
  const huaweiUnreadableRaw = makeAllAbsentAfterUpgradeRaw()
  huaweiUnreadableRaw.locations.push({
    locationId: 'app-webview-default',
    insideOwnDataDir: true,
    exists: true,
    isDirectory: true,
    readable: false,
    idbDirs: [],
  })
  const huaweiPort = wiring.createLegacyIdbReadOnlyAccessFromNative({
    native: { evidence: async () => huaweiUnreadableRaw },
    expected: { packageName: PKG, signingCertSha256: CERT, origins: [ORIGIN] },
    exchange: null,
    webViewOrigin: ORIGIN,
    priorInstallEstablished: async () => true,
    timeout: { after: () => ({ cancel: () => {} }) },
  })
  const huaweiRes = await huaweiPort.read()
  assert.equal(huaweiRes.state, 'unknown')

  // 静态核验 LegacyIdbEvidence.kt：鸿蒙 NEXT 容器沙箱内软链接允许继续探测，越出 canonicalDataPrefix 立即拦截
  const kt = readRepo(
    'apps/mobile/modules/jingluo-native/android/src/main/java/expo/modules/jingluonative/LegacyIdbEvidence.kt',
  )
  assert.match(kt, /private fun isInsideCanonicalDataDir\(target: File, canonicalDataPrefix: String\): Boolean/)
  assert.match(kt, /private fun inspectDirectoryWithinSandbox\(target: File, canonicalDataPrefix: String\): Boolean\?/)
  assert.match(kt, /if \(!isInsideCanonicalDataDir\(target, canonicalDataPrefix\)\)/)
  assert.match(kt, /if \(!isInsideCanonicalDataDir\(file, canonicalDataPrefix\)\) return unreadableAt/)

  // 静态核验 _layout.tsx：Android 门禁拒绝但存在旧版自动备份时自动调用 gate.restoreBackup() 恢复主库
  const layout = readRepo('apps/mobile/app/_layout.tsx')
  assert.match(layout, /gate\.kind === 'refused' && Platform\.OS === 'android' && gate\.offersBackupRestore && gate\.restoreBackup !== undefined/)
  assert.match(layout, /await gate\.restoreBackup\(\)/)
})

test('3. 消息树断链自愈（selectedChildId 为空/中间悬空 parentId/空 rootMessageId）与已落库截断 __activeHistoryTipV1 自动恢复', async (t) => {
  // 3A. 迁移期：模拟旧版 IndexedDB v15 历史长对话出现中间 selectedChildId=null、中间悬空 parentId 及空 rootMessageId
  const dirtyStores = {
    sessions: [
      {
        id: 'broken-long-session',
        title: '后半段曾丢失的长会话',
        createdAt: 1000,
        updatedAt: 6000,
        rootMessageId: null, // 根指针缺失
        messages: [
          { id: 'm1', role: 'user', content: '第1轮提问', createdAt: 1000, parentId: null, selectedChildId: 'm2' },
          { id: 'm2', role: 'assistant', status: 'done', createdAt: 2000, parentId: 'm1', selectedChildId: null, blocks: [{ type: 'text', text: '第1轮回答' }] }, // 断链点 1：selectedChildId 为 null
          { id: 'm3', role: 'user', content: '第2轮提问', createdAt: 3000, parentId: 'm2', selectedChildId: 'm4' },
          { id: 'm4', role: 'assistant', status: 'done', createdAt: 4000, parentId: 'deleted-temp-msg', selectedChildId: 'm5', blocks: [{ type: 'text', text: '第2轮回答' }] }, // 断链点 2：中间悬空 parentId
          { id: 'm5', role: 'user', content: '第3轮提问', createdAt: 5000, parentId: 'm4', selectedChildId: undefined }, // 断链点 3：selectedChildId 为 undefined
          { id: 'm6', role: 'assistant', status: 'done', createdAt: 6000, parentId: 'm5', selectedChildId: null, blocks: [{ type: 'text', text: '第3轮回答' }] },
        ],
      },
    ],
    sessionSummaries: [
      { id: 'broken-long-session', title: '后半段曾丢失的长会话', createdAt: 1000, updatedAt: 6000 },
    ],
    files: [],
    appAssets: [],
    sessionMemory: [],
  }

  const sourcePort = {
    version: async () => 15,
    storeNames: async () => Object.keys(dirtyStores),
    readAll: async (name) => dirtyStores[name] ?? [],
    readOriginal: async () => undefined,
    close: async () => {},
  }

  const migratedDriver = createNodeSqliteDriver()
  t.after(() => migratedDriver.close())
  await schema.applySqliteSchema(migratedDriver)

  const outcome = await migrationSqlite.migrateLegacySourceToMainOnNative({
    driver: migratedDriver,
    source: sourcePort,
    settings: { readAll: async () => ({}) },
    freeBytes: async () => 64 * 1024 * 1024,
    checksum: { sha256: sha256HexNode },
  })
  assert.equal(outcome.status, 'migrated', JSON.stringify(outcome))
  assert.equal(outcome.readBack.ok, true)

  const migratedRepo = repositoryModule.createSqliteSessionRepository(migratedDriver, {
    hasher: sha256HexNode,
    now: () => 1_700_000_005_000,
  })
  const migratedPage = await migratedRepo.loadRecentHistoryPage('broken-long-session', 40)
  assert.deepEqual(
    migratedPage?.messages.map((m) => m.id),
    ['m1', 'm2', 'm3', 'm4', 'm5', 'm6'],
    '迁移自愈后首屏历史分页应完整呈现全部 6 条消息，不再从 m2 截断',
  )
  const fullMigrated = await migratedRepo.loadSession('broken-long-session')
  assert.deepEqual(
    pureMessages.getVisibleMessages(fullMigrated).map((m) => m.id),
    ['m1', 'm2', 'm3', 'm4', 'm5', 'm6'],
  )

  // 3B. 已落库老会话悬空分支指针与脏尾指针自愈，同时严格保护官方归档显式停止点（selectedChildId 为空时不误穿透）
  const existingDriver = createNodeSqliteDriver()
  t.after(() => existingDriver.close())
  await schema.applySqliteSchema(existingDriver)
  const existingRepo = repositoryModule.createSqliteSessionRepository(existingDriver)

  await existingRepo.saveSession({
    id: 'already-dangling-in-sqlite',
    title: '旧版已落库悬空分支指针会话',
    createdAt: 100,
    updatedAt: 600,
    rootMessageId: null,
    messages: [
      { id: 'm1', role: 'user', content: '1', files: [], createdAt: 100, parentId: null, selectedChildId: 'm2' },
      { id: 'm2', role: 'assistant', status: 'done', createdAt: 200, parentId: 'm1', selectedChildId: 'deleted-child-id', blocks: [{ type: 'text', text: '2' }] },
      { id: 'm3', role: 'user', content: '3', files: [], createdAt: 300, parentId: 'm2', selectedChildId: 'm4' },
      { id: 'm4', role: 'assistant', status: 'done', createdAt: 400, parentId: 'm3', selectedChildId: null, blocks: [{ type: 'text', text: '4' }] },
    ],
  })
  // 强制模拟旧版遗留脏尾指针：把 sessions.payload 里的 __activeHistoryTipV1 篡改为 'm2'
  const rawSessionRow = await (
    await existingDriver.prepare('SELECT payload FROM sessions WHERE id = ?')
  ).get(['already-dangling-in-sqlite'])
  const poisonedPayload = { ...JSON.parse(rawSessionRow.payload), __activeHistoryTipV1: 'm2' }
  await (
    await existingDriver.prepare('UPDATE sessions SET payload = ? WHERE id = ?')
  ).run([JSON.stringify(poisonedPayload), 'already-dangling-in-sqlite'])

  const healedPage = await existingRepo.loadRecentHistoryPage('already-dangling-in-sqlite', 40)
  assert.deepEqual(
    healedPage?.messages.map((m) => m.id),
    ['m1', 'm2', 'm3', 'm4'],
    '已落库存在悬空 selectedChildId / 空 rootMessageId / 脏尾指针的会话应自动恢复完整链路',
  )
  const healedFull = await existingRepo.loadSession('already-dangling-in-sqlite')
  assert.deepEqual(
    pureMessages.getVisibleMessages(healedFull).map((m) => m.id),
    ['m1', 'm2', 'm3', 'm4'],
  )
})

test('4. 诊断包首启错误码保真（不被后续 ready/isolated 覆盖）与 HTTP 304 Not Modified 免误报 net_error', async () => {
  const recentBugPayload = JSON.stringify({
    events: [],
    startup: [
      {
        at: '2026-12-12T00:00:01.000Z',
        outcome: 'blocked',
        failureCode: 'legacy-store-unreadable-backup-available',
        isolated: false,
      },
      {
        at: '2026-12-12T00:00:02.000Z',
        outcome: 'ready',
        isolated: true,
      },
    ],
  })

  const preview = feedbackVm.buildSanitizedFeedbackPreview({
    appVersion: '2.0.3',
    platform: 'android',
    capabilityStatus: 'all-available',
    recentBugText: recentBugPayload,
    redactText: (s) => s,
  })
  assert.equal(preview.recentErrorCode, 'legacy-store-unreadable-backup-available')

  const isolatedOnlyPreview = feedbackVm.buildSanitizedFeedbackPreview({
    appVersion: '2.0.3',
    platform: 'android',
    capabilityStatus: 'all-available',
    recentBugText: JSON.stringify({ events: [], startup: [{ outcome: 'ready', isolated: true }] }),
    redactText: (s) => s,
  })
  assert.equal(isolatedOnlyPreview.recentErrorCode, 'isolated-recovery-workspace')

  // 验证 withNetworkLog 对 GET /api/v1/settings/public 返回 304 时记录 net_response (info) 并原样重抛供 ETag 缓存消费
  const recorded = []
  const buffer = {
    record: (entry) => recorded.push(entry),
  }
  const notModifiedError = Object.assign(new Error('HTTP 304'), { kind: 'http-status', status: 304 })
  const unauthorizedError = Object.assign(new Error('HTTP 401'), { kind: 'http-status', status: 401 })

  let clock = 1000
  const loggedNet = mobileDiagnostics.withNetworkLog(
    {
      fetchJson: async (req) => {
        clock += 55
        if (req.url.endsWith('/settings/public')) throw notModifiedError
        throw unauthorizedError
      },
      fetchStream: async () => {
        throw new Error('unused')
      },
    },
    buffer,
    () => clock,
  )

  await assert.rejects(
    loggedNet.fetchJson({ url: 'https://example.invalid/api/v1/settings/public', method: 'GET' }),
    (err) => err === notModifiedError,
  )
  await assert.rejects(
    loggedNet.fetchJson({ url: 'https://example.invalid/api/v1/auth/login', method: 'POST' }),
    (err) => err === unauthorizedError,
  )

  assert.equal(recorded.length, 4)
  assert.equal(recorded[1].kind, 'net_response')
  assert.equal(recorded[1].level, 'info')
  assert.equal(recorded[1].msg, 'GET /api/v1/settings/public → 304')
  assert.equal(recorded[1].meta['http.status'], 304)

  assert.equal(recorded[3].kind, 'net_error')
  assert.equal(recorded[3].level, 'error')
  assert.equal(recorded[3].meta['http.status'], 401)
})

test('5. ChatSettingsSheet 自定义提示词弹层：多行 TextInput 滑动防 PanResponder 手势抢占与软键盘高度收敛契约', () => {
  const sheet = readRepo('apps/mobile/src/presentation/chat/ChatSettingsSheet.tsx')

  // 1) PanResponder 在输入框/滑块交互期或自定义提示词子页非顶部标题区一律放弃捕获，杜绝下滑文字时拖拽整张弹层
  assert.match(sheet, /if \(busyRef\.current \|\| startedInInteractiveControlRef\.current\) return false/)
  assert.match(sheet, /if \(pageRef\.current === SHEET_PAGE\.prompt && !startedInHeaderRef\.current\) return false/)

  // 2) 顶部 grabber 手柄与标题区均标记 startedInHeaderRef.current = true，保留从顶部下拉关闭能力
  assert.match(sheet, /onTouchStart=\{\(\) => \{\s*startedInHeaderRef\.current = true\s*\}\}/)

  // 3) 外层 ScrollView 开启 nestedScrollEnabled 并在触摸提示词输入框时锁定外层滚动，内层 TextInput 显式开启 scrollEnabled
  assert.match(sheet, /nestedScrollEnabled/)
  assert.match(sheet, /scrollEnabled=\{!promptInputTouching\}/)
  assert.match(sheet, /multiline[\s\S]{0,160}scrollEnabled/)

  // 4) 软键盘弹出时自适应收敛提示词卡片高度，保证多行编辑区与底部「不保存 / 已保存」按钮同屏完整可见
  assert.match(sheet, /keyboardOpen && windowHeight > 0\s*\?\s*\{\s*height:\s*Math\.max\(168,\s*Math\.min\(252,\s*Math\.round\(windowHeight \* 0\.27\)\)\)\s*\}/)
})
