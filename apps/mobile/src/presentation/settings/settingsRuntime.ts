/**
 * W15-05 子项 B：移动端设置屏 Runtime 适配器（`settingsRuntime.ts`）。
 *
 * 职责：
 *   1. `extractSettingsPortsFromContainer(container)`：从壳容器（`useShellRuntime().container`，鸭子类型接口，
 *      不强耦合 `composeRoot` 的具体实例）提取 `SettingsBlocksPorts`（即 `SettingsPorts`）：
 *      - `container === null`（或 undefined）时返回 `{}`（4 已接 + 9 明确不支持）；
 *      - `container.features` 存在时，自动把 `models`、`accounts`、`wallet`、`purchases`、`updates`、
 *        `feedback`、`history`、`sessions`、`ids` 映射进 `SettingsPorts`，让已接通的区块在
 *        `resolveSettingsBlocks(ports)` 下自动变绿（`wired: true`）。
 *   2. 危险操作（重置 Key、恢复默认设置）在三道门（G1 先发起 → G2 显式勾选不可撤销
 *      → G3 对应能力已接通）全部通过后，调用真实执行回调。
 *
 * 本文件纯函数 + 轻量异步协调，零 React / React Native / DOM 依赖，可在 `node:test` 直接断言。
 */
import type { DangerDecision, DangerGateState, DangerousActionId } from './dangerousAction.js'
import { confirmDangerousAction, dangerousActionSpec, isDangerousActionId } from './dangerousAction.js'
import type { SettingsBlockView, SettingsCapability, SettingsPorts } from './settingsBlocks.js'
import { resolveSettingsBlocks } from './settingsBlocks.js'

/** `SettingsBlocksPorts` 与 `SettingsPorts` 同义，保留导出供外部与测试按任务书命名引用。 */
export type SettingsBlocksPorts = SettingsPorts

/**
 * 壳容器的鸭子类型接口（不强耦合 `RootContainer`）：
 * 既支持 `container.features.{models,accounts,wallet,purchases,updates,feedback,history,sessions,ids}`，
 * 也兼容 `container.ports.ids` / `container.adapters.appUpdate` 等装配形态。
 */
export interface ShellContainerLike {
  readonly features?: {
    readonly models?: unknown
    readonly accounts?: unknown
    readonly wallet?: unknown
    readonly purchases?: unknown
    readonly updates?: unknown
    readonly feedback?: unknown
    readonly history?: unknown
    readonly sessions?: unknown
    readonly ids?: unknown
  } | null
  readonly ports?: {
    readonly ids?: unknown
    readonly adapters?: {
      readonly appUpdate?: unknown
    } | null
  } | null
  readonly adapters?: {
    readonly appUpdate?: unknown
  } | null
}

const isPresent = (value: unknown): boolean => value !== undefined && value !== null

const hasSubField = (obj: unknown, key: string): unknown => {
  if (typeof obj !== 'object' || obj === null) {
    return undefined
  }
  return (obj as Record<string, unknown>)[key]
}

/**
 * 从壳容器提取 `SettingsBlocksPorts`。
 *
 * - 当 `container` 为 `null` / `undefined` 或无 `features` 时返回 `{}`（4 已接 + 9 明确不支持）；
 * - 当 `container.features` 存在时，把 `models`、`accounts`、`wallet`、`purchases`、`updates`、
 *   `feedback`、`history`、`sessions`、`ids` 映射到 `SettingsPorts` 的 10 项能力键上。
 */
export const extractSettingsPortsFromContainer = (
  container: ShellContainerLike | null | undefined,
): SettingsBlocksPorts => {
  if (container === null || container === undefined) {
    return {}
  }
  const features = container.features
  if (features === null || features === undefined || typeof features !== 'object') {
    return {}
  }

  const out: Partial<Record<SettingsCapability, unknown>> = {}

  if (isPresent(features.models)) {
    out.models = features.models
  }
  if (isPresent(features.accounts)) {
    out.accounts = features.accounts
  }
  if (isPresent(features.wallet)) {
    out.wallet = features.wallet
  }
  if (isPresent(features.purchases)) {
    out.purchases = features.purchases
  }

  // updates → appUpdate（兼容 container.features.updates 与 container.ports.adapters.appUpdate）
  const appUpdate =
    features.updates ?? container.adapters?.appUpdate ?? container.ports?.adapters?.appUpdate
  if (isPresent(appUpdate)) {
    out.appUpdate = appUpdate
  }

  // feedback → feedbackPreview + feedbackSubmit（若传的是完整 feedback 对象或含 preview/submit 子方法，均识别）
  if (isPresent(features.feedback)) {
    const preview = hasSubField(features.feedback, 'preview') ?? features.feedback
    const submit = hasSubField(features.feedback, 'submit') ?? features.feedback
    if (isPresent(preview)) {
      out.feedbackPreview = preview
    }
    if (isPresent(submit)) {
      out.feedbackSubmit = submit
    }
  }

  // history → historyStore
  if (isPresent(features.history)) {
    out.historyStore = features.history
  }

  // sessions → sessionsStore
  if (isPresent(features.sessions)) {
    out.sessionsStore = features.sessions
  }

  // ids → ids（兼容 container.features.ids、container.ports.ids、或 sessions/messages 携带的 ids）
  const ids =
    features.ids ??
    container.ports?.ids ??
    hasSubField(features.sessions, 'ids')
  if (isPresent(ids)) {
    out.ids = ids
  }

  return Object.freeze(out)
}

/** 快捷辅助：直接从容器解析 13 个设置区块的终态视图。 */
export const resolveSettingsBlocksFromContainer = (
  container: ShellContainerLike | null | undefined,
): readonly SettingsBlockView[] => resolveSettingsBlocks(extractSettingsPortsFromContainer(container))

/**
 * 危险操作的真实执行回调集合。
 * 每个回调对应一个 `DangerousActionId`；只有三道门全部放行后才会被调用。
 */
export interface DangerousActionHandlers {
  readonly resetKey?: () => void | Promise<void>
  readonly resetPreferences?: () => void | Promise<void>
}

export type ExecuteDangerousActionResult =
  | {
      readonly ok: true
      readonly id: DangerousActionId
      readonly executed: true
    }
  | {
      readonly ok: false
      readonly code: 'not-armed' | 'ack-required' | 'unsupported' | 'execution-failed'
      readonly detailKey: string
      readonly errorDetail?: string
    }

const ACTION_REQUIRED_CAPABILITY: Readonly<Record<DangerousActionId, SettingsCapability | null>> = Object.freeze({
  resetKey: 'models',
  resetPreferences: null,
})

/**
 * 判断某个危险动作在当前 `ports` 与 `handlers` 下是否已接通（G3）。
 * - `resetPreferences` 默认由本地偏好 reducer 提供真实现（静态 spec 已是 `wired`）；
 * - `resetKey` 在静态表里是 `unsupported`，只要运行时注入了对应能力端口 + 真实执行回调，即升级为可执行的 `wired`。
 */
export const isDangerousActionWired = (
  id: DangerousActionId,
  ports: SettingsBlocksPorts = {},
  handlers: DangerousActionHandlers = {},
): boolean => {
  if (!isDangerousActionId(id)) return false
  const requiredCap = ACTION_REQUIRED_CAPABILITY[id]
  if (requiredCap === null) {
    return true
  }
  const hasPort = isPresent(ports[requiredCap])
  const hasHandler = typeof handlers[id] === 'function'
  return hasPort && hasHandler
}

/**
 * 执行危险操作（三道门闭环）：
 *   G1 先发起（`gate.armed === id`）
 *   G2 勾选「我已了解此操作不可撤销」（`gate.acknowledged === true`）
 *   G3 能力已接通（**运行时**判据 `isDangerousActionWired`：容器注入了对应端口 + 屏幕给了真实现回调；
 *      静态表里写死 `unsupported` 的动作不再一票否决）
 *
 * 任一道门不过，`handlers` 里的回调保证**零调用**。
 */
export const executeDangerousAction = async (input: {
  readonly gate: DangerGateState
  readonly id: DangerousActionId
  readonly ports?: SettingsBlocksPorts
  readonly handlers: DangerousActionHandlers
}): Promise<ExecuteDangerousActionResult> => {
  const { gate, id, ports = {}, handlers = {} } = input
  if (!isDangerousActionId(id)) {
    return { ok: false, code: 'unsupported', detailKey: 'settings.danger.unavailableHint' }
  }

  // G1 / G2 仍然由 `confirmDangerousAction` 判定（未发起 / 未勾选「不可撤销」）：
  // 这两道门是安全底线，**任何情况下都不放松**，拒绝文案也仍由它给。
  const staticDecision: DangerDecision = confirmDangerousAction(gate, id)
  if (!staticDecision.ok && (staticDecision.code === 'not-armed' || staticDecision.code === 'ack-required')) {
    return {
      ok: false,
      code: staticDecision.code,
      detailKey: staticDecision.detailKey,
    }
  }

  // G3 改成**运行时判据优先**：静态表的 `availability: 'unsupported'` 只是「默认没接」的记录，
  // 不是「这台设备上不能用」。真正的判据是容器是否注入了该动作需要的能力端口
  // （如 `models`）并且屏幕给了真实现回调 ——
  // 否则会出现「区块徽章说已接、按钮说本版不提供」那种自相矛盾。
  if (!isDangerousActionWired(id, ports, handlers)) {
    const spec = dangerousActionSpec(id)
    return {
      ok: false,
      code: 'unsupported',
      detailKey: spec.unavailableReasonKey ?? (staticDecision.ok ? 'settings.danger.unavailableHint' : staticDecision.detailKey),
    }
  }

  const handler = handlers[id]
  if (typeof handler !== 'function') {
    const spec = dangerousActionSpec(id)
    return {
      ok: false,
      code: 'unsupported',
      detailKey: spec.unavailableReasonKey ?? 'settings.danger.unavailableHint',
    }
  }

  try {
    await handler()
    return { ok: true, id, executed: true }
  } catch (error) {
    return {
      ok: false,
      code: 'execution-failed',
      detailKey: 'settings.danger.unavailableHint',
      errorDetail: error instanceof Error ? error.message : String(error),
    }
  }
}
