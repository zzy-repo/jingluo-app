type PutObjectReceipt = Awaited<ReturnType<NonNullable<SqliteTargetPortsOptions['objects']>['store']['putObject']>>
import type { SqliteDriverPort } from '../../storage/sqlite/driver.js'
import { runInTransaction } from '../../storage/sqlite/driver.js'
import { exportLegacySnapshot } from './exporter.js'
import { applyMergedStagedToTarget } from './mergedApply.js'
import type { Checksum, LegacySourcePort, StagingPort } from './ports.js'
import { verifyTargetReadBack } from './readBack.js'
import { selectFileObjectEntries } from './sqliteBatching.js'
import { attachmentRow, ensureStagingSpace, estimateStagingBytes } from './staging.js'
import { createSqliteTargetProbePort, createSqliteTargetReadBackPort, type SqliteTargetPortsOptions } from './sqliteTargetPorts.js'
import { createFileObjectIdentityResolver } from './verificationReuse.js'
import { legacyStagingTableOf, type LegacyRow } from './types.js'

const MANUAL_CAS_SCHEME = 'manual-backup-cas://'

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

    // 当宿主绑定了内容寻址仓（生产装配）时，在进入 SQLite 排他写事务**之前**把缺失原件预落盘到 CAS：
    // 1. 磁盘文件写入与哈希校验不占用 SQLite 写锁，前台发消息零阻塞；
    // 2. 落库走 storage_path + 0 字节占位，消除几十 MB 的 SQLite BLOB/WAL 膨胀；
    // 3. 未传 `objects` 的旧路径集成测试维持原样（写 `file_objects.bytes` 列）。
    const binding = input.objects
    type StagedObjectsPort = {
      readonly store: Pick<NonNullable<SqliteTargetPortsOptions['objects']>['store'], 'putObject' | 'verifyObject'>
      readonly scopeId: string
      logicalPathOf(fileId: string): Promise<string | undefined>
    }
    let stagedObjects: StagedObjectsPort | undefined
    if (binding !== undefined) {
      const originalAttachments = snapshot.attachments.filter(
        (att) => att.origin === 'original' && typeof att.sha256 === 'string' && att.sha256.length === 64,
      )
      const prepublishedByFileId = new Map<string, PutObjectReceipt>()
      const prepublishedBySha = new Map<string, PutObjectReceipt>()
      const verifiedInPrepublish = new Map<string, number>()

      if (originalAttachments.length > 0) {
        const candidateIds = [...new Set(originalAttachments.map((att) => att.fileId).filter((id) => id.length > 0))]
        const existingEntries = candidateIds.length > 0 ? await selectFileObjectEntries(driver, candidateIds) : new Map()
        for (const att of originalAttachments) {
          input.assertScope()
          const sha = att.sha256 as string
          const existing = existingEntries.get(att.fileId)
          if (
            existing !== undefined &&
            typeof existing.storagePath === 'string' &&
            existing.storagePath.length > 0 &&
            existing.sha256 === sha &&
            existing.byteLength === att.bytes
          ) {
            // 目标库已有同 id 同摘要的内容仓记录，合并阶段会判为 reuse，无需重写对象字节。
            continue
          }
          const byShaHit = prepublishedBySha.get(sha)
          if (byShaHit !== undefined && (att.bytes === null || byShaHit.byteLength === att.bytes)) {
            prepublishedByFileId.set(att.fileId, byShaHit)
            continue
          }
          const bytes = await source.readOriginal(att.fileId)
          if (bytes === undefined) continue
          const receipt = await binding.store.putObject(binding.scopeId, bytes, { preserveExisting: true })
          prepublishedBySha.set(receipt.sha256, receipt)
          prepublishedByFileId.set(att.fileId, receipt)
          verifiedInPrepublish.set(receipt.sha256, receipt.byteLength)
        }
      }

      stagedObjects = {
        scopeId: binding.scopeId,
        logicalPathOf: async (fileId: string) => {
          if (prepublishedByFileId.has(fileId)) {
            return `${MANUAL_CAS_SCHEME}${fileId}`
          }
          const bytes = await source.readOriginal(fileId)
          return bytes === undefined ? undefined : `${MANUAL_CAS_SCHEME}${fileId}`
        },
        store: {
          putObject: async (scopeId, from, options) => {
            if (!(from instanceof Uint8Array)) {
              const logicalPath = from.logicalPath
              if (logicalPath.startsWith(MANUAL_CAS_SCHEME)) {
                const fileId = logicalPath.slice(MANUAL_CAS_SCHEME.length)
                const cached = prepublishedByFileId.get(fileId)
                if (cached !== undefined && scopeId === binding.scopeId) {
                  return cached
                }
                const bytes = await source.readOriginal(fileId)
                if (bytes === undefined) {
                  throw new Error(`Missing manual backup original bytes for ${fileId}`)
                }
                const receipt = await binding.store.putObject(scopeId, bytes, options)
                verifiedInPrepublish.set(receipt.sha256, receipt.byteLength)
                return receipt
              }
            }
            return binding.store.putObject(scopeId, from, options)
          },
          verifyObject: async (scopeId, sha256, expectedBytes) => {
            if (scopeId === binding.scopeId && verifiedInPrepublish.get(sha256) === expectedBytes) {
              return 'ok'
            }
            return binding.store.verifyObject(scopeId, sha256, expectedBytes)
          },
        },
      }
    }

    return await runInTransaction(driver, async (tx) => {
      input.assertScope()
      // The planner's target probes, writes and read-back use the same transaction connection.
      // The reused applier's transaction is already covered by this outer transaction.
      const scopedDriver: SqliteDriverPort = {
        exec: (sql) => tx.exec(sql), prepare: (sql) => tx.prepare(sql),
        transaction: (work) => work(tx), close: async () => { throw new Error('legacy-import-transaction-close') },
      }
      const options = { now, hasher: checksum.sha256, ...(binding === undefined ? {} : { objects: binding }) }
      const merged = await applyMergedStagedToTarget({
        driver: scopedDriver, staging, checksum, now, scopeId: input.scopeId, preserveExisting: true,
        probe: createSqliteTargetProbePort(scopedDriver, { ...options, checksum }),
        ...(stagedObjects === undefined ? {} : { stagedObjects }),
      })

      const baseReadBack = createSqliteTargetReadBackPort(scopedDriver, options)
      let readBackPort = baseReadBack
      if (binding !== undefined && merged.originals.length > 1) {
        const expectedOriginalIds = [...new Set(merged.originals.map(({ id }) => id).filter((id) => id.length > 0))]
        const prefetchedEntries = await selectFileObjectEntries(scopedDriver, expectedOriginalIds)
        readBackPort = {
          ...baseReadBack,
          loadFileDigest: async (id: string) => {
            const entry = prefetchedEntries.get(id)
            if (entry === undefined || typeof entry.storagePath !== 'string' || entry.storagePath === '') {
              return undefined
            }
            if (
              typeof entry.sha256 !== 'string' ||
              typeof entry.byteLength !== 'number' ||
              (await binding.store.verifyObject(binding.scopeId, entry.sha256, entry.byteLength)) !== 'ok'
            ) {
              throw new Error('Stored attachment failed content-store readback')
            }
            return { sha256: entry.sha256, byteLength: entry.byteLength }
          },
        }
      }

      const verified = await verifyTargetReadBack({
        reuse: { concurrency: 1, physicalObjectOf: createFileObjectIdentityResolver(scopedDriver) },
        readBack: readBackPort, checksum,
        expected: {
          sessions: merged.expectedSessions,
          originals: merged.originals.map(({ id, sha256, bytes }) => ({ id, sha256, ...(bytes === null ? {} : { bytes }) })),
        },
      })
      if (!verified.ok) throw new Error('legacy-import-verification-failed')
      input.assertScope()
      return merged.merge
    }, { priority: 'background' })
  }
}
