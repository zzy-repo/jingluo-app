/**
 * F15：listRecoveryPoints / inspect / restore。
 *
 * 三个都是**只读或单入口**的形状：
 *   · list   —— 读不到就 `ok:false`（不返回空数组冒充「没有恢复点」：那是让用户以为数据从未备份过）；
 *   · inspect —— 只读预览；找不到 / 未提交 / 校验不通过，各自有明确原因，不合成一句「不可用」；
 *   · restore —— 只能走注入的原子恢复入口；失败带 phase/code（现场有没有变由它保证），
 *     并且**端口返回 ok:true 却缺计数时判失败**（没有计数就是没有证据，不能标成功）。
 */
import type {
  RecoveryPointCatalog,
  RecoveryPointInspectResult,
  RecoveryPointListResult,
  RecoveryPointRow,
  RestoreOutcome,
  RestorePort,
} from './types.js'

export type ListDeps = { catalog: Pick<RecoveryPointCatalog, 'list'> }

export const listRecoveryPoints = async (deps: ListDeps): Promise<RecoveryPointListResult> => {
  let points: readonly RecoveryPointRow[]
  try {
    points = await deps.catalog.list()
  } catch (err) {
    return { ok: false, reason: 'unreadable', detail: String(err).slice(0, 200) }
  }
  // 新→旧，与恢复页的展示顺序一致；代数相同则按 id 稳定排序，避免两次渲染抖动。
  const sorted = [...points].sort((a, b) => b.generation - a.generation || a.id.localeCompare(b.id))
  return { ok: true, points: sorted, verified: sorted.filter((row) => row.valid && row.state === 'committed').length }
}

export type InspectDeps = { catalog: RecoveryPointCatalog }

export const inspectRecoveryPoint = async (
  id: string,
  deps: InspectDeps
): Promise<RecoveryPointInspectResult> => {
  let points: readonly RecoveryPointRow[]
  try {
    points = await deps.catalog.list()
  } catch (err) {
    return { ok: false, reason: 'unreadable', detail: String(err).slice(0, 200) }
  }
  const point = points.find((row) => row.id === id)
  if (!point) {
    return { ok: false, reason: 'not-found', detail: `目录里没有 ${id}` }
  }
  if (point.state !== 'committed') {
    return { ok: false, reason: 'not-committed', detail: `这一代还没提交（${point.state}）`, invalidReasons: point.invalidReasons }
  }
  if (!point.valid) {
    // 校验不通过的代不给出预览：预览会逐对象读字节，读的就是已知损坏的数据。
    return {
      ok: false,
      reason: 'invalid',
      detail: `这一代校验失败：${point.invalidReasons.join('; ') || 'unverified'}`,
      invalidReasons: point.invalidReasons,
    }
  }
  try {
    const preview = await deps.catalog.preview(id)
    return { ok: true, point, preview }
  } catch (err) {
    return { ok: false, reason: 'unreadable', detail: `预览失败：${String(err).slice(0, 160)}` }
  }
}

export type RestoreDeps = {
  port: RestorePort
  /** 可选：先确认这一代存在且通过校验，才调用恢复入口（不存在就绝不碰现场）。 */
  catalog?: Pick<RecoveryPointCatalog, 'list'>
}

const notFound = (reason: 'not-found' | 'catalog-unreadable', detail: string): RestoreOutcome => ({
  ok: false,
  reason,
  phase: 'preview',
  code: reason,
  detail,
  rollbackPointIds: [],
})

const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

export const restoreRecoveryPoint = async (id: string, deps: RestoreDeps): Promise<RestoreOutcome> => {
  if (deps.catalog) {
    let points: readonly RecoveryPointRow[]
    try {
      points = await deps.catalog.list()
    } catch (err) {
      return notFound('catalog-unreadable', `读不到恢复点目录：${String(err).slice(0, 160)}`)
    }
    const point = points.find((row) => row.id === id)
    if (!point) {
      return notFound('not-found', `目录里没有 ${id}`)
    }
    if (point.state !== 'committed' || !point.valid) {
      // 未提交或校验不过的代：连恢复入口都不调，现场一定不动。
      return {
        ok: false,
        reason: 'port-failed',
        phase: 'preview',
        code: point.state !== 'committed' ? 'not-committed' : 'verify-failed',
        detail: `这一代不可用于恢复：${point.invalidReasons.join('; ') || point.state}`,
        rollbackPointIds: [],
      }
    }
  }
  let result
  try {
    result = await deps.port.restore(id)
  } catch (err) {
    return {
      ok: false,
      reason: 'port-failed',
      phase: 'unknown',
      code: 'restore-threw',
      detail: String(err).slice(0, 240),
      rollbackPointIds: [],
    }
  }
  if (!result.ok) {
    return {
      ok: false,
      reason: 'port-failed',
      phase: result.phase,
      code: result.code,
      detail: result.detail,
      rollbackPointIds: result.rollbackPointIds,
    }
  }
  const restored = result.restored
  // 伪造成功拦截：`{ok:true}` 但计数缺失/非整数，说明入口没真的报告恢复结果 —— 判失败。
  if (
    !restored ||
    !isCount(restored.sessions) ||
    !isCount(restored.files) ||
    !isCount(restored.missingFiles)
  ) {
    return {
      ok: false,
      reason: 'inconsistent-result',
      phase: 'post-commit',
      code: 'missing-restore-counts',
      detail: '恢复入口返回成功但没有给出可核对的恢复计数',
      rollbackPointIds: result.rollbackPointIds,
    }
  }
  return {
    ok: true,
    recoveryPointId: id,
    rollbackPointIds: result.rollbackPointIds,
    restored: { sessions: restored.sessions, files: restored.files, missingFiles: restored.missingFiles },
  }
}
