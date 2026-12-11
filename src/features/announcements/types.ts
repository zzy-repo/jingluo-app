/**
 * F13 公告：类型与端口。
 *
 * 为什么单独一层：公告是**唯一一个「失败了也不该影响主流程」的功能**。
 * 聊天发不出去是事故，公告拉不到只是少看一条通知。所以这里的返回类型是强制分支的联合：
 * 调用方必须处理 `ok:false`，拿不到 `items`，也拿不到一个假装的 `unread: 0`。
 *
 * 三条口径：
 * 1. **网络异常独立降级**：`listAnnouncements` 永不抛错，失败时返回 `ok:false` + `degraded`，
 *    界面保持上一次的徽标（`unread: null` 表示"未知，别改"）。
 * 2. **不静默丢条目**：某一行形状不合法就整份判 `invalid-response`，不是"跳过这行" ——
 *    跳过会让用户少看一条公告却以为已经看全了。
 * 3. **已读状态只进不退**：`markRead` 只追加，不清空；写失败返回 `ok:false`，不改内存/存储。
 */

/** 公告级别：只影响徽标颜色，不参与过滤（important 也在 list 里，不能"重要就弹窗"）。 */
export type AnnouncementLevel = 'info' | 'warning' | 'important'

export type Announcement = {
  id: string
  title: string
  body: string
  level: AnnouncementLevel
  publishedAt: number
}

export type AnnouncementItem = Announcement & { read: boolean }

/** 降级原因（机器可读，界面按它选文案）。 */
export type AnnouncementFailure =
  /** 端口抛错：断网 / 超时 / 服务端 5xx */
  | 'network'
  /** 端口返回的数据形状不合法（整份不可信，含单行坏数据） */
  | 'invalid-response'
  /** 已读状态存储读不到：本次列表里的 read 标记不可信 */
  | 'read-state-unavailable'

export type AnnouncementListResult =
  | {
      ok: true
      items: readonly AnnouncementItem[]
      unread: number
      degraded: null
      fromCache?: boolean
      etag?: string
    }
  | {
      ok: false
      items: readonly []
      /** null = 未知。调用方保持现有徽标，不要把它当 0。 */
      unread: number | null
      degraded: { reason: AnnouncementFailure; detail: string }
    }

export type MarkReadResult =
  | { ok: true; unread: number }
  | { ok: false; reason: 'invalid-id' | 'store-unavailable'; unread: number | null }

export type AnnouncementEtagResponse =
  | { readonly notModified: true; readonly etag?: string }
  | { readonly notModified: false; readonly rows: readonly unknown[]; readonly etag?: string }

/** 公告源端口：实现方（网络层）负责超时与取消；本层只在调用失败时降级。 */
export interface AnnouncementPort {
  list(signal?: AbortSignal): Promise<readonly unknown[]>
  /** 可选 ETag 304 复用接口：携带 If-None-Match 发请求，304 时复用本地缓存。 */
  listWithEtag?(options: { ifNoneMatch?: string; signal?: AbortSignal }): Promise<AnnouncementEtagResponse>
}

/** 已读状态存储：只读已读 id 列表 / 整体写回。读写失败必须抛错（由本层降级）。 */
export interface AnnouncementReadStore {
  read(): readonly string[]
  write(ids: readonly string[]): void
}

const LEVELS: readonly AnnouncementLevel[] = ['info', 'warning', 'important']

/** 单行校验：返回错误描述而不是布尔，好让降级原因说清「第几行哪个字段」。 */
export const announcementRowProblem = (row: unknown, index: number): string | null => {
  if (typeof row !== 'object' || row === null || Array.isArray(row)) {
    return `row[${index}] not an object`
  }
  const shaped = row as Record<string, unknown>
  if (typeof shaped.id !== 'string' || shaped.id.trim() === '') {
    return `row[${index}].id`
  }
  if (typeof shaped.title !== 'string' || shaped.title.trim() === '') {
    return `row[${index}].title`
  }
  if (typeof shaped.body !== 'string') {
    return `row[${index}].body`
  }
  if (typeof shaped.level !== 'string' || !LEVELS.includes(shaped.level as AnnouncementLevel)) {
    return `row[${index}].level`
  }
  if (typeof shaped.publishedAt !== 'number' || !Number.isFinite(shaped.publishedAt)) {
    return `row[${index}].publishedAt`
  }
  return null
}

export const toAnnouncement = (row: unknown): Announcement => {
  const shaped = row as Record<string, unknown>
  return {
    id: String(shaped.id),
    title: String(shaped.title),
    body: String(shaped.body),
    level: shaped.level as AnnouncementLevel,
    publishedAt: Number(shaped.publishedAt),
  }
}
