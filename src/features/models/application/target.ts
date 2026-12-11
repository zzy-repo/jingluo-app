/**
 * 「这次请求发到哪儿、用哪个模型」——select 与 probe 共用的一段判定。
 *
 * 为什么抽出来：两处各写一遍就会分叉（历史事故：设置页显示内置模型，实际请求用的是用户残留的
 * 旧值）。判定规则只有一份，select 在它之后落库，probe 在它之后发探测。
 */
import { ModelsError } from '../domain/errors.js'
import type { SourceFacts } from '../domain/sourceFacts.js'
import { givenField } from './facts.js'

export type TargetRequest = {
  readonly model?: string
  readonly baseUrl?: string
}

export type ResolvedTarget = {
  readonly baseUrl: string
  readonly model: string
  readonly explicitModel: boolean
}

export const resolveTarget = (facts: SourceFacts, request: TargetRequest, approvedManagedModel?: string): ResolvedTarget => {
  const wantedModel = givenField(request.model)
  const wantedBaseUrl = givenField(request.baseUrl)
  const isApprovedModel = wantedModel !== undefined && approvedManagedModel === wantedModel

  if (facts.locked && ((wantedModel !== undefined && !isApprovedModel) || wantedBaseUrl !== undefined)) {
    throw new ModelsError(
      'field-not-allowed',
      `来源 ${facts.sourceId} 的地址与模型由内置值钉死，不接受自填`
    )
  }

  if (wantedModel !== undefined && !isApprovedModel && !facts.userFields.includes('model')) {
    throw new ModelsError('field-not-allowed', `来源 ${facts.sourceId} 不接受自填模型`)
  }
  if (wantedBaseUrl !== undefined && !facts.userFields.includes('baseUrl')) {
    throw new ModelsError('field-not-allowed', `来源 ${facts.sourceId} 不接受自填地址`)
  }

  const model = wantedModel ?? facts.defaults.model
  if (model === undefined || model.trim() === '') {
    throw new ModelsError('field-required', `来源 ${facts.sourceId} 没有内置模型，必须由用户选择`)
  }

  const baseUrl = wantedBaseUrl ?? facts.defaults.baseUrl
  if (baseUrl === undefined || baseUrl.trim() === '') {
    throw new ModelsError('field-required', `来源 ${facts.sourceId} 没有内置地址，必须由用户填写`)
  }

  return { baseUrl, model, explicitModel: wantedModel !== undefined }
}
