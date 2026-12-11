/**
 * 用例用的内存端口实现（**不接生产**）。
 *
 * 为什么放在模块里而不是用例里：三个用例（listSources / probe / select）要能在同一条测试里
 * 串起来跑，替身必须共享同一份内存状态；散在用例里各建一份 Map 就测不出「凭证串槽」。
 *
 * 替身刻意做成**按来源分槽**：如果被测代码试图从别的槽拿 Key，表现就是 `credential-missing`，
 * 而不是悄悄成功——这正是要守的那条线。
 */
import type { ModelSelection, SourceFacts, SourceId } from '../domain/sourceFacts.js'
import type { ModelsDeps, ProbeRequest } from './index.js'

export type ModelsFake = {
  readonly deps: ModelsDeps
  /** 按来源分槽的假凭证库（用例直接写它来模拟「只给 A 存了 Key」） */
  readonly secrets: Map<SourceId, string>
  /** 探测请求原文：用例据此断言「发出去的只有该来源的 Key」 */
  readonly probeCalls: ProbeRequest[]
  readonly savedSelections: ModelSelection[]
  /** 让下一次探测失败（验证失败是 fail-closed 的结果，而不是假装成功） */
  failNextProbe(reason: string): void
}

export const createModelsFake = (sources: readonly SourceFacts[] = []): ModelsFake => {
  const catalogById = new Map<SourceId, SourceFacts>(sources.map((facts) => [facts.sourceId, facts]))
  const secrets = new Map<SourceId, string>()
  const probeCalls: ProbeRequest[] = []
  const savedSelections: ModelSelection[] = []
  let currentSelection: ModelSelection | null = null
  let pendingProbeFailure: string | null = null

  const deps: ModelsDeps = {
    catalog: {
      list: async () => [...catalogById.values()],
      get: async (sourceId) => catalogById.get(sourceId),
    },
    credentials: {
      read: async (sourceId) => secrets.get(sourceId) ?? null,
      write: async (sourceId, secret) => {
        secrets.set(sourceId, secret)
      },
      erase: async (sourceId) => {
        secrets.delete(sourceId)
      },
    },
    transport: {
      probe: async (request) => {
        probeCalls.push(request)
        if (pendingProbeFailure !== null) {
          const reason = pendingProbeFailure
          pendingProbeFailure = null
          return { ok: false, reason }
        }
        return { ok: true, latencyMs: request.model.length }
      },
    },
    selection: {
      read: async () => currentSelection,
      save: async (selection) => {
        currentSelection = selection
        savedSelections.push(selection)
      },
    },
  }

  return {
    deps,
    secrets,
    probeCalls,
    savedSelections,
    failNextProbe: (reason) => {
      pendingProbeFailure = reason
    },
  }
}
