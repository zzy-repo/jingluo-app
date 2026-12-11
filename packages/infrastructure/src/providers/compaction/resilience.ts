/**
 * 韧性层（C3）：熔断、指数退避、可取消等待、HTTP 错误分级、413 二分的时间预算。
 *
 * 职责与边界：
 *   · 只做「这一枪该不该发 / 发了之后算哪一档失败」的判定，**不发请求**（发请求在 `httpTransport.ts`），
 *     也不装配成功结果（在 `backendAdapter.ts`）。于是每条策略都能用假时钟 / 假 sleep 逐字断言；
 *   · 错误分级只看 `kind` / `status`，不依赖具体错误类 —— 端口契约（`NetworkPort`）承诺的就是这两个字段；
 *   · 三条语义在这里定型（都是审计发现过的真实缺陷）：
 *     ① **熔断按「一次 compact 调用」计失败**：一次调用无论重试几次只 +1。按单次重试计数时，
 *        `maxAttempts=3` + `breakerThreshold=3` 会让**一次 5xx** 就打满阈值 —— 熔断器变成重试器的分身，
 *        一次抖动能把整条轨道关停一分钟；
 *     ② **半开探针失败不退避**：冷却期结束后的第一枪是探针，失败即刻重新开闸返回 `circuit-open`。
 *        先 `waitOrCancel(delayMs)` 再查熔断是白等一轮（延迟已经花掉了，该省的是用户的等待）；
 *     ③ **二分要盯总预算**：413 只发两枪，第二枪前先看剩余时间，超了就不发（见 `bisectionBudgetMs`）。
 */
import type {
  CompactionDegradeReason,
  CompactionDegradedResult,
  ContextCompactionEndpoints,
} from '@jingluo/contracts/context'

import type { AdapterCancellation } from './cancellation.js'

/** 适配器统一的日志口：事件名 + 结构化明细（不塞堆栈、不塞原始响应体） */
export type CompactionLog = (event: string, detail: Record<string, unknown>) => void

/** 端口错误 → 只挑「是什么 + 什么状态码」两个字段（不依赖具体错误类，替身也能造） */
export interface TransportFailure {
  readonly kind: string
  readonly status?: number
}

export const readTransportFailure = (error: unknown): TransportFailure | null => {
  if (typeof error !== 'object' || error === null) {
    return null
  }
  const candidate = error as { kind?: unknown; status?: unknown }
  if (typeof candidate.kind !== 'string') {
    return null
  }
  return { kind: candidate.kind, status: typeof candidate.status === 'number' ? candidate.status : undefined }
}

/** 一次失败的归类结果：`reason` 给上层 UX，`retryable` 给退避循环 */
export interface ClassifiedFailure {
  readonly reason: CompactionDegradeReason
  readonly retryable: boolean
  readonly status?: number
}

/** HTTP 状态码 → 分档（401/402/413 一律不重试：重试只会重复烧钱或被拒） */
export const classifyStatus = (status: number): ClassifiedFailure => {
  if (status === 401 || status === 403) {
    return { reason: 'auth-invalid', retryable: false, status }
  }
  if (status === 402) {
    return { reason: 'insufficient-credit', retryable: false, status }
  }
  if (status === 413) {
    return { reason: 'payload-too-large', retryable: false, status }
  }
  if (status === 429) {
    return { reason: 'rate-limited', retryable: true, status }
  }
  if (status >= 500) {
    return { reason: 'server-error', retryable: true, status }
  }
  // 其余 4xx（400 / 404 / 422 …）：确定性失败，重试只会重复烧钱，按协议错误降级
  return { reason: 'protocol', retryable: false, status }
}

/**
 * 抛出来的错误 → 分档。`cancelled` 优先：取消不是失败，绝不能被当成 5xx 去退避重发。
 * 传 `AdapterCancellation`（而不是布尔）是为了让「谁撤的」也能进日志。
 */
export const classifyFailure = (error: unknown, cancel: AdapterCancellation): ClassifiedFailure => {
  if (cancel.cancelled) {
    return { reason: 'cancelled', retryable: false }
  }
  const failure = readTransportFailure(error)
  if (failure === null) {
    return { reason: 'network', retryable: true }
  }
  if (failure.kind === 'http-status') {
    return failure.status === undefined ? { reason: 'network', retryable: true } : classifyStatus(failure.status)
  }
  if (failure.kind === 'timeout') {
    return { reason: 'timeout', retryable: true }
  }
  if (failure.kind === 'aborted') {
    return { reason: 'cancelled', retryable: false }
  }
  if (failure.kind === 'protocol') {
    return { reason: 'protocol', retryable: false }
  }
  return { reason: 'network', retryable: true }
}

/** 分类结果 → 契约的降级结果（`disabled` 语义：上层走既有窗口裁剪，绝不阻塞发送） */
export const buildDegradedResult = (
  failure: { readonly reason: CompactionDegradeReason; readonly status?: number },
  message: string,
  retryAfterMs?: number
): CompactionDegradedResult => ({
  kind: 'disabled',
  reason: failure.reason,
  message,
  ...(failure.status === undefined ? {} : { status: failure.status }),
  ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
  ...(failure.reason === 'auth-invalid' ? { authInvalid: true } : {}),
  // 402 的唯一特别处理：不重试 + 标记该会话暂停后台压缩（§5.2）
  ...(failure.reason === 'insufficient-credit' ? { pauseBackgroundForSession: true } : {}),
})

/** 指数退避：`baseDelayMs` 起，逐次翻倍，`maxDelayMs` 封顶（档位全部来自配置） */
export const backoffDelayMs = (attempt: number, retry: ContextCompactionEndpoints['retry']): number =>
  Math.min(retry.baseDelayMs * 2 ** (attempt - 1), retry.maxDelayMs)

/**
 * 可取消等待：返回 `true` = 等满了可以继续；`false` = 期间被撤掉（立刻降级，不许把等待拖到自然结束）。
 * `sleep` 是测试注入的「即刻返回并记账」版本；生产不传就走真实计时器。
 */
export const waitOrCancel = async (
  ms: number,
  cancel: AdapterCancellation,
  sleep?: (ms: number) => Promise<void>
): Promise<boolean> => {
  if (cancel.cancelled) {
    return false
  }
  if (sleep !== undefined) {
    await sleep(ms)
    return !cancel.cancelled
  }
  return await new Promise<boolean>((resolve) => {
    let off: () => void = () => undefined
    const cleanup = (): void => {
      clearTimeout(timer)
      off()
    }
    const timer = setTimeout(() => {
      cleanup()
      resolve(true)
    }, ms)
    off = cancel.onCancel(() => {
      cleanup()
      resolve(false)
    })
  })
}

/**
 * 熔断器（三态：闭合 / 打开 / 半开）。
 *
 * 计失败粒度是**一次 compact 调用**，不是单次 HTTP 重试 —— 见文件头 ①。
 */
export interface CompactionCircuitBreaker {
  /** 熔断打开且仍在冷却期：一条请求都不发 */
  readonly isOpen: boolean
  /** 冷却已到但计数仍超阈值：下一次是**探针**（只许一枪，失败立刻重新开闸） */
  readonly isHalfOpen: boolean
  /** 距离冷却结束还有多久（打开时 > 0；其余情形 0） */
  readonly retryAfterMs: number
  readonly failures: number
  recordSuccess(): void
  recordFailure(): void
}

export const createCompactionCircuitBreaker = (args: {
  readonly retry: ContextCompactionEndpoints['retry']
  readonly now: () => number
  readonly log: CompactionLog
}): CompactionCircuitBreaker => {
  const { breakerThreshold, breakerCooldownMs } = args.retry
  let failures = 0
  let openUntilMs = 0

  return {
    get failures() {
      return failures
    },
    get isOpen() {
      return failures >= breakerThreshold && args.now() < openUntilMs
    },
    get isHalfOpen() {
      return failures >= breakerThreshold && args.now() >= openUntilMs
    },
    get retryAfterMs() {
      return failures >= breakerThreshold ? Math.max(0, openUntilMs - args.now()) : 0
    },
    recordSuccess: () => {
      failures = 0
      openUntilMs = 0
    },
    recordFailure: () => {
      failures += 1
      if (failures >= breakerThreshold) {
        openUntilMs = args.now() + breakerCooldownMs
        args.log('compaction.breaker.open', { failures, cooldownMs: breakerCooldownMs })
      }
    },
  }
}

/**
 * 413 二分：切片对半切开（前半优先吃满，奇数时多的一轮留在前半）。
 * 少于两轮时返回 `null` —— 没法二分，调用方直接降级（无限二分等于把一次失败放大成 N 次计费）。
 */
export const splitForBisection = <T>(items: readonly T[]): readonly [readonly T[], readonly T[]] | null => {
  if (items.length < 2) {
    return null
  }
  const mid = Math.ceil(items.length / 2)
  return [items.slice(0, mid), items.slice(mid)]
}

/** 二分的总时间预算：只有两枪，每枪按档位超时算（第二枪前必须还有剩余，见文件头 ③） */
export const bisectionBudgetMs = (timeoutMs: number): number => timeoutMs * 2
