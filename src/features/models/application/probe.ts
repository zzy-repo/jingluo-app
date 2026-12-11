/**
 * 探测一个来源能不能用。
 *
 * 关键口径：**只从该来源自己的槽取凭证**。取不到就抛 `credential-missing`，
 * 不回落到「别的来源的 Key」或「上一次用过的 Key」——那既会打错服务，也会把 A 的凭证
 * 发给 B 的端点。探测失败（网络/鉴权被拒）是正常的领域结果（`ok: false`），
 * 与「本地就没有 Key」这种拒绝区分开。
 */
import type { SourceId } from '../domain/sourceFacts.js'
import type { ModelsDeps } from '../ports/index.js'
import { ModelsError } from '../domain/errors.js'
import { isBlankSecret, requireFacts } from './facts.js'
import { resolveTarget, type TargetRequest } from './target.js'

export type ProbeInput = TargetRequest & { readonly sourceId: SourceId }

export type ProbeOutcome =
  | {
      readonly ok: true
      readonly sourceId: SourceId
      readonly model: string
      readonly latencyMs: number
    }
  | { readonly ok: false; readonly sourceId: SourceId; readonly model: string; readonly reason: string }

export const probe = async (deps: ModelsDeps, input: ProbeInput): Promise<ProbeOutcome> => {
  const facts = await requireFacts(deps, input.sourceId)

  const secret = await deps.credentials.read(facts.sourceId)
  if (isBlankSecret(secret) || secret === null) {
    throw new ModelsError('credential-missing', `来源 ${facts.sourceId} 还没有凭证`)
  }

  // 只解析目标，不落库：探测不该改变「当前选择」
  const target = resolveTarget(facts, input)
  const result = await deps.transport.probe({
    sourceId: facts.sourceId,
    baseUrl: target.baseUrl,
    model: target.model,
    auth: facts.auth,
    protocol: facts.protocol,
    secret,
  })

  return result.ok
    ? { ok: true, sourceId: facts.sourceId, model: target.model, latencyMs: result.latencyMs }
    : { ok: false, sourceId: facts.sourceId, model: target.model, reason: result.reason }
}
