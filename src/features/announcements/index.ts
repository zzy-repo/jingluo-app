/**
 * F13 公告：list / markRead —— 网络异常独立降级，不阻断聊天。
 *
 * 独立降级怎么做到（三条一起才成立）：
 *   1. 本层对外**永不抛错**：任何异常都收成 `ok:false`，调用方不可能因为公告而进入错误边界；
 *   2. 本层**不 import 聊天链路**（store / db / reply 一个都不碰），公告失败在依赖图上就没有
 *      反向拖住聊天的边（`tests/unit/w8-10-feat-ops-protection.test.mjs` 有源码级断言）；
 *   3. 失败时 `unread: null`（未知），不是 0 —— 界面保持上一次徽标，不会因为一次断网把
 *      「3 条未读」抹成「没有未读」。
 */
import {
  createEtagCache,
  fetchWithEtagCache,
  sharedEtagCache,
  type EtagCacheStore,
} from '../../services/net/etagCache.js'
import type { NetworkPort } from '../../services/net/port.js'
import {
  announcementRowProblem,
  toAnnouncement,
  type AnnouncementItem,
  type AnnouncementListResult,
  type AnnouncementPort,
  type AnnouncementReadStore,
  type MarkReadResult,
} from './types.js'

export type ListDeps = {
  port: AnnouncementPort
  store: AnnouncementReadStore
  /** 取消信号：页面切走时传进来，端口抛 AbortError 也走同一套降级（不当成「无公告」）。 */
  signal?: AbortSignal
  /** 可选 ETag 缓存（配合支持 `listWithEtag` 的端口在 304 时零消息体复用） */
  etagCache?: EtagCacheStore
  /** ETag 缓存键，缺省 `'announcements:list'` */
  cacheKey?: string
  /** ETag 缓存作用域，缺省 `'default'` */
  cacheScope?: string
}

const DEFAULT_ANNOUNCEMENTS_CACHE_KEY = 'announcements:list'

const readIds = (store: AnnouncementReadStore): readonly string[] | null => {
  try {
    return store.read()
  } catch {
    return null
  }
}

const extractAnnouncementRows = (payload: unknown): readonly unknown[] | null => {
  if (Array.isArray(payload)) {
    return payload
  }
  if (payload !== null && typeof payload === 'object') {
    const obj = payload as Record<string, unknown>
    for (const key of ['announcements', 'items']) {
      if (Array.isArray(obj[key])) {
        return obj[key] as readonly unknown[]
      }
    }
  }
  return null
}

/**
 * 基于 `fetchWithEtagCache` 的公告远程源端口：
 * 带 `If-None-Match` 请求，服务端返回 `304 Not Modified` 时直接复用缓存条目（零消息体带宽）。
 */
export const createEtagAnnouncementPort = (deps: {
  readonly network: Pick<NetworkPort, 'fetchJson'>
  readonly url: string
  readonly scope?: string
  readonly timeoutMs?: number
  readonly cache?: EtagCacheStore
  readonly headers?: Record<string, string>
}): AnnouncementPort => {
  const cache = deps.cache ?? sharedEtagCache
  const headers = { accept: 'application/json', ...(deps.headers ?? {}) }
  return {
    async list(signal?: AbortSignal): Promise<readonly unknown[]> {
      const res = await fetchWithEtagCache<unknown>({
        network: deps.network,
        url: deps.url,
        scope: deps.scope,
        headers,
        timeoutMs: deps.timeoutMs,
        signal,
        cache,
      })
      const rows = extractAnnouncementRows(res.payload)
      if (rows === null) {
        throw new Error('announcements-invalid-payload')
      }
      return rows
    },
    async listWithEtag(options: { ifNoneMatch?: string; signal?: AbortSignal }) {
      const mergedHeaders =
        options.ifNoneMatch && !cache.get(deps.url, deps.scope)
          ? { ...headers, 'If-None-Match': options.ifNoneMatch }
          : headers
      const res = await fetchWithEtagCache<unknown>({
        network: deps.network,
        url: deps.url,
        scope: deps.scope,
        headers: mergedHeaders,
        timeoutMs: deps.timeoutMs,
        signal: options.signal,
        cache,
      })
      if (res.fromCache) {
        return { notModified: true as const, ...(res.etag === undefined ? {} : { etag: res.etag }) }
      }
      const rows = extractAnnouncementRows(res.payload)
      if (rows === null) {
        throw new Error('announcements-invalid-payload')
      }
      return {
        notModified: false as const,
        rows,
        ...(res.etag === undefined ? {} : { etag: res.etag }),
      }
    },
  }
}

export const listAnnouncements = async (deps: ListDeps): Promise<AnnouncementListResult> => {
  let rows: readonly unknown[]
  let fromCache = false
  let etag: string | undefined
  try {
    if (typeof deps.port.listWithEtag === 'function') {
      const cache = deps.etagCache ?? sharedEtagCache
      const cacheKey = deps.cacheKey ?? DEFAULT_ANNOUNCEMENTS_CACHE_KEY
      const cached = cache.get<readonly unknown[]>(cacheKey, deps.cacheScope)
      const outcome = await deps.port.listWithEtag({
        ...(cached?.etag ? { ifNoneMatch: cached.etag } : {}),
        ...(deps.signal ? { signal: deps.signal } : {}),
      })
      if (outcome.notModified) {
        if (cached === undefined) {
          return {
            ok: false,
            items: [],
            unread: null,
            degraded: { reason: 'invalid-response', detail: '304 Not Modified without cached payload' },
          }
        }
        rows = cached.payload
        fromCache = true
        etag = outcome.etag ?? cached.etag
      } else {
        rows = outcome.rows
        etag = outcome.etag
        if (etag !== undefined) {
          cache.set(cacheKey, { etag, payload: rows, updatedAt: Date.now() }, deps.cacheScope)
        }
      }
    } else {
      rows = await deps.port.list(deps.signal)
    }
  } catch (err) {
    return { ok: false, items: [], unread: null, degraded: { reason: 'network', detail: String(err).slice(0, 200) } }
  }
  if (!Array.isArray(rows)) {
    return {
      ok: false,
      items: [],
      unread: null,
      degraded: { reason: 'invalid-response', detail: 'port did not return an array' },
    }
  }
  // 逐行校验：只要有一行不合法就整份不可信（不跳过坏行 —— 跳过等于让用户以为公告看全了）。
  for (const [index, row] of rows.entries()) {
    const problem = announcementRowProblem(row, index)
    if (problem !== null) {
      return { ok: false, items: [], unread: null, degraded: { reason: 'invalid-response', detail: problem } }
    }
  }
  const readSet = readIds(deps.store)
  if (readSet === null) {
    return {
      ok: false,
      items: [],
      unread: null,
      degraded: { reason: 'read-state-unavailable', detail: 'read store threw' },
    }
  }
  const known = new Set(readSet)
  const items: AnnouncementItem[] = rows
    .map((row) => {
      // 公告正文**原样透传**：它是运营内容，真源在分发站的静态文件里，客户端不做任何改写
      // （曾经有过一层「按 id 整句替换」的客户端校对表，已删除 —— 用改文案掩盖功能缺失
      // 是错的方向，正文里宣传什么由运营侧决定）。
      const announcement = toAnnouncement(row)
      return { ...announcement, read: known.has(announcement.id) }
    })
    // 新→旧：时间相同时按 id 稳定排序，避免两次渲染顺序抖动。
    .sort((a, b) => b.publishedAt - a.publishedAt || a.id.localeCompare(b.id))
  return {
    ok: true,
    items,
    unread: items.filter((item) => !item.read).length,
    degraded: null,
    ...(fromCache ? { fromCache: true } : {}),
    ...(etag === undefined ? {} : { etag }),
  }
}

/**
 * 标记已读：只追加、只写回一份新数组，失败不改任何状态。
 * 返回的 `unread` 是写回之后由存储重新读出来的值（不是"我以为写了多少"）。
 */
export const markAnnouncementRead = async (
  id: string,
  deps: { store: AnnouncementReadStore; total: number }
): Promise<MarkReadResult> => {
  if (typeof id !== 'string' || id.trim() === '') {
    return { ok: false, reason: 'invalid-id', unread: null }
  }
  const current = readIds(deps.store)
  if (current === null) {
    return { ok: false, reason: 'store-unavailable', unread: null }
  }
  if (!current.includes(id)) {
    try {
      deps.store.write([...current, id])
    } catch {
      return { ok: false, reason: 'store-unavailable', unread: null }
    }
  }
  const after = readIds(deps.store)
  if (after === null) {
    return { ok: false, reason: 'store-unavailable', unread: null }
  }
  const readNow = new Set(after)
  const unread = Math.max(0, deps.total - readNow.size)
  return { ok: true, unread }
}

export { createEtagCache, fetchWithEtagCache, sharedEtagCache, type EtagCacheStore }
export * from './types.js'
// 强制阅读门禁（5 秒）与缓存/刷新策略（1h TTL + 页面重新可见）：都是纯状态机 / 纯函数，时钟注入。
export * from './readGate.js'
export * from './cachePolicy.js'
