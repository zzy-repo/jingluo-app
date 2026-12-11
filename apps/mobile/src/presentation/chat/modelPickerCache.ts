import type { ComposerModelCatalog } from './chatDrawerPorts.js'

/** 60 秒内重复展开模型选择器且渠道未变时，复用内存快照不再请求网关。 */
export const MODEL_CATALOG_FRESH_TTL_MS = 60_000

export type ModelCatalogFetchRecord = {
  readonly portIdentity: unknown
  readonly fingerprint: string
  readonly fetchedAtMs: number
  readonly catalog: ComposerModelCatalog
}

export const catalogChannelFingerprint = (
  catalog: ComposerModelCatalog | null | undefined,
  channelKey?: string,
): string => {
  if (typeof channelKey === 'string' && channelKey.length > 0) {
    return channelKey
  }
  if (catalog?.channelFingerprint !== undefined && catalog.channelFingerprint !== '') {
    return catalog.channelFingerprint
  }
  return catalog?.managed === true ? 'managed' : 'custom'
}

export const shouldReuseCatalogSnapshot = (input: {
  readonly lastSuccess: ModelCatalogFetchRecord | null
  readonly portIdentity: unknown
  readonly currentFingerprint: string
  readonly failed: boolean
  readonly nowMs: number
  readonly ttlMs?: number
}): boolean => {
  if (input.failed || input.lastSuccess === null) {
    return false
  }
  if (input.lastSuccess.portIdentity !== input.portIdentity) {
    return false
  }
  if (input.lastSuccess.fingerprint !== input.currentFingerprint) {
    return false
  }
  const catalog = input.lastSuccess.catalog
  if (catalog.status === 'failed' || catalog.status === 'unconfigured' || catalog.retryable === true) {
    return false
  }
  const ttlMs = input.ttlMs ?? MODEL_CATALOG_FRESH_TTL_MS
  const elapsed = input.nowMs - input.lastSuccess.fetchedAtMs
  return Number.isFinite(elapsed) && elapsed >= 0 && elapsed < ttlMs
}
