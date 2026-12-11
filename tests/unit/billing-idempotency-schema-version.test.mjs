// [layer: unit | 依赖: 内存 SQLite 驱动（真 SQLite 语义：真 DDL/真约束/真事务） | 耗时: <10s]
//
// Phase 3 L1（#176 注释 7341958918 / Refs #171）：**billing_idempotency 的 schema_version 上界**。
//
// 为什么要有这道闸：`billing_idempotency` 存的是回调/兑换的幂等账本。写入口只写本版本（1），
// 但**读到的行可能来自更新版本的安装**（用户降级、或多设备同账号）。按旧口径解释未知行 =
// 把「新版已结算的回调」当成「没结算」重放 ⇒ 直接产生资金副作用。所以读到更高版本必须失败关闭。
//
// 本文件钉住四条（前两条正向、后两条负向 + 负向对照）：
//   [1] 本版本行能正常读写（收窄不能把正常账务读挂掉）；
//   [2] 本版本行在按 kind 列表 / 补偿列表读回时同样正常；
//   [3] `schema_version = 99`（高于 TABLE_SCHEMAS 登记值）⇒ 三个读路径**全部拒绝**，
//       且拒绝理由是版本过高（不是“行不存在/解析失败”）；
//   [4] 负向对照：同一行用**裸 SQL** 读得到（数据确实在）、删掉该行后读口不再拒，
//       证明拒绝来自新加的版本闸，而不是“库坏了 / 查询写错了 / 一律抛”。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/billing-idempotency-schema-version.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const { createMemorySqliteDriver } = await loadTsModule('packages/infrastructure/src/storage/sqlite/memoryDriver.ts')
const { applySqliteSchema, TABLE_SCHEMAS } = await loadTsModule('packages/infrastructure/src/storage/sqlite/dbSchema.ts')
const { createSqlBillingStorage } = await loadTsModule(
  'apps/mobile/src/shell/adapters/sqlBillingStorage.ts',
)
const { BILLING_IDEMPOTENCY_SCHEMA_VERSION } = await loadTsModule(
  'packages/infrastructure/src/storage/sqlite/billing.ts',
)

const ACCOUNT = 'acct-l1'
const NOW = 1_700_000_000_000
const clock = { nowMs: () => NOW }

const fresh = async () => {
  const driver = createMemorySqliteDriver()
  await applySqliteSchema(driver, { now: () => NOW })
  return { driver, storage: createSqlBillingStorage(driver, clock) }
}

const record = (idemKey) => ({
  idemKey,
  kind: 'callback',
  status: 'settled',
  payload: { callbackId: idemKey, note: 'ok' },
  createdAtMs: NOW,
  updatedAtMs: NOW,
})

/** 绕过适配器直接落一行（模拟“更新版本的安装”写下的行）。 */
const insertRawRow = async (driver, { idemKey, kind = 'callback', schemaVersion }) => {
  await (
    await driver.prepare(
      'INSERT OR REPLACE INTO billing_idempotency (account_id, idem_key, kind, status, payload, created_at, updated_at, schema_version) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    )
  ).run([
    ACCOUNT,
    idemKey,
    kind,
    'settled',
    JSON.stringify({ orderId: 'ord-1', steps: [], recordedAtMs: NOW }),
    NOW,
    NOW,
    schemaVersion,
  ])
}

test('[1] 本版本行：写入后能读回（版本闸不能把正常账务读挂掉）', async () => {
  const { storage } = await fresh()
  await storage.writeIdempotency(ACCOUNT, record('callback:cb-1'))
  const read = await storage.readIdempotency(ACCOUNT, 'callback:cb-1')
  assert.notEqual(read, null, '本版本行必须能读回')
  assert.equal(read.idemKey, 'callback:cb-1')
  assert.equal(read.kind, 'callback')
  // payload 是适配器原样读回的 JSON 列：只断言“字段还在、值没被改写”，不锁死适配器内部附加键。
  assert.equal(typeof read.payload.callbackId, 'string', 'payload.callbackId 必须读回为字符串')
  assert.equal(read.payload.note, 'ok')
})

test('[2] 本版本行：按 kind 列表与补偿列表读回正常', async () => {
  const { driver, storage } = await fresh()
  await storage.writeIdempotency(ACCOUNT, record('callback:cb-2'))
  const list = await storage.listIdempotencyByKind(ACCOUNT, 'callback')
  assert.equal(list.length, 1)
  assert.equal(list[0].idemKey, 'callback:cb-2')

  await storage.writeCompensation(ACCOUNT, { orderId: 'ord-c', steps: [{ code: 'queryOrderAgain', note: '再查一次' }], recordedAtMs: NOW })
  const compensations = await storage.listCompensations(ACCOUNT)
  assert.equal(compensations.length, 1)
  assert.equal(compensations[0].orderId, 'ord-c')
  void driver
})

test('[3] 更高版本（99）：三个读路径全部失败关闭，且理由是版本过高', async () => {
  const { driver, storage } = await fresh()
  const supported = TABLE_SCHEMAS.find((entry) => entry.table === 'billing_idempotency')
  assert.notEqual(supported, undefined, 'billing_idempotency 必须在 TABLE_SCHEMAS 登记')
  assert.equal(supported.version, BILLING_IDEMPOTENCY_SCHEMA_VERSION, '包内常量与根 schema 必须同版本')

  const future = supported.version + 1
  await insertRawRow(driver, { idemKey: 'callback:future', schemaVersion: future })
  await insertRawRow(driver, { idemKey: 'compensation:ord-1', kind: 'compensation', schemaVersion: future })

  await assert.rejects(
    () => storage.readIdempotency(ACCOUNT, 'callback:future'),
    /高于本版本支持的/,
    '读到更高版本的幂等行必须失败关闭（不能按旧口径解释后重放）',
  )
  await assert.rejects(
    () => storage.listIdempotencyByKind(ACCOUNT, 'callback'),
    /高于本版本支持的/,
    '按 kind 列表读也必须失败关闭（逐行判定）',
  )
  await assert.rejects(
    () => storage.listCompensations(ACCOUNT),
    /高于本版本支持的/,
    '补偿列表同样是账务行：未知版本不得当成“还没补偿”再执行一次',
  )
})

test('[4] 负向对照：同一行裸 SQL 读得到、删行后不再拒（拒绝来自版本闸）', async () => {
  const { driver, storage } = await fresh()
  await insertRawRow(driver, { idemKey: 'callback:future', schemaVersion: 99 })

  // 数据确实在：裸查询能读回来 —— 证明 [3] 的红是新加的版本闸，而不是“行没写进去”。
  const rows = await (await driver.prepare('SELECT idem_key, schema_version FROM billing_idempotency WHERE account_id = ?')).all([ACCOUNT])
  assert.equal(rows.length, 1, '负向对照：行必须真的在库里')
  assert.equal(Number(rows[0].schema_version), 99)

  // 第二条对照：把那行删掉之后读口不再抛（返回 null）—— 证明拒绝是**按行版本**判的，
  // 不是“这个库被读两次就一律抛”之类的恒红。
  await (await driver.prepare('DELETE FROM billing_idempotency WHERE account_id = ? AND idem_key = ?')).run([
    ACCOUNT,
    'callback:future',
  ])
  assert.equal(await storage.readIdempotency(ACCOUNT, 'callback:future'), null, '行删掉后应如实返回 null')

  // 非整数版本这条只能靠代码审查守：内存驱动对 INTEGER 列做严格类型校验，
  // 先于本闸就把 0.5 挡在 bind 阶段（实测报 `bind-invalid: ... 实际 number(0.5)`），
  // 用例无法在此造出该形状；`assertRowSchemaVersion` 自身的整数校验保留在实现里。
})
