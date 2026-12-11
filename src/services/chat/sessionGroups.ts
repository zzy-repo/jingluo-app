import { translate } from '../../i18n/index.js'
import {
  groupSessionsPure,
  type SessionGroupLabelKey,
  type StartOfDayPort,
} from './pureSessions.js'
import type { SessionSummary } from './types.js'

/**
 * 本地日界实现：`Date` 只许出现在装配层（纯层要的是「不由运行环境决定」的输出，见 `StartOfDayPort`）。
 *
 * 口径与搬家前逐字一致：`setHours(0,0,0,0)` 按本机时区与夏令时规则取当天 00:00。
 * 夏令时切换当天 00:00 不存在时，`setHours` 仍会落到当天的第一个有效时刻，这正是用户看到的「今天」。
 */
export const localStartOfDay: StartOfDayPort = (atMs) => {
  const date = new Date(atMs)
  date.setHours(0, 0, 0, 0)
  return date.getTime()
}

/**
 * 分组：今天 / 昨天 / 7 天内 / 30 天内 / 按月。
 * 旧导出路径：纯逻辑在 `pureSessions.ts`，这里只负责注入默认的 i18n `translate` 与本地日界。
 */
export const groupSessions = (
  sessions: SessionSummary[],
  now: number,
  t: (key: SessionGroupLabelKey) => string = translate,
  startOfDay: StartOfDayPort = localStartOfDay
) => groupSessionsPure(sessions, now, t, startOfDay)
