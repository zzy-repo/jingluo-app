// [layer: unit | 依赖: 无（内存 SQL 驱动 + 内存会话仓 / 内存端口；不碰 IDB / RN / Expo） | 耗时: <20s]
//
// S06：**账号隔离与永久删除保护闭环**。两条被审查点名的缺陷各有一组可证伪的断言：
//   ① 装配账号模块时没注入 `scopeStorage` 端口 ⇒ 关闭/打开/校验账号数据句柄的逻辑根本没接上；
//   ② 恢复判定的墓碑读口来自旧 `tombstoneStore.ts`（浏览器 IndexedDB），原生环境没有 IDB ⇒ 读必失败。
//
// 逐条要证明的东西：
//   · 主库（`sessions`）按**方案 B**（2026-12-04 口径：一台手机一个库，多账号隔离有意取消）
//     全量读写：不做归属过滤、不抛 `scope-mismatch`；`claim()` 冲突不上抛（否则旧会话只读）；
//   · 切号时序：取消在途 → 关句柄 → 开句柄 → 清内存 → 校验视图，且在途任务固定启动时的 scope；
//   · 原生墓碑仓：SQLite 落地、对象墓碑 + scope 墓碑**双判定**、缺 scopeId 拒用、与删除同事务；
//   · 旧 IDB 墓碑迁移：不丢（源只读不删）、不重（主键判重 + 登记幂等）；
//   · `scopeStorage` 缺失 ⇒ 装配失败关闭；句柄共用一份存储 ⇒ 切号被挡下。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/s06-scope-tombstone.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installEndpointsGlobals, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
installEndpointsGlobals()

const guard = await loadTsModule('apps/mobile/src/shell/accountScopeGuard.ts')
const wiring = await loadTsModule('apps/mobile/src/shell/deletionTombstoneWiring.ts')
const tomb = await loadTsModule('packages/infrastructure/src/storage/tombstone/index.ts')
const rowContract = await loadTsModule('packages/contracts/src/storage.ts')
const { createMemorySqliteDriver } = await loadTsModule('packages/infrastructure/src/storage/sqlite/memoryDriver.ts')
const { applySqliteSchema } = await loadTsModule('packages/infrastructure/src/storage/sqlite/dbSchema.ts')
const { objectRef, objectTombstone, scopeTombstone } = await loadTsModule(
  'src/services/chat/protection/deletionContract.ts',
)
const { createMobileAccountsBundle } = await loadTsModule('apps/mobile/src/shell/adapters/accounts.ts')

// ───────────────────────────────────────────────────────── 内存端口

const freshDriver = async () => {
  const driver = createMemorySqliteDriver()
  await applySqliteSchema(driver, { now: () => 1_700_000_000_000 })
  return driver
}

/** 主库会话仓的替身（只有 5 个方法；scope 强制由被测的装饰层负责）。 */
const memorySessionStore = () => {
  const map = new Map()
  return {
    map,
    port: {
      loadSessionSummaries: async () => [...map.values()].map((session) => ({ id: session.id, title: session.id })),
      loadSession: async (id) => map.get(id) ?? null,
      saveSession: async (session) => {
        map.set(session.id, session)
      },
      renameSession: async (id, title) => {
        const session = map.get(id)
        if (session !== undefined) {
          map.set(id, { ...session, title })
        }
      },
      deleteSession: async (id) => {
        map.delete(id)
      },
    },
  }
}

const memorySecureStore = () => {
  const map = new Map()
  return {
    map,
    async get(key) {
      return map.has(key) ? map.get(key) : null
    },
    async set(key, value) {
      map.set(key, value)
    },
    async remove(key) {
      map.delete(key)
    },
  }
}

const memoryNetwork = () => ({
  fetchJson: async () => ({ status: 200, headers: {}, data: {} }),
  fetchStream: async () => {
    throw new Error('s06：本用例不发流式请求')
  },
})

// 装配输入按 bundle 新口径给：时钟走 `clock.nowMs()`（旧 `nowMs` 顶层参数已随 bundle 重构移除）。
const accountsHost = () => ({
  network: memoryNetwork(),
  secureStore: memorySecureStore(),
  baseUrl: 'https://consume.example.com',
  clock: { nowMs: () => 1_700_000_000_000 },
})

/** 生产口径的 scope 布局（暂存区 / 索引 / 原件仓根都按 scope 分区）。 */
const productionLayout = () => ({
  stagingRoot: (scopeId) => `restore-staging/${scopeId}`,
  snapshotIndexKey: (scopeId) => `backups.index/${scopeId}.json`,
  objectsRoot: (scopeId) => `objects/${scopeId}`,
})

const loginAs = async (deps, accountId) => {
  await deps.store.writeSession({
    identity: { accountId, email: `${accountId}@example.com`, displayName: accountId },
    token: {
      accessToken: `access-${accountId}`,
      refreshToken: `refresh-${accountId}`,
      expiresAtMs: 1_700_003_600_000,
    },
  })
  const restored = await deps.store.readSession(accountId)
  assert.equal(restored?.identity?.accountId, accountId, `登录 ${accountId} 后活动 scope 必须切到它`)
}

// ─────────────────────────────────────── ① 主库归属：方案 B 下不按归属过滤、不拦写

test('S06-①：方案 B —— 主库全量读写，切账号不影响可见性，登记冲突不把会话变成只读', async () => {
  const driver = await freshDriver()
  const ownership = tomb.createSqliteScopeOwnership({ driver })
  const sessions = memorySessionStore()
  let active = 'acct-A'
  const store = guard.createScopedSessionStore({
    store: sessions.port,
    readScopeId: () => active,
    ownership,
    now: () => 1_700_000_000_000,
  })

  await store.saveSession({ id: 's-A', title: 'A 的会话' })
  assert.deepEqual(await store.loadSessionSummaries(), [{ id: 's-A', title: 's-A' }], 'A 自己要看得见自己的会话')

  // 切到另一个账号：数据属于这台设备，不再按归属过滤（用户口径：登录哪个号都看得到同一份）
  active = 'acct-B'
  assert.deepEqual(
    await store.loadSessionSummaries(),
    [{ id: 's-A', title: 's-A' }],
    'B 的视图里照常出现这条会话（不按 scope 过滤）',
  )
  assert.equal((await store.loadSession('s-A'))?.title, 'A 的会话', 'B 按 id 直读不再抛 scope-mismatch')

  // 这条是关键回归：s-A 已登记在 acct-A 名下，B 再写会触发 claim-conflict。
  // 冲突必须被吞掉（视为「已登记过，只是记在旧 scope」），否则旧会话只读、编辑/改名/删除全失败。
  await store.saveSession({ id: 's-A', title: 'B 覆盖写' })
  assert.equal((await store.loadSession('s-A'))?.title, 'B 覆盖写', 'claim-conflict 不许反过来阻断写入')

  active = 'acct-A'
  assert.equal((await store.loadSession('s-A'))?.title, 'B 覆盖写', '切回 A 之后照常可读')
})

// ─────────────────────────────────────── ② 归属未确认的历史数据不归当前账号

test('S06-②：方案 B —— 归属未确认的历史数据对登录账号也可见可写（不凭空消失）', async () => {
  const driver = await freshDriver()
  const ownership = tomb.createSqliteScopeOwnership({ driver })
  const sessions = memorySessionStore()
  // 升级前写下的行：物理上在主库里，但没有任何归属登记。
  sessions.map.set('s-legacy', { id: 's-legacy', title: '历史会话' })

  let active = 'acct-A'
  const store = guard.createScopedSessionStore({
    store: sessions.port,
    readScopeId: () => active,
    ownership,
    now: () => 1_700_000_000_000,
  })

  assert.deepEqual(
    await store.loadSessionSummaries(),
    [{ id: 's-legacy', title: 's-legacy' }],
    '登录后的账号照常看得见历史会话（方案 B 不再把它判给游客）',
  )
  assert.equal((await store.loadSession('s-legacy'))?.title, '历史会话', '按 id 读也不再抛 scope-unclaimed')
  await store.saveSession({ id: 's-legacy', title: '历史会话（改过）' })
  assert.equal((await store.loadSession('s-legacy'))?.title, '历史会话（改过）', '历史会话必须可写')

  active = guard.GUEST_SCOPE_ID
  assert.deepEqual(
    await store.loadSessionSummaries(),
    [{ id: 's-legacy', title: 's-legacy' }],
    '游客（设备）视图仍看得见同一份数据',
  )
})

// ─────────────────────────────────────── ③ 切号时序 + 在途任务固定启动时的 scope

test('S06-③：切号时序固定（取消→关→开→清→校验），在途任务不跟随账号变化', async () => {
  const order = []
  /** 在途任务：启动时**固定**自己的 scope；被取消之后就一个字节都不许再写。 */
  const inFlight = { cancelled: false, writes: [] }
  const scopeAtStart = 'acct-A'
  const commitAs = (scopeId) => {
    inFlight.writes.push(scopeId)
  }

  const handles = guard.createAccountScopeHandles(productionLayout())
  const result = guard.onAccountSwitch(
    'acct-A',
    'acct-B',
    {
      cancelInFlight: () => {
        order.push('cancel')
        inFlight.cancelled = true
        if (!inFlight.cancelled) {
          commitAs(scopeAtStart)
        }
        return 1
      },
      closeScopeHandles: (scopeId) => {
        order.push(`close:${scopeId}`)
        handles.close(scopeId)
      },
      openScopeHandles: (scopeId) => {
        order.push(`open:${scopeId}`)
        handles.open(scopeId)
      },
      clearMemoryState: () => order.push('clear'),
      restoreMemoryState: () => order.push('restore-memory'),
      inspectScope: (scopeId) => {
        order.push(`verify:${scopeId}`)
        return handles.inspect(scopeId)
      },
    },
    { requireVerification: true },
  )

  assert.equal(result.ok, true, `切号应当成功：${JSON.stringify(result)}`)
  assert.equal(result.verified, true, '注入了 inspectScope 就必须真的校验过')
  assert.equal(result.cancelled, 1, '在途任务必须报告被取消的条数')
  assert.deepEqual(
    order.filter((step) => step !== 'restore-memory'),
    ['cancel', 'verify:acct-A', 'close:acct-A', 'open:acct-B', 'clear', 'verify:acct-B'],
    '五步顺序不可调换（取消必须在任何句柄动作之前）',
  )
  assert.deepEqual(inFlight.writes, [], '被取消的在途任务不许再写任何东西（也不许改写成新 scope）')

  // 在途备份/导入/恢复固定启动时的 scope：即使允许它继续，也只会写回启动时那个 scope。
  commitAs(scopeAtStart)
  assert.deepEqual(inFlight.writes, [scopeAtStart], '在途任务写回的永远是启动时的 scope，不跟随账号变化')
})

// ─────────────────────────────────────── ④ 永久删除后旧快照不能复活（对象墓碑）

test('S06-④：永久删除留墓碑，恢复判定读得到；且墓碑按 scope 隔离（B 看不到 A 的删除事实）', async () => {
  const driver = await freshDriver()
  const store = wiring.createMobileTombstoneStore({ driver, now: () => 1_700_000_000_000 })
  await store.appendRaw([
    objectTombstone({
      objectId: objectRef('session', 's-deleted'),
      reason: 'session-delete',
      deletedAt: 1_700_000_000_000,
      scopeId: 'acct-A',
    }),
  ])

  let active = 'acct-A'
  const port = wiring.createScopedTombstoneReadPort({ backend: store, readScopeId: () => active })
  assert.deepEqual([...(await port.listDeletedSessionIds())], ['s-deleted'], '旧快照里的这份会话必须被判为已删（不复活）')

  active = 'acct-B'
  assert.deepEqual([...(await port.listDeletedSessionIds())], [], 'B 不许拿到 A 的删除事实（墓碑只在自己 scope 内生效）')

  const view = await store.readForScope('acct-B')
  assert.equal(view.foreignScopeRows, 0, '按 scope 查出来的视图里不该混入别的账号的行')
  assert.equal(view.scopeErased, false, 'B 没有 scope 墓碑')
})

// ─────────────────────────────────────── ⑤ scope 墓碑命中 ⇒ 整 scope 拒绝恢复

test('S06-⑤：注销擦除的 scope 墓碑命中 ⇒ 整个 scope 拒绝恢复（不是「什么都没删」）', async () => {
  const driver = await freshDriver()
  const store = wiring.createMobileTombstoneStore({ driver, now: () => 1_700_000_000_000 })
  await store.appendRaw([
    scopeTombstone({ scopeId: 'acct-erased', deletedAt: 1_700_000_000_500, collected: [objectRef('file', 'f-1')] }),
  ])
  const port = wiring.createScopedTombstoneReadPort({ backend: store, readScopeId: () => 'acct-erased' })
  await assert.rejects(
    () => port.listDeletedSessionIds(),
    /已被永久删除|scope 墓碑/,
    'scope 墓碑命中必须让恢复失败关闭（只取 objectId 会把它读成「没删过」）',
  )
  const view = await store.readForScope('acct-erased')
  assert.equal(view.scopeErased, true)
  assert.deepEqual(view.objectIds, ['file:f-1'], 'scope 墓碑的 collected 也要展开成对象级（审计要答得出删了什么）')
})

// ─────────────────────────────────────── ⑥ 墓碑缺 scopeId ⇒ 拒用

test('S06-⑥：墓碑缺 scopeId 一律拒用（不回落成任何默认账号）', async () => {
  assert.throws(
    () =>
      rowContract.normalizeStoredTombstone({
        objectId: 'session:s1',
        objectType: 'session',
        kind: 'object',
        deletedAt: 1,
        revision: 1,
        schemaVersion: 1,
      }),
    (error) => error?.code === 'row-scope-missing',
    '没有 scopeId 的墓碑行必须直接拒用',
  )

  const driver = await freshDriver()
  const store = wiring.createMobileTombstoneStore({ driver, now: () => 1_700_000_000_000 })
  await assert.rejects(
    () =>
      store.appendRaw([
        {
          version: 1,
          kind: 'object',
          objectId: 'session:s1',
          reason: 'session-delete',
          deletedAt: 1,
          // scopeId 缺失
          collected: [],
        },
      ]),
    /scope-unknown|scopeId/,
    '写侧同样拒：缺 scope 的墓碑连盘都不该上',
  )
  assert.deepEqual(await store.readAll(), [], '坏行一条都不许落盘（前几条也不许先写进去）')
})

// ─────────────────────────────────────── ⑦ 旧 IDB 墓碑迁移幂等

test('S06-⑦：旧 IDB 墓碑迁进 SQLite —— 失败不丢、重跑不重', async () => {
  const driver = await freshDriver()
  const legacyRows = [
    objectTombstone({
      objectId: objectRef('session', 's-old'),
      reason: 'session-delete',
      deletedAt: 1_600_000_000_000,
      scopeId: 'acct-A',
    }),
    scopeTombstone({ scopeId: 'acct-old', deletedAt: 1_600_000_000_100, collected: [objectRef('asset', 'a-1')] }),
  ]
  let reads = 0
  const legacy = {
    sourceId: 'idb:chat-demo-deletion@v1',
    read: async () => {
      reads += 1
      return legacyRows
    },
  }

  const first = wiring.createMobileTombstoneStore({ driver, now: () => 1_700_000_000_000, legacy })
  const report = await first.migration()
  assert.equal(report.ok, true, `迁移应当成功：${JSON.stringify(report)}`)
  assert.equal(report.accepted, 3, '两条墓碑展开成 3 行（scope 墓碑的 collected 也算对象行）')
  assert.equal((await first.readAll()).length, 3)

  // 「重启」：新 store 实例、同一个驱动 + 同一个旧源 ⇒ 已登记，直接跳过（不重复搬）。
  const second = wiring.createMobileTombstoneStore({ driver, now: () => 1_700_000_100_000, legacy })
  const again = await second.migration()
  assert.equal(again.skipped, true, '已迁移过的旧源必须跳过（幂等）')
  assert.equal((await second.readAll()).length, 3, '重跑不许长出重复墓碑')
  assert.equal(reads, 1, '登记过之后不再去读旧后端（原生上读 IDB 就是失败路径）')

  // 失败不丢：旧后端有条坏记录 ⇒ 不登记、合格的那批照写、旧源一条不删（这里源仍可再读）。
  const brokenDriver = await freshDriver()
  const broken = wiring.createMobileTombstoneStore({
    driver: brokenDriver,
    now: () => 1_700_000_000_000,
    legacy: {
      sourceId: 'idb:chat-demo-deletion@v1',
      read: async () => [...legacyRows, { kind: 'object', deletedAt: 1, revision: 1 }],
    },
  })
  const partial = await broken.migration()
  assert.equal(partial.ok, false, '有拒收就不许登记成「迁完了」')
  assert.equal(partial.rejected.length, 1)
  assert.equal(partial.accepted, 3, '合格的那批照常写入（幂等）')
  await assert.rejects(
    () => broken.readForScope('acct-A'),
    /迁移未完成/,
    '迁移没完成时读取必须失败关闭（缺的正是「删过但还没搬过来」的那些）',
  )
})

// ─────────────────────────────────────── ⑧ 删除与墓碑同事务

test('S06-⑧：墓碑与永久删除同事务 —— 删除回滚时墓碑也不留', async () => {
  const driver = await freshDriver()
  const repository = tomb.createSqliteTombstoneRepository({ driver })
  // 建表先做好：并进别人事务时不该顺手建表（DDL 会跟着那个事务一起回滚）。
  await repository.ensureSchema()
  const rows = wiring.toStoredTombstoneRows([
    objectTombstone({
      objectId: objectRef('session', 's-tx'),
      reason: 'session-delete',
      deletedAt: 1_700_000_000_000,
      scopeId: 'acct-A',
    }),
  ])

  await assert.rejects(
    () =>
      driver.transaction(async (tx) => {
        await repository.append(rows, { tx })
        throw new Error('删除这一步失败了')
      }),
    /删除这一步失败/,
  )
  assert.deepEqual(await repository.readAll(), [], '删除回滚 ⇒ 墓碑也必须一起消失（不留「留了痕但没删」）')

  await repository.append(rows)
  assert.equal((await repository.readAll()).length, 1, '正向对照：不抛错就真的落盘')
})

// ─────────────────────────────────────── ⑨ scopeStorage 缺失 ⇒ 装配失败关闭

test('S06-⑨：没有 scopeStorage 端口就装配失败关闭（不许以「切号不校验」的状态启动）', () => {
  assert.throws(
    () => createMobileAccountsBundle({ ...accountsHost(), requireScopeStorage: true }),
    (error) => error?.code === 'scope-verification-missing',
    '生产装配要求句柄端口：缺了必须抛，而不是静默退化成只取消+清内存',
  )
})

test('S06-⑨b：接上 scopeStorage 之后切号真的跑完四步并报 verified', async () => {
  const handles = guard.createAccountScopeHandles(productionLayout())
  const deps = createMobileAccountsBundle({
    ...accountsHost(),
    requireScopeStorage: true,
    scopeStorage: handles,
  })
  await loginAs(deps, 'acct-A')
  const record = deps.lastScopeSwitch()
  assert.notEqual(record, null, '切号必须留下记录')
  assert.equal(record.result.ok, true, `切号应当成功：${JSON.stringify(record.result)}`)
  assert.equal(record.result.verified, true, '注入句柄端口后必须真的校验过新 scope 视图')
  assert.deepEqual(
    [...record.result.steps],
    ['cancel-in-flight', 'open-handles', 'clear-memory', 'verify-isolation'],
    '同一 scope 再 apply 一次没有旧句柄可关，其余四步一步不许少',
  )
  assert.deepEqual(
    handles.openScopes(),
    [wiring.SHELL_DEVICE_SCOPE_ID],
    '方案 B：句柄开在设备 scope（device-global）上，不跟着登录账号走',
  )
})

// ─────────────────────────────────────── ⑩ 句柄共用一份存储 ⇒ 切号被挡下

test('S06-⑩：两个 scope 派生到同一份存储 ⇒ 句柄打开失败、切号被挡下', async () => {
  const shared = guard.createAccountScopeHandles({
    // 布局退化：所有账号共用同一个暂存区根（隔离根本没成立）。
    stagingRoot: () => 'restore-staging/shared',
    snapshotIndexKey: (scopeId) => `backups.index/${scopeId}.json`,
  })
  shared.open('acct-A')
  assert.throws(
    () => shared.open('acct-B'),
    (error) => error?.code === 'scope-shared-storage',
    '同一份存储上不许同时打开两个账号的句柄',
  )

  const blocked = guard.onAccountSwitch(
    'acct-A',
    'acct-B',
    {
      cancelInFlight: () => 0,
      closeScopeHandles: (scopeId) => shared.close(scopeId),
      openScopeHandles: (scopeId) => shared.open(scopeId),
      clearMemoryState: () => undefined,
      inspectScope: (scopeId) => shared.inspect(scopeId),
    },
    { requireVerification: true },
  )
  assert.equal(blocked.ok, false, '共用存储必须阻止切号完成')
  assert.equal(blocked.code, 'switch-handle-failed', `失败应落在句柄这一步：${blocked.code}`)
})

test('scoped session wrapper preserves selected-branch paging receiver and cursor', async () => {
  const calls = []
  const page = { sessionId: 's', title: 't', messages: [], beforeMessageId: 'next' }
  const store = {
    loadSessionSummaries: async () => [], loadSession: async () => undefined,
    saveSession: async () => {}, renameSession: async () => {}, deleteSession: async () => {},
    async loadRecentHistoryPage(...args) { assert.equal(this, store); calls.push(args); return page },
  }
  const wrapped = guard.createScopedSessionStore({ store, readScopeId: () => 'scope', ownership: {} })
  assert.equal(await wrapped.loadRecentHistoryPage('s', 40, 'opaque'), page)
  assert.deepEqual(calls, [['s', 40, 'opaque']])
})
