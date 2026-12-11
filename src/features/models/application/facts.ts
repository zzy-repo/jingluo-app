/**
 * 用例共用的小工具：把「目录里没有这个来源」变成一次明确拒绝。
 *
 * 为什么不返回兜底来源：猜一个默认渠道会在用户看不出差别的情况下把请求发到另一个服务，
 * 那既是串号也是隐私问题。查不到就抛，由调用方决定界面怎么提示。
 */
import { ModelsError } from '../domain/errors.js'
import type { SourceFacts, SourceId } from '../domain/sourceFacts.js'
import type { ModelsDeps } from '../ports/index.js'

export const requireFacts = async (deps: ModelsDeps, sourceId: SourceId): Promise<SourceFacts> => {
  const facts = await deps.catalog.get(sourceId)
  if (facts === undefined) {
    throw new ModelsError('source-unknown', `来源 ${sourceId} 不在渠道目录里`)
  }
  return facts
}

/** 空白凭证与「没有凭证」等价：一个只含空格的值不可能通过鉴权，当成有 Key 会骗自己 */
export const isBlankSecret = (secret: string | null): boolean => secret === null || secret.trim() === ''

/** 用户给的字段值：只接受非空字符串，`''` 与未填等价（设置页清空输入框就是「没填」） */
export const givenField = (value: string | undefined): string | undefined => {
  if (value === undefined) {
    return undefined
  }
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}
