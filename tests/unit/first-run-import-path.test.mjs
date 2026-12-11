// [layer: unit | 依赖: 无（真实首启闸门 + 真实启动序列 + 内存标记口；读源码做结构钉子） | 耗时: <1s]
//
// 「首次打开直接进聊天页」（规格 docs/product/FILE-STORAGE-UX-SPEC.md §1）：
//   不管新手机还是升级，打开应用什么都不问。想带旧记录的人，之后在「聊天记录与备份」页导入文件（合并，不覆盖）。
//
// 为什么安全：旧版 Capacitor 壳的数据在 WebView 的 IndexedDB，新库在 `files/SQLite/`，目录隔离，建空库
// 不会读写 / 覆盖 / 删除旧数据；旧库探测桥已删，生产里 `legacyProbe` 恒 `capability-blocked`（没有探测能力）。
// `unreadable / version-unknown / probe-failed`（探测跑了但结论不可信）仍然**拒绝**。
//
// 这里钉住：
//   ① 迁移记录 / 带核验证据的「全新安装」记录命中 ⇒ 直接开库，零探测；
//   ② 没有探测能力（capability-blocked）⇒ **拒绝**（不写记录、不开库）—— 修前它会自动建库，
//      把「读不到旧库」错标成「全新安装」，且以后永远不再检查；检查结论 absent 才建库；
//   ③ 写记录失败 ⇒ 不开库、通用失败（救援页），不留半个记录；
//   ④ 三类不可信结论 + 未登记原因 ⇒ 拒绝、不写记录、不开库；
//   ⑤ 第二次冷启动零探测直接 ready；2.0.3 写下的旧标记**不再跳过检查**（会重新检查并升级记录）；
//   ⑥ 源码结构：首启页文件与接线已删干净；`_layout` 不再有选择 / 导入跳转；
//   ⑦ 文案：`FIRST_RUN_UNSURE_MESSAGE` 无禁用词、不夸口。
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const REPO = fileURLToPath(new URL('../../', import.meta.url))
const read = (rel) => readFileSync(path.join(REPO, rel), 'utf8')

const firstRun = await loadTsModule('apps/mobile/src/shell/firstRunChoice.ts')
const bootPorts = await loadTsModule('apps/mobile/src/shell/adapters/bootPorts.ts')
const { RESCUE_COPY, classifyRescueReason, rescueReasonLine } = await loadTsModule(
  'apps/mobile/src/presentation/rescue/rescueCopy.ts',
)
const { runStartupSequence } = await loadTsModule('apps/mobile/src/bootstrap/startupSequence.ts')
const wiring = await loadTsModule('apps/mobile/src/shell/featureWiring.ts')
const { FEATURE_PORT_REQUIREMENTS } = await loadTsModule('apps/mobile/src/shell/featurePorts.ts')

const LAYOUT = read('apps/mobile/app/_layout.tsx')
const SCREEN_REL = 'apps/mobile/src/presentation/rescue/FirstRunChoiceScreen.tsx'
const KEY = firstRun.FRESH_INSTALL_MARKER_KEY
const FIRST_RUN_CODES = ['first-run-choice-required', 'first-run-import-required']

// ───────────────────────────── 替身（只替端口，不替被测逻辑） ─────────────────────────────

/** 生产真机的状态：桥已删除，capability 恒 blocked。 */
const bridgeLessProbe = () => {
  const calls = []
  return {
    calls,
    port: {
      capability: () => {
        calls.push('capability')
        return { status: 'blocked', reason: 'missing-bridge', detail: 'no-probe-channel' }
      },
      probe: async () => {
        calls.push('probe')
        return { status: 'capability-blocked' }
      },
    },
  }
}

const availableProbe = (result) => {
  const calls = []
  return {
    calls,
    port: {
      capability: () => {
        calls.push('capability')
        return { status: 'available', reason: 'probe-bridge', detail: '' }
      },
      probe: async () => {
        calls.push('probe')
        return result
      },
    },
  }
}

/** `events` 是共享时间线：写标记与开库谁先谁后，一眼可见。 */
const recordingIo = (events) => {
  const calls = []
  return {
    calls,
    io: {
      open: async () => {
        calls.push('open-sqlite')
        events.push('open-sqlite')
        return { name: 'driver' }
      },
      initSchema: async () => {
        calls.push('init-schema')
        events.push('init-schema')
      },
    },
  }
}

const kvBackend = (map = new Map(), { failWrite = false, events = [] } = {}) => ({
  map,
  ports: (key) => ({
    read: async () => (map.has(key) ? map.get(key) : null),
    write: async (value) => {
      events.push('write-marker')
      if (failWrite) throw new Error('disk full')
      map.set(key, value)
    },
    remove: async () => {
      map.delete(key)
    },
    now: () => 1_700_000_000_000,
  }),
})

const noMigrationMarker = {
  read: async () => ({ status: 'absent', detail: '存储里没有迁移完成标记' }),
  commit: async () => ({ status: 'invalid', detail: '本用例不写迁移标记' }),
  clear: async () => {},
}
const migratedMarker = {
  read: async () => ({ status: 'migrated', detail: '已迁移：v12 → v15' }),
  commit: async () => ({ status: 'invalid', detail: '本用例不写迁移标记' }),
  clear: async () => {},
}

test('#209: Android production uses a no-create native check on the same Expo directory and routes refusal to recovery', () => {
  const native = read('apps/mobile/modules/jingluo-native/android/src/main/java/expo/modules/jingluonative/JingluoNativeModule.kt')
  const driver = read('packages/infrastructure/src/storage/sqlite/expoSqliteDriver.ts')
  assert.match(LAYOUT, /const directory = getExpoSqliteDefaultDirectory\(\)[\s\S]*runFirstRunGatedBoot\(\{/)
  const recovery = read('apps/mobile/src/shell/adapters/legacyBackupRestoreNative.ts')
  const publication = read('apps/mobile/modules/jingluo-native/android/src/main/java/expo/modules/jingluonative/LegacyBackupPublication.kt')
  assert.match(LAYOUT, /createNativeLegacyBackupRestore\(\{ directory, databaseName, native: nativeHandles,/)
  assert.match(LAYOUT, /target: backupRestore\.target/)
  assert.match(recovery, /`\$\{directory\.replace\([^\n]+\}\s*\/\$\{databaseName\}`/)
  assert.match(recovery, /native\.inspectBackupRestoreTarget\(path, SQLITE_DRIVER_USER_VERSION\)/)
  assert.match(publication, /SQLiteDatabase\.OPEN_READONLY, noDelete/)
  assert.match(publication, /PRAGMA quick_check\(1\)/)
  assert.match(LAYOUT, /probe: legacyReadProbe,[\s\S]*?open: \(options\) => createExpoSqliteDriver\(\{ databaseName,[\s\S]*?\{ directory \}/)
  assert.match(LAYOUT, /if \(gate\.kind === 'refused'\)[\s\S]*?throw new BootDatabaseRefusedError/)
  assert.match(driver, /expoSQLite\.openDatabaseAsync\(databaseName, undefined, options\.directory\)/)
  const check = native.slice(native.indexOf('AsyncFunction("inspectMainDatabase")'), native.indexOf('AsyncFunction("legacyFilesDir")'))
  assert.match(check, /val flags = SQLiteDatabase\.OPEN_READONLY or SQLiteDatabase\.NO_LOCALIZED_COLLATORS/)
  assert.match(check, /openDatabase\(path, null, flags, DatabaseErrorHandler \{ _ -> \}\)/)
  assert.match(check, /PRAGMA quick_check\(1\)/)
})

const healthyTarget = { inspect: async () => ({ status: 'empty', sessionCount: null, detail: 'initialized database' }) }
test('#209: a migrated receipt cannot create or initialize a missing, corrupt or unverified target', async () => {
  for (const target of [
    { inspect: async () => ({ status: 'absent', sessionCount: null, detail: 'missing' }) },
    { inspect: async () => { throw new Error('SQLite database is corrupt') } },
    null,
  ]) {
    const kv = kvBackend()
    const { io, probe, run } = gate({ kv, marker: migratedMarker, target })
    const result = await run()
    assert.equal(result.kind, 'refused')
    assert.equal(result.code, 'main-database-unverified')
    assert.equal(result.preflight.mayOpenDatabase, false)
    assert.deepEqual(io.calls, [])
    assert.deepEqual(probe.calls, [])
    assert.equal(kv.map.size, 0)
  }
})

const gate = ({ kv, probe = bridgeLessProbe(), marker = noMigrationMarker, events = [], target = healthyTarget }) => {
  const io = recordingIo(events)
  return {
    io,
    probe,
    events,
    run: () =>
      firstRun.runFirstRunGatedBoot({
        probe: probe.port,
        target,
        marker,
        freshInstall: firstRun.createFreshInstallMarkerStore(kv.ports(KEY)),
        io: io.io,
        now: () => 1_700_000_000_000,
      }),
  }
}

// ── 真实启动序列的 ready 装配（与 w14-01 同一套槽位口径：宁可抛错也不假装有值） ──

const capability = () => ({ status: 'available', reason: 'supported', detail: '' })
const outOfScope = (name) => async () => {
  throw new Error(`${name} 不该在启动序列里被调用`)
}
const memoryStore = () => {
  const rows = new Map()
  return {
    read: async (k) => rows.get(k),
    write: async (k, text) => {
      rows.set(k, text)
    },
  }
}
const WITNESS_EMPTY = { committedAt: '', hasData: false }
const slotFixtures = () => ({
  sqlite: () => ({
    target: {
      ensureStore: async () => {},
      writeAll: async () => {},
      count: async () => 0,
      readIds: async () => [],
      witness: async () => WITNESS_EMPTY,
      markCommitted: async () => {},
      close: async () => {},
    },
    witness: async () => WITNESS_EMPTY,
    journalStore: memoryStore(),
    stateStore: memoryStore(),
  }),
  'legacy-idb': () => ({
    source: {
      version: async () => 12,
      storeNames: async () => ['sessions'],
      count: async () => 0,
      readAll: async () => [],
      close: async () => {},
    },
    sourceSnapshot: async () => ({ available: true, version: 12, recordCount: 0 }),
  }),
  'host-ports': () => ({ network: {}, secureStore: {}, files: {} }),
  'native-adapters': () => ({
    adapters: {
      lifecycle: { capability, snapshot: outOfScope('l.s'), subscribe: outOfScope('l.sub') },
      clipboardAudio: {
        capability: () => ({ clipboard: capability(), audio: capability() }),
        writeText: outOfScope('c.w'),
        readText: outOfScope('c.r'),
        playCue: outOfScope('c.p'),
      },
      checkout: { capability, openPayPage: outOfScope('k.o'), verifyPayment: outOfScope('k.v') },
      deviceIdentity: { capability, read: outOfScope('d.r'), rotate: outOfScope('d.rot') },
      appUpdate: { capability, installed: outOfScope('a.i'), check: outOfScope('a.c'), apply: outOfScope('a.a') },
    },
  }),
})
const readyLoad = () => {
  const registry = wiring.createPortRegistry()
  const fixtures = slotFixtures()
  for (const slot of wiring.PORT_SLOTS) registry.register(slot, fixtures[slot], { origin: `first-run-test:${slot}` })
  return wiring.createMobileEnvironmentLoader(
    {
      platform: 'ios',
      features: Object.fromEntries(
        Object.entries(FEATURE_PORT_REQUIREMENTS).map(([feature, members]) => [
          feature,
          Object.fromEntries(members.map((member) => [member, outOfScope(`${feature}.${member}`)])),
        ]),
      ),
      snapshot: {},
      clock: { now: () => 1_700_000_000_000 },
      ids: { next: () => 'id-1' },
      checksum: { sha256: async (text) => `h:${text.length}` },
    },
    registry,
  )
}

/** 与 `_layout.tsx` 的 `createProductionHostLoader` 同形：闸门 → refused 抛 BootDatabaseRefusedError / opened 装配。 */
const bootLoader = (g) => async () => {
  const outcome = await g.run()
  if (outcome.kind === 'refused') {
    throw new bootPorts.BootDatabaseRefusedError({
      code: outcome.code,
      reason: outcome.reason,
      preflight: outcome.preflight,
      trace: outcome.trace,
    })
  }
  return readyLoad()()
}

// ───────────── ① 标记命中 ⇒ 直接开库，零探测 ─────────────

test('FIRST-RUN ①：迁移完成标记命中 ⇒ 直接开库，零探测，不写「全新安装」标记', async () => {
  const kv = kvBackend()
  const g = gate({ kv, marker: migratedMarker })
  const outcome = await g.run()
  assert.equal(outcome.kind, 'opened')
  assert.equal(outcome.path, 'already-migrated')
  assert.deepEqual(g.probe.calls, [], '零探测')
  assert.deepEqual(g.io.calls, ['open-sqlite', 'init-schema'])
  assert.equal(kv.map.has(KEY), false, '迁过的机器不写「全新安装」标记')
})

test('FIRST-RUN ①：带核验证据的「全新安装」记录命中 ⇒ 直接开库，零探测，不重复写', async () => {
  const kv = kvBackend()
  await firstRun.createFreshInstallMarkerStore(kv.ports(KEY)).commit({
    confirmedAt: 1_600_000_000_000,
    verification: {
      conclusion: 'absent',
      ...firstRun.adaptLegacyIdbProbePort({}).describe(),
      legacyAppVersion: null,
      checkedAt: 1_600_000_000_000,
    },
  })
  const before = kv.map.get(KEY)
  const g = gate({ kv })
  const outcome = await g.run()
  assert.equal(outcome.kind, 'opened')
  assert.equal(outcome.path, 'fresh-install-record')
  assert.deepEqual(g.probe.calls, [], '凭已核验证据放行：零探测')
  assert.equal(kv.map.get(KEY), before, '已有带证据的记录不被改写')
  assert.equal(outcome.decision.situation, 'legacy-absent-target-present')

  const missing = gate({ kv, target: { inspect: async () => ({ status: 'absent', sessionCount: null, detail: 'missing' }) } })
  const refused = await missing.run()
  assert.equal(refused.kind, 'refused')
  assert.equal(refused.code, 'main-database-unverified')
  assert.deepEqual(missing.io.calls, [])
  assert.deepEqual(missing.probe.calls, [])
  assert.equal(kv.map.get(KEY), before)
})

// ────── ② 没有探测能力 ≠ 全新安装：拒绝（不写记录、不开库）；只有检查到 absent 才建库 ──────

test('FIRST-RUN ②：无任何记录 + 没有探测能力 ⇒ 拒绝：不写记录、一次库都不开', async () => {
  const events = []
  const kv = kvBackend(new Map(), { events })
  const g = gate({ kv, events })
  const outcome = await g.run()
  assert.equal(outcome.kind, 'refused', `「没有探测能力」不许当新装，实际 ${outcome.kind}`)
  assert.equal(outcome.code, 'legacy-store-capability-blocked')
  assert.equal(outcome.decision.situation, 'legacy-unknown')
  assert.equal(outcome.decision.action, 'preserve-and-retry')
  assert.equal(outcome.retryable, true, '「读不到」是暂时的：必须给重试入口')
  assert.deepEqual(events, [], '不许写记录（否则以后每次启动都会命中它）')
  assert.equal(kv.map.size, 0)
  assert.deepEqual(g.io.calls, [], 'io.open / io.initSchema 一次都不许调')
  assert.deepEqual(g.probe.calls, ['capability'], '只问到「有没有检查能力」，没有把缺失当成 absent')
})

test('FIRST-RUN ②：真跑 runStartupSequence + 没有探测能力 ⇒ blocked（无容器），不是 ready', async () => {
  const kv = kvBackend()
  const g = gate({ kv })
  const result = await runStartupSequence({ load: bootLoader(g), readPersistence: async () => ({ kind: 'ok' }) })
  assert.equal(result.state.kind, 'blocked')
  assert.equal(result.state.code, 'legacy-store-capability-blocked')
  assert.equal(result.container, null)
  assert.ok(!result.steps.includes('enter-ui'))
  assert.deepEqual(g.io.calls, [], '被拦住时一次库都没开')
  assert.equal(kv.map.size, 0)
})

test('FIRST-RUN ②：真跑 runStartupSequence + 检查结论 absent ⇒ ready（真新装仍然进得去）', async () => {
  const kv = kvBackend()
  const g = gate({ kv, probe: availableProbe({ status: 'not-found' }) })
  const result = await runStartupSequence({ load: bootLoader(g), readPersistence: async () => ({ kind: 'ok' }) })
  assert.equal(result.state.kind, 'ready', `确认没有旧库必须直接 ready：${JSON.stringify(result.state)}`)
  assert.ok(result.steps.includes('enter-ui'))
  assert.notEqual(result.container, null)
  const code = result.state.kind === 'blocked' ? result.state.code : ''
  for (const bad of FIRST_RUN_CODES) assert.notEqual(code, bad)
  assert.deepEqual(g.io.calls, ['open-sqlite', 'init-schema'], '整个过程只建一次库，不需要「选完再重跑」')
  assert.equal(kv.map.has(KEY), true, 'absent 分支必须留下带证据的记录')
})

test('FIRST-RUN ②：纯判定只产出判定表的动作，没有「等用户选」', () => {
  const absent = { status: 'absent', sourceVersion: null, recordCount: 0, reason: null, detail: '', via: 'live' }
  const found = { status: 'found', sourceVersion: 12, recordCount: 3, reason: null, detail: '', via: 'live' }
  const unknown = {
    status: 'unknown',
    sourceVersion: null,
    recordCount: null,
    reason: 'capability-blocked',
    detail: '',
    via: 'live',
  }
  const target = (status) => ({ status, sessionCount: status === 'has-sessions' ? 2 : null, detail: '' })
  const noRecord = { status: 'absent', detail: '' }
  const decide = (input) => firstRun.decideFirstRunBoot({ freshInstall: noRecord, ...input })

  assert.equal(decide({ legacy: found, target: target('empty') }).action, 'migrate-then-open')
  assert.equal(decide({ legacy: found, target: target('has-sessions') }).action, 'merge-then-open')
  assert.equal(decide({ legacy: absent, target: target('absent') }).action, 'init-empty-database')
  assert.equal(decide({ legacy: absent, target: target('empty') }).action, 'open-and-init')
  assert.equal(decide({ legacy: unknown, target: target('empty') }).action, 'preserve-and-retry')
  assert.equal(decide({ legacy: null }).action, 'recheck-legacy-store')
  for (const action of [
    'open-and-init',
    'migrate-then-open',
    'merge-then-open',
    'recheck-legacy-store',
    'init-empty-database',
    'preserve-and-retry',
  ]) {
    assert.ok(firstRun.BOOT_ACTIONS.includes(action), `${action} 必须在判定表的动作词表里`)
  }
  // 额外传 choice 也不改变结论：用户选择已不存在
  const withChoice = firstRun.decideFirstRunBoot({ freshInstall: noRecord, legacy: null, choice: 'import-from-old-version' })
  assert.equal(withChoice.action, 'recheck-legacy-store')
})

test('FIRST-RUN ②：记录是坏 JSON ⇒ 不认也不覆盖；只有这次真的检查出 absent 才覆盖成新记录', async () => {
  // a) 坏记录 + 读不到旧库：拒绝，且坏值原样保留（覆盖坏证据 = 把「上次到底怎么判的」抹掉）
  const kv = kvBackend(new Map([[KEY, '{not json']]))
  const g = gate({ kv })
  const refused = await g.run()
  assert.equal(refused.kind, 'refused')
  assert.equal(kv.map.get(KEY), '{not json', '读不懂的记录不许被悄悄覆盖')
  assert.deepEqual(g.io.calls, [])

  // b) 坏记录 + 这次检查结论是 absent ⇒ 覆盖成带证据的新记录，然后开库
  const kv2 = kvBackend(new Map([[KEY, '{not json']]))
  const g2 = gate({ kv: kv2, probe: availableProbe({ status: 'not-found' }) })
  const outcome = await g2.run()
  assert.equal(outcome.kind, 'opened')
  const reparsed = firstRun.parseFreshInstallMarker(JSON.parse(kv2.map.get(KEY)))
  assert.equal(reparsed.status, 'confirmed')
  assert.equal(reparsed.marker.verification.conclusion, 'absent', '新记录必须带这次核验的结论')
})

// ───────────── ③ 写记录失败 ⇒ 不开库、通用失败 ─────────────

test('FIRST-RUN ③：写记录失败 ⇒ 不开库、不留半个记录，走救援页的通用文案', async () => {
  const kv = kvBackend(new Map(), { failWrite: true })
  const g = gate({ kv, probe: availableProbe({ status: 'not-found' }) })
  const outcome = await g.run()
  assert.equal(outcome.kind, 'refused')
  assert.equal(outcome.code, firstRun.FIRST_RUN_MARKER_WRITE_FAILED_CODE)
  assert.deepEqual(g.io.calls, [], '写不成功就不许建库')
  assert.equal(kv.map.has(KEY), false, '不得留下半个记录')
  assert.notEqual(await firstRun.createFreshInstallMarkerStore(kv.ports(KEY)).read().then((r) => r.status), 'confirmed')
  // 救援页分类：不是 legacy-store-* ⇒ generic（通用文案，不说「旧记录无法确认」）
  assert.equal(classifyRescueReason(outcome.code), 'generic')
  assert.equal(rescueReasonLine(classifyRescueReason(outcome.code)), RESCUE_COPY.reason.generic)
})

test('FIRST-RUN ③：写记录失败 ⇒ 启动序列落 blocked（无容器），不是 ready', async () => {
  const kv = kvBackend(new Map(), { failWrite: true })
  const result = await runStartupSequence({
    load: bootLoader(gate({ kv, probe: availableProbe({ status: 'not-found' }) })),
  })
  assert.equal(result.state.kind, 'blocked')
  assert.equal(result.state.code, 'first-run-marker-write-failed')
  assert.equal(result.container, null)
  assert.ok(!result.steps.includes('enter-ui'))
})

// ───────────── ④ 三类不可信结论：拒绝 ─────────────

for (const status of ['unreadable', 'version-unknown', 'probe-failed']) {
  test(`FIRST-RUN ④：${status} ⇒ 拒绝、不写标记、不开库（进救援页）`, async () => {
    const kv = kvBackend()
    const g = gate({ kv, probe: availableProbe({ status, reason: `${status}-reason` }) })
    const outcome = await g.run()
    assert.equal(outcome.kind, 'refused', `${status} 必须拒绝，实际 ${outcome.kind}`)
    assert.equal(outcome.code, `legacy-store-${status}`)
    assert.equal(outcome.reason, firstRun.FIRST_RUN_UNSURE_MESSAGE)
    assert.deepEqual(g.io.calls, [], 'open / initSchema 一次都不许调')
    assert.equal(kv.map.size, 0, '不许写任何标记')
    // 启动序列真跑：blocked + 无容器 + 带这个 code
    const result = await runStartupSequence({
      load: bootLoader(gate({ kv: kvBackend(), probe: availableProbe({ status }) })),
    })
    assert.equal(result.state.kind, 'blocked')
    assert.equal(result.state.code, `legacy-store-${status}`)
    assert.equal(result.container, null)
  })
}

test('FIRST-RUN ④：未登记 / not-probed 的结论同样失败关闭，且探测契约只有三态', () => {
  assert.deepEqual(
    [...firstRun.LEGACY_PRESENCE_STATUSES],
    ['found', 'absent', 'unknown'],
    '三态契约：看不到（unknown）与没有（absent）在类型上就是两个值',
  )
  for (const reason of ['not-probed', 'something-new', 'probe-failed', 'unreadable', 'version-unknown']) {
    const decision = firstRun.decideFirstRunBoot({
      freshInstall: { status: 'absent', detail: '' },
      legacy: { status: 'unknown', sourceVersion: null, recordCount: null, reason, detail: '', via: 'live' },
    })
    assert.equal(decision.action, 'preserve-and-retry', reason)
    assert.equal(decision.code, `legacy-store-${reason}`)
    assert.equal(decision.writeFreshInstallRecord, false, `${reason} 时绝不许写「全新安装」记录`)
  }
})

// ───────────── ⑤ 第二次冷启动零探测 ─────────────

test('FIRST-RUN ⑤：第二次冷启动零探测直接 ready，且不再写记录', async () => {
  const events = []
  const kv = kvBackend(new Map(), { events })
  const first = await runStartupSequence({
    load: bootLoader(gate({ kv, events, probe: availableProbe({ status: 'not-found' }) })),
    readPersistence: async () => ({ kind: 'ok' }),
  })
  assert.equal(first.state.kind, 'ready')
  const writesAfterFirst = events.filter((e) => e === 'write-marker').length
  assert.equal(writesAfterFirst, 1)

  const g2 = gate({ kv, events })
  const second = await runStartupSequence({ load: bootLoader(g2), readPersistence: async () => ({ kind: 'ok' }) })
  assert.equal(second.state.kind, 'ready')
  assert.deepEqual(g2.probe.calls, [], '第二次零探测')
  assert.equal(events.filter((e) => e === 'write-marker').length, 1, '不再写记录')
})

test('FIRST-RUN ⑤：2.0.3 写下的旧标记不再跳过检查 —— 检查到旧库就迁移，读不到就失败关闭', async () => {
  const legacyWritten = JSON.stringify({
    schema: 'jingluo.first-run.fresh-install',
    markerVersion: 1,
    confirmedAt: 1_650_000_000_000,
    state: 'confirmed',
    userConfirmed: true,
  })

  // 0) 纯判定：旧标记只换来一次检查，绝不直接放行
  const pure = firstRun.decideFirstRunBoot({ freshInstall: { status: 'legacy-unverified', detail: '' }, legacy: null })
  assert.equal(pure.situation, 'fresh-install-marker-unverified')
  assert.equal(pure.action, 'recheck-legacy-store')
  assert.equal(pure.requiresLegacyCheck, true, '旧标记不再是跳过检查的理由')
  assert.equal(pure.causedByLegacyMarker, true)

  // a) 旧标记 + 这次检查到旧库 ⇒ 走迁移（不是「新装开空库」）
  const kvA = kvBackend(new Map([[KEY, legacyWritten]]))
  const probeA = availableProbe({ status: 'ok', version: 12, recordCount: 4 })
  const a = await gate({ kv: kvA, probe: probeA }).run()
  assert.equal(a.kind, 'opened')
  assert.equal(a.path, 'legacy-data-found')
  assert.equal(a.preflight.mustMigrate, true)
  assert.equal(probeA.calls.includes('probe'), true, '旧标记必须被重新检查')
  assert.equal(kvA.map.get(KEY), legacyWritten, '找到旧库时不许改写「没有旧库」记录')

  // b) 旧标记 + 读不到 ⇒ 失败关闭（修前这里会开空库，且以后永远不再检查）
  const kvB = kvBackend(new Map([[KEY, legacyWritten]]))
  const b = await gate({ kv: kvB }).run()
  assert.equal(b.kind, 'refused')
  assert.equal(b.code, 'legacy-store-capability-blocked')
  assert.equal(b.trace.includes('probe-legacy-store'), true, '旧标记必须换来一次真检查')
  assert.equal(kvB.map.get(KEY), legacyWritten, '读不到时不许把旧标记改成别的结论')

  // c) 旧标记 + 这次检查确认没有旧库 ⇒ 升级成带核验证据的记录，再开库
  const kvC = kvBackend(new Map([[KEY, legacyWritten]]))
  const c = await gate({ kv: kvC, probe: availableProbe({ status: 'not-found' }) }).run()
  assert.equal(c.kind, 'opened')
  assert.equal(c.path, 'legacy-absent-verified')
  const upgraded = firstRun.parseFreshInstallMarker(JSON.parse(kvC.map.get(KEY)))
  assert.equal(upgraded.status, 'confirmed', '旧标记必须升级成带核验证据的新记录')
  assert.equal(upgraded.marker.markerVersion, 2)
  assert.equal(upgraded.marker.verification.conclusion, 'absent')
})

// ───────────── ⑥ 源码结构钉子 ─────────────

test('FIRST-RUN ⑥：首启页文件已删除，`_layout.tsx` 不再引用任何首启选择 / 导入跳转', () => {
  assert.equal(existsSync(path.join(REPO, SCREEN_REL)), false, `${SCREEN_REL} 必须不存在`)
  for (const gone of [
    'FirstRunChoiceScreen',
    'FirstRunImportScreen',
    'FirstRunImportEntryJump',
    'FIRST_RUN_CHOICE_REQUIRED_CODE',
    'FIRST_RUN_IMPORT_REQUIRED_CODE',
    'FirstRunChoiceRequiredError',
    'FirstRunImportRequiredError',
    'firstRunChoiceRef',
    'chooseFirstRun',
    'importEntryPending',
    'isFirstRunStep',
    'FIRST_RUN_OPTIONS',
    'FIRST_RUN_IMPORT_CONFIRMED',
  ]) {
    assert.ok(!LAYOUT.includes(gone), `_layout.tsx 不得再出现 ${gone}`)
  }
  assert.doesNotMatch(LAYOUT, /choice:\s*readFirstRunChoice|readFirstRunChoice/, '加载器不再读用户选择')
  // 还在的：闸门 + 两条标记 + 拒绝 → BootDatabaseRefusedError
  assert.match(LAYOUT, /runFirstRunGatedBoot\(\{/)
  assert.match(LAYOUT, /FRESH_INSTALL_MARKER_KEY/)
  assert.match(LAYOUT, /gate\.kind === 'refused'[\s\S]*?throw new BootDatabaseRefusedError/)
})

test('FIRST-RUN ⑥：firstRunChoice.ts 不再导出任何无人使用的选择 / 文案 / 导入跳转符号', () => {
  const removed = [
    'FIRST_RUN_CHOICES',
    'FIRST_RUN_OPTIONS',
    'FIRST_RUN_COPY',
    'FIRST_RUN_CONFIRM_COPY',
    'FIRST_RUN_IMPORT_COPY',
    'FIRST_RUN_IMPORT_CONFIRMED',
    'FIRST_RUN_IMPORT_ENTRY',
    'FIRST_RUN_IMPORT_ENTRY_ROUTE',
    'FIRST_RUN_CHOICE_REQUIRED_CODE',
    'FIRST_RUN_IMPORT_REQUIRED_CODE',
    'FirstRunChoiceRequiredError',
    'FirstRunImportRequiredError',
    'shouldJumpToImportEntry',
    'EXPLICIT_CHOICE_OVERRIDABLE',
  ]
  for (const name of removed) assert.equal(name in firstRun, false, `${name} 必须已删除`)
  for (const kept of ['FIRST_RUN_UNSURE_MESSAGE', 'FIRST_RUN_MARKER_WRITE_FAILED_CODE', 'FRESH_INSTALL_MARKER_KEY', 'runFirstRunGatedBoot', 'decideFirstRunBoot']) {
    assert.ok(kept in firstRun, `${kept} 必须保留`)
  }
  // 全仓源码（不含 node_modules / build）没有人再引用被删的页面文件
  for (const rel of ['apps/mobile/app', 'apps/mobile/src']) {
    const stack = [path.join(REPO, rel)]
    while (stack.length > 0) {
      const dir = stack.pop()
      for (const entry of readdirSyncSafe(dir)) {
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) stack.push(full)
        else if (/\.(ts|tsx)$/.test(entry.name)) {
          assert.ok(!readFileSync(full, 'utf8').includes('FirstRunChoiceScreen'), `${full} 不得引用 FirstRunChoiceScreen`)
        }
      }
    }
  }
})

// ───────────── ⑦ 文案：拒绝提示 ─────────────

const SPEC_BANNED = [
  'capability', '预检', '迁移完成标记', '创建新库', 'PBKDF2', 'AES', 'GCM', '密钥槽', 'keyVersion', 'kdfVersion',
  '快照代数', '墓碑', '闭包', 'manifest', 'COMMITTED', 'journal', 'scope', 'SQLite', 'CAS', '内容寻址', 'SHA',
  'revision', '原子', '写入私有目录', 'Error', 'guard-failed', 'SnapshotCaptureError', 'BackupCryptoError',
  '端口', '装配', '卸载重装', '重装',
]
const hitsIn = (strings) =>
  strings.flatMap((text) =>
    SPEC_BANNED.filter((term) =>
      /^[\x00-\x7f]+$/.test(term) ? new RegExp(`(?<![A-Za-z])${term}(?![a-z])`).test(text) : text.includes(term),
    ).map((term) => `${term} ← ${text}`),
  )

test('FIRST-RUN ⑦：FIRST_RUN_UNSURE_MESSAGE 无禁用词、不提导入、不夸口', () => {
  const unsure = firstRun.FIRST_RUN_UNSURE_MESSAGE
  assert.match(unsure, /请完全关闭应用后重新打开再试，并先不要卸载应用/)
  assert.match(unsure, /暂时无法确认这台手机上有没有旧记录/)
  assert.deepEqual(hitsIn([unsure]), [])
  assert.ok(!unsure.includes('导入'), '库没打开，导入无处可写：不许提「导入」')
  assert.ok(!unsure.includes('聊天记录与备份'))
  assert.doesNotMatch(unsure, /一定|保证|完全恢复|马上就好/, '不夸口')
  // 证伪：含禁用词的样例必须被检出
  assert.ok(hitsIn(['先卸载重装', '端口未装配']).length >= 3)
  // 救援文案也不承诺导入
  const rescue = []
  const walk = (value) => {
    if (typeof value === 'string') rescue.push(value)
    else if (value !== null && typeof value === 'object') Object.values(value).forEach(walk)
  }
  walk(RESCUE_COPY.reason)
  for (const text of rescue) assert.doesNotMatch(text, /先导入|去导入|请导入/)
})

function readdirSyncSafe(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true })
  } catch {
    return []
  }
}
