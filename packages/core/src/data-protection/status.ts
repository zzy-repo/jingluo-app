/**
 * F15 getProtectionStatus：三种状态如实分开（DS09）。
 *
 * 用户要回答的其实是三个不同的问题，把它们合成一个「安全 ✓」就是在撒谎：
 *   1. **已保存**：这次写的东西进了存储吗？（证据来自存储写入确认，不是快照）
 *   2. **已备份**：本机有没有一份**读得回来**的恢复点？（证据来自只读目录 + 逐对象校验）
 *   3. **用户已存外部副本**：用户自己导出到了别处吗？（只有用户确认/导出落地才算，本层不推断）
 *
 * 三条互不替代，各自只有三个取值：`yes` / `no` / `unknown`。
 * 拿不到证据一律 `unknown` —— 说 `no` 是冤枉用户（例如刚清过目录但存储里确实有备份），
 * 说 `yes` 是拿用户的数据赌运气。
 */
import type {
  ExternalCopyPort,
  ProtectionStatus,
  RecoveryPointCatalog,
  SavedEvidencePort,
  StatusDimension,
  TruthState,
} from './types.js'

export type StatusDeps = {
  catalog: Pick<RecoveryPointCatalog, 'list'>
  now: () => number
  /** 「已保存」的证据来源；不注入 = unknown（不拿「有恢复点」顶替）。 */
  saved?: SavedEvidencePort
  /** 「用户已存外部副本」的证据来源；不注入 = unknown。 */
  externalCopy?: ExternalCopyPort
}

const unknown = (note: string): StatusDimension => ({ state: 'unknown', at: null, note })

const savedStatus = async (port: SavedEvidencePort | undefined): Promise<StatusDimension> => {
  if (!port) {
    return unknown('没有接入存储写入确认：无法断言"已保存"')
  }
  let evidence: { at: number } | null
  try {
    evidence = await port.lastAcknowledgedWrite()
  } catch (err) {
    return unknown(`读取写入确认失败：${String(err).slice(0, 120)}`)
  }
  if (!evidence || !Number.isFinite(evidence.at)) {
    return unknown('本次运行还没有收到写入确认')
  }
  return { state: 'yes', at: evidence.at, note: '存储已确认落盘' }
}

const backedUpStatus = async (
  catalog: Pick<RecoveryPointCatalog, 'list'>
): Promise<ProtectionStatus['backedUp']> => {
  let rows
  try {
    rows = await catalog.list()
  } catch (err) {
    return {
      ...unknown(`恢复点目录读不到：${String(err).slice(0, 120)}`),
      recoveryPointId: null,
      points: 0,
      verifiedPoints: 0,
    }
  }
  const committed = rows.filter((row) => row.state === 'committed')
  const verified = committed.filter((row) => row.valid).sort((a, b) => b.generation - a.generation)
  const best = verified[0]
  if (best) {
    return {
      state: 'yes',
      at: best.createdAt,
      note: `有 ${verified.length} 个校验通过的恢复点（最新第 ${best.generation} 代）`,
      recoveryPointId: best.id,
      points: rows.length,
      verifiedPoints: verified.length,
    }
  }
  return {
    state: 'no',
    at: null,
    note:
      rows.length === 0
        ? '还没有任何恢复点'
        : `有 ${rows.length} 个恢复点，但没有一代通过校验（读不回来，不算备份）`,
    recoveryPointId: null,
    points: rows.length,
    verifiedPoints: 0,
  }
}

const externalCopyStatus = async (port: ExternalCopyPort | undefined): Promise<StatusDimension> => {
  if (!port) {
    return unknown('用户没有登记外部副本：本层不推断"已另存"')
  }
  let reported: { state: TruthState; at?: number | null; note?: string }
  try {
    reported = await port.state()
  } catch (err) {
    return unknown(`读取外部副本登记失败：${String(err).slice(0, 120)}`)
  }
  const state = reported.state
  if (state !== 'yes' && state !== 'no' && state !== 'unknown') {
    // 端口给了脏值：不猜，保持 unknown（把它当 yes 会让用户以为有副本）。
    return unknown('外部副本登记值不合法')
  }
  const at = typeof reported.at === 'number' && Number.isFinite(reported.at) ? reported.at : null
  const fallbackNote =
    state === 'yes' ? '用户确认已另存副本' : state === 'no' ? '用户确认没有外部副本' : '外部副本情况未知'
  return { state, at, note: reported.note ?? fallbackNote }
}

export const getProtectionStatus = async (deps: StatusDeps): Promise<ProtectionStatus> => {
  const [saved, backedUp, externalCopy] = await Promise.all([
    savedStatus(deps.saved),
    backedUpStatus(deps.catalog),
    externalCopyStatus(deps.externalCopy),
  ])
  return { saved, backedUp, externalCopy, asOf: deps.now() }
}
