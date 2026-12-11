/**
 * Dedicated Worker 内部的 wa-sqlite 执行内核（PLATFORM_ISOLATION 唯一允许 import 'wa-sqlite' 之处）。
 */
import SQLiteESMFactory from 'wa-sqlite/dist/wa-sqlite-async.mjs'
import * as SQLite from 'wa-sqlite'
import { OPFSCoopSyncVFS } from 'wa-sqlite/src/examples/OPFSCoopSyncVFS.js'
import { IDBBatchAtomicVFS } from 'wa-sqlite/src/examples/IDBBatchAtomicVFS.js'

import { SqliteError, type SqlRow, type SqlValue, type SqliteRunResult } from './driver.js'
import {
  WaSqliteOpenError,
  classifyWaSqliteError,
  serializeWaError,
  type WaSqliteOpenInfo,
  type WaSqliteRpcCommand,
  type WaSqliteRpcRequest,
  type WaSqliteRpcResponse,
  type WaSqliteVfsKind,
} from './waSqliteProtocol.js'

const OPFS_VFS_NAME = 'jingluo-opfs-coop'
const IDB_VFS_NAME = 'jingluo-idb-atomic'

const supportsWorkerOpfsSyncHandle = (): boolean => {
  const globalObj = globalThis as {
    FileSystemFileHandle?: { prototype?: { createSyncAccessHandle?: unknown } }
    navigator?: { storage?: { getDirectory?: unknown } }
  }
  return (
    typeof globalObj.navigator?.storage?.getDirectory === 'function' &&
    typeof globalObj.FileSystemFileHandle?.prototype?.createSyncAccessHandle === 'function'
  )
}

export const createWaSqliteEngineSession = () => {
  let sqlite3: ReturnType<typeof SQLite.Factory> | null = null
  let dbHandle: number | null = null
  let activeVfs: WaSqliteVfsKind | null = null
  let activeTxToken: string | null = null
  let txLeaseTimer: ReturnType<typeof setTimeout> | null = null
  let commandChain: Promise<unknown> = Promise.resolve()

  const clearTxLease = (): void => {
    if (txLeaseTimer !== null) {
      clearTimeout(txLeaseTimer)
      txLeaseTimer = null
    }
  }

  const assertDbOpen = (): { api: ReturnType<typeof SQLite.Factory>; db: number } => {
    if (sqlite3 === null || dbHandle === null) {
      throw new SqliteError('driver-closed', 'wa-sqlite 连接尚未打开或已关闭')
    }
    return { api: sqlite3, db: dbHandle }
  }

  const assertTxContext = (txToken: string | undefined): void => {
    if (activeTxToken !== null && txToken !== activeTxToken) {
      throw new SqliteError(
        'state-transaction',
        '当前连接存在进行中的排他事务：拒绝未携带匹配 txToken 的外部语句穿插执行（防 P0-05 串扰）',
      )
    }
    if (activeTxToken === null && txToken !== undefined) {
      throw new SqliteError('state-transaction', '事务已提交或已回滚：禁止复用过期的事务句柄')
    }
  }

  const normalizeCell = (value: unknown): SqlValue => {
    if (value === null || value === undefined) return null
    if (typeof value === 'string' || typeof value === 'number') return value
    if (typeof value === 'bigint') {
      const asNum = Number(value)
      if (!Number.isSafeInteger(asNum)) {
        throw new SqliteError('sql-unsupported', `整数超出 JS 安全整数范围：${value.toString()}`)
      }
      return asNum
    }
    if (value instanceof Uint8Array) return value.slice()
    if (ArrayBuffer.isView(value)) {
      return new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice()
    }
    if (value instanceof ArrayBuffer) return new Uint8Array(value).slice()
    throw new SqliteError('sql-unsupported', `未预期的列返回值类型：${Object.prototype.toString.call(value)}`)
  }

  type SQLiteCompatibleBind = Parameters<ReturnType<typeof SQLite.Factory>['bind_collection']>[1]

  const queryAllRaw = async (
    api: ReturnType<typeof SQLite.Factory>,
    db: number,
    sql: string,
    params: readonly SqlValue[] = [],
  ): Promise<SqlRow[]> => {
    const rows: SqlRow[] = []
    try {
      for await (const stmt of api.statements(db, sql)) {
        if (params.length > 0) {
          api.bind_collection(stmt, params as SQLiteCompatibleBind)
        }
        const columns = api.column_names(stmt)
        while ((await api.step(stmt)) === SQLite.SQLITE_ROW) {
          const values = api.row(stmt)
          const row: Record<string, SqlValue> = {}
          for (let i = 0; i < columns.length; i += 1) {
            const colName = columns[i]
            if (colName !== undefined) {
              row[colName] = normalizeCell(values[i])
            }
          }
          rows.push(row)
        }
      }
      return rows
    } catch (error) {
      const classified = classifyWaSqliteError(error)
      throw new SqliteError(classified.code, classified.detail)
    }
  }

  const runStatementRaw = async (
    api: ReturnType<typeof SQLite.Factory>,
    db: number,
    sql: string,
    params: readonly SqlValue[] = [],
  ): Promise<SqliteRunResult> => {
    try {
      let executed = false
      for await (const stmt of api.statements(db, sql)) {
        executed = true
        if (params.length > 0) {
          api.bind_collection(stmt, params as SQLiteCompatibleBind)
        }
        while ((await api.step(stmt)) === SQLite.SQLITE_ROW) {
          // Consume optional RETURNING rows
        }
      }
      if (!executed) {
        return { changes: 0, lastInsertRowId: 0 }
      }
      const changes = api.changes(db)
      const rowIdRows = await queryAllRaw(api, db, 'SELECT last_insert_rowid() AS id')
      const lastInsertRowId = typeof rowIdRows[0]?.id === 'number' ? rowIdRows[0].id : 0
      return { changes, lastInsertRowId }
    } catch (error) {
      const classified = classifyWaSqliteError(error)
      throw new SqliteError(classified.code, classified.detail)
    }
  }

  const execRaw = async (api: ReturnType<typeof SQLite.Factory>, db: number, sql: string): Promise<void> => {
    try {
      await api.exec(db, sql)
    } catch (error) {
      const classified = classifyWaSqliteError(error)
      throw new SqliteError(classified.code, classified.detail)
    }
  }

  const readFirstScalar = async (
    api: ReturnType<typeof SQLite.Factory>,
    db: number,
    pragmaSql: string,
  ): Promise<SqlValue | undefined> => {
    const rows = await queryAllRaw(api, db, pragmaSql)
    const first = rows[0]
    if (!first) return undefined
    return Object.values(first)[0]
  }

  const openDatabase = async (
    input: Extract<WaSqliteRpcCommand, { op: 'open' }>,
  ): Promise<WaSqliteOpenInfo> => {
    if (dbHandle !== null && sqlite3 !== null && activeVfs !== null) {
      const journalMode = String((await readFirstScalar(sqlite3, dbHandle, 'PRAGMA journal_mode')) ?? '')
      const userVersion = Number((await readFirstScalar(sqlite3, dbHandle, 'PRAGMA user_version')) ?? 0)
      return { vfs: activeVfs, journalMode, userVersion }
    }

    let api: ReturnType<typeof SQLite.Factory>
    try {
      const module = await SQLiteESMFactory()
      api = SQLite.Factory(module)
    } catch (error) {
      throw new WaSqliteOpenError('open', `WASM 初始化失败：${error instanceof Error ? error.message : String(error)}`)
    }

    const candidates: readonly WaSqliteVfsKind[] =
      input.preferredVfs === 'idb-batch-atomic'
        ? ['idb-batch-atomic']
        : supportsWorkerOpfsSyncHandle()
          ? ['opfs', 'idb-batch-atomic']
          : ['idb-batch-atomic']

    let openedDb: number | null = null
    let chosenVfs: WaSqliteVfsKind | null = null
    let lastOpenErr: unknown = null

    for (const candidate of candidates) {
      try {
        if (candidate === 'opfs') {
          const vfs = await OPFSCoopSyncVFS.create(OPFS_VFS_NAME, (api as unknown as { module: unknown }).module)
          api.vfs_register(vfs, false)
          openedDb = await api.open_v2(
            `jingluo-db/${input.databaseName}`,
            SQLite.SQLITE_OPEN_READWRITE | SQLite.SQLITE_OPEN_CREATE,
            OPFS_VFS_NAME,
          )
        } else {
          const vfs = new IDBBatchAtomicVFS(IDB_VFS_NAME, { durability: 'strict' })
          await (vfs as unknown as { isReady?: Promise<void> }).isReady
          api.vfs_register(vfs, false)
          openedDb = await api.open_v2(
            input.databaseName,
            SQLite.SQLITE_OPEN_READWRITE | SQLite.SQLITE_OPEN_CREATE,
            IDB_VFS_NAME,
          )
        }
        chosenVfs = candidate
        break
      } catch (error) {
        lastOpenErr = error
      }
    }

    if (openedDb === null || chosenVfs === null) {
      throw new WaSqliteOpenError(
        'open',
        `无法在 OPFS 或 IDBBatchAtomicVFS 上打开 ${input.databaseName}：${
          lastOpenErr instanceof Error ? lastOpenErr.message : String(lastOpenErr)
        }`,
      )
    }

    if (typeof (api as { extended_result_codes?: (db: number, onoff: number) => void }).extended_result_codes === 'function') {
      ;(api as unknown as { extended_result_codes: (db: number, onoff: number) => void }).extended_result_codes(openedDb, 1)
    }

    try {
      if (input.expectInitialized === true) {
        await queryAllRaw(api, openedDb, 'SELECT id, payload FROM sessions LIMIT 1')
      }

      const existingVersion = await readFirstScalar(api, openedDb, 'PRAGMA user_version')
      if (typeof existingVersion !== 'number' || !Number.isInteger(existingVersion) || existingVersion < 0) {
        throw new WaSqliteOpenError('verify', `PRAGMA user_version 读回非法值 ${String(existingVersion)}`)
      }
      if (existingVersion > input.targetUserVersion) {
        throw new WaSqliteOpenError(
          'verify',
          `库里 user_version=${existingVersion} 高于本版本支持的 ${input.targetUserVersion}：拒绝降级或覆盖写（C02）`,
        )
      }

      const pragmas =
        chosenVfs === 'opfs'
          ? [
              'PRAGMA locking_mode = EXCLUSIVE',
              'PRAGMA journal_mode = WAL',
              'PRAGMA synchronous = NORMAL',
              'PRAGMA temp_store = MEMORY',
              'PRAGMA foreign_keys = ON',
              `PRAGMA user_version = ${input.targetUserVersion}`,
            ]
          : [
              'PRAGMA journal_mode = MEMORY',
              'PRAGMA synchronous = NORMAL',
              'PRAGMA temp_store = MEMORY',
              'PRAGMA foreign_keys = ON',
              `PRAGMA user_version = ${input.targetUserVersion}`,
            ]

      for (const sql of pragmas) {
        try {
          await execRaw(api, openedDb, sql)
        } catch (error) {
          throw new WaSqliteOpenError('pragma', `${sql} 执行失败：${error instanceof Error ? error.message : String(error)}`)
        }
      }

      const expectedJournal = chosenVfs === 'opfs' ? 'wal' : 'memory'
      const journalMode = String((await readFirstScalar(api, openedDb, 'PRAGMA journal_mode')) ?? '').toLowerCase()
      if (journalMode !== expectedJournal) {
        throw new WaSqliteOpenError('verify', `journal_mode 读回 ${journalMode}，期望 ${expectedJournal}`)
      }
      const fk = await readFirstScalar(api, openedDb, 'PRAGMA foreign_keys')
      if (fk !== 1) {
        throw new WaSqliteOpenError('verify', `foreign_keys 读回 ${String(fk)}，期望 1`)
      }
      const appliedVersion = await readFirstScalar(api, openedDb, 'PRAGMA user_version')
      if (appliedVersion !== input.targetUserVersion) {
        throw new WaSqliteOpenError(
          'verify',
          `user_version 写后读回 ${String(appliedVersion)}，期望 ${input.targetUserVersion}`,
        )
      }

      sqlite3 = api
      dbHandle = openedDb
      activeVfs = chosenVfs
      return { vfs: chosenVfs, journalMode, userVersion: appliedVersion }
    } catch (error) {
      await api.close(openedDb).catch(() => undefined)
      if (error instanceof WaSqliteOpenError) throw error
      throw new WaSqliteOpenError('verify', error instanceof Error ? error.message : String(error))
    }
  }

  const dispatch = (command: WaSqliteRpcCommand): Promise<unknown> => {
    const run = async (): Promise<unknown> => {
      switch (command.op) {
        case 'open':
          return openDatabase(command)
        case 'exec': {
          const { api, db } = assertDbOpen()
          assertTxContext(command.txToken)
          await execRaw(api, db, command.sql)
          return null
        }
        case 'run': {
          const { api, db } = assertDbOpen()
          assertTxContext(command.txToken)
          return runStatementRaw(api, db, command.sql, command.params)
        }
        case 'all': {
          const { api, db } = assertDbOpen()
          assertTxContext(command.txToken)
          return queryAllRaw(api, db, command.sql, command.params)
        }
        case 'beginTx': {
          const { api, db } = assertDbOpen()
          if (activeTxToken !== null) {
            throw new SqliteError('state-transaction', '不允许多笔排他事务重叠或嵌套')
          }
          await execRaw(api, db, 'BEGIN IMMEDIATE')
          activeTxToken = command.txToken
          clearTxLease()
          txLeaseTimer = setTimeout(() => {
            if (activeTxToken === command.txToken && sqlite3 !== null && dbHandle !== null) {
              activeTxToken = null
              void sqlite3.exec(dbHandle, 'ROLLBACK').catch(() => undefined)
            }
          }, Math.max(5_000, command.leaseMs))
          return null
        }
        case 'commitTx': {
          const { api, db } = assertDbOpen()
          if (activeTxToken !== command.txToken) {
            throw new SqliteError('state-transaction', 'commitTx 令牌不匹配或事务已超时回滚')
          }
          clearTxLease()
          activeTxToken = null
          await execRaw(api, db, 'COMMIT')
          return null
        }
        case 'rollbackTx': {
          const { api, db } = assertDbOpen()
          if (activeTxToken !== command.txToken) {
            return null
          }
          clearTxLease()
          activeTxToken = null
          await execRaw(api, db, 'ROLLBACK').catch(() => undefined)
          return null
        }
        case 'close': {
          clearTxLease()
          if (sqlite3 !== null && dbHandle !== null) {
            if (activeTxToken !== null) {
              activeTxToken = null
              await sqlite3.exec(dbHandle, 'ROLLBACK').catch(() => undefined)
            }
            const closingDb = dbHandle
            const closingApi = sqlite3
            dbHandle = null
            sqlite3 = null
            activeVfs = null
            await closingApi.close(closingDb)
          }
          return null
        }
      }
    }
    const next = commandChain.then(run)
    commandChain = next.catch(() => undefined)
    return next
  }

  return { dispatch }
}

export const installWaSqliteWorkerHost = (
  workerGlobal: {
    addEventListener(type: 'message', listener: (event: { data: WaSqliteRpcRequest }) => void): void
    postMessage(message: WaSqliteRpcResponse): void
  },
): void => {
  const session = createWaSqliteEngineSession()
  workerGlobal.addEventListener('message', (event) => {
    const request = event.data
    if (!request || typeof request.id !== 'string' || !request.command) return
    void session
      .dispatch(request.command)
      .then((value) => {
        workerGlobal.postMessage({ id: request.id, ok: true, value })
      })
      .catch((error: unknown) => {
        workerGlobal.postMessage({ id: request.id, ok: false, error: serializeWaError(error) })
      })
  })
}

const maybeWorkerSelf = globalThis as {
  WorkerGlobalScope?: unknown
  postMessage?: (msg: WaSqliteRpcResponse) => void
  addEventListener?: (type: 'message', listener: (event: { data: WaSqliteRpcRequest }) => void) => void
}
if (
  typeof maybeWorkerSelf.WorkerGlobalScope !== 'undefined' &&
  typeof maybeWorkerSelf.postMessage === 'function' &&
  typeof maybeWorkerSelf.addEventListener === 'function'
) {
  installWaSqliteWorkerHost({
    addEventListener: maybeWorkerSelf.addEventListener.bind(globalThis),
    postMessage: maybeWorkerSelf.postMessage.bind(globalThis),
  })
}
