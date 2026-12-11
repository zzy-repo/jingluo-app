// [layer: unit | 依赖: 无（纯函数 + 替身端口） | 耗时: <1s]
// P0-06（fix-D）：迁移状态机的**六态**判定，以及「无法确认时禁止建空库」这条铁律。
//
// 为什么单独立一个文件：老的 p3b-f15（四态）把「确认没有」和「无法确认」压成同一个
// `state-unknown`，于是「旧库探测失败」和「journal 损坏」在断言里长得一模一样 ——
// 只要哪天有人把 unknown 顺手当 fresh 放行，p3b 全绿而用户的数据已经没了。这里逐态钉：
//   1. 六态各有明确决策（动作 / 是否可建空库 / 是否只读 / 启动走向）；
//   2. `unknown` 与 `legacy-unreadable` **都不得产出「建空库」决策**（本轮的重点断言）；
//   3. `migration-verify-failed` 不得切换（`maySwitchToTarget:false` + 走恢复入口）；
//   4. 旧库探测「失败」→ `probe-failed` → `unknown`，**绝不是** `not-found`（后者会流向建空库）。
// 判定是纯函数，端口全用替身，不碰真 IDB、不需要浏览器。
//   node --import ./tests/helpers/injected.mjs --test tests/unit/fixD-boot-states.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installTsResolve } from '../helpers/dom-env.mjs'

installTsResolve()

const { classifyLaunch, LAUNCH_REASONS } = await import('../../packages/infrastructure/src/migration/boot/launch.ts')
const { decideBoot, refuseBoot, mayInitializeEmptyDatabase, bootContinuation, BOOT_CONTINUATIONS, READ_ONLY_STATES } =
  await import('../../packages/infrastructure/src/migration/boot/boot.ts')
const {
  BOOT_STATES,
  BOOT_STATE_POLICY,
  LEGACY_PROBE_STATUSES,
  STEADY_BOOT_STATE,
  legacyStateOf,
  bootContinuationOf,
  probeIsInconclusive,
} = await import('../../packages/infrastructure/src/migration/boot/bootStates.ts')
const J = await import('../../packages/infrastructure/src/migration/boot/journal.ts')
const S = await import('../../packages/infrastructure/src/migration/boot/state.ts')
// 组合根的模块（只为了拿 `legacySnapshotFromProbe` 这一个纯映射：探测结果 → 判定输入）。
const { legacySnapshotFromProbe } = await import('../../apps/mobile/src/shell/composeRoot.ts')
// 真实旧库探测端口的端口层（零 import 的纯 TS，Node 里可直接驱动）。
const { createLegacyIdbProbe, LEGACY_IDB_PROBE_STATUSES, LEGACY_IDB_PROBE_METHODS } = await import(
  '../../apps/mobile/src/shell/adapters/legacyIdbProbe.ts'
)

// ───────────────────────────── 夹具 ─────────────────────────────

/** 旧库概况的六种探测结论（`probe` 是 P0-06 新增的「我们到底探到过什么」）。 */
const SOURCE = {
  /** 探测成功：确认旧库不存在。**唯一**能支撑 confirmed-fresh 的输入。 */
  notFound: { available: true, recordCount: 0, probe: 'not-found' },
  /** 探测成功：旧库存在且可读，有数据。 */
  okWithData: { available: true, version: 12, recordCount: 6, probe: 'ok' },
  /** 探测成功：旧库存在且可读，但 0 条记录 —— 仍然是旧库，不许建空库冒充它。 */
  okEmpty: { available: true, version: 12, recordCount: 0, probe: 'ok' },
  /** 旧库存在但打不开。 */
  unreadable: { available: false, recordCount: 0, probe: 'unreadable', unavailableReason: 'NotFoundError' },
  /** 旧库存在但版本号读不出来。 */
  versionUnknown: { available: true, recordCount: 0, probe: 'version-unknown', unavailableReason: 'version-read-failed' },
  /** 探测动作本身失败（桥超时 / 抛错 / 返回体不合契约）。 */
  probeFailed: { available: false, recordCount: 0, probe: 'probe-failed', unavailableReason: 'TimeoutError' },
  /** 当前环境没有探测能力（Expo 侧未接桥）。 */
  capabilityBlocked: { available: false, recordCount: 0, probe: 'capability-blocked', unavailableReason: 'missing-bridge' },
  /** 调用方明确说「没探测过」。 */
  notProbed: { available: false, recordCount: 0, probe: 'not-probed', unavailableReason: 'not-probed' },
  /** 老端口（没有 probe 字段）：只给 available/recordCount。 */
  legacyEmpty: { available: true, version: 12, recordCount: 0 },
}

/** 默认输入 = 一台「旧库确认不存在、没有任何迁移痕迹」的机器。 */
const launch = (over = {}) =>
  classifyLaunch({
    state: { kind: 'absent' },
    journal: { kind: 'absent' },
    witness: {},
    source: SOURCE.notFound,
    ...over,
  })

/** 造一份 journal（可选地以成功 / 未完成 / 指定失败码结尾）。 */
const book = (outcome = 'committed', code = 'copy-failed') => {
  const begun = J.beginAttempt(J.emptyJournal(), { attemptId: 'a1', fromVersion: 12, toVersion: 15, at: 10 })
  if (outcome === 'running') {
    return begun.journal
  }
  if (outcome === 'committed') {
    return J.finishAttempt(begun.journal, 'a1', { outcome: 'succeeded', phase: 'committed', at: 20 })
  }
  return J.finishAttempt(begun.journal, 'a1', {
    outcome: 'failed',
    phase: 'failed',
    at: 20,
    failure: { code, message: '失败', at: 20 },
  })
}

/** 「能不能建空库」只看这一个入口（全仓唯一合法用法）。 */
const buildsEmptyDatabase = (decision) =>
  decision.action === 'initialize' || mayInitializeEmptyDatabase(decision) === true

// ───────────────────── ① confirmed-fresh：唯一允许建库 ─────────────────────

test('① confirmed-fresh：旧库确认不存在 + 无迁移痕迹 → 允许建空库，且只有这一态允许', () => {
  const d = launch()
  assert.equal(d.bootState, 'confirmed-fresh')
  assert.equal(d.state, 'fresh-install', '老投影仍是 fresh-install（不打断老调用方）')
  assert.equal(d.action, 'initialize')
  assert.equal(d.mayInitializeEmptyDatabase, true)
  assert.equal(d.mayClearExistingData, false, '即便是首次安装也没有「清库」这条路')
  assert.equal(bootContinuation(d), 'app')
  assert.equal(mayInitializeEmptyDatabase(d), true, '唯一合法建库分支')
  assert.deepEqual(d.reasons, [])

  // 老端口（没有 probe 字段）沿用老口径：available:true + 0 条 + 无历史 → 首次安装。
  const legacy = launch({ source: SOURCE.legacyEmpty })
  assert.equal(legacy.bootState, 'confirmed-fresh')

  // 但「探测明确说旧库存在（ok）」的同一台空库，**不许**当新装。
  const existsButEmpty = launch({ source: SOURCE.okEmpty })
  assert.equal(existsButEmpty.bootState, 'legacy-readable', '旧库存在就是旧库，空也一样')
  assert.equal(buildsEmptyDatabase(existsButEmpty), false)
})

// ───────────────────────── ② legacy-readable：必须迁移 ─────────────────────────

test('② legacy-readable：旧库存在且可读 → 必须迁移，禁止建空库', () => {
  const d = launch({ source: SOURCE.okWithData })
  assert.equal(d.bootState, 'legacy-readable')
  assert.equal(d.state, 'legacy-data-found')
  assert.equal(d.action, 'migrate')
  assert.equal(d.mayInitializeEmptyDatabase, false)
  assert.equal(buildsEmptyDatabase(d), false, '有旧库可迁移时建空库 = 丢数据')
  assert.equal(bootContinuation(d), 'app', '迁移是正常启动路径的一部分')

  const empty = launch({ source: SOURCE.okEmpty })
  assert.equal(empty.bootState, 'legacy-readable')
  assert.equal(empty.action, 'migrate')
  assert.deepEqual(empty.reasons, [LAUNCH_REASONS.sourcePresentButEmpty], '空旧库也要如实说明「它是存在的」')
})

// ─────────────────── ③ legacy-unreadable：安全模式 + 只读 ───────────────────

test('③ legacy-unreadable：旧库存在但打不开 / 版本不认识 → 只读安全模式，禁止建空库', () => {
  const cases = [
    [{ source: SOURCE.unreadable }, LAUNCH_REASONS.sourceUnreadable],
    [{ source: SOURCE.versionUnknown }, LAUNCH_REASONS.sourceVersionUnsupported],
    [{ source: { available: true, version: 11, recordCount: 3, probe: 'ok' } }, LAUNCH_REASONS.sourceVersionUnsupported],
    [{ source: { available: false, recordCount: 0 } }, LAUNCH_REASONS.sourceUnreadable],
  ]
  for (const [over, reason] of cases) {
    const d = launch(over)
    assert.equal(d.bootState, 'legacy-unreadable', `${reason} 应判「有旧库但不可用」`)
    assert.equal(d.state, 'state-unknown', '老投影仍是 state-unknown')
    assert.equal(d.action, 'refuse')
    assert.equal(d.mayInitializeEmptyDatabase, false)
    assert.equal(buildsEmptyDatabase(d), false, '有（读不了的）旧库时建空库 = 用一个空库顶掉它')
    assert.equal(d.recovery.readOnly, true, '只读保护')
    assert.equal(bootContinuation(d), 'recovery')
    assert.deepEqual(d.reasons, [reason], '真实原因要如实上报')
  }
})

// ───────────── ④ unknown：探测失败 / 未探测 / 能力缺失 → 禁止建空库 ─────────────

test('④ unknown（探测说不清）：probe-failed / capability-blocked / not-probed 全部拒启动', () => {
  for (const [label, source] of [
    ['probe-failed', SOURCE.probeFailed],
    ['capability-blocked', SOURCE.capabilityBlocked],
    ['not-probed', SOURCE.notProbed],
  ]) {
    const d = launch({ source })
    assert.equal(d.bootState, 'unknown', `${label} 必须落 unknown（不是 confirmed-fresh）`)
    assert.equal(d.state, 'state-unknown')
    assert.equal(d.action, 'refuse')
    assert.equal(d.mayInitializeEmptyDatabase, false)
    assert.equal(buildsEmptyDatabase(d), false, `${label} 时建空库 = 把「不知道」当成「没有」`)
    assert.equal(d.recovery.readOnly, true)
    assert.equal(bootContinuation(d), 'recovery')
    assert.match(d.reasons[0], /^legacy-probe-inconclusive:/, '要上报真实原因，不能只报一个 code')
    assert.ok(d.reasons[0].includes(label), `原因里要带上具体探测结论：${d.reasons[0]}`)
  }
})

test('④ unknown（事实自相矛盾 / 读不懂）：journal 损坏、状态文件损坏、见证读不了、有历史痕迹', () => {
  const cases = [
    [{ journal: { kind: 'corrupt', detail: 'line-not-json:2' } }, S.MIGRATION_REASONS.journalCorrupt],
    [{ state: { kind: 'corrupt', detail: 'checksum-mismatch' } }, LAUNCH_REASONS.stateFileCorrupt],
    [{ witness: { unavailable: true } }, S.MIGRATION_REASONS.storageUnreadable],
    [{ state: { kind: 'ok', file: { phase: 'idle', seq: 0, updatedAt: 1, attemptId: undefined } } },
      LAUNCH_REASONS.emptySourceWithHistory],
  ]
  for (const [over, reason] of cases) {
    const d = launch(over)
    assert.equal(d.bootState, 'unknown', `${reason} 应判说不清`)
    assert.equal(d.action, 'refuse')
    assert.equal(buildsEmptyDatabase(d), false)
    assert.deepEqual(d.reasons, [reason])
  }
})

// ────────── ⑤ migration-incomplete：按 journal 续作（可重试、不切换） ──────────

test('⑤ migration-incomplete：上次没写完 / 明确失败 → 可续作，但不切换、不清库', () => {
  const interrupted = launch({ journal: { kind: 'ok', journal: book('running') }, source: SOURCE.okWithData })
  assert.equal(interrupted.bootState, 'migration-incomplete')
  assert.equal(interrupted.state, 'migration-failed')
  assert.equal(interrupted.action, 'resume')
  assert.equal(interrupted.mayInitializeEmptyDatabase, false)
  assert.equal(buildsEmptyDatabase(interrupted), false)
  assert.equal(interrupted.recovery.readOnly, false, '数据原样，只是要续作（不是只读态）')
  assert.ok(interrupted.recovery.options.includes('retry-migration'))
  assert.equal(bootContinuation(interrupted), 'recovery', '续作必须由恢复入口接手，不能直接渲染应用')
  assert.deepEqual(interrupted.reasons, [S.MIGRATION_REASONS.journalUnfinished])

  const copyFailed = launch({ journal: { kind: 'ok', journal: book('failed', 'copy-failed') }, source: SOURCE.okWithData })
  assert.equal(copyFailed.bootState, 'migration-incomplete')
  assert.deepEqual(copyFailed.reasons, ['migration-failed:copy-failed'])
})

// ──── ⑥ migration-verify-failed：保留旧库与保护点，禁止切换 ────

test('⑥ migration-verify-failed：校验没过 → 保留旧库与保护点，禁止切换（不得 open）', () => {
  const d = launch({ journal: { kind: 'ok', journal: book('failed', 'verify-failed') }, source: SOURCE.okWithData })
  assert.equal(d.bootState, 'migration-verify-failed')
  assert.equal(d.state, 'migration-failed', '老投影仍是 migration-failed（移动端壳按它出「迁移失败」界面）')
  assert.equal(d.action, 'resume')
  assert.notEqual(d.action, 'open', '校验没过还切到新库 = 把没验过的数据当正本')
  assert.equal(d.mayInitializeEmptyDatabase, false)
  assert.equal(buildsEmptyDatabase(d), false)
  assert.equal(BOOT_STATE_POLICY[d.bootState].maySwitchToTarget, false, '矩阵里就该是 false')
  assert.equal(bootContinuation(d), 'recovery', '先回恢复入口，不许继续启动')
  assert.ok(d.recovery.options.includes('retry-migration'))
  assert.ok(d.recovery.options.includes('restore-verified-snapshot') === false, '没有已验证快照就不画饼')
  assert.deepEqual(d.reasons, ['migration-failed:verify-failed'])
})

// ─────────────────── 矩阵自检：六态齐全、只有一态能建库 ───────────────────

test('⑦ 矩阵自检：六态齐全，只有 confirmed-fresh 允许建空库，且禁止切换态写死在矩阵里', () => {
  const byState = new Map(Object.entries(BOOT_STATE_POLICY))
  for (const state of BOOT_STATES) {
    assert.ok(byState.has(state), `矩阵缺 ${state}`)
  }
  assert.equal(BOOT_STATES.length, 6, '六态（稳态 migrated 不算）')
  assert.ok(byState.has(STEADY_BOOT_STATE), '稳态也要有策略行（否则 bootContinuation 会掉回兜底）')

  const initializers = Object.values(BOOT_STATE_POLICY).filter((row) => row.mayInitializeEmptyDatabase).map((row) => row.bootState)
  assert.deepEqual(initializers, ['confirmed-fresh'], '任何改动让第二态能为 true，这里都会红')

  const forbiddenSwitch = ['legacy-unreadable', 'unknown', 'migration-incomplete', 'migration-verify-failed']
  for (const state of forbiddenSwitch) {
    assert.equal(BOOT_STATE_POLICY[state].maySwitchToTarget, false, `${state} 不许切换`)
    assert.equal(bootContinuationOf(state), 'recovery', `${state} 必须先走恢复入口`)
  }

  // 四态投影必须一一对上（老调用方读 state 时不会串档）
  assert.equal(legacyStateOf('confirmed-fresh'), 'fresh-install')
  assert.equal(legacyStateOf('legacy-readable'), 'legacy-data-found')
  assert.equal(legacyStateOf('legacy-unreadable'), 'state-unknown')
  assert.equal(legacyStateOf('unknown'), 'state-unknown')
  assert.equal(legacyStateOf('migration-incomplete'), 'migration-failed')
  assert.equal(legacyStateOf('migration-verify-failed'), 'migration-failed')
  assert.equal(legacyStateOf('migrated'), 'migrated')
  for (const state of forbiddenSwitch) {
    assert.ok(READ_ONLY_STATES.includes(legacyStateOf(state)) || BOOT_STATE_POLICY[state].readOnly === false)
  }
  for (const row of Object.values(BOOT_STATE_POLICY)) {
    assert.ok(BOOT_CONTINUATIONS.includes(row.continuation), `${row.bootState} 的走向非法`)
  }
})

// ───────────── 探测端口：失败必须是 probe-failed，绝不是 not-found ─────────────

test('⑧ 探测端口：桥抛错 / 返回体不合契约 → probe-failed（不是 not-found）；无桥 → capability-blocked', async () => {
  const throwing = createLegacyIdbProbe({
    request: async () => {
      throw new Error('bridge timeout')
    },
  })
  assert.equal((await throwing.probe()).status, 'probe-failed')

  const malformedStatus = createLegacyIdbProbe({ request: async () => ({ status: 'empty' }) })
  assert.equal((await malformedStatus.probe()).status, 'probe-failed', '不认识的 status 不许退化成 not-found')

  const noEvidence = createLegacyIdbProbe({ request: async () => ({ status: 'ok' }) })
  assert.equal((await noEvidence.probe()).status, 'probe-failed', '没有版本/计数就不算「探到了」')

  const notObject = createLegacyIdbProbe({ request: async () => 'pong' })
  assert.equal((await notObject.probe()).status, 'probe-failed')

  // 能力缺失（Expo 侧未接桥）：如实报 capability-blocked，绝不返回「旧库是空的」。
  const blocked = createLegacyIdbProbe()
  assert.equal(blocked.capability().status, 'blocked')
  const blockedResult = await blocked.probe()
  assert.equal(blockedResult.status, 'capability-blocked')
  assert.notEqual(blockedResult.status, 'not-found')

  // 正面结论必须是探测真的跑完并给出证据。
  const healthy = createLegacyIdbProbe({ request: async () => ({ status: 'ok', version: 12, recordCount: 4 }) })
  assert.deepEqual(await healthy.probe(), { status: 'ok', version: 12, recordCount: 4 })
  const absent = createLegacyIdbProbe({ request: async () => ({ status: 'not-found' }) })
  assert.equal((await absent.probe()).status, 'not-found')

  assert.deepEqual([...LEGACY_IDB_PROBE_METHODS], ['capability', 'probe'])
  assert.deepEqual(
    [...LEGACY_IDB_PROBE_STATUSES].sort(),
    [...LEGACY_PROBE_STATUSES].sort(),
    '端口层的探测状态必须与 boot 切片逐字相同（跨包不可相对 import，只能靠这条断言防漂移）',
  )
})

// ─────── 端到端：探测结果 → 快照 → 判定（失败路径绝不流向建空库） ───────

test('⑨ 端到端：探测失败/无能力 → unknown（禁止建库）；探测确认不存在 → confirmed-fresh', async () => {
  const decide = async (result) => launch({ source: legacySnapshotFromProbe(result) })

  const failed = await decide(await createLegacyIdbProbe({ request: async () => { throw new Error('boom') } }).probe())
  assert.equal(failed.bootState, 'unknown')
  assert.equal(buildsEmptyDatabase(failed), false)
  assert.equal(bootContinuation(failed), 'recovery')

  const blocked = await decide(await createLegacyIdbProbe().probe())
  assert.equal(blocked.bootState, 'unknown', '能力缺失 ≠ 空库')
  assert.equal(buildsEmptyDatabase(blocked), false)

  const absent = await decide(await createLegacyIdbProbe({ request: async () => ({ status: 'not-found' }) }).probe())
  assert.equal(absent.bootState, 'confirmed-fresh')
  assert.equal(mayInitializeEmptyDatabase(absent), true)

  const hasData = await decide(
    await createLegacyIdbProbe({ request: async () => ({ status: 'ok', version: 12, recordCount: 9 }) }).probe(),
  )
  assert.equal(hasData.bootState, 'legacy-readable')
  assert.equal(buildsEmptyDatabase(hasData), false)

  const unreadable = await decide(await createLegacyIdbProbe({ request: async () => ({ status: 'unreadable' }) }).probe())
  assert.equal(unreadable.bootState, 'legacy-unreadable')
  assert.equal(buildsEmptyDatabase(unreadable), false)

  // 快照映射本身的不变式：说不清的三种态一律 available:false **并且**带 probe。
  for (const status of ['probe-failed', 'capability-blocked', 'not-probed']) {
    const snapshot = legacySnapshotFromProbe({ status })
    assert.equal(snapshot.available, false)
    assert.equal(snapshot.probe, status)
  }
})

// ───────────── decideBoot / refuseBoot：读事实失败永远不是「全新装」 ─────────────

test('⑩ decideBoot / refuseBoot：读事实失败 → unknown（不是 confirmed-fresh），建库闸门关死', async () => {
  const textStore = (value) => ({ read: async () => value, write: async () => {} })
  const ports = (over = {}) => ({
    clock: { now: () => 1000 },
    ids: { next: () => 'id-1' },
    checksum: async (text) => `sum:${text.length}`,
    journalStore: textStore(undefined),
    stateStore: textStore(undefined),
    witness: async () => ({}),
    source: async () => SOURCE.notFound,
    ...over,
  })

  const fresh = await decideBoot(ports())
  assert.equal(fresh.bootState, 'confirmed-fresh')
  assert.equal(mayInitializeEmptyDatabase(fresh), true)

  const probeFailed = await decideBoot(ports({ source: async () => SOURCE.probeFailed }))
  assert.equal(probeFailed.bootState, 'unknown')
  assert.equal(mayInitializeEmptyDatabase(probeFailed), false, '探测失败绝不能建空库')
  assert.equal(bootContinuation(probeFailed), 'recovery')

  // 端口直接抛错（桥没了/存储读不了）→ 由调用方落 refuseBoot，同样不许建库。
  const thrown = await decideBoot(ports({ source: async () => { throw new Error('bridge gone') } })).catch((error) => refuseBoot(`boot-facts-unreadable:${error.message}`))
  assert.equal(thrown.bootState, 'unknown')
  assert.equal(thrown.action, 'refuse')
  assert.equal(mayInitializeEmptyDatabase(thrown), false)
  assert.equal(bootContinuation(thrown), 'recovery')

  // 造假的老决策对象（没有 bootState，布尔被错标成 true）：两个非首次安装的态都仍被拒绝。
  for (const state of ['state-unknown', 'legacy-data-found', 'migration-failed']) {
    const forged = { state, action: 'resume', mayInitializeEmptyDatabase: true, mayClearExistingData: false, reasons: [], recovery: { readOnly: false, options: [] } }
    assert.equal(mayInitializeEmptyDatabase(forged), false, `${state} + 错标布尔也必须拒绝`)
  }
  // 老口径仍然认「state 恰是 fresh-install 且布尔为 true」的那一种（w5 的双保险用例依赖它）
  const legacyFresh = { state: 'fresh-install', action: 'initialize', mayInitializeEmptyDatabase: true, mayClearExistingData: false, reasons: [], recovery: { readOnly: false, options: [] } }
  assert.equal(mayInitializeEmptyDatabase(legacyFresh), true)

  // 六态都不得被 probeIsInconclusive 误判：只有三种「说不清」的探测态算。
  assert.equal(probeIsInconclusive(undefined), false, '老端口（未提供 probe）不算说不清')
  assert.equal(probeIsInconclusive('ok'), false)
  assert.equal(probeIsInconclusive('not-found'), false)
  for (const status of ['probe-failed', 'capability-blocked', 'not-probed']) {
    assert.equal(probeIsInconclusive(status), true)
  }
})
