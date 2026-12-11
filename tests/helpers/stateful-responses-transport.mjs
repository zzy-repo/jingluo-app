// Test host for the SDK's optional stateful round and post-persistence contract.
// Client production uses only sendStatelessRound; this host reuses its event bridge.
import { installTsResolve, loadTsModule } from './dom-env.mjs'

installTsResolve()
const { createStatelessResponsesChatTransport } = await loadTsModule('apps/mobile/src/shell/adapters/responsesTransport.ts')

export const createResponsesChatTransport = (input) => ({
  stream(request, cancel) {
    const state = { result: null, settledOnce: false, diagnostic: input.diagnostic }
    const transport = createStatelessResponsesChatTransport({
      streamBus: input.streamBus,
      diagnostic: input.diagnostic,
      prepare: async (incoming) => {
        const round = await input.toRoundRequest(incoming)
        state.gateway = typeof input.gateway === 'function' ? await input.gateway() : input.gateway
        return {
          request: round,
          gateway: {
            async sendStatelessRound(_payload, options) {
              state.result = await state.gateway.sendRound(round, { ...options, deferCommit: true })
              return state.result
            },
          },
        }
      },
    })
    const events = transport.stream(request, cancel)
    return {
      [Symbol.asyncIterator]: () => events[Symbol.asyncIterator](),
      settleTerminal: (settlement) => settleTerminal(state, settlement),
    }
  },
})

const settleTerminal = async (state, settlement) => {
  if (state.settledOnce) {
    state.diagnostic?.('round-settled', { ...settlement, dedupe: true })
    return
  }
  state.settledOnce = true

  const result = state.result
  const base = {
    ...settlement,
    mode: result?.mode ?? null,
    preparedReason: result?.reason ?? null,
    roundStatus: result?.status ?? null,
  }
  const pending = result?.pending
  if (pending === undefined) {
    // 网关没交回句柄（早退 / 未走到提交点）：没有可兑现的东西，如实说明，不做任何假设
    state.diagnostic?.('round-settled', { ...base, reason: 'no-pending' })
    return
  }
  try {
    const gateway = state.gateway
    const outcome = await gateway.commitPending(pending, {
      persisted: settlement.persisted,
      status: settlement.status,
    })
    state.diagnostic?.('round-settled', {
      ...base,
      reason: outcome.committed ? 'committed' : outcome.reason,
      responseId: outcome.committed ? outcome.responseId : null,
    })
  } catch (error) {
    // 兑现失败不能反过来影响用户可见结果：这一轮已经落盘，只是下一轮退回全量
    state.diagnostic?.('round-settled', {
      ...base,
      reason: 'commit-failed',
      detail: error instanceof Error ? error.message : String(error),
    })
  }
}


const { defaultBranchPathHasher } = await loadTsModule('apps/mobile/src/shell/adapters/chatDeps.ts')
const { assembleResponsesContext } = await loadTsModule('apps/mobile/src/shell/adapters/responsesRoundRequest.ts')
const { isOutboundImage } = await loadTsModule('apps/mobile/src/shell/adapters/responsesOutbound.ts')
const { mapRoundRequest } = await import('./stateful-responses-mapping.mjs')

/** 续接身份凑不齐 —— 只有这一种失败方式，且必须显式失败（见文件头）。 */
export class ResponsesRoundKeyUnavailable extends Error {
  constructor(missing) {
    // 只报「缺哪个维度」，不带任何 id / token / 正文
    super(`responses-key-unavailable: ${missing.join(',')}`)
    this.name = 'ResponsesRoundKeyUnavailable'
    this.missing = missing
  }
}

export const createResponsesRoundRequest =
  (deps) =>
  async (request) => {
    if (request.context.question.files?.some(isOutboundImage)) throw new Error('Stateful SDK fixture does not support images')
    const endpoint = deps.resolveEndpoint === undefined ? null : await deps.resolveEndpoint()

    const accountId = (deps.readAccountId() ?? '').trim()
    const endpointId = ((await deps.readEndpointId()) ?? '').trim()
    const sessionId = (request.context.sessionId ?? deps.readSessionId?.() ?? '').trim()
    const missing = []
    if (accountId === '') missing.push('accountId')
    if (endpointId === '') missing.push('endpointId')
    if (sessionId === '') missing.push('sessionId')
    if (missing.length > 0) throw new ResponsesRoundKeyUnavailable(missing)

    // 分支身份：本会话根 turn id 的指纹（与 `CompactionEpoch.branchPathHash` 同一哈希器）
    const rootTurnId = request.context.history[0]?.id ?? request.context.question.id
    const hasher = deps.compaction?.hasher ?? defaultBranchPathHasher
    const key = {
      accountId,
      endpointId,
      sessionId,
      branchId: hasher.hashTurnIds([rootTurnId]),
    }

    const { assembled, model, tools } = await assembleResponsesContext(deps, request, endpoint, sessionId)
    const mapped = mapRoundRequest({
      request,
      assembled,
      key,
      model,
      ...(tools === undefined ? {} : { tools }),
      // 分支换了就是新的 scope（branchId 变），所以这一维恒为 continue；
      // 真正的「能不能续」由 SDK 的指纹判定，不在这里猜。
      lineage: 'continue',
      allowIncremental: true,
    })
    return mapped.round
  }
