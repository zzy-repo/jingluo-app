/**
 * P3-f / B07：保留策略（纯函数，无时间/随机/IO）。
 * 规则：受保护点永不淘汰且不占「最近 N 代」名额；最近 N 代有效点保留；最后一个有效非空点永不淘汰；
 * 被保留点依赖的点（有效引用）一并保留；超配额时先淘汰最旧的可淘汰点，仍超限则 overQuota=true（调用方失败关闭）。
 */
export type RetentionGen = {
  backupId: string
  generation: number
  /** 校验通过（已提交且完整）；无效点不占名额，除非被用户保护。 */
  valid: boolean
  nonEmpty: boolean
  protected: boolean
  bytes: number
  dependsOn?: readonly string[]
}

export type RetentionOptions = { keepRecent: number; quotaBytes?: number }

export type RetentionPlan = {
  keep: string[]
  drop: string[]
  reasons: Record<string, string[]>
  overQuota: boolean
}

const byGen = (a: RetentionGen, b: RetentionGen): number => a.generation - b.generation

/** 每个点被多少个**有效**点依赖（无效点的引用不算）；指向不存在点的引用忽略。 */
export const refCounts = (gens: readonly RetentionGen[]): Record<string, number> => {
  const counts: Record<string, number> = {}
  for (const g of gens) {counts[g.backupId] = 0}
  for (const g of gens) {
    if (!g.valid) {continue}
    for (const dep of new Set(g.dependsOn ?? [])) {
      if (dep in counts && dep !== g.backupId) {counts[dep] = (counts[dep] ?? 0) + 1}
    }
  }
  return counts
}

/** 超配额时从旧到新淘汰可淘汰点（非受保护、非最后有效非空点、没有被其余保留点依赖）；返回淘汰后是否仍超限。 */
const applyQuota = (
  gens: readonly RetentionGen[],
  keep: Set<string>,
  quotaBytes: number | undefined,
  lastNonEmptyId: string | undefined
): boolean => {
  if (quotaBytes === undefined) {return false}
  const total = (): number => gens.filter((g) => keep.has(g.backupId)).reduce((sum, g) => sum + g.bytes, 0)
  const needed = (id: string): boolean =>
    gens.some((o) => o.backupId !== id && keep.has(o.backupId) && (o.dependsOn ?? []).includes(id))
  for (const g of gens) {
    if (total() <= quotaBytes) {break}
    if (!keep.has(g.backupId) || g.protected || g.backupId === lastNonEmptyId || needed(g.backupId)) {continue}
    keep.delete(g.backupId) // reasons 只在输出时按保留集过滤
  }
  return total() > quotaBytes
}

export const planRetention = (input: readonly RetentionGen[], opts: RetentionOptions): RetentionPlan => {
  const gens = [...input].sort(byGen)
  const reasons: Record<string, string[]> = {}
  const keep = new Set<string>()
  const mark = (id: string, why: string): void => {
    keep.add(id)
    ;(reasons[id] ??= []).push(why)
  }
  for (const g of gens) {if (g.protected) {mark(g.backupId, 'protected')}}
  const recent = gens.filter((g) => g.valid && !g.protected).slice(-Math.max(0, opts.keepRecent))
  for (const g of recent) {mark(g.backupId, 'recent')}
  const lastNonEmpty = [...gens].reverse().find((g) => g.valid && g.nonEmpty)
  if (lastNonEmpty) {mark(lastNonEmpty.backupId, 'last-valid-nonempty')}
  const byId = new Map(gens.map((g) => [g.backupId, g]))
  const queue = [...keep]
  while (queue.length > 0) {
    const g = byId.get(queue.pop() as string)
    for (const dep of g?.dependsOn ?? []) {
      if (byId.has(dep) && !keep.has(dep)) {
        mark(dep, 'dependency')
        queue.push(dep)
      }
    }
  }
  const overQuota = applyQuota(gens, keep, opts.quotaBytes, lastNonEmpty?.backupId)
  const kept = gens.filter((g) => keep.has(g.backupId)).map((g) => g.backupId)
  const drop = gens.filter((g) => !keep.has(g.backupId)).map((g) => g.backupId)
  const out: Record<string, string[]> = {}
  for (const id of kept) {out[id] = reasons[id] ?? []}
  return { keep: kept, drop, reasons: out, overQuota }
}
