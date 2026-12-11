/**
 * 后端压缩适配器（C3）：把「自有后端无状态压缩接口」包成 `CompactionPort`。
 *
 * 对应方案 §5.2 / §5.3 / §七 C3：
 *   · `POST {contextCompaction.baseUrl}{apiV1Prefix}{endpoint}`（`/api/v1/context/compact`）；
 *   · 头：`Authorization: Bearer <account_jwt>`、`Idempotency-Key: <64-hex sha256>`、`X-Client-Version`；
 *   · 端点、超时、退避与水位**全部来自 `config/endpoints.json` 的 `contextCompaction` 域**（D06 单一真源）；
 *   · 错误**分级**降级（§5.2 逐条实现，绝不「一锅端重试」）：
 *       401/403 → 鉴权失效，本轮降级（`authInvalid: true`，上层刷新账户态）；
 *       402     → **不重试**，标记该会话暂停后台压缩（`pauseBackgroundForSession: true`）；
 *       413     → 切片二分重试**一次**（两半各自单发，合并摘要）；
 *       429/5xx/timeout → 指数退避 + 熔断，退避耗尽后本轮降级；
 *       取消     → 立刻降级，不算失败、不重试。
 *
 * 本文件**只做编排**（M1 拆分后的边界）：请求怎么发在 `httpTransport.ts`，重试/熔断/分级在
 * `resilience.ts`，摘要解析与合并在 `summaryCodec.ts`，端点解析在 `endpoints.ts`，幂等键在 `idempotency.ts`。
 * 契约类型一个都不镜像，全部来自 `@jingluo/contracts/context`（全仓唯一真源）。
 *
 * 本层**不做**的事（§3.1 数据所有权）：不自选裁剪边界、不算水位、不落盘、不写 `Session/Message`。
 *
 * 五个分支的顺序有意为之：**先看能不能发（取消 / 熔断 / 没有令牌），再发，再分级**。
 * 反过来（先发再看）会让「取消」白打一次请求，「熔断」也挡不住雪崩。
 */
import {
  COMPACTION_ALGORITHM_VERSION,
  type CompactionCompactedResult,
  type CompactionExecuteInput,
  type CompactionExecuteResult,
  type CompactionPort,
  type CompactionSourceTurn,
} from '@jingluo/contracts/context'

import type { AdapterCancellation } from './cancellation.js'
import { buildCompactionUrl, resolveContextCompactionEndpoints } from './endpoints.js'
import { computeBisectionIdempotencyKey } from './idempotency.js'
import {
  describeCancellation,
  sendCompactRequest,
  type CompactAttempt,
  type CompactionJsonTransport,
} from './httpTransport.js'
import {
  backoffDelayMs,
  bisectionBudgetMs,
  buildDegradedResult,
  createCompactionCircuitBreaker,
  splitForBisection,
  waitOrCancel,
  type ClassifiedFailure,
  type CompactionLog,
} from './resilience.js'
import { mergeCompactedResults } from './summaryCodec.js'

export interface BackendCompactionAdapterDeps {
  readonly network: CompactionJsonTransport
  /** `config/endpoints.json` 的 `contextCompaction` 域（原始 JSON 即可，这里负责校验） */
  readonly endpoints: unknown
  /** 账户 JWT（F05）。空 = 本轮直接降级，不发注定 401 的请求 */
  readonly readAccessToken?: () => string | null
  /** `X-Client-Version`（装配层传 `__APP_VERSION__`；本层不认打包注入的全局） */
  readonly clientVersion?: string
  /** 算法版本（进请求体与幂等键；缺省取契约的 `COMPACTION_ALGORITHM_VERSION`） */
  readonly algorithmVersion?: string
  readonly nowMs?: () => number
  /** 退避等待（测试注入即刻返回并记账；生产不传走真实计时器） */
  readonly sleep?: (ms: number) => Promise<void>
  readonly log?: CompactionLog
}

export interface BackendCompactionAdapter extends CompactionPort {
  readonly kind: 'backend-service'
  /** 熔断是否处于打开状态（诊断与用例用） */
  readonly circuitOpen: boolean
}

export const createBackendCompactionAdapter = (deps: BackendCompactionAdapterDeps): BackendCompactionAdapter => {
  const endpoints = resolveContextCompactionEndpoints(deps.endpoints)
  const url = buildCompactionUrl(endpoints)
  // 契约常量（协议值只有一个来源）：它同时进请求体与幂等键，缺了服务端就选不到提示词模板
  const algorithmVersion = deps.algorithmVersion ?? COMPACTION_ALGORITHM_VERSION
  const now = deps.nowMs ?? (() => Date.now())
  const log: CompactionLog = deps.log ?? (() => undefined)
  const readAccessToken = deps.readAccessToken ?? (() => null)
  const clientVersion = (deps.clientVersion ?? '').trim()

  const circuit = createCompactionCircuitBreaker({ retry: endpoints.retry, now, log })

  /** 单发一枪（不重试、不二分）：全部「算不算失败」的归一在 `httpTransport.sendCompactRequest` */
  const fire = (
    input: CompactionExecuteInput,
    turns: readonly CompactionSourceTurn[],
    timeoutMs: number,
    cancel: AdapterCancellation,
    idempotencyKey: string
  ): Promise<CompactAttempt> =>
    sendCompactRequest({
      transport: deps.network,
      url,
      readAccessToken,
      clientVersion,
      algorithmVersion,
      input,
      turns,
      timeoutMs,
      idempotencyKey,
      cancel,
      log,
    })

  /**
   * 带指数退避的一枪序列（只有 429/5xx/timeout/network 才进重试，其余立刻返回）。
   *
   * 熔断的**计数粒度不在这里**：本函数只负责「这一次调用内发几枪」，失败计数由 `compact()` 在整次调用
   * 结束后 +1（见 `resilience.ts` 文件头 ①）。`probing === true` 表示本次是冷却期后的**半开探针**：
   * 只许一枪，失败立刻重新开闸且**不退避**（②）。
   */
  const attemptWithBackoff = async (
    input: CompactionExecuteInput,
    turns: readonly CompactionSourceTurn[],
    timeoutMs: number,
    cancel: AdapterCancellation,
    probing: boolean
  ): Promise<CompactAttempt> => {
    const limit = probing ? 1 : endpoints.retry.maxAttempts
    let last: CompactAttempt = {
      ok: false,
      failure: { reason: 'network', retryable: true },
      message: 'never attempted',
    }
    for (let attempt = 1; attempt <= limit; attempt += 1) {
      if (cancel.cancelled) {
        return {
          ok: false,
          failure: { reason: 'cancelled', retryable: false },
          message: describeCancellation(cancel, '取消：未发请求'),
        }
      }
      const current = await fire(input, turns, timeoutMs, cancel, input.idempotencyKey)
      if (current.ok) {
        return current
      }
      last = current
      if (!current.failure.retryable) {
        return current
      }
      if (probing) {
        circuit.recordFailure()
        log('compaction.breaker.probe-failed', { reason: current.failure.reason })
        return {
          ok: false,
          failure: { reason: 'circuit-open', retryable: false },
          message: '熔断探针失败：立即重新打开熔断，本轮不再重试（不退避）',
          retryAfterMs: circuit.retryAfterMs,
        }
      }
      if (attempt >= limit) {
        break
      }
      const delayMs = backoffDelayMs(attempt, endpoints.retry)
      log('compaction.retry', { attempt, delayMs, reason: current.failure.reason })
      const continued = await waitOrCancel(delayMs, cancel, deps.sleep)
      if (!continued) {
        return {
          ok: false,
          failure: { reason: 'cancelled', retryable: false },
          message: describeCancellation(cancel, '取消：退避中被撤掉'),
        }
      }
      // 并发调用可能已经把熔断打开：别为了「再试一次」白等一轮退避后才发现
      if (circuit.isOpen) {
        return {
          ok: false,
          failure: { reason: 'circuit-open', retryable: false },
          message: `熔断打开：${circuit.failures} 次连续失败`,
          retryAfterMs: circuit.retryAfterMs,
        }
      }
    }
    return last
  }

  /**
   * 413 专用路径：切片对半，两半**各单发一次**（不再退避、不再二分 —— 方案要求「重试一次」）。
   *
   * 为什么不复用 `attemptWithBackoff`：413 是「这段太大」而不是「服务端抖了」，退避重发同一段只会继续 413；
   * 而无限二分会把一次失败放大成 N 次计费请求。
   *
   * 两条审计修复落在这里：
   *   · **半成结果不许丢**：任一半成功就先留住。后半段失败时不能整次返回 `disabled` ——
   *     那一半已经扣过费了，丢了钱又丢了摘要。现在保留已成功的半段并如实标 `bisected: true`，
   *     同时把失败半段写进 `compaction.bisect.partial` 诊断日志（原因 / 留了几段 / 扣费凭据）；
   *   · **每半段前查总预算**：`bisectionBudgetMs` 只给两枪的时间，剩余不足就不再发第二枪
   *     （发出去也只会超时，还白扣一次费）。
   */
  const attemptWithBisection = async (
    input: CompactionExecuteInput,
    cancel: AdapterCancellation,
    timeoutMs: number
  ): Promise<CompactionExecuteResult> => {
    const halves = splitForBisection(input.turns)
    if (halves === null) {
      // 调用方只在 `turns.length >= 2` 时进来；这里兜一层，绝不静默发整段
      return buildDegradedResult({ reason: 'payload-too-large' }, '切片不足两轮，无法二分')
    }
    const deadlineMs = now() + bisectionBudgetMs(timeoutMs)
    const parts: CompactionCompactedResult[] = []

    const keepOrDegrade = (
      failure: ClassifiedFailure,
      message: string,
      retryAfterMs?: number
    ): CompactionExecuteResult => {
      if (parts.length === 0) {
        return buildDegradedResult(failure, message, retryAfterMs)
      }
      const kept = mergeCompactedResults(parts)
      log('compaction.bisect.partial', {
        reason: failure.reason,
        status: failure.status ?? null,
        keptHalves: parts.length,
        charged: kept.billing?.charged === true,
        requestIds: kept.billing?.requestId ?? null,
        message,
      })
      return kept
    }

    for (const [index, half] of halves.entries()) {
      const remainingMs = deadlineMs - now()
      if (remainingMs <= 0) {
        log('compaction.bisect.budget-exhausted', { index, keptHalves: parts.length })
        return keepOrDegrade({ reason: 'timeout', retryable: true }, '二分总预算耗尽：第二枪不发，本轮降级')
      }
      // 半段的幂等键必须与整段不同（否则服务端按整段键命中去重，第二半会拿回第一半的结果），
      // 但同一半段重试仍要稳定 → 由「整段键 + 半段序号 + 半段成员」确定性派生
      const halfKey = computeBisectionIdempotencyKey({
        baseKey: input.idempotencyKey,
        sliceIndex: index,
        turnIds: half.map((turn) => turn.turnId),
      })
      const shotTimeoutMs = Math.min(timeoutMs, remainingMs)
      log('compaction.bisect', { index, turns: half.length, shotTimeoutMs })
      const attempt = await fire(input, half, shotTimeoutMs, cancel, halfKey)
      if (!attempt.ok) {
        return keepOrDegrade(attempt.failure, attempt.message, attempt.retryAfterMs)
      }
      parts.push(attempt.value)
    }
    circuit.recordSuccess()
    return mergeCompactedResults(parts)
  }

  const compact = async (
    input: CompactionExecuteInput,
    cancel: AdapterCancellation
  ): Promise<CompactionExecuteResult> => {
    if (cancel.cancelled) {
      return buildDegradedResult(
        { reason: 'cancelled' },
        describeCancellation(cancel, '取消：未发请求')
      )
    }
    if (circuit.isOpen) {
      const retryAfterMs = circuit.retryAfterMs
      log('compaction.breaker.short-circuit', { retryAfterMs })
      return buildDegradedResult(
        { reason: 'circuit-open' },
        '熔断中：本轮直接降级（一条请求都没发）',
        retryAfterMs
      )
    }

    const probing = circuit.isHalfOpen
    const timeoutMs = input.phase === 'sync' ? endpoints.timeoutMs.sync : endpoints.timeoutMs.background
    const attempt = await attemptWithBackoff(input, input.turns, timeoutMs, cancel, probing)
    if (attempt.ok) {
      circuit.recordSuccess()
      return attempt.value
    }
    if (attempt.failure.reason === 'payload-too-large' && input.turns.length >= 2) {
      return await attemptWithBisection(input, cancel, timeoutMs)
    }
    // 熔断粒度 = **一次 compact 调用**（一次调用无论重试几次只 +1），且只记「服务不健康」那一类：
    // 401/402/413/协议错误都是确定性失败，把它们算进熔断只会让错误配置更快关停整条轨道
    if (attempt.failure.retryable) {
      circuit.recordFailure()
    }
    return buildDegradedResult(attempt.failure, attempt.message, attempt.retryAfterMs)
  }

  return {
    kind: 'backend-service',
    compact,
    get circuitOpen() {
      return circuit.isOpen
    },
  }
}
