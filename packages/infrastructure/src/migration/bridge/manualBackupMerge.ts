import type { SqliteDriverPort } from '../../storage/sqlite/driver.js'
import { runInTransaction } from '../../storage/sqlite/driver.js'
import { exportLegacySnapshot } from './exporter.js'
import { applyMergedStagedToTarget } from './mergedApply.js'
import type { Checksum, LegacySourcePort, StagingPort } from './ports.js'
import { verifyTargetReadBack } from './readBack.js'
import { attachmentRow, ensureStagingSpace, estimateStagingBytes } from './staging.js'
import { createSqliteTargetProbePort, createSqliteTargetReadBackPort, type SqliteTargetPortsOptions } from './sqliteTargetPorts.js'
import { createFileObjectIdentityResolver } from './verificationReuse.js'
import { legacyStagingTableOf, type LegacyRow } from './types.js'

/** Explicit live-library import. No boot journal, boot marker, staging tables or setting writes. */
export const prepareManualBackupMerge = async (input: {
  driver: SqliteDriverPort
  source: LegacySourcePort
  scopeId: string
  assertScope: () => void
  checksum: Checksum
  freeBytes: () => Promise<number>
  now: () => number
  objects?: SqliteTargetPortsOptions['objects']
}) => {
  const { source, checksum, now, driver } = input
  const snapshot = await exportLegacySnapshot({ source, checksum, clock: { now }, settings: { readAll: async () => ({}) } })
  if (snapshot.corruptAttachments.length > 0 || (snapshot.binaries?.length ?? 0) > 0) {
    throw new Error('legacy-import-unsupported-content')
  }
  const tables = new Map<string, readonly LegacyRow[]>(snapshot.stores.map((store) => [legacyStagingTableOf(store.name), store.records]))
  tables.set('attachments', snapshot.attachments.map(attachmentRow))
  // Parsed text is a regenerable cache. Do not replace a local parsed text with an older copy.
  tables.delete('legacy_attachment_texts')
  const staging: StagingPort = {
    transaction: async () => { throw new Error('legacy-import-staging-is-read-only') },
    count: async (table) => tables.get(table)?.length ?? 0,
    readAll: async (table) => tables.get(table) ?? [],
    readOriginal: (id) => source.readOriginal(id),
    readMeta: async () => undefined,
    close: async () => undefined,
  }

  return async () => {
    input.assertScope()
    await ensureStagingSpace({ disk: { freeBytes: input.freeBytes } }, estimateStagingBytes(snapshot).requiredBytes)
    return await runInTransaction(driver, async (tx) => {
      input.assertScope()
      // The planner's target probes, writes and read-back use the same transaction connection.
      // The reused applier's transaction is already covered by this outer transaction.
      const scopedDriver: SqliteDriverPort = {
        exec: (sql) => tx.exec(sql), prepare: (sql) => tx.prepare(sql),
        transaction: (work) => work(tx), close: async () => { throw new Error('legacy-import-transaction-close') },
      }
      const options = { now, hasher: checksum.sha256, ...(input.objects === undefined ? {} : { objects: input.objects }) }
      const merged = await applyMergedStagedToTarget({
        driver: scopedDriver, staging, checksum, now, scopeId: input.scopeId, preserveExisting: true,
        probe: createSqliteTargetProbePort(scopedDriver, { ...options, checksum }),
      })
      const verified = await verifyTargetReadBack({
        // 手动备份导入整段跑在**一个**事务里（`runInTransaction`），连接只有一条：
        // 并发读不会带来 IO 并行，只会把排队搬进 JS 并多占内存 —— 所以这里钉死 1。
        // 物理身份解析器照给：它省的是「同一对象重复真算 sha256」，与并发无关。
        //
        // **但要如实说**：这条路径今天把原件写进 `file_objects.bytes`（`applyMergedStagedToTarget`
        // 没传 `stagedObjects`），`storage_path` 为空 ⇒ 物理身份被判成 `legacy-bytes`，跨 id 一律
        // 不复用。所以这里**当前不产生收益**，它的意义是「等这条路径也改走内容仓时（传
        // `stagedObjects`），装配已经就位」；真正在跑收益的是 `nativeRuntime.ts` 那两处
        // （`legacyIdbOriginalPublish` 会带 `stagedObjects`）。别把它当成已经变快的理由。
        reuse: { concurrency: 1, physicalObjectOf: createFileObjectIdentityResolver(scopedDriver) },
        readBack: createSqliteTargetReadBackPort(scopedDriver, options), checksum,
        expected: {
          sessions: merged.expectedSessions,
          originals: merged.originals.map(({ id, sha256, bytes }) => ({ id, sha256, ...(bytes === null ? {} : { bytes }) })),
        },
      })
      if (!verified.ok) throw new Error('legacy-import-verification-failed')
      input.assertScope()
      return merged.merge
    })
  }
}
