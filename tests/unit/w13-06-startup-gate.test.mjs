// [layer: unit | 依赖: 无（纯 Node；清单端口是本地替身，不连网） | 耗时: <5s]
//
// W13-06 子项 B：启动检查更新（`planStartupCheck` / `fetchManifestWithTimeout` / `decideGate`）
// + 强制更新只读模式。**判定顺序照抄上游 `updateGate`**，每条口径一个用例：
//
//   §1 第 0 条：本机 versionCode 非法（没注入 / 被改坏）→ none，绝不据此说「你必须升级」；
//   §2 第 1 条：6 小时节流命中 → 不发请求，改用本地快照判定；
//   §3 第 2 条：拉清单超时 / 连不上 / 清单脏 → none（fail-open），且**不回落快照**；
//   §4 第 3 条：没有候选 → none（不发假的「有新版」）；
//   §5 第 4 条：normal → none；soft 在 snooze 内不弹、过期后弹；
//   §6 第 5 条：forced 在 Android 命中；**同一条 forced 在 web 降级成 none**；
//   §7 第 6 条：25 小时前的快照不许判 forced；同一条快照若是 soft 仍照常展示；
//   §8 只读模式：允许读会话 / 导出 / 打开设置，禁止发送新消息与新的付费动作。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/w13-06-startup-gate.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const updates = await loadTsModule('src/features/updates/index.ts')

const T = 1_760_000_000_000
const SEC = 1_000
const MIN = 60 * SEC
const HOUR = 60 * MIN

const SHA = 'a'.repeat(64)

/** 一条清单记录：默认是「给 standard / stable / 当前机器装得上」的更高版本。 */
const row = ({ versionCode = 200, tier, variant = 'standard', buildType = 'stable' } = {}) => ({
  version: `1.0.${versionCode}`,
  versionCode,
  changes: ['修了点东西'],
  size: 8 * 1024 * 1024,
  file: `apk/app-${versionCode}.apk`,
  buildType,
  artifactVariant: variant,
  sha256: SHA,
  ...(tier === undefined ? {} : { updateTier: tier }),
})

const gate = (overrides = {}) =>
  updates.decideGate({
    manifestRows: [row({ versionCode: 200, tier: 'forced' })],
    versionCode: 100,
    variant: 'standard',
    channel: 'stable',
    platform: 'android',
    now: T,
    fromSnapshot: false,
    snapshotAgeMs: null,
    ...overrides,
  })

// ───────────────────────────────────────────── §1 第 0 条：版本号非法

test('§1 versionCode 非法 → none：本机版本读不出来不是「你必须升级」的证据', () => {
  for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    const decision = gate({ versionCode: bad })
    assert.equal(decision.tier, 'none', `versionCode=${String(bad)} 必须 none`)
    assert.equal(decision.reason, 'invalid-version-code')
  }

  // 连计划都不该发请求
  const plan = updates.planStartupCheck({
    versionCode: Number.NaN,
    platform: 'android',
    lastCheckedAt: null,
    now: T,
    snapshot: null,
  })
  assert.equal(plan.action, 'none')
  assert.equal(plan.reason, 'invalid-version-code')
})

// ───────────────────────────────────────────── §2 第 1 条：6 小时节流

test('§2 节流：距上次检查 5 小时 → 不发请求，用快照判定（拿到的清单不看）', () => {
  const snapshot = { rows: [row({ versionCode: 200, tier: 'normal' })], savedAt: T - 30 * MIN }
  const plan = updates.planStartupCheck({
    versionCode: 100,
    platform: 'android',
    lastCheckedAt: T - 5 * HOUR,
    now: T,
    snapshot,
  })
  assert.equal(plan.action, 'skip-throttled', '6 小时窗口内不发请求')
  assert.notEqual(plan.action, 'fetch')
  assert.equal(plan.reason, 'checked-within-throttle')

  // 即便调用方「顺手」带来了一份会判 forced 的新清单，也不许用它 —— 这一轮压根没发请求
  const result = updates.decideStartupGate({
    versionCode: 100,
    variant: 'standard',
    channel: 'stable',
    platform: 'android',
    now: T,
    lastCheckedAt: T - 5 * HOUR,
    snapshot,
    fetchOutcome: { ok: true, rows: [row({ versionCode: 300, tier: 'forced' })], base: 'https://x.test' },
  })
  assert.equal(result.plan.action, 'skip-throttled')
  assert.equal(result.fromSnapshot, true, '这一轮用的是快照')
  assert.equal(result.decision.tier, 'none', '快照里是 normal，不是新清单里的 forced')
})

test('§2 节流：7 小时前检查过 → 到期，发请求', () => {
  const plan = updates.planStartupCheck({
    versionCode: 100,
    platform: 'android',
    lastCheckedAt: T - 7 * HOUR,
    now: T,
    snapshot: { rows: [], savedAt: T - 7 * HOUR },
  })
  assert.equal(plan.action, 'fetch')
  assert.equal(plan.reason, 'throttle-expired')

  const never = updates.planStartupCheck({
    versionCode: 100,
    platform: 'android',
    lastCheckedAt: null,
    now: T,
    snapshot: null,
  })
  assert.equal(never.action, 'fetch')
  assert.equal(never.reason, 'never-checked')
})

test('§2 节流命中但没有快照 → none（不是 fetch，也不能升级成 forced）', () => {
  const plan = updates.planStartupCheck({
    versionCode: 100,
    platform: 'android',
    lastCheckedAt: T - 1 * MIN,
    now: T,
    snapshot: null,
  })
  assert.equal(plan.action, 'none')
  assert.equal(plan.reason, 'throttled-without-snapshot')
})

// ───────────────────────────────────────────── §3 第 2 条：2.5 秒超时 / 全失败 → none

test('§3 拉清单超时 → none（2.5 秒预算，超时就断，不阻塞启动）', async () => {
  assert.equal(updates.MANIFEST_TIMEOUT_MS, 2_500)

  const hanging = {
    fetch: (signal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      }),
  }
  const outcome = await updates.fetchManifestWithTimeout({ port: hanging, timeoutMs: 20 })
  assert.equal(outcome.ok, false)
  assert.equal(outcome.reason, 'timeout')

  const blocked = updates.decideStartupGate({
    versionCode: 100,
    variant: 'standard',
    channel: 'stable',
    platform: 'android',
    now: T,
    lastCheckedAt: null,
    snapshot: null,
    fetchOutcome: outcome,
  })
  assert.equal(blocked.decision.tier, 'none')
  assert.equal(blocked.decision.reason, 'fetch-timeout')
})

test('§3 拉清单失败的三档分开记：timeout / network / manifest，都是 none', async () => {
  const networkFault = { fetch: async () => { throw new Error('connect ECONNREFUSED') } }
  const manifestFault = { fetch: async () => { throw new Error('INVALID_MANIFEST') } }
  const okPort = { fetch: async () => ({ rows: [row({ versionCode: 200, tier: 'forced' })], base: 'https://x.test' }) }

  assert.equal((await updates.fetchManifestWithTimeout({ port: networkFault })).reason, 'network')
  assert.equal((await updates.fetchManifestWithTimeout({ port: manifestFault })).reason, 'manifest')

  const good = await updates.fetchManifestWithTimeout({ port: okPort })
  assert.equal(good.ok, true)
  assert.equal(good.rows.length, 1)
  assert.equal(good.base, 'https://x.test')
})

test('§3 拉清单失败**不回落快照**：快照里纵有 forced，这一轮也是 none', () => {
  const snapshot = { rows: [row({ versionCode: 200, tier: 'forced' })], savedAt: T - 10 * MIN }
  const result = updates.decideStartupGate({
    versionCode: 100,
    variant: 'standard',
    channel: 'stable',
    platform: 'android',
    now: T,
    lastCheckedAt: T - 7 * HOUR, // 节流到期 → 这一轮要发请求
    snapshot,
    fetchOutcome: { ok: false, reason: 'network', detail: 'unreachable' },
  })
  assert.equal(result.plan.action, 'fetch')
  assert.equal(result.decision.tier, 'none', '失败就是 none —— 快照兜底是设置页那一屏的事')
  assert.equal(result.decision.reason, 'fetch-network')
  assert.equal(result.fromSnapshot, false)
})

// ───────────────────────────────────────────── §4 第 3 条：没有候选

test('§4 没有候选 → none（四种失败原因都不许被说成「有新版」）', () => {
  const upToDate = gate({ manifestRows: [row({ versionCode: 100, tier: 'forced' })] })
  assert.equal(upToDate.tier, 'none')
  assert.equal(upToDate.reason, 'up-to-date')

  const otherVariant = gate({ manifestRows: [row({ versionCode: 200, tier: 'forced', variant: 'internal' })] })
  assert.equal(otherVariant.tier, 'none')
  assert.equal(otherVariant.reason, 'no-installable-variant')

  const incomplete = gate({
    manifestRows: [{ ...row({ versionCode: 200, tier: 'forced' }), sha256: undefined }],
  })
  assert.equal(incomplete.tier, 'none', '缺 sha256 的包不算候选')

  const policyError = gate({
    manifestRows: [
      row({ versionCode: 200, tier: 'forced' }),
      { ...row({ versionCode: 200, tier: 'forced' }), file: 'apk/app-200b.apk' },
    ],
  })
  assert.equal(policyError.tier, 'none', '同号歧义 → 策略拒绝判定，不是「随便挑一个」')
  assert.equal(policyError.reason, 'policy-error')
})

// ───────────────────────────────────────────── §5 第 4 条：档位与 snooze

test('§5 normal → none；soft 在 snooze 内不弹，snooze 过期后照常弹', () => {
  const normal = gate({ manifestRows: [row({ versionCode: 200, tier: 'normal' })] })
  assert.equal(normal.tier, 'none')
  assert.equal(normal.reason, 'tier-normal')

  const softRows = [row({ versionCode: 200, tier: 'soft' })]
  const snoozed = gate({ manifestRows: softRows, snoozeUntil: T + 1 * HOUR })
  assert.equal(snoozed.tier, 'none', 'snooze 窗口内不弹')
  assert.equal(snoozed.reason, 'snoozed')

  const afterSnooze = gate({ manifestRows: softRows, snoozeUntil: T - 1 * HOUR })
  assert.equal(afterSnooze.tier, 'soft')
  assert.equal(afterSnooze.reason, 'soft')
  assert.equal(afterSnooze.snoozeUntil, T + updates.DEFAULT_SNOOZE_MS, '再给一次默认冷却')

  // 从没 snooze 过（缺省 undefined）→ 直接 soft
  assert.equal(gate({ manifestRows: softRows }).tier, 'soft')
})

// ───────────────────────────────────────────── §6 第 5 条：平台

test('§6 forced 在 Android 命中', () => {
  const decision = gate({ platform: 'android' })
  assert.equal(decision.tier, 'forced')
  assert.equal(decision.reason, 'forced')
  assert.equal(decision.release.versionCode, 200)
})

test('§6 同一条 forced 在 web（以及 iOS）降级为 none —— 网页刷新即最新，不许锁死用户', () => {
  for (const platform of ['web', 'ios', 'WEB']) {
    const decision = gate({ platform })
    assert.equal(decision.tier, 'none', `${platform} 平台永不 forced`)
    assert.equal(decision.reason, 'forced-platform-not-android')
  }
  // web 上 soft 不受影响（可关闭的那一档照常显示）
  assert.equal(gate({ platform: 'web', manifestRows: [row({ versionCode: 200, tier: 'soft' })] }).tier, 'soft')
})

// ───────────────────────────────────────────── §7 第 6 条：快照时效

test('§7 快照 25 小时前的 forced → 降级 none（陈旧策略不许拦人）', () => {
  const stale = gate({ fromSnapshot: true, snapshotAgeMs: 25 * HOUR })
  assert.equal(stale.tier, 'none')
  assert.equal(stale.reason, 'forced-stale-snapshot')

  // 24 小时以内仍然 forced
  assert.equal(gate({ fromSnapshot: true, snapshotAgeMs: 23 * HOUR }).tier, 'forced')

  // 说是来自快照却给不出年龄 → 按陈旧处理（fail-open）
  assert.equal(gate({ fromSnapshot: true, snapshotAgeMs: null }).tier, 'none')

  // 不来自快照（这次真拉到清单）→ 时效这一条不生效
  assert.equal(gate({ fromSnapshot: false, snapshotAgeMs: 48 * HOUR }).tier, 'forced')
})

test('§7 快照 25 小时前的 soft 仍照常展示「有新版」（可关闭的那档不受 24h 限制）', () => {
  const decision = gate({
    manifestRows: [row({ versionCode: 200, tier: 'soft' })],
    fromSnapshot: true,
    snapshotAgeMs: 25 * HOUR,
  })
  assert.equal(decision.tier, 'soft')
})

test('§7 编排：节流命中 + 快照已 25 小时 → 整条链路给 none（年龄由 savedAt 算）', () => {
  const result = updates.decideStartupGate({
    versionCode: 100,
    variant: 'standard',
    channel: 'stable',
    platform: 'android',
    now: T,
    lastCheckedAt: T - 2 * HOUR,
    snapshot: { rows: [row({ versionCode: 200, tier: 'forced' })], savedAt: T - 25 * HOUR },
  })
  assert.equal(result.plan.action, 'skip-throttled')
  assert.equal(result.fromSnapshot, true)
  assert.equal(result.decision.tier, 'none')
  assert.equal(result.decision.reason, 'forced-stale-snapshot')
})

// ───────────────────────────────────────────── §8 只读模式

test('§8 forced 命中 → 只读模式：允许读会话 / 导出 / 打开设置，禁止发送与付费动作', () => {
  const forced = gate({})
  assert.equal(forced.tier, 'forced')

  const state = updates.enterReadOnlyMode({ gate: forced, now: T })
  assert.equal(state.active, true)
  assert.equal(state.reason, 'forced-update')
  assert.equal(state.enteredAt, T)
  assert.equal(state.requiredVersionCode, 200, 'Shell 要知道升到哪一版')

  for (const action of ['read-session', 'export', 'open-settings']) {
    assert.equal(updates.allowsAction(state, action), true, `只读模式必须允许 ${action}`)
    assert.deepEqual(updates.guardAction(state, action), { ok: true })
  }
  for (const action of ['send-message', 'paid-action']) {
    assert.equal(updates.allowsAction(state, action), false, `只读模式必须禁止 ${action}`)
    const guard = updates.guardAction(state, action)
    assert.equal(guard.ok, false)
    assert.equal(guard.reason, 'read-only')
  }
  // 名单外的动作默认禁止（fail-closed）
  assert.equal(updates.allowsAction(state, 'brand-new-action'), false)

  const shell = updates.toShellSnapshot(state)
  assert.deepEqual(shell, { readOnly: true, reason: 'forced-update', requiredVersionCode: 200 })

  // 退出后一切照常
  const exited = updates.exitReadOnlyMode()
  assert.equal(exited.active, false)
  assert.equal(updates.allowsAction(exited, 'send-message'), true)
})

test('§8 只有 forced 才进只读：soft / none 进来的状态是「未激活」', () => {
  const soft = gate({ manifestRows: [row({ versionCode: 200, tier: 'soft' })] })
  assert.equal(soft.tier, 'soft')
  const softState = updates.enterReadOnlyMode({ gate: soft, now: T })
  assert.equal(softState.active, false)
  assert.equal(updates.allowsAction(softState, 'send-message'), true, 'soft 是可关闭的，不锁人')

  const none = gate({ platform: 'web' })
  assert.equal(updates.enterReadOnlyMode({ gate: none, now: T }).active, false)
  assert.equal(updates.readOnlyModeForGate(none, T).active, false)
})
