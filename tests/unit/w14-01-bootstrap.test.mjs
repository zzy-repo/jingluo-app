// [layer: unit | 依赖: 无（fake 槽位 + 内存端口，不碰网络 / IDB / RN / Android） | 耗时: <1s]
//
// W14-01 子项 C：启动序列的顺序、四态互斥、以及「blocked / version-too-new 绝不静默进主界面」。
//
// 每条都配了负向对照：
//   1. 四态互斥 —— 负向：把 `ready` 和 `blocked` 都当成「可以进」（`mayRenderMainUi` 就回 true 两次）；
//   2. 顺序 —— 负向：先读持久化再装配 / 失败后仍往下走（`steps` 里会出现 migrate）；
//   3. 版本太新 —— 负向：当成「数据坏了」进恢复模式清库（用户会丢数据，这比不动更坏）；
//   4. 能力复算 —— 负向：沿用平台静态基线（槽位没接上也报 available）。
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'
import { createWiringFixtures } from '../helpers/wiring-fixtures.mjs'
import { createBridgeEnv, OLD_A } from '../helpers/sqlite-bridge-host-env.mjs'

installTsResolve()

const wiring = await loadTsModule('apps/mobile/src/shell/featureWiring.ts')
const { FEATURE_PORT_REQUIREMENTS } = await loadTsModule('apps/mobile/src/shell/featurePorts.ts')
const bootState = await loadTsModule('apps/mobile/src/bootstrap/bootState.ts')
const capabilities = await loadTsModule('apps/mobile/src/bootstrap/capabilities.ts')
const sequence = await loadTsModule('apps/mobile/src/bootstrap/startupSequence.ts')

const { PORT_SLOTS } = wiring

const capture = async (fn) => {
  try {
    return { ok: true, value: await fn() }
  } catch (error) {
    return { ok: false, error }
  }
}

// ───────────────────────── 假槽位（与装配用例同一套口径：宁可抛错也不假装有值）

// 共用假槽位夹具（tests/helpers/wiring-fixtures.mjs）：宁可抛错也不假装有值
const { capability, outOfScope, memoryStore, featurePorts, platformAdapters, slotFixtures, WITNESS_EMPTY } = createWiringFixtures({
  FEATURE_PORT_REQUIREMENTS,
  message: (name) => `${name} 不该在启动序列里被调用`,
})

const seedFor = () => ({
  platform: 'ios',
  features: featurePorts(),
  snapshot: {},
  clock: { now: () => 1_700_000_000_000 },
  ids: { next: () => 'id-1' },
  checksum: { sha256: async (text) => `h:${text.length}` },
})

/** 一个能真装配成功的 loader：注册表按槽位填满，返回 `createMobileEnvironmentLoader`。 */
const readyLoader = (fixtures = slotFixtures()) => {
  const registry = wiring.createPortRegistry()
  for (const slot of PORT_SLOTS) {
    registry.register(slot, fixtures[slot], { origin: `w14-01-test:${slot}` })
  }
  return { registry, load: wiring.createMobileEnvironmentLoader(seedFor(), registry) }
}

// ───────────────────────── 1. 四态互斥 + 「能不能进主界面」只有一处判定

test('四态正好四个 kind，且只有 ready 允许进主界面', () => {
  assert.deepEqual([...bootState.BOOT_STATE_KINDS], ['ready', 'blocked', 'version-too-new', 'recovering'])

  const states = [
    { kind: 'ready', reason: '就绪', boot: { phase: 'normal', decision: { decision: 'fresh-install' }, recoveryOptions: [], failure: null } },
    { kind: 'blocked', code: 'missing-ports', reason: '缺端口', gaps: [] },
    { kind: 'version-too-new', reason: '版本太新', foundVersion: 9, supportedVersion: 3 },
    { kind: 'recovering', reason: '恢复', phase: 'read-only-safe-mode', recoveryOptions: ['export-archive'], failure: null },
  ]
  const permitted = states.filter((state) => bootState.mayRenderMainUi(state)).map((state) => state.kind)
  assert.deepEqual(permitted, ['ready'], '四态里只能有一个允许进主界面')

  // 每态都有自己的摘要文案，且互不相同（界面不能靠猜）
  const summaries = states.map((state) => bootState.describeBootState(state))
  assert.equal(new Set(summaries.map((summary) => summary.kind)).size, 4)
  assert.equal(new Set(summaries.map((summary) => summary.title)).size, 4)
  assert.equal(summaries.find((summary) => summary.kind === 'blocked').showsRecovery, false)
  assert.equal(summaries.find((summary) => summary.kind === 'version-too-new').showsRecovery, true)
})

test('迁移结论 → 四态：只有 normal 变 ready，其余（含只读安全模式）一律 recovering', () => {
  const normal = bootState.readyOrRecovering({ phase: 'normal', decision: { decision: 'fresh-install' }, recoveryOptions: [], failure: null })
  assert.equal(normal.kind, 'ready')

  for (const phase of ['read-only-safe-mode', 'migration-failed', 'legacy-data-found', 'migrating']) {
    const state = bootState.readyOrRecovering({ phase, decision: { decision: phase }, recoveryOptions: [], failure: null })
    assert.equal(state.kind, 'recovering', `${phase} 不许被当成 ready`)
    assert.equal(bootState.mayRenderMainUi(state), false)
  }
})

// ───────────────────────── 2. 顺序：装配失败就停（绝不静默进界面）

test('装配失败 ⇒ blocked，且只走过 assemble 一格（不读持久化、不迁移、不进界面）', async () => {
  const result = await sequence.runStartupSequence({
    load: async () => {
      throw new wiring.PortAssemblyError([{ kind: 'port-slot', name: 'sqlite', detail: '等 W11-01 的 target' }])
    },
  })
  assert.equal(result.state.kind, 'blocked')
  assert.equal(result.state.code, 'missing-ports')
  assert.equal(result.state.gaps.length, 1)
  assert.deepEqual([...result.steps], ['assemble'])
  assert.equal(result.container, null)
  assert.equal(result.boot, null)
  assert.equal(bootState.mayRenderMainUi(result.state), false, '装配失败绝对不能进主界面')
  assert.equal(result.steps.includes('enter-ui'), false)
})

test('真·缺槽位（走真装配）同样 blocked，且缺口逐条带出来', async () => {
  const registry = wiring.createPortRegistry()
  const fixtures = slotFixtures()
  registry.register('sqlite', fixtures.sqlite, { origin: 'only-one' })
  const result = await sequence.runStartupSequence({
    load: wiring.createMobileEnvironmentLoader(seedFor(), registry),
  })
  assert.equal(result.state.kind, 'blocked')
  assert.deepEqual(
    result.state.gaps.map((gap) => gap.name).sort(),
    PORT_SLOTS.filter((slot) => slot !== 'sqlite').sort(),
  )
  assert.equal(bootState.mayRenderMainUi(result.state), false)
})

test('版本比本应用新 ⇒ version-too-new：不迁移、不进界面、也不许当成「数据坏了」去清库', async () => {
  const { load } = readyLoader()
  let persistenceReads = 0
  const result = await sequence.runStartupSequence({
    load,
    readPersistence: async () => {
      persistenceReads += 1
      return { kind: 'version-too-new', reason: '存储是 schema 9，本应用只认到 3', foundVersion: 9, supportedVersion: 3 }
    },
  })
  assert.equal(persistenceReads, 1, '持久化只读一次（读两次说明流程在打转）')
  assert.equal(result.state.kind, 'version-too-new')
  assert.equal(result.state.foundVersion, 9)
  assert.equal(result.state.supportedVersion, 3)
  assert.deepEqual([...result.steps], ['assemble', 'read-persistence'])
  assert.equal(result.boot, null, '版本太新时不许跑迁移')
  assert.equal(bootState.mayRenderMainUi(result.state), false)
})

test('装配 + 持久化 + 迁移全绿 ⇒ ready，并且是唯一走过 enter-ui 的路径', async () => {
  const { load } = readyLoader()
  const result = await sequence.runStartupSequence({ load, readPersistence: async () => ({ kind: 'ok' }) })
  assert.equal(result.state.kind, 'ready')
  assert.deepEqual([...result.steps], ['assemble', 'read-persistence', 'migrate', 'enter-ui'])
  assert.equal(bootState.mayRenderMainUi(result.state), true)
  assert.equal(result.container === null, false)
  assert.equal(result.boot === null, false)
})

test('迁移阶段出问题 ⇒ recovering：容器保留（能导出）、但绝不进主界面', async () => {
  const { load } = readyLoader()
  const result = await sequence.runStartupSequence({
    load,
    readPersistence: async () => {
      throw new Error('状态文件读不动')
    },
  })
  assert.equal(result.state.kind, 'recovering')
  assert.equal(result.state.phase, 'read-only-safe-mode')
  assert.equal(result.container === null, false, '恢复模式下容器必须留着给导出用')
  assert.deepEqual([...result.steps], ['assemble', 'read-persistence'])
  assert.equal(bootState.mayRenderMainUi(result.state), false)
})

test('enter-ui waits for published repository readiness and rejects unreadable data without a container', async () => {
  let release
  let started
  const verifying = new Promise((resolve) => { started = resolve })
  const probe = new Promise((_, reject) => { release = reject })
  let settled = false
  const pending = sequence.runStartupSequence({
    load: readyLoader().load,
    verifyReady: async () => { started(); await probe },
  }).then((result) => { settled = true; return result })
  await verifying
  assert.equal(settled, false)
  release(new Error('private-repository-detail'))
  const result = await pending
  assert.equal(result.state.kind, 'blocked')
  assert.equal(result.state.code, 'startup-data-unreadable')
  assert.doesNotMatch(result.state.reason, /private-repository-detail/)
  assert.equal(result.container, null)
  assert.ok(!result.steps.includes('enter-ui'))
})

test('a stale route is allowed only if the representative listed session can be opened', async () => {
  const opened = []
  const sessionNotFound = { ok: false, error: { code: 'session-not-found' } }
  const sessions = {
    list: async () => ({ ok: true, value: [{ id: 'migrated' }] }),
    open: async (id) => { opened.push(id); return sessionNotFound },
  }
  await assert.rejects(sequence.verifyStartupSessionReadiness(sessions, 'stale'), /startup-session-unreadable/)
  assert.deepEqual(opened, ['stale', 'migrated'])
  await sequence.verifyStartupSessionReadiness({
    ...sessions, open: async (id) => id === 'migrated' ? { ok: true } : sessionNotFound,
  }, 'stale', ['migrated'])
})

test('missing expected migrated sessions are not an empty install; a verified empty repository can boot', async () => {
  const sessions = {
    list: async () => ({ ok: true, value: [] }),
    open: async () => assert.fail('an empty workspace has no session to open'),
  }
  await assert.rejects(sequence.verifyStartupSessionReadiness(sessions, null, ['migrated']), /startup-migrated-sessions-missing/)
  assert.deepEqual(await sequence.verifyStartupSessionReadiness(sessions, null), { requestedSessionId: null, session: null })
  assert.deepEqual(await sequence.verifyStartupSessionReadiness(sessions, 'new'), { requestedSessionId: 'new', session: null })
  await assert.rejects(sequence.verifyStartupSessionReadiness({ ...sessions, list: async () => ({ ok: false }) }, null), /startup-session-list-unreadable/)
})

test('after reopening committed SQLite, corrupt session content fails readiness despite a successful journal', async (t) => {
  const env = await createBridgeEnv()
  let reopened
  t.after(async () => { await reopened?.close(); await env.remove() })
  const targetPhases = []
  assert.equal((await env.migrate({ onTargetPhase(phase) {
    targetPhases.push(phase)
    throw new Error('display-only observer failed')
  } })).status, 'migrated')
  assert.deepEqual(targetPhases, ['applying', 'readback'])
  reopened = await env.restart()
  assert.equal((await reopened.journalOf()).status.migrated, true)
  const { listSessions } = await loadTsModule('src/features/sessions/application/listSessions.ts')
  const { openSession } = await loadTsModule('src/features/sessions/application/openSession.ts')
  const store = reopened.ports.readBack
  const sessions = { list: () => listSessions({ store }), open: (id) => openSession({ store }, id) }
  await sequence.verifyStartupSessionReadiness(sessions, OLD_A.id)

  const update = await reopened.driver.prepare('UPDATE sessions SET payload = ? WHERE id = ?')
  assert.equal((await update.run(['{', OLD_A.id])).changes, 1)
  assert.equal((await reopened.journalOf()).status.migrated, true)
  assert.equal((await sessions.list()).ok, true, 'summary columns still look usable')
  await assert.rejects(sequence.verifyStartupSessionReadiness(sessions, OLD_A.id), /startup-session-unreadable/)
})

test('启动序列的步骤表本身就是顺序（不提供「跳过某一步」的开关）', () => {
  assert.deepEqual([...sequence.STARTUP_STEPS], ['assemble', 'read-persistence', 'migrate', 'enter-ui'])
})

// ───────────────────────── 3. 能力六项按实际装配结果复算

test('空注册表 ⇒ 六项全部 unavailable，且原因写明「等什么」', () => {
  const table = capabilities.deriveCapabilityTable({ platform: 'ios', registry: wiring.createPortRegistry() })
  const keys = Object.keys(capabilities.CAPABILITY_SOURCES)
  assert.equal(keys.length, 6)
  for (const key of keys) {
    assert.equal(table[key].status, 'unavailable', `${key} 没接上却报 ${table[key].status}`)
    assert.equal(table[key].reason.length > 0, true)
  }
  // 报告形状：六个键一个不少，值都是合法的三档
  const report = capabilities.toCapabilityReport(table)
  assert.deepEqual(Object.keys(report).sort(), keys.sort())
  assert.equal(Object.values(report).every((status) => ['available', 'degraded', 'unavailable'].includes(status)), true)
})

test('四槽位齐全（原生） ⇒ 六项与装配一致；平台自报 blocked 的那项必须是 unavailable', () => {
  const { registry } = readyLoader()
  const full = capabilities.deriveCapabilityTable({ platform: 'ios', registry })
  assert.equal(full['sqlite-main-store'].status, 'available')
  assert.equal(full['secure-credentials'].status, 'available')
  assert.equal(full['files-and-originals'].status, 'available')
  assert.equal(full['archive-share'].status, 'available')

  const blockedClipboard = {
    lifecycle: capability(),
    checkout: capability(),
    deviceIdentity: capability(),
    appUpdate: capability(),
    clipboardAudio: {
      clipboard: capability(),
      audio: { status: 'blocked', reason: 'missing-bridge', detail: '本机没有音频通道' },
    },
  }
  const partial = capabilities.deriveCapabilityTable({ platform: 'ios', registry, adapterCapabilities: blockedClipboard })
  assert.equal(partial.speech.status, 'unavailable', '端口自报 blocked 不许被美化')
  assert.match(partial.speech.reason, /没有音频通道/)
  // 与装配无关的那几项不许被这一项带着一起掉下来
  assert.equal(partial['sqlite-main-store'].status, 'available')
})

test('缺一个槽位 ⇒ 只掉它承载的能力（其余不变），Web 平台同一份装配判 degraded', () => {
  const fixtures = slotFixtures()
  const registry = wiring.createPortRegistry()
  for (const slot of PORT_SLOTS) {
    if (slot === 'host-ports') continue
    registry.register(slot, fixtures[slot], { origin: `w14-01-test:${slot}` })
  }
  const table = capabilities.deriveCapabilityTable({ platform: 'android', registry })
  assert.equal(table['secure-credentials'].status, 'unavailable')
  assert.equal(table['files-and-originals'].status, 'unavailable')
  assert.equal(table['sqlite-main-store'].status, 'available')
  assert.equal(table['archive-share'].status, 'available')

  const webRegistry = readyLoader(fixtures).registry
  const web = capabilities.deriveCapabilityTable({ platform: 'web', registry: webRegistry })
  assert.equal(web['sqlite-main-store'].status, 'degraded', 'Web 介质与目标基线不同，必须如实降级')
  assert.equal(web['in-app-update'].status, 'degraded')
  assert.equal(web['sqlite-main-store'].reason.includes('Web'), true)
})

test('describeCapabilities 与 deriveCapabilityTable 说法一致（诊断页不许自己再判一遍）', () => {
  const { registry } = readyLoader()
  const rows = capabilities.describeCapabilities({ platform: 'ios', registry })
  const table = capabilities.deriveCapabilityTable({ platform: 'ios', registry })
  assert.equal(rows.length, 6)
  for (const row of rows) {
    assert.equal(row.status, table[row.capability].status)
    assert.equal(row.slot, capabilities.CAPABILITY_SOURCES[row.capability].slot)
  }
})

// ───────────────────────── 4. 更新闸门只做投影，不做 UI、不发请求

test('启动闸门接入点在没有快照时也给出合法的只读投影（不锁人、也不伪造「已是最新」）', async () => {
  const updateGate = await loadTsModule('apps/mobile/src/bootstrap/updateGate.ts')
  const state = updateGate.deriveStartupUpdateGate({
    versionCode: 12,
    platform: 'android',
    lastCheckedAt: null,
    now: 1_700_000_000_000,
    snapshot: null,
    variant: 'standard',
    channel: 'stable',
    snoozeUntil: null,
  })
  assert.equal(state.gate.tier, 'none')
  assert.equal(state.readOnly.readOnly, false)
  // 没进只读就不该有原因（「没锁」却带一条原因 = 界面会显示一句莫名其妙的话）
  assert.equal(state.readOnly.reason, null)
  assert.equal(state.readOnly.requiredVersionCode, null)
  assert.equal(state.fromSnapshot, false)
})

test('启动序列把闸门结果原样透出；闸门自己抛错时不锁人（fail-open，但不静默）', async () => {
  const { load } = readyLoader()
  const locked = await sequence.runStartupSequence({
    load,
    updateGate: async () => ({ readOnly: true, reason: 'forced-update', requiredVersionCode: 99 }),
  })
  assert.equal(locked.state.kind, 'ready')
  assert.equal(locked.readOnly.readOnly, true)
  assert.equal(locked.readOnly.requiredVersionCode, 99)

  const failing = await sequence.runStartupSequence({
    load,
    updateGate: async () => {
      throw new Error('清单算不出来')
    },
  })
  assert.equal(failing.state.kind, 'ready', '更新策略算不出来不许把人挡在门外')
  assert.equal(failing.readOnly, null)
})
