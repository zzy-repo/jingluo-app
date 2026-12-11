/**
 * SR（vLLM Semantic Router）增量续接 SDK 的类型面。
 *
 * 只有**协议本身**的东西放这里：Requests 形状、语义指纹、续接点、以及宿主要交给 SDK 的三样
 * 输入（当前分支、完整请求上下文、回复落盘结果）。这里不认识鲸落的 Message / Session，
 * SDK 也就不会偷偷读第二份会话真源 —— 完整历史始终由宿主提供，SDK 只做「这一轮该发什么」。
 */

/** Responses 文本输入项。SR 的增量续接只对文本做过验收，多模态项由宿主原样透传。 */
export type ResponsesMessageItem = {
  readonly role: 'user' | 'assistant' | 'system' | 'developer'
  readonly content: string
}

/**
 * 输入项既可能是规整的文本消息，也可能是宿主已经拼好的多模态块（图片 / 文件 / 工具结果）。
 * 后者 SDK 不解释、不改写、不裁剪 —— 只在「首轮全量」和「重建」时整份带过去。
 */
export type ResponsesInputItem = ResponsesMessageItem | Readonly<Record<string, unknown>>

/** 工具声明：参与语义指纹，形状由宿主决定。 */
export type ResponsesTool = Readonly<Record<string, unknown>>

/**
 * 工具选择：OpenAI Responses 的标准 `tool_choice`。
 *
 * 鲸落只用到两档：内置渠道由网关注入工具定义，宿主只说「允许工具」（`auto`）或
 * 「这一轮不要工具」（`none`）。`required` 与指定函数保留在类型里，是为了让宿主
 * 拿到标准形状时不用另起一套类型；SDK 不解释它的语义，只把它当作语义指纹的一部分。
 */
export type ResponsesToolChoice =
  | 'none'
  | 'auto'
  | 'required'
  | { readonly type: 'function'; readonly name: string }

/**
 * 一轮 Responses 请求。
 *
 * `stream` 恒为 true：鲸落整条链路只消费流式事件，非流式的 Responses 响应没有接入价值。
 * `previous_response_id` 由 SDK 填，宿主不要自己塞 —— 否则续接点会绕过校验。
 */
export type ResponsesRequest = {
  readonly model: string
  readonly input: readonly ResponsesInputItem[]
  readonly instructions?: string
  readonly tools?: readonly ResponsesTool[]
  readonly tool_choice?: ResponsesToolChoice
  readonly temperature?: number
  readonly reasoning?:
    | { readonly enabled: boolean; readonly effort?: never; readonly summary?: never }
    | { readonly effort: 'none' | 'medium' | 'high'; readonly summary?: 'auto'; readonly enabled?: never }
  readonly store?: boolean
  /** 鲸落只消费流式；`ResponsesGateway` 默认填 true。 */
  readonly stream?: boolean
  readonly previous_response_id?: string
}

/** 续接关键字的四个维度：按账号、端点、会话、分支隔离。任一不同就是另一条链。 */
export type ContinuationKey = {
  readonly accountId: string
  readonly endpointId: string
  readonly sessionId: string
  readonly branchId: string
}

/**
 * 宿主对本轮的定性。
 *
 * 这不是「用户点了什么按钮」的直译，而是**历史是否还连续**的判断：
 * 编辑会改写历史、重生成会另起一条回答版本、切分支换的是另一个父链 —— 三者都不能续用旧链。
 */
export type RoundLineage = 'continue' | 'edit' | 'regenerate' | 'branch-switch'

/** 参与语义指纹的字段：这些一变，服务端侧的历史语义就不再等价。 */
export type RequestSemantics = {
  readonly model: string
  readonly instructions?: string
  readonly tools?: readonly ResponsesTool[]
}

/** 宿主交来的一轮请求。 */
export type RoundRequest = {
  readonly key: ContinuationKey
  /** 完整请求上下文（全量）。首轮和任何一次重建都发它。 */
  readonly full: ResponsesRequest
  /** 本轮新增输入（增量时只发这几项）。必须是 `full.input` 的后缀。 */
  readonly delta: readonly ResponsesInputItem[]
  readonly semantics: RequestSemantics
  readonly lineage: RoundLineage
  /** 当前时间，测试可注入。 */
  readonly now?: number
  /** 客户端逻辑上下文版本号（透传 `X-Jingluo-Context-Version`，辅助 6h 续接防错乱）。 */
  readonly contextVersion?: string | number
  /** 单轮请求的幂等键（透传 `Idempotency-Key`）。 */
  readonly idempotencyKey?: string
}

/**
 * `prepare` 的结论。
 *
 * `reason` 不是给人看的报错，而是**证据**：验收时要能说清这一轮为什么是全量还是增量。
 */
export type PreparedReason =
  | 'disabled'
  | 'no-point'
  | 'lineage-changed'
  | 'semantics-changed'
  | 'history-mismatch'
  | 'empty-delta'
  | 'continue'
  | 'recovered'

export type PreparedRound = {
  readonly mode: 'full' | 'incremental'
  readonly body: ResponsesRequest
  /** 本轮凭据，`commit` / `recoverAfterInvalid` 都靠它找上下文。 */
  readonly handle: string
  readonly reason: PreparedReason
}

/** 续接点：一条链上一次成功的落点。只存内存。 */
export type ContinuationPoint = {
  readonly responseId: string
  readonly semanticsHash: string
  /** 本轮结束后的**完整历史**指纹；下一轮的历史部分必须与它逐字相等。 */
  readonly nextInputHash: string
  /** 本轮发出去的完整输入项数（诊断用）。 */
  readonly fullInputLength: number
  readonly committedAt: number
}

/**
 * `commit` 的输入。
 *
 * 四个条件缺一不可：终态 done、已落盘、有 response id、有结束后的完整历史。
 * 宿主拿不到落盘结论时（例如检查点写入成功但权威落盘失败）必须传 `persisted: false`。
 */
export type CommitInput = {
  readonly handle: string
  readonly responseId?: string
  readonly persisted: boolean
  readonly status: 'done' | 'stopped' | 'error'
  /** 本轮结束后的完整历史（含本轮提问与本轮回复），用于下一轮前缀校验。 */
  readonly nextInput?: readonly ResponsesInputItem[]
  readonly now?: number
}

export type CommitRejection =
  | 'unknown-handle'
  | 'not-done'
  | 'not-persisted'
  | 'no-response-id'
  | 'no-next-input'
  /*
   * 下面三个只可能由 `commitPending`（延后提交）返回，正常路径不会出现：
   *   `unknown-pending` 句柄不是本实例签发的（伪造 / 跨实例 / 已 reset）；
   *   `spent-pending`   句柄已经用过（一次性，重复兑现一律拒绝）；
   *   `stale-pending`   同一条链上已经有更晚的轮次开跑/提交，这一轮的续接点已经是旧点。
   */
  | 'unknown-pending'
  | 'spent-pending'
  | 'stale-pending'

export type CommitOutcome =
  | { readonly committed: true; readonly responseId: string }
  | { readonly committed: false; readonly reason: CommitRejection }

/**
 * `sendRound({ deferCommit: true })` 交回的一次性句柄。
 *
 * 不透明：只有 `ResponsesGateway` 签发的这个对象能被 `commitPending` 接受 ——
 * 记录存在网关实例自己的表里，`id` 里带实例级盐。所以它既**不可伪造**（自造 id 命中不了表）、
 * 也**不可搬运**（换个网关实例就查不到），且**只能用一次**（兑现后即作废）。
 *
 * 它还**绑定了出这条句柄的那一轮**：提交时用的是那一轮的 handle / responseId / nextInput，
 * 调用方不能改写成别的轮次或别的会话。
 */
export type PendingCommit = {
  readonly id: string
}

export type SdkConfig = {
  /**
   * 默认关闭。只有显式配了 SR 端点且确认支持 Responses 的部署才打开 ——
   * 关着的时候每一轮都走全量，等于完全退回旧路径。
   */
  readonly enabled: boolean
}
