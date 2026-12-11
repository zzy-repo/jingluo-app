/**
 * 只读高频接口的 ETag / 304 Not Modified 缓存复用封装。
 *
 * 按 `URL + 作用域（scope）` 缓存 `{ etag, payload }`：
 *   - 命中本地缓存时自动携带 `If-None-Match`；
 *   - 服务端返回 `304 Not Modified`（`NetworkPort.fetchJson` 抛出 `http-status` 304）时，
 *     零消息体带宽直接复用缓存对象，并刷新最新的 `etag`（若有）。
 */
import { isNetworkError } from './port.js'
import type { NetworkPort } from './port.js'

export type EtagCacheEntry<T = unknown> = {
  readonly etag: string
  readonly payload: T
  readonly updatedAt: number
}

export type EtagCacheStore = {
  get<T = unknown>(url: string, scope?: string): EtagCacheEntry<T> | undefined
  set<T = unknown>(url: string, entry: EtagCacheEntry<T>, scope?: string): void
  delete(url: string, scope?: string): void
  clear(): void
  size(): number
}

const cacheKeyOf = (url: string, scope?: string): string => `${scope ?? 'default'}\u0000${url}`

export const createEtagCache = (maxEntries = 128): EtagCacheStore => {
  const entries = new Map<string, EtagCacheEntry<unknown>>()
  return {
    get<T = unknown>(url: string, scope?: string) {
      return entries.get(cacheKeyOf(url, scope)) as EtagCacheEntry<T> | undefined
    },
    set<T = unknown>(url: string, entry: EtagCacheEntry<T>, scope?: string) {
      const key = cacheKeyOf(url, scope)
      entries.delete(key)
      entries.set(key, entry)
      while (entries.size > maxEntries) {
        const oldest = entries.keys().next().value
        if (oldest === undefined) {
          break
        }
        entries.delete(oldest)
      }
    },
    delete(url: string, scope?: string) {
      entries.delete(cacheKeyOf(url, scope))
    },
    clear() {
      entries.clear()
    },
    size() {
      return entries.size
    },
  }
}

export const sharedEtagCache: EtagCacheStore = createEtagCache()

export type FetchWithEtagOptions = {
  readonly network: Pick<NetworkPort, 'fetchJson'>
  readonly url: string
  readonly scope?: string
  readonly headers?: Record<string, string>
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
  readonly cache?: EtagCacheStore
}

export type FetchWithEtagResult<T> = {
  readonly status: number
  readonly etag?: string
  readonly payload: T | null
  readonly fromCache: boolean
  readonly headers: Record<string, string>
}

const mergeIfNoneMatch = (
  headers: Record<string, string> | undefined,
  etag: string | undefined
): Record<string, string> | undefined => {
  if (!etag) {
    return headers
  }
  const merged: Record<string, string> = {}
  for (const [key, value] of Object.entries(headers ?? {})) {
    if (key.toLowerCase() === 'if-none-match') {
      continue
    }
    merged[key] = value
  }
  merged['If-None-Match'] = etag
  return merged
}

/**
 * 发起带 `If-None-Match` 的只读 GET 请求；收到 304 Not Modified 时直接复用同 URL+scope 的缓存对象。
 */
export const fetchWithEtagCache = async <T = unknown>(
  options: FetchWithEtagOptions
): Promise<FetchWithEtagResult<T>> => {
  const cache = options.cache ?? sharedEtagCache
  const cached = cache.get<T>(options.url, options.scope)
  const headers = mergeIfNoneMatch(options.headers, cached?.etag)
  try {
    const response = await options.network.fetchJson<T>(
      {
        url: options.url,
        method: 'GET',
        ...(headers === undefined ? {} : { headers }),
        ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
      },
      options.signal ? { signal: options.signal } : undefined
    )
    const rawEtag = response.headers['etag']
    const etag = typeof rawEtag === 'string' && rawEtag.trim() !== '' ? rawEtag.trim() : undefined
    if (etag !== undefined && response.data !== null) {
      cache.set(options.url, { etag, payload: response.data, updatedAt: Date.now() }, options.scope)
    }
    return {
      status: response.status,
      ...(etag === undefined ? {} : { etag }),
      payload: response.data,
      fromCache: false,
      headers: response.headers,
    }
  } catch (error) {
    if (isNetworkError(error) && error.kind === 'http-status' && error.status === 304 && cached !== undefined) {
      const refreshedRaw = error.headers?.['etag']
      const refreshedEtag =
        typeof refreshedRaw === 'string' && refreshedRaw.trim() !== '' ? refreshedRaw.trim() : cached.etag
      cache.set(
        options.url,
        { etag: refreshedEtag, payload: cached.payload, updatedAt: Date.now() },
        options.scope
      )
      return {
        status: 304,
        etag: refreshedEtag,
        payload: cached.payload,
        fromCache: true,
        headers: error.headers ?? {},
      }
    }
    throw error
  }
}
