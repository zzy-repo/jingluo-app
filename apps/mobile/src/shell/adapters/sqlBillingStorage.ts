/**
 * SQLite `BillingStoragePort` 实现（基于 `SqliteDriverPort`）。
 *
 * 覆盖三张按 `account_id` 隔离的账务表：
 * - `wallet_cache (account_id, payload, fetched_at, schema_version)`
 * - `orders_cache (account_id, order_id, payload, fetched_at, schema_version)`
 * - `billing_idempotency (account_id, idem_key, kind, status, payload, created_at, updated_at, schema_version)`
 *
 * 补偿记录统一落在 `billing_idempotency`，约定 `kind = 'compensation'`、`idem_key = 'compensation:' + orderId`。
 */
import type {
  BalanceProjection,
  BillingStoragePort,
  ClockPort,
  CompensationRecord,
  CompensationStep,
  IdempotencyKind,
  IdempotencyRecord,
  IdempotencyStatus,
  OrderSnapshot,
  OrderStatus,
} from '@jingluo/billing'
import type { SqliteDriverPort } from '@jingluo/infrastructure/storage/sqlite'
import { assertSupportedSchemaVersion } from '@jingluo/infrastructure/storage/sqlite/dbSchema'
import { createSqlExecutor } from './sql.js'

const SCHEMA_VERSION = 1

const VALID_BALANCE_SOURCES = new Set(['server', 'cache', 'pending'])
const VALID_ORDER_STATUSES = new Set<OrderStatus>([
  'created',
  'paying',
  'paid',
  'fulfilled',
  'expired',
  'failed',
])
const VALID_IDEM_KINDS = new Set<IdempotencyKind>([
  'create_order',
  'pay_link',
  'callback',
  'redeem_local',
  'compensation',
])
const VALID_IDEM_STATUSES = new Set<IdempotencyStatus>(['pending', 'settled', 'failed'])

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const parseJsonRecord = (raw: unknown): Record<string, unknown> | null => {
  if (typeof raw !== 'string' || raw.trim() === '') {
    return null
  }
  try {
    const parsed: unknown = JSON.parse(raw)
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

const parseBalanceProjection = (raw: unknown): BalanceProjection | null => {
  const rec = parseJsonRecord(raw)
  if (rec === null) {
    return null
  }
  const amountUsd = rec.amountUsd
  const source = rec.source
  const authoritative = rec.authoritative
  const asOfMs = rec.asOfMs
  const note = rec.note
  if (
    (amountUsd !== null && (typeof amountUsd !== 'number' || !Number.isFinite(amountUsd))) ||
    typeof source !== 'string' ||
    !VALID_BALANCE_SOURCES.has(source) ||
    typeof authoritative !== 'boolean' ||
    (asOfMs !== null && (typeof asOfMs !== 'number' || !Number.isFinite(asOfMs))) ||
    typeof note !== 'string'
  ) {
    return null
  }
  return {
    amountUsd,
    source: source as BalanceProjection['source'],
    authoritative,
    asOfMs,
    note,
  }
}

const parseOrderSnapshot = (raw: unknown): OrderSnapshot | null => {
  const rec = parseJsonRecord(raw)
  if (rec === null) {
    return null
  }
  const { orderId, planId, status, amountYuan, payUrl, createdAtMs, updatedAtMs, revision } = rec
  if (
    typeof orderId !== 'string' ||
    orderId === '' ||
    typeof planId !== 'string' ||
    typeof status !== 'string' ||
    !VALID_ORDER_STATUSES.has(status as OrderStatus) ||
    typeof amountYuan !== 'number' ||
    !Number.isFinite(amountYuan) ||
    (payUrl !== null && typeof payUrl !== 'string') ||
    typeof createdAtMs !== 'number' ||
    !Number.isFinite(createdAtMs) ||
    typeof updatedAtMs !== 'number' ||
    !Number.isFinite(updatedAtMs) ||
    typeof revision !== 'number' ||
    !Number.isFinite(revision)
  ) {
    return null
  }
  return {
    orderId,
    planId,
    status: status as OrderStatus,
    amountYuan,
    payUrl,
    createdAtMs,
    updatedAtMs,
    revision,
  }
}

interface IdempotencyRow {
  readonly idem_key: unknown
  readonly kind: unknown
  readonly status: unknown
  readonly payload: unknown
  readonly created_at: unknown
  readonly updated_at: unknown
  /** 行自带的表版本：必须参与判定，否则「未知较新版本」会被当成旧口径读下去。 */
  readonly schema_version: unknown
}

/**
 * 读路径上的**版本上界**（S1.3 缺失项）：任何一条 `billing_idempotency` 行都必须过这道闸。
 *
 * 为什么必须在这里判、而不是只在写入口构造常量：
 *   · 写入口写的是本版本（`SCHEMA_VERSION = 1`），但**读到的行可能来自更新的安装**（用户降级、
 *     或同账号在另一台设备上用过新版本）—— 那种行的 `payload` 语义我们并不认识；
 *   · 按旧口径解释未知行 = 把「新版本已结算的回调」当成「没结算」重放，直接产生资金副作用；
 *   · 所以口径是**失败关闭**：版本缺失/非法/高于 `TABLE_SCHEMAS` 登记值一律抛，
 *     不降级读取、不静默跳过（`UnsupportedSchemaVersionError`）。
 */
const assertRowSchemaVersion = (row: { readonly schema_version: unknown }): void => {
  const version = row.schema_version
  if (typeof version !== 'number' || !Number.isInteger(version)) {
    throw new Error(
      `billing_idempotency 行缺少合法 schema_version（读到 ${String(version)}）：拒绝按未知口径解释账务行`,
    )
  }
  assertSupportedSchemaVersion('billing_idempotency', version)
}

const parseIdempotencyRow = (row: IdempotencyRow): IdempotencyRecord | null => {
  if (
    typeof row.idem_key !== 'string' ||
    row.idem_key === '' ||
    typeof row.kind !== 'string' ||
    !VALID_IDEM_KINDS.has(row.kind as IdempotencyKind) ||
    typeof row.status !== 'string' ||
    !VALID_IDEM_STATUSES.has(row.status as IdempotencyStatus) ||
    typeof row.created_at !== 'number' ||
    !Number.isFinite(row.created_at) ||
    typeof row.updated_at !== 'number' ||
    !Number.isFinite(row.updated_at)
  ) {
    return null
  }
  const payload = parseJsonRecord(row.payload) ?? {}
  return {
    idemKey: row.idem_key,
    kind: row.kind as IdempotencyKind,
    status: row.status as IdempotencyStatus,
    payload,
    createdAtMs: row.created_at,
    updatedAtMs: row.updated_at,
  }
}

const parseCompensationRecord = (raw: unknown): CompensationRecord | null => {
  const rec = parseJsonRecord(raw)
  if (rec === null) {
    return null
  }
  if (
    typeof rec.orderId !== 'string' ||
    rec.orderId === '' ||
    !Array.isArray(rec.steps) ||
    typeof rec.recordedAtMs !== 'number' ||
    !Number.isFinite(rec.recordedAtMs)
  ) {
    return null
  }
  const steps: CompensationStep[] = []
  for (const item of rec.steps) {
    if (isRecord(item) && typeof item.code === 'string' && typeof item.note === 'string') {
      steps.push({
        code: item.code as CompensationStep['code'],
        note: item.note,
      })
    }
  }
  return {
    orderId: rec.orderId,
    steps,
    recordedAtMs: rec.recordedAtMs,
  }
}

const assertAccountId = (accountId: string): string => {
  const trimmed = accountId.trim()
  if (trimmed === '') {
    throw new Error('BillingStoragePort: accountId must be a non-empty string')
  }
  return trimmed
}

export const createSqlBillingStorage = (
  driver: SqliteDriverPort,
  clock: ClockPort = { nowMs: () => Date.now() },
): BillingStoragePort => {
  const executor = createSqlExecutor(driver)
  /** 事务入口：`createSqlExecutor` 总是提供；缺了就失败关闭，不退化成非原子顺序写。 */
  const inTransaction = <T,>(work: () => Promise<T>): Promise<T> => {
    if (executor.transaction === undefined) {
      throw new Error('BillingStoragePort: SQL executor has no transaction support')
    }
    return executor.transaction(work)
  }

  return {
    async readBalanceCache(accountId: string): Promise<BalanceProjection | null> {
      const id = accountId.trim()
      if (id === '') {
        return null
      }
      const rows = await executor.query<{ readonly payload: unknown }>(
        'SELECT payload FROM wallet_cache WHERE account_id = ?',
        [id],
      )
      return rows.length === 0 ? null : parseBalanceProjection(rows[0]?.payload)
    },

    async writeBalanceCache(accountId: string, projection: BalanceProjection): Promise<void> {
      const id = assertAccountId(accountId)
      await executor.exec(
        'INSERT OR REPLACE INTO wallet_cache (account_id, payload, fetched_at, schema_version) VALUES (?, ?, ?, ?)',
        [id, JSON.stringify(projection), clock.nowMs(), SCHEMA_VERSION],
      )
    },

    async listCachedOrders(accountId: string): Promise<readonly OrderSnapshot[]> {
      const id = accountId.trim()
      if (id === '') {
        return []
      }
      const rows = await executor.query<{ readonly payload: unknown }>(
        'SELECT payload FROM orders_cache WHERE account_id = ?',
        [id],
      )
      const result: OrderSnapshot[] = []
      for (const row of rows) {
        const parsed = parseOrderSnapshot(row.payload)
        if (parsed !== null) {
          result.push(parsed)
        }
      }
      return result
    },

    async upsertOrders(accountId: string, orders: readonly OrderSnapshot[]): Promise<void> {
      const id = assertAccountId(accountId)
      if (orders.length === 0) {
        return
      }
      const fetchedAt = clock.nowMs()
      await inTransaction(async () => {
        for (const order of orders) {
          await executor.exec(
            'INSERT OR REPLACE INTO orders_cache (account_id, order_id, payload, fetched_at, schema_version) VALUES (?, ?, ?, ?, ?)',
            [id, order.orderId, JSON.stringify(order), fetchedAt, SCHEMA_VERSION],
          )
        }
      })
    },

    async readIdempotency(accountId: string, idemKey: string): Promise<IdempotencyRecord | null> {
      const id = accountId.trim()
      if (id === '' || idemKey.trim() === '') {
        return null
      }
      const rows = await executor.query<IdempotencyRow>(
        'SELECT idem_key, kind, status, payload, created_at, updated_at, schema_version FROM billing_idempotency WHERE account_id = ? AND idem_key = ?',
        [id, idemKey],
      )
      if (rows.length === 0) {
        return null
      }
      const row = rows[0] as IdempotencyRow
      assertRowSchemaVersion(row)
      return parseIdempotencyRow(row)
    },

    async writeIdempotency(accountId: string, record: IdempotencyRecord): Promise<void> {
      const id = assertAccountId(accountId)
      await executor.exec(
        'INSERT OR REPLACE INTO billing_idempotency (account_id, idem_key, kind, status, payload, created_at, updated_at, schema_version) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        [
          id,
          record.idemKey,
          record.kind,
          record.status,
          JSON.stringify(record.payload),
          record.createdAtMs,
          record.updatedAtMs,
          SCHEMA_VERSION,
        ],
      )
    },

    async listIdempotencyByKind(
      accountId: string,
      kind: IdempotencyKind,
    ): Promise<readonly IdempotencyRecord[]> {
      const id = accountId.trim()
      if (id === '') {
        return []
      }
      const rows = await executor.query<IdempotencyRow>(
        'SELECT idem_key, kind, status, payload, created_at, updated_at, schema_version FROM billing_idempotency WHERE account_id = ? AND kind = ?',
        [id, kind],
      )
      const result: IdempotencyRecord[] = []
      for (const row of rows) {
        // 逐行判定：一条未知版本的账务行不能因为「同批其它行正常」就被顺手读进去。
        assertRowSchemaVersion(row)
        const parsed = parseIdempotencyRow(row)
        if (parsed !== null) {
          result.push(parsed)
        }
      }
      return result
    },

    async listCompensations(accountId: string): Promise<readonly CompensationRecord[]> {
      const id = accountId.trim()
      if (id === '') {
        return []
      }
      const rows = await executor.query<{ readonly payload: unknown; readonly schema_version: unknown }>(
        'SELECT payload, schema_version FROM billing_idempotency WHERE account_id = ? AND kind = ?',
        [id, 'compensation'],
      )
      const result: CompensationRecord[] = []
      for (const row of rows) {
        // 补偿行同样是账务行：版本上界一视同仁（否则未知版本的补偿会被当成「还没补偿」再执行一次）。
        assertRowSchemaVersion(row)
        const parsed = parseCompensationRecord(row.payload)
        if (parsed !== null) {
          result.push(parsed)
        }
      }
      return result
    },

    async writeCompensation(accountId: string, record: CompensationRecord): Promise<void> {
      const id = assertAccountId(accountId)
      const idemKey = `compensation:${record.orderId}`
      await executor.exec(
        'INSERT OR REPLACE INTO billing_idempotency (account_id, idem_key, kind, status, payload, created_at, updated_at, schema_version) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        [
          id,
          idemKey,
          'compensation',
          'pending',
          JSON.stringify(record),
          record.recordedAtMs,
          clock.nowMs(),
          SCHEMA_VERSION,
        ],
      )
    },

    /**
     * 清理指定账号的只读投影缓存（`wallet_cache`、`orders_cache`）。
     *
     * 设计决策（Spec §5.5）：刻意**保留** `billing_idempotency`（按 `account_id` 强隔离，且不含任何明文卡密/凭据，
     * 仅存 SHA-256 幂等键、尾 4 位与回调防重 ID），使未完成的手动兑换对账与重复回调防重可跨登出/重登存活，
     * 同时其他账号因 `WHERE account_id = ?` 绝无可能读到。
     */
    async clearAccountBillingCache(accountId: string): Promise<void> {
      const id = accountId.trim()
      if (id === '') {
        return
      }
      await inTransaction(async () => {
        await executor.exec('DELETE FROM wallet_cache WHERE account_id = ?', [id])
        await executor.exec('DELETE FROM orders_cache WHERE account_id = ?', [id])
      })
    },
  }
}
