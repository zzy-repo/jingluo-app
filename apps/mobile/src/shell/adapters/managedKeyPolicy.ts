// 托管 Key（账号下发的 Key）**准入判定**与失败诊断口径。
//
// 为什么单独成文件：判断「这条消息该不该去 /api/v1/keys 领 Key」是纯逻辑，
// 但它嵌在 `productionAssembly.ts` 那个几千行的装配闭包里，任何一条断言都得把
// 整个生产装配（react-native / expo）拉进单测。抽成纯函数后能直接钉死三种来源形态。
//
// 背景（本轮修复的缺陷）：`readModelApiKey()` 曾经被 `resolveModelEndpoint()` **无条件**调用，
// 于是自填 Key 的第三方 / 官方渠道在第一次发送时也会去撞一次 `/api/v1/keys`。
// 那些渠道用自己凭证槽里的 Key，账号的托管 Key 与它们无关 —— 这次请求既是无用流量，
// 也会把「领取失败」的痕迹写进本来正常工作的渠道里，排障时看不出是谁的问题。

/** 模型来源选择（`models.selection.read()` 的产物；`null` = 没选来源） */
export type ModelSourceSelection = { readonly sourceId: string } | null

/** 来源目录事实（`models.catalog.get()` 的产物；查不到时是 `null`） */
export type ModelSourceFacts = { readonly locked: boolean } | null | undefined

/**
 * 这条来源是不是**托管来源**（Key 只能由账号服务下发）。
 *
 * 三种形态，只有前两种算：
 *   · 没选来源（`selection === null`）→ **算**。此时 `resolveModelEndpoint()` 回落到
 *     `input.baseUrl` 的内置网关，那就是托管服务本身；托管 Key 是它唯一的凭证，
 *     不给领取就等于新装机用户没有 Key。
 *   · 目录明确写了 `locked === true`（builtin / ours）→ **算**。
 *   · 其余（自填地址 + 自填 Key）→ **不算**，只许读自己的凭证槽。
 *
 * 目录查不到（`null` / `undefined`）一律**不算**：fail-closed，宁可让界面提示「没有 Key」，
 * 也不替一个身份不明的来源去领别人的 Key。
 */
export const isManagedModelSource = (
  selection: ModelSourceSelection,
  facts: ModelSourceFacts,
): boolean => {
  if (selection === null) {
    return true
  }
  return facts?.locked === true
}

/** 日志前缀：grep `[managed-key]` 能看到全部领取动作与失败原因 */
export const MANAGED_KEY_DIAG_PREFIX = '[managed-key]'

/** 领取链路上的三个阶段（失败时用来定位是哪一步断的） */
export type ManagedKeyPhase = 'fetch' | 'claim' | 'persist'

/**
 * 失败诊断的一行文本。
 *
 * **只允许**放错误分类（`kind`）与 HTTP 状态码 —— 这两个都是枚举 / 数字，
 * 不可能带出 Key、token 或服务端原文。`error.message` 刻意不透出：
 * 网关的 `message` 里可能夹着服务端回显内容，而这条日志会进 logcat。
 */
export const managedKeyFailureNote = (
  phase: ManagedKeyPhase,
  kind: string,
  status: number | null,
): string =>
  `${MANAGED_KEY_DIAG_PREFIX} ${phase} 失败 kind=${kind}${status === null ? '' : ` status=${status}`}`
