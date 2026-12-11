// [layer: unit | 依赖: 无（纯 Node；只调纯策略 / 纯预算 / 体积探针，不碰文件系统 / 网络 / 真实时钟） | 耗时: <1s]
//
// S08：磁盘空间与文件生命周期管理 —— 把「payloadBytes: 0」那个假预算换成真实预算的钉子。
//
// 审查指出的缺陷是：数据保护页传 `payloadBytes: 0`，空间判断永远放行 —— 等于没做预算。
// 本轮把预算收成三件事，每件都在下面有正向 + 负向两条对照：
//
//   §1 分项明细    预算必须由「主库 + 附件 + 保护点 + 暂存 + 撤销 + 余量」逐项加出来，并把差额算对；
//   §2 倍数区分    备份 / 导入 / 恢复 / 迁移的份数不同（3 / 4 / 5 / 7），不是一个固定值；
//   §3 去重与加密  复用抵扣是负项、加密开销只加在新写出的字节上；
//   §4 未知 ≠ 0    体积读不到时必须是「无法确认 + 拒绝」，不许折成 0（那就是缺陷本身）；
//   §5 真实体积    体积从会话正文 + 附件元数据按真实字节算，附件按内容 id 去重；
//   §6 两种状态    空间不足（有数字）与无法确认（没数字）严格分开，绝不合并成「可能不足」；
//                  —— 原来还有 §6 / §6b 两段钉页面视图层（`backupSpace.planOperationSpace` 的三档文案、
//                  `protectionRuntime.executeBackupNow` 的「体积未知则端口零调用」）。Issue #199 把
//                  「聊天记录与备份」整页删掉，那两个被测函数也随之删除，两段一并移除；同一条口径的
//                  结构面（`blockedBy` 互斥 / 未知不折成 0）仍由上面的 §4 与 core `planSpaceBudget` 钉住。
//   §7 安全回收    低空间只清可重建项；最后有效点、在用原件、未完成迁移一律不动；
//   §8 分支隔离    清一条分支不误删别条分支仍在引用的附件。
//
//   node --test tests/unit/s08-space.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

// 顺序要求：hook 先装，再动态 import 源码（静态 import 会被提升，那时 .js→.ts 还不成立）。
installTsResolve()

const MB = 1024 * 1024
const utf8 = (text) => new TextEncoder().encode(text).length

const budgetMod = await loadTsModule('packages/core/src/data-protection/spaceBudget.ts')
const retentionMod = await loadTsModule('packages/core/src/data-protection/retention.ts')
// Issue #199：体积探针随「聊天记录与备份」整页从 presentation 搬到 shell-adapters
// （它仍有非页面消费者：存储空间数据口用它算「聊天记录占用」）。§5 / §5b 照旧钉同一套语义。
const probeMod = await loadTsModule('apps/mobile/src/shell/adapters/dataVolumeProbe.ts')
/**
 * 把一次成功的测量折成 core 的 `DataVolume`；失败时给 `null`（**不是** 0）。
 * 原先这个转换住在被删的页面 runtime 里（`toDataVolume`），生产侧现在只有存储空间数据口在用
 * `mainStoreBytes`，所以不再为一条测试在生产代码里保留死函数，转换按同一口径写在用例里。
 */
const toDataVolume = (reading) =>
  reading !== null && reading.ok
    ? { mainStoreBytes: reading.mainStoreBytes, assetBytes: reading.assetBytes }
    : null

const lineOf = (budget, id) => budget.lines.find((line) => line.id === id)

// ───────────────────────────────────────────── §1 分项明细（含差额）

test('§1 planSpaceBudget：五项 + 余量逐项加出 required，差额 = 剩余 − 需要', () => {
  const mainStoreBytes = 100 * MB
  const assetBytes = 200 * MB
  const freeBytes = 10 * 1000 * MB

  const budget = budgetMod.planSpaceBudget({
    operation: 'backup',
    volume: { mainStoreBytes, assetBytes },
    freeBytes,
  })

  assert.equal(budget.status, 'sufficient')
  assert.equal(budget.allow, true)
  assert.equal(budget.conclusive, true)

  // 明细行齐全：主库 / 附件 / 去重抵扣 / 保护点 / 暂存 / 撤销 / 加密 / 余量
  const ids = budget.lines.map((line) => line.id)
  for (const id of ['main-store', 'assets', 'dedupe-credit', 'new-points', 'staging', 'undo-workspace', 'encryption', 'headroom']) {
    assert.ok(ids.includes(id), `明细缺项：${id}`)
  }

  // 备份：主库 1 份 + 附件 1 份 + 保护点 1 份（= 主库+附件），没有暂存与撤销。
  assert.equal(lineOf(budget, 'main-store').bytes, mainStoreBytes)
  assert.equal(lineOf(budget, 'assets').bytes, assetBytes)
  assert.equal(lineOf(budget, 'dedupe-credit').bytes, 0)
  assert.equal(lineOf(budget, 'new-points').bytes, mainStoreBytes + assetBytes)
  assert.equal(lineOf(budget, 'staging').bytes, 0)
  assert.equal(lineOf(budget, 'undo-workspace').bytes, 0)

  const subtotal = mainStoreBytes + assetBytes + (mainStoreBytes + assetBytes)
  assert.equal(lineOf(budget, 'headroom').bytes, Math.ceil(subtotal * 0.15))
  assert.equal(budget.requiredBytes, subtotal + Math.ceil(subtotal * 0.15))
  assert.equal(budget.freeBytes, freeBytes)
  // 差额逐字节相等：界面要显示「还差 / 富余多少」靠的就是它
  assert.equal(budget.deltaBytes, freeBytes - budget.requiredBytes)
  assert.ok(budget.deltaBytes > 0)
  assert.equal(budget.payloadBytes, mainStoreBytes + assetBytes)
})

test('§1b 差额为负 = 真的不够：insufficient（有数字）+ allow:false', () => {
  const budget = budgetMod.planSpaceBudget({
    operation: 'backup',
    volume: { mainStoreBytes: 100 * MB, assetBytes: 100 * MB },
    freeBytes: 50 * MB,
  })
  assert.equal(budget.status, 'insufficient')
  assert.equal(budget.allow, false)
  assert.equal(budget.conclusive, true)
  assert.ok(budget.deltaBytes < 0)
  assert.equal(budget.deltaBytes, 50 * MB - budget.requiredBytes)
  assert.equal(budgetMod.isBudgetBlocked(budget), true)
  assert.throws(() => budgetMod.assertSpaceBudgetAllows(budget), (error) => {
    assert.equal(error.name, 'SpaceBudgetBlockedError')
    assert.equal(error.status, 'insufficient')
    return true
  })
})

// ───────────────────────────────────────────── §2 倍数区分

test('§2 四种操作的份数互不相同：备份 3 / 导入 4 / 恢复 5 / 迁移 7', () => {
  const copies = {
    backup: budgetMod.operationCopies('backup'),
    import: budgetMod.operationCopies('import'),
    restore: budgetMod.operationCopies('restore'),
    migration: budgetMod.operationCopies('migration'),
  }
  assert.deepEqual(copies, { backup: 3, import: 4, restore: 5, migration: 7 })

  const volume = { mainStoreBytes: 100 * MB, assetBytes: 50 * MB }
  const freeBytes = 100 * 1000 * MB
  const required = (operation) => budgetMod.planSpaceBudget({ operation, volume, freeBytes }).requiredBytes

  // 同一份数据，操作越重需要的盘越多 —— 不得是同一个固定值
  assert.ok(required('backup') < required('import'))
  assert.ok(required('import') < required('restore'))
  assert.ok(required('restore') < required('migration'))

  const backup = budgetMod.planSpaceBudget({ operation: 'backup', volume, freeBytes })
  const migration = budgetMod.planSpaceBudget({ operation: 'migration', volume, freeBytes })
  assert.equal(backup.operationMultiplier, 3)
  assert.equal(migration.operationMultiplier, 7)
  // 迁移期间两份数据必须同时在盘上：主库与附件都算 2 份
  assert.equal(lineOf(migration, 'main-store').bytes, 2 * (100 * MB))
  assert.equal(lineOf(migration, 'assets').bytes, 2 * (50 * MB))
  // 恢复要安全备份 + 暂存 + 撤销；导入没有额外保护点
  assert.ok(lineOf(budgetMod.planSpaceBudget({ operation: 'restore', volume, freeBytes }), 'new-points').bytes > 0)
  assert.equal(lineOf(budgetMod.planSpaceBudget({ operation: 'import', volume, freeBytes }), 'new-points').bytes, 0)
})

// ───────────────────────────────────────────── §3 去重与加密开销

test('§3 去重抵扣是负项；加密开销只加在新写出的字节上', () => {
  const volume = { mainStoreBytes: 100 * MB, assetBytes: 200 * MB }
  const freeBytes = 100 * 1000 * MB

  const noDedupe = budgetMod.planSpaceBudget({ operation: 'backup', volume, freeBytes })
  const deduped = budgetMod.planSpaceBudget({ operation: 'backup', volume, freeBytes, dedupeRatio: 0.5 })

  assert.equal(lineOf(noDedupe, 'dedupe-credit').bytes, 0)
  // 抵扣按「附件字节 × 比例 × 份数」为负
  assert.equal(lineOf(deduped, 'dedupe-credit').bytes, -Math.ceil(200 * MB * 0.5 * 1))
  assert.ok(deduped.requiredBytes < noDedupe.requiredBytes)

  const plain = budgetMod.planSpaceBudget({ operation: 'backup', volume, freeBytes, encrypted: false })
  const encrypted = budgetMod.planSpaceBudget({ operation: 'backup', volume, freeBytes, encrypted: true })
  assert.equal(lineOf(plain, 'encryption').bytes, 0)
  assert.ok(lineOf(encrypted, 'encryption').bytes > 0)
  // 只加在「新写出的字节」（保护点 + 暂存）上，不影响主库那一行
  assert.equal(lineOf(encrypted, 'main-store').bytes, lineOf(plain, 'main-store').bytes)
  assert.ok(encrypted.requiredBytes > plain.requiredBytes)
})

// ───────────────────────────────────────────── §4 未知 ≠ 0

test('§4 体积未知 → 「无法确认」+ 拒绝（不折成 0，也不说「不足」）', () => {
  const freeBytes = 100 * 1000 * MB
  const unknown = budgetMod.planSpaceBudget({
    operation: 'backup',
    volume: { mainStoreBytes: null, assetBytes: 200 * MB },
    freeBytes,
  })

  assert.equal(unknown.status, 'unknown')
  assert.equal(unknown.conclusive, false)
  assert.equal(unknown.allow, false)
  assert.equal(unknown.requiredBytes, null)
  assert.equal(unknown.deltaBytes, null)
  assert.equal(unknown.payloadBytes, null)
  assert.deepEqual([...unknown.unknownParts], ['main-store'])
  // 明细里依赖体积的行是 null —— 不是 0
  assert.equal(lineOf(unknown, 'main-store').bytes, null)
  assert.equal(lineOf(unknown, 'new-points').bytes, null)
  assert.equal(lineOf(unknown, 'headroom').bytes, null)

  // 负数 / NaN 同样按「未知」处理（脏数据不许冒充「很小的包」）
  for (const dirty of [-1, Number.NaN, undefined]) {
    const budget = budgetMod.planSpaceBudget({
      operation: 'restore',
      volume: { mainStoreBytes: dirty, assetBytes: 10 * MB },
      freeBytes,
    })
    assert.equal(budget.status, 'unknown', `脏值 ${String(dirty)} 应当落到 unknown`)
    assert.equal(budget.allow, false)
  }

  // 余量未知但体积已知：也是「无法确认」，不是「够」
  const noFree = budgetMod.planSpaceBudget({
    operation: 'backup',
    volume: { mainStoreBytes: 10 * MB, assetBytes: 10 * MB },
    freeBytes: null,
  })
  assert.equal(noFree.status, 'unknown')
  assert.deepEqual([...noFree.unknownParts], ['free-bytes'])
  assert.equal(noFree.allow, false)
})

// ───────────────────────────────────────────── §5 真实体积来源

test('§5 probeDataVolume：主库按会话正文真实字节、附件按内容 id 去重后求和', async () => {
  const sessionA = {
    id: 's-a',
    title: 'A',
    messages: [
      { id: 'm1', role: 'user', content: 'hi', files: [{ id: 'att:one', size: 5 * MB }] },
      { id: 'm2', role: 'assistant', content: 'yo', files: [] },
    ],
  }
  const sessionB = {
    id: 's-b',
    title: 'B',
    messages: [{ id: 'm3', role: 'user', content: 'again', files: [{ id: 'att:one', size: 5 * MB }, { id: 'att:two', size: 7 * MB }] }],
  }
  const table = { 's-a': sessionA, 's-b': sessionB }

  const reading = await probeMod.probeDataVolume({
    listSessionIds: async () => ['s-a', 's-b'],
    openSession: async (id) => table[id],
  })

  assert.equal(reading.ok, true)
  assert.equal(reading.sessions, 2)
  // 同一份原件被两条会话引用：只算一次（内容寻址）
  assert.equal(reading.attachments, 2)
  assert.equal(reading.assetBytes, 12 * MB)
  assert.equal(reading.mainStoreBytes, utf8(JSON.stringify(sessionA)) + utf8(JSON.stringify(sessionB)))
  assert.equal(reading.totalBytes, reading.mainStoreBytes + reading.assetBytes)
  assert.ok(reading.totalBytes > 0, 'payloadBytes 不许是 0')

  // 折成 DataVolume 后进预算：payloadBytes 是真实数字，不是 0
  const volume = toDataVolume(reading)
  assert.deepEqual(volume, { mainStoreBytes: reading.mainStoreBytes, assetBytes: reading.assetBytes })
  const budget = budgetMod.planSpaceBudget({
    operation: 'backup',
    volume,
    freeBytes: 10 * 1000 * MB,
  })
  assert.equal(budget.payloadBytes, reading.totalBytes)
  assert.ok(budget.requiredBytes > reading.totalBytes)
})

test('§5b 量不出来就是 unknown（三种失败都不是 0），且高风险操作被拒绝', async () => {
  const notWired = await probeMod.probeDataVolume({})
  assert.equal(notWired.ok, false)
  assert.equal(notWired.reason, 'not-wired')
  assert.equal(toDataVolume(notWired), null)

  const unreadable = await probeMod.probeDataVolume({
    listSessionIds: async () => {
      throw new Error('store down')
    },
    openSession: async () => ({}),
  })
  assert.equal(unreadable.reason, 'unreadable')

  const badSize = await probeMod.probeDataVolume({
    listSessionIds: async () => ['s-x'],
    openSession: async () => ({ id: 's-x', messages: [{ files: [{ id: 'att:bad', size: Number.NaN }] }] }),
  })
  assert.equal(badSize.reason, 'invalid-measurement')

  // 空值会话（存储返回 undefined）不能当「0 字节」
  const emptySession = await probeMod.probeDataVolume({
    listSessionIds: async () => ['s-y'],
    openSession: async () => undefined,
  })
  assert.equal(emptySession.ok, false)
  assert.equal(emptySession.reason, 'unreadable')
})

// ───────────────────────────────────────────── §7 安全回收边界

test('§7 低空间只清可重建项：缓存 / 孤儿临时文件 / 超额旧备份，其余一律不动', () => {
  const plan = retentionMod.planSafeReclamation({
    lowSpace: true,
    currentSessionId: 's-current',
    liveSessionIds: ['s-current', 's-other'],
    liveBranchIds: ['br-live'],
    userAssetIds: ['asset-1'],
    validBackupDeps: ['b-dep'],
    activeMigrationIds: ['mig-1'],
    lastValidRestorePointId: 'b-last',
    candidates: [
      { id: 'cache-thumbs', category: 'rebuildable-cache', bytes: 40 * MB },
      { id: 'tmp-orphan', category: 'temp-file', bytes: 10 * MB },
      { id: 'tmp-inuse', category: 'temp-file', bytes: 20 * MB, refs: { sessions: ['s-current'] } },
      { id: 'sessions.db', category: 'user-content', bytes: 900 * MB },
      { id: 'att-original', category: 'original', bytes: 300 * MB },
      { id: 'mig-workspace', category: 'migration-data', bytes: 500 * MB, refs: { migrations: ['mig-1'] } },
    ],
  })

  assert.equal(plan.ran, true)
  assert.deepEqual([...plan.remove].sort(), ['cache-thumbs', 'tmp-orphan'])
  assert.equal(plan.reclaimedBytes, 50 * MB)

  // 用户正文 / 原件 / 迁移数据 / 当前会话在用的临时文件：一律保留
  for (const id of ['tmp-inuse', 'sessions.db', 'att-original', 'mig-workspace']) {
    assert.ok(plan.keep.includes(id), `${id} 不许被回收`)
    assert.equal(plan.remove.includes(id), false)
  }
  assert.equal(plan.reasons['sessions.db'], 'category-protected')
  assert.equal(plan.reasons['att-original'], 'category-protected')
  assert.equal(plan.reasons['mig-workspace'], 'category-protected')
  assert.equal(plan.reasons['tmp-inuse'], 'current-session')
  assert.equal(plan.reasons['cache-thumbs'], 'cache-rebuildable')
  assert.equal(plan.reasons['tmp-orphan'], 'temp-orphan')
})

test('§7b 低空间也不删最后一个有效恢复点（配额再紧也留）', () => {
  const plan = retentionMod.planSafeReclamation({
    lowSpace: true,
    lastValidRestorePointId: 'b-oldest',
    validBackupDeps: ['b-newest'],
    candidates: [
      { id: 'b-oldest', category: 'old-backup', backupKind: 'manual', createdAt: 1, bytes: 100 * MB },
      { id: 'b-middle', category: 'old-backup', backupKind: 'manual', createdAt: 2, bytes: 100 * MB },
      { id: 'b-newest', category: 'old-backup', backupKind: 'manual', createdAt: 3, bytes: 100 * MB },
      // 超额的一份：满足保留策略才允许清
      { id: 'b-over', category: 'old-backup', backupKind: 'manual', createdAt: 4, bytes: 100 * MB },
      { id: 'b-over-2', category: 'old-backup', backupKind: 'manual', createdAt: 5, bytes: 100 * MB },
    ],
  })

  assert.equal(plan.reasons['b-oldest'], 'last-valid-restore-point')
  assert.equal(plan.keep.includes('b-oldest'), true)
  assert.equal(plan.remove.includes('b-oldest'), false)
  // 被有效备份依赖的那份也不动
  assert.equal(plan.keep.includes('b-newest'), true)
  // 最后有效点在盘上：回收计划不会把「唯一可恢复的东西」清掉
  assert.equal(plan.remove.includes('b-oldest'), false)
})

test('§7c 不删被引用的原件；未完成迁移需要的数据也不动', () => {
  const plan = retentionMod.planSafeReclamation({
    lowSpace: true,
    liveSessionIds: ['s-1'],
    userAssetIds: ['asset-keep'],
    activeMigrationIds: ['mig-9'],
    candidates: [
      // 原件类别：即使看不出引用也不许删（引用计数漏一次就是永久丢件）
      { id: 'att-no-refs', category: 'original', bytes: 80 * MB },
      { id: 'tmp-referenced-original', category: 'temp-file', bytes: 30 * MB, refs: { assets: ['asset-keep'] } },
      { id: 'tmp-migration-hold', category: 'temp-file', bytes: 60 * MB, refs: { migrations: ['mig-9'] } },
      { id: 'tmp-backup-hold', category: 'temp-file', bytes: 20 * MB, refs: { backups: ['b-x'] } },
    ],
  })

  for (const id of ['att-no-refs', 'tmp-referenced-original', 'tmp-migration-hold', 'tmp-backup-hold']) {
    assert.equal(plan.remove.includes(id), false, `${id} 不许被回收`)
  }
  assert.equal(plan.reasons['att-no-refs'], 'category-protected')
  assert.equal(plan.reasons['tmp-referenced-original'], 'user-asset-ref')
  assert.equal(plan.reasons['tmp-migration-hold'], 'active-migration-ref')
  // 有任何引用就不是孤儿
  assert.equal(plan.reasons['tmp-backup-hold'], 'temp-has-dependency')
  assert.equal(plan.remove.length, 0)
})

// ───────────────────────────────────────────── §8 分支隔离

test('§8 清一条分支不误删其他分支仍引用的附件；空间不紧张时一次都不清', () => {
  const plan = retentionMod.planSafeReclamation({
    lowSpace: true,
    liveBranchIds: ['br-b'],
    candidates: [
      // 分支 A 已被清：它的临时工作区没有别的分支引用 → 可以清
      { id: 'tmp-branch-a', category: 'temp-file', bytes: 15 * MB },
      // 分支 A 的副本仍被分支 B 引用 → 不许清
      { id: 'tmp-branch-a-shared', category: 'temp-file', bytes: 25 * MB, refs: { branches: ['br-b'] } },
      // 被分支 B 引用的原件：永不回收
      { id: 'att-branch-shared', category: 'original', bytes: 70 * MB, refs: { branches: ['br-b'] } },
      // 缓存随便清
      { id: 'cache-index', category: 'rebuildable-cache', bytes: 5 * MB },
    ],
  })

  assert.deepEqual([...plan.remove].sort(), ['cache-index', 'tmp-branch-a'])
  assert.equal(plan.keep.includes('tmp-branch-a-shared'), true)
  assert.equal(plan.reasons['tmp-branch-a-shared'], 'live-branch-ref')
  assert.equal(plan.keep.includes('att-branch-shared'), true)

  // 空间不紧张：回收是应急动作，不是每次启动的清扫
  const idle = retentionMod.planSafeReclamation({
    lowSpace: false,
    candidates: [
      { id: 'cache-index', category: 'rebuildable-cache', bytes: 5 * MB },
      { id: 'tmp-orphan', category: 'temp-file', bytes: 5 * MB },
    ],
  })
  assert.equal(idle.ran, false)
  assert.deepEqual([...idle.remove], [])
  assert.equal(idle.reasons['cache-index'], 'space-ok')
})
