import type { ModelDetails } from '../api/modelPayload.js'
import type { NetworkPort } from './port.js'
import { createNetworkNetProbe } from './probe.js'

export type { ModelDetails, NetworkPort }

export interface ManagedModelDirectoryResult {
  readonly options: readonly string[]
  readonly modelDetails?: ReadonlyMap<string, ModelDetails>
  readonly billingMultipliers?: ReadonlyMap<string, number>
  readonly retryable?: boolean
  readonly status?: 'ready' | 'failed' | 'unconfigured'
}

export type ReadManagedModelDirectory = (options?: {
  refresh?: boolean
  onCached?: (directory: ManagedModelDirectoryResult) => void
}) => Promise<ManagedModelDirectoryResult>

interface ManagedModelDirectoryDeps {
  readonly network: NetworkPort
  readonly baseUrl: string
  readonly readModelApiKey: () => Promise<string | null>
  readonly readScope: () => number
}

const CACHE_MS = 30_000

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
    expiresAt: number
    result: Promise<ManagedModelDirectoryResult>
  } | undefined

  let successful: { scope: number; key: string; directory: ManagedModelDirectoryResult } | undefined

  return async ({ refresh = false, onCached } = {}) => {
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
    if (successful?.scope === scope && successful.key === key) {
      onCached?.(successful.directory)
    } else {
      successful = undefined
    }
    if (entry?.scope === scope && entry.key === key && entry.expiresAt > Date.now() && (!refresh || entry.expiresAt === Infinity)) {
      return entry.result
    }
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
      entry.expiresAt = Date.now() + CACHE_MS
      successful = { scope, key, directory }
      return directory
    })
    entry = { scope, key, expiresAt: Infinity, result }
    return result
  }
}
