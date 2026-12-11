/**
 * 上下文压缩的移动端接线（C3）：**按模型来源选端口 + 前后台双轨调度**。
 *
 * ══════════════════════════════════════════════════════════════════════════════
 * V1（`feat/v1-consolidation`）：本文件在 `window-only` 模式下**整体短路**
 * ══════════════════════════════════════════════════════════════════════════════
 * 为什么关：第一版求稳。压缩（端云请求 / 度量 / 纪元 / 纠偏）与记忆都属于**增强能力** ——
 * 它们出问题时最坏的后果不是「少压一段」，而是主聊天链路被拖慢、被打死。V1 只要
 * **迟滞滑动窗口裁剪**这一件上下文策略，其余一律不进主链路：
 *   · `kind` 恒为 `'disabled'`：上层看到的就是「本平台没开压缩」，不需要第二套分支；
 *   · `afterSettle()` / `beforeSend()` **在发任何请求、读写任何存储之前**立即返回
 *     `skipped / port-disabled`（水位判定都不做：连「要不要压」这一步都不该发生）；
 *   · `cancelAll()` / `isBackgroundPaused()` / `whenIdle()` / `inFlight` **照旧可用**：
 *     上层（切号事务、删会话、用例）是无条件调用它们的，少一个就是运行期 TypeError。
 *
 * 怎么开（V2）：改 `@jingluo/contracts/contextMode` 的 `DEFAULT_CONTEXT_ENHANCEMENT_MODE`
 * （或由 `apps/mobile/src/shell/adapters/contextMode.ts` 装一个设置读口），
 * 本文件下半部分那套「端口选择 + 双轨调度 + 去重 + 402 只停后台」的逻辑**一行都没删**，
 * 开关一翻即按原样工作。也就是说：**代码是 V2 的资产，短路只是 V1 的接线**。
 *
 * 为什么短路点必须设在入口（而不是每个方法里各判一次）：入口判一次，就不可能漏掉某条新加的
 * 调用路径；判在方法里，下一个加方法的人一定会忘。

 * 两条轨道（方案 §2.2）：
 *   · 轨道 A（后台预压缩，默认路径）：`settle` 落盘后估算上下文过**预警水位（默认 70%）**，
 *     后台低优先级异步生成下一枚压缩纪元；下一轮直接命中，首字延迟 +0ms；
 *   · 轨道 B（发送前同步兜底）：发送前撞破**硬高水位（默认 90%）**，用短预算同步补一次；
 *     后端不可用 / 超时 / 402 一律确定性降级回 `contextBudget.ts` 窗口裁剪，绝不阻塞发送。
 *   两个水位都取自 `config/endpoints.json` 的 `contextCompaction.watermarks`（不在代码里写 0.7 / 0.9）。
 *
 * 三种端口（方案 §5.3）：
 *   · 官方账户 / 托管模型源 → `backend-service`（调 `/api/v1/context/compact`）；
 *   · BYOK 且用户打开「使用自定义模型压缩」→ `direct-model`（发往用户自己的端点，绝不打自有后端）；
 *   · BYOK 且开关关闭（**缺省**）→ `disabled`，一条请求都不发，纯走现有窗口裁剪。
 *
 * 三条调度纪律：
 *   1. **去重**：同一 `idempotencyKey`（= sha256(scopeId+sessionId+branchPathHash+algorithmVersion)）
 *      在途不重发、成功不重发；后台与同步撞车时同步那一侧「等后台」，不再发第二枪；
 *   2. **切号即撤**：`cancelAll()` 撤掉当前取消作用域（在途 HTTP 就地 abort）并换新纪元，
 *      同时清空去重与暂停标记 —— 上一个账号的分段绝不会串到新账号；
 *   3. **402 只停后台**：余额不足不重试，只把该会话标记为「暂停后台压缩」，同步兜底仍可一试
 *      （用户刚充值时不必等下一轮）。
 *
 * 依赖声明（M1 起）：类型一律来自契约真源 `@jingluo/contracts/context`（全仓唯一，本层**不镜像**
 * 任何端口 / 输入 / 结果形状）；实现来自 `@jingluo/infrastructure/providers/compaction`
 * （M1 把原来的两个上帝文件拆成 8 个子模块后，对外的唯一出口）。
 * 本文件只做「调度编排」，业务装配（`productionAssembly` / `chatDeps` / `accountScopeGuard`）属 Wave 2 的 M6。
 */
import {
  COMPACTION_ALGORITHM_VERSION,
  COMPACTION_SCHEMA_VERSION,
  type CompactionCompactedResult,
  type CompactionExecuteInput,
  type CompactionExecuteResult,
  type CompactionModelSource,
  type CompactionPhase,
  type CompactionPort,
  type CompactionSourceTurn,
  type ContextCompactionEndpoints,
} from '@jingluo/contracts/context'
import type { ContextEnhancementMode } from '@jingluo/contracts/contextMode'
import { readContextEnhancementMode } from './contextMode.js'
import {
  computeCompactionIdempotencyKey,
  createBackendCompactionAdapter,
  createCancellationScope,
  createDirectModelCompactionAdapter,
  resolveContextCompactionEndpoints,
  type AdapterCancellation,
  type CompactionJsonTransport,
  type DirectCompactionEndpoint,
} from '@jingluo/infrastructure/providers/compaction'
import { REASON, record as recordDiagnostic } from '../logging.js'

/**
 * 模型来源（`official` → 后端服务；`byok` → 直连用户端点或 `disabled`）。
 * 这里是**透传**契约的同一个类型，不为兼容再写一份字面量联合（那正是漂移的起点）。
 */
export type { CompactionModelSource }

/** 一次水位判定的全部输入（由聊天装配层在 `settle` 后 / 发送前喂进来） */
export interface CompactionWatermarkInput {
  /** 账号作用域（S06 / F11 双重隔离的一维，进幂等键） */
  readonly scopeId: string
  readonly sessionId: string
  /** 分支路径哈希（切分支 / 编辑 / 重生成都会变，旧纪元自动失效） */
  readonly branchPathHash: string
  /** 本次候选切片（通常是最旧的一段原文） */
  readonly turns: readonly CompactionSourceTurn[]
  /** 本地估算 token（只做水位触发，权威计数在后端） */
  readonly estimatedTokens: number
  /** 当前预算口径（与 `contextBudget.ts` 的 `maxTokens` 同一份） */
  readonly maxTokens: number
  readonly priorContextHint?: string
  readonly targetMaxTokens?: number
  readonly mode?: 'creative' | 'general' | 'coding'
  readonly locale?: string
}

/** 跳过的原因：不降级、不提示，只是「本轮不该压」 */
export type CompactionSkipReason = 'below-watermark' | 'port-disabled' | 'session-paused'

export type CompactionTrackResult =
  | CompactionExecuteResult
  | { readonly kind: 'skipped'; readonly reason: CompactionSkipReason }

export interface CompactionScheduleOutcome {
  readonly status: 'scheduled' | 'deduped' | 'skipped'
  readonly reason?: CompactionSkipReason
  readonly idempotencyKey?: string
}

/**
 * 一次成功压缩的通知载荷（M6 接线点 3 / 4 的落盘输入）。
 *
 * 为什么不直接回 `CompactionCompactedResult`：落盘成 `CompactionEpoch` 还差「被冻结的那一段是哪几轮」
 * 与三段作用域，它们都在 `input` 里。两件一起给，落盘方不必再去猜。
 */
export interface CompactionCompactedEvent {
  readonly input: CompactionExecuteInput
  readonly result: CompactionCompactedResult
}

export interface MobileCompactionWiring {
  readonly network: CompactionJsonTransport
  /** `config/endpoints.json` 的 `contextCompaction` 域（原始 JSON 即可） */
  readonly endpoints: unknown
  readonly modelSource: CompactionModelSource | (() => CompactionModelSource)
  /** 账户 JWT（官方账户模式）；回 null = 本轮降级，不发注定 401 的请求 */
  readonly readAccessToken?: () => string | null
  /** `X-Client-Version`（装配层传 `__APP_VERSION__`） */
  readonly clientVersion?: string
  /**
   * BYOK 是否打开「使用自定义模型压缩」。
   * **缺省关闭**：没接线就是「不发任何压缩请求」，隐私红线不给默认值留余地。
   */
  readonly useCustomCompactionModel?: () => boolean
  /** 用户自己配置的端点（现读；切来源后立刻生效） */
  readonly resolveByokEndpoint?: () => Promise<DirectCompactionEndpoint | null> | DirectCompactionEndpoint | null
  /** 静态的 BYOK 端点（`resolveByokEndpoint` 缺席时用） */
  readonly byokEndpoint?: DirectCompactionEndpoint
  readonly readByokApiKey?: () => Promise<string | null> | string | null
  readonly byokModel?: string | null
  readonly algorithmVersion?: string
  readonly nowMs?: () => number
  readonly sleep?: (ms: number) => Promise<void>
  readonly log?: (event: string, detail: Record<string, unknown>) => void
  readonly recordTelemetry?: typeof recordDiagnostic
  /**
   * 覆盖当前增强模式（**只给用例 / V2 显式开启用**）。
   *
   * 生产装配**一律不传**：不传就等于「以 `readContextEnhancementMode()` 为准」，
   * 那是唯一真源。留这个口是为了让 V2 那套双轨调度还能被用例直接测到 ——
   * 否则 V1 的短路会把整份 C3/C5 的断言一起挡在门外（只能靠改测试表达力来测 V2 逻辑）。
   */
  readonly mode?: ContextEnhancementMode
  /**
   * 一次压缩成功之后的旁路（M6：装配层据此把结果落成 `CompactionEpoch`）。
   *
   * **在把结果交回调用方之前 await 它**：这样「落盘先于引用」是结构性的 ——
   * 轨道 B（发送前同步兜底）返回时，纪元已经在库里，紧接着的 `listBySession` 就能读到；
   * 反过来（先回结果再异步落盘）会让同一轮装配读不到刚压好的摘要，等于白扣一次费。
   * 它抛错不算压缩失败（结果仍然有效），但**绝不能**被吞成「写成功了」：
   * 调度器只记日志，落盘方自己负责如实上报。
   */
  readonly onCompacted?: (event: CompactionCompactedEvent) => Promise<void> | void
}

export interface MobileCompactionDeps {
  /** 当前生效端口的类型（与 `CompactionPort.kind` 同义） */
  readonly kind: CompactionPort['kind']
  readonly endpoints: ContextCompactionEndpoints
  /** 轨道 A：`settle` 之后调用，达预警水位就异步预压缩（不阻塞返回） */
  afterSettle(input: CompactionWatermarkInput): Promise<CompactionScheduleOutcome>
  /** 轨道 B：发送之前调用，达硬高水位就同步兜底（短预算） */
  beforeSend(input: CompactionWatermarkInput): Promise<CompactionTrackResult>
  /** 账号切换 / 删会话：取消全部在途并换新纪元 */
  cancelAll(reason?: string): void
  /** 该会话是否因 402 暂停了后台压缩 */
  isBackgroundPaused(sessionId: string): boolean
  /** 等所有在途任务结算（账号切换前 / 用例断言用） */
  whenIdle(): Promise<void>
  readonly inFlight: number
}

const sessionScopeKey = (scopeId: string, sessionId: string): string => `${scopeId}\u0000${sessionId}`

const ratioOf = (input: CompactionWatermarkInput): number =>
  input.maxTokens > 0 ? input.estimatedTokens / input.maxTokens : 0

/**
 * `window-only` 的整份端口（V1）。**不解析端点、不建适配器、不建取消作用域**：
 * 这三件事本身没有任何副作用，但让它们跑起来就等于给「将来某处顺手发一枪」留了门。
 *
 * `endpoints` 用**惰性 getter**：契约要求这个字段存在，而 window-only 下它只可能被诊断代码读到。
 * 装配期就解析等于让一份配错的 `endpoints.json` 把 V1 的整个装配带走 —— 与
 * 「增强能力永远不许阻塞主链路（Fail-Open）」正好相反。
 */
const createWindowOnlyDeps = (
  wiring: MobileCompactionWiring,
  log: (event: string, detail: Record<string, unknown>) => void,
): MobileCompactionDeps => ({
  kind: 'disabled',
  get endpoints(): ContextCompactionEndpoints {
    return resolveContextCompactionEndpoints(wiring.endpoints)
  },
  // 两个轨道都**先返回再谈其它**：不读水位、不看存储、不发请求。
  afterSettle: async (_input) => {
    log('context.enhancement.skip', { track: 'afterSettle', mode: 'window-only' })
    return { status: 'skipped', reason: 'port-disabled' }
  },
  beforeSend: async (_input) => {
    log('context.enhancement.skip', { track: 'beforeSend', mode: 'window-only' })
    return { kind: 'skipped', reason: 'port-disabled' }
  },
  // 下面四个是**上层无条件调用**的口（切号事务 / 删会话 / 用例断言），必须保留可用性
  cancelAll: (reason) => {
    log('context.enhancement.cancel-all', { reason: reason ?? 'account-switch', mode: 'window-only' })
  },
  isBackgroundPaused: () => false,
  whenIdle: async () => undefined,
  get inFlight() {
    return 0
  },
})

const isStringArray = (value: unknown): boolean =>
  Array.isArray(value) && value.every((item) => typeof item === 'string')

const isValidEntityRefs = (value: unknown): boolean =>
  Array.isArray(value) &&
  value.every((item) =>
    typeof item === 'object' &&
    item !== null &&
    !Array.isArray(item) &&
    typeof (item as { id?: unknown }).id === 'string' &&
    typeof (item as { label?: unknown }).label === 'string')

const hasValidCompactionResponse = (data: unknown): boolean => {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return false
  const rec = data as Record<string, unknown>
  if (typeof rec.renderedBlock !== 'string' || rec.renderedBlock.trim() === '') return false
  if (typeof rec.algorithmVersion !== 'string' || rec.algorithmVersion === '') return false
  const summary = rec.summary
  if (typeof summary !== 'object' || summary === null || Array.isArray(summary)) return false
  const s = summary as Record<string, unknown>
  return (
    isStringArray(s.establishedFacts) &&
    isStringArray(s.timelineEvents) &&
    isStringArray(s.openThreads) &&
    isValidEntityRefs(s.referencedEntities) &&
    isStringArray(s.styleConstraints)
  )
}

const injectCompactionFeatureBody = (body: string | undefined): string | undefined => {
  if (body === undefined) return undefined
  try {
    const parsed: unknown = JSON.parse(body)
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return JSON.stringify({ ...parsed, feature: 'compaction' })
    }
  } catch {
    // 非 JSON 保持原样透传
  }
  return body
}

const wrapBuiltinCompactionTransport = (
  transport: CompactionJsonTransport,
  log: (event: string, detail: Record<string, unknown>) => void,
  recordTelemetry: typeof recordDiagnostic,
): CompactionJsonTransport => ({
  fetchJson: async <T = unknown>(
    request: Parameters<CompactionJsonTransport['fetchJson']>[0],
    options?: Parameters<CompactionJsonTransport['fetchJson']>[1],
  ) => {
    const nextRequest = {
      ...request,
      headers: {
        ...request.headers,
        'X-Jingluo-Feature': 'compaction',
      },
      ...(request.body === undefined ? {} : { body: injectCompactionFeatureBody(request.body) }),
    }
    const response = await transport.fetchJson<T>(nextRequest, options)
    if (response.status >= 200 && response.status < 300 && !hasValidCompactionResponse(response.data)) {
      const dataObj = typeof response.data === 'object' && response.data !== null
        ? (response.data as Record<string, unknown>)
        : undefined
      const billing = typeof dataObj?.billing === 'object' && dataObj.billing !== null
        ? (dataObj.billing as Record<string, unknown>)
        : undefined
      const headerReqId = response.headers['x-request-id'] ?? response.headers['x-client-request-id']
      const bodyReqId = typeof billing?.requestId === 'string' ? billing.requestId : undefined
      const requestId = (headerReqId ?? bodyReqId)?.trim() || undefined
      log('billing.compaction.discarded', {
        status: response.status,
        ...(requestId === undefined ? {} : { requestId }),
      })
      recordTelemetry('warning', 'warn', 'billing.compaction.discarded', {
        stage: 'chat.request',
        event: 'billing.compaction.discarded',
        reason: REASON.responseInvalid,
        upstreamCode: 'compaction_discarded',
        status: response.status,
        ...(requestId === undefined ? {} : { requestId }),
      })
    }
    return response
  },
})

export const createMobileCompactionDeps = (wiring: MobileCompactionWiring): MobileCompactionDeps => {
  /**
   * V1 的唯一短路点：模式在**入口**现读一次（`wiring.mode` 只给用例 / V2 显式开启）。
   * 读口永不抛（见 `./contextMode`），所以这里不需要 try/catch —— 也不需要「读失败就放行」。
   */
  const mode = wiring.mode ?? readContextEnhancementMode()
  if (mode === 'window-only') {
    const windowOnlyLog = wiring.log ?? (() => undefined)
    windowOnlyLog('context.enhancement.window-only', { mode })
    return createWindowOnlyDeps(wiring, windowOnlyLog)
  }
  const endpoints = resolveContextCompactionEndpoints(wiring.endpoints)
  // 算法版本只有契约一个真源：它同时进幂等键与请求体（`COMPACTION_ALGORITHM_VERSION`）
  const algorithmVersion = wiring.algorithmVersion ?? COMPACTION_ALGORITHM_VERSION
  const log = wiring.log ?? (() => undefined)
  const recordTelemetry = wiring.recordTelemetry ?? recordDiagnostic

  const scope = createCancellationScope()
  let cancellation: AdapterCancellation = scope.cancellation

  /** 在途任务（键 = 幂等键）：去重与「同步等后台」都靠它 */
  const pending = new Map<string, Promise<CompactionExecuteResult>>()
  /**
   * 已成功的结果（键 = 幂等键）：同一分段不重发（进程内；跨进程幂等由服务端的 `Idempotency-Key` 兜）。
   * 存**结果**而不只是键：轨道 B（`beforeSend`）撞到后台已完成的分段时，可以直接把那份结果交给本轮，
   * 而不是再发一枪 —— 原来只存键，`beforeSend` 查不到，于是同一个分段被压了两次（一次扣费一次白扣）。
   */
  const completedByKey = new Map<string, CompactionExecuteResult>()
  /** 被 402 暂停后台压缩的会话 */
  const pausedSessions = new Set<string>()

  const backend = createBackendCompactionAdapter({
    network: wrapBuiltinCompactionTransport(wiring.network, log, recordTelemetry),
    endpoints,
    ...(wiring.readAccessToken === undefined ? {} : { readAccessToken: wiring.readAccessToken }),
    ...(wiring.clientVersion === undefined ? {} : { clientVersion: wiring.clientVersion }),
    algorithmVersion,
    ...(wiring.nowMs === undefined ? {} : { nowMs: wiring.nowMs }),
    ...(wiring.sleep === undefined ? {} : { sleep: wiring.sleep }),
    log,
  })

  const byokEndpoint: DirectCompactionEndpoint | null = wiring.byokEndpoint ?? null
  const direct = createDirectModelCompactionAdapter({
    network: wiring.network,
    ...(wiring.resolveByokEndpoint === undefined && byokEndpoint === null
      ? {}
      : {
          resolveEndpoint: () =>
            wiring.resolveByokEndpoint === undefined
              ? byokEndpoint
              : wiring.resolveByokEndpoint(),
        }),
    ...(wiring.readByokApiKey === undefined ? {} : { readApiKey: wiring.readByokApiKey }),
    ...(wiring.byokModel === undefined ? {} : { model: wiring.byokModel }),
    // 超时**按轨道选档**：同步兜底必须用短档（12s），否则一次 `beforeSend` 会把聊天发送拖到 45s；
    // 后台预压缩才用长档。原来这里固定用 background，等于让同步轨道吃了长档 —— 超时保护形同虚设。
    timeoutMs: (input) => (input.phase === 'sync' ? endpoints.timeoutMs.sync : endpoints.timeoutMs.background),
    algorithmVersion,
    log,
  })

  /** BYOK 开关关闭时注入的端口：语义上「本轮压缩不可用」，一条请求都不发 */
  const disabledPort: CompactionPort = {
    kind: 'disabled',
    compact: async () => ({
      kind: 'disabled',
      reason: 'not-configured',
      message: '当前模型来源未启用压缩（BYOK 未打开「使用自定义模型压缩」），本轮走窗口裁剪',
    }),
  }

  const resolveSource = (): CompactionModelSource =>
    typeof wiring.modelSource === 'function' ? wiring.modelSource() : wiring.modelSource

  const resolvePort = (): CompactionPort => {
    if (resolveSource() === 'official') {
      return backend
    }
    // Production does not wire the legacy BYOK generation adapter. An opt-in
    // setting alone does not grant that capability or permit a network call.
    const hasByokEndpoint = wiring.resolveByokEndpoint !== undefined || byokEndpoint !== null
    const useCustom = wiring.useCustomCompactionModel?.() ?? false
    return hasByokEndpoint && useCustom ? direct : disabledPort
  }

  const buildInput = (input: CompactionWatermarkInput, phase: CompactionPhase): CompactionExecuteInput => ({
    idempotencyKey: computeCompactionIdempotencyKey({
      scopeId: input.scopeId,
      sessionId: input.sessionId,
      branchPathHash: input.branchPathHash,
      algorithmVersion,
    }),
    scopeId: input.scopeId,
    sessionId: input.sessionId,
    branchPathHash: input.branchPathHash,
    turns: input.turns,
    ...(input.priorContextHint === undefined ? {} : { priorContextHint: input.priorContextHint }),
    targetMaxTokens: input.targetMaxTokens ?? endpoints.targetMaxTokens,
    mode: input.mode ?? 'general',
    locale: input.locale ?? 'zh-CN',
    schemaVersion: COMPACTION_SCHEMA_VERSION,
    phase,
  })

  /**
   * 起一个任务并登记到 `pending`。书签（成功 / 402 暂停）都在结算时写。
   * 端口实现不应抛错，但装一层兜底：调度器绝不能因为某个端口写错就炸掉聊天主链路。
   */
  const start = (
    port: CompactionPort,
    input: CompactionExecuteInput,
    sessionKey: string
  ): Promise<CompactionExecuteResult> => {
    const task = port
      .compact(input, cancellation)
      .catch(
        (error: unknown): CompactionExecuteResult => ({
          kind: 'disabled',
          reason: 'network',
          message: error instanceof Error ? error.message : String(error),
        })
      )
      .then(async (result) => {
        if (result.kind === 'compacted') {
          completedByKey.set(input.idempotencyKey, result)
          // 先落盘（`onCompacted`）再把这个 promise 结算给调用方：durable-write-before-reference
          const hook = wiring.onCompacted
          if (hook !== undefined) {
            try {
              await hook({ input, result })
            } catch (error) {
              // 落盘失败 ≠ 压缩失败（结果本身有效），但**也绝不等于写成功了**：
              // 如实记一笔，让下一次读库的人自己发现「这段还没被冻结」。
              log('compaction.compacted.persist-failed', {
                sessionId: input.sessionId,
                idempotencyKey: input.idempotencyKey,
                detail: error instanceof Error ? error.message : String(error),
              })
            }
          }
        } else if (result.pauseBackgroundForSession === true) {
          pausedSessions.add(sessionKey)
          log('compaction.background.paused', { sessionId: input.sessionId, reason: result.reason })
        } else {
          log('compaction.track.degraded', { sessionId: input.sessionId, reason: result.reason })
        }
        return result
      })
      .finally(() => {
        pending.delete(input.idempotencyKey)
      })
    pending.set(input.idempotencyKey, task)
    return task
  }

  const withinBudget = async (
    task: Promise<CompactionExecuteResult>,
    ms: number
  ): Promise<CompactionExecuteResult | null> => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const budget = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), ms)
    })
    try {
      return await Promise.race([task, budget])
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer)
      }
    }
  }

  const afterSettle = async (input: CompactionWatermarkInput): Promise<CompactionScheduleOutcome> => {
    if (ratioOf(input) < endpoints.watermarks.backgroundRatio) {
      return { status: 'skipped', reason: 'below-watermark' }
    }
    const port = resolvePort()
    if (port.kind === 'disabled') {
      return { status: 'skipped', reason: 'port-disabled' }
    }
    const sessionKey = sessionScopeKey(input.scopeId, input.sessionId)
    if (pausedSessions.has(sessionKey)) {
      return { status: 'skipped', reason: 'session-paused' }
    }
    const executeInput = buildInput(input, 'background')
    if (pending.has(executeInput.idempotencyKey) || completedByKey.has(executeInput.idempotencyKey)) {
      log('compaction.background.deduped', {
        sessionId: input.sessionId,
        idempotencyKey: executeInput.idempotencyKey,
      })
      return { status: 'deduped', idempotencyKey: executeInput.idempotencyKey }
    }
    start(port, executeInput, sessionKey)
    log('compaction.background.scheduled', {
      sessionId: input.sessionId,
      idempotencyKey: executeInput.idempotencyKey,
      ratio: ratioOf(input),
    })
    return { status: 'scheduled', idempotencyKey: executeInput.idempotencyKey }
  }

  const beforeSend = async (input: CompactionWatermarkInput): Promise<CompactionTrackResult> => {
    if (ratioOf(input) < endpoints.watermarks.syncRatio) {
      return { kind: 'skipped', reason: 'below-watermark' }
    }
    const port = resolvePort()
    if (port.kind === 'disabled') {
      return { kind: 'skipped', reason: 'port-disabled' }
    }
    const executeInput = buildInput(input, 'sync')
    // 后台已经把**同一分段**压好了：直接命中那份结果，绝不再发第二枪（幂等键相同 ⇒ 服务端会认同一段，
    // 重发一次不是「更稳」，而是白扣一次费 + 本轮多等一个网络往返）
    const completed = completedByKey.get(executeInput.idempotencyKey)
    if (completed !== undefined) {
      log('compaction.sync.deduped', {
        sessionId: input.sessionId,
        idempotencyKey: executeInput.idempotencyKey,
      })
      return completed
    }
    const existing = pending.get(executeInput.idempotencyKey)
    if (existing !== undefined) {
      // 后台正在压同一分段：等它，但只用同步预算等。超时也绝不阻塞发送，直接降级。
      const waited = await withinBudget(existing, endpoints.timeoutMs.sync)
      if (waited !== null) {
        return waited
      }
      log('compaction.sync.waited-out', { sessionId: input.sessionId })
      return {
        kind: 'disabled',
        reason: 'timeout',
        message: '后台预压缩未在同步预算内完成，本轮降级为窗口裁剪',
      }
    }
    return await start(port, executeInput, sessionScopeKey(input.scopeId, input.sessionId))
  }

  const cancelAll = (reason?: string): void => {
    log('compaction.cancel-all', { reason: reason ?? 'account-switch', inFlight: pending.size })
    scope.cancel(reason ?? 'account-switch')
    completedByKey.clear()
    pausedSessions.clear()
    cancellation = scope.reset()
  }

  return {
    get kind() {
      return resolvePort().kind
    },
    endpoints,
    afterSettle,
    beforeSend,
    cancelAll,
    isBackgroundPaused: (sessionId) => {
      for (const key of pausedSessions) {
        if (key.endsWith(`\u0000${sessionId}`)) {
          return true
        }
      }
      return false
    },
    whenIdle: async () => {
      while (pending.size > 0) {
        await Promise.allSettled([...pending.values()])
      }
    },
    get inFlight() {
      return pending.size
    },
  }
}
