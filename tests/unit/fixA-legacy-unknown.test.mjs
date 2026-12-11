// [layer: unit | 依赖: 无（纯端口 + F15 判定纯函数） | 耗时: <2s]
//
// P0-06：旧库状态不许被默认判成「全新安装」。
//
// 病灶（修前）：`createEmptyLegacyIdbSlotPorts()` 在**没有注入真实旧库端口**时返回
// `{ available: true, version: 12, recordCount: 0 }` —— 把「没人告诉我」写成了
// 「确认没有旧数据」。而 `app/_layout.tsx` 当时确实没注入，于是老用户升级后被判成
// `fresh-install`，F15 的初始化路径建起空库，旧 IDB 里的会话/消息被当成「本来就没有」。
// 这不是「少迁一次」，是静默覆盖用户历史。
//
// 修后口径：缺省 = 显式**未知态**，且三态严格区分、失败关闭：
//   absent（确认空）→ 允许初始化；present（有旧库）→ 必须迁移；unknown → 禁止建空库 + 安全模式 + 真实原因。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/fixA-legacy-unknown.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installEndpointsGlobals, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
// 装配层一路 import 到 `src/services/api/apiConfig.ts`，它顶层读 rspack 注入的 `__API_ORIGIN__`；
// 单测没有打包器，必须先挂上构建期注入值（同一份常量，不是被测逻辑）。
installEndpointsGlobals()

const assembly = await loadTsModule('apps/mobile/src/shell/adapters/productionAssembly.ts')
const { classifyLaunch } = await loadTsModule('packages/infrastructure/src/migration/boot/launch.ts')

const {
  createEmptyLegacyIdbSlotPorts,
  createAbsentLegacyIdbSlotPorts,
  probeLegacySlot,
  legacyProbeAction,
  legacyProbeReason,
  LegacyProbeUnavailableError,
  LEGACY_PROBE_UNPROBED_REASON,
} = assembly

/** 一台「装过旧版、状态文件与 journal 都干净」的机器（F15 判定的默认输入）。 */
const launchInput = (source) => ({
  state: { kind: 'absent' },
  journal: { kind: 'absent' },
  witness: {},
  source,
})

test('① createEmptyLegacyIdbSlotPorts()：available 不再是 true，也不再谎报 v12 / 0 条记录', async () => {
  const snapshot = await createEmptyLegacyIdbSlotPorts().sourceSnapshot()
  assert.notEqual(snapshot.available, true, '未探测 ≠ 旧库为空：这里必须是 false')
  assert.equal(snapshot.available, false, '未知态要如实报「读不了」')
  assert.equal(snapshot.unavailableReason, LEGACY_PROBE_UNPROBED_REASON, '必须带出真实原因码')
  assert.equal(Object.hasOwn(snapshot, 'version'), false, '不许编造 version=12')
  const probe = await createEmptyLegacyIdbSlotPorts().probe()
  assert.equal(probe.kind, 'unknown', '缺省端口只能是未知态')
  assert.equal(probe.reason, LEGACY_PROBE_UNPROBED_REASON)
})

test('② 未知态下去读旧库：每个方法都 reject（不返回「空库」的假事实）', async () => {
  const { source } = createEmptyLegacyIdbSlotPorts()
  for (const method of ['version', 'storeNames', 'count', 'readAll']) {
    await assert.rejects(
      () => source[method]('sessions'),
      (error) => {
        assert.equal(error instanceof LegacyProbeUnavailableError, true, `${method} 抛的必须是未知态错误`)
        assert.equal(error.method, method)
        assert.match(error.message, /未探测 ≠ 旧库为空/)
        return true
      },
      `source.${method}() 在未知态下不许安静返回`,
    )
  }
  await source.close() // 释放路径不该因为「没探测」而漏关句柄
})

test('③ 三态分支各就各位：absent / present / unknown 一个不混', async () => {
  const absentPorts = createAbsentLegacyIdbSlotPorts(12)
  assert.deepEqual(await probeLegacySlot(absentPorts), { kind: 'absent', version: 12, recordCount: 0 })
  assert.deepEqual(await probeLegacySlot(createEmptyLegacyIdbSlotPorts()), {
    kind: 'unknown',
    reason: LEGACY_PROBE_UNPROBED_REASON,
  })

  // 只有 sourceSnapshot 的老形状端口：也要被翻成三态，读不了绝不默认成 absent
  const presentOnly = {
    source: absentPorts.source,
    sourceSnapshot: async () => ({ available: true, version: 13, recordCount: 42 }),
  }
  assert.deepEqual(await probeLegacySlot(presentOnly), { kind: 'present', version: 13, recordCount: 42 })

  const unreadable = {
    source: absentPorts.source,
    sourceSnapshot: async () => ({ available: false, recordCount: 0, unavailableReason: 'idb-blocked' }),
  }
  assert.deepEqual(await probeLegacySlot(unreadable), { kind: 'unknown', reason: 'idb-blocked' })

  const throwing = {
    source: absentPorts.source,
    sourceSnapshot: async () => {
      throw new Error('IndexedDB 打不开')
    },
  }
  const thrown = await probeLegacySlot(throwing)
  assert.equal(thrown.kind, 'unknown', '探测抛错必须落到 unknown（不是 absent）')
  assert.match(thrown.reason, /IndexedDB 打不开/)
})

test('④ 三态 → 装配动作：只有 absent 允许建库；确认不了就进安全模式', () => {
  assert.equal(legacyProbeAction({ kind: 'absent', version: 12, recordCount: 0 }), 'allow-initialize')
  assert.equal(legacyProbeAction({ kind: 'present', version: 12, recordCount: 5 }), 'require-migration')
  assert.equal(legacyProbeAction({ kind: 'unknown', reason: 'x' }), 'enter-safe-mode')
  assert.equal(legacyProbeReason({ kind: 'unknown', reason: 'legacy-store-unprobed' }), 'legacy-store-unprobed')
  assert.equal(legacyProbeReason({ kind: 'absent', version: 12, recordCount: 0 }), null, '确认过的事实没有「读不了」')
})

test('⑤ 端到端：未知态经 F15 判定 → refuse，且 mayInitializeEmptyDatabase=false（建空库的路不存在）', async () => {
  const unknownDecision = classifyLaunch(launchInput(await createEmptyLegacyIdbSlotPorts().sourceSnapshot()))
  assert.equal(unknownDecision.state, 'state-unknown')
  assert.equal(unknownDecision.action, 'refuse')
  assert.equal(unknownDecision.mayInitializeEmptyDatabase, false, '无法确认 → 绝不能建空库')
  assert.equal(unknownDecision.mayClearExistingData, false)
  // 「说不清」必须是**独立的**原因码（与「旧库坏了」区分开），不是含糊的「启动失败」。
  // fix-D 的六态把这条原因写成 `legacy-probe-inconclusive:<probe>`；老四态口径下是同义的
  // `legacy-store-unreadable`。两者都证明「原因被带出来了」，只钉住「不许空」+ 这两个族。
  assert.match(
    unknownDecision.reasons.join(','),
    /legacy-probe-inconclusive|legacy-store-unreadable/,
    `真实原因要带出来：${unknownDecision.reasons}`,
  )
  assert.equal(unknownDecision.recovery.readOnly, true, '未知态进只读安全模式')

  // 确认无旧库（必须显式注入证据）→ 才允许初始化
  const absentDecision = classifyLaunch(launchInput(await createAbsentLegacyIdbSlotPorts(12).sourceSnapshot()))
  assert.equal(absentDecision.state, 'fresh-install')
  assert.equal(absentDecision.action, 'initialize')
  assert.equal(absentDecision.mayInitializeEmptyDatabase, true)

  // 有旧库 → 必须迁移，同样不许建空库
  const presentDecision = classifyLaunch(
    launchInput({ available: true, version: 12, recordCount: 7 }),
  )
  assert.equal(presentDecision.state, 'legacy-data-found')
  assert.equal(presentDecision.action, 'migrate')
  assert.equal(presentDecision.mayInitializeEmptyDatabase, false)
})
