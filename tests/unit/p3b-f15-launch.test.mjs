// [layer: unit | 依赖: 无 | 耗时: <1s]
// P3-b：F15 四类状态（首次安装 / 发现旧数据 / 状态未知 / 迁移失败）的判定矩阵 + 「绝不清库」硬守卫。
// 规范：08 §5.2 第 1 步、10 §5.8（发现迁移不完整 → 保护现状、禁止自动清库/建空库冒充旧库）、§5.9 DS02。
// 每条「拒启动」都断言两件事：action=refuse，且 mayInitializeEmptyDatabase=false（否则等于清库放行）。
//   node --import ./tests/helpers/injected.mjs tests/unit/p3b-f15-launch.test.mjs
import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { installTsResolve } from '../helpers/dom-env.mjs'
import { loadMigration } from '../helpers/p3b-idb.mjs'
// 复用架构门禁自己的注释剥离器：注释里提到「indexedDB」是文档，不是用法。
import { stripComments } from '../../scripts/check-architecture.mjs'

installTsResolve()
const { launch: L, journal: J, state: S } = await loadMigration()
const { SAFE_MODE_REASONS } = await import('../../packages/core/src/data-protection/policy/restoreSafeMode.ts')

const SOURCE_WITH_DATA = { available: true, version: 12, recordCount: 6 }
const EMPTY_SOURCE = { available: true, version: 12, recordCount: 0 }

/** 默认输入 = 一台「装过旧版但没写过数据、也没有任何迁移痕迹」的机器。 */
const launch = (over = {}) => L.classifyLaunch({
  state: { kind: 'absent' },
  journal: { kind: 'absent' },
  witness: {},
  source: EMPTY_SOURCE,
  ...over,
})

/** 造一份 journal（可选地以成功/未完成/失败结尾）。 */
const book = (outcome = 'committed') => {
  const begun = J.beginAttempt(J.emptyJournal(), { attemptId: 'a1', fromVersion: 12, toVersion: 15, at: 10 })
  if (outcome === 'running') {
    return begun.journal
  }
  return J.finishAttempt(begun.journal, 'a1', outcome === 'committed'
    ? { outcome: 'succeeded', phase: 'committed', at: 20 }
    : { outcome: 'failed', phase: 'failed', at: 20, failure: { code: 'verify-failed', message: '条数对不上', at: 20 } })
}

test('① 首次安装：无旧数据、无历史尝试 → 唯一允许初始化空库的分支', () => {
  const d = launch()
  assert.equal(d.state, 'fresh-install')
  assert.equal(d.action, 'initialize')
  assert.equal(d.mayInitializeEmptyDatabase, true)
  assert.equal(d.mayClearExistingData, false, '即使是首次安装也不存在「清库」这条路')
  assert.deepEqual(d.reasons, [])
})

test('② 发现旧数据：旧库有数据、目标未提交 → 迁移（不得初始化空库）', () => {
  const d = launch({ source: SOURCE_WITH_DATA })
  assert.equal(d.state, 'legacy-data-found')
  assert.equal(d.action, 'migrate')
  assert.equal(d.mayInitializeEmptyDatabase, false)
  assert.equal(d.mayClearExistingData, false)
})

test('③ 状态未知：状态文件损坏 → 拒启动；元数据已提交时用产品同名 reason', () => {
  const withMeta = launch({ state: { kind: 'corrupt', detail: 'checksum-mismatch' }, witness: { committedAt: '1', hasData: true } })
  assert.equal(withMeta.state, 'state-unknown')
  assert.equal(withMeta.action, 'refuse')
  assert.deepEqual(withMeta.reasons, [SAFE_MODE_REASONS.stateCorruptMetaCommitted])
  assert.equal(withMeta.mayInitializeEmptyDatabase, false, '状态未知 + 清库初始化 = 数据全丢')

  const withoutMeta = launch({ state: { kind: 'corrupt', detail: 'not-json' }, source: SOURCE_WITH_DATA })
  assert.deepEqual(withoutMeta.reasons, [L.LAUNCH_REASONS.stateFileCorrupt])
  assert.equal(withoutMeta.mayInitializeEmptyDatabase, false, '元数据没提交也不许初始化（旧数据还在）')
})

test('③ 状态未知：journal 损坏 / 元数据读不了 / 旧库读不了 / 见证矛盾 / 版本不支持 全部拒启动', () => {
  const cases = [
    [{ journal: { kind: 'corrupt', detail: 'line-not-json:2' } }, S.MIGRATION_REASONS.journalCorrupt],
    [{ witness: { unavailable: true } }, S.MIGRATION_REASONS.storageUnreadable],
    [{ source: { available: false, recordCount: 0, unavailableReason: 'NotFoundError' } }, L.LAUNCH_REASONS.sourceUnreadable],
    [{ journal: { kind: 'ok', journal: book() } }, S.MIGRATION_REASONS.journalCommittedButMetaMissing],
    [{ source: { available: true, version: 11, recordCount: 3 } }, L.LAUNCH_REASONS.sourceVersionUnsupported],
    // 旧库空、但状态文件在（装过、跑过一次启动、什么都没迁过）→ 不能当首次安装。
    [{ state: { kind: 'ok', file: { phase: 'idle', seq: 0, updatedAt: 1, attemptId: undefined } } },
      L.LAUNCH_REASONS.emptySourceWithHistory],
  ]
  for (const [over, reason] of cases) {
    const d = launch(over)
    assert.equal(d.state, 'state-unknown', `${reason} 应判状态未知`)
    assert.equal(d.action, 'refuse', `${reason} 应拒启动`)
    assert.deepEqual(d.reasons, [reason])
    assert.equal(d.mayInitializeEmptyDatabase, false, `${reason} 不许清库初始化`)
  }
})

test('④ 迁移失败：上次没写完结局 → 重试（不清库）；上次明确失败 → 也走重试', () => {
  const interrupted = launch({ journal: { kind: 'ok', journal: book('running') }, source: SOURCE_WITH_DATA })
  assert.equal(interrupted.state, 'migration-failed')
  assert.equal(interrupted.action, 'resume')
  assert.deepEqual(interrupted.reasons, [S.MIGRATION_REASONS.journalUnfinished])
  assert.equal(interrupted.mayInitializeEmptyDatabase, false, '迁移失败禁用清库初始化（08/10 硬要求）')
  assert.equal(interrupted.recovery.readOnly, false)
  assert.ok(interrupted.recovery.options.includes('retry-migration'))

  const failed = launch({ journal: { kind: 'ok', journal: book('failed') }, source: SOURCE_WITH_DATA })
  assert.equal(failed.state, 'migration-failed')
  assert.equal(failed.action, 'resume')
  assert.deepEqual(failed.reasons, ['migration-failed:verify-failed'])
  assert.equal(failed.mayInitializeEmptyDatabase, false)
})

test('稳态（不属于四分类）：已提交且三方一致 → 正常启动', () => {
  const d = launch({ journal: { kind: 'ok', journal: book() }, witness: { committedAt: '20', migratedFrom: '12', hasData: true } })
  assert.equal(d.state, L.STATE_MATRIX[4].state, '第 5 行是稳态 migrated')
  assert.equal(d.action, 'open')
  assert.equal(d.mayInitializeEmptyDatabase, false, '已迁移也不是「初始化」场景')
})

test('恢复路径：拒启动时给只读入口；没有已验证快照就不画饼（DS05/DS10）', () => {
  const noSnap = launch({ state: { kind: 'corrupt', detail: 'x' } })
  assert.equal(noSnap.recovery.readOnly, true)
  assert.deepEqual(noSnap.recovery.options, ['read-only-mode', 'export-and-contact-support'])

  const withSnap = launch({ state: { kind: 'corrupt', detail: 'x' }, verifiedSnapshots: ['snap-9'] })
  assert.deepEqual(withSnap.recovery.options, ['restore-verified-snapshot', 'read-only-mode', 'export-and-contact-support'])
})

test('矩阵自检：四类 F15 状态齐全，且只有「首次安装」允许初始化空库', () => {
  const byState = new Map(L.STATE_MATRIX.map((row) => [row.state, row]))
  for (const state of ['fresh-install', 'legacy-data-found', 'state-unknown', 'migration-failed']) {
    assert.ok(byState.has(state), `矩阵缺 ${state}`)
  }
  const initializers = L.STATE_MATRIX.filter((row) => row.mayInitializeEmptyDatabase).map((row) => row.state)
  assert.deepEqual(initializers, ['fresh-install'], '任何实现改动让第二种状态能为 true，都会在这里红')
  assert.equal(byState.get('state-unknown').action, 'refuse')
  assert.equal(byState.get('migration-failed').action, 'resume')
})

test('结构不变量：迁移模块里不存在清库/删库/非注入的时间与随机源', async () => {
  const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src/services/chat/storage/migration')
  const files = (await readdir(dir)).filter((name) => name.endsWith('.ts'))
  assert.ok(files.length >= 7, '迁移模块文件数异常')
  const forbidden = [
    [/deleteDatabase/, 'deleteDatabase：不许删库'],
    [/\.clear\(/, '.clear()：不许清空 store'],
    [/deleteObjectStore/, 'deleteObjectStore：不许删 store'],
    [/\bDate\.now\(/, 'Date.now()：时间必须注入 Clock'],
    [/\bMath\.random\(/, 'Math.random()：随机/id 必须注入'],
    [/\bsetTimeout\(|\bsetInterval\(/, '定时器必须注入'],
    [/\blocalStorage\b|\bsessionStorage\b/, '不许直接用 web 存储'],
    [/(^|[^.\w])indexedDB\b/m, '不许直接用全局 indexedDB（要注入 IDBFactory）'],
  ]
  for (const name of files) {
    const source = stripComments(await readFile(path.join(dir, name), 'utf8'))
    for (const [pattern, why] of forbidden) {
      assert.ok(!pattern.test(source), `${name} 命中禁用写法：${why}`)
    }
  }
})
