/**
 * F13 announcements 的接线（W14-01 子项 B）。
 *
 * 两半各自独立，都能单独坏：
 *   · **拉取** —— W13-06 的远程适配器（`src/infrastructure/announcements/remoteAdapter.ts`），
 *     主备静态站 + 宽松解析 + 全挂抛错（让上层降级成 `ok:false / unread:null`，不冒充「没有公告」）；
 *   · **已读状态** —— 同步键值（`StorageLike`），存一个 id 数组。读写都是同步的（端口合同如此），
 *     所以存不进去要当场抛，由 `features/announcements` 收成 `read-state-unavailable`。
 *
 * 为什么已读账不放进 SQLite：它是「界面偏好」量级的小账，进主库会让「公告读没读过」
 * 与「聊天数据完整性」耦合在一起 —— 主库正在迁移时公告徽标就没得读了。
 */
import {
  GATE_BOOK_STORAGE_KEY,
  parseGateBook,
  shouldRefresh,
  type AnnouncementPort,
  type AnnouncementReadStore,
  type GateBook,
} from '../../../../../src/features/announcements/index.js'
import {
  createAnnouncementPort,
  type RemoteAnnouncementDiagnostic,
} from '../../../../../src/infrastructure/announcements/remoteAdapter.js'
import type { NetworkPort } from './modelsDeps.js'
import type { StorageLike } from './storage.js'

/** 已读 id 账的存储键（与其它设置项同一前缀）。 */
export const ANNOUNCEMENT_READ_KEY = 'chat-demo:announcement-read-v1'

const parseIds = (raw: string | null): readonly string[] => {
  if (raw === null || raw.trim() === '') {
    return []
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    // 账坏了当「一条都没读过」：徽标会重算成「全未读」，比让公告页整页炸掉好，
    // 但不静默 —— 下一次 write 会把它覆盖成合法数组。
    return []
  }
  return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : []
}

export const createAnnouncementReadStore = (
  storage: StorageLike,
  key: string = ANNOUNCEMENT_READ_KEY,
): AnnouncementReadStore => ({
  read: () => parseIds(storage.getItem(key)),
  write: (ids) => {
    storage.setItem(key, JSON.stringify([...ids]))
  },
})

/**
 * 门禁账（`{ [id]: finishedAt }`，键 `GATE_BOOK_STORAGE_KEY`）的读写面。
 * 账只增不减：`write` 把传入的账与已落盘的账**合并**（并集，同 id 保留较早的完成时刻），
 * 所以调用方即使拿着一份旧内存账来写，也不会把已有记录写丢。
 */
export type AnnouncementGateBookStore = {
  read(): GateBook
  write(book: GateBook): void
}

export const createAnnouncementGateBookStore = (
  storage: StorageLike,
  key: string = GATE_BOOK_STORAGE_KEY,
): AnnouncementGateBookStore => {
  const read = (): GateBook => {
    const raw = storage.getItem(key)
    if (raw === null || raw.trim() === '') {
      return {}
    }
    try {
      return parseGateBook(JSON.parse(raw) as unknown)
    } catch {
      // 账坏了当空账：最坏是多弹一次强制阅读，不让公告整页炸掉；下一次 write 会覆盖成合法 JSON。
      return {}
    }
  }
  return {
    read,
    write: (book) => {
      const merged: Record<string, number> = { ...book }
      for (const [id, at] of Object.entries(read())) {
        const mine = merged[id]
        merged[id] = mine === undefined ? at : Math.min(mine, at)
      }
      storage.setItem(key, JSON.stringify(merged))
    },
  }
}

export type RemoteAnnouncementWiring = {
  readonly network: NetworkPort
  /** 主备静态站（按顺序试，第一个能拿到合法载荷的算成功）。域名只从这里来。 */
  readonly baseUrls: readonly string[]
  readonly timeoutMs?: number
  /** 诊断旁路（测试注入）；缺省打 `[announce]` 前缀的 console.warn，logcat 可 grep */
  readonly onDiagnostic?: (event: RemoteAnnouncementDiagnostic) => void
  /** 时钟（单测注入；缺省 `Date.now`）。只用来记「上次成功的时刻」，判定仍走 F13 的 `shouldRefresh`。 */
  readonly now?: () => number
}

/**
 * 公告诊断日志（常驻）：只在 拉取失败 / 有坏行 / 合法行为空 时打一行，供真机 logcat 定位。
 * 内容 = 事件类别、命中的 base、每次尝试的 地址+结果+原因、条数、坏行字段名；**绝不打印响应正文**。
 */
export const formatAnnouncementDiagnostic = (event: RemoteAnnouncementDiagnostic): string => {
  const attempts = event.attempts
    .map((a) => `${a.url} => ${a.ok ? 'ok' : `${a.reason ?? 'fail'}${a.detail === undefined ? '' : `(${a.detail})`}`}`)
    .join(' | ')
  const problems = event.invalidProblems.length === 0 ? '' : ` problems=[${event.invalidProblems.join(',')}]`
  return `[announce] ${event.kind} baseUrl=${event.baseUrl ?? '-'} rows=${event.rows} invalid=${event.invalid}${problems} attempts=${attempts}`
}

/**
 * 远程公告端口（`features/announcements` 只认 `list()`）。
 *
 * **一次会话只拉一次**（Issue #23 验收第 4 项：卸载重挂载不得产生重复外部请求）：
 *   · 快照缓存 + 单飞：TTL 内直接回上次成功拉到的行；并发调用共享同一个在途 Promise
 *     （与 `src/services/diagnostics/memorySink.ts:122` 的 `inflight ??=` 同一写法）。
 *   · 「什么时候该重拉」**完整复用** F13 的 `cachePolicy.ts`（`shouldRefresh`：1 小时 TTL），
 *     不在这里另写时间常数 —— 刷新策略是业务口径，全仓只该有一份真源。
 *   · 为什么缓存在**端口层**而不是缓存 `listAnnouncements()` 的结果：本层缓存的是原始行，
 *     `listAnnouncements` 每次都照旧跑「读已读账 → 打 read 标记 → 数未读」，所以
 *     「标已读之后徽标/字重立刻变」不需要任何失效钩子；一旦把缓存上移到用例结果层，
 *     未读标记就会读到旧快照（弹窗「5 秒强制阅读」「未读红点」都会失真）。
 *   · 失败**不进缓存**：端口抛错 = 这次没拉到，下一次调用重新发请求，不会被一次断网钉死
 *     （与 `listAnnouncements` 的降级口径一致：`ok:false / unread:null`，不清列表）。
 *   · 生命周期跟随装配产物（进程内一份，冷启动即空）：应用重启/重装就会重新拉一次，
 *     不存在「缓存到永远不刷」。
 */
export const createRemoteAnnouncementPort = (wiring: RemoteAnnouncementWiring): AnnouncementPort => {
  const port = createAnnouncementPort({
    network: wiring.network,
    baseUrls: wiring.baseUrls,
    ...(wiring.timeoutMs === undefined ? {} : { timeoutMs: wiring.timeoutMs }),
    onDiagnostic:
      wiring.onDiagnostic ??
      ((event) => {
        console.warn(formatAnnouncementDiagnostic(event))
      }),
  })
  const now = wiring.now ?? (() => Date.now())
  /** 上次**成功**拉到的行；`null` = 还没有可用快照（首拉 / 每次都失败） */
  let snapshot: readonly unknown[] | null = null
  /** 上次**成功**的时刻（喂 `shouldRefresh` 的 `lastSuccessAt`） */
  let lastSuccessAt: number | null = null
  /** 在途请求（单飞）；结束即清空，失败不会留下一个永远在飞的 Promise */
  let inflight: Promise<readonly unknown[]> | null = null

  const load = (signal?: AbortSignal): Promise<readonly unknown[]> => {
    const started = port.list(signal).then((rows) => {
      snapshot = rows
      lastSuccessAt = now()
      return rows
    })
    const tracked = started.finally(() => {
      if (inflight === tracked) {
        inflight = null
      }
    })
    inflight = tracked
    return tracked
  }

  return {
    list(signal?: AbortSignal) {
      // 取消信号是合同的一部分：已经取消的调用方要拿到「取消」，不能拿缓存冒充「没公告」
      if (signal?.aborted === true) {
        return Promise.reject(new Error('announcements-aborted'))
      }
      if (snapshot !== null && !shouldRefresh({ lastSuccessAt, now: now(), visible: true })) {
        return Promise.resolve(snapshot)
      }
      if (inflight !== null) {
        // 并发/重挂载共用这一次请求（调用方的 signal 只作用于它自己发起的那次请求）
        return inflight
      }
      return load(signal)
    },
  }
}
