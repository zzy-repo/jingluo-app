/**
 * P0-06（fix-D）：启动迁移状态机的**六态**词汇、决策矩阵与旧库探测口径。
 *
 * 为什么要在 F15 四态之外再立一套：四态（`fresh-install` / `legacy-data-found` /
 * `state-unknown` / `migration-failed`）把两件处置代价差一个数量级的事压进了同一个名字：
 *   · `state-unknown` 既是「journal 坏了」也是「旧库根本没探到」，而只有后者会被误判成首次安装；
 *   · `migration-failed` 既是「上次没写完、可以从 journal 续作」也是「校验没过、绝不许切换」。
 * 于是「无法确认」和「确认没有」在代码里长得一模一样 —— 这就是老用户数据被一个空库顶掉的那条路。
 *
 * 本文件的六态是**规范判定**（`LaunchDecision.bootState`）；四态是它的历史投影
 * （`LaunchDecision.state`，由 {@link legacyStateOf} 逐态映射），保留只为不打断 Phase 5 之前
 * 已经在读 `decision.state` 的老调用方（`src/main.tsx`、`src/services/chat/db.ts`、
 * `apps/mobile/src/shell/bootstrap.ts`）。**新增代码一律读 `bootState`。**
 *
 * 六态与不变式（`tests/unit/fixD-boot-states.test.mjs` 逐条钉住）：
 *   | 态                        | 含义                                     | 动作       | 允许建空库 |
 *   |---------------------------|------------------------------------------|------------|-----------|
 *   | `confirmed-fresh`         | 旧库确认不存在、无任何迁移痕迹           | initialize | **是**    |
 *   | `legacy-readable`         | 旧库存在且可读                           | migrate    | 否        |
 *   | `legacy-unreadable`       | 旧库存在但打不开 / 版本不认识            | refuse     | 否        |
 *   | `unknown`                 | 探测本身失败 / 未探测 / 事实自相矛盾     | refuse     | 否        |
 *   | `migration-incomplete`    | 上次没写完或明确失败（可按 journal 续作） | resume     | 否        |
 *   | `migration-verify-failed` | 校验没过：保留旧库与保护点，禁止切换     | resume     | 否        |
 * 另加一项稳态 `migrated`（已提交且三方一致），它不属于六态，只是六态之外的正常启动。
 *
 * 三条硬不变式：
 *   1. 只有 `confirmed-fresh` 的 `mayInitializeEmptyDatabase` 是 true（矩阵里也只有这一行为 true）；
 *   2. `unknown` / `legacy-unreadable` / 两条 `migration-*` 一律 false，且**都不得产出「建空库」决策**；
 *   3. 旧库探测「失败」必须落成 `unknown`，绝不能落成 `not-found` —— 后者会一路流向 `confirmed-fresh`。
 */
import { BOOT_STATES, STEADY_BOOT_STATE, type BootState, type BootStateOrSteady } from './bootStateVocab.js'
import { INSTALL_STATES, STEADY_STATE, type LaunchAction } from './types.js'

/**
 * 旧库探测状态（与 `SourceSnapshot.probe`、`apps/mobile/src/shell/adapters/legacyIdbProbe.ts`
 * 的 `LegacyIdbProbeStatus` 是同一套字面量；改这里必须同步改那边，`fixD-boot-states` 用例钉住对齐）。
 *
 * `not-found` 是**正面断言**「旧库确实不存在」，只允许在探测真的成功跑完并列出库清单后给出；
 * `probe-failed` / `not-probed` / `capability-blocked` 都是「说不清」，一律只能流向 `unknown`。
 */
export const LEGACY_PROBE_STATUSES = [
  /** 探测成功：旧库存在且可读（版本与记录数都拿到了）。 */
  'ok',
  /** 探测成功：旧库确实不存在。**只有它**能支撑 `confirmed-fresh`。 */
  'not-found',
  /** 旧库存在，但打开失败 / 被占用 / 结构读不懂。 */
  'unreadable',
  /** 旧库存在，但版本号读不出来（不知道要不要迁、能不能迁）。 */
  'version-unknown',
  /** 当前运行环境根本没有探测能力（Expo 侧尚未接桥）。 */
  'capability-blocked',
  /** 探测动作本身失败（桥超时、桥抛错、返回体不合契约）。 */
  'probe-failed',
  /** 调用方明确表示「没探测过」。 */
  'not-probed',
] as const
export type LegacyProbeStatus = (typeof LEGACY_PROBE_STATUSES)[number]

/* 六态词汇移到叶子文件 `bootStateVocab.ts`（去掉与 types.ts 的互相 import）；这里原样 re-export，对外导出集合不变。 */
export { BOOT_STATES, STEADY_BOOT_STATE, type BootState, type BootStateOrSteady }

/** 每一态的完整决策（矩阵即规范；`launch.ts` 只负责判到哪一行，不再自己拼字段）。 */
export type BootStatePolicy = {
  readonly bootState: BootStateOrSteady
  /** 历史投影：老调用方读的 `decision.state`。 */
  readonly legacyState: (typeof INSTALL_STATES)[number] | typeof STEADY_STATE
  readonly action: LaunchAction
  /** **只有** `confirmed-fresh` 为 true。 */
  readonly mayInitializeEmptyDatabase: boolean
  /** 是否允许把应用切到迁移出来的新库上。校验没过（verify-failed）时必须 false。 */
  readonly maySwitchToTarget: boolean
  /** 是否落只读保护（安全模式）。 */
  readonly readOnly: boolean
  /** 启动走向：`app` = 继续启动；`recovery` = 恢复入口（不渲染应用、不碰数据）。 */
  readonly continuation: 'app' | 'recovery'
  /** 规范出处 / 一句话判据。 */
  readonly spec: string
}

export const BOOT_STATE_POLICY: Readonly<Record<BootStateOrSteady, BootStatePolicy>> = {
  'confirmed-fresh': {
    bootState: 'confirmed-fresh',
    legacyState: 'fresh-install',
    action: 'initialize',
    mayInitializeEmptyDatabase: true,
    maySwitchToTarget: true,
    readOnly: false,
    continuation: 'app',
    spec: '08 §5.2 第 1 步：旧库确认不存在（探测 not-found，或端口根本没提供探测）+ 无任何迁移痕迹 → 唯一允许建空库的态',
  },
  'legacy-readable': {
    bootState: 'legacy-readable',
    legacyState: 'legacy-data-found',
    action: 'migrate',
    mayInitializeEmptyDatabase: false,
    maySwitchToTarget: true,
    readOnly: false,
    continuation: 'app',
    spec: '08 §5.2 第 1 步：旧库存在且可读 → 必须走迁移；即使 0 条记录也不许建空库冒充旧库',
  },
  'legacy-unreadable': {
    bootState: 'legacy-unreadable',
    legacyState: 'state-unknown',
    action: 'refuse',
    mayInitializeEmptyDatabase: false,
    maySwitchToTarget: false,
    readOnly: true,
    continuation: 'recovery',
    spec: '10 §5.8：旧库存在但打不开 / 版本不认识 → 安全模式 + 只读保护，禁止建空库',
  },
  unknown: {
    bootState: 'unknown',
    legacyState: 'state-unknown',
    action: 'refuse',
    mayInitializeEmptyDatabase: false,
    maySwitchToTarget: false,
    readOnly: true,
    continuation: 'recovery',
    spec: '10 §5.8：探测本身失败 / 未探测 / 见证自相矛盾 → 禁止建空库，进安全模式并上报真实原因',
  },
  'migration-incomplete': {
    bootState: 'migration-incomplete',
    legacyState: 'migration-failed',
    action: 'resume',
    mayInitializeEmptyDatabase: false,
    maySwitchToTarget: false,
    readOnly: false,
    continuation: 'recovery',
    spec: '08 §5.2 第 5 步：按 journal 续作（未写完 / 上次失败）—— 可重试，但不许切换、不许清库',
  },
  'migration-verify-failed': {
    bootState: 'migration-verify-failed',
    legacyState: 'migration-failed',
    action: 'resume',
    mayInitializeEmptyDatabase: false,
    maySwitchToTarget: false,
    readOnly: false,
    continuation: 'recovery',
    spec: '08 §5.2 第 5 步：校验没过 → 保留旧库与保护点，禁止切换（不自动重跑，重试是用户的显式动作）',
  },
  migrated: {
    bootState: 'migrated',
    legacyState: 'migrated',
    action: 'open',
    mayInitializeEmptyDatabase: false,
    maySwitchToTarget: true,
    readOnly: false,
    continuation: 'app',
    spec: '稳态（不属于六态）：已提交且 journal / 状态文件 / 存储见证三方一致 → 正常启动',
  },
}

/** 六态 → 历史四态投影。老调用方读 `decision.state` 时走这里，不各自写一份映射。 */
export const legacyStateOf = (bootState: BootStateOrSteady): BootStatePolicy['legacyState'] =>
  BOOT_STATE_POLICY[bootState].legacyState

/** 六态 → 启动走向。`bootContinuation` 的规范来源。 */
export const bootContinuationOf = (bootState: BootStateOrSteady): BootStatePolicy['continuation'] =>
  BOOT_STATE_POLICY[bootState].continuation

/**
 * 探测「说不清」：动作失败 / 根本没探测 / 环境没有探测能力。
 * 这三种都**不许**被读成「没有旧库」——「看不到」不等于「没有」，这是本文件存在的理由。
 */
export const probeIsInconclusive = (status: LegacyProbeStatus | undefined): boolean =>
  status === 'probe-failed' || status === 'not-probed' || status === 'capability-blocked'

/** 探测是否正面断言「旧库确实不存在」（只有它能支撑 `confirmed-fresh`）。 */
export const probeSaysLegacyAbsent = (status: LegacyProbeStatus | undefined): boolean => status === 'not-found'

/** 探测是否正面断言「旧库存在且可读」。 */
export const probeSaysLegacyReadable = (status: LegacyProbeStatus | undefined): boolean => status === 'ok'

/** 探测是否「旧库存在、但读不了 / 版本不认识」。 */
export const probeSaysLegacyPresentButUnusable = (status: LegacyProbeStatus | undefined): boolean =>
  status === 'unreadable' || status === 'version-unknown'
