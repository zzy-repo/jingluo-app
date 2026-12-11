/**
 * 压缩设置的 **View-Model**（C4 / 方案 §5.3、§6.3）：两个开关 + 「这一刻实际会怎么压缩」的判定。
 *
 * 为什么不塞进 `settingsViewModel.ts` 的 `SettingsState`：那份 state 的字段被现有用例逐个核对过
 * （主题 / 流式合并 / 数据保护三段），这一批偏好属于「上下文压缩」域，另外它要跟**模型来源**联判，
 * 混进去会让「改一个开关就影响主题用例」的耦合变成常态。这里独立一份 reducer，屏幕层按需组合。
 *
 * ## 两个开关的语义（如实、不夸大）
 *
 * 1. `enabled`（**会话压缩**）
 *    - 开：较早的轮次冻结成 `CompactionEpoch` 摘要；端口可能是 `backend-service` 或 `direct-model`。
 *    - 关：装配器**不产生任何压缩请求**（`emitCompactionRequest: false`），退回纯
 *      `contextBudget` 冻结窗口裁剪 —— 也就是「只做窗口裁剪，不产生摘要」，较早的轮次被直接裁出上下文。
 * 2. `useCustomModel`（**使用自定义模型压缩**，仅 BYOK 来源可用）
 *    - 官方来源下这个开关**不存在**：写入被 reducer 拒绝（返回原 state），界面文案给出「为什么不可用」，
 *      不是只置灰。
 *    - BYOK 且关闭：按方案 §5.3 注入 `disabled` 端口 —— **不发官方后端**（隐私红线），也不直连，
 *      结果同样是纯窗口裁剪。这条最容易被写成「BYOK 就会传官方后端」，所以判定放在
 *      `resolveCompactionPolicy()` 里，由用例钉住。
 *
 * 纪律：纯函数 + 冻结常量，可 node:test 直接加载。
 */
import { COMPACTION_SETTINGS_COPY } from '../chat/compactionCopy.js'

// 这两个类型曾经在本文件里各抄了一份（`CompactionModelSource` / `CompactionPortKind`），
// 与 C3/C4 的镜像一起漂移过；M0 已把它们收进 `@jingluo/contracts/context`，这里只 import，不再本地定义。
import type { CompactionModelSource, CompactionPortKind } from '@jingluo/contracts/context'

export interface CompactionSettingsState {
  readonly enabled: boolean
  readonly useCustomModel: boolean
  readonly modelSource: CompactionModelSource
}

/** 默认：开（移动端当前完全没有窗口保护，方案 §1.1 的缺口①），官方来源，不自定义 */
export const DEFAULT_COMPACTION_SETTINGS: CompactionSettingsState = Object.freeze({
  enabled: true,
  useCustomModel: false,
  modelSource: 'official',
})

export const createCompactionSettings = (
  overrides: Partial<CompactionSettingsState> = {},
): CompactionSettingsState => ({ ...DEFAULT_COMPACTION_SETTINGS, ...overrides })

export type CompactionSettingsEvent =
  | { readonly type: 'set-enabled'; readonly enabled: boolean }
  | { readonly type: 'set-custom-model'; readonly enabled: boolean }
  | { readonly type: 'set-model-source'; readonly source: CompactionModelSource }

/**
 * 三个事件都是幂等的纯替换；唯一的「拒绝」分支是官方来源下写 `useCustomModel` ——
 * 那条值不生效（`resolveCompactionPolicy` 也不会读它），存下来只会让界面显示一个假的「已开启」。
 */
export const reduceCompactionSettings = (
  state: CompactionSettingsState,
  event: CompactionSettingsEvent,
): CompactionSettingsState => {
  switch (event.type) {
    case 'set-enabled':
      return { ...state, enabled: event.enabled }
    case 'set-custom-model':
      return state.modelSource === 'byok' ? { ...state, useCustomModel: event.enabled } : state
    case 'set-model-source':
      return {
        ...state,
        modelSource: event.source,
        // 切回官方来源时把「自定义模型」清掉，避免下次切回 BYOK 时静默带上一个旧值
        useCustomModel: event.source === 'byok' ? state.useCustomModel : false,
      }
  }
}

/** 「这一刻装配器实际要怎么压缩」——**装配层只读它，不再自己判断开关** */
export interface CompactionRuntimePolicy {
  /** `epoch` = 会挂摘要纪元；`window-only` = 只做 `contextBudget` 窗口裁剪，不产生摘要 */
  readonly mode: 'epoch' | 'window-only'
  /** 装配器是否允许产生压缩请求；false 时 `planEpochRequest()` 返回 null */
  readonly emitCompactionRequest: boolean
  /** 退化 / 停用时的裁剪来源（永远是现有 `contextBudget.ts`，不新增第二套裁剪） */
  readonly windowSource: 'contextBudget'
  /** 要注入的端口：`disabled` = 什么都不发 */
  readonly port: CompactionPortKind
  /** 弹给用户看的一句原因（用于「为什么现在没有摘要」） */
  readonly reason: 'enabled' | 'switch-off' | 'byok-without-custom-model'
}

export const resolveCompactionPolicy = (state: CompactionSettingsState): CompactionRuntimePolicy => {
  if (!state.enabled) {
    return {
      mode: 'window-only',
      emitCompactionRequest: false,
      windowSource: 'contextBudget',
      port: 'disabled',
      reason: 'switch-off',
    }
  }
  if (state.modelSource === 'byok' && !state.useCustomModel) {
    // 方案 §5.3(2)：BYOK 默认不发鲸落后端；关闭「自定义模型压缩」→ disabled 端口
    return {
      mode: 'window-only',
      emitCompactionRequest: false,
      windowSource: 'contextBudget',
      port: 'disabled',
      reason: 'byok-without-custom-model',
    }
  }
  return {
    mode: 'epoch',
    emitCompactionRequest: true,
    windowSource: 'contextBudget',
    port: state.modelSource === 'byok' ? 'direct-model' : 'backend-service',
    reason: 'enabled',
  }
}

/** 装配器侧的**唯一**发请求入口：策略说不发，这里就是 null（用例据此断言「0 次 Epoch 请求」） */
export interface EpochRequestPlan {
  readonly kind: 'epoch-request'
  readonly idempotencyKey: string
  readonly port: CompactionPortKind
}

export const planEpochRequest = (
  policy: CompactionRuntimePolicy,
  input: { readonly idempotencyKey: string },
): EpochRequestPlan | null => {
  if (!policy.emitCompactionRequest || policy.port === 'disabled') {
    return null
  }
  return { kind: 'epoch-request', idempotencyKey: input.idempotencyKey, port: policy.port }
}

export interface CompactionSwitchView {
  readonly id: 'enabled' | 'customModel'
  readonly label: string
  readonly description: string
  readonly value: boolean
  readonly disabled: boolean
  /** 置灰时必须给出原因（`null` = 可用） */
  readonly disabledReason: string | null
}

export interface CompactionSettingsView {
  readonly switches: readonly CompactionSwitchView[]
  readonly policy: CompactionRuntimePolicy
}

export const selectCompactionSettingsView = (
  state: CompactionSettingsState,
): CompactionSettingsView => {
  const customModelAvailable = state.modelSource === 'byok'
  const policy = resolveCompactionPolicy(state)
  return {
    switches: [
      {
        id: 'enabled',
        label: COMPACTION_SETTINGS_COPY.enabled.label,
        description: state.enabled
          ? COMPACTION_SETTINGS_COPY.enabled.descriptionOn
          : COMPACTION_SETTINGS_COPY.enabled.descriptionOff,
        value: state.enabled,
        disabled: false,
        disabledReason: null,
      },
      {
        id: 'customModel',
        label: COMPACTION_SETTINGS_COPY.customModel.label,
        description: customModelAvailable
          ? state.useCustomModel
            ? COMPACTION_SETTINGS_COPY.customModel.descriptionOn
            : COMPACTION_SETTINGS_COPY.customModel.descriptionOff
          : COMPACTION_SETTINGS_COPY.customModel.unavailable,
        value: customModelAvailable ? state.useCustomModel : false,
        disabled: !customModelAvailable,
        disabledReason: customModelAvailable ? null : COMPACTION_SETTINGS_COPY.customModel.unavailable,
      },
    ],
    policy,
  }
}
