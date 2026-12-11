import type { ByteStore, DurableFilePort } from '@jingluo/contracts/files'
import {
  createDurableByteStoreFilePort,
  createOpfsDurableFilePort,
  probeOpfsAvailable,
} from '@jingluo/infrastructure/filesystem/opfs'
import { applySqliteSchema } from '@jingluo/infrastructure/storage/sqlite/dbSchema'
import {
  SqliteError,
  type SqlValue,
  type SqliteDriverPort,
} from '@jingluo/infrastructure/storage/sqlite'
import { createPersistentSqliteDriver } from '@jingluo/infrastructure/storage/sqlite/persistentDriver'
import {
  createWaSqliteDriver,
  type WaSqliteBackend,
  type WaSqliteOpenInfo,
} from '@jingluo/infrastructure/storage/sqlite/waSqliteDriver'

import { WEB_SQLITE_SNAPSHOT_KEY, createWebSqliteSnapshot } from './webSqliteSnapshot.js'

export const SNAPSHOT_MIGRATION_RECEIPT_KEY = 'storage.web.snapshot-to-wasqlite.v1'
const EXPECTED_ENGINE_DUMP_VERSION = 1

type LegacyDumpCell = string | number | null | { readonly blob: string }
type LegacyDumpRow = { readonly values: Readonly<Record<string, LegacyDumpCell>> }
type LegacyDumpTable = {
  readonly def: { readonly name: string }
  readonly rows: readonly LegacyDumpRow[]
}
type LegacyEngineDump = {
  readonly version: number
  readonly tables: readonly LegacyDumpTable[]
}

export type WebPersistentQuotaReport = {
  readonly persisted: boolean | null
  readonly availableBytes: number | null
  readonly fileBackend: 'opfs' | 'idb-durable'
  readonly sqlVfs: WaSqliteOpenInfo['vfs'] | 'idb-snapshot-fallback'
}

const decodeDumpCell = (cell: LegacyDumpCell): SqlValue => {
  if (cell === null || typeof cell === 'string' || typeof cell === 'number') {
    return cell
  }
  if (typeof cell === 'object' && typeof cell.blob === 'string') {
    const hex = cell.blob
    if (hex.length % 2 !== 0 || /[^0-9a-f]/i.test(hex)) {
      throw new SqliteError('sql-unsupported', `旧快照 BLOB 十六进制损坏（长度 ${hex.length}）`)
    }
    const out = new Uint8Array(hex.length / 2)
    for (let i = 0; i < out.length; i += 1) {
      out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16)
    }
    return out
  }
  throw new SqliteError('sql-unsupported', '旧快照含未识别的单元格结构')
}

const quoteIdentifier = (identifier: string): string => {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(identifier)) {
    throw new SqliteError('sql-unsupported', `拒绝非法表名或列名标识符：${identifier}`)
  }
  return `"${identifier}"`
}

export const migrateWebSnapshotToWaSqliteIfNeeded = async (input: {
  readonly driver: SqliteDriverPort
  readonly legacySnapshotStore: ByteStore | null
  readonly now?: () => number
}): Promise<{ readonly status: 'absent' | 'already-migrated' | 'migrated'; readonly migratedRows: number }> => {
  const now = input.now ?? Date.now
  const receiptStmt = await input.driver.prepare('SELECT value FROM settings WHERE key = ? LIMIT 1')
  const receipt = await receiptStmt.get([SNAPSHOT_MIGRATION_RECEIPT_KEY])
  if (receipt !== undefined) {
    return { status: 'already-migrated', migratedRows: 0 }
  }

  if (input.legacySnapshotStore === null) {
    return { status: 'absent', migratedRows: 0 }
  }

  const snapshotReader = createWebSqliteSnapshot(input.legacySnapshotStore, WEB_SQLITE_SNAPSHOT_KEY)
  const rawJson = await snapshotReader.load()
  if (rawJson === null || rawJson.trim() === '') {
    return { status: 'absent', migratedRows: 0 }
  }

  const existingSessionStmt = await input.driver.prepare('SELECT id FROM sessions LIMIT 1')
  const existingRow = await existingSessionStmt.get()
  if (existingRow !== undefined) {
    const stampStmt = await input.driver.prepare(
      'INSERT OR REPLACE INTO settings (key, value, is_default, updated_at, schema_version) VALUES (?, ?, 0, ?, 1)',
    )
    await stampStmt.run([
      SNAPSHOT_MIGRATION_RECEIPT_KEY,
      JSON.stringify({ status: 'skipped-non-empty-target', at: now() }),
      now(),
    ])
    return { status: 'already-migrated', migratedRows: 0 }
  }

  let parsed: LegacyEngineDump
  try {
    parsed = JSON.parse(rawJson) as LegacyEngineDump
  } catch (error) {
    throw new SqliteError(
      'sql-unsupported',
      `旧版 Web SQLite 快照 JSON 损坏，拒绝空库覆盖：${error instanceof Error ? error.message : String(error)}`,
    )
  }

  if (parsed.version !== EXPECTED_ENGINE_DUMP_VERSION || !Array.isArray(parsed.tables)) {
    throw new SqliteError('sql-unsupported', `不支持的旧快照版本：${String(parsed?.version)}`)
  }

  const existingTablesRows = await (
    await input.driver.prepare('SELECT table_name FROM schema_tables')
  ).all()
  const allowedTables = new Set(
    existingTablesRows
      .map((r) => (typeof r.table_name === 'string' ? r.table_name : ''))
      .filter((name) => name !== '' && name !== 'schema_tables' && !name.startsWith('sqlite_')),
  )

  await input.driver.exec('PRAGMA foreign_keys = OFF')
  let totalMigratedRows = 0
  try {
    await input.driver.transaction(async (tx) => {
      for (const table of parsed.tables) {
        const tableName = table.def?.name
        if (!tableName || !allowedTables.has(tableName) || table.rows.length === 0) {
          continue
        }
        const tableSql = quoteIdentifier(tableName)
        for (const row of table.rows) {
          const entries = Object.entries(row.values)
          if (entries.length === 0) continue
          const colsSql = entries.map(([col]) => quoteIdentifier(col)).join(', ')
          const placeholders = entries.map(() => '?').join(', ')
          const params = entries.map(([, val]) => decodeDumpCell(val))
          const insertStmt = await tx.prepare(
            `INSERT OR REPLACE INTO ${tableSql} (${colsSql}) VALUES (${placeholders})`,
          )
          await insertStmt.run(params)
          totalMigratedRows += 1
        }

        const probeCol = quoteIdentifier(Object.keys(table.rows[0]?.values ?? {})[0] ?? 'schema_version')
        const verifyRows = await (await tx.prepare(`SELECT ${probeCol} FROM ${tableSql}`)).all()
        const actualCount = verifyRows.length
        if (actualCount < table.rows.length) {
          throw new SqliteError(
            'state-transaction',
            `快照迁移行数对账失败（${tableName}）：期望至少 ${table.rows.length} 行，实测 ${actualCount} 行`,
          )
        }
      }

      const fkViolations = await (await tx.prepare('PRAGMA foreign_key_check')).all()
      if (fkViolations.length > 0) {
        throw new SqliteError(
          'constraint-foreign-key',
          `旧快照迁移外键完整性校验失败（发现 ${fkViolations.length} 处断裂引用），已回滚`,
        )
      }

      const receiptPayload = JSON.stringify({
        status: 'migrated',
        rows: totalMigratedRows,
        at: now(),
      })
      const writeReceipt = await tx.prepare(
        'INSERT OR REPLACE INTO settings (key, value, is_default, updated_at, schema_version) VALUES (?, ?, 0, ?, 1)',
      )
      await writeReceipt.run([SNAPSHOT_MIGRATION_RECEIPT_KEY, receiptPayload, now()])
    })
  } finally {
    await input.driver.exec('PRAGMA foreign_keys = ON')
  }

  return { status: 'migrated', migratedRows: totalMigratedRows }
}

export const requestWebPersistentStorage = async (): Promise<boolean | null> => {
  const storage = (
    globalThis as {
      navigator?: { storage?: { persist?: () => Promise<boolean>; persisted?: () => Promise<boolean> } }
    }
  ).navigator?.storage
  if (!storage) return null
  try {
    if (typeof storage.persisted === 'function' && (await storage.persisted())) {
      return true
    }
    if (typeof storage.persist === 'function') {
      return await storage.persist()
    }
    return null
  } catch {
    return null
  }
}

export const createProductionWebStoragePorts = async (input: {
  readonly databaseName?: string
  readonly createIdbStore: (dbName?: string) => ByteStore
  readonly createWaBackend?: () => WaSqliteBackend
  readonly now?: () => number
}): Promise<{
  readonly driver: SqliteDriverPort
  readonly files: DurableFilePort
  readonly durableFiles: DurableFilePort
  readonly quotaReport: WebPersistentQuotaReport
}> => {
  const now = input.now ?? Date.now
  const databaseName = input.databaseName ?? 'jingluo-main.db'

  const persisted = await requestWebPersistentStorage()
  const opfsReady = await probeOpfsAvailable()
  const durableFiles: DurableFilePort = opfsReady
    ? createOpfsDurableFilePort({ rootDirectoryName: 'jingluo-files', now })
    : createDurableByteStoreFilePort({ store: input.createIdbStore('chat-demo-files'), now })

  const hasWorkerRuntime =
    input.createWaBackend !== undefined ||
    typeof (globalThis as { Worker?: unknown }).Worker === 'function'

  if (!hasWorkerRuntime) {
    // 裸 Node JSDOM 集成测试环境（无 Web Worker）：使用持久化快照驱动 + DurableByteStore，保持 CAS 同样激活
    const snapshotDriver = createPersistentSqliteDriver(
      createWebSqliteSnapshot(input.createIdbStore('chat-demo-sqlite')),
    )
    await applySqliteSchema(snapshotDriver, { now })
    const availableBytes = await durableFiles.availableDiskBytes()
    return {
      driver: snapshotDriver,
      files: durableFiles,
      durableFiles,
      quotaReport: {
        persisted,
        availableBytes,
        fileBackend: opfsReady ? 'opfs' : 'idb-durable',
        sqlVfs: 'idb-snapshot-fallback',
      },
    }
  }

  const driver = await createWaSqliteDriver({
    databaseName,
    ...(input.createWaBackend === undefined ? {} : { createBackend: input.createWaBackend }),
  })
  try {
    await applySqliteSchema(driver, { now })
    let legacySnapshotStore: ByteStore | null = null
    try {
      legacySnapshotStore = input.createIdbStore('chat-demo-sqlite')
    } catch {
      legacySnapshotStore = null
    }
    await migrateWebSnapshotToWaSqliteIfNeeded({ driver, legacySnapshotStore, now })
    const availableBytes = await durableFiles.availableDiskBytes()
    return {
      driver,
      files: durableFiles,
      durableFiles,
      quotaReport: {
        persisted,
        availableBytes,
        fileBackend: opfsReady ? 'opfs' : 'idb-durable',
        sqlVfs: driver.openInfo.vfs,
      },
    }
  } catch (error) {
    await driver.close().catch(() => undefined)
    throw error
  }
}
