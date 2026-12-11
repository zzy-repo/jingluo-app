/**
 * W11-07 —— 移动端会话抽屉的展示层控制器（可单测，无 React 依赖的核心 + 一层极薄 hook）。
 *
 * 这个文件回答四个问题，每个都在下面有对应的断言对象：
 *   1. **分组**（今天 / 昨天 / 7 天内 / 按月）：分组规则**不在这里重写**，直接调
 *      `src/features/sessions` 的 `groupSessions` —— 同一条规则只有一份真源。时间与时区
 *      由注入的 `clock` / `startOfDay` 决定，所以「边界时刻」与「时区」都能被断言，
 *      而不是看运行环境的运气。
 *   2. **置顶 / 重命名 / 删除**：走 F01 的公开用例（`renameSession` / `deleteSession`），
 *      本层不直接写存储；置顶是 `saveSession(pinnedAt)` —— 与 W10-06 的口径一致
 *      （缺键即未置顶，`null` 不出键）。
 *   3. **删除的墓碑语义（W10-04）**：删会话 = 先写墓碑 → 再删会话 → 再回收附件字节。
 *      墓碑本体按 `services/chat/protection/deletionContract` 的合同算好（那条合同是纯的，
 *      不碰 idb），落盘交给注入端口。
 *   4. **失败关闭**：任何端口缺失 ⇒ 对应区块 `wired:false`、显示「未接线」、动作返回
 *      `{ok:false, code:'unwired'}`。没有端口时的搜索**不许**降级成本地 substring 过滤。
 *
 * 为什么核心是一个 `createSessionsScreen()` 而不是一个直接读写 React state 的 hook：
 * 这一层的每条规则（墓碑写没写、缺端口怎么拒、分组边界）都必须能在 Node 里跑断言，
 * 而 React 渲染器在单测里既慢又不给结构化证据。hook 只是把控制器接到 `useSyncExternalStore`。
 */
import { useSyncExternalStore } from 'react'

import {
  checkSessionForDeletion,
  deleteSession,
  groupSessions,
  listSessions,
  openSession,
  renameSession,
} from '../../../../../src/features/sessions/index.js'
import type {
  SessionClock,
  SessionGroup,
  SessionStorePort,
} from '../../../../../src/features/sessions/index.js'
import { objectRef, objectTombstone } from '../../../../../src/services/chat/protection/deletionContract.js'
import type { SessionSummary } from '../../../../../src/services/contracts/chat.js'

import {
  blockAvailability,
  describeError,
  screenOk,
  screenRefuse,
  unwiredDetail,
  type AccountScopePort,
  type AttachmentReclaimPort,
  type ScreenOutcome,
  type SessionAttachmentRefsPort,
  type SessionSearchHit,
  type SessionSearchPort,
  type TombstoneWritePort,
} from './ports.js'

/** 会话抽屉里的可禁用区块。id 是稳定标识（界面按它取 testID / 文案）。 */
export const SESSIONS_BLOCK_IDS = [
  'list',
  'rename',
  'pin',
  'delete',
  'search',
] as const
export type SessionsBlockId = (typeof SESSIONS_BLOCK_IDS)[number]

const BLOCK_LABELS: Readonly<Record<SessionsBlockId, string>> = {
  list: '会话列表',
  rename: '重命名',
  pin: '置顶',
  delete: '删除会话',
  search: '全文搜索',
}

/** 每个区块**必须有**的端口。缺一个就整块禁用（不是「部分可用」）。 */
const BLOCK_REQUIREMENTS: Readonly<Record<SessionsBlockId, readonly string[]>> = {
  list: ['store', 'clock', 'translate'],
  rename: ['store'],
  pin: ['store', 'clock'],
  // 删除要三样：墓碑落盘、原件引用、字节回收。少任何一样都不许删 ——
  // 少了墓碑，恢复会把删掉的会话装回来；少了回收，库里留孤儿字节（W8-14 §2）。
  delete: ['store', 'clock', 'scope', 'tombstones', 'attachmentRefs', 'attachments'],
  search: ['search'],
}

export type SessionsScreenPorts = {
  readonly store?: SessionStorePort
  readonly clock?: SessionClock
  /** 分组标签的翻译函数（i18n 由装配层注入；本层不持有文案表）。 */
  readonly translate?: (key: string) => string
  readonly startOfDay?: (atMs: number) => number
  readonly search?: SessionSearchPort
  readonly tombstones?: TombstoneWritePort
  readonly attachmentRefs?: SessionAttachmentRefsPort
  readonly attachments?: AttachmentReclaimPort
  readonly scope?: AccountScopePort
  /**
   * SES-01：停掉该会话**正在回答的那一轮**，并等它的收尾落盘结束。
   *
   * 为什么删除前必须有它：会话的回复是流式落盘的，删除只是把会话行删掉；那一轮收尾时的写入
   * 会把整条会话（含消息）**再写回库里** —— 用户看到的是「删了，过一会儿又回来了」。
   * 停轮必须早于写墓碑、早于删除，否则收尾写入一定落在删除之后。
   *
   * 端口缺省（原生没有轮次登记表时）不阻断删除：`ChatRoundRegistry` 只提供 `abort`，
   * 装配层有就接；没有就退化成「删完再复查重删」（见 `removeSession` 的复查段）。
   */
  readonly roundStop?: SessionRoundStopPort
  /**
   * SES-06：置顶/取消置顶的**单字段**写入（`pinnedAt` 一个键）。
   *
   * 为什么不用 `store.saveSession`：那是整条覆盖写 —— 先 `loadSession` 拿到含全部消息的快照，
   * 再整条写回；此刻若有一轮在追加消息，新消息会被这份旧快照盖掉。仓内已有单字段写端
   * （`src/services/chat/db.ts` 的 `pinSession`，抽屉侧走的就是它），这里与它合流。
   * 缺省时退回 `saveSession`（保持旧行为，不静默跳过置顶）。
   */
  readonly pinSession?: PinSessionPort
}

/** SES-01：停轮端口（`abort` 那一轮 + 等它的收尾落盘结束）。 */
export type SessionRoundStopPort = {
  stop(sessionId: string): Promise<void>
}

/** SES-06：单字段置顶端口。`undefined` = 取消置顶（缺键即未置顶，`null` 不出键）。 */
export type PinSessionPort = (sessionId: string, pinnedAt: number | undefined) => Promise<void>

export type BlockView = {
  readonly id: SessionsBlockId
  readonly label: string
  readonly wired: boolean
  readonly missing: readonly string[]
  /** 未接线说明（端口齐全时为空串）。界面把它原样画出来，不自己编原因。 */
  readonly note: string
}

/** 全文搜索的四态 + 「未接线」态。没有端口时是 `unwired`，不是「搜到 0 条」。 */
export type SearchView =
  | { readonly kind: 'unwired'; readonly note: string }
  | { readonly kind: 'idle' }
  | { readonly kind: 'searching'; readonly query: string }
  | {
      readonly kind: 'ok'
      readonly query: string
      readonly ids: readonly string[]
      readonly hits?: readonly SessionSearchHit[]
      readonly nextOffset?: number
    }
  | { readonly kind: 'error'; readonly query: string; readonly detail: string }

/**
 * 屏幕状态。`status` 里 `unwired` 与 `ready` 分开：端口没接时既不是「加载中」也不是
 * 「空列表」—— 空列表会让用户以为会话都没了，那是最坏的降级。
 */
export type SessionsScreenState = {
  readonly status: 'unwired' | 'idle' | 'loading' | 'ready' | 'error'
  readonly groups: readonly SessionGroup[]
  readonly summaries: readonly SessionSummary[]
  /**
   * SES-02：**界面唯一该读的列表**。
   *
   * 有搜索命中时 = 命中 id 的顺序（没命中的不在里面）；其余情况 = 全量（`summaries` 顺序）。
   * 以前命中 id 只用来显示「命中 N 条」，列表仍画全量 —— 用户搜了等于没搜，也点不进去。
   */
  readonly visibleSummaries: readonly SessionSummary[]
  readonly query: string
  readonly search: SearchView
  readonly error: { readonly code: string; readonly detail: string } | null
  /** 最近一次被拒的操作：界面据此显示「为什么不让我点」，而不是让按钮点了没反应。 */
  readonly refusal: { readonly code: string; readonly detail: string } | null
  readonly blocks: Readonly<Record<SessionsBlockId, BlockView>>
}

export type SessionDeletionReport = {
  readonly id: string
  /** 实际写下去的墓碑（合同对象）。测试直接断言它的 `objectId` / `reason` / `collected`。 */
  readonly tombstone: unknown
  readonly removedFiles: readonly string[]
  readonly removedAssets: readonly string[]
}

export type SessionsScreen = {
  getState(): SessionsScreenState
  subscribe(listener: () => void): () => void
  refresh(): Promise<ScreenOutcome<readonly SessionSummary[]>>
  setQuery(query: string): Promise<ScreenOutcome<readonly string[]>>
  loadMoreSearch(): Promise<void>
  rename(sessionId: string, title: string): Promise<ScreenOutcome<{ id: string; title: string }>>
  togglePin(sessionId: string): Promise<ScreenOutcome<{ id: string; pinnedAt: number | null }>>
  removeSession(sessionId: string): Promise<ScreenOutcome<SessionDeletionReport>>
}

const blocksOf = (ports: SessionsScreenPorts): Readonly<Record<SessionsBlockId, BlockView>> => {
  const view = {} as Record<SessionsBlockId, BlockView>
  for (const id of SESSIONS_BLOCK_IDS) {
    const requirements = BLOCK_REQUIREMENTS[id]
    const required: Record<string, unknown> = {}
    for (const key of requirements) {
      required[key] = (ports as Record<string, unknown>)[key]
    }
    const availability = blockAvailability(required)
    view[id] = {
      id,
      label: BLOCK_LABELS[id],
      wired: availability.wired,
      missing: availability.missing,
      note: unwiredDetail(availability.missing),
    }
  }
  return view
}

/**
 * SES-01：删除后的复查次数与间隔。
 *
 * 停轮（`ChatRoundRegistry.abort`）只是按下取消，收尾落盘是异步的；轮次登记表没有 `whenIdle`，
 * 所以用「有界复查」代替「等 idle」：3 × 15ms 足够覆盖一次收尾写盘，又不会把删除按钮拖成秒级等待。
 */
const REMOVE_VERIFY_ATTEMPTS = 3
const REMOVE_VERIFY_INTERVAL_MS = 15

/** SES-02：把「命中 id」和「摘要」拼成界面该画的那一份（命中顺序优先，重复 id 只留一条）。 */const visibleOf = (
  summaries: readonly SessionSummary[],
  search: SearchView
): readonly SessionSummary[] => {
  if (search.kind !== 'ok') {
    return summaries
  }
  const byId = new Map(summaries.map((summary) => [summary.id, summary]))
  const seen = new Set<string>()
  const hits: SessionSummary[] = []
  for (const id of search.ids) {
    const found = byId.get(id)
    if (found !== undefined && !seen.has(id)) {
      seen.add(id)
      hits.push(found)
    }
  }
  return hits
}

/** 控制器工厂。端口全部可选：缺了就是「未接线」，不是「悄悄地用默认实现顶上」。 */
export const createSessionsScreen = (ports: SessionsScreenPorts): SessionsScreen => {
  const blocks = blocksOf(ports)
  const listeners = new Set<() => void>()
  /**
   * SES-04：搜索序号。每次输入 +1；`await` 回来时序号已经变了就**丢弃这次结论** ——
   * 否则慢查询后返回会把「fast」的结论盖成「slow」的，用户看着新词、读着旧结果。
   */
  let searchSeq = 0
  /**
   * SES-01：同一会话的删除请求合并成一次。
   * 连点两次「删除」（两个确认层先后确认）会并发出两次删除，旧实现会写两条墓碑、
   * 并在第二次落进「记忆已清、会话仍在」的部分失败分支。这里以 id 为键复用同一个 promise。
   */
  const deletesInFlight = new Map<string, Promise<ScreenOutcome<SessionDeletionReport>>>()

  let state: SessionsScreenState = {
    status: blocks.list.wired ? 'idle' : 'unwired',
    groups: [],
    summaries: [],
    visibleSummaries: [],
    query: '',
    search: blocks.search.wired ? { kind: 'idle' } : { kind: 'unwired', note: blocks.search.note },
    error: null,
    refusal: blocks.list.wired ? null : { code: 'unwired', detail: blocks.list.note },
    blocks,
  }

  const emit = (next: SessionsScreenState): void => {
    state = next
    for (const listener of listeners) {
      listener()
    }
  }

  /** 拒绝一条操作：状态里留下「为什么」，返回明确的失败。**不**返回成功、**不**改列表。 */
  const refuse = <T>(code: 'unwired' | 'failed' | 'rejected', detail: string): ScreenOutcome<T> => {
    emit({ ...state, refusal: { code, detail } })
    return screenRefuse<T>(code, detail)
  }

  /** 区块可用性检查：缺端口直接拒，说明里带上缺了哪些名字。 */
  const requireBlock = (id: SessionsBlockId): ScreenOutcome<true> => {
    const block = blocks[id]
    if (!block.wired) {
      return screenRefuse<true>('unwired', block.note)
    }
    return screenOk(true)
  }

  const refresh = async (): Promise<ScreenOutcome<readonly SessionSummary[]>> => {
    const gate = requireBlock('list')
    if (!gate.ok) {
    emit({
      ...state,
      status: 'unwired',
      groups: [],
      summaries: [],
      visibleSummaries: [],
      refusal: { code: gate.code, detail: gate.detail },
    })
      return screenRefuse<readonly SessionSummary[]>(gate.code, gate.detail)
    }
    emit({ ...state, status: 'loading', error: null })
    const listed = await listSessions({ store: ports.store as SessionStorePort })
    if (!listed.ok) {
      // 失败关闭：不把「读不出来」折成空列表。
      emit({
        ...state,
        status: 'error',
        error: { code: listed.error.code, detail: listed.error.message },
        refusal: { code: 'failed', detail: listed.error.message },
      })
      return screenRefuse('failed', listed.error.message)
    }
    // 分组输入必须已排序；`groupSessions` 内部会再排一次（分组是「按顺序切段」）。
    const groups = groupSessions(listed.value, {
      clock: ports.clock as SessionClock,
      translate: ports.translate as (key: string) => string,
      ...(ports.startOfDay === undefined ? {} : { startOfDay: ports.startOfDay }),
    })
    emit({
      ...state,
      status: 'ready',
      summaries: listed.value,
      groups,
      // 刷新后重算「界面该画的那一份」：搜索态继续按命中收敛，否则全量
      visibleSummaries: visibleOf(listed.value, state.search),
      error: null,
      refusal: null,
    })
    return screenOk<readonly SessionSummary[]>(listed.value)
  }

  const searchPageSize = 40
  const setQuery = async (query: string): Promise<ScreenOutcome<readonly string[]>> => {
    const limit = searchPageSize
    const trimmed = query.trim()
    const seq = ++searchSeq
    if (trimmed === '') {
      const idle: SearchView = blocks.search.wired ? { kind: 'idle' } : { kind: 'unwired', note: blocks.search.note }
      emit({ ...state, query, search: idle, visibleSummaries: state.summaries })
      return screenOk<readonly string[]>([])
    }
    const gate = requireBlock('search')
    if (!gate.ok) {
      emit({
        ...state,
        query,
        search: { kind: 'unwired', note: gate.detail },
        refusal: { code: gate.code, detail: gate.detail },
      })
      return screenRefuse<readonly string[]>(gate.code, gate.detail)
    }
    emit({ ...state, query, search: { kind: 'searching', query: trimmed } })
    try {
      const port = ports.search as SessionSearchPort
      const page = await port.searchPage?.(trimmed, limit + 1, 0)
      const hits = page?.slice(0, limit)
      const ids = hits?.map((hit) => hit.sessionId) ?? await port.search(trimmed)
      // SES-04：这期间用户又敲了字 → 本次结论作废（不 emit、不改列表），避免旧结果盖新查询
      if (seq !== searchSeq) {
        return screenOk<readonly string[]>(ids)
      }
      const search: SearchView = { kind: 'ok', query: trimmed, ids,
        ...(hits === undefined ? {} : { hits }),
        ...((page?.length ?? 0) > limit ? { nextOffset: limit } : {}),
      }
      emit({ ...state, query, search, visibleSummaries: visibleOf(state.summaries, search), refusal: null })
      return screenOk<readonly string[]>(ids)
    } catch (error) {
      const detail = describeError(error)
      if (seq !== searchSeq) {
        return screenRefuse<readonly string[]>('failed', detail)
      }
      emit({
        ...state,
        query,
        search: { kind: 'error', query: trimmed, detail },
        refusal: { code: 'failed', detail },
      })
      return screenRefuse('failed', detail)
    }
  }

  let loadingSearchPage: SearchView | undefined
  const loadMoreSearch = async (): Promise<void> => {
    const previous = state.search
    const port = ports.search
    if (previous.kind !== 'ok' || previous.nextOffset === undefined || previous.hits === undefined ||
      port?.searchPage === undefined || loadingSearchPage === previous) return
    loadingSearchPage = previous
    try {
      const page = await port.searchPage(previous.query, searchPageSize + 1, previous.nextOffset)
      if (state.search !== previous) return
      const alreadySeen = new Set(previous.ids)
      const next = page.slice(0, searchPageSize).filter((hit) => !alreadySeen.has(hit.sessionId))
      const hits = [...previous.hits, ...next]
      const search: SearchView = {
        kind: 'ok', query: previous.query, hits, ids: hits.map((hit) => hit.sessionId),
        ...(page.length > searchPageSize ? { nextOffset: previous.nextOffset + searchPageSize } : {}),
      }
      emit({ ...state, search, visibleSummaries: visibleOf(state.summaries, search), refusal: null })
    } catch (error) {
      if (state.search === previous) emit({ ...state, refusal: { code: 'failed', detail: describeError(error) } })
    } finally {
      if (loadingSearchPage === previous) loadingSearchPage = undefined
    }
  }

  const rename = async (sessionId: string, title: string): Promise<ScreenOutcome<{ id: string; title: string }>> => {
    const gate = requireBlock('rename')
    if (!gate.ok) {
      return refuse('unwired', gate.detail)
    }
    const renamed = await renameSession({ store: ports.store as SessionStorePort }, sessionId, title)
    if (!renamed.ok) {
      // `session-title-empty` 是「写完等于没写」的拒绝，归 rejected（用户能改），其余归 failed。
      const code = renamed.error.code === 'session-title-empty' ? 'rejected' : 'failed'
      return refuse(code, `${renamed.error.code}: ${renamed.error.message}`)
    }
    await refresh()
    return screenOk(renamed.value)
  }

  const togglePin = async (sessionId: string): Promise<ScreenOutcome<{ id: string; pinnedAt: number | null }>> => {
    const gate = requireBlock('pin')
    if (!gate.ok) {
      return refuse('unwired', gate.detail)
    }
    const store = ports.store as SessionStorePort
    const clock = ports.clock as SessionClock
    const opened = await openSession({ store }, sessionId)
    if (!opened.ok) {
      return refuse('rejected', `${opened.error.code}: ${opened.error.message}`)
    }
    const session = opened.value
    const wasPinned = typeof session.pinnedAt === 'number'
    // W10-06 口径：未置顶 = 缺键。取消置顶要把键**删掉**，留 `pinnedAt: undefined` 或 `null`
    // 都会被列表读成「置顶于 null」。
    const nextPinnedAt = wasPinned ? undefined : clock.now()
    /*
     * SES-06：优先走**单字段**写（`pinSession`），不再整条 `saveSession` 覆盖写。
     * 整条写的窗口里若有一轮在追加消息，那份「读—改—写」的旧快照会把新消息盖掉；
     * 单字段写只碰 `pinnedAt`，与抽屉侧（`db.ts` 的 `pinSession`）同一条路。
     * 端口缺省时退回整条写：置顶功能本身不能因此消失。
     */
    if (ports.pinSession !== undefined) {
      try {
        await ports.pinSession(sessionId, nextPinnedAt)
      } catch (error) {
        return refuse('failed', describeError(error))
      }
    } else {
      const next = { ...session } as Parameters<SessionStorePort['saveSession']>[0]
      if (nextPinnedAt === undefined) {
        delete next.pinnedAt
      } else {
        next.pinnedAt = nextPinnedAt
      }
      try {
        await store.saveSession(next)
      } catch (error) {
        return refuse('failed', describeError(error))
      }
    }
    await refresh()
    return screenOk({ id: sessionId, pinnedAt: nextPinnedAt === undefined ? null : nextPinnedAt })
  }

  /**
   * SES-01：删除会话的对外入口 —— 同一 id 的并发请求合并成一次（连点两次只写一条墓碑、只删一次）。
   */
  const removeSession = (sessionId: string): Promise<ScreenOutcome<SessionDeletionReport>> => {
    const existing = deletesInFlight.get(sessionId)
    if (existing !== undefined) {
      return existing
    }
    const task = removeSessionOnce(sessionId).finally(() => {
      deletesInFlight.delete(sessionId)
    })
    deletesInFlight.set(sessionId, task)
    return task
  }

  const removeSessionOnce = async (sessionId: string): Promise<ScreenOutcome<SessionDeletionReport>> => {
    const gate = requireBlock('delete')
    if (!gate.ok) {
      return refuse('unwired', gate.detail)
    }
    const store = ports.store as SessionStorePort
    const scope = ports.scope as AccountScopePort

    // 墓碑必须写明归属：scope 未知就不许删（不猜一个默认账号）。
    let scopeId: string | null
    try {
      scopeId = await scope.currentScopeId()
    } catch (error) {
      return refuse('failed', `读取当前账号失败：${describeError(error)}`)
    }
    if (scopeId === null || scopeId.trim() === '') {
      return refuse('rejected', '当前账号未知（scope 为空）：拒绝删除，避免把 A 的删除记成 B 的')
    }

    const opened = await checkSessionForDeletion({ store }, sessionId)
    if (!opened.ok) {
      return refuse('rejected', `${opened.error.code}: ${opened.error.message}`)
    }

    let refs: { readonly fileIds: readonly string[]; readonly assetIds: readonly string[] }
    try {
      refs = await (ports.attachmentRefs as SessionAttachmentRefsPort).refsOf(sessionId)
    } catch (error) {
      return refuse('failed', `读取会话引用的原件失败：${describeError(error)}`)
    }

    const clock = ports.clock as SessionClock
    /*
     * SES-01：**先停掉这一轮**，再写墓碑、再删。
     *
     * 回复是流式落盘的：只删行不停轮，那一轮收尾时的写入会把整条会话（含消息）再写回库里 ——
     * 用户看到的是「删掉了，过一会儿自己回来了」。停轮必须早于墓碑、早于删除，顺序不能换。
     * 停轮失败**不阻断**删除（删不掉的后果比「可能被写回」更糟）：留一条 refusal 痕迹，
     * 由下面的复查重删兜住没拦住的那次写回。
     */
    if (ports.roundStop !== undefined) {
      try {
        await ports.roundStop.stop(sessionId)
      } catch (error) {
        emit({ ...state, refusal: { code: 'failed', detail: `停轮失败（继续删除）：${describeError(error)}` } })
      }
    }

    const tombstone = objectTombstone({
      objectId: objectRef('session', sessionId),
      reason: 'session-delete',
      deletedAt: clock.now(),
      scopeId,
      // `collected` 让审计能回答「这条墓碑带走了哪些字节」——只写 scope 说不出丢了什么。
      collected: [
        ...refs.fileIds.map((id) => objectRef('file', id)),
        ...refs.assetIds.map((id) => objectRef('asset', id)),
      ],
    })

    // 顺序刻意是「先墓碑 → 再删 → 再回收」：中途崩掉时宁可留下「墓碑说删了但列表里还在」
    // （重删一次即可，且恢复不会复活），也不能留下「删了但没墓碑」（一恢复就复活，B12）。
    try {
      await (ports.tombstones as TombstoneWritePort).append([tombstone])
    } catch (error) {
      return refuse('failed', `墓碑写入失败，会话未删除：${describeError(error)}`)
    }

    const removed = await deleteSession({ store }, sessionId)
    if (!removed.ok) {
      return refuse(
        'failed',
        `墓碑已写入，但会话删除失败（可重试同一操作）：${removed.error.code}: ${removed.error.message}`
      )
    }

    /*
     * SES-01 复查：停轮只是「按下取消」，那一轮的收尾落盘是异步的 —— 它可能在删除之后才把
     * 会话写回来。这里**有界复查**（不写第二条墓碑）：还在就再删一次，最多 3 次。
     * 复查读不到（`loadSession` 抛错）按「已删」处理：这是尽力而为的兜底，不是新的判定源。
     */
    for (let attempt = 0; attempt < REMOVE_VERIFY_ATTEMPTS; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, REMOVE_VERIFY_INTERVAL_MS))
      let stillThere = false
      try {
        const reread = await store.loadSession(sessionId)
        stillThere = reread !== undefined && reread.id === sessionId
      } catch {
        stillThere = false
      }
      if (!stillThere) {
        break
      }
      try {
        await store.deleteSession(sessionId)
      } catch {
        // 复查重删失败不改变「已经删过」的结论：留待下一次删除操作重试，不在这里谎报成功
      }
    }

    let reclaimed: { readonly removedFiles: readonly string[]; readonly removedAssets: readonly string[] }
    try {
      reclaimed = await (ports.attachments as AttachmentReclaimPort).reclaim({
        sessionId,
        scopeId,
        fileIds: refs.fileIds,
        assetIds: refs.assetIds,
      })
    } catch (error) {
      await refresh()
      return refuse('failed', `会话已删除、墓碑已写入，但附件字节回收失败（会留下孤儿字节）：${describeError(error)}`)
    }

    await refresh()
    return screenOk({
      id: sessionId,
      tombstone,
      removedFiles: reclaimed.removedFiles,
      removedAssets: reclaimed.removedAssets,
    })
  }

  return {
    getState: () => state,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    refresh,
    setQuery,
    loadMoreSearch,
    rename,
    togglePin,
    removeSession,
  }
}

/**
 * React 绑定。只做「订阅 + 拿快照」，不含任何业务判断（那些全在 `createSessionsScreen` 里）。
 *
 * 刻意不用 `useMemo`/`useEffect`：控制器由调用方（页面）**只建一次**再传进来，
 * hook 里再建一次就等于每次渲染都换一个控制器，订阅会被反复拆装。
 */
export const useSessionsScreen = (screen: SessionsScreen): SessionsScreenState =>
  useSyncExternalStore(screen.subscribe, screen.getState, screen.getState)
