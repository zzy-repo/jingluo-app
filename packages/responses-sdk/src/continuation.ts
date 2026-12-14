import { fingerprintOf } from './hash.js'
import type {
  CommitInput,
  CommitOutcome,
  CommitRejection,
  ContinuationKey,
  ContinuationPoint,
  PreparedReason,
  PreparedRound,
  ResponsesInputItem,
  ResponsesRequest,
  RoundRequest,
  SdkConfig,
} from './types.js'

/**
 * 一轮请求的准备态。`commit` / `recoverAfterInvalid` 靠 handle 找回它。
 *
 * 这里刻意**不**存整份会话：只有「这一轮发出去的全量」和「语义指纹」，
 * 所以宿主换掉会话仓储、刷新、甚至换设备，SDK 都不会拿着旧对象去续接。
 */
type PreparedState = {
  readonly key: ContinuationKey
  readonly full: ResponsesRequest
  readonly semanticsHash: string
  /** 本轮是不是真的走了增量（只有增量链才允许失效重建）。 */
  readonly incremental: boolean
  /** 已经为这次 handle 重建过一次；重建只许一次，防止在失效态上打转。 */
  recovered: boolean
}

const scopeOf = (key: ContinuationKey): string =>
  [key.accountId, key.endpointId, key.sessionId, key.branchId]
    .map((part) => encodeURIComponent(part))
    .join('\u0001')

/** 服务端 Redis 增量续接默认 6h TTL，本地持久化恢复默认采用 5.5h 安全有效期。 */
export const DEFAULT_CONTINUATION_MAX_AGE_MS = Math.floor(5.5 * 60 * 60 * 1000)

/**
 * Responses 增量续接 SDK。
 *
 * 职责边界（刻意收窄）：
 * - 只管「这一轮该发全量还是增量」，以及「上一次的落点能不能续」；
 * - 不管 HTTP / SSE / 取消 / 超时 / 错误分类 —— 那些沿用鲸落既有能力；
 * - 不管历史存到哪 —— 本地仓储永远保存完整历史，服务端缓存只是加速。
 *
 * 状态只在内存里。进程重启后所有点消失，下一轮自然回到全量，这比持久化一份
 * 可能已经过期、又无法与本地历史对账的 id 安全。
 */
export class ResponsesContinuationSdk {
  private readonly points = new Map<string, ContinuationPoint>()
  private readonly pendings = new Map<string, PreparedState>()
  private readonly config: SdkConfig
  private sequence = 0

  constructor(config: SdkConfig) {
    this.config = config
  }

  /**
   * 决定这一轮发什么。
   *
   * 判序是刻意的：先排除「根本不该续」的（开关、空增量），再排除「不能续」的
   * （没点、分支变了、语义变了、历史对不上）。任一排除成立都会**顺手删掉旧点**，
   * 这样下一次不会再拿一个已知不可用的 id 去试。
   */
  prepare(round: RoundRequest): PreparedRound {
    this.sequence += 1
    const handle = `sr-${this.sequence.toString(36)}`
    const scope = scopeOf(round.key)
    // Use the effective wire value, not a UI toggle or an optional caller hint.
    const reasoning = round.full.reasoning
    const semanticsHash = fingerprintOf({
      ...round.semantics,
      // 工具档位换了（开/关搜索），服务端能用的工具集就不是同一套：不能续在旧链上。
      tool_choice: round.full.tool_choice ?? null,
      reasoning: {
        effort: reasoning?.effort ?? null,
        summary: reasoning?.summary ?? null,
        ...(reasoning?.enabled === undefined ? {} : { enabled: reasoning.enabled }),
      },
    })

    const full = (reason: PreparedReason): { mode: 'full'; reason: PreparedReason; body: ResponsesRequest } => ({
      mode: 'full',
      reason,
      body: round.full,
    })

    const decided = ((): { mode: 'full' | 'incremental'; reason: PreparedReason; body: ResponsesRequest } => {
      if (!this.config.enabled) {
        return full('disabled')
      }
      if (round.delta.length === 0) {
        return full('empty-delta')
      }
      const point = this.points.get(scope)
      if (point === undefined) {
        return full('no-point')
      }
      if (round.lineage !== 'continue') {
        this.points.delete(scope)
        return full('lineage-changed')
      }
      if (point.semanticsHash !== semanticsHash) {
        this.points.delete(scope)
        return full('semantics-changed')
      }
      if (round.delta.length > round.full.input.length) {
        this.points.delete(scope)
        return full('history-mismatch')
      }
      const historyPart = round.full.input.slice(0, round.full.input.length - round.delta.length)
      if (fingerprintOf(historyPart) !== point.nextInputHash) {
        this.points.delete(scope)
        return full('history-mismatch')
      }
      return {
        mode: 'incremental',
        reason: 'continue',
        // 配置字段照样随请求走（模型、提示词、工具不变才走到这里），只有 input 换成增量。
        body: { ...round.full, input: round.delta, previous_response_id: point.responseId },
      }
    })()

    this.pendings.set(handle, {
      key: round.key,
      full: round.full,
      semanticsHash,
      incremental: decided.mode === 'incremental',
      recovered: false,
    })

    return { mode: decided.mode, body: decided.body, handle, reason: decided.reason }
  }

  /**
   * 推进续接点。**四个条件缺一不可**：成功终态、已落盘、有 response id、有结束后的完整历史。
   *
   * 不满足时不仅不推进，还会把旧点一起删掉：这一轮的本地产物（停止、断流、落盘失败）
   * 与服务端侧的历史已经分叉，留着旧 id 只会在下一轮把两边对齐得更歪。
   */
  commit(input: CommitInput): CommitOutcome {
    const state = this.pendings.get(input.handle)
    if (state === undefined) {
      return { committed: false, reason: 'unknown-handle' }
    }
    this.pendings.delete(input.handle)
    const scope = scopeOf(state.key)

    const reject = (reason: CommitRejection): CommitOutcome => {
      this.points.delete(scope)
      return { committed: false, reason }
    }

    if (input.status !== 'done') {
      return reject('not-done')
    }
    if (!input.persisted) {
      return reject('not-persisted')
    }
    if (input.responseId === undefined || input.responseId === '') {
      return reject('no-response-id')
    }
    if (input.nextInput === undefined) {
      return reject('no-next-input')
    }

    const point: ContinuationPoint = {
      responseId: input.responseId,
      semanticsHash: state.semanticsHash,
      nextInputHash: fingerprintOf(input.nextInput),
      fullInputLength: state.full.input.length,
      committedAt: input.now ?? Date.now(),
    }
    this.points.set(scope, point)
    return { committed: true, responseId: point.responseId }
  }

  /**
   * SR 在**出字前**明确说旧 id 失效时的回退：去掉 id、恢复全量、只此一次。
   *
   * `emitted` 由调用方给：已经吐过字的轮次不许重建 —— 重建会重复内容并双计费，
   * 这种情况应当按普通错误走既有分类（保留已收到的半句）。
   */
  recoverAfterInvalid(handle: string, emitted: boolean): PreparedRound | null {
    const state = this.pendings.get(handle)
    if (state === undefined) {
      return null
    }
    if (!state.incremental || state.recovered || emitted) {
      return null
    }
    state.recovered = true
    this.points.delete(scopeOf(state.key))
    return { mode: 'full', body: state.full, handle, reason: 'recovered' }
  }

  /**
   * 丢掉**一轮**的凭据，续接点一个都不动。
   *
   * 用于「这一轮已经过时（同一条链上有更晚的轮次跑过）」：它的 handle 不能留着占内存，
   * 但也绝不能走 `commit({persisted:false})` —— 那条路会删掉链上已有的新点。
   */
  release(handle: string): void {
    this.pendings.delete(handle)
  }

  /** 主动作废某条链（例如会话被删除、账号切换）。 */
  forget(key: ContinuationKey): void {
    this.points.delete(scopeOf(key))
  }

  /** 全清（登出、切账号）。 */
  reset(): void {
    this.points.clear()
    this.pendings.clear()
  }

  /** 只读快照，给诊断与持久化对账用。 */
  inspect(key: ContinuationKey): ContinuationPoint | undefined {
    return this.points.get(scopeOf(key))
  }

  /**
   * 从本地权威存储（如 SQLite）恢复有效期内的续接锚点。
   * 后续 `prepare()` 仍会严格校验 `semanticsHash` 与 `nextInputHash`，历史哪怕差一个字也会安全回退全量。
   */
  hydrate(
    key: ContinuationKey,
    point: ContinuationPoint,
    options?: { readonly maxAgeMs?: number; readonly now?: number },
  ): boolean {
    if (!this.config.enabled) return false
    if (
      typeof point?.responseId !== 'string' || point.responseId.trim() === '' ||
      typeof point.semanticsHash !== 'string' || point.semanticsHash.trim() === '' ||
      typeof point.nextInputHash !== 'string' || point.nextInputHash.trim() === '' ||
      typeof point.committedAt !== 'number' || !Number.isFinite(point.committedAt)
    ) {
      return false
    }
    const now = options?.now ?? Date.now()
    const maxAgeMs = options?.maxAgeMs ?? DEFAULT_CONTINUATION_MAX_AGE_MS
    if (now - point.committedAt > maxAgeMs || point.committedAt > now + 60_000) {
      return false
    }
    const scope = scopeOf(key)
    const existing = this.points.get(scope)
    if (existing !== undefined && existing.committedAt >= point.committedAt) {
      return false
    }
    this.points.set(scope, {
      responseId: point.responseId,
      semanticsHash: point.semanticsHash,
      nextInputHash: point.nextInputHash,
      fullInputLength: typeof point.fullInputLength === 'number' ? point.fullInputLength : 0,
      committedAt: point.committedAt,
    })
    return true
  }

  /** 当前持有的续接点数量。 */
  size(): number {
    return this.points.size
  }

  /** 是否开启（关着时每轮都是全量，等于退回旧路径）。 */
  get enabled(): boolean {
    return this.config.enabled
  }
}

/** 判定「这一轮结束后的完整历史」是否还接得上，供宿主在落盘前自查。 */
export const nextInputOf = (
  full: ResponsesRequest,
  replyText: string,
): readonly ResponsesInputItem[] => [
  ...full.input,
  { role: 'assistant', content: replyText },
]
