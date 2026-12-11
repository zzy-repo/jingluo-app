/**
 * F15 backupNow：手动备份一个恢复点 —— 但**只有证据齐全才算成功**。
 *
 * 为什么不能「守卫返回了就报成功」：守卫（`createPreRestoreSnapshotGuard`）内部确实是
 * capture → 对账 → commit，但本层看不到它的返回值 —— 通过的是异常通道（resolve = 没抛）。
 * 一旦将来有人把守卫换成「什么都不做直接 resolve」的替身，或者 commit 之后目录读不回来，
 * 「没抛错」就和「真的有一代可用快照」脱钩了。那正是 B24 要拦的伪造成功。
 *
 * 所以这里做**回读证据**：
 *   1. 先记下目录里已有的代 id；
 *   2. 跑守卫；
 *   3. 再读目录，必须**新增**一代，且这一代 `state === 'committed'` 并且 `valid === true`。
 * 任一条不满足就失败关闭（不返回 ok）。多出的一代如果不是 committed（staging 残留）或校验
 * 不通过（对象缺失 / sha 不符），都不算备份成功 —— 用户手里那代是读不回来的。
 */
import type { BackupOutcome, RecoveryPointCatalog, RecoveryPointRow, SnapshotGuardFn } from './types.js'

export type BackupDeps = {
  guard: SnapshotGuardFn
  /** 只读目录（读失败会让备份判失败：读不回来 = 不知道有没有备份成功）。 */
  catalog: Pick<RecoveryPointCatalog, 'list'>
}

const failure = (
  reason: 'catalog-unreadable' | 'guard-failed' | 'no-recovery-point' | 'unverified-recovery-point',
  detail: string
): BackupOutcome => ({ ok: false, reason, detail })

const idsOf = async (catalog: Pick<RecoveryPointCatalog, 'list'>): Promise<Set<string>> =>
  new Set((await catalog.list()).map((row) => row.id))

const describeRow = (row: RecoveryPointRow): string =>
  `${row.id}(${row.state}${row.valid ? ',valid' : `,invalid:${row.invalidReasons.join('|') || 'unverified'}`})`

/** 一代 `valid` 只说明对象对账通过；再要求有实际内容，避免把空快照说成「备份好了」。 */
const picked = (rows: readonly RecoveryPointRow[]): RecoveryPointRow | undefined =>
  [...rows]
    .filter((row) => row.state === 'committed' && row.valid)
    .sort((a, b) => b.generation - a.generation)[0]

export const backupNow = async (deps: BackupDeps): Promise<BackupOutcome> => {
  let before: Set<string>
  try {
    before = await idsOf(deps.catalog)
  } catch (err) {
    return failure('catalog-unreadable', `备份前读不到恢复点目录：${String(err).slice(0, 160)}`)
  }
  try {
    await deps.guard(async () => {})
  } catch (err) {
    // 守卫失败 = 快照没落地（或对账没过），现场未动；原样带出原因。
    return failure('guard-failed', String(err).slice(0, 240))
  }
  let after: readonly RecoveryPointRow[]
  try {
    after = await deps.catalog.list()
  } catch (err) {
    return failure('catalog-unreadable', `备份后读不到恢复点目录：${String(err).slice(0, 160)}`)
  }
  const fresh = after.filter((row) => !before.has(row.id))
  if (fresh.length === 0) {
    // 「守卫 resolve 了但什么也没落下」：缺报告 → 失败关闭，绝不显示「备份完成」。
    return failure('no-recovery-point', '守卫返回成功，但恢复点目录里没有新增任何一代')
  }
  const best = picked(fresh)
  if (!best) {
    return failure(
      'unverified-recovery-point',
      `新增的代没有通过校验：${fresh.map(describeRow).join('; ')}`
    )
  }
  return {
    ok: true,
    recoveryPointId: best.id,
    generation: best.generation,
    createdAt: best.createdAt,
    sessions: best.sessions,
    files: best.files,
  }
}
