// [layer: unit | 依赖: 无（纯判定表 + 内存端口替身，不碰真机 / 真 SQLite / 真 SecureStore / 真备份） | 耗时: <1s]
//
// E 线：把「有一份以前的自动备份」接进首启判定表（`firstRunChoice.ts`）。
//
// 修的是什么：判定表原来只知道「旧库 found / absent / unknown」，读不到旧库时只有
// `preserve-and-retry` 一条路 —— 用户明明手机里还留着一份以前的自动备份，界面上却一个字都不提。
// 现在多了 C 线的输入（备份三态 + 备份时间），并给出**三个分开的结论**（都不许混成「迁移完成」）：
//   · `legacy-unknown-backup-available`          → `offer-restore-from-backup`（用户选：恢复 / 先重试）
//   · `legacy-unknown-backup-absent`             → `preserve-and-retry`（如实说找过备份）
//   · `legacy-unknown-backup-unknown`            → `preserve-and-retry`（不许说成「没有备份」）
//   · `migration-interrupted-backup-available`   → `offer-restore-from-backup`
//
// 另有四条护栏：
//   B1 「有一份备份」不能代替检查（2.0.3 的旧标记仍然只换来一次只读检查，不许借备份跳过）；
//   B2 走「恢复」这条路**不写任何「全新安装 / 迁移完成」记录**，也不带 `migrated` 语义；
//   B3 找到旧库 / 确认没有旧库这两条路上，备份不改变结论（有旧库就读旧库，不去恢复更旧的备份）；
//   B4 备份说「可用」但没给时间点 ⇒ 降级成说不清（不许渲染「恢复到 时间未知」）。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const firstRun = await loadTsModule('apps/mobile/src/shell/firstRunChoice.ts')

const NOW = 1_700_000_000_000
const BACKUP_AT = 1_600_000_000_000

const REPO = fileURLToPath(new URL('../../', import.meta.url))
const FIRST_RUN_SOURCE = readFileSync(
  path.join(REPO, 'apps/mobile/src/shell/firstRunChoice.ts'),
  'utf8',
)

// ───────────────────────────── 替身（只替端口，不替被测逻辑） ─────────────────────────────

const live = (status, extra = {}) => ({
  status,
  sourceVersion: status === 'found' ? 12 : null,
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

const freshStore = (map) => firstRun.createFreshInstallMarkerStore(kv(map).ports(firstRun.FRESH_INSTALL_MARKER_KEY))

const recordWritten = (map) => {
  const raw = map.get(firstRun.FRESH_INSTALL_MARKER_KEY)
  return raw === undefined ? null : firstRun.parseFreshInstallMarker(JSON.parse(raw))
}

const backupState = (status, capturedAt = null, detail = `测试替身：备份 ${status}`) => ({
  status,
  capturedAt: status === 'available' ? capturedAt : null,
  detail,
  source: 'test-backup-archive',
})

/** 备份检查口：`calls` 就是「有没有真去翻备份」的证据。 */
const backupOf = (state) => {
  const calls = []
  return {
    calls,
    port: {
      inspect: async () => {
        calls.push('inspect')
        return typeof state === 'function' ? state() : state
      },
    },
  }
}

const decide = (input) =>
  firstRun.decideFirstRunBoot({ freshInstall: { status: 'absent', detail: '' }, ...input })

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
    ...(overrides.backup === undefined ? {} : { backup: overrides.backup }),
    freshInstall: overrides.freshInstall ?? freshStore(map),
    io: io.io,
    now: () => NOW,
  })
  return { outcome, map, probe, target, io }
}

const LEGACY_V1_MARKER = JSON.stringify({
  schema: 'jingluo.first-run.fresh-install',
  markerVersion: 1,
  confirmedAt: 1_650_000_000_000,
  state: 'confirmed',
  userConfirmed: true,
})

// ───────────────────────── 判定表：新增的四个情况 + 一个动作，逐行单测 ─────────────────────────

/**
 * 新增行（**追加**在既有 10 行之后，不改既有行）：
 * 条件（旧库结论 / 迁移进度 / 备份三态） → situation → action。
 */
const BACKUP_TABLE = [
  {
    row: '读不到旧库 + 有一份带时间的备份',
    input: { legacy: live('unknown', { reason: 'unreadable' }), backup: backupState('available', BACKUP_AT) },
    situation: 'legacy-unknown-backup-available',
    action: 'offer-restore-from-backup',
    backupCapturedAt: BACKUP_AT,
    requiresLegacyCheck: false,
    writeFreshInstallRecord: false,
    hasCode: true,
  },
  {
    row: '读不到旧库 + 确实找不到可用备份',
    input: { legacy: live('unknown', { reason: 'unreadable' }), backup: backupState('absent') },
    situation: 'legacy-unknown-backup-absent',
    action: 'preserve-and-retry',
    backupCapturedAt: null,
    requiresLegacyCheck: false,
    writeFreshInstallRecord: false,
    hasCode: true,
  },
  {
    row: '读不到旧库 + 备份有没有也说不清',
    input: { legacy: live('unknown', { reason: 'unreadable' }), backup: backupState('unknown') },
    situation: 'legacy-unknown-backup-unknown',
    action: 'preserve-and-retry',
    backupCapturedAt: null,
    requiresLegacyCheck: false,
    writeFreshInstallRecord: false,
    hasCode: true,
  },
  {
    row: '上一次迁移中断 + 有一份带时间的备份',
    input: {
      migrationRun: { status: 'interrupted', attemptId: 'attempt-1', detail: '被系统杀掉' },
      backup: backupState('available', BACKUP_AT),
    },
    situation: 'migration-interrupted-backup-available',
    action: 'offer-restore-from-backup',
    backupCapturedAt: BACKUP_AT,
    requiresLegacyCheck: false,
    writeFreshInstallRecord: false,
    hasCode: true,
  },
  {
    row: '上一次迁移中断 + 没有可用备份（保持修前结论）',
    input: {
      migrationRun: { status: 'interrupted', attemptId: 'attempt-1', detail: '被系统杀掉' },
      backup: backupState('absent'),
    },
    situation: 'migration-interrupted',
    action: 'preserve-and-retry',
    backupCapturedAt: null,
    requiresLegacyCheck: false,
    writeFreshInstallRecord: false,
    hasCode: true,
  },
  {
    row: '找到旧库 + 有一份更旧的备份（不改变结论：读旧库，不恢复备份）',
    input: { legacy: live('found'), target: targetState('empty'), backup: backupState('available', BACKUP_AT) },
    situation: 'legacy-found-target-empty',
    action: 'migrate-then-open',
    backupCapturedAt: null,
    requiresLegacyCheck: false,
    writeFreshInstallRecord: false,
    hasCode: false,
  },
  {
    row: '确认没有旧库 + 有一份备份（仍然按新装，不许拿备份冒充旧数据）',
    input: { legacy: live('absent'), target: targetState('absent'), backup: backupState('available', BACKUP_AT) },
    situation: 'legacy-absent-target-absent',
    action: 'init-empty-database',
    backupCapturedAt: null,
    requiresLegacyCheck: false,
    writeFreshInstallRecord: true,
    hasCode: false,
  },
]

for (const entry of BACKUP_TABLE) {
  test(`备份判定 · ${entry.row} ⇒ ${entry.situation} / ${entry.action}`, () => {
    const decision = decide(entry.input)
    assert.equal(decision.situation, entry.situation)
    assert.equal(decision.action, entry.action)
    assert.equal(decision.backupCapturedAt, entry.backupCapturedAt, '备份时间必须进判定结论（界面要显示「恢复到 <时间>」）')
    assert.equal(decision.requiresLegacyCheck, entry.requiresLegacyCheck)
    assert.equal(decision.writeFreshInstallRecord, entry.writeFreshInstallRecord, '任何备份行都不许写「全新安装」记录')
    assert.equal(decision.causedByLegacyMarker, false)
    if (entry.hasCode) {
      assert.ok(typeof decision.code === 'string' && decision.code !== '', `${entry.row} 不开库就必须带拒绝码`)
    } else {
      assert.equal(decision.code, null)
    }
  })
}

test('备份判定：新情况与新动作都在词表里（不许悄悄塞进 unknown，也不许新造第四态）', () => {
  for (const situation of [
    'legacy-unknown-backup-available',
    'legacy-unknown-backup-absent',
    'legacy-unknown-backup-unknown',
    'migration-interrupted-backup-available',
  ]) {
    assert.ok(firstRun.BOOT_SITUATIONS.includes(situation), `${situation} 必须在 BOOT_SITUATIONS 里`)
  }
  assert.ok(firstRun.BOOT_ACTIONS.includes('offer-restore-from-backup'), 'offer-restore-from-backup 必须在动作词表里')
  assert.deepEqual([...firstRun.LEGACY_BACKUP_STATUSES], ['available', 'absent', 'unknown'], '备份契约同样只有三态')
  assert.deepEqual(
    [...firstRun.BOOT_SITUATIONS],
    [
      'migration-record-verified',
      'marker-target-unverified',
      'legacy-found-target-empty',
      'legacy-found-target-has-sessions',
      'legacy-found-target-unknown',
      'fresh-install-marker-unverified',
      'legacy-not-checked',
      'legacy-absent-target-absent',
      'legacy-absent-target-present',
      'legacy-absent-target-unknown',
      'legacy-unknown',
      'migration-interrupted',
      'legacy-unknown-backup-available',
      'legacy-unknown-backup-absent',
      'legacy-unknown-backup-unknown',
      'migration-interrupted-backup-available',
      'backup-recovery-verified',
      'backup-recovery-unverified',
    ],
    '词表逐项锁死：加情况必须动这张表（S4 不许出现未登记的判定）',
  )
})

test('#224: only an absent target enables the attempt capability; repeated calls share the import', async () => {
  for (const status of ['empty', 'has-sessions', 'unknown', 'absent']) {
    let attempts = 0
    const { calls, io } = ioOf()
    const result = await firstRun.runFirstRunBootGated({
      legacyProbe: probeOf(live('unknown')).port, freshInstall: freshStore(), io,
      target: targetOf(targetState(status)).port,
      backup: { inspect: async () => ({ status: 'available', capturedAt: BACKUP_AT, detail: '', restore: {
        describe: () => ({ source: 'test', sourceVersion: 1 }),
        restore: async ({ capturedAt }) => {
          attempts += 1
          return { status: 'restored', capturedAt, sessionCount: 1, omittedAfterBackup: null }
        },
      } }) },
    })
    assert.equal(result.kind, 'refused')
    assert.deepEqual(calls, [])
    assert.equal(attempts, 0)
    if (status !== 'absent') {
      assert.equal(result.restoreBackup, undefined)
      continue
    }
    const pending = result.restoreBackup()
    assert.equal(result.restoreBackup(), pending)
    const recovered = await pending
    assert.equal(recovered.path, 'restored-from-backup')
    assert.equal(recovered.claimsFullMigration, false)
    assert.equal(attempts, 1)
  }
})

test('#224: reboot opens only a verified recovered target; broken receipt remains blocked', async () => {
  for (const valid of [true, false]) {
    const { calls, port } = probeOf(live('found'))
    const opens = []
    const markers = new Map()
    const result = await firstRun.runFirstRunBootGated({
      legacyProbe: port, freshInstall: freshStore(markers),
      target: targetOf(valid
        ? { ...targetState('has-sessions', 2), backupRecovery: { capturedAt: BACKUP_AT, sessionCount: 1 } }
        : { ...targetState('unknown'), backupRecoveryInvalid: true }).port,
      io: { open: async (options) => { opens.push(options); return {} }, initSchema: async () => {} },
    })
    assert.deepEqual(calls, [])
    assert.deepEqual([...markers], [])
    if (valid) {
      assert.equal(result.path, 'restored-from-backup')
      assert.equal(result.preflight.mustMigrate, false)
      assert.deepEqual(opens, [{ expectInitialized: true }])
    } else {
      assert.equal(result.code, 'backup-recovery-unverified')
      assert.deepEqual(opens, [])
    }
  }
})

test('B4：备份说「可用」但没给时间点 ⇒ 降级成说不清（不许渲染「恢复到 时间未知」）', () => {
  const broken = { status: 'available', capturedAt: null, detail: '实现忘了带时间', source: 'x' }
  const normalized = firstRun.normalizeLegacyBackupState(broken)
  assert.equal(normalized.status, 'unknown')
  assert.equal(normalized.capturedAt, null)
  const decision = decide({ legacy: live('unknown', { reason: 'unreadable' }), backup: broken })
  assert.equal(decision.situation, 'legacy-unknown-backup-unknown')
  assert.equal(decision.action, 'preserve-and-retry')
  assert.equal(decision.backupCapturedAt, null, '没有可信时间点就不许给「恢复到某次备份」这个选项')

  // 未登记的备份状态同样只能当「说不清」
  const weird = firstRun.normalizeLegacyBackupState({ status: 'probably-yes', capturedAt: BACKUP_AT, detail: '' })
  assert.equal(weird.status, 'unknown')
  assert.equal(weird.capturedAt, null, '非 available 一律不给时间点')
})

// ───────────────────────── 闭环：备份只在需要时被翻，且不许因此开库 / 写记录 ─────────────────────────

test('闭环：读不到旧库 + 有备份 ⇒ 拒绝开库、不写记录、把时间交出去并标明「可恢复」', async () => {
  const map = new Map()
  const backup = backupOf(backupState('available', BACKUP_AT))
  const r = await runGate({
    map,
    probe: probeOf(live('unknown', { reason: 'unreadable' })),
    target: targetOf(targetState('has-sessions', 4)),
    backup: backup.port,
  })
  assert.equal(r.outcome.kind, 'refused')
  assert.equal(r.outcome.decision.situation, 'legacy-unknown-backup-available')
  assert.equal(r.outcome.offersBackupRestore, true, '界面据此多给一个「恢复到该备份」按钮')
  assert.equal(r.outcome.backupCapturedAt, BACKUP_AT, '时间必须一路带到界面')
  assert.equal(r.outcome.retryable, true, '仍然可以重试（恢复不是唯一出路）')
  assert.equal(r.outcome.readOnlySessions, true, '已有新会话 ⇒ 允许只读查看')
  assert.deepEqual(r.io.calls, [], '选择之前一个字节都不许写，也不许开库')
  assert.equal(map.size, 0, '不许写「全新安装」记录')
  assert.deepEqual(backup.calls, ['inspect'], '必须真的翻过备份才敢说「有一份」')
  assert.deepEqual(r.probe.calls, ['check'], '旧库检查照跑，不许用备份代替')
  assert.match(r.outcome.reason, /自动备份/)
  assert.doesNotMatch(r.outcome.reason, /SQLite|journal|probe|capability/i)
})

test('闭环：读不到旧库 + 确实没有备份 ⇒ 只能重试，且如实说「找过备份」', async () => {
  const map = new Map()
  const backup = backupOf(backupState('absent'))
  const r = await runGate({
    map,
    probe: probeOf(live('unknown', { reason: 'unreadable' })),
    backup: backup.port,
  })
  assert.equal(r.outcome.kind, 'refused')
  assert.equal(r.outcome.decision.situation, 'legacy-unknown-backup-absent')
  assert.equal(r.outcome.action ?? r.outcome.decision.action, 'preserve-and-retry')
  assert.equal(r.outcome.offersBackupRestore, false)
  assert.equal(r.outcome.backupCapturedAt, null)
  assert.match(r.outcome.reason, /没有找到可以用的自动备份/)
  assert.deepEqual(r.io.calls, [], '重试路径不许写完成标记，也不许开库')
  assert.equal(map.size, 0)
})

test('闭环：备份检查自己抛错 ⇒ 只算「说不清」（绝不当成「没有备份」）', async () => {
  const throwing = {
    calls: [],
    port: {
      inspect: async () => {
        throwing.calls.push('inspect')
        throw new Error('archive reader exploded')
      },
    },
  }
  const r = await runGate({ probe: probeOf(live('unknown', { reason: 'probe-failed' })), backup: throwing.port })
  assert.equal(r.outcome.kind, 'refused')
  assert.equal(r.outcome.decision.situation, 'legacy-unknown-backup-unknown')
  assert.doesNotMatch(r.outcome.reason, /没有找到可以用的自动备份/, '查不成不许说成「没有备份」')
  assert.deepEqual(r.io.calls, [])
})

test('闭环：找到旧库时不去翻备份（有旧库就读旧库，不恢复一份更旧的备份）', async () => {
  const backup = backupOf(backupState('available', BACKUP_AT))
  const r = await runGate({
    probe: probeOf(live('found')),
    target: targetOf(targetState('empty')),
    backup: backup.port,
  })
  assert.equal(r.outcome.kind, 'opened')
  assert.equal(r.outcome.path, 'legacy-data-found')
  assert.deepEqual(backup.calls, [], '这条路上备份一次都不许翻')
})

test('闭环：迁移中断 + 有备份 ⇒ 两条路都给（恢复 / 重试），但都不开库', async () => {
  const backup = backupOf(backupState('available', BACKUP_AT))
  const r = await runGate({
    probe: probeOf(live('found')),
    target: targetOf(targetState('has-sessions', 7)),
    migrationRun: { read: async () => ({ status: 'interrupted', attemptId: 'attempt-1', detail: '被杀' }) },
    backup: backup.port,
  })
  assert.equal(r.outcome.kind, 'refused')
  assert.equal(r.outcome.decision.situation, 'migration-interrupted-backup-available')
  assert.equal(r.outcome.offersBackupRestore, true)
  assert.equal(r.outcome.retryable, true)
  assert.equal(r.outcome.readOnlySessions, true)
  assert.deepEqual(r.io.calls, [], '中断态绝不许开库')
})

// ───────────── B1 2.0.3 的「全新安装」标记仍然只换来一次检查（备份不许变成新的跳过理由） ─────────────

test('B1：旧标记 + 有备份 ⇒ 仍然必须真检查一次（备份不是跳过检查的理由）', async () => {
  const map = new Map([[firstRun.FRESH_INSTALL_MARKER_KEY, LEGACY_V1_MARKER]])
  const backup = backupOf(backupState('available', BACKUP_AT))
  const probe = probeOf(live('absent'))
  const r = await runGate({
    map,
    probe,
    target: targetOf(targetState('empty')),
    backup: backup.port,
    freshInstall: freshStore(map),
  })
  assert.deepEqual(probe.calls, ['check'], '旧标记必须换来一次真检查 —— 就算手机里有备份')
  assert.equal(r.outcome.kind, 'opened')
  assert.equal(r.outcome.path, 'legacy-absent-verified')
  assert.equal(r.outcome.decision.situation, 'legacy-absent-target-present')
  assert.deepEqual(backup.calls, [], '结论是 absent 时不需要备份（那是新装，不是恢复）')
  assert.equal(recordWritten(map).marker.markerVersion, 2, 'absent 才把旧标记升级成带证据的记录')
})

test('B1：旧标记 + 有备份 + 检查读不到 ⇒ 给「恢复 / 重试」两条路，但检查一步不少', async () => {
  const map = new Map([[firstRun.FRESH_INSTALL_MARKER_KEY, LEGACY_V1_MARKER]])
  const probe = probeOf(live('unknown', { reason: 'unreadable' }))
  const backup = backupOf(backupState('available', BACKUP_AT))
  const r = await runGate({ map, probe, backup: backup.port, freshInstall: freshStore(map) })
  assert.deepEqual(probe.calls, ['check'], '检查不许被备份跳过')
  assert.equal(r.outcome.kind, 'refused')
  assert.equal(r.outcome.decision.situation, 'legacy-unknown-backup-available')
  assert.equal(r.outcome.decision.causedByLegacyMarker, false, '这一行不是「旧标记跳过检查」那个修复点')
  assert.equal(map.get(firstRun.FRESH_INSTALL_MARKER_KEY), LEGACY_V1_MARKER, '读不到时不许改写旧标记')
})

test('B1：没有任何记录 + 有备份 ⇒ 仍然先做只读检查（备份不能代替检查）', async () => {
  const decision = decide({ legacy: null, backup: backupState('available', BACKUP_AT) })
  assert.equal(decision.situation, 'legacy-not-checked')
  assert.equal(decision.action, 'recheck-legacy-store')
  assert.equal(decision.requiresLegacyCheck, true)
  assert.equal(decision.backupCapturedAt, null, '还没检查过的机器不该已经拿到「恢复到某次备份」的选项')
})

// ───────────── B2 恢复这条路：不是「迁移完成」，也不写任何完成记录 ─────────────

test('B2：判定表没给「恢复」这一项 ⇒ 一次都不碰备份（不替用户决定）', async () => {
  const calls = []
  const port = {
    describe: () => ({ source: 'test-backup-archive', sourceVersion: 1 }),
    restore: async () => {
      calls.push('restore')
      return { status: 'restored', capturedAt: BACKUP_AT, sessionCount: 1, omittedAfterBackup: null }
    },
  }
  const decision = decide({ legacy: live('absent'), target: targetState('absent') })
  const outcome = await firstRun.runBackupRestoreBoot({ decision, restore: port })
  assert.equal(outcome.kind, 'refused')
  assert.equal(outcome.code, firstRun.BACKUP_RESTORE_NOT_OFFERED_CODE)
  assert.deepEqual(calls, [], '没有这个选项时连备份都不许读')
  assert.match(outcome.reason, /没有改动任何记录/)
})

test('B2：用户选了恢复、恢复成功 ⇒ 结论是「恢复到某次备份」，不是「迁移完成」', async () => {
  const decision = decide({ legacy: live('unknown', { reason: 'unreadable' }), backup: backupState('available', BACKUP_AT) })
  const outcome = await firstRun.runBackupRestoreBoot({
    decision,
    restore: {
      describe: () => ({ source: 'test-backup-archive', sourceVersion: 1 }),
      restore: async ({ capturedAt }) => ({ status: 'restored', capturedAt, sessionCount: 6, omittedAfterBackup: 2 }),
    },
  })
  assert.equal(outcome.kind, 'restored')
  assert.equal(outcome.path, 'restored-from-backup')
  assert.equal(outcome.capturedAt, BACKUP_AT)
  assert.equal(outcome.sessionCount, 6)
  assert.equal(outcome.omittedAfterBackup, 2, '备份之后没包含的对话数必须能传出去（界面要说清）')
  assert.equal(outcome.claimsFullMigration, false, '恢复备份永远不等于「旧聊天全部搬完」')
  assert.equal('migrated' in outcome, false, '不许出现 migrated 这个词')
})

test('B2：恢复失败 ⇒ 原数据没动、可重试；不返回任何「已恢复」的字段', async () => {
  const decision = decide({ legacy: live('unknown', { reason: 'unreadable' }), backup: backupState('available', BACKUP_AT) })
  const failed = await firstRun.runBackupRestoreBoot({
    decision,
    restore: {
      describe: () => ({ source: 'test-backup-archive', sourceVersion: 1 }),
      restore: async () => ({ status: 'failed', reason: 'archive corrupted' }),
    },
  })
  assert.equal(failed.kind, 'refused')
  assert.equal(failed.retryable, true)
  assert.match(failed.reason, /一点都没有改动/)
  assert.equal('capturedAt' in failed, false, '失败时不许带「恢复到某次备份」的时间点')

  const thrown = await firstRun.runBackupRestoreBoot({
    decision,
    restore: {
      describe: () => ({ source: 'test-backup-archive', sourceVersion: 1 }),
      restore: async () => {
        throw new Error('reader exploded')
      },
    },
  })
  assert.equal(thrown.kind, 'refused')
  assert.equal(thrown.retryable, true)
})

test('B2：恢复这条函数根本不接「全新安装」记录存储（结构上不可能写完成标记）', () => {
  const from = FIRST_RUN_SOURCE.indexOf('export const runBackupRestoreBoot')
  assert.ok(from > 0, '必须存在 runBackupRestoreBoot')
  const body = FIRST_RUN_SOURCE.slice(from, FIRST_RUN_SOURCE.indexOf('// ───────────── 兼容入口', from))
  assert.equal(body.length > 200, true, '取到的必须是一段真实函数体')
  for (const forbidden of ['freshInstall', 'writeFreshInstallRecord', 'commit(', 'init-empty-database', 'migrate-then-open']) {
    assert.equal(body.includes(forbidden), false, `恢复路径里不许出现 ${forbidden}`)
  }
})
