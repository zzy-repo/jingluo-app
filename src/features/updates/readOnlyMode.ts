/**
 * F14 更新：**强制更新命中后的只读模式**（领域入口，不写 UI）。
 *
 * 什么时候进：`startupGate.decideGate` 给出 `tier: 'forced'` 之后。
 * 进来以后能做什么、不能做什么，**用白名单写死**（不是黑名单）：
 *
 *   允许（读与自救）：`read-session`（读会话）、`export`（导出/备份）、`open-settings`（打开设置）；
 *   禁止：`send-message`（发送新消息）、`paid-action`（新的付费动作）；
 *   名单外的任何动作：**一律禁止**。新加一个动作必须显式登记到允许名单里并补测，
 *   而不是「忘了写黑名单」就等于放行。
 *
 * 为什么只读也要允许导出：强制更新拦的是「继续用旧版产生新数据」，
 * 不是「把已有数据带走」—— 把导出也禁掉，用户唯一的出路就变成强杀进程或卸载。
 *
 * 本文件是纯函数 + 纯数据：产出 `ReadOnlyModeState` 这个可序列化对象，Shell 直接读它
 * （`toShellSnapshot` 给出更窄的只读投影），不 import 任何 UI / 存储 / 平台库。
 */
import type { GateDecision } from './startupGate.js'

export type ReadOnlyReason = 'forced-update'

/** 只读模式状态：**可序列化**（Shell 读它决定禁用哪些按钮；不落库，重启要重新判一次）。 */
export type ReadOnlyModeState = {
  readonly active: boolean
  readonly reason: ReadOnlyReason | null
  /** 进入只读的时刻；未进入为 `null` */
  readonly enteredAt: number | null
  /** 触发强制更新的版本号（展示用「请升级到 x」）；未知为 `null` */
  readonly requiredVersionCode: number | null
}

export const inactiveReadOnlyMode: ReadOnlyModeState = Object.freeze({
  active: false,
  reason: null,
  enteredAt: null,
  requiredVersionCode: null,
})

/** 只读模式下**允许**的动作（白名单）。 */
export const READ_ONLY_ALLOWED_ACTIONS = ['read-session', 'export', 'open-settings'] as const

/** 只读模式下**明令禁止**的动作（不在两个名单里的动作同样默认禁止，见 `allowsAction`）。 */
export const READ_ONLY_FORBIDDEN_ACTIONS = ['send-message', 'paid-action'] as const

/**
 * 动作名。已知动作见上面两个常量；**名单外的动作同样允许传入**（字符串），一律按禁止处理 ——
 * 所以这里不写成三个字面量的并集：写成并集的话，新动作会在编译期就被挡住，而那正是
 * 「忘了登记就等于放行」的另一面，我们宁可在运行期 fail-closed 并留下可读原因。
 */
export type ShellAction = string

/**
 * 进入只读模式。
 *
 * 只在 `tier === 'forced'` 时生效；`soft` / `none` 传进来返回「未激活」——
 * 这一条让「误把 soft 当成 forced」在领域层就写不出锁死效果。
 */
export const enterReadOnlyMode = (input: {
  gate: GateDecision
  now: number
  /** 覆盖版本号来源（缺省取 `gate.release?.versionCode`） */
  requiredVersionCode?: number | null
}): ReadOnlyModeState => {
  if (input.gate.tier !== 'forced') {
    return inactiveReadOnlyMode
  }
  const fromGate =
    typeof input.gate.requiredVersionCode === 'number' && Number.isFinite(input.gate.requiredVersionCode)
      ? input.gate.requiredVersionCode
      : input.gate.release?.versionCode
  const required =
    typeof input.requiredVersionCode === 'number' && Number.isFinite(input.requiredVersionCode)
      ? input.requiredVersionCode
      : typeof fromGate === 'number' && Number.isFinite(fromGate)
        ? fromGate
        : null
  return Object.freeze({
    active: true,
    reason: 'forced-update' as const,
    enteredAt: Number.isFinite(input.now) ? input.now : null,
    requiredVersionCode: required,
  })
}

/** 退出只读模式（装好新版 / 用户手动放行）。只影响内存状态，不落库。 */
export const exitReadOnlyMode = (): ReadOnlyModeState => inactiveReadOnlyMode

const allowed = new Set<string>(READ_ONLY_ALLOWED_ACTIONS)

/** 这个动作现在能不能做。未进入只读 → 一切照常（返回 `true`）。 */
export const allowsAction = (state: ReadOnlyModeState, action: ShellAction): boolean => {
  if (!state.active) {
    return true
  }
  return allowed.has(action)
}

export type ActionGuard =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: 'read-only'; readonly detail: string }

/**
 * 动作守卫：只读模式下**允许**的动作原样放行，其余一律拒绝并给出可读原因。
 * 调用点写成 `const guard = guardAction(state, 'send-message'); if (!guard.ok) return …`。
 */
export const guardAction = (state: ReadOnlyModeState, action: ShellAction): ActionGuard => {
  if (allowsAction(state, action)) {
    return { ok: true }
  }
  return {
    ok: false,
    reason: 'read-only',
    detail: `强制更新：只读模式下不能执行 ${action}（可读会话 / 导出 / 打开设置）`,
  }
}

/** Shell 侧用的窄投影：只给「要不要锁 + 锁的原因 + 目标版本」，不泄露领域内部字段。 */
export type ShellReadOnlySnapshot = {
  readonly readOnly: boolean
  readonly reason: ReadOnlyReason | null
  readonly requiredVersionCode: number | null
}

export const toShellSnapshot = (state: ReadOnlyModeState): ShellReadOnlySnapshot => ({
  readOnly: state.active,
  reason: state.reason,
  requiredVersionCode: state.requiredVersionCode,
})

/** 便捷入口：闸门判定 → 只读状态（`forced` 之外一律未激活）。 */
export const readOnlyModeForGate = (gate: GateDecision, now: number): ReadOnlyModeState =>
  enterReadOnlyMode({ gate, now })
