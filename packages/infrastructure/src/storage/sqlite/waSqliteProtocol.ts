import {
  SqliteError,
  type SqlParams,
  type SqlRow,
  type SqlValue,
  type SqliteErrorCode,
  type SqliteRunResult,
} from './driver.js'

export type WaSqliteVfsKind = 'opfs' | 'idb-batch-atomic'

export type WaSqliteOpenStage = 'open' | 'pragma' | 'verify'

export type WaSqliteOpenErrorCode = `sqlite-${WaSqliteOpenStage}-failed`

export class WaSqliteOpenError extends Error {
  readonly code: WaSqliteOpenErrorCode
  readonly stage: WaSqliteOpenStage

  constructor(stage: WaSqliteOpenStage, detail: string) {
    super(`wa-sqlite 打开失败（${stage}）：${detail}`)
    this.name = 'WaSqliteOpenError'
    this.code = `sqlite-${stage}-failed`
    this.stage = stage
  }
}

export type WaSqliteSerializedError =
  | { readonly kind: 'sqlite'; readonly code: SqliteErrorCode; readonly detail: string }
  | { readonly kind: 'open'; readonly stage: WaSqliteOpenStage; readonly detail: string }

export type WaSqliteRpcCommand =
  | {
      readonly op: 'open'
      readonly databaseName: string
      readonly targetUserVersion: number
      readonly expectInitialized?: boolean
      readonly preferredVfs?: WaSqliteVfsKind
    }
  | { readonly op: 'exec'; readonly sql: string; readonly txToken?: string }
  | { readonly op: 'run'; readonly sql: string; readonly params: readonly SqlValue[]; readonly txToken?: string }
  | { readonly op: 'all'; readonly sql: string; readonly params: readonly SqlValue[]; readonly txToken?: string }
  | { readonly op: 'beginTx'; readonly txToken: string; readonly leaseMs: number }
  | { readonly op: 'commitTx'; readonly txToken: string }
  | { readonly op: 'rollbackTx'; readonly txToken: string }
  | { readonly op: 'close' }

export type WaSqliteOpenInfo = {
  readonly vfs: WaSqliteVfsKind
  readonly journalMode: string
  readonly userVersion: number
}

export type WaSqliteRpcRequest = {
  readonly id: string
  readonly senderTabId: string
  readonly command: WaSqliteRpcCommand
}

export type WaSqliteRpcResponse =
  | { readonly id: string; readonly ok: true; readonly value: unknown }
  | { readonly id: string; readonly ok: false; readonly error: WaSqliteSerializedError }

export const validateSqlParams = (params: SqlParams = []): readonly SqlValue[] => {
  const normalized: SqlValue[] = []
  for (let index = 0; index < params.length; index += 1) {
    const value = params[index]
    if (value === null || typeof value === 'string') {
      normalized.push(value)
      continue
    }
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) {
        throw new SqliteError('bind-invalid', `参数 #${index + 1} 是非有限数值（${String(value)}）`)
      }
      normalized.push(value)
      continue
    }
    if (value instanceof Uint8Array) {
      normalized.push(value)
      continue
    }
    throw new SqliteError(
      'bind-invalid',
      `参数 #${index + 1} 类型非法（${typeof value}）：仅允许 string | number | null | Uint8Array`,
    )
  }
  return normalized
}

const SQLITE_MISMATCH = 20
const SQLITE_MISUSE = 21
const SQLITE_RANGE = 25
const SQLITE_CONSTRAINT_CHECK = 19 | (1 << 8)
const SQLITE_CONSTRAINT_FOREIGNKEY = 19 | (3 << 8)
const SQLITE_CONSTRAINT_NOTNULL = 19 | (5 << 8)
const SQLITE_CONSTRAINT_PRIMARYKEY = 19 | (6 << 8)
const SQLITE_CONSTRAINT_UNIQUE = 19 | (8 << 8)
const SQLITE_CONSTRAINT_ROWID = 19 | (10 << 8)

export const classifyWaSqliteError = (error: unknown): { code: SqliteErrorCode; detail: string } => {
  if (error instanceof SqliteError) {
    return { code: error.code, detail: error.message }
  }
  const rawCode = typeof (error as { code?: unknown } | null)?.code === 'number'
    ? ((error as { code: number }).code)
    : undefined
  const message = error instanceof Error ? error.message : String(error)

  if (rawCode === SQLITE_CONSTRAINT_PRIMARYKEY || /PRIMARY KEY constraint failed/i.test(message)) {
    return { code: 'constraint-primary-key', detail: message }
  }
  if (
    rawCode === SQLITE_CONSTRAINT_UNIQUE ||
    rawCode === SQLITE_CONSTRAINT_ROWID ||
    /UNIQUE constraint failed/i.test(message)
  ) {
    return { code: 'constraint-unique', detail: message }
  }
  if (rawCode === SQLITE_CONSTRAINT_FOREIGNKEY || /FOREIGN KEY constraint failed/i.test(message)) {
    return { code: 'constraint-foreign-key', detail: message }
  }
  if (rawCode === SQLITE_CONSTRAINT_NOTNULL || /NOT NULL constraint failed/i.test(message)) {
    return { code: 'constraint-not-null', detail: message }
  }
  if (rawCode === SQLITE_CONSTRAINT_CHECK || /CHECK constraint failed/i.test(message)) {
    return { code: 'constraint-check', detail: message }
  }
  if (
    rawCode === SQLITE_RANGE ||
    rawCode === SQLITE_MISMATCH ||
    /column index out of range|bind parameter|datatype mismatch|wrong number of arguments/i.test(message)
  ) {
    return { code: 'bind-invalid', detail: message }
  }
  if (
    /cannot start a transaction within a transaction|cannot commit - no transaction|cannot rollback - no transaction/i.test(
      message,
    )
  ) {
    return { code: 'state-transaction', detail: message }
  }
  if (rawCode === SQLITE_MISUSE && /closed|not open/i.test(message)) {
    return { code: 'driver-closed', detail: message }
  }
  return { code: 'sql-unsupported', detail: message }
}

export const serializeWaError = (error: unknown): WaSqliteSerializedError => {
  if (error instanceof WaSqliteOpenError) {
    return { kind: 'open', stage: error.stage, detail: error.message }
  }
  const classified = classifyWaSqliteError(error)
  return { kind: 'sqlite', code: classified.code, detail: classified.detail }
}

export const deserializeWaError = (serialized: WaSqliteSerializedError): Error => {
  if (serialized.kind === 'open') {
    return new WaSqliteOpenError(serialized.stage, serialized.detail)
  }
  return new SqliteError(serialized.code, serialized.detail)
}

export interface WaSqliteBackend {
  open(input: Extract<WaSqliteRpcCommand, { op: 'open' }>): Promise<WaSqliteOpenInfo>
  exec(sql: string, txToken?: string): Promise<void>
  run(sql: string, params: readonly SqlValue[], txToken?: string): Promise<SqliteRunResult>
  all(sql: string, params: readonly SqlValue[], txToken?: string): Promise<SqlRow[]>
  beginTx(txToken: string, leaseMs: number): Promise<void>
  commitTx(txToken: string): Promise<void>
  rollbackTx(txToken: string): Promise<void>
  close(): Promise<void>
}
