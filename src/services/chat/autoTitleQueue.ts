/**
 * 自动标题请求的背压（issue #112）—— **薄适配层**。
 *
 * 机制（并发上限 / 有界队列 / 溢出与取消计数 / 限流计数）已经整体搬进
 * `pure/autoTitleQueue.ts`（W6-c：纯层不含平台、定时器与分类器依赖，见 `ARCH-PURE-NONDET`）。
 * 本文件只做三件「接线」的事，保证 `store.ts` / `autoTitle.ts` 等既有 import 一条都不用改：
 *
 * 1. 预算数值：并发 / 队列上限取自 `limits.ts`（全仓一处口径），这里只做再导出；
 * 2. 生产单例与读数：`autoTitleLimiter` / `setAutoTitleLimits` / `autoTitleStats` / `resetAutoTitleStats`
 *    —— 单例是「接线」而不是机制，所以留在这一层，纯层不留可变全局状态；
 * 3. 限流判定绑定：纯层拿不到 `api/errors.ts`（那层依赖 `api/client.ts` → 原生桥），
 *    所以 `isAutoTitleThrottled` 在这里用真实的 `classifyApiError` 绑一次。
 *
 * 判定口径与搬家前逐字一致：先按统一分类（429 → `rateLimited`），再兜一层报文特征
 * —— 有些中转把限流写成 400/403 + 一句话。
 */
import { classifyApiError } from '../api/errors.js'
import { LIMITS } from '../limits.js'
import {
  AUTO_TITLE_MAX_CONCURRENCY,
  AUTO_TITLE_MAX_QUEUE,
  createAutoTitleLimiter,
  createIsAutoTitleThrottled,
  type AutoTitleLimits,
  type AutoTitleStats,
} from './pure/autoTitleQueue.js'

export * from './pure/autoTitleQueue.js'
export { AUTO_TITLE_MAX_CONCURRENCY, AUTO_TITLE_MAX_QUEUE }

/** 生产预算口径（`limits.ts` 的那两个数，再导出一份给调用方与单测） */
export const AUTO_TITLE_DEFAULT_LIMITS: AutoTitleLimits = {
  concurrency: LIMITS.autoTitle.concurrency,
  maxQueue: LIMITS.autoTitle.maxQueue,
}

/**
 * 生产单例：所有会话的自动标题请求都从这里走，所以「并发 / 队列」是全局口径。
 * 预算可调：`setAutoTitleLimits({ concurrency: 3 })`（默认 2 / 6）。
 */
export const autoTitleLimiter = createAutoTitleLimiter(AUTO_TITLE_DEFAULT_LIMITS)

export const setAutoTitleLimits = (next: Partial<AutoTitleLimits>): void => {
  autoTitleLimiter.configure(next)
}

export const autoTitleStats = (): AutoTitleStats => autoTitleLimiter.stats()

export const resetAutoTitleStats = (): void => {
  autoTitleLimiter.reset()
}

/** 生产限流判定器：注入的是 `classifyApiError`，纯层只负责读它的结论 */
export const isAutoTitleThrottled = createIsAutoTitleThrottled(
  (error) => classifyApiError(error) === 'rateLimited'
)
