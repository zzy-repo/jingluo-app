import type { MessageStreamEvent } from '@jingluo/contracts/apiWire'
import {
  extractGatewayUpstreamLabels,
  formatHtmlPreviewDetail,
  isHtmlContentType,
  isHtmlLikeStatus,
  mapGatewayUpstreamSignal,
  UPSTREAM_HTML_CODE,
  type GatewayUpstreamCode,
} from './upstreamErrors.js'
import { nextInputOf, type ResponsesContinuationSdk } from './continuation.js'
import {
  createResponsesFrameMapper,
  extractNeedFullContextPermit,
  isContinuationInvalid,
  isNeedFullContext,
  ResponsesStreamError,
  type ResponsesStreamFrame,
} from './eventMap.js'
import type {
  CommitInput,
  CommitOutcome,
  CommitRejection,
  ContinuationKey,
  PendingCommit,
  PreparedReason,
  ResponsesInputItem,
  ResponsesRequest,
  RoundRequest,
} from './types.js'

/**
 * SDK 的**正式请求入口**。
 *
 * 分层是刻意的：`ResponsesContinuationSdk` 只回答「这轮发全量还是增量」，
 * 这个类负责把那个结论真的发出去 —— 所以宿主（以及验收脚本）永远拿不到
 * 「自己拼 body」的机会，续接点也就不会被绕过校验的请求带歪。
 *
 * 这里只做 Responses 协议自己的事：发请求、读 SSE 帧、翻成内部事件、判定失效。
 * 取消 / 超时 / 错误分类沿用鲸落既有语义，不在这里另立一套。
 */

/** 最小 fetch 形状（Node 18+ / RN / Expo 都满足）；测试可注入。 */
export type FetchLike = (
  url: string,
  init: {
    readonly method: string
    readonly headers: Readonly<Record<string, string>>
    readonly body: string
    readonly signal?: AbortSignal
  },
) => Promise<{
  readonly ok: boolean
  readonly status: number
  readonly headers?: { get(name: string): string | null }
  text: () => Promise<string>
  readonly body: ReadableStream<Uint8Array> | null
}>

type HttpErrorLabels = {
  readonly upstreamCode?: GatewayUpstreamCode
  readonly upstreamParam?: 'input' | 'image_url'
}

const firstNonEmptyString = (...values: readonly unknown[]): string | undefined => {
  for (const value of values) {
    if (typeof value === 'string' && value.trim() !== '') {
      return value.trim()
    }
  }
  return undefined
}

const readHttpErrorLabels = (status: number, raw: string): HttpErrorLabels => {
  const extracted = extractGatewayUpstreamLabels(status, raw)
  return {
    ...(extracted.upstreamCode === undefined ? {} : { upstreamCode: extracted.upstreamCode }),
    ...(extracted.upstreamParam === undefined ? {} : { upstreamParam: extracted.upstreamParam }),
  }
}

/** Accept the gateway UUID format only. Free-form header values can carry sensitive data. */
const requestIdOf = (headers: Awaited<ReturnType<FetchLike>>['headers']): string | undefined => {
  try {
    const value = headers?.get('x-request-id')
    return typeof value === 'string' && value.length === 36 &&
      /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/iu.test(value) ? value : undefined
  } catch {
    return undefined
  }
}

/** 一次出站尝试的全部可核对事实。重建会产生两条。 */
export type AttemptEvidence = {
  readonly clientRequestId?: string
  readonly mode: 'full' | 'incremental'
  readonly reason: PreparedReason
  /** 出站请求体的字节数（UTF-8），用来量化通信收益。 */
  readonly requestBytes: number
  /** 请求体里 input 项数 —— 增量轮应当远小于全量轮。 */
  readonly inputItems: number
  readonly hasPreviousResponseId: boolean
  readonly status: number
  readonly requestId?: string
  readonly responseId?: string
  readonly text: string
  /** 是否已经吐过字（决定还允不允许重建）。 */
  readonly emitted: boolean
  /** 是否见到正式终态帧；没有就是流被打断。 */
  readonly completed: boolean
  /** 本次是否走流式。 */
  readonly streamed: boolean
  /** 是否属于旧 id 失效。 */
  readonly invalidated: boolean
  /** 服务端返回 409 `need_full_context`，要求重建全量上下文重试。 */
  readonly needFullContext?: boolean
  /** 服务端随 409 `need_full_context` 签发的一次性全量重传许可。 */
  readonly fullContextPermit?: string
  readonly aborted: boolean
  /** `code` is the SDK classification for HTTP failures; only the allowlisted labels describe the upstream error. */
  readonly error?: { readonly code: string; readonly message: string; readonly detail?: string } & HttpErrorLabels
  readonly durationMs: number
}

export type RoundStatus = 'done' | 'stopped' | 'error'

export type RoundResult = {
  readonly status: RoundStatus
  readonly mode: 'full' | 'incremental'
  readonly reason: PreparedReason
  readonly text: string
  readonly responseId?: string
  /** 本轮所有出站尝试（正常 1 条，触发失效重建 2 条）。 */
  readonly attempts: readonly AttemptEvidence[]
  readonly committed: boolean
  readonly commitReason?: CommitRejection
  /**
   * 只在 `sendRound({ deferCommit: true })` 时出现：本轮**尚未提交**，续接点等宿主落盘后
   * 用 `commitPending(result.pending, { persisted, status })` 兑现。
   *
   * 有它的时候 `committed` / `commitReason` 不具意义（一律 `false` / 无）—— 那不是"被拒绝"，
   * 是"还没决定"。宿主必须先看 `pending` 再看 `committed`。
   */
  readonly pending?: PendingCommit
}

export type GatewayConfig = {
  /** 例如 `http://127.0.0.1:8899`。 */
  readonly baseUrl: string
  /** 默认 `/v1/responses`。 */
  readonly path?: string
  readonly headers?: Readonly<Record<string, string>>
  /** Only needed by the experimental stateful entry point (`sendRound`). */
  readonly sdk?: ResponsesContinuationSdk
  /** 单轮超时；默认 120s。 */
  readonly timeoutMs?: number
  /**
   * 是否用流式请求。默认 true。
   *
   * 之所以做成开关：SR v0.5.0 实测**流式请求不写 Redis**（非流式后 DBSIZE=1，
   * 流式后 DBSIZE=0），所以流式拿到的 id 下次一定 404。要验证续接逻辑本身，
   * 只能走非流式；产品链路是流式，这一项就是 SR 侧必须修掉的阻塞点。
   */
  readonly stream?: boolean
  readonly fetchImpl?: FetchLike
}

export type ResponsesTimeouts = {
  readonly headersMs: number
  readonly firstProgressMs: number
  readonly idleMs: number
  readonly roundMs: number
}

const validateTimeouts = (timeouts: ResponsesTimeouts | undefined): void => {
  if (timeouts === undefined) return
  for (const phase of ['headersMs', 'firstProgressMs', 'idleMs', 'roundMs'] as const) {
    const value = timeouts[phase]
    if (!Number.isFinite(value) || value <= 0) {
      throw new RangeError(`responses-sdk: timeouts.${phase} must be a finite positive number`)
    }
  }
}

export type ResponsesTimingEvent = {
  readonly phase: 'outbound' | 'headers' | 'first-progress'
  readonly at: number
  readonly requestId?: string
}

export type SendOptions = {
  readonly timeouts?: ResponsesTimeouts
  readonly onTiming?: (event: ResponsesTimingEvent) => void
  /** Recheck wall-clock deadlines when the host returns to the foreground. */
  readonly subscribeForeground?: (checkExpiry: () => void) => (() => void)
  /** 用户取消 / 上层中断。 */
  readonly signal?: AbortSignal
  /** 显式确认落盘才允许当场提交；省略按未落盘处理。应用应使用 deferCommit，在真实写入后确认。 */
  readonly persisted?: boolean
  /** 逐事件回调，供宿主既有渲染链路消费。 */
  readonly onEvent?: (event: MessageStreamEvent) => void
  /**
   * 延后提交：`true` 时 `sendRound` 不在内部写续接点，改由宿主在**权威落盘之后**调
   * `commitPending(result.pending, { persisted: true, status })`。
   *
   * 缺省 `false` = 当场依据显式 `persisted` 结论处理；不传落盘结论不会立点。
   * 与 `persisted` 互斥：延后提交时"是否落盘"只能由 `commitPending` 给，同时传会抛错。
   */
  readonly deferCommit?: boolean
  /** Disable full replay when the endpoint has no verified billing guarantee. */
  readonly replayInvalidContinuation?: boolean
  /** Allow one automatic full-context replay on `409 need_full_context` before text emission (default true). */
  readonly replayNeedFullContext?: boolean
  /** Extra per-attempt headers merged over config headers. */
  readonly headers?: Readonly<Record<string, string>>
}

/**
 * 续接作用域的稳定字符串键：账号 / 端点 / 会话 / 分支，任一不同就是另一条链
 * （与 SDK 内部 `scopeOf` 的口径一致，这里只用来判「同一条链上的先后」）。
 */
const scopeKeyOf = (key: ContinuationKey): string =>
  JSON.stringify([key.accountId, key.endpointId, key.sessionId, key.branchId])

/**
 * 句柄 id 只给日志读（形如 `pending-3-1`）。
 * **判定真伪不看 id**：看对象身份 —— 句柄登记在网关实例自己的 `WeakMap` 里，
 * 自造的对象、拷贝出的浅副本、别的实例签发的句柄，一律命中不了。
 */
let pendingHandleNo = 0

/** 一条待兑现的延后提交。所有权与那一轮的 handle 绑死，调用方改不了。 */
type PendingRecord = {
  readonly scopeKey: string
  readonly seq: number
  /** 兑现之后被抹掉（只留墓碑），所以是可选的：没有 handle = 已经用过了。 */
  readonly handle?: string
  readonly responseId?: string
  readonly nextInput?: readonly ResponsesInputItem[]
  readonly status?: RoundStatus
  spent: boolean
}

const roundStatusOf = (evidence: AttemptEvidence): RoundStatus =>
  evidence.aborted ? 'stopped' : evidence.error !== undefined || !evidence.completed ? 'error' : 'done'

type TimeoutCode = 'timeout' | 'timeout_headers' | 'timeout_first_progress' | 'timeout_idle' | 'timeout_round'

const timeoutMessages: Record<TimeoutCode, string> = {
  timeout: '请求超时',
  timeout_headers: '等待响应头超时',
  timeout_first_progress: '等待首个生成进展超时',
  timeout_idle: '生成中断流超时',
  timeout_round: '本轮达到时间上限',
}

/** Tool argument deltas are progress even though they are not displayed as chat text. */
const isToolProgress = (frame: ResponsesStreamFrame): boolean => {
  const data = frame.data as Record<string, unknown>
  const type = typeof data['type'] === 'string' ? data['type'] : frame.event
  if (type === 'response.function_call_arguments.delta' || type === 'response.custom_tool_call_input.delta') {
    return typeof data['delta'] === 'string' && data['delta'] !== ''
  }
  if (type === 'response.output_item.added' || type === 'response.output_item.done') {
    const item = data['item']
    return item !== null && typeof item === 'object' && 'type' in item &&
      (item.type === 'function_call' || item.type === 'custom_tool_call')
  }
  return false
}

// 零内存分配统计 UTF-8 字节数：避免为几十 MB JSON/Base64 payload 临时分配等长 Uint8Array（P7/P9）。
const bytesOf = (text: string): number => {
  let bytes = 0
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code < 0x80) {
      bytes += 1
    } else if (code < 0x800) {
      bytes += 2
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4
        i += 1
      } else {
        bytes += 3
      }
    } else {
      bytes += 3
    }
  }
  return bytes
}

/** Parse one SSE frame; the legacy sentinel is distinct from JSON and empty frames. */
const parseFrame = (chunk: string): ResponsesStreamFrame | 'done-sentinel' | undefined => {
  let event: string | undefined
  const dataLines: string[] = []
  for (const rawLine of chunk.split('\n')) {
    const line = rawLine.replace(/\r$/, '')
    if (line === '' || line.startsWith(':')) {
      continue
    }
    if (line.startsWith('event:')) {
      event = line.slice(6).trim()
      continue
    }
    if (line.startsWith('data:')) {
      dataLines.push(line.slice(5).trimStart())
    }
  }
  if (dataLines.length === 0) {
    return undefined
  }
  const joined = dataLines.join('\n')
  if (joined.trimEnd() === '[DONE]') {
    return 'done-sentinel'
  }
  let data: unknown = joined
  try {
    data = JSON.parse(joined)
  } catch {
    // Responses 帧必须是 JSON 对象；仅凭 event 名不能接受伪造的 completed。
    return undefined
  }
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    return undefined
  }
  return event === undefined ? { data } : { event, data }
}

/** 非流式响应里把 output[].content[].text 拼起来（SR 也提供 output_text 便捷字段）。 */
const collectText = (parsed: Record<string, unknown>): string => {
  const output = parsed['output']
  if (!Array.isArray(output)) {
    return ''
  }
  let acc = ''
  for (const item of output) {
    if (item === null || typeof item !== 'object') {
      continue
    }
    const content = (item as Record<string, unknown>)['content']
    if (!Array.isArray(content)) {
      continue
    }
    for (const part of content) {
      if (part === null || typeof part !== 'object') {
        continue
      }
      const text = (part as Record<string, unknown>)['text']
      if (typeof text === 'string') {
        acc += text
      }
    }
  }
  return acc
}

const responseIdOf = (frame: ResponsesStreamFrame): string | undefined => {
  const payload = frame.data
  if (payload === null || typeof payload !== 'object') {
    return undefined
  }
  const record = payload as Record<string, unknown>
  const response = record['response']
  if (response === null || typeof response !== 'object') {
    return undefined
  }
  const id = (response as Record<string, unknown>)['id']
  return typeof id === 'string' && id !== '' ? id : undefined
}

export class ResponsesGateway {
  private readonly config: GatewayConfig
  private readonly url: string
  /**
   * 已签发、未兑现的延后提交句柄。**键就是句柄对象本身**（WeakMap）：
   * 拷贝、伪造、跨实例都命中不了，只有 sendRound 交回的那一个对象能兑现；
   * 句柄被调用方丢掉之后由 GC 回收，长会话不累积。
   */
  private readonly pendingCommits = new WeakMap<object, PendingRecord>()
  /** 每条链最近一次「开跑」的序号：用来拒绝同一条链上的乱序兑现。 */
  private readonly latestSeqByScope = new Map<string, number>()
  private seqCounter = 0

  constructor(config: GatewayConfig) {
    this.config = config
    const base = config.baseUrl.replace(/\/+$/, '')
    this.url = `${base}${config.path ?? (base.endsWith('/v1') ? '/responses' : '/v1/responses')}`
  }

  /** Production: send only locally assembled input, without accessing a continuation SDK. */
  async sendStatelessRound(
    request: ResponsesRequest,
    options: Pick<SendOptions, 'signal' | 'onEvent' | 'timeouts' | 'onTiming' | 'subscribeForeground'> = {},
  ): Promise<RoundResult> {
    validateTimeouts(options.timeouts)
    const body = { ...request, store: false }
    delete body.previous_response_id
    const evidence = await this.attempt('full', 'disabled', body, options, Date.now())
    return {
      status: roundStatusOf(evidence),
      mode: evidence.mode,
      reason: evidence.reason,
      text: evidence.text,
      attempts: [evidence],
      committed: false,
    }
  }

  /**
   * 跑一轮：SDK 决定发什么 → 真发 → 失效则重建一次 → 按终态提交续接点。
   *
   * 重建**只允许一次**，且只允许在「还没吐字」时发生；这两条约束都在
   * `recoverAfterInvalid` 里，这里不重复判断，也不做任何额外重试。
   */
  async sendRound(round: RoundRequest, options: SendOptions = {}): Promise<RoundResult> {
    // 互斥在**首行**拒绝：不发请求、不动续接点、不占号 —— 两种提交模式不许同时开着。
    if (options.deferCommit === true && options.persisted !== undefined) {
      throw new Error(
        'responses-sdk: deferCommit 与 persisted 互斥 —— 延后提交时「是否落盘」只能由 commitPending 给'
      )
    }
    validateTimeouts(options.timeouts)
    const sdk = this.config.sdk
    if (sdk === undefined) throw new Error('responses-sdk: sendRound requires a continuation SDK')
    // The logical round budget starts before preparation and is shared by every attempt/retry.
    const roundStarted = Date.now()
    const prepared = sdk.prepare(round)
    const attempts: AttemptEvidence[] = []
    // ── 2) 序号在**出站之前**占：慢的先发轮次回来时号更小，不会被当成新轮次。
    const scopeKey = scopeKeyOf(round.key)
    const seq = this.bumpSeq(scopeKey)

    const roundHeaders: Record<string, string> = {
      ...(options.headers ?? {}),
      ...(round.key.sessionId ? { 'X-Jingluo-Conversation-ID': round.key.sessionId } : {}),
      ...(round.key.branchId ? { 'X-Jingluo-Branch-ID': round.key.branchId } : {}),
      ...(round.contextVersion !== undefined ? { 'X-Jingluo-Context-Version': String(round.contextVersion) } : {}),
      ...(round.idempotencyKey !== undefined && round.idempotencyKey.trim() !== ''
        ? { 'Idempotency-Key': round.idempotencyKey.trim() }
        : {}),
    }
    const baseOptions: SendOptions = Object.keys(roundHeaders).length > 0 ? { ...options, headers: roundHeaders } : options

    let evidence = await this.attempt(prepared.mode, prepared.reason, prepared.body, baseOptions, roundStarted)

    const canReplayInvalid = options.replayInvalidContinuation !== false && evidence.invalidated
    const canReplayNeedFull = options.replayNeedFullContext !== false && evidence.needFullContext === true
    if ((canReplayInvalid || canReplayNeedFull) &&
        seq === this.latestSeqByScope.get(scopeKey) && !options.signal?.aborted) {
      const rebuilt = sdk.recoverAfterInvalid(prepared.handle, evidence.emitted)
      if (rebuilt !== null) {
        attempts.push(evidence)
        const baseIdempotency = roundHeaders['Idempotency-Key']
        const permit = evidence.fullContextPermit
        const recoveryHeaders: Record<string, string> =
          permit !== undefined
            ? { ...roundHeaders, 'X-Jingluo-Full-Context-Permit': permit }
            : baseIdempotency !== undefined
              ? { ...roundHeaders, 'Idempotency-Key': `${baseIdempotency}:recovery` }
              : roundHeaders
        const recoveryOptions: SendOptions =
          Object.keys(recoveryHeaders).length > 0
            ? { ...baseOptions, headers: recoveryHeaders }
            : baseOptions
        evidence = await this.attempt(rebuilt.mode, rebuilt.reason, rebuilt.body, recoveryOptions, roundStarted)
      }
    }
    attempts.push(evidence)

    const status = roundStatusOf(evidence)

    const responseId = evidence.responseId
    const nextInput =
      status === 'done' && responseId !== undefined
        ? nextInputOf(round.full, evidence.text)
        : undefined

    if (options.deferCommit === true) {
      return {
        status,
        mode: evidence.mode,
        reason: evidence.reason,
        text: evidence.text,
        ...(responseId === undefined ? {} : { responseId }),
        attempts,
        committed: false,
        pending: this.parkPending({ scopeKey, seq, handle: prepared.handle, responseId, nextInput, status }),
      }
    }

    const outcome = seq === this.latestSeqByScope.get(scopeKey)
      ? sdk.commit({
          handle: prepared.handle,
          ...(responseId === undefined ? {} : { responseId }),
          persisted: options.persisted === true,
          status,
          ...(nextInput === undefined ? {} : { nextInput }),
        })
      : (() => {
          sdk.release(prepared.handle)
          return { committed: false, reason: 'stale-pending' } as const
        })()

    return {
      status,
      mode: evidence.mode,
      reason: evidence.reason,
      text: evidence.text,
      ...(responseId === undefined ? {} : { responseId }),
      attempts,
      committed: outcome.committed,
      ...(outcome.committed ? {} : { commitReason: outcome.reason }),
    }
  }

  /**
   * 兑现一次延后提交：宿主在**真实落盘之后**调它，把「已落盘」变成事后断言而不是事前猜测。
   *
   * 三道闸：句柄必须是本实例签发的（不可伪造 / 不可搬运）、只能用一次、且不许乱序
   * （同一条链上已经有更晚的轮次开跑过 → 这一轮的续接点已是旧点，拒绝写）。
   *
   * 之后走与正常路径**完全相同**的 `sdk.commit`：`persisted:false` 照样按既有语义删掉旧点，
   * 这里不另立一套失效逻辑。
   */
  commitPending(
    pending: PendingCommit,
    input: { readonly persisted: boolean; readonly status: CommitInput['status'] }
  ): CommitOutcome {
    // 真伪靠**对象身份**：只有本实例签发、且原样传回的那个句柄能命中。
    const key: unknown = pending
    const record =
      key !== null && typeof key === 'object' ? this.pendingCommits.get(key as object) : undefined
    const sdk = this.config.sdk
    if (record === undefined || sdk === undefined) {
      return { committed: false, reason: 'unknown-pending' }
    }
    const handle = record.handle
    if (record.spent || handle === undefined) {
      return { committed: false, reason: 'spent-pending' }
    }
    // 一次性：就地换成只带序号的墓碑（抹掉 handle / nextInput，别留历史副本）
    this.pendingCommits.set(key as object, { scopeKey: record.scopeKey, seq: record.seq, spent: true })
    if (record.seq < (this.latestSeqByScope.get(record.scopeKey) ?? 0)) {
      // 旧轮次作废：**只释放它自己的 prepared 凭据**，绝不动链上已有的新点
      sdk.release(handle)
      return { committed: false, reason: 'stale-pending' }
    }
    return sdk.commit({
      handle,
      ...(record.responseId === undefined ? {} : { responseId: record.responseId }),
      persisted: input.persisted,
      status: record.status === 'done' ? input.status : record.status ?? 'error',
      ...(record.nextInput === undefined ? {} : { nextInput: record.nextInput }),
    })
  }

  /** 给一条链占一个序号（越晚越大）；返回本轮的号。 */
  private bumpSeq(scopeKey: string): number {
    this.seqCounter += 1
    this.latestSeqByScope.set(scopeKey, this.seqCounter)
    return this.seqCounter
  }

  /** 登记一条待兑现的延后提交，交出一次性句柄。 */
  private parkPending(record: Omit<PendingRecord, 'spent'>): PendingCommit {
    pendingHandleNo += 1
    // 全新对象 = 全新身份；冻结只防误改，防伪靠 WeakMap 里查不到。
    const handle: PendingCommit = Object.freeze({ id: `pending-${pendingHandleNo.toString(36)}-${record.seq}` })
    this.pendingCommits.set(handle, { ...record, spent: false })
    return handle
  }

  /** 单次出站尝试。不做任何重试。 */
  private async attempt(
    mode: 'full' | 'incremental',
    reason: PreparedReason,
    body: ResponsesRequest,
    options: SendOptions,
    roundStarted: number,
  ): Promise<AttemptEvidence> {
    const useStream = this.config.stream ?? true
    // 续接能力完全依赖服务端持久化，所以显式声明，而不是指望默认值。
    const outgoing: ResponsesRequest = {
      ...body,
      stream: useStream,
      store: body.store ?? true,
    }
    const payload = JSON.stringify(outgoing)
    const requestBytes = bytesOf(payload)
    const started = Date.now()

    const base = {
      mode,
      reason,
      requestBytes,
      inputItems: body.input.length,
      hasPreviousResponseId: body.previous_response_id !== undefined,
      streamed: useStream,
    }

    /**
     * 已收到的进度。刻意放在 try 之外：超时和中断也必须把半句话交回去，
     * 否则宿主会把「已经吐给用户的内容」当成没发生过。
     */
    const progress: {
      text: string
      emitted: boolean
      completed: boolean
      responseId: string | undefined
      streamError: { code: string; message: string; upstreamCode?: GatewayUpstreamCode; detail?: string } | undefined
    } = {
      text: '',
      emitted: false,
      completed: false,
      responseId: undefined,
      streamError: undefined,
    }

    const streamedText = new Map<number, string>()
    let requestId: string | undefined
    let clientRequestId: string | undefined
    const settle = (
      status: number,
      extra: Partial<AttemptEvidence>,
    ): AttemptEvidence => ({
      ...base,
      status,
      text: useStream ? [...streamedText.values()].join('') : progress.text,
      emitted: progress.emitted,
      completed: progress.completed,
      invalidated: false,
      aborted: false,
      ...(requestId === undefined ? {} : { requestId }),
      ...(clientRequestId === undefined ? {} : { clientRequestId }),
      ...(progress.responseId === undefined ? {} : { responseId: progress.responseId }),
      durationMs: Date.now() - started,
      ...extra,
    })

    const controller = new AbortController()
    const timeouts = options.timeouts
    // An explicitly configured gateway deadline remains a hard cap even with phase budgets.
    const roundBudget = Math.min(timeouts?.roundMs ?? Infinity, this.config.timeoutMs ?? (timeouts === undefined ? 120_000 : Infinity))
    const roundDeadline = roundStarted + roundBudget
    let phaseDeadline = timeouts === undefined ? Infinity : started + timeouts.headersMs
    let phase: TimeoutCode = 'timeout_headers'
    let timeoutError: AttemptEvidence['error']
    let timer: ReturnType<typeof setTimeout> | undefined
    const checkExpiry = (): void => {
      clearTimeout(timer)
      if (controller.signal.aborted) return
      const deadline = Math.min(phaseDeadline, roundDeadline)
      const remaining = deadline - Date.now()
      if (remaining > 0) {
        timer = setTimeout(checkExpiry, remaining)
        return
      }
      const code = timeouts === undefined ? 'timeout' : roundDeadline <= phaseDeadline ? 'timeout_round' : phase
      timeoutError = { code, message: timeoutMessages[code] }
      controller.abort()
    }
    const markTiming = (phase: ResponsesTimingEvent['phase'], at: number): void => {
      try {
        options.onTiming?.({ phase, at, ...(requestId === undefined ? {} : { requestId }) })
      } catch { /* Diagnostics must not break a request. */ }
    }
    let sawProgress = false
    const markProgress = (): void => {
      const at = Date.now()
      if (timeouts !== undefined) {
        phase = 'timeout_idle'
        phaseDeadline = at + timeouts.idleMs
        checkExpiry()
      }
      if (!sawProgress) {
        sawProgress = true
        markTiming('first-progress', at)
      }
    }
    const external = options.signal
    const onExternalAbort = (): void => controller.abort()
    if (external !== undefined) {
      if (external.aborted) {
        controller.abort()
      } else {
        external.addEventListener('abort', onExternalAbort, { once: true })
      }
    }

    const fetchImpl = this.config.fetchImpl ?? (globalThis.fetch as unknown as FetchLike)
    // accept 必须跟 body.stream 一致：SR 会按 accept 决定是否流式，
    // 非流式却宣称 text/event-stream 会让它照样推流、连接不关，读 text() 直接挂死。
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: useStream ? 'text/event-stream' : 'application/json',
      ...(this.config.headers ?? {}),
      ...(options.headers ?? {}),
    }

    // Some native/network adapters ignore AbortSignal. Bound our own awaits as well.
    const signal = controller.signal
    const awaitActive = async <T>(operation: () => Promise<T>): Promise<T> => {
      checkExpiry()
      if (signal.aborted) throw new Error('Responses attempt aborted')
      let onAbort: () => void = () => undefined
      const aborted = new Promise<never>((_, reject) => {
        onAbort = () => reject(new Error('Responses attempt aborted'))
        signal.addEventListener('abort', onAbort, { once: true })
      })
      try {
        return await Promise.race([aborted, Promise.resolve().then(() => {
          if (signal.aborted) throw new Error('Responses attempt aborted')
          return operation()
        })])
      } finally {
        signal.removeEventListener('abort', onAbort)
      }
    }
    let cancelReader: (() => void) | undefined
    let unsubscribeForeground: (() => void) | undefined
    try {
      unsubscribeForeground = options.subscribeForeground?.(checkExpiry)
      const response = await awaitActive(async () => {
        markTiming('outbound', Date.now())
        const incoming = await fetchImpl(this.url, {
          method: 'POST',
          headers,
          body: payload,
          signal,
        })
        checkExpiry()
        if (signal.aborted) {
          try { void incoming.body?.cancel().catch(() => undefined) } catch { /* best effort */ }
          throw new Error('Responses attempt aborted')
        }
        return incoming
      })
      if (signal.aborted) throw new Error('Responses attempt aborted')

      requestId = requestIdOf(response.headers)
      const headersAt = Date.now()
      if (timeouts !== undefined) {
        phase = 'timeout_first_progress'
        phaseDeadline = response.ok ? headersAt + timeouts.firstProgressMs : Infinity
        checkExpiry()
      }
      markTiming('headers', headersAt)
      const clientId = response.headers?.get('x-client-request-id')
      if (response.status >= 200 && response.status < 300 && clientId && /^[a-z0-9._-]{1,128}$/iu.test(clientId)) {
        clientRequestId = clientId
      }
      if (!response.ok) {
        const raw = await awaitActive(() => response.text().catch(() => ''))
        checkExpiry()
        if (signal.aborted) throw new Error('Responses attempt aborted')
        const invalidated = mode === 'incremental' && isContinuationInvalid(response.status, raw)
        const needFullContext = mode === 'incremental' && isNeedFullContext(response.status, raw)
        const fullContextPermit = needFullContext ? extractNeedFullContextPermit(response.status, raw) : undefined
        return settle(response.status, {
          invalidated,
          ...(needFullContext ? { needFullContext: true } : {}),
          ...(fullContextPermit === undefined ? {} : { fullContextPermit }),
          ...(invalidated
            ? {}
            : { error: { code: `http_${response.status}`, message: `HTTP ${response.status}`, ...readHttpErrorLabels(response.status, raw) } }),
        })
      }

      const responseContentType = response.headers?.get('content-type')
      if (!useStream) {
        const raw = await awaitActive(() => response.text().catch(() => ''))
        checkExpiry()
        if (signal.aborted) {
          throw new Error('Responses attempt aborted')
        }
        let parsed: Record<string, unknown> | undefined
        try {
          const value: unknown = JSON.parse(raw)
          parsed =
            value !== null && typeof value === 'object'
              ? (value as Record<string, unknown>)
              : undefined
        } catch {
          parsed = undefined
        }
        if (parsed === undefined) {
          if (isHtmlLikeStatus(response.status) && (isHtmlContentType(responseContentType) || /^\s*<(?:!doctype|html)\b/i.test(raw))) {
            return settle(response.status, {
              error: {
                code: UPSTREAM_HTML_CODE,
                message: '服务返回了网页内容',
                detail: formatHtmlPreviewDetail(responseContentType, raw),
              },
            })
          }
          return settle(response.status, {
            error: { code: 'bad_json', message: raw.slice(0, 300) },
          })
        }
        const id = parsed['id']
        if (typeof id === 'string' && id !== '') {
          progress.responseId = id
        }
        const flat = parsed['output_text']
        progress.text = typeof flat === 'string' ? flat : collectText(parsed)
        progress.emitted = progress.text !== ''
        if (progress.emitted) {
          markProgress()
        }
        progress.completed = parsed['status'] === 'completed'
        const failure = parsed['error']
        if (failure !== undefined && failure !== null && typeof failure === 'object') {
          const record = failure as Record<string, unknown>
          const failureCode = firstNonEmptyString(record['code'], record['type']) ?? 'response_failed'
          const failureMsg = typeof record['message'] === 'string' ? record['message'] : 'SR 报告本轮失败'
          const mappedCode = mapGatewayUpstreamSignal(undefined, failureCode, failureMsg)
          return settle(response.status, {
            error: {
              code: failureCode,
              message: failureMsg,
              ...(mappedCode === undefined ? {} : { upstreamCode: mappedCode }),
            },
          })
        }
        if (!progress.completed) {
          return settle(response.status, {
            error: {
              code: `status_${String(parsed['status'])}`,
              message: '非终态响应',
            },
          })
        }
        return settle(response.status, {})
      }

      if (isHtmlLikeStatus(response.status) && isHtmlContentType(responseContentType)) {
        const htmlPreview = await awaitActive(() => response.text().catch(() => ''))
        return settle(response.status, {
          error: {
            code: UPSTREAM_HTML_CODE,
            message: '服务返回了网页内容',
            detail: formatHtmlPreviewDetail(responseContentType, htmlPreview),
          },
        })
      }

      if (response.body === null) {
        return settle(response.status, { error: { code: 'no_body', message: '响应没有 body' } })
      }

      const reader = response.body.getReader()
      cancelReader = () => {
        try { void reader.cancel().catch(() => undefined) } catch { /* best effort */ }
      }
      controller.signal.addEventListener('abort', cancelReader, { once: true })
      if (controller.signal.aborted) cancelReader()
      const decoder = new TextDecoder()
      let buffer = ''
      let sawSentinel = false

      const mapResponsesFrame = createResponsesFrameMapper()
      const consume = (frame: ResponsesStreamFrame): void => {
        const id = responseIdOf(frame)
        if (id !== undefined) {
          progress.responseId = id
        }
        let events: readonly MessageStreamEvent[]
        try {
          events = mapResponsesFrame(frame)
        } catch (error) {
          if (error instanceof ResponsesStreamError) {
            const mappedCode = mapGatewayUpstreamSignal(undefined, error.code, error.message)
            progress.streamError = {
              code: error.code,
              message: error.message,
              ...(mappedCode === undefined ? {} : { upstreamCode: mappedCode }),
            }
            return
          }
          throw error
        }
        if (isToolProgress(frame) || events.some(event => event.type === 'content_block_delta' &&
          ((event.delta.type === 'thinking_delta' && event.delta.thinking !== '') ||
           (event.delta.type === 'text_delta' && event.delta.text !== '')))) {
          markProgress()
        }
        for (const event of events) {
          if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
            streamedText.set(event.index, (streamedText.get(event.index) ?? '') + event.delta.text)
            progress.emitted = true
          }
          if (event.type === 'message_stop') {
            progress.completed = true
            // 不完整是合法终帧，但不是成功回复；保留正文，不推进续接点。
            const payloadType = (frame.data as Record<string, unknown>)['type']
            const type = typeof payloadType === 'string' ? payloadType : frame.event
            if (type === 'response.incomplete') {
              progress.streamError = { code: 'response_incomplete', message: '响应未完整生成' }
            }
          }
          options.onEvent?.(event)
        }
      }

      /**
       * 只认协议终止信号：`response.completed` → `message_stop` → completed。
       *
       * 不用空闲超时推断完成：静默不是完成。服务端没发终态帧就是没完成，
       * 应当按失败收尾、不提交续接点，而不是把半截流当成功。
       */
      // CR ends a line immediately; a following LF (even in the next chunk) is the same delimiter.
      let previousChunkEndedWithCR = false
      readLoop: while (true) {
        if (controller.signal.aborted || progress.streamError !== undefined || progress.completed) {
          break
        }
        const next = await awaitActive(() => reader.read()).catch((error: unknown) => {
          if (controller.signal.aborted) return undefined
          throw error
        })
        checkExpiry()
        if (next === undefined || controller.signal.aborted) break
        const { value, done } = next
        const decoded = done ? decoder.decode() : decoder.decode(value, { stream: true })
        if (decoded !== '') {
          const text = previousChunkEndedWithCR && decoded.startsWith('\n') ? decoded.slice(1) : decoded
          previousChunkEndedWithCR = decoded.endsWith('\r')
          buffer += text.replace(/\r\n?/g, '\n')
        }
        let cursor = 0
        let boundary = buffer.indexOf('\n\n', cursor)
        while (boundary >= 0) {
          const chunk = buffer.slice(cursor, boundary)
          cursor = boundary + 2
          const frame = parseFrame(chunk)
          if (frame === 'done-sentinel') {
            // This explicitly ends the stream but cannot mark a Responses round successful.
            sawSentinel = true
            break readLoop
          }
          if (frame !== undefined) {
            consume(frame)
          }
          if (controller.signal.aborted || progress.streamError !== undefined || progress.completed) {
            break readLoop
          }
          boundary = buffer.indexOf('\n\n', cursor)
        }
        if (cursor > 0) {
          buffer = buffer.slice(cursor)
        }
        if (done) break
      }
      // Some providers close after the last data line without an empty line.
      if (!controller.signal.aborted && !sawSentinel && progress.streamError === undefined && !progress.completed && buffer.trim() !== '') {
        const frame = parseFrame(buffer)
        if (frame !== undefined && frame !== 'done-sentinel') {
          consume(frame)
        }
      }
      const aborted = external?.aborted === true && !progress.completed
      const interrupted = timeouts !== undefined && sawProgress && !aborted && !progress.completed
        ? { code: 'stream_interrupted', message: '生成中连接中断' }
        : undefined
      const failure = progress.streamError ?? (!progress.completed ? timeoutError : undefined) ?? interrupted
      return settle(response.status, {
        aborted,
        ...(failure === undefined ? {} : { error: failure }),
      })
    } catch (error) {
      const aborted = external?.aborted === true && !progress.completed
      const message = error instanceof Error ? error.message : String(error)
      return settle(0, {
        aborted,
        error: aborted
          ? { code: 'aborted', message: '请求被取消' }
          : timeoutError ?? (timeouts !== undefined && sawProgress
            ? { code: 'stream_interrupted', message: '生成中连接中断' }
            : { code: 'network', message }),
      })
    } finally {
      if (cancelReader !== undefined) {
        controller.signal.removeEventListener('abort', cancelReader)
        cancelReader()
      }
      clearTimeout(timer)
      external?.removeEventListener('abort', onExternalAbort)
      try { unsubscribeForeground?.() } catch { /* Cleanup must not replace the attempt result. */ }
    }
  }
}
