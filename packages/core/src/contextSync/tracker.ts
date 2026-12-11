/**
 * 热态增量同步游标跟踪器（纯内存）。
 *
 * 生命周期（每个 (scopeId, sessionId) 一条）：
 *   prepare ─→ [发请求] ─→ observeResponse(200) ─→ [流正常收尾] ─→ commit
 *                 ╰─ 出错 / 停止 / 重新生成 ─→ invalidate；网关 409 ─→ resync
 *
 * 安全不变量：任何拿不准的情况一律 `full`（多发一点流量，绝不错位）。
 * - 游标只存「前缀指纹 + 网关句柄」，不存对话正文；`inflight`（本轮 full 的 system+messages
 *   引用，commit 算指纹要用）在 commit / invalidate 后立即释放；
 * - 一个请求发出后，旧游标即标为 unsettled：网关状态已经前进，在 commit 之前再发
 *   的请求不能复用旧游标（并发 / 流未收尾）→ `full,'unsettled'`；
 * - assistant 消息形状口径见 `delta.ts`（不同形状 → 指纹不等 → full，故意的 fail-safe）；
 * - 条目总数上限 256，超出淘汰最久未用；
 * - 不读时钟（只用注入的 `nowMs`）、不取随机、不 import 任何 node / DOM 模块。
 */
import { CONTEXT_SYNC_CLIENT_TTL_MS, CONTEXT_SYNC_HEADERS } from '@jingluo/contracts/contextSync'

import { buildDeltaBody, isUserMessage, prefixFingerprint } from './delta.js'
import type {
  ContextSyncDeps,
  ContextSyncPrepareInput,
  ContextSyncPrepared,
  ContextSyncReason,
  ContextSyncRef,
  ContextSyncTracker,
} from './types.js'

const MAX_ENTRIES = 256
const KEY_SEPARATOR = '\u0000'
const POSITIVE_INT = /^[1-9][0-9]{0,15}$/

interface Cursor {
  endpointKey: string
  stateId: string
  seq: number
  committedPrefixHash: string
  lastSyncedAtMs: number
  settled: boolean
}

interface Inflight {
  endpointKey: string
  system: unknown
  messages: readonly unknown[]
}

interface Entry {
  cursor: Cursor | null
  inflight: Inflight | null
  pending: { stateId: string; seq: number } | null
  resyncCount: number
}

const keyOf = (ref: ContextSyncRef): string => `${ref.scopeId}${KEY_SEPARATOR}${ref.sessionId}`

const asRecord = (payload: Readonly<Record<string, unknown>>): Record<string, unknown> =>
  payload as Record<string, unknown>

export const createContextSyncTracker = (deps: ContextSyncDeps): ContextSyncTracker => {
  const { hash, nowMs } = deps
  const ttlMs = deps.ttlMs ?? CONTEXT_SYNC_CLIENT_TTL_MS
  // Map 的插入序即 LRU 序：每次触碰先 delete 再 set，队首就是最久未用。
  const entries = new Map<string, Entry>()

  const touch = (key: string, entry: Entry): void => {
    entries.delete(key)
    entries.set(key, entry)
    while (entries.size > MAX_ENTRIES) {
      const oldest = entries.keys().next()
      if (oldest.done === true) {
        break
      }
      entries.delete(oldest.value)
    }
  }

  /** 没有任何有用状态的条目直接删（resyncCount 仍 > 0 时保留供诊断）。 */
  const prune = (key: string, entry: Entry): void => {
    if (
      entry.cursor === null &&
      entry.inflight === null &&
      entry.pending === null &&
      entry.resyncCount === 0
    ) {
      entries.delete(key)
    }
  }

  const off = (
    payload: Readonly<Record<string, unknown>>,
    reason: ContextSyncReason,
  ): ContextSyncPrepared => ({
    mode: 'off',
    body: asRecord(payload),
    fullBody: asRecord(payload),
    headers: {},
    savedBytes: 0,
    reason,
  })

  const prepare = (input: ContextSyncPrepareInput): ContextSyncPrepared => {
    const { payload, sessionId, scopeId, endpointKey } = input
    if (input.byok) {
      return off(payload, 'byok')
    }
    if (typeof sessionId !== 'string' || sessionId === '') {
      return off(payload, 'no-session')
    }
    const messages = payload.messages
    if (!Array.isArray(messages) || messages.length === 0) {
      return off(payload, 'bad-payload')
    }
    const history: readonly unknown[] = messages

    const key = keyOf({ scopeId, sessionId })
    const entry: Entry = entries.get(key) ?? {
      cursor: null,
      inflight: null,
      pending: null,
      resyncCount: 0,
    }
    const cursor = entry.cursor

    let reason: ContextSyncReason = 'ok'
    if (cursor === null) {
      reason = 'no-cursor'
    } else if (cursor.endpointKey !== endpointKey) {
      reason = 'endpoint-changed'
    } else if (nowMs() - cursor.lastSyncedAtMs >= ttlMs) {
      reason = 'expired'
    } else if (cursor.settled !== true) {
      reason = 'unsettled'
    } else if (history.length < 2 || !isUserMessage(history[history.length - 1])) {
      // 形状不满足 delta 前提（没有历史 / 最后一条不是 user）：与前缀变化同口径，退回 full。
      reason = 'prefix-changed'
    } else if (
      prefixFingerprint(hash, payload.system, history.slice(0, -1)) !== cursor.committedPrefixHash
    ) {
      reason = 'prefix-changed'
    }

    // 本轮的 full 快照：commit 要用它算新游标的指纹（只存引用，commit / invalidate 后释放）。
    entry.inflight = { endpointKey, system: payload.system, messages: history.slice() }
    entry.pending = null
    // 请求一旦发出，网关状态就前进了：旧游标在 commit 之前不可再被复用。
    if (cursor !== null) {
      cursor.settled = false
    }
    touch(key, entry)

    if (reason !== 'ok' || cursor === null) {
      const headers: Record<string, string> = {
        [CONTEXT_SYNC_HEADERS.mode]: 'full',
        [CONTEXT_SYNC_HEADERS.sessionId]: sessionId,
      }
      if (cursor !== null) {
        // 替代提示：让网关顺手删掉旧句柄，释放它的内存。
        headers[CONTEXT_SYNC_HEADERS.stateId] = cursor.stateId
      }
      return {
        mode: 'full',
        body: asRecord(payload),
        fullBody: asRecord(payload),
        headers,
        savedBytes: 0,
        reason,
      }
    }

    const body = buildDeltaBody(payload, history[history.length - 1])
    return {
      mode: 'delta',
      body,
      fullBody: asRecord(payload),
      headers: {
        [CONTEXT_SYNC_HEADERS.mode]: 'delta',
        [CONTEXT_SYNC_HEADERS.sessionId]: sessionId,
        [CONTEXT_SYNC_HEADERS.stateId]: cursor.stateId,
        [CONTEXT_SYNC_HEADERS.baseSeq]: String(cursor.seq),
      },
      savedBytes: JSON.stringify(payload).length - JSON.stringify(body).length,
      reason: 'ok',
    }
  }

  const observeResponse: ContextSyncTracker['observeResponse'] = (ref, headers) => {
    const entry = entries.get(keyOf(ref))
    if (entry === undefined) {
      return
    }
    entry.pending = null
    const stateId = headers.get(CONTEXT_SYNC_HEADERS.stateId)
    const rawSeq = headers.get(CONTEXT_SYNC_HEADERS.seq)
    if (stateId === null || stateId.trim() === '' || rawSeq === null) {
      return
    }
    const trimmed = rawSeq.trim()
    if (!POSITIVE_INT.test(trimmed)) {
      return
    }
    entry.pending = { stateId: stateId.trim(), seq: Number(trimmed) }
  }

  const commit: ContextSyncTracker['commit'] = (ref, input) => {
    const key = keyOf(ref)
    const entry = entries.get(key)
    if (entry === undefined) {
      return
    }
    const { inflight, pending } = entry
    entry.inflight = null
    entry.pending = null
    if (inflight === null || pending === null || input.assistantText.trim() === '') {
      entry.cursor = null // 不留半截状态：下轮 full
      prune(key, entry)
      return
    }
    entry.cursor = {
      endpointKey: inflight.endpointKey,
      stateId: pending.stateId,
      seq: pending.seq,
      committedPrefixHash: prefixFingerprint(hash, inflight.system, [
        ...inflight.messages,
        { role: 'assistant', content: input.assistantText },
      ]),
      lastSyncedAtMs: nowMs(),
      settled: true,
    }
    entry.resyncCount = 0
    touch(key, entry)
  }

  const invalidate: ContextSyncTracker['invalidate'] = (ref) => {
    const key = keyOf(ref)
    const entry = entries.get(key)
    if (entry === undefined) {
      return
    }
    entry.cursor = null
    entry.inflight = null
    entry.pending = null
    prune(key, entry)
  }

  const resync: ContextSyncTracker['resync'] = (ref) => {
    const key = keyOf(ref)
    const entry = entries.get(key)
    if (entry === undefined) {
      return
    }
    entry.resyncCount += 1
    // 与 invalidate 的唯一差别：保留 inflight。网络层随后用同一份 fullBody 做一次 full 重发，
    // 重发成功的流收尾后 commit 仍需要这份快照；重发失败时调用方再 invalidate 即可释放。
    entry.cursor = null
    entry.pending = null
    touch(key, entry)
  }

  const clearScope: ContextSyncTracker['clearScope'] = (scopeId) => {
    const prefix = `${scopeId}${KEY_SEPARATOR}`
    for (const key of [...entries.keys()]) {
      if (key.startsWith(prefix)) {
        entries.delete(key)
      }
    }
  }

  const inspect: ContextSyncTracker['inspect'] = (ref) => {
    const entry = entries.get(keyOf(ref))
    if (entry === undefined || entry.cursor === null) {
      return null
    }
    return {
      stateId: entry.cursor.stateId,
      seq: entry.cursor.seq,
      ageMs: Math.max(0, nowMs() - entry.cursor.lastSyncedAtMs),
      resyncCount: entry.resyncCount,
    }
  }

  return {
    prepare,
    observeResponse,
    commit,
    invalidate,
    resync,
    clearScope,
    clearAll: () => entries.clear(),
    inspect,
  }
}
