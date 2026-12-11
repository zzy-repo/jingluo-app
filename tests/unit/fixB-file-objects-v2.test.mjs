// [layer: unit | 依赖: 内存 SQL 替身 + 内存 DurableFilePort | 耗时: <5s]
//
// P0-02：附件原件从主库 BLOB 迁到**内容寻址仓**（`file_objects` schema v2）。
//
// 钉住的六件事（对应验收口径，一条都不省）：
//   ① schema v2：`file_objects.version = 2`、新增 `storage_path`、**`bytes` 列仍在**（兼容窗口），
//      加列是「先查再补」的幂等动作（有列时下发 0 条 ALTER）；
//   ② 迁出流程：读 `bytes` → 仓 `putObject` → 回读 `verifyObject` → 才写 `storage_path`；
//      迁完读出的字节与原文**逐字节相同**；跑第二次不重复迁（幂等，且不再写对象字节）；
//   ③ 中途失败可续跑：任一行失败就停在那行（`storage_path` 仍为 NULL）、journal 记 failed +
//      最后完成行；换一个好仓重跑即迁完剩余，且不会产生重复对象；
//   ④ `storage_path` 为空的老行仍能读（兼容窗口），且新老两条读路径都标注来源；
//   ⑤ 内容寻址仓的三处校验加强：发布后回读重算哈希、**去重命中也要重算**、校验失败删掉目标；
//   ⑥ 附件仓储（`attachmentRepository`）走同一套仓储方法，不再自己碰 `bytes` 列。
//
// 场地如实写：SQLite 侧是**内存 SQL 替身**（`memoryDriver.ts`，不支持 `PRAGMA table_info` / `ALTER`），
// 文件侧是内存 `DurableFilePort`。真机 SQLite / 真磁盘 / 掉电 / 磁盘满 / 并发进程 = NOT_RUN。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/fixB-file-objects-v2.test.mjs
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'
import { createMemoryDurablePort } from '../helpers/memory-durable-port.mjs'

installTsResolve()

const { createMemorySqliteDriver } = await loadTsModule('packages/infrastructure/src/storage/sqlite/memoryDriver.ts')
const schemaModule = await loadTsModule('packages/infrastructure/src/storage/sqlite/dbSchema.ts')
const repositoryModule = await loadTsModule('packages/infrastructure/src/storage/sqlite/repository.ts')
const attachmentsModule = await loadTsModule('src/infrastructure/attachments/attachmentRepository.ts')
const { createContentAddressedStore } = await loadTsModule('packages/infrastructure/src/filesystem/content-store.ts')
const { FilePortError } = await loadTsModule('packages/contracts/src/files.ts')

const { applySqliteSchema, planFileObjectsStoragePathColumn, tableSchemaVersion, TABLE_SCHEMAS } = schemaModule
const { createSqliteSessionRepository, migrateFileObjectsToContentStore, FILE_OBJECTS_MIGRATION_ATTEMPT } =
  repositoryModule
const { createSqliteAttachmentRepository } = attachmentsModule

const NOW = 1_700_000_000_123
const SCOPE = 'acct-1'

const sha256Hex = async (bytes) => createHash('sha256').update(Buffer.from(bytes)).digest('hex')
const utf8 = (text) => new TextEncoder().encode(text)
const same = (a, b) => a instanceof Uint8Array && b instanceof Uint8Array && Buffer.from(a).equals(Buffer.from(b))
const bytesOf = (...values) => Uint8Array.from(values)

const createStore = () => {
  const memory = createMemoryDurablePort()
  const store = createContentAddressedStore({ files: memory.port, now: () => NOW, hash: sha256Hex })
  return { memory, store }
}

/** 一份干净的库（可选：绑内容寻址仓）。返回的 `binding` 同时也是「老路径 = undefined」的开关。 */
const makeChain = async ({ bindStore = false } = {}) => {
  const driver = createMemorySqliteDriver()
  await applySqliteSchema(driver, { now: () => NOW })
  const { memory, store } = createStore()
  const binding = bindStore ? { store, scopeId: SCOPE } : undefined
  const repo = createSqliteSessionRepository(driver, { hasher: sha256Hex, now: () => NOW, objects: binding })
  const attachments = createSqliteAttachmentRepository(driver, {
    now: () => NOW,
    objects: binding,
    hasher: sha256Hex,
  })
  return { driver, memory, store, binding, repo, attachments }
}

const fileOf = (id, name, size) => ({ id, serverId: '', name, size, isImage: false, mimeType: 'text/plain' })

const sessionWith = (sessionId, file) => ({
  id: sessionId,
  title: sessionId,
  createdAt: 1000,
  updatedAt: 1000,
  pinned: false,
  messages: [{ id: `${sessionId}-m1`, role: 'user', content: 'hi', createdAt: 1000, files: [file] }],
})

/** 一条会话 + 一份原件（走仓储的写路径）。 */
const saveOriginal = async (chain, attachmentId, sessionId, bytes) => {
  const sha = await sha256Hex(bytes)
  await chain.repo.saveSession(sessionWith(sessionId, fileOf(attachmentId, `${attachmentId}.bin`, bytes.byteLength)), [
    { id: attachmentId, blob: new Blob([bytes], { type: 'text/plain' }) },
  ])
  return sha
}

const fileObjectRow = async (driver, attachmentId) =>
  await (await driver.prepare('SELECT * FROM file_objects WHERE attachment_id = ?')).get([attachmentId])

const journalRow = async (driver, attemptId) =>
  await (await driver.prepare('SELECT * FROM migration_journal WHERE attempt_id = ?')).get([attemptId])

// ───────────────────────── ① schema v2 ─────────────────────────

test('SCHEMA-V2 | file_objects=2、新增 storage_path、bytes 列仍在；加列是「先查再补」的幂等动作', async () => {
  assert.equal(tableSchemaVersion('file_objects'), 2, 'v2 必须把 file_objects 的版本登记为 2')
  const entry = TABLE_SCHEMAS.find((candidate) => candidate.table === 'file_objects')
  assert.equal(entry.version, 2)

  // 纯规划（幂等的机器证据）：缺列 → 一条 ALTER；有列（含大小写变体）→ 0 条。
  const legacyColumns = ['attachment_id', 'sha256', 'byte_length', 'mime_type', 'bytes', 'created_at']
  const plan = planFileObjectsStoragePathColumn(legacyColumns)
  assert.deepEqual(plan.missing, ['storage_path'])
  assert.deepEqual(plan.statements, ['ALTER TABLE file_objects ADD COLUMN storage_path TEXT NULL'])
  assert.deepEqual(planFileObjectsStoragePathColumn([...legacyColumns, 'storage_path']).statements, [])
  assert.deepEqual(planFileObjectsStoragePathColumn([...legacyColumns, 'Storage_Path']).statements, [])
  // `bytes` 不在「要加的列」里，也不在「要删的列」里 —— 窗口期内它必须原样留着。
  assert.ok(!plan.missing.includes('bytes'))

  const driver = createMemorySqliteDriver()
  try {
    const first = await applySqliteSchema(driver, { now: () => NOW })
    const columns = driver.engine.columnNames('file_objects')
    assert.ok(columns.includes('storage_path'), '新建库必须有 storage_path 列（DDL 里带）')
    assert.ok(columns.includes('bytes'), 'v2 必须保留 bytes 列（兼容窗口：Phase 7 才清）')
    // 内存替身只支持 `PRAGMA foreign_keys`：内省不了就不许假装迁移过，也不许抛。
    assert.equal(first.fileObjects.introspected, false)
    assert.match(first.fileObjects.note, /无法内省|没有回读/)
    const second = await applySqliteSchema(driver, { now: () => NOW })
    assert.equal(second.fileObjects.introspected, false)
    assert.equal(
      columns.filter((column) => column === 'storage_path').length,
      1,
      '连跑两次也必须只有一列 storage_path',
    )
  } finally {
    await driver.close()
  }
})

// ───────────────────────── ② 读写分流（新老两条路径） ─────────────────────────

test('LEGACY | 未绑仓 = 老路径：bytes 有真字节、storage_path 为空；绑仓读同一行仍回退 bytes 并标注来源', async () => {
  const legacy = await makeChain()
  const bytes = utf8('legacy original bytes')
  const sha = await saveOriginal(legacy, 'att-legacy', 's-legacy', bytes)

  const row = await fileObjectRow(legacy.driver, 'att-legacy')
  assert.equal(row.storage_path, null, '老路径不写 storage_path（窗口期内它就是 NULL）')
  assert.ok(same(row.bytes, bytes), '老路径的 bytes 必须是真字节')
  assert.equal(row.sha256, sha)
  assert.equal(row.byte_length, bytes.byteLength)

  const blob = await legacy.repo.loadFile('att-legacy')
  assert.equal(blob.originalSource, 'legacy-bytes', '返回值必须标注来源')
  assert.deepEqual([...new Uint8Array(await blob.arrayBuffer())], [...bytes])

  // 换一个**绑了仓**的仓储读同一条「storage_path 为空」的老行：仍走 bytes（兼容窗口）。
  const { store } = createStore()
  const rebound = createSqliteSessionRepository(legacy.driver, {
    hasher: sha256Hex,
    now: () => NOW,
    objects: { store, scopeId: SCOPE },
  })
  const compatBlob = await rebound.loadFile('att-legacy')
  assert.equal(compatBlob.originalSource, 'legacy-bytes')
  assert.deepEqual([...new Uint8Array(await compatBlob.arrayBuffer())], [...bytes])
  await legacy.driver.close()
})

test('NEW | 绑仓：行里只有 storage_path + sha256 + byte_length，bytes 是 0 字节占位；读回逐字节相同', async () => {
  const chain = await makeChain({ bindStore: true })
  const bytes = bytesOf(0, 1, 2, 250, 251, 252)
  const sha = await saveOriginal(chain, 'att-new', 's-new', bytes)

  const row = await fileObjectRow(chain.driver, 'att-new')
  assert.equal(typeof row.storage_path, 'string')
  assert.match(row.storage_path, /^objects\//)
  assert.equal(row.sha256, sha)
  assert.equal(row.byte_length, bytes.byteLength)
  assert.equal(row.bytes.byteLength, 0, '新行的 bytes 只能是 0 字节占位（列还在，内容不重复存）')
  assert.equal(await chain.store.verifyObject(SCOPE, sha, bytes.byteLength), 'ok')

  const blob = await chain.repo.loadFile('att-new')
  assert.equal(blob.originalSource, 'content-store')
  assert.deepEqual([...new Uint8Array(await blob.arrayBuffer())], [...bytes], '读出的字节必须与原文逐字节相同')
  await chain.driver.close()
})

test('NO-FALLBACK | 已迁到仓的行，用未绑仓的仓储读 → 抛错（不许拿 0 字节占位顶替）', async () => {
  const chain = await makeChain({ bindStore: true })
  const bytes = utf8('must not fall back')
  await saveOriginal(chain, 'att-bound', 's-bound', bytes)

  const unbound = createSqliteSessionRepository(chain.driver, { hasher: sha256Hex, now: () => NOW })
  await assert.rejects(() => unbound.loadFile('att-bound'), /没有绑定 ContentAddressedStorePort/)
  await chain.driver.close()
})

// ───────────────────────── ③ 迁出流程：逐字节 + 幂等 ─────────────────────────

test('MIGRATE | 迁出后逐字节相同；第二次跑 0 行、0 次对象写入（幂等）；bytes 列一个字节都没动', async () => {
  const legacy = await makeChain()
  const bytesA = utf8('附件 A 的原件')
  const bytesB = bytesOf(9, 8, 7, 6, 5, 4, 3, 2, 1, 0)
  await saveOriginal(legacy, 'att-a', 's-a', bytesA)
  await saveOriginal(legacy, 'att-b', 's-b', bytesB)

  const { memory, store } = createStore()
  const options = { store, scopeId: SCOPE, hasher: sha256Hex, now: () => NOW }
  const first = await migrateFileObjectsToContentStore(legacy.driver, options)

  assert.equal(first.attemptId, FILE_OBJECTS_MIGRATION_ATTEMPT)
  assert.equal(first.pendingBefore, 2)
  assert.equal(first.migrated, 2)
  assert.equal(first.remaining, 0)
  assert.equal(first.lastCompletedStep, 'att-b', '按 attachment_id 升序，最后完成的是 att-b')
  assert.equal(memory.keysUnder('objects').length, 2, '两份原件 = 两个对象')

  // journal：一条记录、结论 committed/succeeded、版本区间 1 → 2。
  const journal = await journalRow(legacy.driver, first.attemptId)
  assert.equal(journal.phase, 'committed')
  assert.equal(journal.outcome, 'succeeded')
  assert.equal(journal.from_version, 1)
  assert.equal(journal.to_version, 2)
  assert.equal(journal.failure, null)
  assert.equal(journal.last_completed_step, 'att-b')

  // 切引用后的读：字节逐字节相同，来源是仓。
  const bound = createSqliteSessionRepository(legacy.driver, {
    hasher: sha256Hex,
    now: () => NOW,
    objects: { store, scopeId: SCOPE },
  })
  for (const [id, expected] of [
    ['att-a', bytesA],
    ['att-b', bytesB],
  ]) {
    const blob = await bound.loadFile(id)
    assert.equal(blob.originalSource, 'content-store', `${id} 迁完后必须从仓读`)
    assert.deepEqual([...new Uint8Array(await blob.arrayBuffer())], [...expected], `${id} 的字节必须逐字节相同`)
  }

  // 幂等：第二次跑，待迁 0 行、不写任何对象字节，journal 仍然收敛到 committed/succeeded。
  const atomicBefore = memory.writes.atomic
  const second = await migrateFileObjectsToContentStore(legacy.driver, options)
  assert.equal(second.pendingBefore, 0)
  assert.equal(second.migrated, 0)
  assert.equal(second.remaining, 0)
  assert.equal(memory.writes.atomic, atomicBefore, '第二次不许再写对象字节')
  assert.equal(memory.keysUnder('objects').length, 2, '对象数不变（不去重出第二份）')
  assert.match(second.note, /没有待迁的行/)
  assert.equal((await journalRow(legacy.driver, second.attemptId)).outcome, 'succeeded')

  // 兼容窗口：老列一个字节都没被清掉。
  for (const [id, expected] of [
    ['att-a', bytesA],
    ['att-b', bytesB],
  ]) {
    const row = await fileObjectRow(legacy.driver, id)
    assert.equal(typeof row.storage_path, 'string')
    assert.ok(same(row.bytes, expected), `${id} 的 bytes 必须原样保留（窗口期内不许清）`)
  }
  await legacy.driver.close()
})

// ───────────────────────── ④ 中途失败可续跑 ─────────────────────────

test('RESUME | 第 2 行落盘失败 → 停在那行（前 1 行已迁）、journal=failed；换好仓重跑迁完剩余', async () => {
  const legacy = await makeChain()
  const bytesA = utf8('A 的原件')
  const bytesB = utf8('B 的原件（这次落盘会失败）')
  const bytesC = utf8('C 的原件')
  const shaB = await sha256Hex(bytesB)
  await saveOriginal(legacy, 'att-1', 's-1', bytesA)
  await saveOriginal(legacy, 'att-2', 's-2', bytesB)
  await saveOriginal(legacy, 'att-3', 's-3', bytesC)

  const { memory, store } = createStore()
  // 只让 B 的落盘失败：其它行照常，才能验证「前面的行已迁完、后面的行没被碰」。
  const failing = {
    ...store,
    putObject: async (scopeId, source) => {
      if (source instanceof Uint8Array && (await sha256Hex(source)) === shaB) {
        throw new Error('磁盘满了（用例注入）')
      }
      return await store.putObject(scopeId, source)
    },
  }

  const options = { store, scopeId: SCOPE, hasher: sha256Hex, now: () => NOW }
  const error = await migrateFileObjectsToContentStore(legacy.driver, { ...options, store: failing }).catch(
    (failure) => failure,
  )
  assert.match(String(error?.message), /磁盘满了/, '失败的原始错误必须原样抛出（不吞）')

  // 停在哪：att-1 已迁完；att-2/att-3 仍是 NULL（不半迁）。
  assert.equal(typeof (await fileObjectRow(legacy.driver, 'att-1')).storage_path, 'string')
  assert.equal((await fileObjectRow(legacy.driver, 'att-2')).storage_path, null, '失败的那行必须仍是未迁状态')
  assert.equal((await fileObjectRow(legacy.driver, 'att-3')).storage_path, null, '后面的行不许越过失败点先迁')

  const failedJournal = await journalRow(legacy.driver, FILE_OBJECTS_MIGRATION_ATTEMPT)
  assert.equal(failedJournal.phase, 'failed')
  assert.equal(failedJournal.outcome, 'failed')
  assert.match(failedJournal.failure, /磁盘满了/)
  assert.equal(failedJournal.last_completed_step, 'att-1', 'journal 必须记下「最后完成行」= 续跑锚点')

  // 续跑：换成好仓，从 att-2 接着迁，不重做 att-1。
  const atomicBefore = memory.writes.atomic
  const resumed = await migrateFileObjectsToContentStore(legacy.driver, options)
  assert.equal(resumed.pendingBefore, 2, '续跑只看到剩下 2 行（att-1 不再出现在待迁集合里）')
  assert.equal(resumed.migrated, 2)
  assert.equal(resumed.remaining, 0)
  assert.equal(resumed.lastCompletedStep, 'att-3')
  assert.equal(memory.writes.atomic - atomicBefore, 2, '续跑只写剩下 2 个对象（不重写 att-1）')
  assert.equal(memory.keysUnder('objects').length, 3)

  const resumedJournal = await journalRow(legacy.driver, FILE_OBJECTS_MIGRATION_ATTEMPT)
  assert.equal(resumedJournal.phase, 'committed')
  assert.equal(resumedJournal.outcome, 'succeeded')
  assert.equal(resumedJournal.failure, null)

  // 续跑完成后三行都能逐字节读回。
  const bound = createSqliteSessionRepository(legacy.driver, {
    hasher: sha256Hex,
    now: () => NOW,
    objects: { store, scopeId: SCOPE },
  })
  for (const [id, expected] of [
    ['att-1', bytesA],
    ['att-2', bytesB],
    ['att-3', bytesC],
  ]) {
    const blob = await bound.loadFile(id)
    assert.deepEqual([...new Uint8Array(await blob.arrayBuffer())], [...expected], `${id} 续跑后必须逐字节相同`)
  }
  await legacy.driver.close()
})

// ───────────────────────── ⑤ 内容寻址仓的三处校验加强 ─────────────────────────

test('STORE-VERIFY-1 | 发布后必须回读重算哈希：落盘被写坏（长度不变）→ 抛 corrupt 并删掉目标', async () => {
  const { memory, store } = createStore()
  const bytes = bytesOf(1, 2, 3, 4)
  memory.faults.corruptAtomic = true

  const error = await store.putObject(SCOPE, bytes).catch((failure) => failure)
  assert.ok(error instanceof FilePortError, `期望 FilePortError，实际 ${String(error)}`)
  assert.equal(error.kind, 'corrupt')
  assert.match(error.message, /publish verification failed/)
  assert.deepEqual(memory.keysUnder('objects'), [], '赃对象必须被删掉（不许留「存在但内容错」的对象）')
  assert.deepEqual(memory.keysUnder('staging'), [], 'staging 临时文件也要清掉')
})

test('STORE-VERIFY-2 | 去重命中也要重算哈希：既有对象被篡改后再次 putObject → 抛 corrupt 并删掉该对象', async () => {
  const { memory, store } = createStore()
  const bytes = bytesOf(7, 7, 7, 7, 7)
  const receipt = await store.putObject(SCOPE, bytes)
  assert.equal(receipt.deduplicated, false)

  // 同长度、不同内容（位翻转）：只看 stat 的实现会当成去重命中直接发收据。
  memory.tamper(receipt.storagePath, (copy) => {
    copy[0] = copy[0] ^ 0xff
  })
  assert.equal(await store.verifyObject(SCOPE, receipt.sha256, bytes.byteLength), 'hash-mismatch')

  const error = await store.putObject(SCOPE, bytes).catch((failure) => failure)
  assert.equal(error?.kind, 'corrupt', '去重命中但内容坏了，必须当场失败')
  assert.match(error.message, /dedup hit is hash-mismatch/)
  assert.equal(memory.files.has(receipt.storagePath), false, '坏对象必须被删掉')
  assert.deepEqual(memory.keysUnder('staging'), [])
})

test('STORE-VERIFY-3 | 正常去重命中：仍返回 deduplicated=true，且不重复写对象字节', async () => {
  const { memory, store } = createStore()
  const bytes = bytesOf(5, 5, 5)
  const first = await store.putObject(SCOPE, bytes)
  const atomicBefore = memory.writes.atomic

  const second = await store.putObject(SCOPE, bytesOf(5, 5, 5))
  assert.equal(second.deduplicated, true)
  assert.equal(second.sha256, first.sha256)
  assert.equal(second.storagePath, first.storagePath)
  assert.equal(memory.writes.atomic, atomicBefore, '去重命中不得再原子写一次')
  assert.equal(await store.verifyObject(SCOPE, second.sha256, bytes.byteLength), 'ok')
})

// ───────────────────────── ⑥ 附件仓储走同一套方法 ─────────────────────────

test('ATTACH-REPO | 绑仓：writeOriginal 落仓、readOriginal 逐字节相同；摘要与元数据不符则拒绝登记', async () => {
  const chain = await makeChain({ bindStore: true })
  const bytes = bytesOf(11, 12, 13, 14, 15)
  const sha = await sha256Hex(bytes)
  const meta = { id: 'att:repo', name: 'repo.bin', mimeType: 'text/plain', size: bytes.byteLength, sha256: sha }
  await chain.attachments.ports.writeMeta(meta)
  await chain.attachments.ports.writeOriginal(meta.id, bytes)

  const row = await fileObjectRow(chain.driver, 'att:repo')
  assert.equal(typeof row.storage_path, 'string', '附件仓储写原件也必须落仓')
  assert.equal(row.bytes.byteLength, 0, '绑定仓后 bytes 只写占位')
  assert.equal(row.sha256, sha)

  const read = await chain.attachments.ports.readOriginal(meta.id)
  assert.deepEqual([...read], [...bytes], 'readOriginal 必须逐字节相同')

  // 负向对照：元数据登记的 sha256 与实际字节对不上 → 拒绝登记（不产生一条永远读不对的坏行）。
  const wrong = { id: 'att:wrong', name: 'w.bin', mimeType: 'text/plain', size: 3, sha256: 'a'.repeat(64) }
  await chain.attachments.ports.writeMeta(wrong)
  await assert.rejects(() => chain.attachments.ports.writeOriginal(wrong.id, bytesOf(1, 2, 3)), /不符（元数据与字节对不上/)
  assert.equal(await fileObjectRow(chain.driver, 'att:wrong'), undefined, '失败时不许留下半行')
  await chain.driver.close()

  // 未绑仓：行为与 v1 一致（原件进 bytes 列，sha256 以元数据登记值为准）。
  const legacy = await makeChain()
  const legacyMeta = { id: 'att:legacy-repo', name: 'l.bin', mimeType: 'text/plain', size: bytes.byteLength, sha256: sha }
  await legacy.attachments.ports.writeMeta(legacyMeta)
  await legacy.attachments.ports.writeOriginal(legacyMeta.id, bytes)
  const legacyRow = await fileObjectRow(legacy.driver, 'att:legacy-repo')
  assert.equal(legacyRow.storage_path, null)
  assert.ok(same(legacyRow.bytes, bytes))
  assert.deepEqual([...(await legacy.attachments.ports.readOriginal(legacyMeta.id))], [...bytes])
  await legacy.driver.close()
})
