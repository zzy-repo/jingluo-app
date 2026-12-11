import assert from 'node:assert/strict'
import test from 'node:test'
import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const { createMemorySqliteDriver } = await loadTsModule('packages/infrastructure/src/storage/sqlite/memoryDriver.ts')
const { applySqliteSchema, tableSchemaVersion } = await loadTsModule('packages/infrastructure/src/storage/sqlite/dbSchema.ts')

test('applySqliteSchema creates billing_idempotency, registers schema_tables, and enforces PK + kind CHECK', async () => {
  const driver = createMemorySqliteDriver()
  await applySqliteSchema(driver, { now: () => 1_000 })

  // 1. Registered in TABLE_SCHEMAS & schema_tables
  assert.equal(tableSchemaVersion('billing_idempotency'), 1)
  const metaStmt = await driver.prepare(
    'SELECT table_name, schema_version, updated_at FROM schema_tables WHERE table_name = ?',
  )
  const metaRow = await metaStmt.get(['billing_idempotency'])
  assert.deepEqual(metaRow, {
    table_name: 'billing_idempotency',
    schema_version: 1,
    updated_at: 1_000,
  })

  // 2. Insert a valid row
  const insertStmt = await driver.prepare(
    `INSERT INTO billing_idempotency (
      account_id, idem_key, kind, status, payload, created_at, updated_at, schema_version
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  await insertStmt.run([
    'acc-1',
    'callback:cb-001',
    'callback',
    'settled',
    JSON.stringify({ orderId: 'ord-1' }),
    1_000,
    1_000,
    1,
  ])

  const selectStmt = await driver.prepare(
    'SELECT account_id, idem_key, kind, status, payload FROM billing_idempotency WHERE account_id = ? AND idem_key = ?',
  )
  const row = await selectStmt.get(['acc-1', 'callback:cb-001'])
  assert.equal(row?.kind, 'callback')
  assert.equal(row?.status, 'settled')

  // 3. PRIMARY KEY (account_id, idem_key) rejects duplicate
  await assert.rejects(
    async () => {
      await insertStmt.run([
        'acc-1',
        'callback:cb-001',
        'callback',
        'settled',
        '{}',
        1_001,
        1_001,
        1,
      ])
    },
    /PRIMARY KEY|UNIQUE|constraint/i,
  )

  // 4. Same idem_key under different account_id is allowed (account isolation)
  await insertStmt.run([
    'acc-2',
    'callback:cb-001',
    'callback',
    'pending',
    '{}',
    1_002,
    1_002,
    1,
  ])

  // 5. CHECK (kind IN (...)) rejects invalid kind
  await assert.rejects(
    async () => {
      await insertStmt.run([
        'acc-1',
        'invalid:1',
        'unknown_kind',
        'pending',
        '{}',
        1_003,
        1_003,
        1,
      ])
    },
    /CHECK|constraint/i,
  )

  await driver.close()
})
