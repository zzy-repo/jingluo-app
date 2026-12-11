/**
 * 来源列表：设置页第一屏要的东西。
 *
 * 两条刻意为之的口径：
 * 1. **不回传凭证真值**，只回 `hasCredential`。界面上只需要「要不要提示重填」，
 *    把 Key 放进一个会被 console.log / 上报诊断的列表对象里，是最容易泄漏的一步。
 * 2. 能力位只列「目录里声明为 true 的那些名字」，键名从目录读，不在模块里枚举（D06）。
 */
import type { SourceId } from '../domain/sourceFacts.js'
import type { ModelsDeps } from '../ports/index.js'
import { isBlankSecret } from './facts.js'

export type SourceSummary = {
  readonly sourceId: SourceId
  readonly protocol: string
  readonly auth: string
  readonly userFields: readonly string[]
  readonly locked: boolean
  /** 该来源自己的槽里有没有凭证；真值不外传 */
  readonly hasCredential: boolean
  /** 已声明为可用的能力位名字（按字典序，保证同输入同输出） */
  readonly enabledCapabilities: readonly string[]
}

const enabledNames = (capabilities: Readonly<Record<string, boolean>>): readonly string[] =>
  Object.keys(capabilities)
    .filter((name) => capabilities[name] === true)
    .sort()

export const listSources = async (deps: ModelsDeps): Promise<readonly SourceSummary[]> => {
  const all = await deps.catalog.list()
  const summaries: SourceSummary[] = []
  for (const facts of all) {
    const secret = await deps.credentials.read(facts.sourceId)
    summaries.push({
      sourceId: facts.sourceId,
      protocol: facts.protocol,
      auth: facts.auth,
      userFields: [...facts.userFields],
      locked: facts.locked,
      hasCredential: !isBlankSecret(secret),
      enabledCapabilities: enabledNames(facts.capabilities),
    })
  }
  return summaries
}
