// 并行工作包 H（并发正确性与回归护栏）的公共工作台。
//
// 这个文件只做三件事：
//   1. 造**真字节**的旧版备份归档（STORE ZIP + 清单 + 可选附件包），格式抄自
//      `apps/mobile/src/shell/adapters/legacyBackupArchive.ts` 文件头的出处注释；
//   2. 给内核一个**真 SQLite**（node:sqlite，内存库）当主库，并把 schema / 墓碑表都建好；
//   3. 把「导入一次」折成一个函数，走**生产同款**的两个缝：
//        · 适配层 `createLegacyBackupImport`（preview → merge → discard 的能力开关）
//        · 内核 `bridge.prepareManualBackupMerge`（导出的快照 + 一个事务里落地 + 读回校验）
//      缝的选法见 docs/perf/import-safety.md「测试缝」一节：任何提速改动都必须经过这两个缝，
//      否则提速跑的是没人调用的代码。
//
// 为什么用 node:sqlite 而不是内存替身：本套件要核对的是「事务回滚之后有没有残留」
// 「file_objects 的字节还是不是那份」，替身 SQLite 不支持回滚 / BLOB / 外键语义，
// 在这些点上是假绿。`tests/helpers/node-sqlite-driver.mjs` 是既有适配器，不新增依赖。
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'

import { inlineModule, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'
import { createNodeSqliteDriver } from '../helpers/node-sqlite-driver.mjs'

import { jsonOf, storeZip } from './zip.mjs'

// 被测代码是 `.ts`；`.js` 说明符 → `.ts` 的解析 hook 必须在任何动态 import 之前装好。
// `legacyBackupArchive.ts` 零依赖（文件头写明），这里仍把两个平台库桩掉，理由与
// `tests/unit/c-line-legacy-backup-archive.test.mjs` 一致：万一将来它 import 平台库，
// 本套件会**显式失败**而不是悄悄去碰真机 API。
installTsResolve({
  stubs: { 'expo-sqlite': inlineModule('export {}'), 'expo-file-system': inlineModule('export {}') },
})

/** 固定时钟基准（2023-11-14T22:13:20Z）。所有 fixture 与 `now()` 都以它为准，dump 才可逐字节比。 */
export const T0 = 1700000000000
export const iso = (ms) => new Date(ms).toISOString()
export const sha256Hex = (bytes) => createHash('sha256').update(bytes).digest('hex')
const toJsonBytes = (value) => jsonOf(value)

/** 什么算「用户数据」：dump 对比的口径（新表要加进来时，先问「丢了它算不算数据丢失」）。 */
export const USER_TABLES = Object.freeze([
  'sessions',
  'messages',
  'message_blocks',
  'message_attachments',
  'message_attachment_versions',
  'attachment_meta',
  'file_objects',
  'attachment_texts',
  'drafts',
  'settings',
  'session_memory',
  'session_compactions',
  'deletion_tombstones',
])

// ───────────────────────── 1. 旧版备份归档（真字节） ─────────────────────────

/**
 * 一份 2.0.x 会话 → 归档里的 `chat_sessions/<id>.json`。
 *
 * `messages` 里每条：`{ id, role, texts, think, image }`。
 *   · `role` 是 `'user'` / `'assistant'`（导出侧的枚举，大写见 `toArchive`）；
 *   · `image` 是 `{ fileId, fileName, bytes }`，会被登记到 `chat_sessions/<sid>_files/` 下。
 * 时间全部由 `clock` 推出来，不读真实时钟。
 */
export const archiveSession = ({ id, title = id, messages, clock = T0 }) => {
  const built = []
  const images = []
  for (const [index, message] of messages.entries()) {
    const messageId = message.id ?? index + 1
    const fragments = []
    if (message.role === 'user') {
      fragments.push({ type: 'REQUEST', content: message.texts?.[0] ?? '' })
    } else {
      if (message.think !== undefined) {
        fragments.push({ type: 'THINK', content: message.think, elapsed_secs: 1 })
      }
      fragments.push({ type: 'RESPONSE', content: message.texts?.[0] ?? '' })
    }
    if (message.image !== undefined) {
      const { fileId, fileName, bytes } = message.image
      const exportPath = `chat_sessions/${id}_files/${fileId}_${fileName}`
      fragments.push({
        type: 'FILE',
        files: [{
          id: fileId,
          file_name: fileName,
          file_size: bytes.byteLength,
          inserted_at: iso(clock + messageId * 1000),
          export_path: exportPath,
          token_usage: 0,
          is_image: true,
          width: 1,
          height: 1,
        }],
      })
      images.push({ path: exportPath, bytes })
    }
    built.push({
      id: messageId,
      parent_id: message.parentId ?? (index === 0 ? null : built[index - 1].id),
      role: message.role === 'user' ? 'USER' : 'ASSISTANT',
      status: 'FINISHED',
      inserted_at: iso(clock + messageId * 1000),
      fragments,
    })
  }
  return {
    json: {
      id,
      title,
      pinned: false,
      current_message_id: built.length === 0 ? null : built[built.length - 1].id,
      inserted_at: iso(clock),
      updated_at: iso(clock + built.length * 1000),
      messages: built,
    },
    images,
  }
}

/** 一条「用户说一句 + 助手回一句」的最小会话，压测与逐项用例都用它铺量。 */
export const simpleSession = ({ id, title = id, turns = 2, text = '内容', clock = T0, image }) =>
  archiveSession({
    id,
    title,
    clock,
    messages: Array.from({ length: turns * 2 }, (_, index) => ({
      role: index % 2 === 0 ? 'user' : 'assistant',
      texts: [`${text}-${index}`],
      ...(index === 0 && image !== undefined ? { image } : {}),
    })),
  })

/**
 * 造一份完整的备份集：主归档 ZIP + 清单（可选附件包）。
 *
 * 主归档条目顺序必须与旧壳导出一致：`manifest.json` 第一个，然后各会话，再索引，再图片
 * （`legacyBackupArchive.ts` 文件头「条目顺序固定」）；读取器按这个顺序判
 * `archive-manifest-invalid`，顺序错了就是另一条用例了。
 */
export const buildBackupSet = ({
  setId = 'b-20260102T030405123Z',
  createdAt = '2026-01-02T03:04:05.123Z',
  sessions = [],
  images = [],
  attachmentsMeta = null,
  attachmentOriginals = [],
  manifestOverrides = {},
  mainZipMutator,
} = {}) => {
  const mainEntries = [{ path: 'manifest.json', bytes: toJsonBytes({ export_format_version: 3 }) }]
  for (const session of sessions) {
    mainEntries.push({ path: `chat_sessions/${session.json.id}.json`, bytes: toJsonBytes(session.json) })
  }
  mainEntries.push({
    path: 'chat_session_index.json',
    bytes: toJsonBytes(
      sessions.map(({ json }) => ({
        id: json.id,
        title: json.title,
        pinned: false,
        message_count: json.messages.length,
        inserted_at: json.inserted_at,
        updated_at: json.updated_at,
      })),
    ),
  })
  for (const image of images) {
    mainEntries.push({ path: image.path, bytes: image.bytes })
  }
  const mainArchive = storeZip(mainEntries)
  if (mainZipMutator !== undefined) {
    mainZipMutator(mainArchive)
  }

  let attachmentsArchive
  if (attachmentsMeta !== null) {
    const attachmentEntries = [{ path: 'attachments.json', bytes: toJsonBytes(attachmentsMeta) }]
    for (const original of attachmentOriginals) {
      attachmentEntries.push({ path: original.localPath, bytes: original.bytes })
    }
    attachmentsArchive = storeZip(attachmentEntries)
  }

  const manifest = {
    backup_format_version: 1,
    id: setId,
    created_at_utc: createdAt,
    verified: true,
    origin: 'auto',
    archive: { name: `${setId}.zip`, size_bytes: mainArchive.length, sha256: sha256Hex(mainArchive) },
    attachments: null,
    data_summary: { sessions: sessions.length, attachments: 0 },
    ...manifestOverrides,
  }
  if (manifest.attachments === undefined) {
    manifest.attachments = attachmentsArchive === undefined
      ? null
      : {
          name: `${setId}.attachments.zip`,
          size_bytes: attachmentsArchive.length,
          sha256: sha256Hex(attachmentsArchive),
        }
  }
  if (manifest.data_summary === undefined) {
    manifest.data_summary = { sessions: sessions.length, attachments: attachmentsMeta?.length ?? 0 }
  }
  const attachmentsRef = manifest.attachments === null ? null : manifest.attachments.name

  const files = [
    { name: `${setId}.zip`, bytes: mainArchive },
    { name: `${setId}.manifest.json`, bytes: toJsonBytes(manifest) },
  ]
  if (attachmentsArchive !== undefined && attachmentsRef !== null) {
    files.push({ name: `${setId}.attachments.zip`, bytes: attachmentsArchive })
  }
  return { setId, manifest, mainArchive, attachmentsArchive, files }
}

// ───────────────────────── 2. 主库工作台（真 SQLite，内存） ─────────────────────────

let modulesPromise
const modules = () => {
  modulesPromise ??= (async () => ({
    importCapability: await loadTsModule('apps/mobile/src/shell/adapters/legacyBackupImport.ts'),
    manualMerge: await loadTsModule('packages/infrastructure/src/migration/bridge/manualBackupMerge.ts'),
    schema: await loadTsModule('packages/infrastructure/src/storage/sqlite/dbSchema.ts'),
    repository: await loadTsModule('packages/infrastructure/src/storage/sqlite/repository.ts'),
    tombstones: await loadTsModule('packages/infrastructure/src/storage/tombstone/sqliteTombstoneRepository.ts'),
  }))()
  return modulesPromise
}

const normalizeCell = (value) => {
  if (value instanceof Uint8Array) {
    return `blob:${Buffer.from(value).toString('hex')}`
  }
  if (typeof value === 'bigint') {
    return Number(value)
  }
  return value
}

const stableJson = (value) => JSON.stringify(value)

/**
 * 建一个「主库已有一份用户数据 + 旧备份在手上」的工作台。
 *
 * @param scopeId    账号作用域（墓碑按它读，导入只许写它）
 * @param now        时钟（固定值 = dump 可比；用例可换成推进的假时钟）
 * @param freeBytes  磁盘余量探针（给小值造 `insufficient-space`）
 */
export const createWorkbench = async ({ scopeId = 'account-1', now = () => T0, freeBytes = () => 1 << 30 } = {}) => {
  const loaded = await modules()
  const db = new DatabaseSync(':memory:')
  const baseDriver = createNodeSqliteDriver(db)
  // ── 故障注入（只给 rollback 用例用）────────────────────────────────────────
  // 为什么要包一层而不是直接 `wb.driver.transaction`：写路径可能有一层**内层**事务
  // （`applyStagedToTarget` 自己再调一次 `driver.transaction`，在 `manualBackupMerge` 里被
  // 摊平成同一个 tx），外层包不到内层 `prepare`，注入就会「看起来装了但从没触发」。
  // 这里的包装把 `transaction` 的 work 传给一个**包过 prepare 的 tx**，两层都经过同一个钩子。
  let faultRule
  let faultHits = 0
  const guard = (prepareOf) => async (sql) => {
    if (faultRule !== undefined && faultRule(sql, faultHits)) {
      faultHits += 1
      throw new Error(`injected-sql-failure: ${sql.slice(0, 60)}`)
    }
    faultHits += 1
    return prepareOf(sql)
  }
  const driver = {
    exec: (sql) => baseDriver.exec(sql),
    prepare: guard((sql) => baseDriver.prepare(sql)),
    transaction: (work) => baseDriver.transaction(async (tx) => work({
      exec: (sql) => tx.exec(sql),
      prepare: guard((sql) => tx.prepare(sql)),
    })),
    close: () => baseDriver.close(),
  }
  /** 装一条故障规则（`rule(sql, 命中序号) === true` 时该语句抛出）。返回「卸下」函数。 */
  const armFault = (rule) => {
    faultRule = rule
    faultHits = 0
    return () => { faultRule = undefined; faultHits = 0 }
  }
  await loaded.schema.applySqliteSchema(driver, { now })
  const repo = loaded.repository.createSqliteSessionRepository(driver, { now, hasher: async (bytes) => sha256Hex(bytes) })
  const tombstones = loaded.tombstones.createSqliteTombstoneRepository({ driver })
  await tombstones.ensureSchema()

  const tableNames = async () =>
    (await (await driver.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )).all()).map((row) => row.name)

  const count = async (table) => {
    const row = await (await driver.prepare(`SELECT COUNT(*) AS n FROM ${table}`)).get()
    return Number(row.n)
  }

  /** 用户可见表的行数快照（报告里逐项列，比一个总数更能定位「谁多了」）。 */
  const counts = async () => {
    const out = {}
    for (const table of USER_TABLES) {
      out[table] = await count(table)
    }
    return out
  }

  /**
   * 全库逐行 dump（BLOB 十六进制）。这是本套件判「没有残留 / 没有覆盖用户操作」的**唯一**口径：
   * 行数相等但内容被改写过的场景（旧快照覆盖新消息）只有 dump 才看得见。
   */
  const dump = async () => {
    const out = {}
    for (const table of await tableNames()) {
      const rows = await (await driver.prepare(`SELECT * FROM ${table}`)).all()
      out[table] = rows
        .map((row) => Object.fromEntries(
          Object.keys(row).sort().map((key) => [key, normalizeCell(row[key])]),
        ))
        .map(stableJson)
        .sort()
    }
    return out
  }

  const schemaObjects = async () =>
    (await (await driver.prepare(
      "SELECT type, name FROM sqlite_master WHERE name LIKE 'bridge%' OR name LIKE 'legacy_backup%' ORDER BY name",
    )).all())

  /** 用户侧写入：整条会话（含消息与原件的元数据）。走仓储，和 App 的写路径同一份实现。 */
  const saveLocalSession = (session, files = []) => repo.saveSession(session, files)

  /** 用户侧写入：草稿（`drafts` 表；UI 每敲一次键就是一次 upsert）。 */
  const saveDraft = async ({ draftKey = '', sessionId = null, text, attachments = [] }) => {
    await driver.exec('BEGIN')
    try {
      await (await driver.prepare(
        `INSERT INTO drafts (draft_key, session_id, text, attachments, updated_at, schema_version)
         VALUES (?, ?, ?, ?, ?, 1)
         ON CONFLICT(draft_key) DO UPDATE SET text = excluded.text, attachments = excluded.attachments,
           session_id = excluded.session_id, updated_at = excluded.updated_at`,
      )).run([draftKey, sessionId, text, JSON.stringify(attachments), now()])
      await driver.exec('COMMIT')
    } catch (error) {
      await driver.exec('ROLLBACK')
      throw error
    }
  }

  const readDraft = async (draftKey = '') =>
    (await (await driver.prepare('SELECT text FROM drafts WHERE draft_key = ?')).get([draftKey]))?.text

  /** 用户侧删除：删会话 + 写墓碑（删除事实，导入必须尊重它）。 */
  const deleteLocalSession = async (sessionId) => {
    await repo.deleteSession(sessionId)
    await tombstones.append([{
      scopeId, kind: 'object', objectId: `session:${sessionId}`, objectType: 'session',
      deletedAt: now(), revision: 1, schemaVersion: 1,
    }])
  }

  /** 整账号擦除（注销）：scope 墓碑。导入必须拒绝开始，而不是把整份旧数据装回来。 */
  const eraseScope = async (targetScope = scopeId) => {
    await tombstones.append([{
      scopeId: targetScope, kind: 'scope', objectId: null, objectType: null,
      deletedAt: now(), revision: 1, schemaVersion: 1,
    }])
  }

  const checksum = { sha256: async (bytes) => sha256Hex(bytes) }

  /**
   * 内核缝：preview 阶段导出快照，merge 阶段在**一个事务**里落地 + 读回校验。
   * `hooks.assertScope` 由调用方给（账号切换用例会在这里翻脸）。
   */
  const prepareImport = async ({ source, scopeId: targetScope = scopeId, assertScope, freeBytes: probe } = {}) =>
    loaded.manualMerge.prepareManualBackupMerge({
      driver,
      source,
      scopeId: targetScope,
      assertScope: assertScope ?? (() => {}),
      checksum,
      freeBytes: probe ?? freeBytes,
      now,
    })

  /**
   * 一次完整导入（不经适配层的 preview 状态机）：校验归档 → 导出快照 → 落地。
   * 返回内核的合并报告（`sessions.inserted / reused / copied / skippedTombstoned`）。
   */
  const importFiles = async (files, { assertScope, freeBytes: probe, scopeId: targetScope = scopeId } = {}) => {
    const verified = await loaded.importCapability.verifyPickedLegacyBackup(files)
    const run = await prepareImport({ source: verified.source, scopeId: targetScope, assertScope, freeBytes: probe })
    const report = await run()
    return { verified, sessions: report.sessions, attachments: report.attachments, report }
  }

  /**
   * 适配层缝：与 `apps/mobile/src/shell/adapters/legacyBackupImportNative.ts` 同构 ——
   * `pick` 记下当时的 scope，`prepare` 里导出快照，`merge` 时才落地，落地前后都要断言 scope。
   * 这里**不 import 那个原生文件**（它 import expo-document-picker），只复用它的接线顺序。
   */
  const createImportCapability = ({ files, readScopeId = () => scopeId, freeBytes: probe, assertScope }) => {
    let pickedScope
    let prepareCalls = 0
    const capability = loaded.importCapability.createLegacyBackupImport({
      pick: async () => {
        pickedScope = readScopeId()
        return files
      },
      prepare: async ({ source }) => {
        prepareCalls += 1
        const startScope = pickedScope
        if (startScope === undefined || startScope.length === 0) {
          throw new Error('legacy-import-scope-unavailable')
        }
        const scopeCheck = assertScope ?? (() => {
          if (readScopeId() !== startScope) {
            throw new Error('legacy-import-scope-changed')
          }
        })
        scopeCheck()
        const run = await prepareImport({ source, scopeId: startScope, assertScope: scopeCheck, freeBytes: probe })
        return async () => {
          const report = await run()
          return {
            added: report.sessions.inserted,
            merged: report.sessions.copied,
            skipped: report.sessions.reused + report.sessions.skippedTombstoned,
            report,
          }
        }
      },
    })
    return { capability, prepareCalls: () => prepareCalls, scopeUsed: () => pickedScope }
  }

  /** 会话读回（走仓储的读路径，不直读表：`payload` 拼回原位才算读到）。 */
  const loadSession = (id) => repo.loadSession(id)

  /** 主库现存原件：id → 字节 sha256（证明「字节还是那份」而不是「行还在」）。 */
  const fileDigests = async () => {
    const rows = await (await driver.prepare('SELECT attachment_id, bytes FROM file_objects ORDER BY attachment_id')).all()
    return Object.fromEntries(rows.map((row) => {
      const bytes = row.bytes instanceof Uint8Array ? row.bytes : new Uint8Array(0)
      return [row.attachment_id, bytes.byteLength === 0 ? 'empty' : sha256Hex(bytes)]
    }))
  }

  const insertRaw = async (sql, params = []) => {
    await (await driver.prepare(sql)).run(params)
  }

  return {
    modules: loaded,
    db,
    driver,
    repo,
    tombstones,
    scopeId,
    checksum,
    count,
    counts,
    dump,
    schemaObjects,
    saveLocalSession,
    saveDraft,
    readDraft,
    deleteLocalSession,
    eraseScope,
    prepareImport,
    importFiles,
    createImportCapability,
    loadSession,
    fileDigests,
    insertRaw,
    armFault,
    baseDriver,
  }
}

/** 一条本地会话（App 现在的形状），种子数据与「用户新发消息」都用它。 */
export const localSession = ({ id, title = id, messages, createdAt = T0, updatedAt = T0 + 1000 }) => ({
  id,
  title,
  createdAt,
  updatedAt,
  messages: messages ?? [
    // 仓储的写路径对两侧的要求不对称（`repository.writeMessage`）：用户消息要 `content` + `files`，
    // 助手消息要 `status` + `blocks`（正文只在 blocks 里）。缺 `status` 会抛
    // 「消息 … 的 status 期望 TEXT，实际 undefined」—— 这是 scaffold 的第一版就踩到的坑。
    { id: `${id}-m1`, role: 'user', content: '本地消息', createdAt: createdAt + 1, files: [] },
    {
      id: `${id}-m2`,
      role: 'assistant',
      status: 'FINISHED',
      createdAt: createdAt + 2,
      blocks: [{ type: 'RESPONSE', content: '本地回答' }],
      files: [],
    },
  ],
})

/** 断言辅助：把 dump 的差异压成一句人话（失败信息里能直接看出是哪张表哪一行）。 */
export const diffDump = (before, after) => {
  const tables = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()
  const lines = []
  for (const table of tables) {
    const left = before[table] ?? []
    const right = after[table] ?? []
    const added = right.filter((row) => !left.includes(row))
    const removed = left.filter((row) => !right.includes(row))
    if (added.length === 0 && removed.length === 0) {
      continue
    }
    lines.push(`${table}: +${added.length} -${removed.length}`)
    for (const row of added.slice(0, 3)) lines.push(`  + ${row.slice(0, 200)}`)
    for (const row of removed.slice(0, 3)) lines.push(`  - ${row.slice(0, 200)}`)
  }
  return lines.join('\n')
}