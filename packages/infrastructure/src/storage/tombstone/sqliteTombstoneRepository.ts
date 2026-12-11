/**
 * S06：原生（SQLite）删除墓碑仓储。
 *
 * 一份实现同时满足三件事：
 *   1. **与永久删除同事务**：`append(rows, { tx })` 把墓碑写进调用方的事务 scope 里 ——
 *      删除会话与写墓碑在同一个 `BEGIN…COMMIT` 中，删除回滚时墓碑也一起消失，
 *      不会留下「删了但没留痕」或「留了痕但其实没删」两种半截状态。没给 `tx` 时自己开一个，
 *      照样是「全有或全无」。
 *   2. **读回逐条重校验**：盘上字节可能来自旧版本 / 被截断 / 被手改，每一条都过
 *      `normalizeStoredTombstone`（版本不认识、形状不对、scope 缺失都抛）。
 *   3. **判定同时看对象墓碑与 scope 墓碑**：`readForScope` 返回 `ScopeTombstoneView`，
 *      既给「这个 scope 是否整个被擦除」，也给「这个 scope 下哪些对象已删」。
 *      只返回 objectId 列表会让注销擦除（scope 墓碑不带 objectId）被读成「什么都没删」。
 *
 * 本模块不读时钟（`deletedAt` 由删除层注入），不做业务判定（恢复门在 `deletionContract`）。
 */
import {
  mergeTombstoneRows,
  normalizeStoredTombstone,
  scopeTombstoneView,
  TombstoneRowError,
  type ScopeTombstoneView,
  type StoredTombstoneRow,
} from '@jingluo/contracts/storage'

import type { SqliteDriverPort, SqliteTransactionScope } from '../sqlite/driver.js'
import { applyTombstoneSchema, TOMBSTONE_MIGRATION_TABLE, TOMBSTONE_TABLE } from './schema.js'

/** 一次墓碑写入的落点：给了 `tx` 就并入调用方（删除）的事务，没给就自己开一个。 */
export type TombstoneAppendOptions = {
  readonly tx?: SqliteTransactionScope
}

/** 迁移登记记录（「从哪个旧后端搬过一批」的幂等依据）。 */
export type TombstoneMigrationRecord = {
  readonly sourceId: string
  readonly migratedAt: number
  readonly accepted: number
  readonly rejected: number
  readonly digest: string
}

export type SqliteTombstoneRepository = {
  /** 建表（幂等，可重复调用）。 */
  readonly ensureSchema: () => Promise<void>
  /** 追加墓碑：先全部校验（一条坏行都不写），再在**同一个事务**里落盘。返回实际生效的行。 */
  readonly append: (rows: readonly unknown[], options?: TombstoneAppendOptions) => Promise<readonly StoredTombstoneRow[]>
  /** 读回全部墓碑（逐条重校验）。 */
  readonly readAll: () => Promise<readonly StoredTombstoneRow[]>
  /** 某个 scope 的墓碑视图（对象级 + scope 级）。 */
  readonly readForScope: (scopeId: string) => Promise<ScopeTombstoneView>
  /** 读迁移登记（没有 = 没迁过）。 */
  readonly readMigration: (sourceId: string) => Promise<TombstoneMigrationRecord | null>
  /** 写迁移登记：必须与本次迁移的墓碑写入**同一个事务**（否则崩在中间会重复统计）。 */
  readonly writeMigration: (record: TombstoneMigrationRecord, options?: TombstoneAppendOptions) => Promise<void>
  /**
   * 迁移专用：把「一批墓碑 + 一条迁移登记」放进**同一个事务**。
   * 崩在中间 ⇒ 墓碑与登记一起回滚（下次重跑不会少也不会重复）。
   */
  readonly appendAndMarkMigration: (
    rows: readonly unknown[],
    record: TombstoneMigrationRecord,
  ) => Promise<readonly StoredTombstoneRow[]>
}

const COLUMNS = 'scope_id, kind, object_id, object_type, deleted_at, revision, schema_version'

type RowValues = {
  readonly scopeId: string
  readonly kind: 'object' | 'scope'
  readonly objectId: string
  readonly objectType: string
  readonly deletedAt: number
  readonly revision: number
  readonly schemaVersion: number
}

/** 行 → 列值。scope 墓碑的两列用空串占位（主键不接受 NULL），读取侧再映射回 `null`。 */
const toValues = (row: StoredTombstoneRow): RowValues => ({
  scopeId: row.scopeId,
  kind: row.kind,
  objectId: row.objectId ?? '',
  objectType: row.objectType ?? '',
  deletedAt: row.deletedAt,
  revision: row.revision,
  schemaVersion: row.schemaVersion,
})

/** 列值 → 行。scope 墓碑的空串还原成 `null`，交给契约重新校验。 */
const fromSqlRow = (raw: Readonly<Record<string, string | number | Uint8Array | null>>): StoredTombstoneRow => {
  const kind = raw.kind
  const objectId = raw.object_id
  const objectType = raw.object_type
  return normalizeStoredTombstone({
    scopeId: raw.scope_id,
    kind,
    objectId: typeof objectId === 'string' && objectId !== '' ? objectId : null,
    objectType: typeof objectType === 'string' && objectType !== '' ? objectType : null,
    deletedAt: raw.deleted_at,
    revision: raw.revision,
    schemaVersion: raw.schema_version,
  })
}

export const createSqliteTombstoneRepository = (deps: { readonly driver: SqliteDriverPort }): SqliteTombstoneRepository => {
  let schemaReady: Promise<void> | null = null
  const ensureSchema = (): Promise<void> => {
    if (schemaReady === null) {
      schemaReady = applyTombstoneSchema(deps.driver)
    }
    return schemaReady
  }

  const writeRowsIn = async (scope: SqliteTransactionScope, rows: readonly StoredTombstoneRow[]): Promise<readonly StoredTombstoneRow[]> => {
    const applied: StoredTombstoneRow[] = []
    for (const row of rows) {
      const values = toValues(row)
      const existing = await scope
        .prepare(`SELECT revision, deleted_at FROM ${TOMBSTONE_TABLE} WHERE scope_id = ? AND kind = ? AND object_id = ?`)
        .then((statement) => statement.get([values.scopeId, values.kind, values.objectId]))
      if (existing === undefined) {
        const insert = await scope.prepare(
          `INSERT INTO ${TOMBSTONE_TABLE} (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        await insert.run([
          values.scopeId,
          values.kind,
          values.objectId,
          values.objectType,
          values.deletedAt,
          Math.max(1, values.revision),
          values.schemaVersion,
        ])
        applied.push({ ...row, revision: Math.max(1, values.revision) })
        continue
      }
      const storedDeletedAt = typeof existing.deleted_at === 'number' ? existing.deleted_at : 0
      const storedRevision = typeof existing.revision === 'number' ? existing.revision : 1
      // 删除事实以最后一次为准：更早的删除不覆盖更晚的（重放旧日志 / 重跑迁移都不许把时间倒退）。
      if (values.deletedAt < storedDeletedAt) {
        continue
      }
      const update = await scope.prepare(
        `UPDATE ${TOMBSTONE_TABLE} SET object_type = ?, deleted_at = ?, revision = ?, schema_version = ? WHERE scope_id = ? AND kind = ? AND object_id = ?`,
      )
      const revision = storedRevision + 1
      await update.run([
        values.objectType,
        values.deletedAt,
        revision,
        values.schemaVersion,
        values.scopeId,
        values.kind,
        values.objectId,
      ])
      applied.push({ ...row, revision })
    }
    return applied
  }

  const append: SqliteTombstoneRepository['append'] = async (rows, options = {}) => {
    // 先全部校验：一条坏行不该让前几条已经写进去了（删除侧会误以为「都留痕了」）。
    const normalized = rows.map((entry) => normalizeStoredTombstone(entry))
    if (normalized.length === 0) {
      return []
    }
    await ensureSchema()
    if (options.tx !== undefined) {
      return writeRowsIn(options.tx, normalized)
    }
    return deps.driver.transaction((tx) => writeRowsIn(tx, normalized))
  }

  const readAll = async (): Promise<readonly StoredTombstoneRow[]> => {
    await ensureSchema()
    const statement = await deps.driver.prepare(
      `SELECT ${COLUMNS} FROM ${TOMBSTONE_TABLE} ORDER BY scope_id, kind, object_id`,
    )
    const rows = await statement.all()
    return mergeTombstoneRows(rows.map((row) => fromSqlRow(row)))
  }

  const readForScope = async (scopeId: string): Promise<ScopeTombstoneView> => {
    await ensureSchema()
    const statement = await deps.driver.prepare(
      `SELECT ${COLUMNS} FROM ${TOMBSTONE_TABLE} WHERE scope_id = ? ORDER BY kind, object_id`,
    )
    const rows = await statement.all([scopeId])
    // 过一遍契约：缺 scopeId / 版本不认识的行在这里就抛（失败关闭，不折成「没删过」）。
    return scopeTombstoneView(rows.map((row) => fromSqlRow(row)), scopeId)
  }

  const readMigration = async (sourceId: string): Promise<TombstoneMigrationRecord | null> => {
    await ensureSchema()
    const statement = await deps.driver.prepare(
      `SELECT source_id, migrated_at, accepted, rejected, digest FROM ${TOMBSTONE_MIGRATION_TABLE} WHERE source_id = ?`,
    )
    const row = await statement.get([sourceId])
    if (row === undefined) {
      return null
    }
    return {
      sourceId: String(row.source_id ?? ''),
      migratedAt: typeof row.migrated_at === 'number' ? row.migrated_at : 0,
      accepted: typeof row.accepted === 'number' ? row.accepted : 0,
      rejected: typeof row.rejected === 'number' ? row.rejected : 0,
      digest: String(row.digest ?? ''),
    }
  }

  const writeMigration = async (record: TombstoneMigrationRecord, options: TombstoneAppendOptions = {}): Promise<void> => {
    if (record.sourceId.trim() === '') {
      throw new TombstoneRowError('row-shape', 'migration sourceId must not be empty')
    }
    await ensureSchema()
    const write = async (scope: SqliteTransactionScope): Promise<void> => {
      const existing = await scope
        .prepare(`SELECT source_id FROM ${TOMBSTONE_MIGRATION_TABLE} WHERE source_id = ?`)
        .then((statement) => statement.get([record.sourceId]))
      if (existing !== undefined) {
        return
      }
      const insert = await scope.prepare(
        `INSERT INTO ${TOMBSTONE_MIGRATION_TABLE} (source_id, migrated_at, accepted, rejected, digest) VALUES (?, ?, ?, ?, ?)`,
      )
      await insert.run([record.sourceId, record.migratedAt, record.accepted, record.rejected, record.digest])
    }
    if (options.tx !== undefined) {
      await write(options.tx)
      return
    }
    await deps.driver.transaction(write)
  }

  const appendAndMarkMigration: SqliteTombstoneRepository['appendAndMarkMigration'] = async (rows, record) => {
    const normalized = rows.map((entry) => normalizeStoredTombstone(entry))
    await ensureSchema()
    return deps.driver.transaction(async (tx) => {
      const applied = await writeRowsIn(tx, normalized)
      await writeMigration(record, { tx })
      return applied
    })
  }

  return { ensureSchema, append, readAll, readForScope, readMigration, writeMigration, appendAndMarkMigration }
}
