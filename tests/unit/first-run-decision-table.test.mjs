// [layer: unit | 依赖: 无（纯判定表 + 内存端口替身，不碰真机 / 真 SQLite / 真 SecureStore / 真探测） | 耗时: <1s]
//
// B 线：**显式启动判定表**（`apps/mobile/src/shell/firstRunChoice.ts` 的 `decideFirstRunBoot`）。
//
// 修前的病：判定是「状态字符串 → 自动新装」—— `capability-blocked`（桥已删除、根本没有探测能力）
// 与 `not-found` 被一起算成「本机首次启动」，闸门于是自动写下一条含义模糊的「全新安装」标记并
// 直接开空库；而且旧版 2.0.3 写过的同类标记还能让之后每次启动**都跳过检查**，把错标固化成永久结论。
//
// 这里逐行钉住判定表的六种情况（表在文件头的注释里，代码在 `BOOT_SITUATIONS` / `BOOT_ACTIONS`），
// 以及四条回归护栏：
//   R1 旧标记不再跳过检查（只换来一次只读检查）；
//   R2 `unknown` 绝不写「全新安装」记录（一条也不写、一次库都不开）；
//   R3 只有 `absent` 才允许初始化空库（`found` 走迁移 / 合并，`unknown` 失败关闭）；
//   R4 可复核的迁移记录命中时**零探测**（连能力都不问）。
// 另有端口接线用例：三态契约只有三个值、旧六态探测口只能翻成 found / absent / unknown。
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const firstRun = await loadTsModule('apps/mobile/src/shell/firstRunChoice.ts')

const NOW = 1_700_000_000_000

// ───────────────────────────── 替身（只替端口，不替被测逻辑） ─────────────────────────────

/** 一次只读检查的结论（三态契约）。 */
const live = (status, extra = {}) => ({
  status,
  sourceVersion: status === 'found' ? 12 : status === 'absent' ? null : null,
  recordCount: status === 'found' ? 4 : status === 'absent' ? 0 : null,
  reason: null,
  detail: `测试替身：${status}`,
  via: 'live',
  ...extra,
})

const targetState = (status, sessionCount = null) => ({
  status,
  sessionCount: status === 'has-sessions' ? (sessionCount ?? 3) : null,
  detail: `测试替身：${status}`,
})

/** 键值后端（SecureStore 的替身）。 */
const kv = (map = new Map()) => ({
  map,
  ports: (key) => ({
    read: async () => (map.has(key) ? map.get(key) : null),
    write: async (value) => {
      map.set(key, value)
    },
    remove: async () => {
      map.delete(key)
    },
    now: () => NOW,
  }),
})

/** 三态只读检查口：`calls` 就是「有没有真的检查过」的证据。 */
const probeOf = (outcome) => {
  const calls = []
  return {
    calls,
    port: {
      describe: () => ({ source: 'test-presence-probe', sourceVersion: 3 }),
      check: async () => {
        calls.push('check')
        return typeof outcome === 'function' ? outcome() : outcome
      },
    },
  }
}

/** 主库状态口：`calls` 证明「有没有看过主库」。 */
const targetOf = (state) => {
  const calls = []
  return {
    calls,
    port: {
      inspect: async () => {
        calls.push('inspect')
        return state
      },
    },
  }
}

/** 数据库动作口：`calls` 是「有没有碰过库」的证据。 */
const ioOf = () => {
  const calls = []
  return {
    calls,
    io: {
      open: async () => {
        calls.push('open-sqlite')
        return { name: 'driver' }
      },
      initSchema: async () => {
        calls.push('init-schema')
      },
    },
  }
}

const migrationRecordOf = (status, detail = '标记结论') => ({
  read: async () => ({ status, detail }),
  commit: async () => ({ status: 'invalid', detail: '本用例不写迁移记录' }),
  clear: async () => {},
})

const migrationRunOf = (status, attemptId = 'attempt-1') => ({ read: async () => ({ status, attemptId, detail: status }) })

const freshStore = (map) => firstRun.createFreshInstallMarkerStore(kv(map).ports(firstRun.FRESH_INSTALL_MARKER_KEY))

const recordWritten = (map) => {
  const raw = map.get(firstRun.FRESH_INSTALL_MARKER_KEY)
  return raw === undefined ? null : firstRun.parseFreshInstallMarker(JSON.parse(raw))
}

/**
 * 跑一遍闸门：默认全部端口都是「没有记录 / 没有旧库 / 主库不存在」。
 * 每个用例只覆盖它要证的那一项。
 */
const runGate = async (overrides = {}) => {
  const map = overrides.map ?? new Map()
  const probe = overrides.probe ?? probeOf(live('absent'))
  const target = overrides.target ?? targetOf(targetState('absent'))
  const io = overrides.io ?? ioOf()
  const outcome = await firstRun.runFirstRunBootGated({
    legacyProbe: probe.port,
    ...(overrides.withTarget === false ? {} : { target: target.port }),
    ...(overrides.migrationRecord === undefined ? {} : { migrationRecord: overrides.migrationRecord }),
    ...(overrides.migrationRun === undefined ? {} : { migrationRun: overrides.migrationRun }),
    freshInstall: overrides.freshInstall ?? freshStore(map),
    io: io.io,
    now: () => NOW,
  })
  return { outcome, map, probe, target, io }
}

test('旧读取器写出的 absent 收据不能挡住新版找回会话；重查失败也不能建空库', async () => {
  const map = new Map()
  const old = probeOf(live('absent'))
  old.port.describe = () => ({ source: 'test-presence-probe', sourceVersion: 1 })
  await runGate({ map, probe: old })
  const previous = map.get(firstRun.FRESH_INSTALL_MARKER_KEY)
  assert.ok(previous)
  const blocked = await runGate({ map, probe: probeOf(live('unknown')) })
  assert.equal(blocked.outcome.kind, 'refused')
  assert.deepEqual(blocked.io.calls, [])
  assert.equal(map.get(firstRun.FRESH_INSTALL_MARKER_KEY), previous)
  const found = await runGate({ map, probe: probeOf(live('found')), target: targetOf(targetState('has-sessions')) })
  assert.deepEqual(found.probe.calls, ['check'])
  assert.equal(found.outcome.decision.action, 'merge-then-open')
  const absent = await runGate({ map, probe: probeOf(live('absent')) })
  assert.equal(absent.outcome.kind, 'opened')
  assert.equal(recordWritten(map).marker.verification.sourceVersion, 3)
  const next = await runGate({ map })
  assert.deepEqual(next.probe.calls, [], '新版确认为空后，不应冷启动时重复检查')
})

// ───────────────────────── 判定表：六行 + 四条派生行，逐行单测 ─────────────────────────

/**
 * 表驱动的骨头：`situation` / `action` 与两个开关，一行一条断言。
 * `decideFirstRunBoot` 不做任何 IO，所以这里给的就是「情况 → 行为」的完整对照。
 */
const TABLE = [
  {
    row: '主库有可复核的迁移完成记录',
    input: { target: targetState('has-sessions'), migrationRecord: { status: 'migrated', detail: '已迁移：v12 → v15（attempt-1）' } },
    situation: 'migration-record-verified',
    action: 'open-and-init',
    requiresLegacyCheck: false,
    writeFreshInstallRecord: false,
  },
  {
    row: '找到旧库 + 目标库为空',
    input: { legacy: live('found'), target: targetState('empty') },
    situation: 'legacy-found-target-empty',
    action: 'migrate-then-open',
    requiresLegacyCheck: false,
    writeFreshInstallRecord: false,
  },
  {
    row: '找到旧库 + 目标库已有会话',
    input: { legacy: live('found'), target: targetState('has-sessions') },
    situation: 'legacy-found-target-has-sessions',
    action: 'merge-then-open',
    requiresLegacyCheck: false,
    writeFreshInstallRecord: false,
  },
  {
    row: '只有 2.0.3 写过的「全新安装」标记',
    input: { freshInstall: { status: 'legacy-unverified', detail: '旧版标记' }, legacy: null },
    situation: 'fresh-install-marker-unverified',
    action: 'recheck-legacy-store',
    requiresLegacyCheck: true,
    writeFreshInstallRecord: false,
    causedByLegacyMarker: true,
  },
  {
    row: '已可靠确认没有旧库（absent）+ 主库不存在',
    input: { legacy: live('absent'), target: targetState('absent') },
    situation: 'legacy-absent-target-absent',
    action: 'init-empty-database',
    requiresLegacyCheck: false,
    writeFreshInstallRecord: true,
  },
  {
    row: '已可靠确认没有旧库（absent）+ 主库存在',
    input: { legacy: live('absent'), target: targetState('has-sessions', 2) },
    situation: 'legacy-absent-target-present',
    action: 'open-and-init',
    requiresLegacyCheck: false,
    writeFreshInstallRecord: true,
  },
  {
    row: '暂时读不到（unknown）',
    input: { legacy: live('unknown', { reason: 'capability-blocked' }), target: targetState('has-sessions', 2) },
    situation: 'legacy-unknown',
    action: 'preserve-and-retry',
    requiresLegacyCheck: false,
    writeFreshInstallRecord: false,
  },
  {
    row: '迁移中断',
    input: { migrationRun: { status: 'interrupted', attemptId: 'attempt-1', detail: '被系统杀掉' } },
    situation: 'migration-interrupted',
    action: 'preserve-and-retry',
    requiresLegacyCheck: false,
    writeFreshInstallRecord: false,
  },
  {
    row: '找到旧库 + 目标库状态说不清',
    input: { legacy: live('found'), target: targetState('unknown') },
    situation: 'legacy-found-target-unknown',
    action: 'merge-then-open',
    requiresLegacyCheck: false,
    writeFreshInstallRecord: false,
  },
  {
    row: '还没有这一次的结论（无记录 / 记录坏 / 读不出来）',
    input: { freshInstall: { status: 'invalid', detail: 'JSON 解不开' }, legacy: null },
    situation: 'legacy-not-checked',
    action: 'recheck-legacy-store',
    requiresLegacyCheck: true,
    writeFreshInstallRecord: false,
  },
]

for (const entry of TABLE) {
  test(`判定表 · ${entry.row} ⇒ ${entry.situation} / ${entry.action}`, () => {
    const decision = firstRun.decideFirstRunBoot({ freshInstall: { status: 'absent', detail: '' }, ...entry.input })
    assert.equal(decision.situation, entry.situation)
    assert.equal(decision.action, entry.action)
    assert.equal(decision.requiresLegacyCheck, entry.requiresLegacyCheck, '「这次要不要先检查」必须与表一致')
    assert.equal(decision.writeFreshInstallRecord, entry.writeFreshInstallRecord, '「要不要写全新安装记录」必须与表一致')
    assert.equal(decision.causedByLegacyMarker, entry.causedByLegacyMarker ?? false)
  })
}

test('判定表：词表就是表里的那些（不多出第四态、不许再出现「自动新装」这种动作）', () => {
  assert.deepEqual([...firstRun.LEGACY_PRESENCE_STATUSES], ['found', 'absent', 'unknown'], '探测契约只有三态')
  // E 线追加：读不到旧库但有一份带时间的备份时，多一个「让用户选恢复」的动作。
  // 断言仍是**完整词表相等**（不是 includes），严格性不变；新情况的判定在
  // `first-run-backup-restore-table.test.mjs` 里逐行新增，不改这里的既有行。
  assert.deepEqual(
    [...firstRun.BOOT_ACTIONS],
    [
      'open-and-init',
      'migrate-then-open',
      'merge-then-open',
      'recheck-legacy-store',
      'init-empty-database',
      'preserve-and-retry',
      'offer-restore-from-backup',
    ],
  )
  // 修前那条把「没有探测能力」当新装的字符串表必须已经不存在
  assert.equal('AUTO_FRESH_STATUSES' in firstRun, false, '不许再把状态字符串直接映射成「自动新装」')
})

test('判定表：只有 preserve-and-retry 带拒绝码，其余都是允许开库', () => {
  for (const entry of TABLE) {
    const decision = firstRun.decideFirstRunBoot({ freshInstall: { status: 'absent', detail: '' }, ...entry.input })
    if (decision.action === 'preserve-and-retry') {
      assert.ok(typeof decision.code === 'string' && decision.code !== '', `${entry.row} 必须带拒绝码`)
    } else {
      assert.equal(decision.code, null, `${entry.row} 允许开库时不许带拒绝码`)
    }
  }
})

// ───────────── R1 旧标记不再跳过检查：保留现有 SQLite，先做一次只读检查 ─────────────

test('R1：2.0.3 的旧标记 ⇒ 先检查再定；检查到旧库就迁移，查到 absent 才升级记录', async () => {
  const legacyWritten = JSON.stringify({
    schema: 'jingluo.first-run.fresh-install',
    markerVersion: 1,
    confirmedAt: 1_650_000_000_000,
    state: 'confirmed',
    userConfirmed: true,
  })

  // a) 旧标记 + found ⇒ 迁移，且旧标记原样保留（找到旧库时绝不能写「没有旧库」）
  const mapA = new Map([[firstRun.FRESH_INSTALL_MARKER_KEY, legacyWritten]])
  const a = await runGate({
    map: mapA,
    probe: probeOf(live('found')),
    target: targetOf(targetState('empty')),
  })
  assert.equal(a.outcome.kind, 'opened')
  assert.equal(a.outcome.decision.situation, 'legacy-found-target-empty')
  assert.equal(a.outcome.path, 'legacy-data-found')
  assert.deepEqual(a.probe.calls, ['check'], '旧标记必须换来一次真检查（不许跳过）')
  assert.equal(mapA.get(firstRun.FRESH_INSTALL_MARKER_KEY), legacyWritten, '找到旧库时不许改写记录')

  // b) 旧标记 + unknown ⇒ 失败关闭：不开库、不写记录、原标记不动
  const mapB = new Map([[firstRun.FRESH_INSTALL_MARKER_KEY, legacyWritten]])
  const b = await runGate({ map: mapB, probe: probeOf(live('unknown', { reason: 'unreadable' })) })
  assert.equal(b.outcome.kind, 'refused')
  assert.equal(b.outcome.code, 'legacy-store-unreadable')
  assert.deepEqual(b.io.calls, [])
  assert.equal(mapB.get(firstRun.FRESH_INSTALL_MARKER_KEY), legacyWritten, '读不到时不许把旧标记改成别的结论')

  // c) 旧标记 + absent ⇒ 升级成带「核验结论 + 来源版本」的记录，再开库
  const mapC = new Map([[firstRun.FRESH_INSTALL_MARKER_KEY, legacyWritten]])
  const c = await runGate({ map: mapC, probe: probeOf(live('absent')), target: targetOf(targetState('absent')) })
  assert.equal(c.outcome.kind, 'opened')
  assert.equal(c.outcome.path, 'legacy-absent-verified')
  const upgraded = recordWritten(mapC)
  assert.equal(upgraded.status, 'confirmed')
  assert.equal(upgraded.marker.markerVersion, 2)
  assert.equal(upgraded.marker.verification.conclusion, 'absent')
  assert.equal(upgraded.marker.verification.source, 'test-presence-probe', '记录必须带核验来源')
  assert.equal(upgraded.marker.verification.sourceVersion, 3, '记录必须带来源版本')
  assert.equal(upgraded.marker.verification.checkedAt, NOW)
})

test('R1：旧标记 + 主库已有会话 ⇒ 保留现有 SQLite（不初始化、不覆盖），检查后按合并处理', async () => {
  const legacyWritten = JSON.stringify({
    schema: 'jingluo.first-run.fresh-install',
    markerVersion: 1,
    confirmedAt: 1_650_000_000_000,
    state: 'confirmed',
    userConfirmed: true,
  })
  const map = new Map([[firstRun.FRESH_INSTALL_MARKER_KEY, legacyWritten]])
  const target = targetOf(targetState('has-sessions', 5))
  const r = await runGate({ map, probe: probeOf(live('found')), target })
  assert.equal(r.outcome.kind, 'opened')
  assert.equal(r.outcome.decision.action, 'merge-then-open', '两边都保：不能按「空库迁移」把新会话丢了')
  assert.deepEqual(r.target.calls, ['inspect'], '必须先看一眼主库有没有会话')
})

// ───────────── R2 unknown 绝不写「全新安装」记录 ─────────────

test('R2：unknown 一律不写记录、不开库（三种原因各验一次）', async () => {
  for (const reason of ['capability-blocked', 'unreadable', 'probe-failed', 'not-probed', 'something-new']) {
    const map = new Map()
    const r = await runGate({ map, probe: probeOf(live('unknown', { reason })), target: targetOf(targetState('empty')) })
    assert.equal(r.outcome.kind, 'refused', `${reason} 必须失败关闭`)
    assert.equal(r.outcome.code, `legacy-store-${reason}`)
    assert.equal(r.outcome.decision.writeFreshInstallRecord, false, `${reason} 时 writeFreshInstallRecord 必须为 false`)
    assert.equal(map.size, 0, `${reason} 时存储里一条记录都不许有`)
    assert.deepEqual(r.io.calls, [], `${reason} 时 io.open / io.initSchema 一次都不许调`)
    assert.equal(r.outcome.retryable, true)
  }
})

test('R2：检查端口自己抛错也只算 unknown（绝不当成 absent）', async () => {
  const map = new Map()
  const throwing = {
    calls: [],
    port: {
      describe: () => ({ source: 'throwing-probe', sourceVersion: 1 }),
      check: async () => {
        throwing.calls.push('check')
        throw new Error('native probe exploded')
      },
    },
  }
  const r = await runGate({ map, probe: throwing })
  assert.equal(r.outcome.kind, 'refused')
  assert.equal(r.outcome.code, 'legacy-store-probe-failed')
  assert.equal(map.size, 0, '抛错也不许写记录')
  assert.deepEqual(r.io.calls, [])
})

// ───────────── R3 只有 absent 才允许初始化空库 ─────────────

test('R3：只有「检查到 absent + 主库不存在」这一种组合才初始化空库', async () => {
  const combos = [
    { legacy: live('found'), target: targetState('absent'), action: 'migrate-then-open' },
    { legacy: live('found'), target: targetState('empty'), action: 'migrate-then-open' },
    { legacy: live('found'), target: targetState('has-sessions'), action: 'merge-then-open' },
    { legacy: live('found'), target: targetState('unknown'), action: 'merge-then-open' },
    { legacy: live('absent'), target: targetState('absent'), action: 'init-empty-database' },
    { legacy: live('absent'), target: targetState('empty'), action: 'open-and-init' },
    { legacy: live('absent'), target: targetState('has-sessions'), action: 'open-and-init' },
    { legacy: live('absent'), target: targetState('unknown'), action: 'open-and-init' },
    { legacy: live('unknown', { reason: 'unreadable' }), target: targetState('absent'), action: 'preserve-and-retry' },
  ]
  for (const combo of combos) {
    const decision = firstRun.decideFirstRunBoot({
      freshInstall: { status: 'absent', detail: '' },
      legacy: combo.legacy,
      target: combo.target,
    })
    assert.equal(
      decision.action,
      combo.action,
      `${combo.legacy.status} + ${combo.target.status} 应当 ${combo.action}，实际 ${decision.action}`,
    )
  }
})

// ───────────── R4 迁移记录命中 ⇒ 零探测 ─────────────

test('R4：可复核迁移记录命中 ⇒ 零探测（连能力都不问）、零主库查看、直接开库', async () => {
  const map = new Map()
  const probe = probeOf(live('found'))
  const target = targetOf(targetState('has-sessions'))
  const r = await runGate({
    map,
    probe,
    target,
    migrationRecord: migrationRecordOf('migrated', '已迁移：v12 → v15（attempt-1）'),
  })
  assert.equal(r.outcome.kind, 'opened')
  assert.equal(r.outcome.path, 'already-migrated')
  assert.deepEqual(probe.calls, [], '迁移记录命中时必须零探测')
  assert.deepEqual(target.calls, ['inspect'], '迁移记录只允许跳过旧库探测；必须核验主库')
  assert.deepEqual(r.io.calls, ['open-sqlite', 'init-schema'], 'open 必须排在 initSchema 之前')
  assert.equal(r.outcome.preflight.status, 'already-migrated')
  assert.equal(r.outcome.preflight.probeSkipped, true, '必须如实标「跳过了探测」')
  assert.equal(r.outcome.preflight.mustMigrate, false, '已迁完的机器不许再迁一次')
  assert.equal(map.size, 0, '迁移记录命中时不写「全新安装」记录')
})

test('R4：迁移标记读不出来 ⇒ 不当成已迁移（退回真实检查）', async () => {
  const probe = probeOf(live('absent'))
  const r = await runGate({
    probe,
    migrationRecord: {
      read: async () => {
        throw new Error('secure store unavailable')
      },
      commit: async () => ({ status: 'invalid', detail: '' }),
      clear: async () => {},
    },
  })
  assert.deepEqual(probe.calls, ['check'], '读不出迁移记录就必须走检查')
  assert.equal(r.outcome.kind, 'opened')
  assert.equal(r.outcome.path, 'legacy-absent-verified')
})

// ───────────── 迁移中断 ⇒ 保留数据 + 重试 + 已有新会话只读可看 ─────────────

test('迁移中断 ⇒ 失败关闭：不开库、不写记录；已有新会话时允许只读查看', async () => {
  const map = new Map()
  const r = await runGate({
    map,
    probe: probeOf(live('found')),
    target: targetOf(targetState('has-sessions', 7)),
    migrationRun: migrationRunOf('interrupted'),
  })
  assert.equal(r.outcome.kind, 'refused')
  assert.equal(r.outcome.code, 'legacy-migration-interrupted')
  assert.equal(r.outcome.decision.situation, 'migration-interrupted')
  assert.equal(r.outcome.readOnlySessions, true, '已有新会话：必须允许只读查看')
  assert.deepEqual(r.io.calls, [], '中断态绝不许开库（一开就会把半成品当成品）')
  assert.equal(map.size, 0)
  assert.match(r.outcome.reason, /迁移没有跑完/)
  assert.doesNotMatch(r.outcome.reason, /SQLite|journal|快照|端口|COMMITTED/i, '拒绝文案不许带内部术语')
})

test('迁移中断 + 主库没有会话 ⇒ 仍然失败关闭，但不承诺「只读查看」', async () => {
  const r = await runGate({ probe: probeOf(live('found')), target: targetOf(targetState('empty')), migrationRun: migrationRunOf('interrupted') })
  assert.equal(r.outcome.kind, 'refused')
  assert.equal(r.outcome.readOnlySessions, false)
})

// ───────────── 「已核验记录」与「没有探测能力」的组合 ─────────────

test('已核验记录（带证据）命中 ⇒ 零检查直接开库；没有证据的旧标记 ⇒ 必须检查', async () => {
  const verifiedMap = new Map()
  await freshStore(verifiedMap).commit({
    confirmedAt: NOW,
    verification: { conclusion: 'absent', source: 'test-presence-probe', sourceVersion: 3, legacyAppVersion: null, checkedAt: NOW },
  })
  const verifiedProbe = probeOf(live('found'))
  const verified = await runGate({ map: verifiedMap, probe: verifiedProbe, target: targetOf(targetState('empty')) })
  assert.equal(verified.outcome.kind, 'opened')
  assert.equal(verified.outcome.path, 'fresh-install-record')
  assert.deepEqual(verifiedProbe.calls, [], '凭记录里的证据放行：零检查')
  assert.equal(recordWritten(verifiedMap).marker.verification.sourceVersion, 3, '记录里的来源版本原样保留')

  const legacyOnly = new Map([
    [
      firstRun.FRESH_INSTALL_MARKER_KEY,
      JSON.stringify({
        schema: 'jingluo.first-run.fresh-install',
        markerVersion: 1,
        confirmedAt: 1_650_000_000_000,
        state: 'confirmed',
        userConfirmed: true,
      }),
    ],
  ])
  const legacyProbe = probeOf(live('absent'))
  const legacy = await runGate({ map: legacyOnly, probe: legacyProbe, target: targetOf(targetState('empty')) })
  assert.equal(legacy.outcome.kind, 'opened')
  assert.deepEqual(legacyProbe.calls, ['check'], '没有证据的旧标记必须换来一次检查')
})

test('首启在开库前中断：旧库仍确认为 absent 时可重试，完成后缺库继续拒绝', async () => {
  const map = new Map()
  const crash = new Error('fault: interrupted before SQLite open')
  await assert.rejects(runGate({ map, io: { io: { open: async () => { throw crash } } } }), crash)
  assert.equal(recordWritten(map).marker.initializationPending, true, '中断前已持久化待初始化记录')

  const blocked = await runGate({ map, probe: probeOf(live('unknown')) })
  assert.equal(blocked.outcome.kind, 'refused')
  assert.deepEqual(blocked.probe.calls, ['check'])
  assert.deepEqual(blocked.io.calls, [])

  const unverified = await runGate({ map, target: targetOf(targetState('unknown')) })
  assert.equal(unverified.outcome.code, 'main-database-unverified')
  assert.deepEqual(unverified.io.calls, [])
  assert.equal(recordWritten(map).marker.initializationPending, true)

  const options = []
  const resumed = await runGate({ map, io: { io: {
    open: async (value) => { options.push(value); return {} },
    initSchema: async () => {},
  } } })
  assert.equal(resumed.outcome.kind, 'opened')
  assert.deepEqual(resumed.probe.calls, ['check'])
  assert.deepEqual(options, [{ expectInitialized: false }])

  const missingAfterSuccess = await runGate({ map })
  assert.equal(missingAfterSuccess.outcome.code, 'main-database-unverified')
  assert.deepEqual(missingAfterSuccess.io.calls, [])
  assert.deepEqual(missingAfterSuccess.probe.calls, [])
})

test('首启中断后主库已有会话：补完初始化时要求驱动重新验证会话表', async () => {
  const map = new Map()
  const crash = new Error('fault: interrupted during SQLite init')
  await assert.rejects(runGate({ map, io: { io: {
    open: async () => ({}),
    initSchema: async () => { throw crash },
  } } }), crash)
  assert.equal(recordWritten(map).marker.initializationPending, true)

  const options = []
  const existingDriver = { session: 'existing' }
  const resumed = await runGate({ map, target: targetOf(targetState('has-sessions')), io: { io: {
    open: async (value) => { options.push(value); return existingDriver },
    initSchema: async (driver) => assert.equal(driver.session, 'existing'),
  } } })
  assert.equal(resumed.outcome.kind, 'opened')
  assert.equal(resumed.outcome.decision.action, 'open-and-init')
  assert.deepEqual(options, [{ expectInitialized: true }])
  assert.equal(recordWritten(map).marker.initializationPending, undefined)
})

// ───────────── 端口接线：旧六态探测口只能翻成 found / absent / unknown ─────────────

test('接线：旧探测口的 capability-blocked 只翻成 unknown（绝不能变成 absent / found）', async () => {
  const adapted = firstRun.adaptLegacyIdbProbePort({
    capability: () => ({ status: 'blocked', reason: 'missing-bridge', detail: 'no-probe-channel' }),
    probe: async () => ({ status: 'capability-blocked' }),
  })
  const outcome = await adapted.check()
  assert.equal(outcome.status, 'unknown')
  assert.equal(outcome.reason, 'capability-blocked')
  assert.equal(adapted.describe().sourceVersion, firstRun.LEGACY_IDB_PROBE_ADAPTER_VERSION)
})

test('接线：ok → found、not-found → absent，其余六态一律 unknown 且原因码原样保留', async () => {
  const adapt = (result, capability = { status: 'available', reason: 'supported', detail: '' }) =>
    firstRun.adaptLegacyIdbProbePort({ capability: () => capability, probe: async () => result })

  const found = await adapt({ status: 'ok', version: 12, recordCount: 5 }).check()
  assert.equal(found.status, 'found')
  assert.equal(found.sourceVersion, 12)
  assert.equal(found.recordCount, 5)

  const absent = await adapt({ status: 'not-found' }).check()
  assert.equal(absent.status, 'absent')
  assert.equal(absent.sourceVersion, null, '没有库就没有版本：不许编一个')

  for (const status of ['unreadable', 'version-unknown', 'probe-failed', 'not-probed', 'capability-blocked']) {
    const unknown = await adapt({ status }).check()
    assert.equal(unknown.status, 'unknown', `${status} 不许被翻成 absent`)
    assert.equal(unknown.reason, status, `${status} 的机器可读原因必须原样保留（拒绝码要用它）`)
  }
})

test('接线：探测口抛错只算 unknown；没有实现时注入的端口恒 unknown', async () => {
  const throwing = firstRun.adaptLegacyIdbProbePort({
    capability: () => ({ status: 'available', reason: 'supported', detail: '' }),
    probe: async () => {
      throw new Error('bridge timeout')
    },
  })
  assert.equal((await throwing.check()).status, 'unknown')

  const unavailable = firstRun.createUnavailableLegacyPresenceProbe('没有接 A 线的只读探测')
  const outcome = await unavailable.check()
  assert.equal(outcome.status, 'unknown')
  assert.equal(outcome.reason, 'capability-blocked')
  assert.equal(unavailable.describe().sourceVersion, 0)
})

test('接线：主库状态端口缺失 ⇒ 一律「说不清」，绝不按「新装」处理', async () => {
  const r = await runGate({ withTarget: false, probe: probeOf(live('absent')) })
  assert.equal(r.outcome.decision.situation, 'legacy-absent-target-unknown')
  assert.equal(r.outcome.decision.action, 'open-and-init', '「主库说不清」不是数据风险：正常打开（schema 是增量的）')

  const found = await runGate({ withTarget: false, probe: probeOf(live('found')) })
  assert.equal(found.outcome.decision.action, 'merge-then-open', '找到旧库而主库说不清 ⇒ 合并（从不丢数据）')
})
