/**
 * 公告的**远程拉取适配器**（主备静态站 + 宽松解析）。
 *
 * 分层：`src/infrastructure/**` 是适配器层，**不 import 任何 feature**（上游 feature 也不 import 它，
 * 由组合根把 `createAnnouncementPort(...)` 的产物当作 `AnnouncementPort` 注进去）。
 * 传输一律走注入的 `NetworkPort`（`src/services/net/port.ts`）：本文件不认识 `fetch`、不写死域名。
 *
 * 四项口径：
 *   1. **主失败退备**：`baseUrls` 按顺序试，第一个能拿到合法载荷的就算成功，并把它是哪个 base
 *      记在 `baseUrl` 里（备用站命中过这件事必须留痕，否则发布机一半挂掉没人知道）；
 *   2. **宽松解析**：单行不合法**不整份崩**，该行进 `invalid`（带原始下标与原因），其余照常给；
 *      载荷整体不是数组 / 不是约定的包裹形状 → 这才算这份不可用，换下一个 base；
 *   3. **失败返回 `null`，永不抛错**：公告拉不到不是故障，调用方继续用缓存 / 空列表即可；
 *   4. **不猜地址**：`/announcements.json` 只是路径，域名全部来自 `baseUrls`。
 *
 * 与 `features/announcements/types.ts` 的严格口径如何并存：那边的 `announcementRowProblem` 是
 * 「这份列表能不能信」的判定（一行坏 → 整份 `invalid-response`）。适配器这一层更靠前，它的任务是
 * 「别让一条脏数据毁掉整份通告」并把坏行**标出来**。接线层拿到 `invalid.length > 0` 时可以提示
 * 「有 N 条公告无法显示」，但列表本身照常可用。
 */
import type { NetworkPort } from '../../services/net/port.js'

/** 公告在静态站上的固定路径（与 baseUrl 拼接；域名的真源在注入的 `baseUrls`）。 */
export const ANNOUNCEMENTS_PATH = '/announcements.json'

/** 单次请求预算。公告是后台货，5 秒拿不到就当没有。 */
export const ANNOUNCEMENT_FETCH_TIMEOUT_MS = 5_000

/** 级别字面量：与 `features/announcements/types.ts` 的 `AnnouncementLevel` 同值。
 * 这里**故意**不 import feature 的枚举（适配器层不得反向依赖 feature），只有这三个字符串。 */
export type RemoteAnnouncementLevel = 'info' | 'warning' | 'important'

const REMOTE_LEVELS: readonly string[] = ['info', 'warning', 'important']

/** 通过宽松解析的一行（形状与领域里的 `Announcement` 一致，但不带 `read`）。 */
export type RemoteAnnouncementRow = {
  readonly id: string
  readonly title: string
  readonly body: string
  readonly level: RemoteAnnouncementLevel
  readonly publishedAt: number
}

/** 坏行：`index` 是**原始数组下标**（报给人看时能直接定位到第几行）。 */
export type RemoteAnnouncementProblem = { readonly index: number; readonly problem: string }

export type RemoteAnnouncementAttempt = {
  readonly url: string
  readonly ok: boolean
  /** 失败原因（`http-status` / `network` / `timeout` / `payload`），成功时不带 */
  readonly reason?: string
  /** 失败的底层说明（错误消息前 120 字，如 `HTTP 404` / `Network request failed`）；**不含响应正文**，成功时不带 */
  readonly detail?: string
}

/** 诊断事件：给接线层打日志用（适配器层自己不碰 console）。只带地址 / 原因 / 条数，**不带正文**。 */
export type RemoteAnnouncementDiagnostic = {
  /** unavailable = 所有源都没拿到合法载荷；invalid = 有坏行；empty = 拿到了载荷但一条合法行都没有 */
  readonly kind: 'unavailable' | 'invalid' | 'empty'
  readonly baseUrl: string | null
  readonly attempts: readonly RemoteAnnouncementAttempt[]
  /** 通过宽松解析的行数 / 坏行数（unavailable 时都是 0） */
  readonly rows: number
  readonly invalid: number
  readonly invalidProblems: readonly string[]
}

export type RemoteAnnouncementResult = {
  readonly rows: readonly RemoteAnnouncementRow[]
  readonly invalid: readonly RemoteAnnouncementProblem[]
  /** 真正回了数据的 base（备用站命中时这里不是主站） */
  readonly baseUrl: string
  /** 按顺序的尝试记录：主站为什么被跳过，看这里 */
  readonly attempts: readonly RemoteAnnouncementAttempt[]
}

export type AnnouncementEtagEntry = {
  readonly etag: string
  readonly parsed: ParsedAnnouncementPayload
}

export type RemoteAnnouncementDeps = {
  network: NetworkPort
  /** 主站在前、备用在后。**为空 = 没配置源**，直接 `null`（不猜域名） */
  baseUrls: readonly string[]
  path?: string
  signal?: AbortSignal
  timeoutMs?: number
  /** 可选 ETag 条件缓存（`createAnnouncementPort` 实例级自动持有，支持 `304 Not Modified` 零正文复用） */
  etagCache?: Map<string, AnnouncementEtagEntry>
  /** 失败 / 坏行 / 空列表时回调一次；回调自己抛错也不影响拉取结果 */
  onDiagnostic?: (event: RemoteAnnouncementDiagnostic) => void
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * 发布时间归一成 epoch 毫秒。服务器真实载荷（v17 真机实测）是 ISO 8601 字符串
 * （`"2026-11-27T11:58:29Z"`），旧约定是毫秒数；两种都收，其余（缺失 / 乱字符串 / NaN）判坏行，返回 `null`。
 * 字符串必须以 `YYYY-MM-DD` 起头才解析：`Date.parse("1")` 这类引擎的宽松解析会把随便一段数字当成日期。
 */
export const parsePublishedAt = (value: unknown): number | null => {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null
  }
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/u.test(value.trim())) {
    const parsed = Date.parse(value.trim())
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

/**
 * 单行宽松解析：返回原因而不是布尔（原因要能进 `invalid`）。
 * 级别不在三档里也算坏行 —— 界面的徽标颜色按级别取，未知级别画不出来。
 */
export const parseAnnouncementRow = (
  row: unknown,
  index: number
): { ok: true; row: RemoteAnnouncementRow } | { ok: false; problem: string } => {
  if (!isObject(row)) {
    return { ok: false, problem: `row[${index}] 不是对象` }
  }
  const { id, title, body, level, publishedAt } = row
  if (typeof id !== 'string' || id.trim() === '') {
    return { ok: false, problem: `row[${index}].id` }
  }
  if (typeof title !== 'string' || title.trim() === '') {
    return { ok: false, problem: `row[${index}].title` }
  }
  if (typeof body !== 'string') {
    return { ok: false, problem: `row[${index}].body` }
  }
  if (typeof level !== 'string' || !REMOTE_LEVELS.includes(level)) {
    return { ok: false, problem: `row[${index}].level` }
  }
  const publishedAtMs = parsePublishedAt(publishedAt)
  if (publishedAtMs === null) {
    return { ok: false, problem: `row[${index}].publishedAt` }
  }
  return {
    ok: true,
    // 下游（领域层严格校验、排序、界面相对时间）一律按毫秒数处理，字符串在这一层就归一掉
    row: { id: id.trim(), title, body, level: level as RemoteAnnouncementLevel, publishedAt: publishedAtMs },
  }
}

/**
 * 取条目数组：接受 `[...]`、`{ announcements: [...] }`、`{ items: [...] }` 三种形状。
 * 三形状都认是因为新旧两套静态站模板同时在跑；再奇怪的形状就判这份不可用。
 */
const rowsOf = (payload: unknown): readonly unknown[] | null => {
  if (Array.isArray(payload)) {
    return payload
  }
  if (isObject(payload)) {
    for (const key of ['announcements', 'items']) {
      const value = payload[key]
      if (Array.isArray(value)) {
        return value
      }
    }
  }
  return null
}

export type ParsedAnnouncementPayload = {
  readonly rows: readonly RemoteAnnouncementRow[]
  readonly invalid: readonly RemoteAnnouncementProblem[]
}

/** 宽松解析整份载荷：`null` = 这份载荷连「条目数组」都不是（换下一个 base）。 */
export const parseAnnouncementPayload = (payload: unknown): ParsedAnnouncementPayload | null => {
  const raw = rowsOf(payload)
  if (raw === null) {
    return null
  }
  const rows: RemoteAnnouncementRow[] = []
  const invalid: RemoteAnnouncementProblem[] = []
  const seen = new Set<string>()
  for (const [index, value] of raw.entries()) {
    const parsed = parseAnnouncementRow(value, index)
    if (!parsed.ok) {
      invalid.push({ index, problem: parsed.problem })
      continue
    }
    // 同 id 重复：后一条会让已读状态对不上（同一 id 两个已读位），按坏行标出来，保留第一条。
    if (seen.has(parsed.row.id)) {
      invalid.push({ index, problem: `row[${index}].id 重复` })
      continue
    }
    seen.add(parsed.row.id)
    rows.push(parsed.row)
  }
  return { rows, invalid }
}

const joinUrl = (baseUrl: string, path: string): string => `${baseUrl.replace(/\/+$/, '')}${path}`

const baseOf = (baseUrl: string): string => baseUrl.replace(/\/+$/, '')

const reasonOf = (error: unknown): string => {
  // NetworkError 自带分类（`kind`）：优先用它。只看 String(error) 会把 `NetworkError: HTTP 502` 误归 network
  // （文本里没有 "status" 字样），真机上就分不清「服务器 5xx」和「没网」。
  const kind = (error as { kind?: unknown } | null)?.kind
  if (kind === 'http-status' || kind === 'protocol' || kind === 'network') {
    return kind
  }
  if (kind === 'timeout' || kind === 'aborted') {
    return 'timeout'
  }
  const text = String(error)
  if (/abort|timeout/i.test(text)) {
    return 'timeout'
  }
  if (/http-status|HTTP_|status/i.test(text)) {
    return 'http-status'
  }
  return 'network'
}

const detailOf = (error: unknown): string =>
  (error instanceof Error ? error.message : String(error)).slice(0, 120)

const notify = (deps: RemoteAnnouncementDeps, event: RemoteAnnouncementDiagnostic): void => {
  try {
    deps.onDiagnostic?.(event)
  } catch {
    // 诊断只是旁路：它自己出错不能影响公告
  }
}

/**
 * 拉公告：主站优先、失败退备；**任何异常都收成「试下一个 base」**，全挂返回 `null`。
 * 返回 `null` 就代表「这次没有公告可显示」，调用方保留缓存即可 —— 不会拿到一个抛出来的错误。
 */
export const fetchAnnouncements = async (
  deps: RemoteAnnouncementDeps
): Promise<RemoteAnnouncementResult | null> => {
  const path = deps.path ?? ANNOUNCEMENTS_PATH
  const timeoutMs = deps.timeoutMs ?? ANNOUNCEMENT_FETCH_TIMEOUT_MS
  const attempts: RemoteAnnouncementAttempt[] = []
  for (const baseUrl of deps.baseUrls) {
    const url = joinUrl(baseUrl, path)
    if (deps.signal?.aborted) {
      // 页面已经切走：不再发新请求，直接收摊（已试过的记录保留）
      attempts.push({ url, ok: false, reason: 'aborted' })
      return null
    }
    const cached = deps.etagCache?.get(url)
    try {
      let response
      try {
        response = await deps.network.fetchJson<unknown>(
          {
            url,
            method: 'GET',
            headers: cached
              ? { accept: 'application/json', 'if-none-match': cached.etag }
              : { accept: 'application/json' },
            timeoutMs,
          },
          deps.signal ? { signal: deps.signal } : undefined
        )
      } catch (condErr) {
        // 304 Not Modified：服务端确认与上次 ETag 完全一致，直接零解析返回缓存行
        if (cached !== undefined && (condErr as { status?: unknown } | null)?.status === 304) {
          attempts.push({ url, ok: true })
          return { rows: cached.parsed.rows, invalid: cached.parsed.invalid, baseUrl: baseOf(baseUrl), attempts }
        }
        // 若跨源静态站在浏览器端未对 If-None-Match 开放 CORS 预检，自动剔除条件头退回普通 GET
        if (cached !== undefined && reasonOf(condErr) === 'network' && !deps.signal?.aborted) {
          deps.etagCache?.delete(url)
          response = await deps.network.fetchJson<unknown>(
            { url, method: 'GET', headers: { accept: 'application/json' }, timeoutMs },
            deps.signal ? { signal: deps.signal } : undefined
          )
        } else {
          throw condErr
        }
      }
      const parsed = parseAnnouncementPayload(response.data)
      if (parsed === null) {
        attempts.push({ url, ok: false, reason: 'payload' })
        continue
      }
      const responseEtag = response.headers?.etag ?? response.headers?.ETag
      if (deps.etagCache && typeof responseEtag === 'string' && responseEtag.trim() !== '') {
        deps.etagCache.set(url, { etag: responseEtag.trim(), parsed })
      }
      attempts.push({ url, ok: true })
      return { rows: parsed.rows, invalid: parsed.invalid, baseUrl: baseOf(baseUrl), attempts }
    } catch (error) {
      attempts.push({ url, ok: false, reason: reasonOf(error), detail: detailOf(error) })
    }
  }
  notify(deps, { kind: 'unavailable', baseUrl: null, attempts, rows: 0, invalid: 0, invalidProblems: [] })
  return null
}

export type RemoteAnnouncementSource = {
  /** 与 `features/announcements/types.ts` 的 `AnnouncementPort` 结构一致，可直接注入 */
  list(signal?: AbortSignal): Promise<readonly unknown[]>
  /** 最近一次成功拉取的完整结果（含坏行）；从未成功为 `null` */
  lastResult(): RemoteAnnouncementResult | null
  /** 最近一次拉取标出的坏行（接线层可据此提示「有 N 条公告无法显示」） */
  lastInvalid(): readonly RemoteAnnouncementProblem[]
}

/**
 * 把适配器包成 `AnnouncementPort` 的形状。
 *
 * `list` 返回**已通过宽松解析的合法行**，坏行只上报（`lastInvalid()`）不抛出 —— 上层
 * `listAnnouncements` 的严格校验因此仍然通过，列表照常可用。
 *
 * 全挂（`fetchAnnouncements` 返回 `null`）时本方法**抛错**，这看起来与「失败返回 null」矛盾，
 * 其实是两层各自的合同：
 *   · 适配器层（`fetchAnnouncements`）对「拿不到公告」这件事给 `null`，不制造异常；
 *   · 端口层的 `AnnouncementPort.list` 合同是「拿不到就抛，由 `listAnnouncements` 统一降级成
 *     `ok:false / unread:null`」。若这里返回 `[]`，上层会当成「服务端说一条公告都没有」，
 *     把「3 条未读」抹成 0 —— 正是本工作包要防的那件事。
 */
export const createAnnouncementPort = (deps: RemoteAnnouncementDeps): RemoteAnnouncementSource => {
  let last: RemoteAnnouncementResult | null = null
  const etagCache = deps.etagCache ?? new Map<string, AnnouncementEtagEntry>()
  return {
    async list(signal?: AbortSignal) {
      last = await fetchAnnouncements({ ...deps, etagCache, signal: signal ?? deps.signal })
      if (last === null) {
        throw new Error('announcements-unavailable')
      }
      if (last.invalid.length > 0 || last.rows.length === 0) {
        notify(deps, {
          kind: last.rows.length === 0 ? 'empty' : 'invalid',
          baseUrl: last.baseUrl,
          attempts: last.attempts,
          rows: last.rows.length,
          invalid: last.invalid.length,
          invalidProblems: last.invalid.slice(0, 5).map((item) => item.problem),
        })
      }
      return last.rows
    },
    lastResult() {
      return last
    },
    lastInvalid() {
      return last === null ? [] : last.invalid
    },
  }
}
