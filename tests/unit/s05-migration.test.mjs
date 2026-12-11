// [layer: unit | 依赖: 内存 SQL 替身 + 内存 DurableFilePort | 耗时: <10s]
//
// S05：独立文件引擎与历史附件迁移**生产闭环**。
//
// 钉住的八件事（对应验收口径 + 三条附加口径，一条都不省）：
//   ① 编排顺序：检测未迁出行 → 保护点（创建**并经校验**）→ 读旧 BLOB → 重算 SHA-256 →
//      写临时文件校验 → 发布到 CAS → 事务内提交引用+迁移记录 → 逐字节对账；
//      保护点没通过 ⇒ **一行都不迁**；清 BLOB 的阶段不在迁移里跑。
//   ② 迁移幂等：二跑 `pendingBefore = 0`、0 次对象写入、对象数不变。
//   ③ 中途失败可续跑：停在那行（`storage_path` 仍 NULL）、journal 记 failed + 最后完成行。
//   ④ 新旧字节逐字节一致（仓里那份 vs 旧 BLOB），且旧 BLOB 一个字节都没被改。
//   ⑤ 旧摘要错误但原件正确 → **以原件为准**（行里的 sha256 改成重算值）+ 不删用户文件 + 冲突落库。
//   ⑥ 摘要与原件不符 + `halt` 策略 → 记录冲突、停在可续跑点，绝不静默、绝不删文件。
//   ⑦ 大文件分块：等价 100MB 级样本（8MiB / 8KiB 块 = 1024 块）—— 摘要按块累计、
//      CAS 发布走 `copyStream` 分块、临时文件回读**不整份 readBytes**。
//   ⑧ 重复迁移不产生重复对象；磁盘不足时旧原件原样保留。
//   + 兼容窗口后的清 BLOB 需**独立审批**（缺审批 / 还有未迁行 → 整体拒绝）。
//
// 场地如实写：SQLite 侧是**内存 SQL 替身**（`memoryDriver.ts`），文件侧是内存 `DurableFilePort`。
// 真机 SQLite / 真磁盘 / 掉电持久化 / 真实 ENOSPC / 并发进程 = NOT_RUN。
// 尤其：宿主没有暴露 `fsync`，本文件里所有「已发布」只等于「原子 rename + 当前可回读」，
// **不**等于「掉电后仍在」（见 `migrateFileObjects.ts` 文件头与 `native.ts` 的 `moveFile`）。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/s05-migration.test.mjs
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const { createMemorySqliteDriver } = await loadTsModule('packages/infrastructure/src/storage/sqlite/memoryDriver.ts')
const { applySqliteSchema } = await loadTsModule('packages/infrastructure/src/storage/sqlite/dbSchema.ts')
const {
  FILE_OBJECTS_MIGRATION_STAGES,
  approveAndClearLegacyBlobs,
  migrateFileObjectsToContentStore,
  runFileObjectsMigration,
} = await loadTsModule('packages/infrastructure/src/storage/sqlite/repository.ts')
const { createContentAddressedStore } = await loadTsModule('packages/infrastructure/src/filesystem/content-store.ts')
const { FilePortError } = await loadTsModule('packages/contracts/src/files.ts')

const NOW = 1_700_000_000_123
const SCOPE = 'acct-s05'
/** 内存端口的「宿主块长」：证明 copyStream 是分块搬的（不是一次整份） */
const PORT_COPY_CHUNK = 64 * 1024

const sha256Hex = async (bytes) => createHash('sha256').update(Buffer.from(bytes)).digest('hex')
const utf8 = (text) => new TextEncoder().encode(text)
const same = (a, b) => a instanceof Uint8Array && b instanceof Uint8Array && Buffer.from(a).equals(Buffer.from(b))

/**
 * 内存版 `DurableFilePort`（带仪器）：
 *   · `copyStream` 按 `PORT_COPY_CHUNK` **分块**读源并记账（块数 + 单块最大字节）——
 *     「分块」才算被证明，而不是看返回值自我确认；
 *   · `readBytes` 记录被读过的路径：大文件那条路**不许**对 `migration-staging/*` 整份读回。
 */
const createMemoryDurablePort = () => {
  const files = new Map()
  const writes = { atomic: 0, plain: 0, bytes: 0 }
  const stream = { calls: 0, chunks: 0, maxReadBytes: 0 }
  const reads = { calls: 0, paths: [], maxBytes: 0 }

  const port = {
    async readBytes(path) {
      const value = files.get(path)
      if (value === undefined) {
        throw new FilePortError('not_found', `no such file: ${path}`)
      }
      reads.calls += 1
      reads.paths.push(path)
      reads.maxBytes = Math.max(reads.maxBytes, value.byteLength)
      return value.slice()
    },
    async writeBytes(path, bytes) {
      files.set(path, bytes.slice())
      writes.plain += 1
      writes.bytes += bytes.byteLength
    },
    async exists(path) {
      return files.has(path)
    },
    async remove(path) {
      files.delete(path)
    },
    async list(prefix = '') {
      return [...files.keys()].filter((key) => prefix === '' || key.startsWith(`${prefix}/`)).sort()
    },
    async writeAtomic(targetPath, bytes) {
      files.set(targetPath, bytes.slice())
      writes.atomic += 1
      writes.bytes += bytes.byteLength
      return {
        path: targetPath,
        byteLength: bytes.byteLength,
        sha256: createHash('sha256').update(Buffer.from(bytes)).digest('hex'),
      }
    },
    async renameAtomic(fromPath, toPath) {
      const value = files.get(fromPath)
      if (value === undefined) throw new Error(`no such file: ${fromPath}`)
      files.set(toPath, value)
      files.delete(fromPath)
    },
    /** 分块拷贝：只在这一处读源，块数可数、单块大小可断言 */
    async copyStream(fromPath, toPath, onProgress) {
      const value = files.get(fromPath)
      if (value === undefined) {
        throw new FilePortError('not_found', `no such file: ${fromPath}`)
      }
      const hasher = createHash('sha256')
      const pieces = []
      let written = 0
      for (let offset = 0; offset < value.byteLength; offset += PORT_COPY_CHUNK) {
        const piece = value.subarray(offset, Math.min(offset + PORT_COPY_CHUNK, value.byteLength))
        hasher.update(Buffer.from(piece))
        pieces.push(piece)
        written += piece.byteLength
        stream.calls += 1
        stream.chunks += 1
        stream.maxReadBytes = Math.max(stream.maxReadBytes, piece.byteLength)
        if (onProgress !== undefined) onProgress(written)
      }
      const joined = new Uint8Array(written)
      let offset = 0
      for (const piece of pieces) {
        joined.set(piece, offset)
        offset += piece.byteLength
      }
      files.set(toPath, joined)
      return { byteLength: written, sha256: hasher.digest('hex') }
    },
    async stat(path) {
      const value = files.get(path)
      return value === undefined ? null : { byteLength: value.byteLength, mtimeMs: 0 }
    },
    async availableDiskBytes() {
      return null
    },
  }

  return {
    port,
    writes,
    stream,
    reads,
    files,
    keysUnder: (prefix) => [...files.keys()].filter((key) => key.startsWith(`${prefix}/`)),
  }
}

const createStore = () => {
  const memory = createMemoryDurablePort()
  const store = createContentAddressedStore({ files: memory.port, now: () => NOW, hash: sha256Hex })
  return { memory, store }
}

/** 操作前保护点替身：`create` / `verify` 分开记账，`verify` 的结论可注入。 */
const createProtection = (options = {}) => {
  const calls = []
  return {
    calls,
    async create(request) {
      calls.push({ phase: 'create', request })
      if (options.failCreate === true) {
        throw new Error('快照目录不可写（用例注入）')
      }
      return { checkpointId: `cp-${calls.length}` }
    },
    async verify(checkpointId) {
      calls.push({ phase: 'verify', checkpointId })
      if (options.failVerify === true) {
        throw new Error('快照读回失败（用例注入）')
      }
      return options.verifyResult !== false
    },
  }
}

const makeDriver = async () => {
  const driver = createMemorySqliteDriver()
  await applySqliteSchema(driver, { now: () => NOW })
  return driver
}

/**
 * 造一条「兼容窗口内的老行」：`storage_path` 为空、原件在 `bytes` 里。
 * `sha256` / `byteLength` 可注入错值 —— 这正是「上一轮伪摘要留下的错误登记」的形态。
 */
const seedLegacy = async (driver, attachmentId, bytes, overrides = {}) => {
  const realSha = await sha256Hex(bytes)
  const recordedSha = overrides.sha256 ?? realSha
  const recordedLength = overrides.byteLength ?? bytes.byteLength
  const meta = {
    id: attachmentId,
    name: `${attachmentId}.bin`,
    mimeType: 'application/octet-stream',
    size: bytes.byteLength,
    sha256: recordedSha,
  }
  await (
    await driver.prepare(
      `INSERT OR REPLACE INTO attachment_meta (id, name, size, is_image, mime_type, server_id, schema_version, payload)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
  ).run([attachmentId, meta.name, bytes.byteLength, 0, meta.mimeType, null, 1, JSON.stringify(meta)])
  await (
    await driver.prepare(
      `INSERT OR REPLACE INTO file_objects (attachment_id, sha256, byte_length, mime_type, bytes, storage_path, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
  ).run([attachmentId, recordedSha, recordedLength, meta.mimeType, bytes, null, 1000])
  return { realSha, recordedSha, recordedLength }
}

const rowOf = async (driver, attachmentId) =>
  await (await driver.prepare('SELECT * FROM file_objects WHERE attachment_id = ?')).get([attachmentId])
const journalOf = async (driver, attemptId) =>
  await (await driver.prepare('SELECT * FROM migration_journal WHERE attempt_id = ?')).get([attemptId])
const conflictsOf = async (driver, attemptId) =>
  await (await driver.prepare('SELECT * FROM file_objects_migration_conflicts WHERE attempt_id = ? ORDER BY attachment_id ASC')).all([attemptId])

// ───────────────────────── ① 编排顺序 + 保护点闸门 ─────────────────────────

test('S05-STAGES | 单行迁移走过的阶段 == 常量顺序去掉「清 BLOB」那一步；清 BLOB 绝不在迁移里发生', async () => {
  const driver = await makeDriver()
  try {
    const bytes = utf8('阶段顺序的证据')
    await seedLegacy(driver, 'att-order', bytes)
    const { store, memory } = createStore()
    const protection = createProtection()

    const run = await runFileObjectsMigration(driver, {
      store,
      scopeId: SCOPE,
      files: memory.port,
      protection,
      chunkBytes: 4096,
      now: () => NOW,
    })

    const expected = FILE_OBJECTS_MIGRATION_STAGES.slice(0, -1)
    assert.deepEqual([...run.stages], [...expected], '走过的阶段必须逐字等于常量顺序的前 8 步')
    assert.ok(
      !run.stages.includes('clear-legacy-bytes-after-window'),
      '清 BLOB 必须留在兼容窗口之后由独立审批触发，不许混进迁移',
    )
    assert.equal(run.legacyBytesCleared, 0, '迁移本身清 0 字节 BLOB')

    // 保护点：先 create 再 verify，且都发生在读 BLOB 之前。
    assert.deepEqual(
      protection.calls.map((call) => call.phase),
      ['create', 'verify'],
      '保护点必须是「创建 → 独立校验」两步，不许 create 自证',
    )
    assert.deepEqual(run.protection, { checkpointId: 'cp-1', verified: true })
    assert.ok(
      run.stages.indexOf('protection-checkpoint') < run.stages.indexOf('read-legacy-bytes'),
      '保护点必须在读旧 BLOB 之前（先护住现场，再动手）',
    )
    assert.equal(run.staged, true, '注入了 files ⇒ 必须真的走「临时文件 + 分块回读」')
    assert.deepEqual(run.reconcile, { compared: 1, mismatched: [] })
    await driver.close()
  } finally {
    await driver.close().catch(() => undefined)
  }
})

test('S05-PROTECTION-GATE | 保护点创建失败 / 校验不过 → 一行都不迁、0 次对象写入', async () => {
  const bytesA = utf8('保护点缺失时不许动')
  for (const mode of ['failCreate', 'failVerify']) {
    const driver = await makeDriver()
    try {
      await seedLegacy(driver, 'att-guard', bytesA)
      const { store, memory } = createStore()
      const protection = createProtection({ [mode]: true })

      const error = await runFileObjectsMigration(driver, {
        store,
        scopeId: SCOPE,
        files: memory.port,
        protection,
        now: () => NOW,
      }).then(
        () => null,
        (failure) => failure,
      )
      assert.ok(error !== null, `${mode}：必须抛错，不许「没有保护点也照迁」`)
      assert.equal(
        error.code,
        mode === 'failCreate' ? 'protection-unavailable' : 'protection-unverified',
        `${mode}：失败分类必须指向保护点这一档`,
      )
      assert.equal((await rowOf(driver, 'att-guard')).storage_path, null, '保护点没过 ⇒ 这行仍是未迁状态')
      assert.ok(same((await rowOf(driver, 'att-guard')).bytes, bytesA), '保护点没过 ⇒ 旧原件一个字节都没动')
      assert.deepEqual(memory.keysUnder('objects'), [], '保护点没过 ⇒ 仓里不许出现对象')
      assert.equal(memory.writes.atomic + memory.writes.plain, 0, '保护点没过 ⇒ 0 次写入')
      assert.equal(await journalOf(driver, 'file-objects-v2-content-store'), undefined, '没通过闸门就不该开 journal')
    } finally {
      await driver.close().catch(() => undefined)
    }
  }
})

// ───────────────────────── ② 幂等 + ④ 逐字节 + ⑧ 去重 ─────────────────────────

test('S05-IDEMPOTENT | 二跑 0 写：pendingBefore=0、0 次对象写入、对象数不变', async () => {
  const driver = await makeDriver()
  try {
    await seedLegacy(driver, 'att-a', utf8('A 的原件'))
    await seedLegacy(driver, 'att-b', new Uint8Array([9, 8, 7, 6, 5]))
    const { store, memory } = createStore()
    const options = {
      store,
      scopeId: SCOPE,
      files: memory.port,
      protection: createProtection(),
      now: () => NOW,
    }

    const first = await runFileObjectsMigration(driver, options)
    assert.equal(first.pendingBefore, 2)
    assert.equal(first.migrated, 2)
    assert.equal(first.remaining, 0)
    assert.equal(first.lastCompletedStep, 'att-b', '按 attachment_id 升序，最后完成的是 att-b')
    assert.equal(memory.keysUnder('objects').length, 2)

    const before = { ...memory.writes }
    const streamBefore = { ...memory.stream }
    const second = await runFileObjectsMigration(driver, { ...options, protection: createProtection() })

    assert.equal(second.pendingBefore, 0, '二跑的待迁集合必须是空集')
    assert.equal(second.migrated, 0)
    assert.equal(second.remaining, 0)
    assert.equal(second.staged, false, '没有待迁行 ⇒ 不该再写临时文件')
    assert.deepEqual(memory.writes, before, '二跑必须 0 次写入（含 writeBytes / writeAtomic）')
    assert.deepEqual(memory.stream, streamBefore, '二跑必须 0 次流式搬字节')
    assert.equal(memory.keysUnder('objects').length, 2, '对象数不变')
    assert.match(second.note, /没有待迁的行/)
    await driver.close()
  } finally {
    await driver.close().catch(() => undefined)
  }
})

test('S05-BYTES | 新旧字节逐字节一致：仓里那份 == 旧 BLOB；旧 BLOB 一个字节都没被改', async () => {
  const driver = await makeDriver()
  try {
    const bytes = Uint8Array.from({ length: 300 }, (_, index) => (index * 37) % 256)
    const sha = await sha256Hex(bytes)
    await seedLegacy(driver, 'att-bytes', bytes)
    const { store, memory } = createStore()

    const run = await runFileObjectsMigration(driver, {
      store,
      scopeId: SCOPE,
      files: memory.port,
      protection: createProtection(),
      chunkBytes: 64,
      now: () => NOW,
    })
    assert.equal(run.migrated, 1)

    const stored = await store.getObjectBytes(SCOPE, sha)
    assert.ok(stored instanceof Uint8Array, '仓里必须按真实摘要找得到对象')
    assert.ok(same(stored, bytes), '仓里的字节必须与旧原件逐字节相同')
    assert.equal(await store.verifyObject(SCOPE, sha, bytes.byteLength), 'ok')

    const row = await rowOf(driver, 'att-bytes')
    assert.equal(typeof row.storage_path, 'string')
    assert.ok(same(row.bytes, bytes), '兼容窗口：旧 BLOB 必须原样保留（不许清、不许删）')
    assert.equal(row.byte_length, bytes.byteLength)
    assert.equal(run.digest.chunks, Math.ceil(bytes.byteLength / 64), '摘要必须按 chunkBytes 分块累计')
    assert.equal(run.digest.maxChunkBytes, 64, '单块不得超过 chunkBytes')
    await driver.close()
  } finally {
    await driver.close().catch(() => undefined)
  }
})

test('S05-DEDUP | 同内容两行 + 跑两遍：只落 1 个对象（内容寻址不产生重复）', async () => {
  const driver = await makeDriver()
  try {
    const bytes = utf8('同一份内容，两个附件 id')
    await seedLegacy(driver, 'att-dup-1', bytes)
    await seedLegacy(driver, 'att-dup-2', bytes)
    const { store, memory } = createStore()
    const options = {
      store,
      scopeId: SCOPE,
      files: memory.port,
      protection: createProtection(),
      now: () => NOW,
    }

    const run = await runFileObjectsMigration(driver, options)
    assert.equal(run.migrated, 2)
    assert.equal(run.deduplicated, 1, '第二行必须是去重命中')
    assert.equal(memory.keysUnder('objects').length, 1, '同内容只允许一个对象')

    const again = await runFileObjectsMigration(driver, { ...options, protection: createProtection() })
    assert.equal(again.migrated, 0)
    assert.equal(memory.keysUnder('objects').length, 1, '再跑一遍也不许长出第二个对象')
    assert.equal((await rowOf(driver, 'att-dup-1')).storage_path, (await rowOf(driver, 'att-dup-2')).storage_path)
    await driver.close()
  } finally {
    await driver.close().catch(() => undefined)
  }
})

// ───────────────────────── ③ 中途失败可续跑 ─────────────────────────

test('S05-RESUME | 第 2 行落盘失败 → 停在那行、journal=failed；换好仓重跑只补剩下的', async () => {
  const driver = await makeDriver()
  try {
    const bytesA = utf8('A 的原件')
    const bytesB = utf8('B 的原件（这次落盘会失败）')
    const bytesC = utf8('C 的原件')
    await seedLegacy(driver, 'att-1', bytesA)
    await seedLegacy(driver, 'att-2', bytesB)
    await seedLegacy(driver, 'att-3', bytesC)
    const { store, memory } = createStore()

    // 只让**第二次**落盘失败（按 attachment_id 升序，第 2 行就是 att-2）：
    // 这样才能验证「前面的行已迁完、后面的行没被越过」。
    let publishCalls = 0
    const failing = {
      ...store,
      putObject: async (scopeId, source) => {
        publishCalls += 1
        if (publishCalls === 2) {
          throw new FilePortError('unavailable', 'no space left on device（用例注入）')
        }
        return await store.putObject(scopeId, source)
      },
    }
    const options = {
      store,
      scopeId: SCOPE,
      files: memory.port,
      protection: createProtection(),
      now: () => NOW,
    }

    const error = await runFileObjectsMigration(driver, { ...options, store: failing }).then(
      () => null,
      (failure) => failure,
    )
    assert.match(String(error?.message), /no space left on device/, '失败的原始错误必须原样抛出（不吞）')

    assert.equal(typeof (await rowOf(driver, 'att-1')).storage_path, 'string', '失败点之前的行已迁完')
    assert.equal((await rowOf(driver, 'att-2')).storage_path, null, '失败那行必须仍是未迁状态')
    assert.equal((await rowOf(driver, 'att-3')).storage_path, null, '后面的行不许越过失败点先迁')
    assert.deepEqual(memory.keysUnder('migration-staging'), [], '临时文件不许残留（失败路径也要清）')

    const failedJournal = await journalOf(driver, 'file-objects-v2-content-store')
    assert.equal(failedJournal.phase, 'failed')
    assert.equal(failedJournal.outcome, 'failed')
    assert.match(failedJournal.failure, /no space left/)
    assert.equal(failedJournal.last_completed_step, 'att-1', 'journal 必须记下续跑锚点')

    const streamBefore = { ...memory.stream }
    const resumed = await runFileObjectsMigration(driver, options)
    assert.equal(resumed.pendingBefore, 2, '续跑只看到剩下 2 行')
    assert.equal(resumed.migrated, 2)
    assert.equal(resumed.remaining, 0)
    assert.equal(resumed.lastCompletedStep, 'att-3')
    assert.equal(memory.keysUnder('objects').length, 3)
    assert.ok(memory.stream.calls - streamBefore.calls > 0, '续跑必须真的搬剩下 2 行的字节')
    assert.equal((await journalOf(driver, 'file-objects-v2-content-store')).phase, 'committed')
    await driver.close()
  } finally {
    await driver.close().catch(() => undefined)
  }
})

// ───────────────────────── ⑤⑥ 不信任旧摘要列 ─────────────────────────

test('S05-DIGEST-ADOPT | 旧摘要错误但原件正确 → 以原件为准、冲突落库、不删用户文件', async () => {
  const driver = await makeDriver()
  try {
    const bytes = utf8('原件是对的，登记的那列是上一轮伪摘要')
    const wrongSha = 'f'.repeat(64)
    const { realSha } = await seedLegacy(driver, 'att-wrong-digest', bytes, { sha256: wrongSha })
    const { store, memory } = createStore()

    const run = await runFileObjectsMigration(driver, {
      store,
      scopeId: SCOPE,
      files: memory.port,
      protection: createProtection(),
      now: () => NOW,
    })

    assert.equal(run.migrated, 1, '原件正确就必须迁得过去（不许因为旧列错了就卡死整批）')
    const row = await rowOf(driver, 'att-wrong-digest')
    assert.equal(row.sha256, realSha, '登记列必须被改写为**重算出来的**真实摘要')
    assert.equal(typeof row.storage_path, 'string')
    assert.ok(same(row.bytes, bytes), '不删用户文件：旧 BLOB 原样保留')

    assert.equal(run.conflicts.length, 1)
    assert.equal(run.conflicts[0].kind, 'digest-mismatch')
    assert.equal(run.conflicts[0].recordedSha256, wrongSha)
    assert.equal(run.conflicts[0].actualSha256, realSha)
    assert.equal(run.conflicts[0].resolution, 'adopted-original')

    const persisted = await conflictsOf(driver, 'file-objects-v2-content-store')
    assert.equal(persisted.length, 1, '冲突必须落库（不静默）')
    assert.equal(persisted[0].kind, 'digest-mismatch')
    assert.equal(persisted[0].actual_sha256, realSha)

    const stored = await store.getObjectBytes(SCOPE, realSha)
    assert.ok(same(stored, bytes), '仓里那份就是真实原件')
    await driver.close()
  } finally {
    await driver.close().catch(() => undefined)
  }
})

test('S05-CONFLICT-HALT | 摘要与原件不符 + halt 策略 → 记录冲突、停在可续跑点、不静默不删文件', async () => {
  const driver = await makeDriver()
  try {
    const bytes = utf8('摘要对不上的原件')
    const wrongSha = 'b'.repeat(64)
    const { realSha } = await seedLegacy(driver, 'att-halt', bytes, { sha256: wrongSha })
    const { store, memory } = createStore()

    const error = await runFileObjectsMigration(driver, {
      store,
      scopeId: SCOPE,
      files: memory.port,
      protection: createProtection(),
      digestPolicy: 'halt',
      now: () => NOW,
    }).then(
      () => null,
      (failure) => failure,
    )
    assert.equal(error?.code, 'digest-conflict', 'halt 策略必须以明确分类停下（不是静默跳过）')

    const row = await rowOf(driver, 'att-halt')
    assert.equal(row.storage_path, null, '停在可续跑点：这行仍是未迁状态')
    assert.equal(row.sha256, wrongSha, 'halt 不改登记列（留给下一轮决定）')
    assert.ok(same(row.bytes, bytes), '不删用户文件：旧 BLOB 一个字节都没动')

    const persisted = await conflictsOf(driver, 'file-objects-v2-content-store')
    assert.equal(persisted.length, 1)
    assert.equal(persisted[0].resolution, 'halted', '冲突必须记下「为什么停下」')
    assert.equal(persisted[0].recorded_sha256, wrongSha)

    // 换 adopt 策略续跑：同一行以原件为准迁完，冲突记录被就地覆写（不追加流水）。
    const resumed = await runFileObjectsMigration(driver, {
      store,
      scopeId: SCOPE,
      files: memory.port,
      protection: createProtection(),
      digestPolicy: 'adopt-original',
      now: () => NOW,
    })
    assert.equal(resumed.migrated, 1)
    assert.equal((await rowOf(driver, 'att-halt')).sha256, realSha)
    const after = await conflictsOf(driver, 'file-objects-v2-content-store')
    assert.equal(after.length, 1, '同 attempt + 同行 + 同类型 = 就地覆写')
    assert.equal(after[0].resolution, 'adopted-original')
    await driver.close()
  } finally {
    await driver.close().catch(() => undefined)
  }
})

test('S05-LENGTH-CONFLICT | byte_length 与 BLOB 实长不符 → 单项冲突 + 以原件为准，原件不动', async () => {
  const driver = await makeDriver()
  try {
    const bytes = utf8('实长与登记长度不符')
    const { realSha } = await seedLegacy(driver, 'att-len', bytes, { byteLength: bytes.byteLength + 999 })
    const { store, memory } = createStore()

    const run = await runFileObjectsMigration(driver, {
      store,
      scopeId: SCOPE,
      files: memory.port,
      protection: createProtection(),
      now: () => NOW,
    })
    assert.equal(run.migrated, 1)
    assert.equal(run.conflicts.length, 1)
    assert.equal(run.conflicts[0].kind, 'length-mismatch')
    assert.equal(run.conflicts[0].recordedByteLength, bytes.byteLength + 999)
    assert.equal(run.conflicts[0].actualByteLength, bytes.byteLength)

    const row = await rowOf(driver, 'att-len')
    assert.equal(row.byte_length, bytes.byteLength, '登记长度被改写成真实长度')
    assert.equal(row.sha256, realSha)
    assert.ok(same(row.bytes, bytes))
    await driver.close()
  } finally {
    await driver.close().catch(() => undefined)
  }
})

// ───────────────────────── ⑦ 大文件分块 ─────────────────────────

test('S05-CHUNKED | 100MB 级样本（等价 8MiB/8KiB = 1024 块）全程分块，不对临时文件整份 readBytes', async () => {
  const driver = await makeDriver()
  try {
    // 等价模拟：8MiB 源 + 8KiB 块 = 1024 块，块数与 100MB/100KB 同一量级，
    // 且断言口径（块数、单块上限、readBytes 命中路径）与文件绝对大小无关。
    const totalBytes = 8 * 1024 * 1024
    const chunkBytes = 8 * 1024
    const bytes = new Uint8Array(totalBytes)
    for (let index = 0; index < totalBytes; index += 1) {
      bytes[index] = (index * 31 + 7) % 251
    }
    const sha = await sha256Hex(bytes)
    await seedLegacy(driver, 'att-large', bytes)
    const { store, memory } = createStore()

    const run = await runFileObjectsMigration(driver, {
      store,
      scopeId: SCOPE,
      files: memory.port,
      protection: createProtection(),
      chunkBytes,
      now: () => NOW,
    })

    assert.equal(run.migrated, 1)
    assert.equal(run.staged, true)
    assert.equal(run.digest.chunks, totalBytes / chunkBytes, '摘要必须按 1024 块累计（分块，不是整份一次）')
    assert.ok(run.digest.maxChunkBytes <= chunkBytes, '摘要单块不得超过 chunkBytes（峰值内存 = 一个块）')

    // CAS 发布真的走了 copyStream（把 staging 的字节分块搬进去），而不是 readBytes + writeAtomic。
    assert.ok(memory.stream.calls >= totalBytes / PORT_COPY_CHUNK, 'copyStream 必须真的被调用并分块搬字节')
    assert.ok(memory.stream.maxReadBytes <= PORT_COPY_CHUNK, '流式搬字节的单次读取不得超过宿主块长')

    // 临时文件的回读校验必须走 copyStream：readBytes 不许命中 migration-staging/*
    assert.deepEqual(
      memory.reads.paths.filter((path) => path.startsWith('migration-staging/')),
      [],
      '临时文件不许被整份 readBytes（那等于把大文件再搬进内存一次）',
    )
    assert.deepEqual(memory.keysUnder('migration-staging'), [], '临时文件必须清干净')
    assert.deepEqual(memory.keysUnder('migration-scratch'), [], '回读用的 scratch 也必须清干净')

    const stored = await store.getObjectBytes(SCOPE, sha)
    assert.ok(same(stored, bytes), '大文件迁完必须逐字节相同')
    await driver.close()
  } finally {
    await driver.close().catch(() => undefined)
  }
})

// ───────────────────────── ⑧ 磁盘不足保留旧原件 ─────────────────────────

test('S05-NOSPACE | 落盘磁盘不足 → 旧原件原样保留、行仍可续跑、临时文件清干净', async () => {
  const driver = await makeDriver()
  try {
    const bytes = utf8('空间不足时这份原件必须原地不动')
    const sha = await sha256Hex(bytes)
    await seedLegacy(driver, 'att-nospace', bytes)
    const real = createStore()

    const noSpace = {
      ...real.store,
      putObject: async () => {
        throw new FilePortError('unavailable', 'no space left on device')
      },
    }

    const error = await runFileObjectsMigration(driver, {
      store: noSpace,
      scopeId: SCOPE,
      files: real.memory.port,
      protection: createProtection(),
      now: () => NOW,
    }).then(
      () => null,
      (failure) => failure,
    )
    assert.match(String(error?.message), /no space left/)

    const row = await rowOf(driver, 'att-nospace')
    assert.equal(row.storage_path, null, '磁盘不足 ⇒ 不许把引用写进主库')
    assert.ok(same(row.bytes, bytes), '磁盘不足 ⇒ 旧原件必须原样保留（这是用户唯一的副本）')
    assert.equal(row.sha256, sha, '磁盘不足 ⇒ 登记列也不动')
    assert.deepEqual(real.memory.keysUnder('objects'), [], '仓里没有对象（发布失败）')
    assert.deepEqual(real.memory.keysUnder('migration-staging'), [], '临时文件必须被清掉')
    assert.match((await journalOf(driver, 'file-objects-v2-content-store')).failure, /no space left/)
    await driver.close()
  } finally {
    await driver.close().catch(() => undefined)
  }
})

// ───────────────────────── 兼容窗口后的清 BLOB（独立审批） ─────────────────────────

test('S05-CLEAR-GATE | 清 BLOB 必须独立审批：缺审批 / 还有未迁行 → 一个字节都不清', async () => {
  const driver = await makeDriver()
  try {
    const bytes = utf8('清 BLOB 需要独立审批')
    const sha = await sha256Hex(bytes)
    await seedLegacy(driver, 'att-clear', bytes)
    await seedLegacy(driver, 'att-pending', utf8('还有一行没迁'))
    const { store, memory } = createStore()

    // 还没迁的行存在 → 即使审批齐全也必须整体拒绝（那些行的 bytes 是唯一副本）
    const goodApproval = {
      approvedBy: 'release-manager',
      approvedAt: NOW,
      compatibilityWindowClosed: true,
      noLegacyReaderRemains: true,
    }
    const blocked = await approveAndClearLegacyBlobs(driver, {
      approval: goodApproval,
      store,
      scopeId: SCOPE,
      now: () => NOW,
    }).then(
      () => null,
      (failure) => failure,
    )
    assert.equal(blocked?.code, 'clear-precondition-failed')
    assert.ok(same((await rowOf(driver, 'att-clear')).bytes, bytes), '拒绝时一个字节都不许清')

    // 缺审批 → 直接拒绝
    const noApproval = await approveAndClearLegacyBlobs(driver, {
      approval: { ...goodApproval, approvedBy: '' },
      store,
      scopeId: SCOPE,
      now: () => NOW,
    }).then(
      () => null,
      (failure) => failure,
    )
    assert.equal(noApproval?.code, 'clear-not-approved')

    // 窗口没关 → 拒绝
    const windowOpen = await approveAndClearLegacyBlobs(driver, {
      approval: { ...goodApproval, compatibilityWindowClosed: false },
      store,
      scopeId: SCOPE,
      now: () => NOW,
    }).then(
      () => null,
      (failure) => failure,
    )
    assert.equal(windowOpen?.code, 'clear-not-approved')

    // 全量迁完 + 审批齐全 → 才允许清；清完读路径仍能从仓里读回逐字节相同的内容
    await runFileObjectsMigration(driver, {
      store,
      scopeId: SCOPE,
      files: memory.port,
      protection: createProtection(),
      now: () => NOW,
    })
    const cleared = await approveAndClearLegacyBlobs(driver, {
      approval: goodApproval,
      store,
      scopeId: SCOPE,
      now: () => NOW,
    })
    assert.equal(cleared.cleared, 2)
    assert.ok(cleared.freedBytes > 0)
    assert.equal((await rowOf(driver, 'att-clear')).bytes.byteLength, 0, 'BLOB 内容被清成 0 字节占位（列还在）')
    assert.equal(await store.verifyObject(SCOPE, sha, bytes.byteLength), 'ok', '清 BLOB 前后对象必须仍然在')
    assert.ok(same(await store.getObjectBytes(SCOPE, sha), bytes))
    await driver.close()
  } finally {
    await driver.close().catch(() => undefined)
  }
})

// ───────────────────────── 兼容层仍然接线到同一份编排 ─────────────────────────

test('S05-FACADE | 兼容层 migrateFileObjectsToContentStore 走同一份编排（冲突/对账同样生效）', async () => {
  const driver = await makeDriver()
  try {
    const bytes = utf8('兼容层也要吃到新阶段')
    const wrongSha = 'c'.repeat(64)
    const { realSha } = await seedLegacy(driver, 'att-facade', bytes, { sha256: wrongSha })
    const { store, memory } = createStore()

    const first = await migrateFileObjectsToContentStore(driver, { store, scopeId: SCOPE, now: () => NOW })
    assert.equal(first.pendingBefore, 1)
    assert.equal(first.migrated, 1)
    assert.equal(first.remaining, 0)
    assert.match(first.note, /保护点|冲突/, 'note 必须如实说明保护点缺口与冲突情况')
    assert.equal((await rowOf(driver, 'att-facade')).sha256, realSha, '兼容层同样「以原件为准」')
    assert.equal((await conflictsOf(driver, first.attemptId)).length, 1, '兼容层同样记录冲突')

    const before = { ...memory.writes }
    const second = await migrateFileObjectsToContentStore(driver, { store, scopeId: SCOPE, now: () => NOW })
    assert.equal(second.pendingBefore, 0)
    assert.deepEqual(memory.writes, before, '兼容层二跑也必须 0 写')
    await driver.close()
  } finally {
    await driver.close().catch(() => undefined)
  }
})
