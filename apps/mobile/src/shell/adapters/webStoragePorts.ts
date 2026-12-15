import type { ByteStore, DurableFilePort } from '@jingluo/contracts/files'
import {
  createDurableByteStoreFilePort,
  createOpfsDurableFilePort,
  probeOpfsAvailable,
} from '@jingluo/infrastructure/filesystem/opfs'
import { applySqliteSchema, tableSchemaVersion } from '@jingluo/infrastructure/storage/sqlite/dbSchema'
import {
  backgroundMime,
  ChatBackgroundError,
  MAX_BACKGROUND_BYTES,
  type RasterMime,
} from './defaultChatBackground.js'
import type {
  SessionBackgroundImageBackend,
  SessionBackgroundImageData,
} from './sessionBackground.js'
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
  readonly legacySnapshotStore?: ByteStore | null
  readonly openLegacySnapshotStore?: () => ByteStore | null
  readonly now?: () => number
}): Promise<{ readonly status: 'absent' | 'already-migrated' | 'migrated'; readonly migratedRows: number }> => {
  const now = input.now ?? Date.now
  const receiptStmt = await input.driver.prepare('SELECT value FROM settings WHERE key = ? LIMIT 1')
  const receipt = await receiptStmt.get([SNAPSHOT_MIGRATION_RECEIPT_KEY])
  if (receipt !== undefined) {
    return { status: 'already-migrated', migratedRows: 0 }
  }

  const legacySnapshotStore =
    input.legacySnapshotStore !== undefined
      ? input.legacySnapshotStore
      : (input.openLegacySnapshotStore?.() ?? null)

  if (legacySnapshotStore === null) {
    return { status: 'absent', migratedRows: 0 }
  }

  const snapshotReader = createWebSqliteSnapshot(legacySnapshotStore, WEB_SQLITE_SNAPSHOT_KEY)
  const rawJson = await snapshotReader.load()
  if (rawJson === null || rawJson.trim() === '') {
    const stampAbsentStmt = await input.driver.prepare(
      'INSERT OR REPLACE INTO settings (key, value, is_default, updated_at, schema_version) VALUES (?, ?, 0, ?, 1)',
    )
    await stampAbsentStmt.run([
      SNAPSHOT_MIGRATION_RECEIPT_KEY,
      JSON.stringify({ status: 'absent', at: now() }),
      now(),
    ])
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
  const schemaOptions = input.now === undefined ? { fastIfCurrent: true } : { now: input.now }

  const hasWorkerRuntime =
    input.createWaBackend !== undefined ||
    typeof (globalThis as { Worker?: unknown }).Worker === 'function'

  if (!hasWorkerRuntime) {
    // 裸 Node JSDOM 集成测试环境（无 Web Worker）：使用持久化快照驱动 + DurableByteStore，保持 CAS 同样激活
    const [persisted, opfsReady] = await Promise.all([
      requestWebPersistentStorage(),
      probeOpfsAvailable(),
    ])
    const durableFiles: DurableFilePort = opfsReady
      ? createOpfsDurableFilePort({ rootDirectoryName: 'jingluo-files', now })
      : createDurableByteStoreFilePort({ store: input.createIdbStore('chat-demo-files'), now })
    const snapshotDriver = createPersistentSqliteDriver(
      createWebSqliteSnapshot(input.createIdbStore('chat-demo-sqlite')),
    )
    await applySqliteSchema(snapshotDriver, schemaOptions)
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

  // 并行启动持久化授权检查、OPFS 可写性探针与 SQLite Worker WASM 初始化，隐藏串行等待开销
  const [persistedSettled, opfsSettled, driverSettled] = await Promise.allSettled([
    requestWebPersistentStorage(),
    probeOpfsAvailable(),
    createWaSqliteDriver({
      databaseName,
      ...(input.createWaBackend === undefined ? {} : { createBackend: input.createWaBackend }),
    }),
  ])

  if (driverSettled.status === 'rejected') {
    throw driverSettled.reason
  }
  const driver = driverSettled.value

  try {
    if (persistedSettled.status === 'rejected') throw persistedSettled.reason
    if (opfsSettled.status === 'rejected') throw opfsSettled.reason
    const persisted = persistedSettled.value
    const opfsReady = opfsSettled.value
    const durableFiles: DurableFilePort = opfsReady
      ? createOpfsDurableFilePort({ rootDirectoryName: 'jingluo-files', now })
      : createDurableByteStoreFilePort({ store: input.createIdbStore('chat-demo-files'), now })

    await applySqliteSchema(driver, schemaOptions)
    const [, availableBytes] = await Promise.all([
      migrateWebSnapshotToWaSqliteIfNeeded({
        driver,
        openLegacySnapshotStore: () => {
          try {
            return input.createIdbStore('chat-demo-sqlite')
          } catch {
            return null
          }
        },
        now,
      }),
      durableFiles.availableDiskBytes(),
    ])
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

export const createWebSessionBackgroundPreviewMedia = (options?: {
  readonly urlApi?: {
    createObjectURL(blob: Blob): string
    revokeObjectURL(url: string): void
  }
}): {
  preparePreview(
    bytes: Uint8Array,
    mime: RasterMime,
  ): Promise<{ readonly uri: string; release(): void }>
} => {
  const urlApi = options?.urlApi ?? URL
  return {
    async preparePreview(bytes, mime) {
      const copy = new Uint8Array(bytes.byteLength)
      copy.set(bytes)
      const uri = urlApi.createObjectURL(new Blob([copy], { type: mime }))
      return {
        uri,
        release() {
          try {
            urlApi.revokeObjectURL(uri)
          } catch {
            // ignore revoke faults
          }
        },
      }
    },
  }
}

const toWebSessionImageBytes = async (data: SessionBackgroundImageData): Promise<Uint8Array> => {
  if (data instanceof Uint8Array) {
    return data
  }
  if (ArrayBuffer.isView(data)) {
    const view = data as ArrayBufferView
    return new Uint8Array(view.buffer, view.byteOffset, view.byteLength)
  }
  if (typeof data === 'object' && data !== null && typeof (data as Blob).arrayBuffer === 'function') {
    return new Uint8Array(await (data as Blob).arrayBuffer())
  }
  throw new ChatBackgroundError('invalid-image')
}

/**
 * Web 端 SQLite `app_assets` 会话背景图后端：
 * 采用 `INSERT OR REPLACE` 与标准主键查询，同时兼容 Worker `WaSqliteDriver`（C WASM SQLite）
 * 与受限无 Worker 环境下的 `PersistentSqliteDriver` 纯 TS SQLite 降级引擎。
 */
export const createWebSqliteSessionBackgroundImageBackend = (
  driver: SqliteDriverPort,
  now: () => number,
  media = createWebSessionBackgroundPreviewMedia(),
): SessionBackgroundImageBackend => {
  const previews = new Map<string, { readonly uri: string; release(): void }>()
  const releaseKey = (key: string): void => {
    const previous = previews.get(key)
    if (previous !== undefined) {
      previews.delete(key)
      previous.release()
    }
  }

  return {
    async put(key, data) {
      const bytes = await toWebSessionImageBytes(data)
      if (bytes.byteLength === 0) throw new ChatBackgroundError('invalid-image')
      if (bytes.byteLength > MAX_BACKGROUND_BYTES) throw new ChatBackgroundError('too-large')
      const mime = backgroundMime(bytes)
      const stmt = await driver.prepare(
        'INSERT OR REPLACE INTO app_assets (key, bytes, mime_type, updated_at, schema_version) VALUES (?, ?, ?, ?, ?)',
      )
      await stmt.run([key, bytes, mime, now(), tableSchemaVersion('app_assets')])
      releaseKey(key)
    },
    async uriOf(key) {
      const row = await (
        await driver.prepare('SELECT bytes, mime_type FROM app_assets WHERE key = ?')
      ).get([key])
      if (row === undefined) {
        releaseKey(key)
        return null
      }
      if (!(row.bytes instanceof Uint8Array) || row.bytes.byteLength === 0 || row.bytes.byteLength > MAX_BACKGROUND_BYTES) {
        throw new ChatBackgroundError('too-large')
      }
      const mime = backgroundMime(row.bytes)
      if (row.mime_type !== mime && row.mime_type !== '' && row.mime_type !== 'application/octet-stream') {
        throw new ChatBackgroundError('invalid-image')
      }
      const next = await media.preparePreview(row.bytes, mime)
      releaseKey(key)
      previews.set(key, next)
      return next.uri
    },
    async delete(key) {
      releaseKey(key)
      await (await driver.prepare('DELETE FROM app_assets WHERE key = ?')).run([key])
    },
    dispose() {
      for (const preview of previews.values()) {
        preview.release()
      }
      previews.clear()
    },
  }
}
