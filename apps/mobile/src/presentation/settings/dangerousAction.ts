/**
 * 危险动作的**二次确认门**（重置 Key / 恢复默认设置）。
 *
 * 为什么把确认做成状态机而不是一个 `confirm()`：危险动作出事的形态几乎都是「少了一步」——
 * 少一次点击、少一个勾选、弹窗被遮罩点掉、确认按钮在没弹窗前就可用。所以这里把口径写成三条
 * 机械条件，任何一条不满足就返回带原因的拒绝（而不是「返回 false 让调用方自己想文案」）：
 *
 *   G1 **先发起**：`armed` 必须等于本次确认的动作 id。没有发起就没有弹窗，也就不可能确认；
 *   G2 **显式承认不可撤销**：`acknowledged === true`。不勾选不算「默认同意」；
 *   G3 **有真实现才允许执行**：`availability === 'wired'`。确认门齐了但动作本身本版不支持时，
 *      返回 `unsupported` 与原因 key —— 「弹窗能点、点了什么也不发生」是最坏的一种。
 *
 * 另外：确认文案本身也必须写明「不可撤销」（`settings.danger.*.body` + `settings.danger.irreversible`），
 * 这一条在单测里逐条核对文案片段，而不是靠代码注释承诺。
 *
 * 本文件纯函数、无时钟、无随机：状态由事件携带，可 node:test 逐条断言。
 */

export const DANGEROUS_ACTION_IDS = [
  'resetKey',
  'resetPreferences',
] as const
export type DangerousActionId = (typeof DANGEROUS_ACTION_IDS)[number]

/**
 * 动作的可用性。`unsupported` = 本版不做（带原因），`wired` = 有真实实现。
 * 这一层只关心「确认门」，执行本身由屏幕把 `ok` 的结果交给端口。
 */
export type DangerousAvailability = 'wired' | 'unsupported'

export interface DangerousActionSpec {
  readonly id: DangerousActionId
  readonly labelKey: string
  readonly titleKey: string
  readonly bodyKey: string
  /** 字面量 true：构造不出「可以撤销」的危险动作 */
  readonly irreversible: true
  readonly availability: DangerousAvailability
  /** `unsupported` 时的原因 key（必须非空，否则等于「坏了但不说为什么」） */
  readonly unavailableReasonKey: string | null
}

export const DANGEROUS_ACTIONS: readonly DangerousActionSpec[] = Object.freeze([
  {
    id: 'resetKey',
    labelKey: 'settings.danger.resetKey.label',
    titleKey: 'settings.danger.resetKey.title',
    bodyKey: 'settings.danger.resetKey.body',
    irreversible: true,
    availability: 'unsupported',
    unavailableReasonKey: 'settings.reason.modelsNotWired',
  },
  {
    // 唯一**真有实现**的危险动作：本机偏好写回出厂值（`settingsViewModel` 的 reset 事件）。
    id: 'resetPreferences',
    labelKey: 'settings.danger.resetPreferences.label',
    titleKey: 'settings.danger.resetPreferences.title',
    bodyKey: 'settings.danger.resetPreferences.body',
    irreversible: true,
    availability: 'wired',
    unavailableReasonKey: null,
  },
])

export const isDangerousActionId = (id: unknown): id is DangerousActionId =>
  DANGEROUS_ACTION_IDS.some((known) => known === id)

export const dangerousActionSpec = (id: DangerousActionId): DangerousActionSpec => {
  const found = DANGEROUS_ACTIONS.find((spec) => spec.id === id)
  if (!found) {
    // 类型上到不了；真到了说明常量表被改坏了，直接抛比静默返回 undefined 好定位
    throw new Error(`unknown dangerous action: ${String(id)}`)
  }
  return found
}

export interface DangerGateState {
  readonly armed: DangerousActionId | null
  readonly acknowledged: boolean
}

export const createDangerGate = (): DangerGateState => ({ armed: null, acknowledged: false })

/** G1：发起（同时把「已承认」清回 false —— 上一次的勾选不能替这一次作证）。 */
export const armDangerousAction = (state: DangerGateState, id: DangerousActionId): DangerGateState =>
  isDangerousActionId(id) ? { ...state, armed: id, acknowledged: false } : state

/** G2：勾选 / 取消勾选「我已了解不可撤销」。未发起时勾选不生效（不留悬空确认）。 */
export const setIrreversibleAcknowledged = (state: DangerGateState, acknowledged: boolean): DangerGateState =>
  state.armed === null ? state : { ...state, acknowledged }

/** 取消：整个门回到初始态（弹窗关闭 = 什么都没发生过）。 */
export const cancelDangerousAction = (): DangerGateState => createDangerGate()

export type DangerDecisionCode = 'not-armed' | 'ack-required' | 'unsupported'

export type DangerDecision =
  | { readonly ok: true; readonly id: DangerousActionId; readonly spec: DangerousActionSpec }
  | { readonly ok: false; readonly code: DangerDecisionCode; readonly detailKey: string }

const REJECTED_KEYS: Readonly<Record<DangerDecisionCode, string>> = Object.freeze({
  'not-armed': 'settings.danger.rejected.notArmed',
  'ack-required': 'settings.danger.rejected.ackRequired',
  unsupported: 'settings.danger.unavailableHint',
})

const reject = (code: DangerDecisionCode): DangerDecision => ({
  ok: false,
  code,
  detailKey: REJECTED_KEYS[code],
})

/**
 * 确认执行。三条门依次过：先发起 → 已承认不可撤销 → 有真实现。
 * 顺序有意义：`not-armed` 优先于 `ack-required`，否则「没弹窗却报『你没勾选』」会误导用户。
 */
export const confirmDangerousAction = (state: DangerGateState, id: DangerousActionId): DangerDecision => {
  if (state.armed !== id) {
    return reject('not-armed')
  }
  if (state.acknowledged !== true) {
    return reject('ack-required')
  }
  if (!isDangerousActionId(id)) {
    return reject('unsupported')
  }
  const spec = dangerousActionSpec(id)
  if (spec.availability !== 'wired') {
    return reject('unsupported')
  }
  return { ok: true, id, spec }
}

export interface DangerDialogView {
  readonly visible: boolean
  readonly id: DangerousActionId | null
  readonly titleKey: string
  readonly bodyKey: string
  /** 每次都要显示的一句「不可撤销」 */
  readonly irreversibleKey: string
  readonly acknowledgeLabelKey: string
  readonly confirmLabelKey: string
  readonly cancelLabelKey: string
  readonly acknowledged: boolean
  /** 勾选后才点亮；未勾选时按钮 disabled（但原因写在弹窗正文里） */
  readonly confirmEnabled: boolean
  /** 本版不支持时，弹窗里要写清原因（不许只把按钮变灰） */
  readonly unavailableReasonKey: string | null
}

/** 弹窗视图。`visible` 只看有没有发起 —— 弹窗不因「勾选」而出现或消失。 */
export const selectDangerDialog = (state: DangerGateState): DangerDialogView => {
  if (!isDangerousActionId(state.armed)) {
    return {
      visible: false,
      id: null,
      titleKey: '',
      bodyKey: '',
      irreversibleKey: 'settings.danger.irreversible',
      acknowledgeLabelKey: 'settings.danger.acknowledge',
      confirmLabelKey: 'settings.danger.confirm',
      cancelLabelKey: 'settings.danger.cancel',
      acknowledged: false,
      confirmEnabled: false,
      unavailableReasonKey: null,
    }
  }
  const spec = dangerousActionSpec(state.armed)
  return {
    visible: true,
    id: spec.id,
    titleKey: spec.titleKey,
    bodyKey: spec.bodyKey,
    irreversibleKey: 'settings.danger.irreversible',
    acknowledgeLabelKey: 'settings.danger.acknowledge',
    confirmLabelKey: 'settings.danger.confirm',
    cancelLabelKey: 'settings.danger.cancel',
    acknowledged: state.acknowledged,
    confirmEnabled: state.acknowledged && spec.availability === 'wired',
    unavailableReasonKey: spec.availability === 'wired' ? null : spec.unavailableReasonKey,
  }
}
