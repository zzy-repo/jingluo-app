import type { ModelDetails } from '../api/modelPayload.js'
import type { NetworkPort } from './port.js'
import { createNetworkNetProbe } from './probe.js'

export type { ModelDetails, NetworkPort }
export {
  createModelPricingDirectory,
  type ModelPricingBadge,
  type ModelPricingBrand,
  type ModelPricingDirectoryResult,
  type ModelPricingEntry,
  type ModelPricingQuote,
  type ReadModelPricingDirectory,
} from './modelPricingDirectory.js'

export interface ManagedModelDirectoryResult {
  readonly options: readonly string[]
  readonly modelDetails?: ReadonlyMap<string, ModelDetails>
  readonly billingMultipliers?: ReadonlyMap<string, number>
  readonly retryable?: boolean
  readonly status?: 'ready' | 'failed' | 'unconfigured'
}

export type ReadManagedModelDirectory = (options?: {
  refresh?: boolean
  /** 严格新鲜窗口（毫秒）：当上次成功距今超过该值时必须等待真实网络刷新，不走过期 SWR 旧快照 */
  maxAgeMs?: number
  onCached?: (directory: ManagedModelDirectoryResult) => void
}) => Promise<ManagedModelDirectoryResult>

interface ManagedModelDirectoryDeps {
  readonly network: NetworkPort
  readonly baseUrl: string
  readonly readModelApiKey: () => Promise<string | null>
  readonly readScope: () => number
}

// 默认短缓存 15 秒：兼顾同一次交互内的多次读取合并，同时让服务端模型上下架变更尽快生效
const CACHE_MS = 15_000

export const createManagedModelDirectory = ({
  network, baseUrl, readModelApiKey, readScope,
}: ManagedModelDirectoryDeps): ReadManagedModelDirectory => {
  const root = baseUrl.replace(/\/+$/, '').replace(/\/v1$/, '')
  const probe = createNetworkNetProbe(network, {
    modelDetails: true,
    headers: ({ apiKey }) => ({ Authorization: `Bearer ${apiKey}` }),
  })
  let entry: {
    scope: number
    key: string
    fetchedAt: number
    expiresAt: number
    result: Promise<ManagedModelDirectoryResult>
  } | undefined

  let successful: { scope: number; key: string; fetchedAt: number; directory: ManagedModelDirectoryResult } | undefined

  const startRevalidate = (scope: number, key: string): Promise<ManagedModelDirectoryResult> => {
    const result = probe.probe({ baseUrl: root, apiKey: key, timeoutMs: 15_000 }).then((response) => {
      if (entry?.result !== result || readScope() !== scope) {
        return { options: [], status: 'unconfigured' as const }
      }
      if (!response.ok) {
        entry = undefined
        return { options: [], status: 'failed' as const, retryable: response.retryable }
      }
      const { models, modelDetails, billingMultipliers } = response
      const directory: ManagedModelDirectoryResult = {
        options: [...new Set(models.filter((id) => id.trim() !== ''))], status: 'ready', modelDetails, billingMultipliers,
      }
      const fetchedAt = Date.now()
      entry.fetchedAt = fetchedAt
      entry.expiresAt = fetchedAt + CACHE_MS
      successful = { scope, key, fetchedAt, directory }
      return directory
    })
    entry = { scope, key, fetchedAt: 0, expiresAt: Infinity, result }
    return result
  }

  return async ({ refresh = false, maxAgeMs, onCached } = {}) => {
    const scope = readScope()
    const key = await readModelApiKey()
    if (readScope() !== scope) {
      return { options: [], status: 'unconfigured' }
    }
    if (!key || !root) {
      entry = undefined
      successful = undefined
      return { options: [], status: 'unconfigured' }
    }
    const cachedDirectory = successful?.scope === scope && successful.key === key ? successful.directory : undefined
    if (cachedDirectory !== undefined) {
      onCached?.(cachedDirectory)
    } else {
      successful = undefined
    }
    const now = Date.now()
    const hasStrictAge = typeof maxAgeMs === 'number' && Number.isFinite(maxAgeMs) && maxAgeMs >= 0
    if (entry?.scope === scope && entry.key === key) {
      const inFlight = entry.expiresAt === Infinity
      const effectiveExpiresAt = inFlight
        ? Infinity
        : hasStrictAge
          ? entry.fetchedAt + maxAgeMs
          : entry.expiresAt
      if (effectiveExpiresAt > now && (!refresh || inFlight)) {
        // 仅在未要求强制刷新且未要求严格新鲜窗口时，在飞刷新才可直接返回旧快照
        if (!refresh && !hasStrictAge && inFlight && cachedDirectory !== undefined) {
          return cachedDirectory
        }
        return entry.result
      }
      // 普通过期（非显式 refresh 且非严格新鲜校验）：SWR 立即返回旧快照并后台单飞刷新
      if (!refresh && !hasStrictAge && cachedDirectory !== undefined) {
        void startRevalidate(scope, key).catch(() => undefined)
        return cachedDirectory
      }
    }
    return startRevalidate(scope, key)
  }
}
