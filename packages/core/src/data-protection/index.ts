/**
 * F15 数据保护模块的唯一入口：五个标准用例。
 *   backupNow / listRecoveryPoints / inspectRecoveryPoint / restoreRecoveryPoint / getProtectionStatus
 *
 * 装配示例（界面侧，端口实现都在 services 里，本层不认识 IndexedDB）：
 *   const runtime = await openRestoreRuntime()          // services/chat/backup.ts
 *   const catalog = { list: runtime.list, preview: runtime.preview }
 *   await backupNow({ guard: createPreRestoreSnapshotGuard(), catalog })
 *   await restoreRecoveryPoint(id, { port: runtime, catalog })
 *   await getProtectionStatus({ catalog, now: Date.now, saved: saveEvidencePort })
 *
 * W13-07 追加的两个**策略层**（纯函数，不碰内核、不碰 IO）：
 *   `planRetention`                         保留策略：手动/自动取最新 3 + 安全备份 2，豁免恢复目标与 NaN 时间戳
 *   `requiresSafetyBackupBeforeRestore`     空库 / 丢库时不拿「先备份」卡死恢复（#993）
 *   `judgeWriteSpace` / `assertWriteSpaceAllows`
 *                                           写盘空间分级预判（已知/未知分开、未知小负载放行、不谎报「空间不足」）
 */
export * from './types.js'
export * from './backup.js'
export * from './points.js'
export * from './status.js'
export * from './retention.js'
// ── S08：磁盘空间与文件生命周期（操作前空间预算：按真实体积分项算 + 差额）──
export * from './spaceBudget.js'
export * from './writeSpaceJudge.js'
// ── S07：五层冗余备份收口（操作日志策略不在 core；这里放调度 / 清单提交 / 变更前保护三块判定）──
export * from './scheduler.js'
export * from './manifestCommit.js'
export * from './preChangeGuard.js'

// Public structural types consumed by the mobile shell's safe-mode assembly.
export {
  detectInconsistentState,
  type IdbConsistencyRead,
  type SafeModeResult,
  type StateFileRead,
} from './policy/restoreSafeMode.js'
export type { SnapshotInfo } from './policy/types.js'

// ── S03：高风险操作事务协议（恢复 / 批量导入 / 历史迁移 / 批量删除共用同一状态机）──
export * from './txn/index.js'
