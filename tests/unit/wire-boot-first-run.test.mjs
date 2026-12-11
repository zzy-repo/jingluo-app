// [layer: unit | 依赖: 无（纯 TS 闸门 + 内存标记端口，不碰真 RN / 真 SecureStore / 真 SQLite） | 耗时: <1s]
//
// 首启闭环（`apps/mobile/src/shell/firstRunChoice.ts` + `bootPorts.preflightLegacyStore`）：
// 首次打开**什么都不问**直接进聊天页，并钉住顺序。
//
// 修前的死锁链路：`_layout.tsx` 的 `resolveLegacyProbeBridge()` 恒 undefined（WebView 探测路线已整套删除）
// ⇒ `openDatabaseAfterLegacyProbe()` 恒 `capability-blocked` ⇒ 抛 `BootDatabaseRefusedError`
// ⇒ **新老用户都永久停在救急页**。后来的「首启选择页」解了死锁，但让每个新用户多点 2~5 下；
// 旧版数据在 WebView IndexedDB、新库在 `files/SQLite/`，目录隔离，建空库不碰它，所以改成自动。
//
// 这里钉住的六条（顺序即事实）：
//   1. 迁移完成标记命中 ⇒ 直接 ready：**零探测**、零阻塞；
//   2. 两条标记都不命中 + `capability-blocked` ⇒ **拒绝**：一条记录都不写、io 一次都不调
//      （「没有探测能力」是**不知道**，不是「本机是新装」；修前这里会自动建库，是本次修掉的错标）；
//   3. 检查结论是 `absent` 时 ⇒ 先写带核验结论与来源版本的记录、**再**开库，写记录失败就不开库；
//      此后每次启动靠记录里的证据零探测直达 ready；
//   4. 真探到旧库（`ok`）⇒ 开库交给迁移，**不**写「全新安装」标记；
//   5. `unreadable` / `version-unknown` / `probe-failed` ⇒ **拒绝**：不开库、不写标记；
//   6. 缺 `readTombstones` ⇒ 启动入口的决策必须点名它、且**不注入**（装配层据此失败关闭，
//      restore 侧的「原因点名 readTombstones」由 `r2boot-entry` ③ 钉，见该用例）。
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const bootPorts = await loadTsModule('apps/mobile/src/shell/adapters/bootPorts.ts')
const firstRun = await loadTsModule('apps/mobile/src/shell/firstRunChoice.ts')

// ───────────────────────────── 替身（只替「端口」，不替被测逻辑） ─────────────────────────────

/** 会记账的探测口：`calls` 就是要证明「零探测」的那份证据。 */
const countingProbe = (result) => {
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

/** 没有探测通道（生产真机就是这个状态：桥已删除，capability 恒 blocked）。 */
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

/** 记「有没有人碰过数据库」：open / initSchema 各记一次。 */
const recordingIo = () => {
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

/** 键值后端（SecureStore 的替身）：两次「启动」共享同一个 Map 才能验「下次启动零探测」。 */
const kvBackend = (map = new Map()) => ({
  map,
  ports: (key) => ({
    read: async () => (map.has(key) ? map.get(key) : null),
    write: async (value) => {
      map.set(key, value)
    },
    remove: async () => {
      map.delete(key)
    },
    now: () => 1_700_000_000_000,
  }),
})

/** 迁移完成标记：`status` 直给（本用例只关心「命中/不命中」对启动的影响）。 */
const migrationMarker = (status, detail = '标记结论') => ({
  read: async () => ({ status, detail }),
  commit: async () => ({ status: 'invalid', detail: '本用例不写迁移标记' }),
  clear: async () => {},
})

const noMarkers = () => migrationMarker('absent', '存储里没有迁移完成标记（可能从未迁移过）')

const runGate = (overrides) => {
  const io = recordingIo()
  const probe = overrides.probe ?? bridgeLessProbe()
  const input = {
    probe: probe.port,
    freshInstall: overrides.freshInstall,
    io: io.io,
    now: () => 1_700_000_000_000,
    ...(overrides.marker === undefined ? {} : { marker: overrides.marker }),
    ...(overrides.target === undefined ? {} : { target: overrides.target }),
  }
  return { io, probe, run: () => firstRun.runFirstRunGatedBoot(input) }
}

// ───────────────────────── ① 迁移完成标记命中 ⇒ ready，零探测 ─────────────────────────

test('WIRE-BOOT ①：迁移完成标记命中 ⇒ 直接建库进 ready，一次探测都不发', async () => {
  const kv = kvBackend()
  const { io, probe, run } = runGate({
    marker: migrationMarker('migrated', '已迁移：v12 → v15（attempt-1）'),
    target: { inspect: async () => ({ status: 'has-sessions', sessionCount: 1, detail: 'verified' }) },
    freshInstall: firstRun.createFreshInstallMarkerStore(kv.ports(firstRun.FRESH_INSTALL_MARKER_KEY)),
  })

  const outcome = await run()
  assert.equal(outcome.kind, 'opened', `标记命中必须能开库，实际 ${outcome.kind}`)
  assert.equal(outcome.path, 'already-migrated')
  assert.deepEqual(probe.calls, [], '有迁移完成标记时不许问 capability / probe（零探测）')
  assert.deepEqual(io.calls, ['open-sqlite', 'init-schema'], '结论允许后 open 必须排在 initSchema 之前')
  assert.equal(outcome.preflight.status, 'already-migrated')
  assert.equal(outcome.preflight.probeSkipped, true)
  assert.equal(outcome.preflight.mustMigrate, false, '已迁完的机器不许再迁一次')
})

// ─────────── ② 没有探测能力 ≠ 全新安装：拒绝，一条记录都不写、一次库都不开 ───────────
//
// 修前：`capability-blocked` 被当成「本机首次启动」⇒ 自动写「全新安装」标记再开库。
// 生产里探测桥已删除，于是**每一次**升级启动都按这个分支走：用户先看到一个空列表，
// 而且标记一写就再也不会被检查（等探测能力补上也不会重新检查）。
// 修后：`capability-blocked` 只能落 `unknown` ⇒ 失败关闭（保留数据 + 原因 + 重试）。

test('WIRE-BOOT ②：没有探测能力（capability-blocked）⇒ 拒绝：一条记录都没写、io 一次都没调', async () => {
  const kv = kvBackend()
  const probe = bridgeLessProbe()
  const io = recordingIo()
  const store = firstRun.createFreshInstallMarkerStore(kv.ports(firstRun.FRESH_INSTALL_MARKER_KEY))
  const writeCalls = []
  const watchedFresh = {
    read: store.read,
    commit: async (input) => {
      writeCalls.push(input)
      return store.commit(input)
    },
    clear: store.clear,
  }
  const outcome = await firstRun.runFirstRunGatedBoot({
    probe: probe.port,
    marker: noMarkers(),
    freshInstall: watchedFresh,
    io: io.io,
    now: () => 1_700_000_000_000,
  })
  assert.equal(outcome.kind, 'refused', `没有探测能力不许当「全新安装」建库，实际 ${outcome.kind}`)
  assert.equal(outcome.code, 'legacy-store-capability-blocked')
  assert.equal(outcome.decision.situation, 'legacy-unknown')
  assert.equal(outcome.decision.action, 'preserve-and-retry')
  assert.equal(outcome.decision.causedByLegacyMarker, false)
  assert.equal(outcome.retryable, true, '「读不到」是暂时的：必须给重试入口')
  assert.equal(outcome.readOnlySessions, false, '主库状态未接：不能说「已有新会话可只读查看」')
  assert.equal(writeCalls.length, 0, '写「全新安装」记录的调用次数必须是 0')
  assert.equal(kv.map.size, 0, '存储里一条记录都不许有（否则以后每次启动都会命中它）')
  assert.deepEqual(io.calls, [], 'io.open / io.initSchema 调用次数必须是 0')
  assert.match(outcome.reason, /旧数据可能还在/)
  assert.doesNotMatch(outcome.reason, /capability|probe|legacy-store/i, '拒绝文案不许带技术字样')
})

// ───────────── ③ absent 分支：先写记录、后开库；写记录失败就不开库；下次零探测 ─────────────
//
// 「先写标记、再开库」这条纪律只保留在**有证据**的分支上（检查结论是 absent）。
// 顺序与写失败两条都要用调用计数/事件序列证明，而不是只看返回码。

test('WIRE-BOOT ③：absent 分支 ⇒ 写记录先于开库，写记录失败就不开库，下次启动零探测', async () => {
  const kv = kvBackend()
  const freshKey = firstRun.FRESH_INSTALL_MARKER_KEY
  const events = []
  const watchedFresh = () => {
    const store = firstRun.createFreshInstallMarkerStore(kv.ports(freshKey))
    return {
      read: store.read,
      commit: async (input) => {
        events.push('write-record')
        return store.commit(input)
      },
      clear: store.clear,
    }
  }
  const taggedIo = (tag) => {
    const calls = []
    return {
      calls,
      io: {
        open: async () => {
          calls.push('open-sqlite')
          events.push(`${tag}:open-sqlite`)
          return { name: 'driver' }
        },
        initSchema: async () => {
          calls.push('init-schema')
          events.push(`${tag}:init-schema`)
        },
      },
    }
  }

  // 第一次启动：检查结论 absent ⇒ 先写记录，再开库。
  const firstIo = taggedIo('first')
  const firstProbe = countingProbe({ status: 'not-found' })
  const first = await firstRun.runFirstRunGatedBoot({
    probe: firstProbe.port,
    marker: noMarkers(),
    freshInstall: watchedFresh(),
    io: firstIo.io,
    now: () => 1_700_000_000_000,
  })
  assert.equal(first.kind, 'opened', `确认没有旧库时必须能开库，实际 ${first.kind}`)
  assert.equal(first.path, 'legacy-absent-verified')
  assert.equal(first.decision.situation, 'legacy-absent-target-unknown')
  assert.deepEqual(
    events,
    ['write-record', 'first:open-sqlite', 'first:init-schema'],
    '顺序必须是「写记录 → 开库 → 建表」',
  )
  assert.deepEqual(firstIo.calls, ['open-sqlite', 'init-schema'])
  assert.equal(firstProbe.calls.includes('probe'), true, '确认没有旧库靠的是真的检查')
  const recorded = firstRun.parseFreshInstallMarker(JSON.parse(kv.map.get(freshKey)))
  assert.equal(recorded.status, 'confirmed', '写下的必须是带核验证据的新版记录')
  assert.equal(recorded.marker.verification.conclusion, 'absent', '记录必须带这次核验的结论')
  assert.equal(
    Number.isSafeInteger(recorded.marker.verification.sourceVersion) && recorded.marker.verification.sourceVersion >= 1,
    true,
    '记录必须带核验来源版本',
  )

  // 第二次启动：凭记录里的证据零探测直达 ready。
  events.length = 0
  const secondIo = taggedIo('second')
  const secondProbe = countingProbe({ status: 'found', version: 12, recordCount: 9 })
  const second = await firstRun.runFirstRunGatedBoot({
    probe: secondProbe.port,
    marker: noMarkers(),
    freshInstall: watchedFresh(),
    io: secondIo.io,
    target: { inspect: async () => ({ status: 'empty', sessionCount: null, detail: 'verified' }) },
    now: () => 1_700_000_000_000,
  })
  assert.equal(second.kind, 'opened')
  assert.equal(second.path, 'fresh-install-record')
  assert.deepEqual(secondProbe.calls, [], '已核验记录命中后不许再探测（连 capability 都不问）')
  assert.deepEqual(events, ['second:open-sqlite', 'second:init-schema'], '第二次不再写记录')
  assert.deepEqual(secondIo.calls, ['open-sqlite', 'init-schema'])

  // 写记录失败 ⇒ 不开库（不留「库建了、记录没有」的半成品），一条记录都没落盘。
  const failKv = kvBackend()
  const failIo = taggedIo('fail')
  events.length = 0
  const brokenStore = firstRun.createFreshInstallMarkerStore({
    read: async () => (failKv.map.has(freshKey) ? failKv.map.get(freshKey) : null),
    write: async () => {
      events.push('write-record')
      throw new Error('disk full')
    },
    remove: async () => {
      failKv.map.delete(freshKey)
    },
    now: () => 1_700_000_000_000,
  })
  const failed = await firstRun.runFirstRunGatedBoot({
    probe: countingProbe({ status: 'not-found' }).port,
    marker: noMarkers(),
    freshInstall: brokenStore,
    io: failIo.io,
    now: () => 1_700_000_000_000,
  })
  assert.equal(failed.kind, 'refused', '写记录失败不许开库')
  assert.equal(failed.code, firstRun.FIRST_RUN_MARKER_WRITE_FAILED_CODE)
  assert.deepEqual(events, ['write-record'], '只尝试写了一次，且没有开库事件')
  assert.deepEqual(failIo.calls, [], '写记录失败后 io.open / io.initSchema 调用次数必须是 0')
  assert.equal(failKv.map.size, 0, '不得留下半个记录')
})

// ───────────── ④ 真探到旧库 ⇒ 开库交给迁移，不写「全新安装」标记 ─────────────

test('WIRE-BOOT ④：探到旧库（ok）⇒ 开库走迁移，不写「全新安装」标记', async () => {
  const kv = kvBackend()
  const { io, run } = runGate({
    probe: countingProbe({ status: 'ok', version: 12, recordCount: 3 }),
    marker: noMarkers(),
    freshInstall: firstRun.createFreshInstallMarkerStore(kv.ports(firstRun.FRESH_INSTALL_MARKER_KEY)),
  })
  const outcome = await run()
  assert.equal(outcome.kind, 'opened')
  assert.equal(outcome.path, 'legacy-data-found')
  assert.equal(outcome.preflight.mustMigrate, true)
  assert.deepEqual(io.calls, ['open-sqlite', 'init-schema'])
  assert.equal(kv.map.has(firstRun.FRESH_INSTALL_MARKER_KEY), false, '有旧库时绝不能写成「全新安装」')
})

// ─── ⑤ unknown / unreadable 一律不得建空库 ───

test('WIRE-BOOT ⑤：unreadable / version-unknown / probe-failed ⇒ 拒绝：不建空库、不写标记', async () => {
  for (const status of ['unreadable', 'version-unknown', 'probe-failed']) {
    const kv = kvBackend()
    const probe = countingProbe({ status, reason: `${status}-reason` })
    const { io, run } = runGate({
      probe,
      marker: noMarkers(),
      freshInstall: firstRun.createFreshInstallMarkerStore(kv.ports(firstRun.FRESH_INSTALL_MARKER_KEY)),
    })
    const outcome = await run()
    assert.equal(outcome.kind, 'refused', `${status} 必须落拒绝，实际 ${outcome.kind}`)
    assert.equal(outcome.code, `legacy-store-${status}`)
    assert.deepEqual(io.calls, [], `${status} 时 open / initSchema 一次都不许调`)
    assert.equal(kv.map.has(firstRun.FRESH_INSTALL_MARKER_KEY), false, `${status} 时不许写「全新安装」标记`)
    assert.match(outcome.reason, /旧数据可能还在/)
    assert.match(outcome.reason, /请完全关闭应用后重新打开再试/, '拒绝提示必须是人话并给出兑现得了的下一步')
    assert.doesNotMatch(outcome.reason, /请先导入|先去导入|聊天记录与备份/, '库没打开，导入无处可写：不许承诺导入')
    assert.doesNotMatch(outcome.reason, /legacy|probe|capability|预检|unreadable|version-unknown|probe-failed/i)
  }
})

// ───────── ⑥ 缺 readTombstones ⇒ 启动入口点名它、且不注入 ─────────

test('WIRE-BOOT ⑥：缺 readTombstones ⇒ 决策 blocked 且点名它，入参里没有这个键（装配据此失败关闭）', () => {
  const ports = bootPorts.createBootPorts({
    // 宿主文件端口只给整份读写（`createNativeFilePort()` 的真实形状）
    files: {
      readBytes: async () => new Uint8Array(),
      writeBytes: async () => {},
      exists: async () => false,
      remove: async () => {},
      list: async () => [],
    },
    // 旧库探测桥已删除：生产恒这个状态
  })
  const decision = ports.decisions.find((entry) => entry.port === 'readTombstones')
  assert.equal(decision.status, 'blocked')
  assert.equal(decision.injected, false)
  assert.match(decision.reason, /readTombstones/, '原因必须点名 readTombstones（不是「不支持」这种空话）')
  assert.equal(
    Object.prototype.hasOwnProperty.call(ports.hostInputs, 'readTombstones'),
    false,
    '缺了就**不许**注入：装配层据此走失败关闭，而不是折成空集',
  )
})
