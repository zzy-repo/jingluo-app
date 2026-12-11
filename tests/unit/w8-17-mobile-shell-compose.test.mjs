// [layer: unit | 依赖: 无（全部 fake 端口，不碰网络 / IDB / RN） | 耗时: <1s]
// W8-17：移动端组合根（composeRoot）+ 启动五态拦截（runBootstrap）的行为钉。
//
// 为什么这么测：apps/mobile 的真端口实现（expo-sqlite / SecureStore / FileSystem）本包没有、
// 也没装依赖，真机 NOT_RUN。所以这里用 fake 端口把**装配**与**五态分支**逼到可判定的程度：
//   1. composeRoot 在注入 fake 端口后能造出全部 feature 用例（boot / migration / dataProtection）；
//   2. 五态每一态都走对分支（正常 / 发现旧数据 / 迁移中 / 迁移失败 / 只读安全模式）；
//   3. 负向对照：迁移失败态**绝不能**落到「清库初始化」—— 即使上游把
//      `mayInitializeEmptyDatabase` 错标成 true 也不行。
//
// 被测源码不是 `src/**`，所以用 `loadTsModule('apps/mobile/src/shell/*.ts')` 的仓库相对口径加载；
// `.js → .ts` 解析 hook 由 dom-env.mjs 的 installTsResolve 提供。
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const { composeRoot, MOBILE_CAPABILITIES } = await loadTsModule('apps/mobile/src/shell/composeRoot.ts')
const { runBootstrap, BOOT_PHASES } = await loadTsModule('apps/mobile/src/shell/bootstrap.ts')
const bootModule = await loadTsModule('src/services/chat/storage/migration/boot.ts')
// W9-05 起 composeRoot 还要装配平台端口组与 F01–F15 的端口分组；成员名照 featurePorts.ts 的真表生成，
// 不在本文件里另抄一份清单（本文件不调用这些端口，只要求「齐全」）。
const { FEATURE_PORT_REQUIREMENTS } = await loadTsModule('apps/mobile/src/shell/featurePorts.ts')

const stubMembers = (names) =>
  Object.fromEntries(
    names.map((name) => [
      name,
      () => {
        throw new Error(`${name} 不在 w8-17 用例范围`)
      },
    ]),
  )

const fakeAdapters = () => {
  const capability = () => ({ status: 'available', reason: 'supported', detail: '' })
  const out = (name) => () => {
    throw new Error(`${name} 不在 w8-17 用例范围`)
  }
  return {
    lifecycle: { capability, snapshot: out('lifecycle.snapshot'), subscribe: out('lifecycle.subscribe') },
    clipboardAudio: {
      capability: () => ({ clipboard: capability(), audio: capability() }),
      writeText: out('clipboard.writeText'),
      readText: out('clipboard.readText'),
      playCue: out('clipboard.playCue'),
    },
    checkout: { capability, openPayPage: out('checkout.openPayPage'), verifyPayment: out('checkout.verifyPayment') },
    deviceIdentity: { capability, read: out('deviceIdentity.read'), rotate: out('deviceIdentity.rotate') },
    appUpdate: {
      capability,
      installed: out('appUpdate.installed'),
      check: out('appUpdate.check'),
      apply: out('appUpdate.apply'),
    },
  }
}

const fakeFeaturePorts = () =>
  Object.fromEntries(
    Object.entries(FEATURE_PORT_REQUIREMENTS).map(([feature, members]) => [feature, stubMembers(members)]),
  )

// ───────────────────────── fake 端口 ─────────────────────────
//
// 全部端口都是「可观测的假件」：既实现合同，又记录调用，用来证明「不该发生的调用没有发生」。

const textStore = (name) => {
  const map = new Map()
  return {
    name,
    read: async (key) => map.get(key),
    write: async (key, text) => {
      map.set(key, text)
    },
    keys: () => [...map.keys()],
  }
}

const countingClock = () => {
  let now = 1_700_000_000_000
  return { now: () => (now += 1000) }
}

const seqIds = () => {
  let n = 0
  return {
    next: () => {
      n += 1
      return `attempt-${n}`
    },
  }
}

/** 确定性校验和：只要求「同正文同值、不同正文不同值」，真实实现是 SHA-256（在 WebCrypto 里）。 */
const checksumPort = () => ({ sha256: async (text) => `h${text.length}:${text.slice(0, 12)}` })

/**
 * 旧库（只读）。`rows` 形状 = store → 记录数组。
 * 合同里没有 clear/delete —— 这里也刻意不实现，谁想清库就会直接 TypeError。
 */
const sourcePort = ({ rows = {}, version = 12 } = {}) => {
  const calls = []
  return {
    calls,
    rows,
    port: {
      version: async () => {
        calls.push('version')
        return version
      },
      storeNames: async () => {
        calls.push('storeNames')
        return Object.keys(rows)
      },
      count: async (store) => (rows[store] ?? []).length,
      readAll: async (store) => rows[store] ?? [],
      close: async () => {
        calls.push('close')
      },
    },
  }
}

/**
 * 目标库（staging → 提交）。`failWrite` 用来制造「复制阶段失败」这一现场。
 * 合同里同样没有 clear/delete；`assertNoClearCall` 在每条用例末尾核对。
 */
const targetPort = ({ failWrite = false } = {}) => {
  const stores = new Map()
  const calls = []
  let committedAt
  return {
    calls,
    stores,
    port: {
      ensureStore: async (name) => {
        calls.push(`ensureStore:${name}`)
        if (!stores.has(name)) {
          stores.set(name, new Map())
        }
      },
      writeAll: async (name, rows) => {
        calls.push(`writeAll:${name}`)
        if (failWrite) {
          throw new Error('模拟写目标库失败（磁盘满）')
        }
        const bucket = stores.get(name) ?? new Map()
        for (const row of rows) {
          bucket.set(String(row.id ?? row.key ?? ''), row)
        }
        stores.set(name, bucket)
      },
      count: async (name) => (stores.get(name)?.size ?? 0),
      readIds: async (name) => [...(stores.get(name)?.keys() ?? [])],
      witness: async () => (committedAt === undefined ? {} : { committedAt, hasData: true }),
      markCommitted: async ({ at }) => {
        calls.push('markCommitted')
        committedAt = String(at)
      },
      close: async () => {
        calls.push('close')
      },
    },
  }
}

const snapshotPort = () => {
  const calls = []
  return {
    calls,
    port: {
      capture: async (label) => {
        calls.push(`capture:${label}`)
        return { snapshotId: 'snap-1', verified: true }
      },
    },
  }
}

/** 一组 fake 端口 + 可复用件（journal/状态文件在同一容器的多次启动之间必须保留，才谈得上「重启」）。 */
const fakeEnvironment = ({
  platform = 'ios',
  rows = {},
  sourceVersion = 12,
  witnessOverride,
  witnessThrows = false,
  failWrite = false,
  capabilities,
} = {}) => {
  const journalStore = textStore('journal')
  const stateStore = textStore('state')
  const source = sourcePort({ rows, version: sourceVersion })
  const target = targetPort({ failWrite })
  const snapshot = snapshotPort()

  const witness = async () => {
    if (witnessThrows) {
      throw new Error('存储元数据读不出来（模拟）')
    }
    if (witnessOverride !== undefined) {
      return witnessOverride
    }
    const fromTarget = await target.port.witness()
    return fromTarget
  }

  const ports = {
    // 网络与文件/凭据端口在本包没有用例用到，但装配层要求「齐全」，所以给最小可用假件。
    network: { fetchStream: async () => { throw new Error('网络端口不在本用例范围') }, fetchJson: async () => { throw new Error('网络端口不在本用例范围') } },
    secureStore: {
      get: async () => null,
      set: async () => {},
      remove: async () => {},
      keys: async () => [],
    },
    files: {
      readBytes: async () => { throw new Error('文件端口不在本用例范围') },
      writeBytes: async () => {},
      exists: async () => false,
      remove: async () => {},
      list: async () => [],
    },
    clock: countingClock(),
    ids: seqIds(),
    checksum: checksumPort(),
    journalStore,
    stateStore,
    snapshot: snapshot.port,
    source: source.port,
    target: target.port,
    witness,
    sourceSnapshot: async () => ({
      available: true,
      version: sourceVersion,
      recordCount: Object.values(rows).reduce((sum, list) => sum + list.length, 0),
    }),
    listSnapshots: async () => [],
    // W9-05：平台端口组（11 §6）与 F01–F15 的端口分组同样在装配层要求「齐全」，
    // 缺一个就失败关闭（本文件的用例不调用它们，只验证装配本身）。
    adapters: fakeAdapters(),
    features: fakeFeaturePorts(),
  }

  const env = { platform, ports, ...(capabilities === undefined ? {} : { capabilities }) }
  return { env, source, target, snapshot, journalStore, stateStore }
}

const assertNoClearCall = (target) => {
  const forbidden = target.calls.filter((call) => /clear|delete|drop|reset|truncate/i.test(call))
  assert.deepEqual(forbidden, [], `目标端口出现了清库类调用：${forbidden.join(',')}`)
  // 结构层面的负向对照：端口上根本没有这种方法，想清库连调用都写不出来。
  assert.equal(typeof target.port.clear, 'undefined')
  assert.equal(typeof target.port.deleteAll, 'undefined')
}

// ───────────────────────── 1. 装配 ─────────────────────────

test('composeRoot：注入 fake 端口后造出全部 feature 用例（boot / migration / dataProtection）', async (t) => {
  const { env } = fakeEnvironment()
  const root = composeRoot(env)
  t.after(() => root.dispose())

  assert.equal(root.platform, 'ios')
  // W9-05 之后又多了 F01–F15 的容器；这里只要求「原来的三组仍在」，新容器由 w9-05 的测试逐个点名。
  for (const key of ['boot', 'dataProtection', 'migration']) {
    assert.ok(key in root.features, `composeRoot 少了 ${key}`)
  }

  // 三组用例的入口必须都是可调用函数（不是「摆着的对象」）。
  assert.equal(typeof root.features.boot.decide, 'function')
  assert.equal(typeof root.features.boot.continuation, 'function')
  assert.equal(typeof root.features.boot.mayInitializeEmptyDatabase, 'function')
  assert.equal(typeof root.features.migration.run, 'function')
  assert.equal(typeof root.features.dataProtection.detect, 'function')

  // 用例拿到的依赖就是注入的端口本体（不是副本、不是另建一套）。
  assert.equal(root.features.migration.deps.source, env.ports.source)
  assert.equal(root.features.migration.deps.target, env.ports.target)
  assert.equal(root.features.boot.ports.journalStore, env.ports.journalStore)

  // 能力报告：原生基线六项齐全；Web 逐项降级（凭据是明文、应用内更新不可用）。
  for (const capability of MOBILE_CAPABILITIES) {
    assert.equal(root.capabilities[capability], 'available', `原生能力 ${capability} 应为 available`)
  }
  const web = composeRoot({ ...env, platform: 'web' })
  t.after(() => web.dispose())
  assert.equal(web.capabilities['secure-credentials'], 'degraded')
  assert.equal(web.capabilities['sqlite-main-store'], 'degraded')
  assert.equal(web.capabilities['in-app-update'], 'unavailable')
});

test('composeRoot：缺端口 / 未知平台一律失败关闭（不塞默认实现、不猜平台）', () => {
  const { env } = fakeEnvironment()
  const { target, ...withoutTarget } = env.ports
  assert.throws(
    () => composeRoot({ platform: 'ios', ports: withoutTarget }),
    /缺少端口 target/,
    '缺端口必须抛错并点名',
  )
  const { snapshot, network, ...withoutSeveral } = env.ports
  assert.throws(
    () => composeRoot({ platform: 'android', ports: withoutSeveral }),
    /缺少端口 (snapshot|network).*(snapshot|network)/,
    '缺多个端口时应一次列全',
  )
  assert.throws(() => composeRoot({ platform: 'windows', ports: env.ports }), /未知平台 windows/)
});

test('composeRoot.dispose：两个句柄都要关；一个失败也要把另一个关掉后再抛', async () => {
  const { env, source, target } = fakeEnvironment()
  const root = composeRoot(env)
  await root.dispose()
  assert.ok(source.calls.includes('close'))
  assert.ok(target.calls.includes('close'))

  const failing = fakeEnvironment()
  failing.env.ports.source.close = async () => {
    throw new Error('源库句柄释放失败（模拟）')
  }
  const broken = composeRoot(failing.env)
  await assert.rejects(() => broken.dispose(), /源库句柄释放失败/)
  assert.ok(failing.target.calls.includes('close'), '源库 close 失败时目标库仍需释放')
});

// ───────────────────────── 2. 启动五态 ─────────────────────────

test('五态①正常（首次安装）：只有这一态允许建空库，且只调一次钩子', async () => {
  const { env, target } = fakeEnvironment()
  const root = composeRoot(env)
  const phases = []
  let initializeCalls = 0

  const outcome = await runBootstrap(root, {
    onPhase: (phase) => phases.push(phase),
    initializeEmptyDatabase: async () => {
      initializeCalls += 1
    },
  })

  assert.equal(outcome.phase, 'normal')
  assert.deepEqual(phases, ['checking', 'normal'])
  assert.equal(outcome.initializeEmptyDatabase, true)
  assert.equal(outcome.clearedData, false)
  assert.equal(initializeCalls, 1)
  assert.deepEqual(outcome.decision.reasons, [])
  assertNoClearCall(target)
});

test('五态①正常（已迁移稳态）：不建库、不迁移', async () => {
  const { env, target, snapshot } = fakeEnvironment({ witnessOverride: { committedAt: '1700000001000', hasData: true } })
  const root = composeRoot(env)
  let initializeCalls = 0

  const outcome = await runBootstrap(root, {
    initializeEmptyDatabase: async () => {
      initializeCalls += 1
    },
  })

  assert.equal(outcome.phase, 'normal')
  assert.equal(outcome.initializeEmptyDatabase, false)
  assert.equal(initializeCalls, 0)
  assert.deepEqual(snapshot.calls, [], '稳态不该拍快照')
  assertNoClearCall(target)
});

test('五态②③发现旧数据 → 迁移中 → 正常：迁移跑一次，复判为 migrated 才进应用', async () => {
  const rows = { sessions: [{ id: 's1' }], sessionSummaries: [{ id: 's1' }] }
  const { env, target, snapshot } = fakeEnvironment({ rows })
  const root = composeRoot(env)
  const phases = []

  const outcome = await runBootstrap(root, { onPhase: (phase) => phases.push(phase) })

  assert.deepEqual(phases, ['checking', 'legacy-data-found', 'migrating', 'normal'])
  assert.equal(outcome.phase, 'normal')
  assert.equal(outcome.decision.state, 'migrated')
  assert.equal(outcome.initializeEmptyDatabase, false)
  assert.equal(outcome.clearedData, false)
  assert.equal(outcome.migration.copied.sessions, 1)
  assert.equal(snapshot.calls.length, 1, '破坏性操作前必须拍一次快照')
  assert.ok(target.calls.includes('markCommitted'), '迁移要提交见证')
  assertNoClearCall(target)
});

test('五态④迁移失败：本次迁移抛错 → migration-failed，不清库、不伪装成功', async () => {
  const rows = { sessions: [{ id: 's1' }] }
  const { env, target } = fakeEnvironment({ rows, failWrite: true })
  const root = composeRoot(env)

  const outcome = await runBootstrap(root)

  assert.equal(outcome.phase, 'migration-failed')
  assert.equal(outcome.continuation, 'recovery')
  assert.equal(outcome.initializeEmptyDatabase, false)
  assert.equal(outcome.clearedData, false)
  assert.equal(outcome.failure.code, 'copy-failed', '失败码应来自迁移步骤，不是笼统的 unknown')
  assert.ok(outcome.recoveryOptions.includes('retry-migration'), '必须给出重试路径')
  // 旧数据没被清：目标库仍然没有该 store 的记录（写失败就是写失败）。
  assert.equal(await target.port.count('sessions'), 0)
  assertNoClearCall(target)
});

test('五态④迁移失败（重启后）：判定即 migration-failed，不自动重跑、不清库', async () => {
  const rows = { sessions: [{ id: 's1' }] }
  const first = fakeEnvironment({ rows, failWrite: true })
  const firstRoot = composeRoot(first.env)
  const failed = await runBootstrap(firstRoot)
  assert.equal(failed.phase, 'migration-failed')

  // 重启：同一份 journal / 状态文件 / 目标库，换一个容器（模拟进程重启）。
  const second = fakeEnvironment({ rows })
  const shared = {
    ...second.env,
    ports: {
      ...second.env.ports,
      journalStore: first.journalStore,
      stateStore: first.stateStore,
      target: first.target.port,
      source: first.source.port,
      snapshot: first.snapshot.port,
      witness: async () => first.target.port.witness(),
    },
  }
  const snapshotCallsBefore = first.snapshot.calls.length
  const targetCallsBefore = first.target.calls.length
  const secondRoot = composeRoot(shared)

  const outcome = await runBootstrap(secondRoot)

  assert.equal(outcome.phase, 'migration-failed')
  assert.equal(outcome.initializeEmptyDatabase, false)
  assert.equal(first.snapshot.calls.length, snapshotCallsBefore, '不自动重跑迁移：连快照都不该再拍')
  assert.equal(first.target.calls.length, targetCallsBefore, '不自动重跑迁移：目标库不该再被写')
  assertNoClearCall(first.target)
});

test('五态⑤只读安全模式：存储见证读不了 → 拒启动 + 只读；一致性证据如实给出原因', async () => {
  const { env, target } = fakeEnvironment({ witnessOverride: { unavailable: true, unavailableReason: 'idb-locked' } })
  const root = composeRoot(env)

  const outcome = await runBootstrap(root)

  assert.equal(outcome.phase, 'read-only-safe-mode')
  assert.equal(outcome.continuation, 'recovery')
  assert.equal(outcome.decision.state, 'state-unknown')
  assert.equal(outcome.initializeEmptyDatabase, false)
  assert.equal(outcome.clearedData, false)
  assert.equal(outcome.decision.recovery.readOnly, true)
  assert.ok(outcome.safeMode.reasons.length > 0, '只读页必须能说出原因码')
  assertNoClearCall(target)
});

test('五态⑤只读安全模式：取事实抛错也要落只读（不许把异常穿成白屏）', async () => {
  const { env, target } = fakeEnvironment({ witnessThrows: true })
  const root = composeRoot(env)

  const outcome = await runBootstrap(root)

  assert.equal(outcome.phase, 'read-only-safe-mode')
  assert.equal(outcome.initializeEmptyDatabase, false)
  assert.match(outcome.decision.reasons[0], /^boot-facts-unreadable:/)
  assert.ok(outcome.safeMode.reasons.some((reason) => reason.startsWith('witness-read-failed:')), '读失败要留痕，不静默')
  assertNoClearCall(target)
});

// ───────────────────────── 3. 负向对照（防护移除后必须变红） ─────────────────────────
//
// 这两条刻意伪造「上游错标」的决策对象：state 是失败/未知态，但 mayInitializeEmptyDatabase 却是 true。
// 如果 runBootstrap 只看那个布尔值（而不是再过一道 state==='fresh-install' 的双保险），建空库钩子
// 就会被调用 —— 断言立刻变红。换句话说：删掉 bootstrap 里的 phase 分支或 boot.ts 的双保险，
// 下面的用例就是红的，而不是「仍然绿但行为已退化」。

const stubContainer = (decision) => ({
  platform: 'ios',
  capabilities: {},
  ports: {},
  features: {
    boot: {
      decide: async () => decision,
      continuation: (d) => bootModule.bootContinuation(d),
      mayInitializeEmptyDatabase: (d) => bootModule.mayInitializeEmptyDatabase(d),
      ports: {},
    },
    migration: {
      run: async () => {
        throw new Error('负向对照：迁移不该被调用')
      },
      deps: {},
    },
    dataProtection: {
      detect: async () => ({ safeMode: false, reasons: [], warnings: [], restorable: [] }),
    },
  },
  dispose: async () => {},
})

const forgedDecision = (state) => ({
  state,
  action: 'resume',
  // 上游错标：这两种状态**永远**不该允许建空库（08 §5.2 / 10 DS02）。
  mayInitializeEmptyDatabase: true,
  mayClearExistingData: false,
  reasons: [`forged:${state}`],
  recovery: { readOnly: false, options: ['retry-migration', 'export-and-contact-support'] },
})

test('负向对照：migration-failed 态即便被错标成「可建空库」，也绝不能落到清库初始化', async () => {
  const decision = forgedDecision('migration-failed')
  // 双保险本身先证明一次：boot.ts 的判定函数不认错标的布尔值。
  assert.equal(bootModule.mayInitializeEmptyDatabase(decision), false)

  let initializeCalls = 0
  const outcome = await runBootstrap(stubContainer(decision), {
    initializeEmptyDatabase: async () => {
      initializeCalls += 1
    },
  })

  assert.equal(outcome.phase, 'migration-failed')
  assert.equal(outcome.initializeEmptyDatabase, false)
  assert.equal(outcome.clearedData, false)
  assert.equal(initializeCalls, 0, '迁移失败态调用了建空库钩子 = 清库风险，必须为 0');
});

test('负向对照：state-unknown 态即便被错标成「可建空库」，也只能进只读安全模式', async () => {
  const decision = forgedDecision('state-unknown')
  assert.equal(bootModule.mayInitializeEmptyDatabase(decision), false)

  let initializeCalls = 0
  const outcome = await runBootstrap(stubContainer(decision), {
    initializeEmptyDatabase: async () => {
      initializeCalls += 1
    },
  })

  assert.equal(outcome.phase, 'read-only-safe-mode')
  assert.equal(outcome.initializeEmptyDatabase, false)
  assert.equal(initializeCalls, 0)
  assert.ok(BOOT_PHASES.includes(outcome.phase))
});
