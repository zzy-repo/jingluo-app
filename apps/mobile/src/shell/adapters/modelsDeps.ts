/**
 * F10 models 的真实端口接线（W15-02 子项 A）。
 *
 * 四块依赖：
 *   · `catalog: ProviderCatalogPort` —— 三源目录（`builtin` / `thirdparty` / `deepseek-official`）
 *     与既有 `deepseek` / `anthropic` / `openai` / `ours` 渠道事实，内置服务推理地址由 `baseUrl` 同源派生；
 *   · `credentials: CredentialsPort` —— 按 `sourceId` 分槽走 `SecureStorePort`（防跨渠道串 Key）；
 *   · `transport: ProbeTransportPort` —— 走 `NetworkPort.fetchJson` 探活（按 `auth` 头装配，永不跨槽借 Key）；
 *   · `selection: SelectionStorePort` —— 走 SQLite `settings` 表（或 `StorageLike`）持久化 `ModelSelection`。
 */
import type {
  CredentialsPort,
  ModelSelection,
  ModelsDeps,
  ProbeRequest,
  ProbeTransportPort,
  ProviderCatalogPort,
  SelectionStorePort,
  SourceFacts,
  SourceId,
} from '../../../../../src/features/models/index.js'
import { deriveInferenceBaseUrl } from '../../../../../src/infrastructure/providers/consumeCommercialGateway.js'
import type { SqliteDriverPort } from '@jingluo/infrastructure/storage/sqlite'
import {
  createManagedModelDirectory,
  createModelPricingDirectory,
  type ModelDetails,
  type ModelPricingBadge,
  type ModelPricingBrand,
  type ModelPricingDirectoryResult,
  type ModelPricingEntry,
  type ModelPricingQuote,
  type NetworkPort,
  type ReadManagedModelDirectory,
  type ReadModelPricingDirectory,
} from '../../../../../src/services/net/managedModelDirectory.js'
export {
  createManagedModelDirectory,
  createModelPricingDirectory,
  type ModelDetails,
  type ModelPricingBadge,
  type ModelPricingBrand,
  type ModelPricingDirectoryResult,
  type ModelPricingEntry,
  type ModelPricingQuote,
  type NetworkPort,
  type ReadManagedModelDirectory,
  type ReadModelPricingDirectory,
}
import type { SecureStorePort } from '@jingluo/contracts/security'
import { StorageUnavailableError } from '@jingluo/infrastructure/storage/keyValue/keyValueStore'
import { createSqlSettingsStore, createStorageSettingsStore } from './settingsDeps.js'
import type { StorageLike } from './storage.js'

export const MODEL_CREDENTIAL_KEY_PREFIX = 'jingluo.models.credential.'
export const MODEL_SELECTION_SETTING_KEY = 'jingluo.models.selection.v1'

export const buildDefaultModelSources = (consumeBaseUrl: string): readonly SourceFacts[] => {
  const builtinBaseUrl = deriveInferenceBaseUrl(consumeBaseUrl) || 'https://api.deepseek.com/v1'
  return [
    {
      sourceId: 'builtin',
      protocol: 'openai',
      auth: 'bearer',
      userFields: ['apiKey'],
      defaults: { baseUrl: builtinBaseUrl, model: 'deepseek-v4.1-flash' },
      capabilities: {
        text: true,
        thinking: true,
        search: false,
        title: false,
        vision: false,
        tts: false,
        asr: false,
      },
      locked: true,
    },
    {
      sourceId: 'thirdparty',
      protocol: 'openai',
      auth: 'bearer',
      userFields: ['baseUrl', 'apiKey', 'model'],
      defaults: { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
      capabilities: {
        text: true,
        thinking: false,
        search: false,
        title: false,
        vision: false,
        tts: false,
        asr: false,
      },
      locked: false,
    },
    {
      sourceId: 'deepseek-official',
      protocol: 'anthropic',
      auth: 'x-api-key',
      userFields: ['apiKey'],
      defaults: { baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash' },
      capabilities: {
        text: true,
        thinking: true,
        search: true,
        title: true,
        vision: true,
        tts: true,
        asr: true,
      },
      locked: false,
    },
    {
      sourceId: 'ours',
      protocol: 'openai',
      auth: 'bearer',
      userFields: ['apiKey'],
      defaults: { baseUrl: builtinBaseUrl, model: 'deepseek-v4.1-flash' },
      capabilities: {
        text: true,
        thinking: true,
        search: false,
        title: false,
        vision: false,
        tts: false,
        asr: false,
      },
      locked: true,
    },
    {
      sourceId: 'deepseek',
      protocol: 'anthropic',
      auth: 'x-api-key',
      userFields: ['apiKey'],
      defaults: { baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash' },
      capabilities: {
        text: true,
        thinking: true,
        search: true,
        title: true,
        vision: true,
        tts: true,
        asr: true,
      },
      locked: false,
    },
    {
      sourceId: 'openai',
      protocol: 'openai',
      auth: 'bearer',
      userFields: ['baseUrl', 'apiKey', 'model'],
      defaults: {},
      capabilities: {
        text: true,
        thinking: false,
        search: false,
        title: false,
        vision: false,
        tts: false,
        asr: false,
      },
      locked: false,
    },
    {
      sourceId: 'anthropic',
      protocol: 'anthropic',
      auth: 'x-api-key',
      userFields: ['baseUrl', 'apiKey', 'model'],
      defaults: {},
      capabilities: {
        text: true,
        thinking: true,
        search: false,
        title: false,
        vision: false,
        tts: false,
        asr: false,
      },
      locked: false,
    },
  ]
}

export const createMobileProviderCatalog = (
  consumeBaseUrl: string,
  sources: readonly SourceFacts[] = buildDefaultModelSources(consumeBaseUrl),
): ProviderCatalogPort => {
  const byId = new Map<SourceId, SourceFacts>(sources.map((facts) => [facts.sourceId, facts]))
  return {
    list: async () => [...byId.values()],
    get: async (sourceId) => byId.get(sourceId),
  }
}

export const createMobileCredentialsPort = (
  secureStore: SecureStorePort,
  prefix: string = MODEL_CREDENTIAL_KEY_PREFIX,
): CredentialsPort => {
  const keyOf = (sourceId: SourceId): string => `${prefix}${sourceId}`
  return {
    read: async (sourceId) => {
      if (sourceId.trim() === '') {
        return null
      }
      return secureStore.get(keyOf(sourceId))
    },
    write: async (sourceId, secret) => {
      if (sourceId.trim() === '') {
        throw new TypeError('CredentialsPort.write：sourceId 不能为空')
      }
      await secureStore.set(keyOf(sourceId), secret)
    },
    erase: async (sourceId) => {
      if (sourceId.trim() === '') {
        return
      }
      await secureStore.remove(keyOf(sourceId))
    },
  }
}

export const createMobileProbeTransport = (
  network: NetworkPort,
  now: () => number = Date.now,
): ProbeTransportPort => ({
  probe: async (request: ProbeRequest) => {
    const startedAt = now()
    const base = request.baseUrl.trim().replace(/\/+$/, '')
    const path = base.endsWith('/v1') ? '/models' : '/v1/models'
    const headers: Record<string, string> = {
      Accept: 'application/json',
    }
    if (request.auth === 'x-api-key') {
      headers['x-api-key'] = request.secret
    } else {
      headers.Authorization = `Bearer ${request.secret}`
    }
    try {
      await network.fetchJson({
        url: `${base}${path}`,
        method: 'GET',
        headers,
        timeoutMs: 10_000,
      })
      const elapsed = Math.max(0, now() - startedAt)
      return { ok: true, latencyMs: elapsed }
    } catch (error) {
      return {
        ok: false,
        reason: error instanceof Error ? error.message : String(error),
      }
    }
  },
})

const parseSelection = (raw: string | null): ModelSelection | null => {
  if (raw === null || raw.trim() === '') {
    return null
  }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return null
    }
    const record = parsed as Record<string, unknown>
    if (
      typeof record.sourceId === 'string' &&
      record.sourceId.length > 0 &&
      typeof record.baseUrl === 'string' &&
      typeof record.model === 'string' &&
      typeof record.explicitModel === 'boolean'
    ) {
      return {
        sourceId: record.sourceId,
        baseUrl: record.baseUrl,
        model: record.model,
        explicitModel: record.explicitModel,
      }
    }
    return null
  } catch {
    return null
  }
}

export const createMobileSelectionStore = (
  backing: { readonly driver: SqliteDriverPort; readonly now?: () => number } | { readonly storage: StorageLike },
  key: string = MODEL_SELECTION_SETTING_KEY,
): SelectionStorePort => {
  const store =
    'driver' in backing
      ? createSqlSettingsStore(backing.driver, backing.now ?? Date.now)
      : createStorageSettingsStore(backing.storage)
  return {
    read: async () => parseSelection(await store.read(key)),
    save: async (selection) => {
      await store.write(key, JSON.stringify(selection))
    },
  }
}

export type MobileModelsDepsInput = {
  readonly network: NetworkPort
  readonly secureStore: SecureStorePort
  readonly baseUrl: string
  readonly driver?: SqliteDriverPort
  readonly storage?: StorageLike
  readonly sources?: readonly SourceFacts[]
  readonly now?: () => number
}

export const createMobileModelsDeps = (input: MobileModelsDepsInput): ModelsDeps => {
  const now = input.now ?? Date.now
  // **存储优先于驱动**：Web 构建的 sqlite 驱动是内存实现（`createWebHostPorts()`），
  // 走在它上面的 selection 刷新即丢 —— 这正是 #139「刷新保持」/ #145-4 的病根。
  // 因此只要有显式注入的持久键值存储（Web = 宿主 localStorage），就用它；原生没给存储才回落到 sqlite。
  const selection =
    input.storage !== undefined
      ? createMobileSelectionStore({ storage: input.storage })
      : input.driver !== undefined
        ? createMobileSelectionStore({ driver: input.driver, now })
        : // 这里原先返回的是一个**内存闭包**：既无 driver 也无 storage 时静默降级，
          // 后果是 `jingluo.models.selection.v1` 从来没进持久层、刷新后选择漂移。
          // 现在改成显式失败（装配缺线在启动那一刻就红，而不是让用户刷新后丢数据）。
          (() => {
            throw new StorageUnavailableError('models selection')
          })()
  return {
    catalog: createMobileProviderCatalog(input.baseUrl, input.sources),
    credentials: createMobileCredentialsPort(input.secureStore),
    transport: createMobileProbeTransport(input.network, now),
    selection,
  }
}
