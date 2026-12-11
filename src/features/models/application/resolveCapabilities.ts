/**
 * 能力矩阵：**原样回传目录里的那份**，一个键都不加。
 *
 * 为什么缺键不补 false：补默认值就等于在 feature 里又写一份能力表（D06 复本），
 * 目录以后新增能力位时两处必然不一致，而这类不一致只会在「开关点了不生效」时才被发现。
 * 读取的一方用 `capabilityOf()` 显式表达「未声明即不支持」这条口径。
 */
import type { SourceId } from '../domain/sourceFacts.js'
import type { ModelsDeps } from '../ports/index.js'
import { requireFacts } from './facts.js'

export type CapabilitySnapshot = {
  readonly sourceId: SourceId
  readonly capabilities: Readonly<Record<string, boolean>>
}

export const resolveCapabilities = async (
  deps: ModelsDeps,
  sourceId: SourceId
): Promise<CapabilitySnapshot> => {
  const facts = await requireFacts(deps, sourceId)
  return { sourceId: facts.sourceId, capabilities: { ...facts.capabilities } }
}

/** 读单个能力位：缺键 = 不支持。宁可不给入口，也不要乐观假设某个渠道支持某能力 */
export const capabilityOf = (snapshot: CapabilitySnapshot, name: string): boolean =>
  snapshot.capabilities[name] === true
