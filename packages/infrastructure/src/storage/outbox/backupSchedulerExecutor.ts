/**
 * S07 / L3：自动备份调度在 infrastructure 侧的执行器（真去做一次备份，并如实回报结果）。
 *
 * 位置说明：本文件落在 `packages/infrastructure/src/storage/outbox/**`，因为它的触发证据来自 L2
 * 操作日志（`lastDurableSequence`），执行对象是备份适配器 —— 「读日志 → 落备份 → 回报对账结果」
 * 这个组合只有这里同时看得到。策略（什么时候该备份、留多久）**不在这里**，在
 * `@jingluo/core/data-protection/scheduler.ts`（`MONO-INFRA-NO-DOMAIN`：基础设施不反向依赖业务用例）。
 *
 * 因此本执行器**只做三件事**：
 *   1. 把「这次备份的归属身份」交给适配器写进 manifest（scopeId / generation / parentBackupId /
 *      snapshotRevision / lastDurableSequence）；
 *   2. 调 `createBackupSet` 落一份备份，**再读回列表**确认它与归档对得上；
 *   3. 把「逐对象对账 + 认证」的结果原样带回给 core —— 判定 COMMITTED 的权力不在本层。
 *
 * 一条不可退让的约定：**没注入 `verifyCommitted` 就不许报成功**。执行器自己不复制一份对账实现
 * （core 的 `decideManifestCommitState` 才是唯一口径），所以缺验证器时它返回
 * `reason: 'no-verifier'` 的失败 —— 「归档写下去了」从来不是成功。
 */
import type {
  BackupManifest,
  BackupSetInput,
  ListBackupSetsResult,
  PruneResult,
  PrivateDirBackupAdapter,
} from '../../backup/private-dir-adapter.js'

/** 一份备份的归属身份（由装配层从 scope 端口与 L2 操作日志取）。 */
export type BackupIdentityFacts = {
  readonly scopeId: string
  readonly generation: number
  readonly parentBackupId: string | null
  readonly snapshotRevision: number
  readonly lastDurableSequence: number | null
}

/** 独立对账的结果（生产 = core 的 `decideManifestCommitState` + 适配器的读回校验）。 */
export type CommitVerification = {
  readonly ok: boolean
  readonly declaredObjects: number
  readonly checkedObjects: number
  readonly failures: readonly string[]
  readonly authenticationPassed: boolean
}

export type BackupExecutorRunOutcome =
  | {
      readonly ok: true
      readonly backupId: string
      readonly verifiedObjects: number
      readonly declaredObjects: number
      readonly detail: string
    }
  | {
      readonly ok: false
      readonly reason: string
      readonly detail: string
      readonly failures?: readonly string[]
    }

export type BackupExecutorDeps = {
  readonly adapter: Pick<PrivateDirBackupAdapter, 'createBackupSet' | 'listBackupSets' | 'pruneByRetention'>
  readonly now: () => number
  /** 本次备份的归属身份；读不出来就抛（执行器据此失败关闭，不编 identity）。 */
  readonly readIdentity: () => Promise<BackupIdentityFacts>
  /** 打包当前数据（文档 / 附件 / 依赖关系）。 */
  readonly buildInput: (identity: BackupIdentityFacts, at: number) => Promise<BackupSetInput>
  /**
   * 清单提交判定（core 侧口径）。**不注入 = 一律不报成功**（见模块头）。
   * 入参是刚写下的 manifest，出参是独立对账结果。
   */
  readonly verifyCommitted?: (manifest: BackupManifest) => Promise<CommitVerification>
}

export type BackupSchedulerExecutor = {
  /** 真做一次备份：落盘 → 读回列表 → 独立对账 → 如实回报。 */
  runBackup(): Promise<BackupExecutorRunOutcome>
  /** 按 core 给出的保留计划执行清理（受保护点由适配器再挡一次）。 */
  applyRetention(input: { readonly drop: readonly string[]; readonly protectIds?: readonly string[] }): Promise<PruneResult>
  /** 当前备份点列表（给状态页与保留计划用；读不出来返回 null，不返回空数组冒充「没有备份」）。 */
  listPoints(): Promise<ListBackupSetsResult | null>
}

const declaredObjectsOf = (manifest: BackupManifest): number => {
  const objects = (manifest as { readonly objects?: readonly unknown[] }).objects
  if (Array.isArray(objects)) {
    return objects.length
  }
  return manifest.counts.documents + manifest.counts.attachments
}

export const createBackupSchedulerExecutor = (deps: BackupExecutorDeps): BackupSchedulerExecutor => {
  const runBackup: BackupSchedulerExecutor['runBackup'] = async () => {
    const at = deps.now()
    let identity: BackupIdentityFacts
    try {
      identity = await deps.readIdentity()
    } catch (err) {
      return { ok: false, reason: 'identity-unavailable', detail: `读不到备份归属身份：${String(err).slice(0, 160)}` }
    }
    let input: BackupSetInput
    try {
      input = await deps.buildInput(identity, at)
    } catch (err) {
      return { ok: false, reason: 'input-unavailable', detail: `打包当前数据失败：${String(err).slice(0, 160)}` }
    }
    const created = await deps.adapter.createBackupSet({
      ...input,
      identity: {
        scopeId: identity.scopeId,
        generation: identity.generation,
        parentBackupId: identity.parentBackupId,
        snapshotRevision: identity.snapshotRevision,
        lastDurableSequence: identity.lastDurableSequence,
      },
    })
    if (!created.ok) {
      return {
        ok: false,
        reason: `create-${created.reason}`,
        detail: created.detail,
      }
    }
    // 读回列表：清单在、归档在、字节数与摘要对得上。**这一步不通过就不算备份成功**
    //（「ZIP 文件存在」既不证明完整，也不证明读得回来）。
    let listed: ListBackupSetsResult
    try {
      listed = await deps.adapter.listBackupSets({ verifyBytes: true, onlyId: created.id })
    } catch (err) {
      return { ok: false, reason: 'list-failed', detail: `读回备份列表失败：${String(err).slice(0, 160)}` }
    }
    if (!listed.ok) {
      return { ok: false, reason: 'list-unreadable', detail: listed.detail ?? '备份列表读不出来' }
    }
    const summary = listed.sets.find((set) => set.id === created.id)
    if (summary === undefined || summary.complete !== true) {
      const problems = summary?.problems?.join('; ') ?? '刚写的这一代不在列表里'
      return { ok: false, reason: 'archives-missing', detail: `归档读回校验不通过：${problems}` }
    }
    if (deps.verifyCommitted === undefined) {
      // 没有对账口径就不许说成功（本层不复制第二份 COMMITTED 判定）。
      return {
        ok: false,
        reason: 'no-verifier',
        detail: '未注入清单提交判定（verifyCommitted）：拒绝宣称备份完成',
      }
    }
    let verification: CommitVerification
    try {
      verification = await deps.verifyCommitted(created.manifest)
    } catch (err) {
      return { ok: false, reason: 'verify-failed', detail: `对账过程抛错：${String(err).slice(0, 160)}` }
    }
    const declared = verification.declaredObjects > 0 ? verification.declaredObjects : declaredObjectsOf(created.manifest)
    if (!verification.ok || verification.failures.length > 0) {
      return {
        ok: false,
        reason: 'verify-failed',
        detail: `清单未通过独立对账：${verification.failures.join('; ') || '对账未通过'}`,
        failures: [...verification.failures],
      }
    }
    if (verification.checkedObjects !== declared || !(verification.checkedObjects > 0)) {
      return {
        ok: false,
        reason: 'verify-failed',
        detail: `只核了 ${verification.checkedObjects} / ${declared} 个对象：验证没走完`,
      }
    }
    if (verification.authenticationPassed !== true) {
      return { ok: false, reason: 'authentication-failed', detail: '清单/归档未通过认证' }
    }
    return {
      ok: true,
      backupId: created.id,
      verifiedObjects: verification.checkedObjects,
      declaredObjects: declared,
      detail: `第 ${identity.generation} 代备份已读回核验（${verification.checkedObjects} 个对象）`,
    }
  }

  const applyRetention: BackupSchedulerExecutor['applyRetention'] = async (input) => {
    const remove = [...input.drop]
    const protectIds = [...(input.protectIds ?? [])]
    return deps.adapter.pruneByRetention({ remove, protectIds })
  }

  const listPoints: BackupSchedulerExecutor['listPoints'] = async () => {
    try {
      return await deps.adapter.listBackupSets({ verifyBytes: false })
    } catch {
      return null
    }
  }

  return { runBackup, applyRetention, listPoints }
}
