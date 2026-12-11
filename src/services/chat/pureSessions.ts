import { monthKey } from '../../utils/format.js'
import type { SessionSummary } from './types.js'

const DAY = 86_400_000

/** 分组标签的文案 key；调用方的 translate 只需接受这四个 key（TranslationKey 的子集）。 */
export type SessionGroupLabelKey =
  | 'sessionHistoryTimelineLabelToday'
  | 'sessionHistoryTimelineLabelYesterday'
  | 'sessionHistoryTimelineLabel7days'
  | 'sessionHistoryTimelineLabel30days'

/**
 * 日界端口：把毫秒时刻折算成它所在「本地自然日 00:00」的毫秒数。
 *
 * 为什么要注入：搬家前这里直接 `new Date(time).setHours(0, 0, 0, 0)`，结果取决于**运行环境的时区与
 * 夏令时规则**（P2 审查 F3）。同一份会话数据在 UTC 机器上会被分到「昨天」——纯层的输出就不只由入参决定，
 * 用例也没法复现。现在时区知识归装配层（`sessionGroups.ts` 的 `localStartOfDay`），纯层只做减法和分档。
 */
export type StartOfDayPort = (atMs: number) => number

/**
 * 纯函数：分组会话（今天 / 昨天 / 7 天内 / 30 天内 / 按月）
 * 无 i18n / store / 运行时时区依赖；translate、now、startOfDay 全部由调用者注入。
 */
export const groupSessionsPure = (
  sessions: SessionSummary[],
  now: number,
  translate: (key: SessionGroupLabelKey) => string,
  startOfDay: StartOfDayPort
) => {
  const groups: { key: string; label: string; sessions: SessionSummary[] }[] = []
  for (const session of sessions) {
    const diff = Math.floor((now - startOfDay(session.updatedAt)) / DAY)
    const key: SessionGroupLabelKey | null =
      diff <= 0
        ? 'sessionHistoryTimelineLabelToday'
        : diff <= 1
          ? 'sessionHistoryTimelineLabelYesterday'
          : diff < 7
            ? 'sessionHistoryTimelineLabel7days'
            : diff < 30
              ? 'sessionHistoryTimelineLabel30days'
              : null
    const groupKey = key ?? monthKey(session.updatedAt) ?? ''
    const last = groups.at(-1)
    if (last?.key === groupKey) {
      last.sessions.push(session)
    } else {
      groups.push({ key: groupKey, label: key ? translate(key) : groupKey, sessions: [session] })
    }
  }
  return groups
}
