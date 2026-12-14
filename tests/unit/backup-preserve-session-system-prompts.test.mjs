// [layer: unit | 依赖: node:sqlite + 纯内存替身 | 耗时: <3s]
//
// 新版备份保存与恢复「每会话系统提示词（chat.sessionPrompt.<sessionId>）」全链路契约单测：
//   1. 外部备份导出（`exportHistory` 与流式 `exportHistoryStream`、全量与选择性 `sessionIds`）：
//      - 有系统提示词的会话随归档保存顶层 `systemPrompt`；
//      - 无系统提示词的会话不输出任何多余字段（保持既有归档字节与哈希 100% 不变）；
//      - 流式导出与内存导出逐字节相等；全新换机导入后逐会话精准写回 `settings` 表并触发 UI 刷新订阅；
//   2. 导入冲突策略矩阵（`skip` / `merge` / `replace`）：
//      - `skip` 绝不覆盖本地已有会话的系统提示词；
//      - `merge` 在归档未携带提示词时保留本地提示词，在归档携带提示词时补齐/更新；
//      - `replace` 整条替换会话时，若归档会话无提示词则彻底清除本地旧提示词（防止残留幽灵人设）；
//   3. 高风险事务原子回滚（SQLite Witness 隔离事务 & Journal UndoRecord 崩溃重启 `settlePendingImport`）：
//      - 导入中途失败或进程崩溃重启结清后，`chat.sessionPrompt.*` 100% 回到导入前状态，零孤儿键残留；
//   4. 本机恢复点快照（设置页「立即备份」`immediateGuard` + 全量快照 `guard`）与 `restorePoint` / 撤销回滚：
//      - 真实生产装配 `assembleFullMobileEnvironment` 下，「立即备份」与「恢复备份」完整保存并精确还原每会话系统提示词，
//        且备份时点之后新增的提示词在恢复回旧点位时被干净清除。
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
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

const sha256Hex = async (bytes) => createHash('sha256').update(Buffer.from(bytes)).digest('hex')

const schemaMod = await loadTsModule('packages/infrastructure/src/storage/sqlite/dbSchema.ts')
const revisionMod = await loadTsModule('packages/infrastructure/src/storage/revision.ts')
const casMod = await loadTsModule('packages/infrastructure/src/filesystem/content-store.ts')
const historyCore = await loadTsModule('packages/core/src/history/index.ts')
const settingsFeature = await loadTsModule('src/features/settings/index.ts')
const sessionStoreMod = await loadTsModule('apps/mobile/src/shell/adapters/sessionStore.ts')
const attachmentDepsMod = await loadTsModule('apps/mobile/src/shell/adapters/attachmentDeps.ts')
const settingsDepsMod = await loadTsModule('apps/mobile/src/shell/adapters/settingsDeps.ts')
const chatPrefsMod = await loadTsModule('apps/mobile/src/shell/adapters/chatRequestPreferences.ts')
const historyDepsMod = await loadTsModule('apps/mobile/src/shell/adapters/historyDeps.ts')
const archiveZipMod = await loadTsModule('apps/mobile/src/presentation/settings/archiveZip.ts')
const dataRuntimeMod = await loadTsModule('apps/mobile/src/presentation/settings/dataManagementRuntime.ts')
const productionAssemblyMod = await loadTsModule('apps/mobile/src/shell/adapters/productionAssembly.ts')
const assembleFeaturesMod = await loadTsModule('apps/mobile/src/shell/assembleFeatures.ts')

const SCOPE = 'default-prompt-backup-scope'
const NOW = 1_765_000_000_000

const makeSession = (id, title, userText, replyText, updatedAt = NOW) => ({
  id,
  title,
  createdAt: NOW - 10_000,
  updatedAt,
  rootMessageId: `${id}-u1`,
  messages: [
    {
      id: `${id}-u1`,
      role: 'user',
      parentId: null,
      selectedChildId: `${id}-a1`,
      createdAt: NOW - 9_000,
      content: userText,
      files: [],
    },
    {
      id: `${id}-a1`,
      role: 'assistant',
      parentId: `${id}-u1`,
      createdAt: NOW - 8_000,
      model: 'deepseek-chat',
      prefix: false,
      status: 'done',
      blocks: [{ type: 'text', text: replyText }],
    },
  ],
})

const createStubPlatformAdapters = () => {
  const okCap = () => ({ status: 'available', reason: 'supported', detail: '' })
  return {
    lifecycle: { capability: okCap, snapshot: () => ({ foreground: true, networkOnline: true, updatedAt: NOW }), subscribe: () => () => {} },
    clipboardAudio: { capability: () => ({ clipboard: okCap(), audio: okCap() }), writeText: async () => {}, readText: async () => '', playCue: async () => {} },
    checkout: { capability: okCap, openPayPage: async () => ({ status: 'opened' }), verifyPayment: async () => ({ status: 'verified' }) },
    deviceIdentity: { capability: okCap, read: async () => ({ deviceId: 'dev-prompt-bk', createdAt: NOW }), rotate: async () => ({ deviceId: 'dev-prompt-bk2', createdAt: NOW + 1 }) },
    appUpdate: { capability: okCap, installed: async () => ({ version: '2.0.3', versionCode: 58 }), check: async () => ({ kind: 'up-to-date', installed: { version: '2.0.3', versionCode: 58 } }), apply: async () => ({ installed: true, versionCode: 59 }) },
  }
}

const createHistoryTestRig = async (t, { withAtomicWitness = true, txnHook } = {}) => {
  const driver = createNodeSqliteDriver()
  t.after(() => driver.close())
  await schemaMod.applySqliteSchema(driver, { now: () => NOW })
  const revision = revisionMod.createRevisionStore({ driver })
  const durable = createMemoryDurablePort()
  const contentStore = casMod.createContentAddressedStore({
    files: durable.port,
    now: () => NOW,
    hash: sha256Hex,
  })
  const repoOptions = {
    now: () => NOW,
    hasher: sha256Hex,
    objects: { store: contentStore, scopeId: SCOPE },
  }
  const sessionStore = sessionStoreMod.createMobileSessionStore(driver, repoOptions)
  const attachments = attachmentDepsMod.createMobileAttachmentDeps({
    driver,
    hash: sha256Hex,
    options: repoOptions,
  })
  const settingsDeps = settingsDepsMod.createMobileSettingsDeps({ driver, now: () => NOW })
  const sessionPrompts = historyDepsMod.createSqlSessionPromptStore(driver, () => NOW)
  const writerInput = {
    driver,
    hash: sha256Hex,
    readScopeId: () => SCOPE,
    options: repoOptions,
    ...(withAtomicWitness ? { transaction: revision.isolatedTransaction } : {}),
  }
  const atomicImport = withAtomicWitness ? historyDepsMod.createAtomicHistoryImport(writerInput) : undefined
  const history = historyDepsMod.createMobileHistoryDeps({
    sessionStore,
    attachmentPorts: attachments.port,
    sessionPrompts,
    hash: sha256Hex,
    files: durable.port,
    scopeId: () => SCOPE,
    now: () => NOW,
    ...(atomicImport === undefined ? {} : { atomicImport }),
    ...(withAtomicWitness ? { transactAppend: historyDepsMod.createAppendImportTransaction(writerInput) } : {}),
    ...(txnHook === undefined ? {} : { txnHook }),
  })

  const ports = {
    history: {
      export: (opts) => historyCore.exportHistory(history.export, opts),
      exportStream: (sink, opts) => historyCore.exportHistoryStream(history.export, sink, opts),
      inspect: (entries) => historyCore.inspectArchive(entries),
      plan: (inspection, existing, opts) => historyCore.planImport(inspection, existing, opts),
      prepareImport: history.prepareImport,
      append: history.append,
      commit: (input) => historyCore.commitImport(input, history.commit, history.protection),
    },
    sessions: {
      list: async () => ({ ok: true, value: await sessionStore.loadSessionSummaries() }),
    },
  }

  const writePrompt = async (sessionId, text) => {
    const spec = chatPrefsMod.sessionPromptSpec(sessionId)
    if (text === '') {
      await settingsFeature.restoreDefault(settingsDeps, spec)
    } else {
      await settingsFeature.update(settingsDeps, spec, text)
    }
  }

  const readPrompt = async (sessionId) => {
    const state = await settingsFeature.get(settingsDeps, chatPrefsMod.sessionPromptSpec(sessionId))
    return state.value
  }

  const hasRawPromptRow = async (sessionId) => {
    const key = chatPrefsMod.sessionPromptSpec(sessionId).key
    const row = await (await driver.prepare('SELECT key FROM settings WHERE key = ?')).get([key])
    return row !== undefined
  }

  return {
    driver,
    durable,
    sessionStore,
    attachments,
    settingsDeps,
    sessionPrompts,
    atomicImport,
    history,
    ports,
    writePrompt,
    readPrompt,
    hasRawPromptRow,
  }
}

test('1. 外部备份导出（内存 + 流式 + 选择性导出）完整保存每会话系统提示词，无提示词会话零冗余字段，换机导入精准还原', async (t) => {
  const source = await createHistoryTestRig(t)
  const promptS1 = '你是古风群像小说主编。\n规则：\n1. 严禁现代网络用语；\n2. 保持冷峻克制的白描笔法 "如见真山"。'
  const promptS3 = 'You are a strict TypeScript compiler architect. Always prove soundness.'

  await source.sessionStore.saveSession(makeSession('s-1', '长篇古风卷一', '第一章开篇', '风雪夜归人'))
  await source.sessionStore.saveSession(makeSession('s-2', '日常闲聊无提示词', '你好', '你好！'))
  await source.sessionStore.saveSession(makeSession('s-3', '架构推演', '设计类型系统', '先定不变量'))
  await source.writePrompt('s-1', promptS1)
  await source.writePrompt('s-3', promptS3)

  // 1) 内存导出 vs 流式导出逐条目逐字节完全一致，且无提示词会话 s-2 不含 systemPrompt 键
  const memExported = await source.ports.history.export()
  const streamEntries = []
  await source.ports.history.exportStream(async (entry) => {
    streamEntries.push({ path: entry.path, bytes: entry.bytes })
  })
  assert.equal(streamEntries.length, memExported.entries.length)
  for (let i = 0; i < memExported.entries.length; i += 1) {
    assert.equal(streamEntries[i].path, memExported.entries[i].path)
    assert.deepEqual(Buffer.from(streamEntries[i].bytes), Buffer.from(memExported.entries[i].bytes))
  }

  const archiveJsonEntry = memExported.entries.find((e) => e.path === 'archive.json')
  assert.ok(archiveJsonEntry)
  const parsedArchive = JSON.parse(new TextDecoder().decode(archiveJsonEntry.bytes))
  const byId = new Map(parsedArchive.sessions.map((s) => [s.id, s]))
  assert.equal(byId.get('s-1').systemPrompt, promptS1)
  assert.equal('systemPrompt' in byId.get('s-2'), false, '无系统提示词的会话不得输出多余键')
  assert.equal(byId.get('s-3').systemPrompt, promptS3)

  // 2) 选择性导出（仅勾选 s-1 与 s-2）
  const partialExported = await source.ports.history.export({ sessionIds: ['s-1', 's-2'] })
  const partialDoc = JSON.parse(
    new TextDecoder().decode(partialExported.entries.find((e) => e.path === 'archive.json').bytes),
  )
  assert.deepEqual(
    partialDoc.sessions.map((s) => [s.id, s.systemPrompt ?? null]),
    [
      ['s-1', promptS1],
      ['s-2', null],
    ],
  )

  // 3) 打包为真实 ZIP 再在全新设备库解压导入，验证每会话系统提示词逐字还原且触发 UI 刷新通知
  const zipBytes = await archiveZipMod.zipArchive(memExported.entries)
  const target = await createHistoryTestRig(t)
  let notifyCount = 0
  const unsubscribe = chatPrefsMod.subscribeSessionPromptsChanged(() => {
    notifyCount += 1
  })
  t.after(unsubscribe)

  const unzipped = await archiveZipMod.unzipArchive(zipBytes)
  const outcome = await dataRuntimeMod.runArchiveImport(target.ports, unzipped, 'merge')
  assert.equal(outcome.added, 3)
  assert.equal(await target.readPrompt('s-1'), promptS1)
  assert.equal(await target.readPrompt('s-2'), '')
  assert.equal(await target.hasRawPromptRow('s-2'), false)
  assert.equal(await target.readPrompt('s-3'), promptS3)
  assert.ok(notifyCount >= 1, '导入提交后应通知活跃聊天页刷新系统提示词')
})

test('2. 导入冲突策略矩阵：skip 保护本地提示词、merge 智能合并提示词、replace 覆盖并清理已被移除的旧提示词', async (t) => {
  const backupOrigin = await createHistoryTestRig(t)
  await backupOrigin.sessionStore.saveSession(makeSession('s-keep-local', '本地有提示词归档无', 'Q1', 'A1'))
  await backupOrigin.sessionStore.saveSession(makeSession('s-fill-from-backup', '本地无提示词归档有', 'Q2', 'A2'))
  await backupOrigin.sessionStore.saveSession(makeSession('s-override', '两边都有提示词', 'Q3', 'A3'))
  await backupOrigin.writePrompt('s-fill-from-backup', '来自备份的新人设')
  await backupOrigin.writePrompt('s-override', '归档覆盖人设')
  const archiveEntries = (await backupOrigin.ports.history.export()).entries

  // ── A. skip 模式：已存在会话的系统提示词绝不被篡改，仅新增会话写入提示词
  const skipTarget = await createHistoryTestRig(t)
  await skipTarget.sessionStore.saveSession(makeSession('s-override', '本地已有', 'LQ', 'LA'))
  await skipTarget.writePrompt('s-override', '本地不可动摇的人设')
  const skipRes = await dataRuntimeMod.runArchiveImport(skipTarget.ports, archiveEntries, 'skip')
  assert.equal(skipRes.skipped, 1)
  assert.equal(skipRes.added, 2)
  assert.equal(await skipTarget.readPrompt('s-override'), '本地不可动摇的人设')
  assert.equal(await skipTarget.readPrompt('s-fill-from-backup'), '来自备份的新人设')

  // ── B. merge 模式：归档无提示词时保留本地提示词；归档有提示词时补齐或更新
  const mergeTarget = await createHistoryTestRig(t)
  await mergeTarget.sessionStore.saveSession(makeSession('s-keep-local', '本地标题1', 'LQ1', 'LA1'))
  await mergeTarget.sessionStore.saveSession(makeSession('s-fill-from-backup', '本地标题2', 'LQ2', 'LA2'))
  await mergeTarget.sessionStore.saveSession(makeSession('s-override', '本地标题3', 'LQ3', 'LA3'))
  await mergeTarget.writePrompt('s-keep-local', '本地独有人设不丢失')
  await mergeTarget.writePrompt('s-override', '本地旧版人设')

  const mergeRes = await dataRuntimeMod.runArchiveImport(mergeTarget.ports, archiveEntries, 'merge')
  assert.equal(mergeRes.merged, 3)
  assert.equal(await mergeTarget.readPrompt('s-keep-local'), '本地独有人设不丢失')
  assert.equal(await mergeTarget.readPrompt('s-fill-from-backup'), '来自备份的新人设')
  assert.equal(await mergeTarget.readPrompt('s-override'), '归档覆盖人设')

  // ── C. replace 模式：归档中无提示词的 s-keep-local 必须把本地旧提示词彻底清除，不留幽灵提示词
  const replaceRes = await dataRuntimeMod.runArchiveImport(mergeTarget.ports, archiveEntries, 'replace')
  assert.equal(replaceRes.replaced, 3)
  assert.equal(await mergeTarget.readPrompt('s-keep-local'), '')
  assert.equal(await mergeTarget.hasRawPromptRow('s-keep-local'), false)
  assert.equal(await mergeTarget.readPrompt('s-fill-from-backup'), '来自备份的新人设')
  assert.equal(await mergeTarget.readPrompt('s-override'), '归档覆盖人设')
})

test('3. 导入故障原子回滚：Journal UndoRecord 前像回滚与 SQLite 隔离事务回滚均不留系统提示词脏数据', async (t) => {
  const source = await createHistoryTestRig(t)
  await source.sessionStore.saveSession(makeSession('s-existing', '既有会话', 'Q1', 'A1'))
  await source.sessionStore.saveSession(makeSession('s-brand-new', '新增会话', 'Q2', 'A2'))
  await source.writePrompt('s-existing', '导入试图改写的新提示词')
  await source.writePrompt('s-brand-new', '新增会话自带提示词')
  const archiveEntries = (await source.ports.history.export()).entries

  // ── 路径 1：非 witness 前像路径在 apply-structured（会话与提示词已落表）之后、verify-readback 处注入故障
  const legacyTarget = await createHistoryTestRig(t, {
    withAtomicWitness: false,
    txnHook: async (step) => {
      if (step === 'verify-readback') {
        throw new Error('模拟写完会话与系统提示词后在回读校验阶段失败')
      }
    },
  })
  await legacyTarget.sessionStore.saveSession(makeSession('s-existing', '本地旧会话', 'OldQ', 'OldA'))
  await legacyTarget.writePrompt('s-existing', '本地受保护的原提示词')

  await assert.rejects(
    dataRuntimeMod.runArchiveImport(legacyTarget.ports, archiveEntries, 'replace'),
    (error) => {
      assert.equal(error.code, 'historyTransactionFailed')
      assert.equal(error.detail?.rollback, 'ok')
      assert.match(String(error.detail?.reason), /模拟写完会话与系统提示词后在回读校验阶段失败/)
      return true
    },
  )
  assert.equal(await legacyTarget.readPrompt('s-existing'), '本地受保护的原提示词')
  assert.equal(await legacyTarget.readPrompt('s-brand-new'), '')
  assert.equal(await legacyTarget.hasRawPromptRow('s-brand-new'), false)

  // ── 路径 2：SQLite witness 生产快速通道在带坏哈希原件时整事务原子回滚，提示词零污染
  const witnessTarget = await createHistoryTestRig(t, { withAtomicWitness: true })
  await witnessTarget.sessionStore.saveSession(makeSession('s-existing', '本地旧会话', 'OldQ', 'OldA'))
  await witnessTarget.writePrompt('s-existing', 'SQLite 事务保护的原提示词')

  const badBytes = Uint8Array.of(9, 9, 9)
  const badSha = '0'.repeat(64)
  const corruptedEntries = historyCore.encodeArchive(
    {
      formatVersion: 1,
      requiredFeatures: ['sessions', 'message-tree', 'attachments'],
      sessions: [
        {
          id: 's-existing',
          title: '带损坏附件',
          rootMessageId: 'm1',
          createdAt: NOW,
          updatedAt: NOW,
          extras: { systemPrompt: '绝不该落库的脏提示词' },
          messages: [
            {
              id: 'm1',
              role: 'user',
              parentId: null,
              content: 'hi',
              createdAt: NOW,
              attachments: [
                { id: 'att-bad', name: 'bad.png', mimeType: 'image/png', size: 3, sha256: badSha },
              ],
            },
          ],
        },
      ],
    },
    new Map([['att-bad', badBytes]]),
  )

  await assert.rejects(
    dataRuntimeMod.runArchiveImport(witnessTarget.ports, corruptedEntries, 'replace'),
    { code: 'historyOriginalHashMismatch' },
  )
  assert.equal(await witnessTarget.readPrompt('s-existing'), 'SQLite 事务保护的原提示词')
})

test('4. 生产装配本机恢复点闭环：设置页「立即备份」与「恢复备份」完整保存并精确恢复每会话系统提示词', async (t) => {
  const driver = createNodeSqliteDriver()
  t.after(() => driver.close())
  await schemaMod.applySqliteSchema(driver, { now: () => NOW })
  const durable = createMemoryDurablePort()
  const secureMap = new Map()

  const built = await productionAssemblyMod.assembleFullMobileEnvironment({
    platform: 'ios',
    driver,
    files: durable.port,
    durableFiles: durable.port,
    adapters: createStubPlatformAdapters(),
    network: {
      fetchJson: async () => ({ status: 200, headers: {}, data: {} }),
      fetchStream: async () => {
        throw new Error('本用例不发流式请求')
      },
    },
    baseUrl: 'https://consume.example.com',
    readTombstones: async () => [],
    secureStore: {
      get: async (k) => (secureMap.has(k) ? secureMap.get(k) : null),
      set: async (k, v) => {
        secureMap.set(k, v)
      },
      remove: async (k) => {
        secureMap.delete(k)
      },
    },
  })

  const features = assembleFeaturesMod.assembleFeatureContainers(built.ports.features)
  const promptA = '会话 A 系统提示词：硬科幻物理顾问，所有推进比冲严格验算。'
  const promptC = '会话 C 系统提示词：法庭辩论对手，逐条质证证据链。'

  await built.ports.features.sessions.store.saveSession(makeSession('sess-a', '深空推进计算', '算一下比冲', '好的'))
  await built.ports.features.sessions.store.saveSession(makeSession('sess-b', '普通菜谱问答', '番茄炒蛋', '先炒蛋'))
  await built.ports.features.sessions.store.saveSession(makeSession('sess-c', '模拟庭审', '请出示证据', '异议'))

  await features.settings.update(chatPrefsMod.sessionPromptSpec('sess-a'), promptA)
  await features.settings.update(chatPrefsMod.sessionPromptSpec('sess-c'), promptC)

  // 1) 触发设置页「立即备份」（走 `ports.dataProtection.guard` -> `immediateGuard`）
  const backupOutcome = await features.dataProtection.backup()
  assert.equal(backupOutcome.ok, true, JSON.stringify(backupOutcome))

  // 2) 备份完成后篡改现场：
  //    - 改掉 sess-a 的提示词；
  //    - 给原本没有提示词的 sess-b 新增一条提示词（恢复后应被干净清除！）；
  //    - 清空 sess-c 的提示词（恢复后应完整找回！）。
  await features.settings.update(chatPrefsMod.sessionPromptSpec('sess-a'), '被误改的提示词 A')
  await features.settings.update(chatPrefsMod.sessionPromptSpec('sess-b'), '备份后才乱加的提示词 B')
  await features.settings.restoreDefault(chatPrefsMod.sessionPromptSpec('sess-c'))

  assert.equal((await features.settings.get(chatPrefsMod.sessionPromptSpec('sess-a'))).value, '被误改的提示词 A')
  assert.equal((await features.settings.get(chatPrefsMod.sessionPromptSpec('sess-b'))).value, '备份后才乱加的提示词 B')
  assert.equal((await features.settings.get(chatPrefsMod.sessionPromptSpec('sess-c'))).value, '')

  // 3) 执行「恢复备份」回到刚才的恢复点
  let refreshSignals = 0
  const unsub = chatPrefsMod.subscribeSessionPromptsChanged(() => {
    refreshSignals += 1
  })
  t.after(unsub)

  const restoreOutcome = await features.dataProtection.restorePoint(backupOutcome.recoveryPointId)
  assert.equal(restoreOutcome.ok, true, JSON.stringify(restoreOutcome))

  // 4) 验证每条会话的系统提示词 100% 回到备份那一刻，且备份后乱加的 sess-b 提示词已被擦除
  assert.equal((await features.settings.get(chatPrefsMod.sessionPromptSpec('sess-a'))).value, promptA)
  assert.equal((await features.settings.get(chatPrefsMod.sessionPromptSpec('sess-b'))).value, '')
  const rawRowB = await (
    await driver.prepare('SELECT key FROM settings WHERE key = ?')
  ).get([chatPrefsMod.sessionPromptSpec('sess-b').key])
  assert.equal(rawRowB, undefined, '恢复时点尚不存在的会话提示词行必须被删除')
  assert.equal((await features.settings.get(chatPrefsMod.sessionPromptSpec('sess-c'))).value, promptC)
  assert.ok(refreshSignals >= 1, '恢复点恢复后必须发出活跃会话提示词刷新通知')

  // 5) 同样从该生产容器走一次外部归档流式导出，确认生产容器导出的 ZIP 也包含恢复后的系统提示词
  const streamedEntries = []
  await features.history.exportStream(async (entry) => {
    streamedEntries.push({ path: entry.path, bytes: entry.bytes })
  })
  const docEntry = streamedEntries.find((e) => e.path === 'archive.json')
  assert.ok(docEntry)
  const exportedSessions = new Map(
    JSON.parse(new TextDecoder().decode(docEntry.bytes)).sessions.map((s) => [s.id, s]),
  )
  assert.equal(exportedSessions.get('sess-a').systemPrompt, promptA)
  assert.equal('systemPrompt' in exportedSessions.get('sess-b'), false)
  assert.equal(exportedSessions.get('sess-c').systemPrompt, promptC)
})
