/** WebView 分批只读快照 → 迁移源。复用导出端口的行/二进制重组，不另写一份按 key 猜原件的适配。 */
import { bridge } from '@jingluo/infrastructure/migration'
import type { LegacyReadOnlySource } from './legacyIdbReadOnly.js'

export type LegacyMigrationSourcePort = bridge.LegacySourcePort

export const createLegacyReadSourcePort = (source: LegacyReadOnlySource): LegacyMigrationSourcePort =>
  bridge.legacySourceFromExport({
    dbName: source.dbName,
    version: source.schemaVersion,
    storeNames: source.storeNames,
    stores: source.stores,
    blobs: source.attachments,
    settings: source.settings,
  })
