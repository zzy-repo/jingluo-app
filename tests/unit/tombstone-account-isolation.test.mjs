// [layer: unit | 依赖: 内存 SQL 驱动（原生墓碑仓）+ 内存 FilePort / 会话仓；不碰 IDB / RN / Expo | 耗时: <20s]
// #189：墓碑（删除留痕）的**账号隔离** —— RC 端到端复核版（移植自 pool/chat 的同名用例）。
//
// 要回答的那件事：**账号 A 删掉会话 s1 之后，切到账号 B，B 恢复自己的备份会不会被 A 的墓碑挡住？**
// 挡住的后果是用户能感知的数据事故：B 的备份里那条叫 s1 的会话被静默丢弃，而 B 从来没删过它。
//
// RC 的链路（与 pool/chat 那份 `tombstonedIds` 不同，见报告 t11-tombstone-rc.md §2）：
//   ① 装配层注入 `createScopedTombstoneReadPort({ backend, readScopeId })`
//      （`apps/mobile/src/shell/adapters/productionAssembly.ts:2265`）；
//   ② 端口按**当前账号**取视图：`backend.readForScope(scopeId)`
//      （`packages/infrastructure/src/storage/tombstone/sqliteTombstoneRepository.ts:183`，
//        SQL 里带 `WHERE scope_id = ?`）；
//   ③ 视图按 scope 分桶：别的账号的行只计入 `foreignScopeRows`，scope 墓碑折叠成 `scopeErased`，
//      `collected` 展开成对象行（`packages/contracts/src/storage.ts:257`）；
//   ④ `dataProtectionDeps.restore` 用该端口 + 清单里的 `deletedSessions` 取并集，命中即整次拒绝
//      （`apps/mobile/src/shell/adapters/dataProtectionDeps.ts:1637` 读端口、`:1691` 并集判定）。
//
// 三条用例，各自的负向对照都在本文件内：
//   1. 对象墓碑：A 写 `session:s1` → 端口与恢复判定（`evaluateRestoreGate`）在 B 身上都看不到它；
//   2. 注销墓碑（scope 级）：A 注销 → 只让 A 整 scope 拒绝，B 的端口照常返回空集、判定放行；
//   3. 端到端：B 恢复自己的备份 `restored.sessions === 2` 且 s1 真的被写回；A 自己恢复被拒。
//      负向对照 = 只把墓碑端口换成「不做账号过滤」的假实现（同一个恢复点、同一份装配）⇒ B 必被挡。
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

// helper 里有顶层 await（解析 .ts 源码），必须在 installTsResolve() 之后动态导入。
const { makeScopeWorld, sessionOf } = await import('../helpers/data-protection-scope-world.mjs')
const { createMobileTombstoneStore, createScopedTombstoneReadPort } = await loadTsModule(
  'apps/mobile/src/shell/deletionTombstoneWiring.ts',
)
const { createMemorySqliteDriver } = await loadTsModule('packages/infrastructure/src/storage/sqlite/memoryDriver.ts')
const { applySqliteSchema } = await loadTsModule('packages/infrastructure/src/storage/sqlite/dbSchema.ts')
const del = await loadTsModule('src/services/chat/protection/deletionContract.ts')

const SCOPE_A = 'acct-A'
const SCOPE_B = 'acct-B'
const NOW = 1_700_000_000_000

/** 建一份干净的原生墓碑仓（内存 SQL 驱动，与生产同一套仓储代码）。 */
const freshTombstoneStore = async () => {
  const driver = createMemorySqliteDriver()
  await applySqliteSchema(driver, { now: () => NOW })
  return createMobileTombstoneStore({ driver, now: () => NOW })
}

/** 生产判定口：按 `() => scopeId` 现读活动账号。 */
const readPortOf = (store, scopeIdOf) => createScopedTombstoneReadPort({ backend: store, readScopeId: scopeIdOf })

/**
 * 负向对照注入体：**故意不做账号过滤**的墓碑读口 —— 把盘上所有行都当成"当前账号的"。
 * 这正是 pool/chat 那份 `tombstonedIds` 的行为，也是"读端忘了带 scope"时会发生的事。
 */
const leakyReadPortOf = (store) => ({
  listDeletedSessionIds: async () => {
    const rows = await store.readAll()
    if (rows.some((row) => row.kind === 'scope')) {
      throw new Error(`账号 scope 已被永久删除（scope 墓碑命中）：整 scope 拒绝恢复`)
    }
    return new Set(
      rows
        .filter((row) => row.objectType === 'session' && typeof row.objectId === 'string')
        .map((row) => row.objectId.slice('session:'.length)),
    )
  },
})

/** 恢复判定（判定层）：喂给它"某个账号该看到的墓碑"，看哪些对象会被丢弃。 */
const gateOf = (scopeId, tombstones, objectIds) =>
  del.evaluateRestoreGate({
    activeScopeId: scopeId,
    archiveScopeId: scopeId,
    objectIds,
    // 明文代（keyVersion === null）不依赖密钥材料：让判定里只剩墓碑这一条变量，便于归因。
    generations: [{ backupId: 'b-plain', keyVersion: null }],
    tombstones,
    availableKeyVersions: [],
  })

/**
 * 共用断言：同一个对象，**写入者自己的账号看得见**、**另一个账号看不见** —— 两个方向都要成立，
 * 否则「一律看不见」或「一律看得见」的坏实现也能蒙混过关。
 */
const assertAccountIsolated = async (idsOf, objectId, label) => {
  assert.deepEqual(await idsOf(SCOPE_A), [objectId.slice('session:'.length)], `${label}: 墓碑在写入者自己的账号内必须可见`)
  assert.deepEqual(await idsOf(SCOPE_B), [], `${label}: 账号隔离缺失 —— ${SCOPE_A} 的墓碑被 ${SCOPE_B} 读到了`)
}

// ───────────────────────────────────────────── 1) 对象墓碑：跨账号不可见

test('1) 账号A 写入对象墓碑 → 切到账号B：B 的墓碑读口与恢复判定都看不见它', async () => {
  const store = await freshTombstoneStore()
  // 删除契约写的是"删除事实"，仓储再把它落成带 scope 的行（collected / 前缀都由契约层负责）。
  await store.appendRaw([
    del.objectTombstone({
      objectId: del.objectRef('session', 's1'),
      reason: 'session-delete',
      deletedAt: NOW + 1_000,
      scopeId: SCOPE_A,
    }),
  ])

  const idsOf = async (scopeId) => [...(await readPortOf(store, () => scopeId).listDeletedSessionIds())].sort()
  await assertAccountIsolated(idsOf, 'session:s1', '真实端口')

  // 判定层（恢复入口真正用的那个函数）必须给出同样结论。
  const tombstoneOfA = del.objectTombstone({
    objectId: del.objectRef('session', 's1'),
    reason: 'session-delete',
    deletedAt: NOW + 1_000,
    scopeId: SCOPE_A,
  })
  const forB = gateOf(SCOPE_B, [tombstoneOfA], ['session:s1'])
  assert.deepEqual(forB.droppedObjectIds, [], `B 的判定不得因 A 的墓碑丢弃对象：${JSON.stringify(forB)}`)
  assert.equal(forB.allowed, true, 'B 的恢复应照常放行')
  // 正对照：同一批墓碑在 A 自己身上必须生效（否则上面那条"看不见"是恒真断言）。
  const forA = gateOf(SCOPE_A, [tombstoneOfA], ['session:s1'])
  assert.deepEqual(forA.droppedObjectIds, ['session:s1'])
  assert.equal(forA.allowed, false)
  assert.equal(del.isObjectTombstoned(del.tombstoneIndex([tombstoneOfA]), SCOPE_B, 'session:s1'), false)

  // 视图层：按 scope 查出来的是 B 自己的桶，别人的行只会体现为 foreignScopeRows。
  const viewB = await store.readForScope(SCOPE_B)
  assert.equal(viewB.foreignScopeRows, 0)
  assert.deepEqual(viewB.sessionIds, [])

  // ── 负向对照：把「不做账号过滤」的假端口喂给同一个断言函数 ⇒ 必须红。
  await assert.rejects(
    () => assertAccountIsolated(async (scopeId) => [...(await leakyReadPortOf(store).listDeletedSessionIds())].sort(), 'session:s1', '去隔离(leaky)'),
    /账号隔离缺失/,
    '负向对照失败：去掉账号过滤后断言仍是绿的 ⇒ 本用例没有分辨力',
  )
})

// ───────────────────────────────────────────── 2) 注销墓碑（scope 级）：只擦自己那一格

test('2) 账号A 注销（scope 墓碑）→ 只有 A 整 scope 被拒；B 的读口与判定照常', async () => {
  const store = await freshTombstoneStore()
  await store.appendRaw([
    del.scopeTombstone({ scopeId: SCOPE_A, deletedAt: NOW + 2_000, collected: [del.objectRef('session', 's1')] }),
  ])

  // B 完全不受影响：读口返回空集且不抛（scope 墓碑不是"全设备注销"）。
  const portB = readPortOf(store, () => SCOPE_B)
  assert.deepEqual([...(await portB.listDeletedSessionIds())], [], 'A 注销不得让 B 的读口报整 scope 擦除')

  // A 必须整 scope 拒绝恢复（只取 objectId 会把它读成"没删过东西"，随即复活整份旧归档）。
  const portA = readPortOf(store, () => SCOPE_A)
  await assert.rejects(() => portA.listDeletedSessionIds(), /已被永久删除|scope 墓碑/)

  // scope 墓碑上的 collected 要展开成对象级行：审计得答出"这个账号到底删了什么"。
  const viewA = await store.readForScope(SCOPE_A)
  assert.equal(viewA.scopeErased, true)
  assert.ok(viewA.objectIds.includes('session:s1'), `collected 必须展开成对象行：${JSON.stringify(viewA)}`)

  // 判定层：B 不因 A 的 scope 墓碑被判 scope-erased。
  const indexB = del.tombstoneIndex([del.scopeTombstone({ scopeId: SCOPE_A, deletedAt: NOW + 2_000, collected: [] })])
  assert.equal(indexB.erasedScopes.has(SCOPE_A), true)
  assert.equal(indexB.erasedScopes.has(SCOPE_B), false)

  // ── 负向对照：不做账号过滤的假端口只要看到盘上有 scope 墓碑就整拒 —— 于是在"当前账号是 B"
  //    的局面下 B 也会被判整 scope 擦除（正是 #{189} 要防的那类事故）。
  await assert.rejects(
    () => leakyReadPortOf(store).listDeletedSessionIds(),
    /已被永久删除|scope 墓碑/,
    '负向对照失败：去掉账号过滤后 B 仍未被误判 ⇒ 本用例没有分辨力',
  )
})

// ───────────────────────────────────────────── 3) 端到端：B 恢复自己的备份不被 A 的墓碑挡住

test('3) 端到端：A 的墓碑在盘上时，B 恢复自己的备份 restored.sessions===2 且 s1 真的写回', async () => {
  const store = await freshTombstoneStore()
  const scope = { current: SCOPE_A }
  // 端口按调用时现取：负向对照只换端口，装配与恢复点一字不动（单一变量）。
  const portHolder = { port: readPortOf(store, () => scope.current) }
  const world = makeScopeWorld({ scope, readPort: () => portHolder.port })

  // ── 账号 A：拍一份含 s1 / s2 的备份，然后永久删除 s1（墓碑只记在 A 名下）。
  world.sessions.put(sessionOf('s1'), sessionOf('s2'))
  const pointA = await world.takePoint()
  await store.appendRaw([
    del.objectTombstone({
      objectId: del.objectRef('session', 's1'),
      reason: 'session-delete',
      deletedAt: NOW + 3_000,
      scopeId: SCOPE_A,
    }),
  ])

  // A 自己恢复自己的备份必须被拒 —— 墓碑本身是有效的（否则第 3 条的绿只是"判定没跑"）。
  const refusedA = await world.wiring.restore.restore(pointA)
  assert.equal(refusedA.ok, false, `A 恢复自己已删过东西的备份应被拒：${JSON.stringify(refusedA)}`)
  assert.equal(refusedA.code, 'tombstone-blocked')

  // ── 切到账号 B：B 也有同名会话 s1 / s2（同名不是巧合，这正是串味最容易被看见的形态）。
  world.switchTo(SCOPE_B)
  world.sessions.put(sessionOf('s1'), sessionOf('s2'))
  const pointB = await world.takePoint()
  world.sessions.map.delete('s1')

  const restoredB = await world.wiring.restore.restore(pointB)
  assert.equal(restoredB.ok, true, `B 恢复自己的备份必须成功（不得被 A 的墓碑挡住）：${JSON.stringify(restoredB)}`)
  assert.equal(restoredB.restored.sessions, 2, 'A 的墓碑不得减少 B 写回的会话数（s1 与 s2 都在）')
  assert.equal(world.sessions.saved.includes('s1'), true, 's1 必须真的被写回（不是只算了条数）')
  assert.deepEqual([...world.sessions.map.keys()].sort(), ['s1', 's2'])

  // 反向的边界：B 也恢复不了 A 的备份（跨账号恢复整次拒绝）。这一条不是 #189 的核心，
  // 但它证明"B 能恢复成功"不是因为它能读所有人的归档。
  const crossRestore = await world.wiring.restore.restore(pointA)
  assert.equal(crossRestore.ok, false)
  assert.equal(crossRestore.code, 'scope-mismatch')

  // ── 负向对照：只把墓碑端口换成「不做账号过滤」的假实现，同一个恢复点必须被挡住。
  portHolder.port = leakyReadPortOf(store)
  world.sessions.map.delete('s1')
  const leakyB = await world.wiring.restore.restore(pointB)
  assert.equal(leakyB.ok, false, '负向对照失败：去掉账号过滤后 B 仍能恢复 ⇒ 第 3 条没有分辨力')
  assert.equal(leakyB.code, 'tombstone-blocked')
  assert.match(leakyB.detail, /s1/, `拒绝理由要点名被复活的会话：${leakyB.detail}`)
  assert.equal(world.sessions.map.has('s1'), false, '被拒路径不得写回任何会话（不留半截）')
})
