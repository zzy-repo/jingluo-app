/**
 * 订单单调状态机（纯函数，零平台依赖）。
 *
 * 规则：
 * - 终态：`fulfilled | expired | failed | refunded`；进入终态后**本地驱动方向**不再允许迁移到任何
 *   其他状态，且强制清空 `payUrl: null`。
 * - 非终态只允许沿 `ALLOWED_ORDER_TRANSITIONS` 单调前进；回退与越过终态迁移一律返回 `illegalTransition`。
 * - 同状态合并允许在服务端元数据更新（或时间更晚）时演进 `revision`。
 *
 * ## 服务端权威覆盖（审计 08-wallet 钱包-02 / P1）
 *
 * 本地终态只表示「**本端最后已知**」，它不能否决服务端后来给出的真实支付结果：支付回调晚于
 * 订单过期判定时，服务端会把同一订单改成 `paid` / `fulfilled`，旧实现判 `illegalTransition`
 * 并在调用方被静默 `continue` 丢弃 → 界面永久显示「已过期」、余额也不刷新（用户已经付了钱）。
 *
 * 因此 `adoptServerOrder` 增加第三个参数显式声明来源；**只有**声明为服务端权威快照、且
 * 目标是 `paid` / `fulfilled`、且时间不早于本地时，才放行终态之后的这一跳。
 * 默认行为完全不变 —— 本地驱动方向的限制一条都没有放宽。
 */
import type { OrderSnapshot, OrderStatus } from '../../types.js'

export const isTerminalOrderStatus = (status: OrderStatus): boolean =>
  status === 'fulfilled' || status === 'expired' || status === 'failed' || status === 'refunded'

export const ALLOWED_ORDER_TRANSITIONS: Readonly<Record<OrderStatus, readonly OrderStatus[]>> = {
  created: ['paying', 'paid', 'fulfilled', 'expired', 'failed', 'refunded', 'unknown'],
  paying: ['paid', 'fulfilled', 'expired', 'failed', 'refunded', 'unknown'],
  paid: ['fulfilled', 'failed', 'refunded'],
  unknown: ['paying', 'paid', 'fulfilled', 'expired', 'failed', 'refunded'],
  refunded: [],
  fulfilled: [],
  expired: [],
  failed: [],
}

/** 服务端权威快照可以覆盖本地终态的**目标状态**（钱已经收了，本地过期判定不算数） */
const SERVER_AUTHORITATIVE_OVERRIDE_TARGETS: ReadonlySet<OrderStatus> = new Set(['paid', 'fulfilled'])

export const canTransitionOrder = (from: OrderStatus, to: OrderStatus): boolean =>
  ALLOWED_ORDER_TRANSITIONS[from].includes(to)

export type AdoptServerOrderResult =
  | { readonly ok: true; readonly order: OrderSnapshot; readonly changed: boolean }
  | { readonly ok: false; readonly reason: 'illegalTransition' }

/**
 * `adoptServerOrder` 的来源声明。
 *
 * - `local`（缺省）：纯粹的本地方向推进，终态不可迁移（旧语义，一字未改）。
 * - `server`：入参来自服务端快照。仍按单调规则走，**另外**允许用 `paid` / `fulfilled`
 *   覆盖本地终态（且要求 `updatedAtMs` 不早于本地）。
 */
export interface AdoptServerOrderOptions {
  readonly source?: 'local' | 'server'
}

const normalizePayUrl = (status: OrderStatus, payUrl: string | null): string | null =>
  isTerminalOrderStatus(status) ? null : payUrl

const isServerAuthoritativeOverride = (
  local: OrderSnapshot,
  incoming: OrderSnapshot,
  options: AdoptServerOrderOptions | undefined,
): boolean => {
  if (options?.source !== 'server') {
    return false
  }
  if (!isTerminalOrderStatus(local.status) || local.status === 'refunded') {
    return false
  }
  if (!SERVER_AUTHORITATIVE_OVERRIDE_TARGETS.has(incoming.status)) {
    return false
  }
  return incoming.updatedAtMs >= local.updatedAtMs
}

export const adoptServerOrder = (
  local: OrderSnapshot | null,
  incoming: OrderSnapshot,
  options?: AdoptServerOrderOptions,
): AdoptServerOrderResult => {
  const incomingPayUrl = normalizePayUrl(incoming.status, incoming.payUrl)

  if (local === null) {
    return {
      ok: true,
      order: {
        ...incoming,
        payUrl: incomingPayUrl,
        revision: 1,
      },
      changed: true,
    }
  }

  if (local.status === incoming.status) {
    const localPayUrl = normalizePayUrl(local.status, local.payUrl)
    const payUrlNeedsClear = local.payUrl !== localPayUrl

    if (incoming.updatedAtMs < local.updatedAtMs) {
      return {
        ok: true,
        order: payUrlNeedsClear ? { ...local, payUrl: localPayUrl } : local,
        changed: payUrlNeedsClear,
      }
    }

    const metadataChanged =
      payUrlNeedsClear ||
      incoming.updatedAtMs > local.updatedAtMs ||
      incomingPayUrl !== localPayUrl ||
      incoming.amountYuan !== local.amountYuan ||
      incoming.planId !== local.planId

    if (!metadataChanged) {
      return {
        ok: true,
        order: local,
        changed: false,
      }
    }

    return {
      ok: true,
      order: {
        ...local,
        ...incoming,
        payUrl: incomingPayUrl,
        updatedAtMs: Math.max(local.updatedAtMs, incoming.updatedAtMs),
        revision: local.revision + 1,
      },
      changed: true,
    }
  }

  const transitionAllowed =
    canTransitionOrder(local.status, incoming.status) ||
    isServerAuthoritativeOverride(local, incoming, options)
  if (!transitionAllowed) {
    return {
      ok: false,
      reason: 'illegalTransition',
    }
  }

  return {
    ok: true,
    order: {
      ...local,
      ...incoming,
      payUrl: incomingPayUrl,
      updatedAtMs: Math.max(local.updatedAtMs, incoming.updatedAtMs),
      revision: local.revision + 1,
    },
    changed: true,
  }
}
