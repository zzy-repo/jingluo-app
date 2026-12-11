/**
 * 选择来源与模型：校验事实 → 解析目标 → 落库。
 *
 * 落库的只有一份（`SelectionStorePort`）。settings 那边不许再存一份模型当前值，
 * 否则「切了来源但模型还停在上一个来源」这类串号就会从数据层长出来。
 */
import type { ModelSelection, SourceId } from '../domain/sourceFacts.js'
import type { ModelsDeps } from '../ports/index.js'
import { givenField, requireFacts } from './facts.js'
import { resolveTarget, type TargetRequest } from './target.js'

export type SelectInput = TargetRequest & { readonly sourceId: SourceId }

export const select = async (deps: ModelsDeps, input: SelectInput): Promise<ModelSelection> => {
  const facts = await requireFacts(deps, input.sourceId)
  const model = givenField(input.model)
  const isManagedChoice = facts.locked && model !== undefined && givenField(input.baseUrl) === undefined
  const approvedModel = isManagedChoice && (await deps.readManagedModelIds?.(facts.sourceId))?.includes(model) ? model : undefined
  const target = resolveTarget(facts, input, approvedModel)
  const selection: ModelSelection = {
    sourceId: facts.sourceId,
    baseUrl: target.baseUrl,
    model: target.model,
    explicitModel: target.explicitModel,
  }
  await deps.selection.save(selection)
  return selection
}

/** 当前选择；没有就是 null（不发明一个默认来源：界面该显示「还没选」） */
export const currentSelection = async (deps: ModelsDeps): Promise<ModelSelection | null> =>
  deps.selection.read()
