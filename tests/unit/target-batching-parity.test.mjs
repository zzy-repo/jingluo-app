// [layer: unit | 依赖: node:sqlite（内存真库）+ D 线真端口 | 耗时: <10s]
//
// D 线（批量探测）：`createSqliteTargetProbePort` 从「逐条往返」改成「按批往返」的**对拍**用例。
//
// 这次改动只允许改「怎么问」，不允许改「怎么判」。所以本文件里两份实现同时存在：
//
//   · **批量实现** = 产品代码（`bridge/sqliteTargetPorts.ts` + `bridge/sqliteBatching.ts`）；
//   · **逐条实现** = 改动前那一版的逻辑，在本文件里**逐字重写**（`逐条 existingSessions` /
//     `逐条 existingFileDigests`，含「`bytes` 读不出来再查一次 `file_objects`」那一步）。
//
// 每一组输入都必须满足 `assert.deepEqual(批量结果, 逐条结果)`，包括**失败面**：
// 空 id / 非法 id、批量查询失败、内容仓回读不一致、`bytes` 不是 BLOB —— 两边抛的类与文案都要一样。
// 只在「往返次数」上允许不同，那正是这次改动要的东西（下面用计数驱动断言）。
//
// 为什么要真库：批量的正确性有一半在 SQL 本身（`IN` 的计划、参数上限、BLOB 的类型回读），
// 替身驱动会把这三件事一起模拟掉，等于什么都没测。
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { DatabaseSync } from 'node:sqlite'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'
import { createNodeSqliteDriver } from '../helpers/node-sqlite-driver.mjs'

installTsResolve()

const T0 = 1700000000000
const SCOPE_ID = 'account-1'
const sha256Hex = (bytes) => createHash('sha256').update(bytes).digest('hex')
const utf8 = (text) => new TextEncoder().encode(text)
const checksum = { sha256: async (bytes) => sha256Hex(bytes) }

/** 另一条「看起来合法」的 64 位 hex：用来造「登记值 ≠ 现算字节摘要」的行。 */
const WRONG_SHA = 'f'.repeat(64)

let loaded
const modules = async () => {
  if (loaded !== undefined) {
    return loaded
  }
  loaded = {
    schema: await loadTsModule('packages/infrastructure/src/storage/sqlite/dbSchema.ts'),
    repository: await loadTsModule('packages/infrastructure/src/storage/sqlite/repository.ts'),
    target: await loadTsModule('packages/infrastructure/src/migration/bridge/sqliteTargetPorts.ts'),
    batching: await loadTsModule('packages/infrastructure/src/migration/bridge/sqliteBatching.ts'),
    readBack: await loadTsModule('packages/infrastructure/src/migration/bridge/readBack.ts'),
  }
  return loaded
}

/** 建一个**真 SQLite**内存库 + 真仓储（读路径就是生产那一条）。 */
const openEnv = async ({ withObjects = false } = {}) => {
  const modules_ = await modules()
  const driver = createNodeSqliteDriver(new DatabaseSync(':memory:'))
  await modules_.schema.applySqliteSchema(driver, { now: () => T0 })
  const hasher = async (bytes) => sha256Hex(bytes)
  const objects = withObjects ? createObjectStore() : undefined
  const repository = modules_.repository.createSqliteSessionRepository(driver, {
    now: () => T0,
    hasher,
    ...(objects === undefined ? {} : { objects: objects.binding }),
  })
  return { modules: modules_, driver, repository, hasher, objects }
}

/** 内容寻址仓替身：只要 `verifyObject` / `getObjectBytes`（探测端只用这两个）。 */
const createObjectStore = () => {
  const objects = new Map()
  const binding = {
    scopeId: SCOPE_ID,
    store: {
      async putObject(scopeId, source) {
        const bytes = source instanceof Uint8Array ? source : utf8(String(source.logicalPath))
        const sha256 = sha256Hex(bytes)
        objects.set(sha256, Uint8Array.from(bytes))
        return { sha256, byteLength: bytes.byteLength, created: true }
      },
      async getObjectBytes(scopeId, sha256) {
        return objects.get(sha256)
      },
      async verifyObject(scopeId, sha256, expectedBytes) {
        const bytes = objects.get(sha256)
        if (bytes === undefined) return 'missing'
        return bytes.byteLength === expectedBytes ? 'ok' : 'size-mismatch'
      },
      async sweepUnreferenced() {
        return { removed: 0, freedBytes: 0 }
      },
    },
  }
  return { objects, binding }
}

/** 计数驱动：只包 `prepare`（其余原样转发），用来数「往返了几次」。 */
const countingDriver = (driver) => {
  const statements = []
  return {
    statements,
    exec: (sql) => driver.exec(sql),
    transaction: (work) => driver.transaction(work),
    close: () => driver.close(),
    prepare: async (sql) => {
      statements.push(sql)
      return driver.prepare(sql)
    },
  }
}

/** 计数仓储：数 `loadSession` / `loadFile` 被调了几次。 */
const countingRepository = (repository) => {
  const calls = { loadSession: 0, loadFile: 0 }
  const wrapped = {
    loadSession: async (id) => {
      calls.loadSession += 1
      return repository.loadSession(id)
    },
    loadFile: async (id) => {
      calls.loadFile += 1
      return repository.loadFile(id)
    },
    loadSessionSummaries: repository.loadSessionSummaries,
  }
  return { calls, repository: wrapped }
}

const countMatching = (statements, pattern) => statements.filter((sql) => pattern.test(sql)).length
const SESSIONS_BATCH_SQL = /FROM sessions WHERE id IN \(/
const SESSIONS_SINGLE_SQL = /FROM sessions WHERE id = \?/
const FILE_BATCH_SQL = /FROM file_objects WHERE attachment_id IN \(/

// ───────────────────────── 改动前的「逐条」实现（对拍基准） ─────────────────────────

/**
 * 改动前的 `existingSessions`：**逐条** `loadSession`。
 * 这里是刻意照抄（含「读失败一律往外抛」的注释所指行为），不是复用产品代码。
 */
const legacyExistingSessions = async (repository, ids) => {
  const found = {}
  for (const id of ids) {
    if (typeof id !== 'string' || id.length === 0) {
      throw new Error(`existingSessions 收到空会话 id（${String(id)}）：拒绝用「没有这条」回答一个坏问题`)
    }
    const session = await repository.loadSession(id)
    if (session !== undefined && session !== null) {
      found[id] = session
    }
  }
  return found
}

/** 改动前 `loadDiskFileDigest` 的逐条版本（内容仓口径）。 */
const legacyLoadDiskFileDigest = (driver, options) => async (id) => {
  const row = await (await driver.prepare('SELECT storage_path, sha256, byte_length FROM file_objects WHERE attachment_id = ?')).get([id])
  if (typeof row?.storage_path !== 'string' || row.storage_path === '') return undefined
  const binding = options.objects
  if (!binding || typeof row.sha256 !== 'string' || typeof row.byte_length !== 'number' ||
      await binding.store.verifyObject(binding.scopeId, row.sha256, row.byte_length) !== 'ok') {
    throw new Error('Stored attachment failed content-store readback')
  }
  return { sha256: row.sha256, byteLength: row.byte_length }
}

/**
 * 改动前的 `existingFileDigests`：逐条，`bytes` 口径落空时**再查一次** `file_objects`。
 * 逐字照抄，包括那次多余的存在性查询（它正是这次要省掉的东西之一）。
 *
 * 返回工厂（要先 await 一次拿 `readBack`），所以调用点写 `await legacyFileDigests(options)`;
 * 拿到的才是 `(ids) => Promise<Record<string,string>>`。
 */
const legacyFileDigests = async ({ driver, repository, fileDigest, objects, checksum: checksum_ }) => {
  const readBack = (await modules()).readBack.createRepositoryReadBackPort(repository)
  const digestOf = checksum_.sha256
  return async (ids) => {
    const found = {}
    for (const id of ids) {
      if (typeof id !== 'string' || id.length === 0) {
        throw new Error(`existingFileDigests 收到空附件 id（${String(id)}）：拒绝用「没有字节」回答一个坏问题`)
      }
      if (fileDigest === 'column') {
        const row = await (await driver.prepare('SELECT sha256 FROM file_objects WHERE attachment_id = ?')).get([id])
        const sha256 = row === undefined ? undefined : row.sha256
        if (typeof sha256 === 'string' && sha256.length > 0) {
          found[id] = sha256
        }
        continue
      }
      const diskDigest = objects ? await legacyLoadDiskFileDigest(driver, { objects })(id) : undefined
      if (diskDigest) {
        found[id] = diskDigest.sha256
        continue
      }
      const bytes = await readBack.loadFileBytes(id)
      if (bytes === undefined) {
        const row = await (await driver.prepare('SELECT attachment_id FROM file_objects WHERE attachment_id = ?')).get([id])
        if (row !== undefined) {
          throw new Error(`附件 ${id} 在 file_objects 里有行，但原件字节读不出来：拒绝把「读不出」当成「没有」`)
        }
        continue
      }
      found[id] = await digestOf(bytes)
    }
    return found
  }
}

// ───────────────────────── 造数 ─────────────────────────

const saveSession = async (env, index, { withMessage = false } = {}) => {
  const id = `s-${index}`
  const messages = withMessage
    ? [{
        id: `m-${index}-1`,
        role: 'user',
        content: `第 ${index} 条会话的正文`,
        createdAt: T0 + index,
        files: [],
      }]
    : []
  await env.repository.saveSession({ id, title: `会话 ${index}`, createdAt: T0 + index, updatedAt: T0 + index + 1, messages })
  return id
}

/**
 * 直插一条 `file_objects` 行（`attachment_meta` 一起给，外键在 node:sqlite 默认开着）。
 * 走直插是因为这里要造三种**写路径不会产生**的形状：兼容窗口行（`storage_path` 空、字节在 `bytes`）、
 * 内容仓行（`storage_path` 非空）、以及损坏行（`bytes` 不是 BLOB）。
 */
const insertFileObject = async (env, { attachmentId, sha256, byteLength, bytes, storagePath = null }) => {
  await (await env.driver.prepare(
    'INSERT INTO attachment_meta (id, name, size, is_image, mime_type, server_id, schema_version, payload) VALUES (?, ?, ?, 0, ?, NULL, 1, ?)',
  )).run([attachmentId, 'f.txt', byteLength, 'text/plain', '{}'])
  await (await env.driver.prepare(
    'INSERT INTO file_objects (attachment_id, sha256, byte_length, mime_type, bytes, storage_path, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  )).run([attachmentId, sha256, byteLength, 'text/plain', bytes, storagePath, T0])
}

// ───────────────────────── 用例 ─────────────────────────

test('[1] 会话命中集合与内容：批量实现与逐条 loadSession 逐条相等（含缺失 / 重复 / 乱序）', async () => {
  const env = await openEnv()
  try {
    await saveSession(env, 0, { withMessage: true })
    await saveSession(env, 1)
    await saveSession(env, 2, { withMessage: true })

    const ids = ['s-2', 'ghost-1', 's-0', 's-0', 's-1', 'ghost-2', 's-1']
    const probe = env.modules.target.createSqliteTargetProbePort(env.driver, { repository: env.repository, tombstones: false })
    const batched = await probe.existingSessions(ids)
    const legacy = await legacyExistingSessions(env.repository, ids)
    assert.deepEqual(batched, legacy, '命中集合与内容必须逐条相等')
    assert.deepEqual(Object.keys(batched).sort(), ['s-0', 's-1', 's-2'])
    // 内容不是「摘要」而是读路径拿回来的整份对象（`merge` 拿到的就是这个）。
    assert.equal(batched['s-0'].messages.length, 1)
    assert.equal(batched['s-0'].messages[0].content, '第 0 条会话的正文')
  } finally {
    await env.driver.close()
  }
})

test('[2] 往返次数：900 个 id 从 900+ 次降到 4 次，且只有命中的才走 loadSession', async () => {
  const env = await openEnv()
  try {
    const seeded = []
    for (let index = 0; index < 600; index += 1) {
      seeded.push(await saveSession(env, index))
    }
    const ids = [...seeded, ...Array.from({ length: 300 }, (_, index) => `ghost-${index}`)]

    // 两套实现各用一条**自己的**计数链（驱动 + 建在同一条驱动上的仓储），这样「一条 SQL」才算得准。
    const batchDriver = countingDriver(env.driver)
    const batchCounter = countingRepository(
      env.modules.repository.createSqliteSessionRepository(batchDriver, { now: () => T0, hasher: async (bytes) => sha256Hex(bytes) }),
    )
    const probe = env.modules.target.createSqliteTargetProbePort(batchDriver, {
      repository: batchCounter.repository,
      tombstones: false,
    })
    const batched = await probe.existingSessions(ids)

    const legacyDriver = countingDriver(env.driver)
    const legacyCounter = countingRepository(
      env.modules.repository.createSqliteSessionRepository(legacyDriver, { now: () => T0, hasher: async (bytes) => sha256Hex(bytes) }),
    )
    const legacy = await legacyExistingSessions(legacyCounter.repository, ids)

    assert.deepEqual(batched, legacy)
    // 批量：900 个 id（去重后仍是 900）→ ceil(900 / 256) = 4 条 SQL。
    assert.equal(countMatching(batchDriver.statements, SESSIONS_BATCH_SQL), 4)
    assert.equal(countMatching(batchDriver.statements, SESSIONS_SINGLE_SQL), 600, '逐条查询只剩「命中的那 600 条」的 hydrate 首句')
    // 逐条：900 次存在性查询（含 300 个目标库根本没有的 id）。
    assert.equal(countMatching(legacyDriver.statements, SESSIONS_SINGLE_SQL), 900)
    // 两边都只对命中的 600 条做全量加载（这正是「避免 N 次全量加载」）。
    assert.equal(batchCounter.calls.loadSession, 600)
    assert.equal(legacyCounter.calls.loadSession, 900, '旧实现连缺失的 id 也真的调了一次 loadSession')
  } finally {
    await env.driver.close()
  }
})

test('[3] 空 id / 非法 id：两边都拒绝，文案一致，且批量实现不先跑查询', async () => {
  const env = await openEnv()
  try {
    const probe = env.modules.target.createSqliteTargetProbePort(env.driver, { repository: env.repository, tombstones: false })
    for (const bad of ['', 42, null, undefined]) {
      const ids = ['s-ghost', bad]
      await assert.rejects(() => probe.existingSessions(ids), (error) => {
        assert.match(error.message, /existingSessions 收到空会话 id/)
        return true
      })
      await assert.rejects(() => probe.existingFileDigests(ids), (error) => {
        assert.match(error.message, /existingFileDigests 收到空附件 id/)
        return true
      })
      // 逐条基准的文案（第一个非法 id 的那一条）。
      const legacy = await legacyExistingSessions(env.repository, ids).then(
        () => { throw new Error('unreachable') },
        (error) => error.message,
      )
      assert.match(legacy, /existingSessions 收到空会话 id/)
    }

    // 校验先于查询：一条 SQL 都不该发出去（旧实现会先把前面那些合法 id 查一遍）。
    const counting = countingDriver(env.driver)
    const guarded = env.modules.target.createSqliteTargetProbePort(counting, { repository: env.repository, tombstones: false })
    await assert.rejects(() => guarded.existingSessions(['s-ghost', '']))
    assert.deepEqual(counting.statements, [])
  } finally {
    await env.driver.close()
  }
})

test('[4] 批量查询失败 → 整批抛（不许静默跳过、不许退化成「这批都没有」）', async () => {
  const env = await openEnv()
  try {
    await saveSession(env, 0)
    const failing = {
      exec: (sql) => env.driver.exec(sql),
      transaction: (work) => env.driver.transaction(work),
      close: () => env.driver.close(),
      prepare: async (sql) => {
        if (!SESSIONS_BATCH_SQL.test(sql)) {
          return env.driver.prepare(sql)
        }
        return {
          sql,
          run: async () => ({ changes: 0, lastInsertRowId: 0 }),
          get: async () => undefined,
          all: async () => {
            throw new Error('磁盘读失败（用例注入）')
          },
        }
      },
    }
    const probe = env.modules.target.createSqliteTargetProbePort(failing, { repository: env.repository, tombstones: false })
    await assert.rejects(() => probe.existingSessions(['s-0', 'ghost']), /磁盘读失败（用例注入）/)
  } finally {
    await env.driver.close()
  }
})

test('[5] fileDigest: "column"：结果对拍 + 往返次数 300 → 2', async () => {
  const env = await openEnv()
  try {
    const bytes = utf8('column 口径的原件')
    await insertFileObject(env, { attachmentId: 'att-legacy', sha256: sha256Hex(bytes), byteLength: bytes.byteLength, bytes })
    const ids = ['att-legacy', 'att-ghost', ...Array.from({ length: 298 }, (_, index) => `att-ghost-${index}`)]

    const batchDriver = countingDriver(env.driver)
    const batchedProbe = env.modules.target.createSqliteTargetProbePort(batchDriver, {
      repository: env.repository,
      tombstones: false,
      fileDigest: 'column',
    })
    const batched = await batchedProbe.existingFileDigests(ids)

    const legacyDriver = countingDriver(env.driver)
    const legacyOf = await legacyFileDigests({
      driver: legacyDriver,
      repository: env.repository,
      fileDigest: 'column',
      objects: undefined,
      checksum,
    })
    const legacy = await legacyOf(ids)

    assert.deepEqual(batched, legacy)
    assert.deepEqual(Object.keys(batched), ['att-legacy'])
    assert.equal(batched['att-legacy'], sha256Hex(bytes))
    assert.equal(countMatching(batchDriver.statements, FILE_BATCH_SQL), 2, 'ceil(300 / 256) = 2')
    assert.equal(countMatching(legacyDriver.statements, /FROM file_objects WHERE attachment_id = \?/), 300)
  } finally {
    await env.driver.close()
  }
})

test('[6] fileDigest: "bytes"（无内容仓）：现算摘要对拍，损坏行两边都抛', async () => {
  const env = await openEnv()
  try {
    const truth = utf8('兼容窗口里的真原件')
    // 登记值是错的（WRONG_SHA）：用来证明 `bytes` 口径**真的现算**，而不是偷读 `sha256` 列。
    await insertFileObject(env, { attachmentId: 'att-bytes', sha256: WRONG_SHA, byteLength: truth.byteLength, bytes: truth })
    // 损坏行：`bytes` 列不是 BLOB（SQLite 不做严格类型，这种行真能被写出来）。
    await insertFileObject(env, { attachmentId: 'att-corrupt', sha256: WRONG_SHA, byteLength: 4, bytes: 'oops' })

    const options = { repository: env.repository, tombstones: false, checksum }
    const probe = env.modules.target.createSqliteTargetProbePort(env.driver, options)

    const ids = ['att-bytes', 'att-ghost']
    const legacyBytesOf = await legacyFileDigests({
      driver: env.driver, repository: env.repository, fileDigest: 'bytes', objects: undefined, checksum,
    })
    assert.deepEqual(await probe.existingFileDigests(ids), await legacyBytesOf(ids))
    assert.deepEqual(await probe.existingFileDigests(ids), { 'att-bytes': sha256Hex(truth) })

    // 损坏行：两边都必须抛（不是「没有」）。
    const batchedError = await probe.existingFileDigests(['att-bytes', 'att-corrupt']).then(
      () => { throw new Error('unreachable') },
      (error) => error,
    )
    const legacyError = await legacyBytesOf(['att-bytes', 'att-corrupt']).then(
      () => { throw new Error('unreachable') },
      (error) => error,
    )
    assert.equal(batchedError.name, 'StorageIntegrityError')
    assert.equal(batchedError.name, legacyError.name, '损坏行必须抛同一个类')
    assert.match(batchedError.message, /既没有 storage_path，原件也不是 BLOB/)

    // 「有 storage_path 但没绑定内容仓」也是一条必须抛的失败面（不许降级去读 bytes 占位）。
    const noBindSha = sha256Hex(truth)
    await insertFileObject(env, {
      attachmentId: 'att-store-nobind',
      sha256: noBindSha,
      byteLength: truth.byteLength,
      bytes: new Uint8Array(0),
      storagePath: `objects/${noBindSha}`,
    })
    const noBindError = await probe.existingFileDigests(['att-store-nobind']).then(
      () => { throw new Error('unreachable') },
      (error) => error,
    )
    const legacyNoBindError = await legacyBytesOf(['att-store-nobind']).then(
      () => { throw new Error('unreachable') },
      (error) => error,
    )
    assert.equal(noBindError.name, 'StorageIntegrityError')
    assert.equal(noBindError.message, legacyNoBindError.message, '同一条失败面必须逐字相同')
    assert.match(noBindError.message, /拒绝降级去读 bytes 占位/)
  } finally {
    await env.driver.close()
  }
})

test('[7] fileDigest: "bytes" + 内容仓：不搬 bytes，仓回读不一致两边都抛', async () => {
  const env = await openEnv({ withObjects: true })
  try {
    const bytes = utf8('仓里的原件')
    const sha256 = sha256Hex(bytes)
    await env.objects.binding.store.putObject(SCOPE_ID, bytes)
    await insertFileObject(env, {
      attachmentId: 'att-store',
      sha256,
      byteLength: bytes.byteLength,
      // 内容仓口径下 `bytes` 只是 0 字节占位 —— 探测不该去读它。
      bytes: new Uint8Array(0),
      storagePath: `objects/${sha256.slice(0, 2)}/${sha256}`,
    })
    // 长度登记错了：仓回读判 `size-mismatch`，两边都必须抛。
    await insertFileObject(env, {
      attachmentId: 'att-store-bad',
      sha256,
      byteLength: bytes.byteLength + 7,
      bytes: new Uint8Array(0),
      storagePath: `objects/${sha256.slice(0, 2)}/${sha256}`,
    })

    const batchDriver = countingDriver(env.driver)
    const probe = env.modules.target.createSqliteTargetProbePort(batchDriver, {
      repository: env.repository,
      objects: env.objects.binding,
      tombstones: false,
      checksum,
    })

    const ids = ['att-store', 'att-ghost']
    const legacyStoreOf = await legacyFileDigests({
      driver: env.driver, repository: env.repository, fileDigest: 'bytes', objects: env.objects.binding, checksum,
    })
    assert.deepEqual(await probe.existingFileDigests(ids), await legacyStoreOf(ids))
    assert.deepEqual(await probe.existingFileDigests(ids), { 'att-store': sha256 })
    // 内容仓口径**不读 bytes 列**：整轮只该有元数据那一条批量查询。
    assert.equal(countMatching(batchDriver.statements, /SELECT attachment_id, bytes, storage_path/), 0)

    const batchedError = await probe.existingFileDigests(['att-store-bad']).then(
      () => { throw new Error('unreachable') },
      (error) => error,
    )
    const legacyError = await legacyStoreOf(['att-store-bad']).then(
      () => { throw new Error('unreachable') },
      (error) => error,
    )
    assert.equal(batchedError.message, legacyError.message)
    assert.match(batchedError.message, /Stored attachment failed content-store readback/)
  } finally {
    await env.driver.close()
  }
})

test('[8] EXPLAIN QUERY PLAN：批量 IN 走主键索引（256 个绑参不退化）', async () => {
  const env = await openEnv()
  try {
    for (let index = 0; index < 40; index += 1) {
      await saveSession(env, index)
    }
    const size = 256
    const placeholders = Array.from({ length: size }, () => '?').join(', ')
    const params = Array.from({ length: size }, (_, index) => `s-${index}`)
    const planOf = async (sql) =>
      (await (await env.driver.prepare(`EXPLAIN QUERY PLAN ${sql}`)).all(params))
        .map((row) => String(row.detail))
        .join(' | ')

    const sessionsPlan = await planOf(`SELECT id FROM sessions WHERE id IN (${placeholders})`)
    assert.match(sessionsPlan, /USING (COVERING )?INDEX/, `sessions 的批量查询必须走索引：${sessionsPlan}`)
    assert.doesNotMatch(sessionsPlan, /^SCAN|SCAN sessions/, `不许退化成全表扫：${sessionsPlan}`)

    const entriesPlan = await planOf(
      `SELECT attachment_id, storage_path, sha256, byte_length FROM file_objects WHERE attachment_id IN (${placeholders})`,
    )
    assert.match(entriesPlan, /USING (COVERING )?INDEX/, `file_objects 的批量查询必须走索引：${entriesPlan}`)
    assert.doesNotMatch(entriesPlan, /SCAN file_objects/, `不许退化成全表扫：${entriesPlan}`)

    const bytesPlan = await planOf(
      `SELECT attachment_id, bytes, storage_path, sha256, byte_length FROM file_objects WHERE attachment_id IN (${placeholders})`,
    )
    assert.match(bytesPlan, /USING (COVERING )?INDEX/, `byte 批量查询必须走索引：${bytesPlan}`)
  } finally {
    await env.driver.close()
  }
})

test('[9] 批大小上限与分片：常量是 256，末片按实际条数绑参', async () => {
  const env = await openEnv()
  try {
    const { SQLITE_ID_BATCH_LIMIT, chunkIds, uniqueIdsOrThrow } = env.modules.batching
    assert.equal(SQLITE_ID_BATCH_LIMIT, 256)
    assert.deepEqual(chunkIds(Array.from({ length: 257 }, (_, index) => `id-${index}`)).map((batch) => batch.length), [256, 1])
    assert.deepEqual(chunkIds([]), [])
    assert.deepEqual(uniqueIdsOrThrow(['a', 'b', 'a'], () => new Error('x')), ['a', 'b'])
    assert.throws(() => uniqueIdsOrThrow(['a', ''], (id) => new Error(`bad:${String(id)}`)), /bad:/)
    assert.throws(() => chunkIds(['a'], 0), /批大小必须是正整数/)
  } finally {
    await env.driver.close()
  }
})

/**
 * 模拟「读到一半被内容仓迁移搬走」：只改写 `bytes` 那一条批量查询的结果，
 * 让它的 `storage_path` 突然非空、`bytes` 变成 0 字节占位（元数据那一趟已经给过旧结论）。
 */
const migratingDriver = (driver, { storagePath }) => ({
  exec: (sql) => driver.exec(sql),
  transaction: (work) => driver.transaction(work),
  close: () => driver.close(),
  prepare: async (sql) => {
    const statement = await driver.prepare(sql)
    if (!/SELECT attachment_id, bytes, storage_path/.test(sql)) {
      return statement
    }
    return {
      sql,
      run: (params) => statement.run(params),
      get: (params) => statement.get(params),
      async all(params) {
        const rows = await statement.all(params)
        return rows.map((row) => ({ ...row, storage_path: storagePath, bytes: new Uint8Array(0) }))
      },
    }
  },
})

test('[10] 并发窗口：元数据说「没有 storage_path」但字节那趟已被迁走 → 按旧路径结论收场', async () => {
  const bytes = utf8('读到一半被搬走的原件')
  const sha256 = sha256Hex(bytes)
  const storagePath = `objects/${sha256.slice(0, 2)}/${sha256}`

  // ① 绑定了内容仓：旧实现（`readFileObjectBytes`）此刻改读仓 → 拿到登记摘要（不是 0 字节占位的摘要）。
  const bound = await openEnv({ withObjects: true })
  try {
    await bound.objects.binding.store.putObject(SCOPE_ID, bytes)
    await insertFileObject(bound, { attachmentId: 'att-race', sha256, byteLength: bytes.byteLength, bytes })
    const probe = bound.modules.target.createSqliteTargetProbePort(migratingDriver(bound.driver, { storagePath }), {
      repository: bound.repository,
      objects: bound.objects.binding,
      tombstones: false,
      checksum,
    })
    assert.deepEqual(await probe.existingFileDigests(['att-race']), { 'att-race': sha256 })
  } finally {
    await bound.driver.close()
  }

  // ② 没绑定内容仓：旧实现抛 `StorageIntegrityError`（绝不许把占位当成「原件摘要为空」）。
  const unbound = await openEnv()
  try {
    await insertFileObject(unbound, { attachmentId: 'att-race', sha256, byteLength: bytes.byteLength, bytes })
    const probe = unbound.modules.target.createSqliteTargetProbePort(migratingDriver(unbound.driver, { storagePath }), {
      repository: unbound.repository,
      tombstones: false,
      checksum,
    })
    const error = await probe.existingFileDigests(['att-race']).then(
      () => { throw new Error('unreachable') },
      (thrown) => thrown,
    )
    assert.equal(error.name, 'StorageIntegrityError')
    assert.match(error.message, /拒绝降级去读 bytes 占位/)
  } finally {
    await unbound.driver.close()
  }
})