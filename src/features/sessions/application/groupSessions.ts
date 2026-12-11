import type { SessionSummary } from '../../../services/contracts/chat.js'
import { groupSessionsPure, type SessionGroupLabelKey } from '../../../services/chat/pureSessions.js'
import { localStartOfDay } from '../../../services/chat/sessionGroups.js'
import { sortSessionSummaries } from '../domain/session.js'
import type { SessionClock } from '../ports/clock.js'

/** 一个分组：`key` 是稳定标识（时间桶 key 或月份），`label` 由注入的 translate 给出。 */
export type SessionGroup = { key: string; label: string; sessions: SessionSummary[] }

/**
 * 用例：按时间分桶（今天 / 昨天 / 7 天内 / 30 天内 / 按月）。
 *
 * 分组规则**复用** `pureSessions.groupSessionsPure`（同一条规则只有一份真源），
 * 这里只补两件事：先按列表口径排序（分组是「按顺序切段」，输入乱序会把同一组切成两段），
 * 以及把当前时间与文案函数注入进去（纯函数不读时钟、不碰 i18n）。
 */
export const groupSessions = (
  summaries: readonly SessionSummary[],
  ports: {
    clock: SessionClock
    translate: (key: SessionGroupLabelKey) => string
    /** 日界：W8-01 把 `new Date` 从纯层赶出来后，由装配方注入（缺省 = 本机时区当日 00:00）。 */
    startOfDay?: (atMs: number) => number
  }
): SessionGroup[] => {
  const startOfDay = ports.startOfDay ?? localStartOfDay
  return groupSessionsPure(
    sortSessionSummaries(summaries),
    ports.clock.now(),
    ports.translate,
    startOfDay
  )
}
