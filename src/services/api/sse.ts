/**
 * SSE（text/event-stream）解析，按 WHATWG 规范实现：
 * https://html.spec.whatwg.org/multipage/server-sent-events.html#event-stream-interpretation
 *
 * 字节流 → UTF-8 解码 → 按 CRLF / LF / CR 切行 → 字段累积 → 空行派发事件。
 * 注释行（如服务端保活的 `: keep-alive`）直接忽略；`retry` 只对 EventSource 重连有意义，这里不处理。
 *
 * 三条失败面（W4-D 修的已特征化缺陷）：
 * - 中止：进入循环前、每次 `await` 之后、每产出一个事件之前都看 `signal.aborted`（C1/C2）；
 * - 单行长度：未完成行累计超过 `MAX_LINE_LENGTH` → 结构化协议错误、失败关闭，不静默截断（C3）；
 * - 复杂度：未完成行按**分片数组**累积，只在遇到换行时 join 一次（小分片喂长行曾是二次方）。
 */

import { LIMITS } from '../limits.js'

export type ServerSentEvent = {
  /** `event` 字段，缺省为 `message` */
  event: string
  /** 多行 `data` 以 `\n` 连接 */
  data: string
  /** 最近一次 `id` 字段 */
  lastEventId: string
}

/**
 * 单行上限（UTF-16 码元）。超限按协议错误失败关闭 —— 恶意 / 损坏的超长单行不许吃满内存。
 *
 * 口径：只约束**尚未遇到换行的当前行**；正常 SSE 行（含流式 JSON 的单个 `data:` 行）远小于它。
 * 数值的单一来源是 `src/services/limits.ts` 的 `LIMITS.streamMaxLineLength`（#275 的纪律：
 * 阈值只在那一处写数字）；这里只做转出，保持本模块对外的 `MAX_LINE_LENGTH` 不变。
 */
export const MAX_LINE_LENGTH = LIMITS.streamMaxLineLength

export type StreamProtocolErrorKind = 'line-too-long'

/**
 * 流内容本身不合规、无法安全继续：一律**失败关闭**（抛出，而不是截断或跳过）。
 * 上层拿到它就当协议错误处理，已产出的事件仍由调用方保留。
 */
export class StreamProtocolError extends Error {
  readonly kind: StreamProtocolErrorKind
  /** 触发失败关闭的阈值（`line-too-long` 时为允许的最大行长，单位 UTF-16 码元） */
  readonly limit: number

  constructor(kind: StreamProtocolErrorKind, limit: number) {
    super(`SSE protocol error: ${kind} (limit ${limit})`)
    this.name = 'StreamProtocolError'
    this.kind = kind
    this.limit = limit
  }
}

const LF = 0x0a
const CR = 0x0d

export class ServerSentEventDecoder {
  /** 当前未完成行的分片；**只在遇到换行时 join 一次**，避免小分片拼长行的反复字符串拼接 */
  private pending: string[] = []
  /** 当前未完成行的累计长度（UTF-16 码元），用于单行上限判定 */
  private pendingLength = 0
  /** 上一段以 CR 结尾：那是完整的行尾，紧跟的 LF 属于同一个 CRLF（CRLF 被切在 CR|LF 之间的情形） */
  private afterCr = false
  private data = ''
  private hasData = false
  private eventType = ''
  private lastEventId = ''

  /** 输入一段已解码的文本，返回其中完整的事件 */
  push(text: string): ServerSentEvent[] {
    const events: ServerSentEvent[] = []
    const length = text.length
    let start = 0
    if (this.afterCr && length > 0) {
      this.afterCr = false
      if (text.charCodeAt(0) === LF) {
        start = 1
      }
    }
    let index = start
    while (index < length) {
      const code = text.charCodeAt(index)
      if (code !== LF && code !== CR) {
        index += 1
        continue
      }
      this.append(text, start, index)
      index += 1
      if (code === CR) {
        if (index === length) {
          // CR 落在分片末尾：可能是 CRLF 的前半，留给下一片判断（这一行本身已经结束）
          this.afterCr = true
        } else if (text.charCodeAt(index) === LF) {
          index += 1
        }
      }
      start = index
      this.completeLine(events)
    }
    this.append(text, start, length)
    return events
  }

  /** 流结束：结尾的 CR 已在 push 里结算，其余未以空行结尾的事件按规范丢弃 */
  end(): ServerSentEvent[] {
    this.pending = []
    this.pendingLength = 0
    this.afterCr = false
    this.data = ''
    this.hasData = false
    this.eventType = ''
    return []
  }

  /** 追加当前行的下一片；超限直接抛（不截断、也不把超长内容留在缓冲里） */
  private append(text: string, from: number, to: number): void {
    if (to <= from) {
      return
    }
    const next = this.pendingLength + (to - from)
    if (next > MAX_LINE_LENGTH) {
      throw new StreamProtocolError('line-too-long', MAX_LINE_LENGTH)
    }
    this.pending.push(text.slice(from, to))
    this.pendingLength = next
  }

  /** 取走当前行（唯一一次 join）并重置缓冲 */
  private takeLine(): string {
    const line = this.pending.length === 0 ? '' : this.pending.join('')
    this.pending = []
    this.pendingLength = 0
    return line
  }

  private completeLine(events: ServerSentEvent[]): void {
    const event = this.processLine(this.takeLine())
    if (event) {
      events.push(event)
    }
  }

  private processLine(line: string): ServerSentEvent | null {
    if (line === '') {
      return this.dispatch()
    }
    if (line.startsWith(':')) {
      return null
    }
    const colon = line.indexOf(':')
    const field = colon === -1 ? line : line.slice(0, colon)
    let value = colon === -1 ? '' : line.slice(colon + 1)
    if (value.startsWith(' ')) {
      value = value.slice(1)
    }
    switch (field) {
      case 'data':
        this.data = this.hasData ? `${this.data}\n${value}` : value
        this.hasData = true
        break
      case 'event':
        this.eventType = value
        break
      case 'id':
        if (!value.includes('\0')) {
          this.lastEventId = value
        }
        break
      default:
        break
    }
    return null
  }

  private dispatch(): ServerSentEvent | null {
    const event: ServerSentEvent | null = this.hasData
      ? { event: this.eventType || 'message', data: this.data, lastEventId: this.lastEventId }
      : null
    this.data = ''
    this.hasData = false
    this.eventType = ''
    return event
  }
}

/**
 * 「一个字节都没来」已经超过约定时长（#150）。
 * 单独一类错误：它既不是连接断了（interrupted），也不是请求没发出去（timeout），
 * 上层要能自己判断（保留已收内容、允许重试）。
 */
export class StreamIdleTimeoutError extends Error {
  /** 判定为空闲超时用的阈值（毫秒） */
  readonly idleMs: number

  constructor(idleMs: number) {
    super(`no data received for ${idleMs}ms`)
    this.name = 'StreamIdleTimeoutError'
    this.idleMs = idleMs
  }
}

/**
 * 连上了、响应头也拿到了，但**第一个有效事件始终没来**（2026-12「一个会话等 1000+ 秒」）。
 *
 * 为什么它必须和空闲超时分开：这两段失败的时机完全不同，能给的出路也不同。
 * - 首字没来：用户看到的是「点了没反应」，一个字都没生成 → 重发是安全的（不会重复内容、
 *   不会重复计费），可以自动重试一次；
 * - 正文阶段空闲：可能已经吐了半句 → 重发会从头再生成一遍，绝不能自动重来。
 *
 * 混成一类就只能二选一：要么错过「零成本自动重试」的机会，要么在已经输出半句时重复计费。
 */
export class StreamFirstTokenTimeoutError extends Error {
  /** 判定为首字超时用的阈值（毫秒） */
  readonly firstTokenMs: number

  constructor(firstTokenMs: number) {
    super(`no first token within ${firstTokenMs}ms`)
    this.name = 'StreamFirstTokenTimeoutError'
    this.firstTokenMs = firstTokenMs
  }
}

/**
 * 整轮墙钟上限到了（2026-12）。
 *
 * 只防一种病：上游没有完全卡死、而是一直以极慢的速度滴水（每 30s 一个字节），
 * 空闲阈值永远碰不到，界面可以挂几十分钟。它不是正常路径的判据，正常回答碰不到它。
 */
export class StreamTotalTimeoutError extends Error {
  /** 整轮总预算（毫秒） */
  readonly totalMs: number

  constructor(totalMs: number) {
    super(`stream exceeded total budget ${totalMs}ms`)
    this.name = 'StreamTotalTimeoutError'
    this.totalMs = totalMs
  }
}

/**
 * 三段预算（可选）。不给 = 只有第三参的 `idleTimeoutMs` 生效，行为与加它之前完全一致。
 *
 * `isKeepAlive` 是本模块**唯一**的语义钩子：SSE 通用解析器不该知道业务事件名，
 * 但「哪些事件算用户看得见的进展」必须由上层说了算 —— 见下面 `readServerSentEvents` 里的说明。
 */
export type StreamBudgetOptions = {
  /** 首字预算：从开始读到**第一个有效事件**。<=0 / 非有限数 = 不启用 */
  firstTokenMs?: number
  /** 整轮墙钟上限。<=0 / 非有限数 = 不启用 */
  totalMs?: number
  /**
   * 这个事件是不是「保活帧」（`event: ping` 一类）。
   * 保活帧**不推进**空闲计时 —— 否则网关每隔 20s 发一个 ping 就能把 45s 的空闲阈值
   * 无限续命，上游真死了客户端也永远不超时（2026-12 那个 1000+ 秒的成因之一）。
   * 缺省只认 `event === 'ping'`；有更精确口径的上层可以自己传。
   */
  isKeepAlive?: (event: ServerSentEvent) => boolean
}

/** 缺省的保活判定：SSE 注释行（`:` 开头）根本不产生事件，所以只需排除显式的 ping 事件 */
const defaultIsKeepAlive = (event: ServerSentEvent): boolean => event.event === 'ping'

/** 非有限数 / 0 / 负数一律当「不启用」，不把 NaN 漏进定时器 */
const budgetOf = (ms: number | undefined): number =>
  ms !== undefined && Number.isFinite(ms) && ms > 0 ? Math.round(ms) : 0

/**
 * 逐个产出字节流中的 SSE 事件；流读完即结束。
 * 中止或调用方提前退出时取消读取以释放连接，不依赖底层网络把中止传到响应体。
 *
 * 中止的判定点固定三处（缺一处就是「已取消还在读 / 已取消还在产出」）：
 * 进入循环前、每次 `await` 之后、每产出一个事件之前。中止时**静默结束**（不抛错）——
 * 上层靠 `signal.aborted` 判断「是用户取消」还是「流异常结束」。
 *
 * **时间预算是「进展」口径，不是「字节」口径**（2026-12 修 1000+ 秒不返回）：
 * - 第三参 `idleTimeoutMs`：正文阶段的空闲预算，**只有非保活事件才重置**。
 *   改之前是「任意一个字节就重置」，于是网关的 `: keep-alive` / `event: ping` 能把阈值
 *   无限续命 —— 上游真死了客户端也永远等下去。注释行本来就不产生事件（见 `processLine`），
 *   所以这一条实际只影响 `event: ping`。
 * - 第四参 `firstTokenMs`：从开始读到第一个有效事件。这一段没有正文可显示，是最该拦的。
 * - 第四参 `totalMs`：整轮墙钟上限，只防「一直缓慢滴水」。
 *
 * 三者的优先级是「谁的剩余预算先用完就按谁算」，所以短的那段永远先触发。
 * 计时器用**绝对 deadline** 而不是「每次 read 新建一个定时器」：手机切后台会冻结
 * `setTimeout`，回前台后绝对时间戳再算一次就能立刻发现「其实早该超时了」。
 */
export type BillingReceiptUsage = {
  readonly input_tokens: number
  readonly cache_creation_input_tokens: number
  readonly cache_read_input_tokens: number
  readonly output_tokens: number
}

export type BillingReceipt = {
  readonly requestId?: string
  readonly usage?: BillingReceiptUsage
  readonly verdict?: string
}

export type CompactSseFrame = {
  readonly compact: boolean
  readonly id?: string
  readonly model?: string
  readonly textDelta?: string
  readonly thinkingDelta?: string
  readonly finishReason?: string
  readonly done?: boolean
  readonly usage?: BillingReceiptUsage
  readonly billingReceipt?: BillingReceipt
  readonly error?: { readonly message: string; readonly code?: string; readonly type?: string }
}

const isPlainObj = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const finiteNum = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0

const nonEmptyStr = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined

/** 解析标准或紧凑格式 usage 对象 */
export const parseBillingUsage = (value: unknown): BillingReceiptUsage | undefined => {
  if (!isPlainObj(value)) {
    return undefined
  }
  const hasAny =
    value.input_tokens !== undefined ||
    value.output_tokens !== undefined ||
    value.prompt_tokens !== undefined ||
    value.completion_tokens !== undefined ||
    value.i !== undefined ||
    value.o !== undefined
  if (!hasAny) {
    return undefined
  }
  const prompt = finiteNum(value.prompt_tokens ?? value.input_tokens ?? value.i)
  const details = isPlainObj(value.prompt_tokens_details) ? value.prompt_tokens_details : {}
  const cacheReadRaw =
    value.cache_read_input_tokens ?? details.cached_tokens ?? value.prompt_cache_hit_tokens ?? value.cr
  const cacheRead = Math.min(finiteNum(cacheReadRaw), prompt || finiteNum(cacheReadRaw))
  const inputTokens =
    value.prompt_tokens !== undefined
      ? Math.max(0, prompt - cacheRead)
      : finiteNum(value.input_tokens ?? value.i)
  return {
    input_tokens: inputTokens,
    cache_creation_input_tokens: finiteNum(value.cache_creation_input_tokens ?? value.cw),
    cache_read_input_tokens: cacheRead,
    output_tokens: finiteNum(value.completion_tokens ?? value.output_tokens ?? value.o),
  }
}

/** 解析收尾帧可选携带的计费回执（billing_receipt / receipt / br） */
export const parseBillingReceipt = (value: unknown): BillingReceipt | undefined => {
  if (!isPlainObj(value)) {
    return undefined
  }
  const requestId = nonEmptyStr(value.requestId ?? value.request_id ?? value.id)
  const usage = parseBillingUsage(value.usage ?? value.u)
  const verdict = nonEmptyStr(value.verdict ?? value.status)
  if (requestId === undefined && usage === undefined && verdict === undefined) {
    return undefined
  }
  return {
    ...(requestId === undefined ? {} : { requestId }),
    ...(usage === undefined ? {} : { usage }),
    ...(verdict === undefined ? {} : { verdict }),
  }
}

/**
 * 解析 `compact-v1` 极简增量帧或抽取收尾帧元数据 / `billing_receipt`。
 * 非 compact-v1 标准帧仍兼容返回元数据与 `billingReceipt`（`compact: false`）。
 */
export const parseCompactSseFrame = (data: string): CompactSseFrame | null => {
  const trimmed = data.trim()
  if (!trimmed) {
    return null
  }
  if (trimmed === '[DONE]') {
    return { compact: false, done: true }
  }
  let payload: unknown
  try {
    payload = JSON.parse(trimmed)
  } catch {
    return null
  }
  if (!isPlainObj(payload)) {
    return null
  }
  const billingReceipt = parseBillingReceipt(payload.billing_receipt ?? payload.receipt ?? payload.br)
  const usage = parseBillingUsage(payload.usage ?? payload.u)
  const rawError = payload.error ?? payload.err
  let error: CompactSseFrame['error']
  if (typeof rawError === 'string') {
    error = { message: rawError }
  } else if (isPlainObj(rawError)) {
    error = {
      message: typeof rawError.message === 'string' ? rawError.message : JSON.stringify(rawError),
      ...(nonEmptyStr(rawError.code) ? { code: nonEmptyStr(rawError.code) } : {}),
      ...(nonEmptyStr(rawError.type) ? { type: nonEmptyStr(rawError.type) } : {}),
    }
  }
  const hasStandardShape = Array.isArray(payload.choices) || typeof payload.type === 'string'
  const id = nonEmptyStr(payload.id ?? payload.i)
  const model = nonEmptyStr(payload.model ?? payload.m)
  const finishReason = nonEmptyStr(payload.f ?? payload.finish ?? payload.finish_reason ?? payload.stop_reason)

  if (hasStandardShape) {
    return {
      compact: false,
      ...(id === undefined ? {} : { id }),
      ...(model === undefined ? {} : { model }),
      ...(finishReason === undefined ? {} : { finishReason }),
      ...(payload.type === 'message_stop' || payload.type === 'done' || payload.done === true
        ? { done: true }
        : {}),
      ...(usage === undefined ? {} : { usage }),
      ...(billingReceipt === undefined ? {} : { billingReceipt }),
      ...(error === undefined ? {} : { error }),
    }
  }

  let textDelta: string | undefined
  let thinkingDelta: string | undefined
  if (payload.k === 't' || payload.k === 'text') {
    if (typeof payload.v === 'string') {
      textDelta = payload.v
    }
  } else if (payload.k === 'r' || payload.k === 'thinking') {
    if (typeof payload.v === 'string') {
      thinkingDelta = payload.v
    }
  } else {
    const textCandidate = [payload.d, payload.c, payload.text, payload.delta].find(
      (v): v is string => typeof v === 'string'
    )
    if (textCandidate !== undefined) {
      textDelta = textCandidate
    } else if (
      typeof payload.t === 'string' &&
      !(['start', 'done', 'end', 'error', 'meta'].includes(payload.t) &&
        (id !== undefined || model !== undefined || finishReason !== undefined || billingReceipt !== undefined || payload.done !== undefined))
    ) {
      textDelta = payload.t
    }
    const thinkingCandidate = [payload.r, payload.rt, payload.reasoning, payload.reasoning_content].find(
      (v): v is string => typeof v === 'string'
    )
    if (thinkingCandidate !== undefined) {
      thinkingDelta = thinkingCandidate
    }
  }

  const done =
    payload.done === true ||
    payload.t === 'done' ||
    payload.t === 'end' ||
    finishReason !== undefined ||
    billingReceipt !== undefined

  return {
    compact: true,
    ...(id === undefined ? {} : { id }),
    ...(model === undefined ? {} : { model }),
    ...(textDelta === undefined ? {} : { textDelta }),
    ...(thinkingDelta === undefined ? {} : { thinkingDelta }),
    ...(finishReason === undefined ? {} : { finishReason }),
    ...(done ? { done: true } : {}),
    ...(usage === undefined ? {} : { usage }),
    ...(billingReceipt === undefined ? {} : { billingReceipt }),
    ...(error === undefined ? {} : { error }),
  }
}

export async function* readServerSentEvents(
  stream: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
  idleTimeoutMs = 0,
  budget: StreamBudgetOptions = {}
): AsyncGenerator<ServerSentEvent> {
  const reader = stream.getReader()
  // 取消原因在 abort 发生的**那一刻**读取：调用时就已中止的 signal 也有自己的 reason
  const onAbort = () => {
    reader.cancel(signal?.reason).catch(() => {})
  }
  signal?.addEventListener('abort', onAbort, { once: true })
  const aborted = (): boolean => signal?.aborted === true
  // TextDecoder 默认会去掉开头的 BOM；stream: true 保证多字节字符跨分片时不被截断
  const textDecoder = new TextDecoder()
  const decoder = new ServerSentEventDecoder()

  const idleBudget = budgetOf(idleTimeoutMs)
  const firstTokenBudget = budgetOf(budget.firstTokenMs)
  const totalBudget = budgetOf(budget.totalMs)
  const isKeepAlive = budget.isKeepAlive ?? defaultIsKeepAlive

  const startedAt = Date.now()
  /** 首字还没到：这段按首字预算计，一旦收到第一个有效事件就永久切到空闲口径 */
  let firstTokenPending = firstTokenBudget > 0
  const firstTokenDeadline = startedAt + firstTokenBudget
  /** 最后一次「有效进展」（非保活事件）的墙钟时刻。保活帧**不**推进它 */
  let lastProgressAt = startedAt
  const totalDeadline = totalBudget > 0 ? startedAt + totalBudget : 0

  /**
   * 读下一段数据，同时给这次等待套一个剩余预算。
   * 到点先判定超时、再断开连接：反过来会让 cancel 先把挂起的 read 结算成 done，
   * 上层会把它当成「流正常结束」而不是超时。
   */
  const readWithinBudget = async (
    budgetMs: number,
    makeError: () => Error
  ): Promise<ReadableStreamReadResult<Uint8Array>> => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(makeError())
        reader.cancel().catch(() => {})
      }, budgetMs)
    })
    try {
      return await Promise.race([reader.read(), expired])
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * 本次 read 最多能等多久、超时算哪一段。
   * 三段并列取**最小剩余值**，所以"谁先到期就报谁"是结构上保证的，不靠调用顺序。
   */
  const nextBudget = (): { ms: number; makeError: () => Error } | null => {
    const now = Date.now()
    const candidates: { ms: number; makeError: () => Error }[] = []
    if (totalBudget > 0) {
      candidates.push({
        ms: totalDeadline - now,
        makeError: () => new StreamTotalTimeoutError(totalBudget),
      })
    }
    if (firstTokenPending) {
      candidates.push({
        ms: firstTokenDeadline - now,
        makeError: () => new StreamFirstTokenTimeoutError(firstTokenBudget),
      })
    } else if (idleBudget > 0) {
      candidates.push({
        ms: idleBudget - (now - lastProgressAt),
        makeError: () => new StreamIdleTimeoutError(idleBudget),
      })
    }
    if (candidates.length === 0) {
      return null
    }
    return candidates.reduce((best, next) => (next.ms <= best.ms ? next : best))
  }

  let finished = false
  try {
    // 调用时就已中止：一个字节都不读，先断开连接再静默结束
    if (aborted()) {
      await reader.cancel(signal?.reason).catch(() => {})
      return
    }
    for (;;) {
      const next = nextBudget()
      if (next !== null && next.ms <= 0) {
        // 预算在两次 read 之间就耗尽了（数据一直在来但全都不算进展，或者刚被冻结过）
        throw next.makeError()
      }
      const { done, value } = next === null ? await reader.read() : await readWithinBudget(next.ms, next.makeError)
      // 每次 await 之后都重新确认：中止之后不再解析、不再产出
      if (aborted()) {
        return
      }
      if (done) {
        finished = true
        for (const event of decoder.push(textDecoder.decode())) {
          if (aborted()) {
            return
          }
          yield event
        }
        for (const event of decoder.end()) {
          if (aborted()) {
            return
          }
          yield event
        }
        return
      }
      // 一片可以解出多个事件：逐个产出前都再看一眼，abort 之后一条都不多给（C2）
      const events = decoder.push(textDecoder.decode(value, { stream: true }))
      /**
       * ★ 保活帧不续命：只有「至少一个非保活事件」才算这一轮有进展。
       * 注释行（`: keep-alive`）在 `processLine` 里返回 null，压根不进 `events`；
       * 这里处理的是 `event: ping` 这一种显式保活。
       */
      if (events.some((event) => !isKeepAlive(event))) {
        lastProgressAt = Date.now()
        firstTokenPending = false
      }
      for (const event of events) {
        if (aborted()) {
          return
        }
        yield event
      }
    }
  } finally {
    signal?.removeEventListener('abort', onAbort)
    if (!finished) {
      reader.cancel().catch(() => {})
    }
    reader.releaseLock()
  }
}
