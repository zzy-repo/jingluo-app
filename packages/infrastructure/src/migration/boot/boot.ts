/**
 * P3-i（W5-3）/ P0-06（fix-D）：把 F15 判定接进真实启动入口的**唯一通路**。
 *
 * 三步固定顺序 —— `src/main.tsx` 的启动序列与 `src/services/chat/db.ts` 的启动初始化都只走这里：
 *   1. `readBootFacts` 取事实（journal / 状态文件 / 存储见证 / 旧库概况）。**只读**：不建库、不写文件。
 *   2. `classifyLaunch`（launch.ts 的纯函数）判定**六态**（见 bootStates.ts）。本文件**不复制**任何判定逻辑。
 *   3. `bootContinuation` 决定「继续启动」还是「落只读恢复入口」（10 §5.8）。
 *
 * 三条不可退让的接线口径：
 *   · `mayInitializeEmptyDatabase()` 是**唯一**允许建空库的入口，且要求 `bootState` 恰是
 *     `confirmed-fresh`（老对象没有 `bootState` 时退回「`state` 恰是 `fresh-install`」的严格老口径）。
 *     w4-b 的警告「接线的 WP 若把 mayInitializeEmptyDatabase 当常规初始化开关用，清库仍可能发生」
 *     在这里落成双保险：即便上游把布尔值错写成 true，只要状态不是「确认全新装」，本函数仍返回 false。
 *   · 「无法确认」（`unknown` / `legacy-unreadable`）与「确认没有」（`confirmed-fresh`）是两件事：
 *     前者一律拒启动、进安全模式并上报真实原因，**绝不建空库**。四态时代这两个名字被压成
 *     同一个 `state-unknown`，P0-06 把它们拆开就是为了断掉「unknown → 当 fresh → 建空库」这条路。
 *   · 事实读不出来一律 fail-closed（`refuseBoot`）：看不到 ≠ 没有，宁可拒启动也不猜、不重建。
 *
 * 事实全部经端口注入（时钟 / 校验和 / 存储 / 旧库），所以单测能用 fake-indexeddb 加替身端口跑
 * **真实启动顺序**，不必碰真 IDB（见 tests/unit/w5-boot-migration.test.mjs 与 tests/unit/fixD-boot-states.test.mjs）。
 */
import { BOOT_STATE_POLICY, bootContinuationOf } from './bootStates.js'
import { readJournal } from './journal.js'
import { classifyLaunch, type LaunchInput, type SourceSnapshot } from './launch.js'
import type { Checksum, Clock, IdSource, StorageWitness, TextStore } from './ports.js'
import { readStateFile } from './state.js'
import type { LaunchDecision, RecoveryOption } from './types.js'

/** 启动判定所需的全部事实端口。实现（真实 / 替身）由调用方给。 */
export type BootPorts = {
  readonly clock: Clock
  readonly ids: IdSource
  readonly checksum: Checksum
  readonly journalStore: TextStore
  readonly stateStore: TextStore
  /** 存储侧的第二见证人（目标库里 `meta.committed_at` 一类事实）。读不了要如实报 unavailable。 */
  readonly witness: () => Promise<StorageWitness>
  /**
   * 旧库概况（可用性 + 版本 + 业务记录数 + 探测结论 `probe`）。
   *
   * 三条口径：读不了必须 `available:false`（不能当成「没有旧数据」）；探测失败必须
   * `probe:'probe-failed'`（不能当成 `not-found`）；环境没有探测能力必须
   * `probe:'capability-blocked'`（不能当成空库）。后两种都会落成 `unknown` 并拒启动。
   */
  readonly source: () => Promise<SourceSnapshot>
  /** 已验证可恢复的快照 id（新→旧）。只用于给出恢复路径，不参与状态判定。 */
  readonly verifiedSnapshots?: readonly string[]
}

/** 启动序列的走向：`app` = 继续启动（渲染应用）；`recovery` = 只读恢复入口（不渲染应用、不碰数据）。 */
export const BOOT_CONTINUATIONS = ['app', 'recovery'] as const
export type BootContinuation = (typeof BOOT_CONTINUATIONS)[number]

/** 落在只读恢复入口的状态（10 §5.8）：状态未知、迁移失败。六态口径见 BOOT_STATE_POLICY 的 readOnly/continuation。 */
export const READ_ONLY_STATES: readonly LaunchDecision['state'][] = ['state-unknown', 'migration-failed']

/**
 * `refuseBoot` 给出的恢复选项：只有「只读模式」与「导出并联系支持」。
 * 没有已验证快照就不给「从快照恢复」（10 §5.9 DS05/DS10：无证据不得自称可恢复）——
 * 判定失败时我们连快照清单都没读到，所以这里不画饼。
 */
const REFUSE_RECOVERY: readonly RecoveryOption[] = ['read-only-mode', 'export-and-contact-support']

/**
 * 取启动事实：journal → 状态文件 → 存储见证 → 旧库概况。
 * 顺序固定且**只读**：这一步不许建库、不许改写任何文件（损坏的 journal / 状态文件原样保留）。
 */
export const readBootFacts = async (ports: BootPorts): Promise<LaunchInput> => {
  const journal = await readJournal(ports.journalStore)
  const state = await readStateFile(ports.stateStore, ports.checksum)
  const witness = await ports.witness()
  const source = await ports.source()
  return {
    state,
    journal,
    witness,
    source,
    ...(ports.verifiedSnapshots === undefined ? {} : { verifiedSnapshots: ports.verifiedSnapshots }),
  }
}

/** 判定六态。纯组装：判定逻辑在 launch.ts，本函数只负责「先取事实、再判定」。 */
export const decideBoot = async (ports: BootPorts): Promise<LaunchDecision> => classifyLaunch(await readBootFacts(ports))

/**
 * 判定本身失败时的 fail-closed 结果：拒启动 + 只读恢复入口，绝不清库、绝不重建。
 * 注意 `bootState` 是 `unknown` 而不是 `confirmed-fresh`：**「读事实失败」永远不会被读成「全新安装」**。
 */
export const refuseBoot = (reason: string): LaunchDecision => ({
  bootState: 'unknown',
  state: 'state-unknown',
  action: 'refuse',
  mayInitializeEmptyDatabase: false,
  mayClearExistingData: false,
  reasons: [reason],
  recovery: { readOnly: true, options: REFUSE_RECOVERY },
})

/**
 * `mayInitializeEmptyDatabase` 的**唯一**合法用法（全仓只在启动初始化那里调一次）。
 *
 * 结论只有一句：**只有 `confirmed-fresh` 能返回 true**。
 *   · `unknown`（探测失败 / 没探测 / 能力缺失 / 见证矛盾）→ false；
 *   · `legacy-readable` / `legacy-unreadable`（有旧库，可读不可读都算）→ false；
 *   · `migration-incomplete` / `migration-verify-failed` → false；
 *   · `migrated` → false（已迁移不是「初始化」场景）。
 *
 * **为什么把 unknown 当 fresh 是老用户数据丢失的第一现场**：`unknown` 意味着「我们不知道这台机器上
 * 有没有旧数据」，而建空库的前提恰好是「确认没有」。一旦把「不知道」当成「没有」，界面会立刻出现
 * 一个看起来完全正常、可以开始聊天的空库，旧库还在盘上但再也没有任何代码路径会去看它 ——
 * 用户看到的是「记录全没了」，支持拿到的日志是「初始化成功」。所以这里的判断顺序刻意是
 * 「先证明不是 fresh，才允许建库」，而不是「没探到就重建」。
 *
 * 不只看布尔值：历史调用方伪造的决策对象可能只塞了 `state`/`action`（`tests/unit/w5-boot-migration.test.mjs`
 * 的「双保险」用例就是这样），这种对象没有 `bootState`，此时退回严格的老口径（要求 `state` 恰是
 * `fresh-install` 且布尔为 true），绝不因为字段缺失而放宽。真实判定（`decideBoot`）永远带 `bootState`。
 */
export const mayInitializeEmptyDatabase = (decision: LaunchDecision): boolean => {
  if (decision.bootState !== undefined) {
    return (
      decision.bootState === 'confirmed-fresh' &&
      BOOT_STATE_POLICY[decision.bootState].mayInitializeEmptyDatabase === true &&
      decision.state === 'fresh-install' &&
      decision.mayInitializeEmptyDatabase === true
    )
  }
  return decision.state === 'fresh-install' && decision.mayInitializeEmptyDatabase === true
}

/**
 * 判定 → 走向（规范来源是 `BOOT_STATE_POLICY` 每行的 `continuation`）。
 * `confirmed-fresh` / `legacy-readable` / `migrated` → 继续启动；
 * `legacy-unreadable` / `unknown` / `migration-incomplete` / `migration-verify-failed` → 恢复入口。
 *
 * 迁移两态也走恢复入口：`migration-incomplete` 要「续作」、`migration-verify-failed` 要
 * 「保留旧库与保护点、禁止切换」，两者都必须先由用户/恢复入口接手，不能直接渲染应用。
 */
export const bootContinuation = (decision: LaunchDecision): BootContinuation => {
  if (decision.bootState !== undefined) {
    return bootContinuationOf(decision.bootState)
  }
  // 老对象（无 bootState）的兜底：口径与六态矩阵逐条一致，见 BOOT_STATE_POLICY。
  if (decision.action === 'refuse') {
    return 'recovery'
  }
  if (READ_ONLY_STATES.includes(decision.state)) {
    return 'recovery'
  }
  return 'app'
}
