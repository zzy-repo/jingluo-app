/** 热态增量同步（Delta Sync）核心类型。纯类型，无运行期依赖。 */

export type ContextSyncProtocol = 'chat' | 'messages'

export interface ContextSyncRef {
  readonly scopeId: string
  readonly sessionId: string
}

export interface ContextSyncPrepareInput extends ContextSyncRef {
  /** 目标端点 origin+path；换端点即换游标 */
  readonly endpointKey: string
  readonly protocol: ContextSyncProtocol
  /** BYOK / 非官方托管端点 → true：恒 mode='off'，不加任何 X-Context-* 头 */
  readonly byok: boolean
  /** App 已装配好的完整请求体对象（含 model/messages/system/stream/thinking/tools…），不要原地修改它 */
  readonly payload: Readonly<Record<string, unknown>>
}

export type ContextSyncReason =
  | 'ok'
  | 'no-cursor'
  | 'expired'
  | 'unsettled'
  | 'prefix-changed'
  | 'byok'
  | 'endpoint-changed'
  | 'no-session'
  | 'bad-payload'

export interface ContextSyncPrepared {
  /** off = 不参与（byok / 无 sessionId / 载荷不合规）；不加任何 X-Context-* 头 */
  readonly mode: 'full' | 'delta' | 'off'
  /** 实际要发的对象（delta 时已裁剪） */
  readonly body: Record<string, unknown>
  /** 原始完整对象（409 重发用） */
  readonly fullBody: Record<string, unknown>
  /** 需追加的 X-Context-* / X-Session-Id 头 */
  readonly headers: Readonly<Record<string, string>>
  /** delta：JSON.stringify(full).length - JSON.stringify(body).length；其余 0 */
  readonly savedBytes: number
  readonly reason: ContextSyncReason
}

export interface ContextSyncTracker {
  prepare(input: ContextSyncPrepareInput): ContextSyncPrepared
  /** 仅 HTTP 200 时调用：记 pending {stateId, seq}，此刻不提交 */
  observeResponse(ref: ContextSyncRef, headers: { get(name: string): string | null }): void
  /** 流「正常收尾」后调用：把 pending 提交为游标 */
  commit(ref: ContextSyncRef, input: { assistantText: string }): void
  /** 用户停止 / 出错 / 重新生成：丢游标，下轮走 full */
  invalidate(ref: ContextSyncRef): void
  /** 收到 409：等价 invalidate，另计数供诊断 */
  resync(ref: ContextSyncRef): void
  clearScope(scopeId: string): void
  clearAll(): void
  /** 诊断快照，不含任何对话正文 */
  inspect(ref: ContextSyncRef): { stateId: string; seq: number; ageMs: number; resyncCount: number } | null
}

export interface ContextSyncDeps {
  /** 同步 sha256 hex（调用方注入，核心不自己实现哈希） */
  readonly hash: (text: string) => string
  readonly nowMs: () => number
  /** 缺省 CONTEXT_SYNC_CLIENT_TTL_MS */
  readonly ttlMs?: number
}

/** S3 的网络层调用选项（挂在 NetworkCallOptions 上）。tracker 由调用方注入，网络层不持有全局单例。 */
export interface ContextSyncCallOption {
  readonly tracker: ContextSyncTracker
  readonly scopeId: string
  readonly sessionId: string
  /** 调用方已判定该请求发往官方托管网关；false = BYOK，恒不参与 */
  readonly eligible: boolean
}
