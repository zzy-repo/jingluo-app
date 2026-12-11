/**
 * F13 公告：**强制阅读门禁**（纯状态机，时间一律由调用方传进来）。
 *
 * 上游 `readGate` 的口径有三份账，别混：
 *   1. **已读表**（`{ [id]: timestamp }`，`index.ts` 的 list/markRead 用的那份）：界面点掉就算已读；
 *   2. **门禁账**（本文件，`{ [id]: finishedAt }`）：按 **id** 记账 ——「这条公告已经强制读过 5 秒，
 *      永远不再强制」。它比已读表更严：已读只是红点没了，门禁账决定**还要不要拦人**；
 *   3. 未读数：`unreadCount` 在领域层（`index.ts` / `cachePolicy.ts`）算完，界面直接拿最终形状。
 *
 * 为什么单独一份账：已读表会被「标记全部已读」之类的操作批量写，门禁账不能跟着被写掉，
 * 否则「全部已读」一点，5 秒强制阅读就永久失效了。
 *
 * 计时规则（**写死在这里，单测逐条钉住**，改之前先读 `tests/unit/w13-06-read-gate.test.mjs`）：
 *   R1 累计只取 **tick 之间的墙钟增量**，单次增量 < 0（时钟回拨）按 0 算；
 *   R2 `lastTickAt` **单调不减**（取 `max(上次, now)`），所以回拨之后 `remainMs` 不可能被抬到
 *      超过初始的 `GATE_DURATION_MS` —— 回拨既不能「瞬间读完」，也不能「倒回去重读」；
 *   R3 切后台用 `pauseGate` 冻结累计，回前台用 `resumeGate` 从当前时刻继续：**累计不清零**
 *      （首页→详情→返回、来电打断之后，用户不需要把 5 秒再读一遍）；后台时间**不计入**；
 *   R4 `accumulatedMs` 上限 = `GATE_DURATION_MS`，`canDismiss = remainMs <= 0`。
 *
 * 本文件零 import、零全局：不读 `Date.now()`、不碰存储、不碰 UI。
 */

/** 强制阅读时长：5 秒。上游同值（`readGate` 的 `MIN_READ_MS`）。 */
export const GATE_DURATION_MS = 5_000

/** 门禁账在存储里的键（值形如 `{ [id]: finishedAt }`；读回来必须先过 `parseGateBook`）。 */
export const GATE_BOOK_STORAGE_KEY = 'chat-demo:announcement-gate-book'

/** 门禁账：`{ [公告 id]: 完成门禁的时刻 }`。**只增不减**，没有「清空」入口。 */
export type GateBook = Readonly<Record<string, number>>

/** 一次门禁会话的账面（纯数据，可序列化，便于调试 / 单测直接比对）。 */
export type GateSession = {
  readonly id: string
  /** 已累计的阅读时长（毫秒，0..GATE_DURATION_MS） */
  readonly accumulatedMs: number
  /** 上次推进到的时刻；**单调不减**（R2） */
  readonly lastTickAt: number
  /** 切后台冻结中（R3）：`tick` 不推进，`resumeGate` 解冻 */
  readonly paused: boolean
}

/** `tick` 的返回值：界面直接拿 `remainMs` 画进度、拿 `canDismiss` 决定关不关按钮。 */
export type GateTick = {
  readonly remainMs: number
  readonly elapsedMs: number
  readonly canDismiss: boolean
}

/** 会话仓库：`tick(id, now)` 要按 id 找回账面，所以需要一处「内存里的账」。 */
export type GateSessions = {
  start(id: string, now: number): GateSession
  peek(id: string): GateSession | null
  tick(id: string, now: number): GateTick
  pause(id: string, now: number): GateTick
  resume(id: string, now: number): GateTick
  clear(id: string): void
  /** 当前在场的会话 id（调用方可据此在页面切走时全部暂停） */
  ids(): readonly string[]
}

export const normalizeAnnouncementId = (id: unknown): string => (typeof id === 'string' ? id.trim() : '')

const finiteOr = (value: unknown, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) ? value : fallback

const clampElapsed = (value: number): number => Math.min(GATE_DURATION_MS, Math.max(0, value))

const tickOf = (session: GateSession): GateTick => {
  const elapsedMs = clampElapsed(session.accumulatedMs)
  return { remainMs: GATE_DURATION_MS - elapsedMs, elapsedMs, canDismiss: elapsedMs >= GATE_DURATION_MS }
}

/**
 * 造一个会话仓库。生产 = 每个公告页一份（`createGateSessions()` 在页面挂载时建），
 * 单测 = 每个用例一份，互不串账。
 *
 * 为什么不把状态放模块顶层：那样同一进程里两个用例、或两个公告详情页会共享账面，
 * 「切走再回来」在测试里永远复现不出来。
 */
export const createGateSessions = (): GateSessions => {
  const store = new Map<string, GateSession>()

  const start = (id: string, now: number): GateSession => {
    const key = normalizeAnnouncementId(id)
    const session: GateSession = { id: key, accumulatedMs: 0, lastTickAt: finiteOr(now, 0), paused: false }
    if (key !== '') {
      store.set(key, session)
    }
    return session
  }

  const remember = (session: GateSession): GateSession => {
    if (session.id !== '') {
      store.set(session.id, session)
    }
    return session
  }

  /** 推进到 `now`（R1/R2/R4）。冻结中直接返回冻结时的账面。 */
  const advance = (id: string, now: number): { session: GateSession; tick: GateTick } => {
    const key = normalizeAnnouncementId(id)
    const current = store.get(key) ?? start(key, now)
    if (current.paused) {
      return { session: current, tick: tickOf(current) }
    }
    const at = finiteOr(now, current.lastTickAt)
    const delta = Math.max(0, at - current.lastTickAt)
    const session: GateSession = {
      id: current.id,
      accumulatedMs: clampElapsed(current.accumulatedMs + delta),
      lastTickAt: Math.max(current.lastTickAt, at),
      paused: false,
    }
    return { session: remember(session), tick: tickOf(session) }
  }

  return {
    start,
    peek(id) {
      return store.get(normalizeAnnouncementId(id)) ?? null
    },
    tick(id, now) {
      return advance(id, now).tick
    },
    pause(id, now) {
      const { session, tick } = advance(id, now)
      const paused: GateSession = { ...session, paused: true }
      remember(paused)
      return tick
    },
    resume(id, now) {
      const key = normalizeAnnouncementId(id)
      const current = store.get(key) ?? start(key, now)
      // 解冻时把基准挪到「现在」：后台那段时间不计入（R3），已累计的原样保留。
      const resumed = remember({
        id: current.id,
        accumulatedMs: current.accumulatedMs,
        lastTickAt: finiteOr(now, current.lastTickAt),
        paused: false,
      })
      return tickOf(resumed)
    },
    clear(id) {
      store.delete(normalizeAnnouncementId(id))
    },
    ids() {
      return [...store.keys()]
    },
  }
}

/**
 * 缺省会话仓库：`startGate(id, now)` / `tick(id, now)` 这种「只给 id 和时刻」的调用必须落在
 * **同一本账**上，否则「开始 → 4.9 秒后推进」会各拿到一本新账，5 秒门禁永远读不满。
 * 想要隔离（单测、多个详情页并存）就自己 `createGateSessions()` 传进来。
 */
export const sharedGateSessions: GateSessions = createGateSessions()

/** 开始门禁：`now` 由注入的时钟给（**不许**在这里读 `Date.now()`，否则 5 秒门禁没法单测）。 */
export const startGate = (id: string, now: number, sessions: GateSessions = sharedGateSessions): GateSession =>
  sessions.start(id, now)

/** 推进一帧：返回 `{ remainMs, canDismiss }`。会话不存在时按「刚开始」处理（不抛错）。 */
export const tick = (id: string, now: number, sessions: GateSessions = sharedGateSessions): GateTick =>
  sessions.tick(id, now)

/** 切后台（R3）：冻结累计，返回冻结时的 `{ remainMs, canDismiss }`。 */
export const pauseGate = (id: string, now: number, sessions: GateSessions = sharedGateSessions): GateTick =>
  sessions.pause(id, now)

/** 回前台（R3）：从 `now` 继续累计，已累计时间不清零。 */
export const resumeGate = (id: string, now: number, sessions: GateSessions = sharedGateSessions): GateTick =>
  sessions.resume(id, now)

export type GateFinishOutcome = {
  /** 新的门禁账（**只增不减**；未完成时原样返回） */
  readonly book: GateBook
  /** 这次是否真的记了账 */
  readonly recorded: boolean
  readonly tick: GateTick
  reason?: 'invalid-id' | 'not-elapsed' | 'already-recorded'
}

/**
 * 结束门禁并记账。
 *
 * 只有「确实读满 5 秒」才写账 —— 没满就关掉的公告，下次还得重新强制，
 * 否则「弹出来 0.2 秒立刻关掉」也能把自己标成永久已读，门禁等于没有。
 * 已经在账上的 id 保留**第一次**的 finishedAt（幂等，不刷新时间）。
 */
export const finish = (
  id: string,
  now: number,
  book: GateBook = {},
  sessions: GateSessions = sharedGateSessions
): GateFinishOutcome => {
  const key = normalizeAnnouncementId(id)
  if (key === '') {
    return { book, recorded: false, tick: { remainMs: GATE_DURATION_MS, elapsedMs: 0, canDismiss: false }, reason: 'invalid-id' }
  }
  const frame = sessions.tick(key, now)
  if (isPermanentlyRead(key, book)) {
    sessions.clear(key)
    return { book, recorded: false, tick: frame, reason: 'already-recorded' }
  }
  if (!frame.canDismiss) {
    return { book, recorded: false, tick: frame, reason: 'not-elapsed' }
  }
  sessions.clear(key)
  return { book: Object.freeze({ ...book, [key]: finiteOr(now, 0) }), recorded: true, tick: frame }
}

/** 这条公告是否已经强制读过了（按 **id** 记账，与已读表无关）。 */
export const isPermanentlyRead = (id: string, book: GateBook | null | undefined): boolean => {
  const key = normalizeAnnouncementId(id)
  if (key === '' || !book || typeof book !== 'object') {
    return false
  }
  if (!Object.prototype.hasOwnProperty.call(book, key)) {
    return false
  }
  const at = book[key]
  return typeof at === 'number' && Number.isFinite(at)
}

/** 还需要弹门禁吗？（`!isPermanentlyRead`，单独给出是为了让调用点读起来是句人话） */
export const needsGate = (id: string, book: GateBook | null | undefined): boolean => !isPermanentlyRead(id, book)

/**
 * 读存储回来的门禁账：只保留「非空 id → 有限数字」，坏条目直接丢（账本坏了不该拦住所有人）。
 * 返回值是新的冻结对象，不改入参。
 */
export const parseGateBook = (raw: unknown): GateBook => {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return Object.freeze({})
  }
  const out: Record<string, number> = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const key = k.trim()
    if (key === '' || typeof v !== 'number' || !Number.isFinite(v)) {
      continue
    }
    out[key] = v
  }
  return Object.freeze(out)
}
