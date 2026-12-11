/**
 * 账务持久化表 `billing_idempotency` 的**表声明 + DDL**（S1.3：`@jingluo/billing` 的持久化幂等账本与补偿队列）。
 *
 * 位置说明：建库真源是本目录 `dbSchema.ts` 的 `SQLITE_SCHEMA_STATEMENTS` /
 * `TABLE_SCHEMAS`（`packages/infrastructure` 不拥有「建库」，也不认识 `schema_tables`）。本文件把
 * 「表名 / 版本 / 用途 / DDL / 索引」冻结成包内常量，根 schema 只做 spread + 登记 —— 与
 * `schema.ts`（压缩纪元）同一套口径，由 `tests/unit/sqlite-billing-idempotency-schema.test.mjs` 判漂移。
 *
 * 设计要点（均有负向测试）：
 *   · 主键 `(account_id, idem_key)`：账号隔离在**存储层**成立，同一幂等键在不同账号互不可见；
 *   · `kind` / `status` 带 CHECK：落进来的值必须是账本认识的枚举，脏值直接被约束拒绝；
 *   · `payload` 只放脱敏后的 JSON（SHA-256 幂等键 `redeem:h:<16hex>` + 卡密尾 4 位 + 回调防重 ID），
 *     **不存明文卡密**；写入口的守卫在 `@jingluo/billing`（`buildRedeemLocalKey` / `maskCardTail4`），
 *     本表不依赖调用方自觉：`payload` 内容由 `sqlBillingStorage.ts` 的 `assertNoPlainCard` 再拦一道；
 *   · 升级：`CREATE TABLE IF NOT EXISTS` 对旧库是「补建」，旧库没有此表也没有旧行，**无需数据迁移**；
 *     表版本 `1` 登记在 `TABLE_SCHEMAS`，读到更高版本由 `assertSupportedSchemaVersion` 失败关闭。
 */

export const BILLING_IDEMPOTENCY_TABLE = 'billing_idempotency' as const
export const BILLING_IDEMPOTENCY_SCHEMA_VERSION = 1 as const

export const BILLING_IDEMPOTENCY_PURPOSE =
  '账务持久化幂等账本与补偿队列（按账号隔离；仅存 SHA-256 幂等键/尾号/回调防重 ID，不存明文卡密）'

/** 与 `@jingluo/billing` 的 `IdempotencyKind` / `IdempotencyStatus` 同口径（包内不 import 业务包，靠测试判漂移）。 */
export const BILLING_IDEMPOTENCY_KINDS = ['create_order', 'pay_link', 'callback', 'redeem_local', 'compensation'] as const
export const BILLING_IDEMPOTENCY_STATUSES = ['pending', 'settled', 'failed'] as const

export const BILLING_IDEMPOTENCY_INDEX = 'idx_billing_idempotency_account_kind'

export const BILLING_IDEMPOTENCY_DDL = `CREATE TABLE IF NOT EXISTS ${BILLING_IDEMPOTENCY_TABLE} (
    account_id TEXT NOT NULL CHECK (length(account_id) > 0),
    idem_key TEXT NOT NULL CHECK (length(idem_key) > 0),
    kind TEXT NOT NULL CHECK (kind IN (${BILLING_IDEMPOTENCY_KINDS.map((k) => `'${k}'`).join(', ')})),
    status TEXT NOT NULL CHECK (status IN (${BILLING_IDEMPOTENCY_STATUSES.map((s) => `'${s}'`).join(', ')})),
    payload TEXT NOT NULL,
    created_at INTEGER NOT NULL CHECK (created_at >= 0),
    updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
    schema_version INTEGER NOT NULL CHECK (schema_version >= 1),
    PRIMARY KEY (account_id, idem_key)
  )`

export const BILLING_IDEMPOTENCY_INDEX_DDL = `CREATE INDEX IF NOT EXISTS ${BILLING_IDEMPOTENCY_INDEX} ON ${BILLING_IDEMPOTENCY_TABLE}(account_id, kind)`

/** 本表在 `TABLE_SCHEMAS` 里的登记项形状（根 schema 用同一份三元组）。 */
export const BILLING_IDEMPOTENCY_TABLE_SCHEMA = {
  table: BILLING_IDEMPOTENCY_TABLE,
  version: BILLING_IDEMPOTENCY_SCHEMA_VERSION,
  purpose: BILLING_IDEMPOTENCY_PURPOSE,
} as const
