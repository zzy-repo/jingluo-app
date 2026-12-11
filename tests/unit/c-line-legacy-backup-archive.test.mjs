// [layer: unit | 纯 Node（假目录端口 + 自己搓的 STORE ZIP），零浏览器零网络 | 耗时: <2s]
//
// C 线：旧版自动备份归档的**只读**读取器（`apps/mobile/src/shell/adapters/legacyBackupArchive.ts`）。
//
// 这个文件守的是「读归档 = 读对 + 判准 + 不乱动」三件事，全部对着真实字节验：
//   1. 三态：`valid` / `corrupt` / `none` —— 三者不许互相顶替（尤其 `none` 不许吞掉「读不到」）；
//   2. 时间来源优先级：清单 `created_at_utc` > 备份 id > 原生 mtime，且来源必须**写进返回值**；
//   3. 内容寻址附件：`files` 表的键 = `attachment-<sha256>`，`readOriginal` 按同一个键取字节；
//   4. 缺清单 / 截断 ZIP / 压缩方式不对 / 清单声明对不上 → 各自的 corrupt 原因，不许都塌成一个；
//   5. `.part` 与 `status.json` 一律忽略，而且**目录里一个字节都不许改**（端口没有写方法）；
//   6. 结构上与迁移引擎的 `LegacySourcePort`（`bridge/ports.ts:44-50`）逐方法同构 —— 现场读源码比对。
//
// 为什么自己搓 ZIP：一是被测代码只认旧壳导出器产出的 STORE（`zipWriter.ts:139-140`），
// 用通用压缩库反而测不出「method≠0 该怎么办」；二是不给这条用例引入额外依赖。
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, linkSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { createNodeSqliteDriver } from '../helpers/node-sqlite-driver.mjs'
import path from 'node:path'
import { inlineModule } from '../helpers/dom-env.mjs'
import { test } from 'node:test'

import { ROOT, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve({ stubs: { 'expo-sqlite': inlineModule('export {}'), 'expo-file-system': inlineModule('export {}') } })

const archive = await loadTsModule('apps/mobile/src/shell/adapters/legacyBackupArchive.ts')

const {
  LEGACY_BACKUP_SOURCE_VERSION_LABEL,
  listLegacyBackupSets,
  readLegacyBackupSet,
  resolveBackupTime,
  parseManifestFileName,
  parseBackupIdTime,
  describeBackupRecoveryScope,
} = archive

// ───────────────────────── 测试用 ZIP 写入器（只写 STORE） ─────────────────────────

const encoder = new TextEncoder()

const crcTable = (() => {
  const table = new Uint32Array(256)
  for (let index = 0; index < 256; index += 1) {
    let crc = index
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0)
    }
    table[index] = crc >>> 0
  }
  return table
})()

const crc32 = (bytes) => {
  let crc = 0xffffffff
  for (const byte of bytes) {
    crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 0xff]
  }
  return (crc ^ 0xffffffff) >>> 0
}

const concat = (chunks) => {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0)
  const out = new Uint8Array(total)
  let at = 0
  for (const chunk of chunks) {
    out.set(chunk, at)
    at += chunk.length
  }
  return out
}

/** `files` = `[{ path, bytes|string }]`；`method` 用来伪造「压缩方式不对」的包。 */
const buildZip = (files, { method = 0 } = {}) => {
  const locals = []
  const centrals = []
  let offset = 0
  for (const file of files) {
    const nameBytes = encoder.encode(file.path)
    const data = typeof file.bytes === 'string' ? encoder.encode(file.bytes) : file.bytes
    const crc = crc32(data)
    const local = new Uint8Array(30)
    const localView = new DataView(local.buffer)
    localView.setUint32(0, 0x04034b50, true)
    localView.setUint16(4, 20, true)
    localView.setUint16(6, 0, true)
    localView.setUint16(8, method, true)
    localView.setUint16(10, 0, true)
    localView.setUint16(12, 0x0021, true) // 1980-01-01，与 `zipWriter.ts:140` 一致
    localView.setUint32(14, crc, true)
    localView.setUint32(18, data.length, true)
    localView.setUint32(22, data.length, true)
    localView.setUint16(26, nameBytes.length, true)
    localView.setUint16(28, 0, true)

    const central = new Uint8Array(46)
    const centralView = new DataView(central.buffer)
    centralView.setUint32(0, 0x02014b50, true)
    centralView.setUint16(4, 20, true)
    centralView.setUint16(6, 20, true)
    centralView.setUint16(8, 0, true)
    centralView.setUint16(10, method, true)
    centralView.setUint16(12, 0, true)
    centralView.setUint16(14, 0x0021, true)
    centralView.setUint32(16, crc, true)
    centralView.setUint32(20, data.length, true)
    centralView.setUint32(24, data.length, true)
    centralView.setUint16(28, nameBytes.length, true)
    centralView.setUint16(30, 0, true)
    centralView.setUint16(32, 0, true)
    centralView.setUint16(34, 0, true)
    centralView.setUint16(36, 0, true)
    centralView.setUint32(38, 0, true)
    centralView.setUint32(42, offset, true)

    const localChunk = concat([local, nameBytes, data])
    locals.push(localChunk)
    centrals.push(concat([central, nameBytes]))
    offset += localChunk.length
  }
  const directory = concat(centrals)
  const eocd = new Uint8Array(22)
  const eocdView = new DataView(eocd.buffer)
  eocdView.setUint32(0, 0x06054b50, true)
  eocdView.setUint16(4, 0, true)
  eocdView.setUint16(6, 0, true)
  eocdView.setUint16(8, files.length, true)
  eocdView.setUint16(10, files.length, true)
  eocdView.setUint32(12, directory.length, true)
  eocdView.setUint32(16, offset, true)
  eocdView.setUint16(20, 0, true)
  return concat([...locals, directory, eocd])
}

// ───────────────────────── 假目录端口（只读 + 记录改动） ─────────────────────────

const fakeDir = (files) => {
  const store = new Map(Object.entries(files))
  const mutations = []
  return {
    store,
    mutations,
    port: {
      async list() {
        return [...store].map(([name, value]) => ({
          name,
          sizeBytes: value.length,
          mtimeMs: 1_700_000_000_000,
        }))
      },
      async read(name) {
        const value = store.get(name)
        return value === undefined ? undefined : new Uint8Array(value)
      },
    },
  }
}

// ───────────────────────── 备份集构造（照旧壳真实格式） ─────────────────────────

const IMAGE_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3])
const DOC_BYTES = new Uint8Array(encoder.encode('PDF-1.4 假附件原件'))
const DOC_LOCAL_PATH = 'attachment-' + 'c'.repeat(64)
const SET_ID = 'b-20260102T030405123Z'

const sessionOf = (id, overrides = {}) => ({
  id,
  title: '旧会话',
  pinned: false,
  current_message_id: 2,
  inserted_at: '2026-01-02T03:04:05.000Z',
  updated_at: '2026-01-02T03:05:00.000Z',
  messages: [
    {
      id: 1,
      parent_id: null,
      role: 'USER',
      status: 'FINISHED',
      thinking_enabled: false,
      search_enabled: false,
      accumulated_token_usage: 0,
      inserted_at: '2026-01-02T03:04:05.000Z',
      fragments: [
        { type: 'REQUEST', content: '你好' },
        {
          type: 'FILE',
          files: [
            {
              id: 'f1',
              file_name: 'a.png',
              file_size: IMAGE_BYTES.length,
              token_usage: 0,
              inserted_at: '2026-01-02T03:04:05.000Z',
              export_path: `chat_sessions/${id}_files/f1_a.png`,
              is_image: true,
              width: 1,
              height: 1,
            },
          ],
        },
      ],
    },
    {
      id: 2,
      parent_id: 1,
      role: 'ASSISTANT',
      status: 'FINISHED',
      thinking_enabled: true,
      search_enabled: false,
      accumulated_token_usage: 12,
      inserted_at: '2026-01-02T03:04:06.000Z',
      fragments: [
        { type: 'THINK', content: '先想一下', elapsed_secs: 2 },
        { type: 'RESPONSE', content: '你好呀' },
      ],
    },
  ],
  ...overrides,
})

const mainZipOf = (sessionId = 's1', session = sessionOf(sessionId), { method = 0 } = {}) =>
  buildZip(
    [
      { path: 'manifest.json', bytes: JSON.stringify({ export_format_version: 3 }) },
      { path: `chat_sessions/${sessionId}.json`, bytes: JSON.stringify(session) },
      {
        path: 'chat_session_index.json',
        bytes: JSON.stringify([
          {
            id: sessionId,
            title: session.title,
            pinned: false,
            message_count: session.messages.length,
            inserted_at: session.inserted_at,
            updated_at: session.updated_at,
          },
        ]),
      },
      { path: `chat_sessions/${sessionId}_files/f1_a.png`, bytes: IMAGE_BYTES },
    ],
    { method },
  )

const attachmentsZipOf = (hash = 'c'.repeat(64)) =>
  buildZip([
    {
      path: 'attachments.json',
      bytes: JSON.stringify([
        {
          id: 'att-1',
          serverId: 'srv-1',
          name: '合同.pdf',
          size: DOC_BYTES.length,
          isImage: false,
          mimeType: 'application/pdf',
          localPath: `attachment-${hash}`,
        },
      ]),
    },
    { path: `attachment-${hash}.bin`, bytes: DOC_BYTES },
    { path: 'texts.json', bytes: JSON.stringify([{ key: `${hash}:1`, text: '全文' }]) },
  ])

const manifestOf = (overrides = {}) => {
  const mainZip = mainZipOf()
  const attachmentsZip = attachmentsZipOf()
  return {
    backup_format_version: 1,
    id: SET_ID,
    created_at_utc: '2026-01-02T03:04:05.123Z',
    archive: { name: `${SET_ID}.zip`, size_bytes: mainZip.length, sha256: 'a'.repeat(64) },
    attachments: {
      name: `${SET_ID}.attachments.zip`,
      size_bytes: attachmentsZip.length,
      sha256: 'b'.repeat(64),
    },
    data_summary: { sessions: 1, attachments: 1 },
    verified: true,
    origin: 'auto',
    ...overrides,
  }
}

const fullSet = (manifestOverrides = {}) => ({
  [`${SET_ID}.zip`]: mainZipOf(),
  [`${SET_ID}.attachments.zip`]: attachmentsZipOf(),
  [`${SET_ID}.manifest.json`]: encoder.encode(JSON.stringify(manifestOf(manifestOverrides))),
  'status.json': encoder.encode(JSON.stringify({ last_success_at_utc: '2026-01-02T03:04:05.123Z' })),
})

test('rescue binds the exact archive digests and rejects a same-ID same-time replacement', async () => {
  const { createLegacyBackupBootPort } = await loadTsModule('apps/mobile/src/shell/adapters/legacyBackupBootPort.ts')
  const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')
  const { archive, attachments } = manifestOf()
  const { store, port } = fakeDir(fullSet({
    archive: { ...archive, sha256: sha(mainZipOf()) },
    attachments: { ...attachments, sha256: sha(attachmentsZipOf()) },
  }))
  let restores = 0
  const adapter = createLegacyBackupBootPort({
    filesDir: async () => '/fake', list: port.list, read: (_dir, name) => port.read(name),
    sha256: async () => null,
  }, { restore: async ({ backupTime, counts }) => {
    restores += 1
    return { status: 'restored', capturedAt: backupTime.epochMs, sessionCount: counts.sessions, omittedAfterBackup: null }
  } })
  const inspected = await adapter.inspect()
  assert.equal(inspected.status, 'available')
  const replacement = mainZipOf('s1', sessionOf('s1', { title: '新会话' }))
  assert.equal(replacement.length, archive.size_bytes)
  store.set(`${SET_ID}.zip`, replacement)
  assert.equal((await adapter.inspect()).status, 'unknown', 'same-size bytes must match the manifest digest')
  store.set(`${SET_ID}.manifest.json`, encoder.encode(JSON.stringify(manifestOf({
    archive: { ...archive, sha256: sha(replacement) },
    attachments: { ...attachments, sha256: sha(attachmentsZipOf()) },
  }))))
  assert.equal((await adapter.inspect()).status, 'available', 'replacement is independently valid')
  assert.deepEqual(await inspected.restore.restore({ capturedAt: inspected.capturedAt }), {
    status: 'failed', reason: 'backup-candidate-changed',
  })
  assert.equal(restores, 0)
  assert.equal((await (await adapter.inspect()).restore.restore({ capturedAt: inspected.capturedAt })).status, 'restored')
  assert.equal(restores, 1)
})

test('Android backup enumeration distinguishes an absent directory from a provider or IO failure', async () => {
  const source = readFileSync(new URL('../../apps/mobile/modules/jingluo-native/android/src/main/java/expo/modules/jingluonative/LegacyBackupArchiveReader.kt', import.meta.url), 'utf8')
  assert.match(source, /if \(error\.errno == android\.system\.OsConstants\.ENOENT\) return emptyList\(\)/)
  assert.match(source, /dir\.listFiles\(\) \?: throw/)
  const { createNativeLegacyBackupDirPort } = await loadTsModule('apps/mobile/src/shell/adapters/legacyBackupArchiveNative.ts')
  const ioError = new Error('EACCES')
  const bridge = { filesDir: '/synthetic', read: async () => null, sha256: async () => null }
  await assert.rejects(createNativeLegacyBackupDirPort({ ...bridge, list: async () => { throw ioError } }).list(), ioError)
  assert.deepEqual(await createNativeLegacyBackupDirPort({ ...bridge, list: async () => [] }).list(), [])
})

test('#224: real staged SQLite contains recovered chat and receipt; a racing target is untouched', async (t) => {
  const { createNativeLegacyBackupRestore } = await loadTsModule('apps/mobile/src/shell/adapters/legacyBackupRestoreNative.ts')
  const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')
  const docs = attachmentsZipOf(sha(DOC_BYTES))
  const files = fullSet({
    archive: { ...manifestOf().archive, sha256: sha(mainZipOf()) },
    attachments: { ...manifestOf().attachments, sha256: sha(docs), size_bytes: docs.length },
  })
  files[`${SET_ID}.attachments.zip`] = docs
  const backup = await readLegacyBackupSet({ dir: fakeDir(files).port, digest: sha })
  assert.equal(backup.state, 'valid')
  const folder = mkdtempSync(path.join(tmpdir(), 'jingluo-backup-'))
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  const main = path.join(folder, 'jingluo-main.db')
  const stage = '.jingluo-restore-test.db'
  const stagePath = path.join(folder, stage)
  let race = true
  let opened = 0
  const native = {
    inspectBackupRestoreTarget: async () => existsSync(main) ? 0 : 'absent',
    createBackupRestoreStage: async () => stage,
    publishBackupRestoreStage: async () => {
      if (race) {
        const other = new DatabaseSync(main)
        other.exec('CREATE TABLE original (id); INSERT INTO original VALUES (224)')
        other.close()
      }
      linkSync(stagePath, main)
    },
    discardBackupRestoreStage: async () => rmSync(stagePath, { force: true }),
  }
  const restore = createNativeLegacyBackupRestore({
    directory: '/test', databaseName: 'jingluo-main.db', native, scopeId: 'device',
    openStage: async ({ databaseName }) => { opened += 1; return createNodeSqliteDriver(new DatabaseSync(path.join(folder, databaseName))) },
    freeBytes: async () => 1024 ** 3,
  })
  assert.deepEqual(await restore.restore(backup), { status: 'failed', reason: 'backup-publish-failed' })
  assert.equal(existsSync(stagePath), false)
  const original = new DatabaseSync(main, { readOnly: true })
  assert.equal(original.prepare('SELECT id FROM original').get().id, 224)
  original.close()
  assert.deepEqual(await restore.restore(backup), { status: 'failed', reason: 'backup-target-not-absent' })
  assert.equal(opened, 1)
  rmSync(main)
  race = false
  const result = await restore.restore(backup)
  assert.equal(result.status, 'restored')
  assert.equal(result.sessionCount, 1)
  const restored = new DatabaseSync(main, { readOnly: true })
  try {
    assert.equal(restored.prepare('SELECT count(*) AS n FROM sessions').get().n, 1)
    assert.equal(restored.prepare('SELECT count(*) AS n FROM attachment_texts').get().n, 1)
    assert.equal(restored.prepare('SELECT archive_sha256 FROM legacy_backup_recovery_v1').get().archive_sha256, backup.summary.archiveSha256)
    assert.equal(restored.prepare("SELECT name FROM sqlite_master WHERE name = 'bridge_journal'").get(), undefined)
  } finally {
    restored.close()
  }
})

// ───────────────────────── 1. valid：内容、计数、时间、附件 ─────────────────────────

test('valid：清单合格 + 归档可读 → 交出旧库源（会话 / 消息 / 内容寻址附件）', async () => {
  const { port } = fakeDir(fullSet())
  const outcome = await readLegacyBackupSet({ dir: port })

  assert.equal(outcome.state, 'valid')
  assert.equal(outcome.setId, SET_ID)

  // 时间来自清单，且来源要写在返回值里（界面文案靠它说「恢复到哪一刻」）。
  assert.deepEqual(outcome.backupTime, {
    iso: '2026-01-02T03:04:05.123Z',
    epochMs: Date.parse('2026-01-02T03:04:05.123Z'),
    source: 'manifest-created-at',
  })

  // 计数诚实：图片 + 文档原件都进 files；附件元数据与全文缓存各 1 行。
  assert.deepEqual(outcome.counts, {
    sessions: 1,
    messages: 2,
    files: 2,
    attachments: 1,
    attachmentTexts: 1,
  })
  assert.deepEqual(outcome.skips, [])
  // 索引在，不该报缺失。
  assert.deepEqual(outcome.warnings, [])

  // 只报归档真的带的表：不报 appAssets / sessionMemory（归档里没有，不是 0 条）。
  assert.deepEqual(await outcome.source.storeNames(), [
    'sessions',
    'sessionSummaries',
    'files',
    'attachments',
    'attachmentTexts',
  ])
  assert.equal(await outcome.source.version(), LEGACY_BACKUP_SOURCE_VERSION_LABEL)
  assert.equal(LEGACY_BACKUP_SOURCE_VERSION_LABEL, 15)

  // 旧 sessions 表行：id / title / createdAt / updatedAt / messages / rootMessageId。
  const [session] = await outcome.source.readAll('sessions')
  assert.equal(session.id, 's1')
  assert.equal(session.title, '旧会话')
  assert.equal(session.createdAt, Date.parse('2026-01-02T03:04:05.000Z'))
  assert.equal(session.updatedAt, Date.parse('2026-01-02T03:05:00.000Z'))
  assert.equal(session.rootMessageId, '1')
  assert.equal(session.messages.length, 2)

  const [user, assistant] = session.messages
  assert.equal(user.role, 'user')
  assert.equal(user.content, '你好')
  assert.deepEqual(user.files, [{ id: 'f1', name: 'a.png', size: IMAGE_BYTES.length, isImage: true, mimeType: '' }])
  // 分支指针：父消息的 selectedChildId 指向唯一子消息。
  assert.equal(user.selectedChildId, '2')
  assert.equal(user.parentId, null)

  assert.equal(assistant.role, 'assistant')
  assert.equal(assistant.status, 'done')
  assert.equal(assistant.thinking, true)
  assert.deepEqual(
    assistant.blocks.map((block) => block.type),
    ['thinking', 'text'],
  )
  assert.deepEqual(assistant.blocks[1], { type: 'text', text: '你好呀' })

  // sessionSummaries 与 sessions 同口径（列表页要用）。
  const [summary] = await outcome.source.readAll('sessionSummaries')
  assert.equal(summary.id, 's1')
  assert.deepEqual(summary.fileIds, ['f1'])

  // 附件元数据行原样带过来，键是内容寻址的 localPath。
  const [attachment] = await outcome.source.readAll('attachments')
  assert.equal(attachment.localPath, DOC_LOCAL_PATH)
  assert.equal(attachment.name, '合同.pdf')

  // 语义边界：不是「迁完了」，不写完成标记，保留以后再读旧库。
  assert.equal(outcome.scope.completeMigrationRecorded, false)
  assert.equal(outcome.scope.mayMissChatsAfter, true)
  assert.equal(outcome.scope.legacySourceStillReadable, true)
  assert.equal(outcome.scope.origin, 'auto')
  assert.deepEqual(outcome.scope.coversThrough, outcome.backupTime)
})

test('内容寻址：files 表的键 = attachment-<sha256>，readOriginal 用同一个键取原件', async () => {
  const { port } = fakeDir(fullSet())
  const outcome = await readLegacyBackupSet({ dir: port })
  assert.equal(outcome.state, 'valid')

  const files = await outcome.source.readAll('files')
  const byId = new Map(files.map((row) => [row.id, row]))
  assert.deepEqual([...byId.keys()].sort(), [DOC_LOCAL_PATH, 'f1'].sort())

  // 键就是 localPath，值就是字节（旧 files 表：`{ id, blob }`）。
  assert.deepEqual(new Uint8Array(await outcome.source.readOriginal(DOC_LOCAL_PATH)), DOC_BYTES)
  assert.deepEqual(new Uint8Array(await outcome.source.readOriginal('f1')), IMAGE_BYTES)
  assert.equal(await outcome.source.readOriginal('不存在'), undefined)
  assert.ok(byId.get(DOC_LOCAL_PATH).blob instanceof Uint8Array)
})

test('缺表不按 0 条处理：归档里没有的表必须抛错（否则桥会以为「这些表是空的」）', async () => {
  const { port } = fakeDir(fullSet())
  const outcome = await readLegacyBackupSet({ dir: port })
  await assert.rejects(() => outcome.source.readAll('appAssets'), /备份归档没有这张表/)
  await assert.rejects(() => outcome.source.readAll('sessionMemory'), /不按 0 条处理/)
})

// ───────────────────────── 2. 时间来源优先级 ─────────────────────────

test('时间：清单 > 备份 id > mtime，且三档都要说明来源', () => {
  const fromManifest = resolveBackupTime({
    setId: SET_ID,
    manifestCreatedAtUtc: '2026-01-02T03:04:05.123Z',
    mtimeMs: 1_700_000_000_000,
  })
  assert.equal(fromManifest.source, 'manifest-created-at')
  assert.equal(fromManifest.iso, '2026-01-02T03:04:05.123Z')

  // 清单读不出来 → 退回备份 id 里编码的 UTC 毫秒（`backupCore.ts:137-146`）。
  const fromId = resolveBackupTime({ setId: SET_ID, manifestCreatedAtUtc: null, mtimeMs: 1_700_000_000_000 })
  assert.equal(fromId.source, 'backup-id')
  assert.equal(fromId.iso, '2026-01-02T03:04:05.123Z')

  // id 形态也不对 → 最后一档 mtime（旧壳列表自己也这么退化：`backupApi.ts:212`）。
  const fromMtime = resolveBackupTime({ setId: 'b-不是时间', manifestCreatedAtUtc: null, mtimeMs: 1_700_000_000_000 })
  assert.equal(fromMtime.source, 'native-mtime')
  assert.equal(fromMtime.epochMs, 1_700_000_000_000)

  // 三档全废 → null，**不猜一个时间**。
  assert.equal(resolveBackupTime({ setId: 'b-x', manifestCreatedAtUtc: null, mtimeMs: null }), null)

  // 清单时间能解析时，即使 id 也编码了时间也必须用清单的（两者故意写成不同的秒）。
  const conflicting = resolveBackupTime({
    setId: 'b-20200101T000000000Z',
    manifestCreatedAtUtc: '2026-01-02T03:04:05.123Z',
    mtimeMs: 1,
  })
  assert.equal(conflicting.iso, '2026-01-02T03:04:05.123Z')
  assert.equal(conflicting.source, 'manifest-created-at')

  assert.equal(parseBackupIdTime('b-20260102T030405123Z'), Date.parse('2026-01-02T03:04:05.123Z'))
  assert.ok(Number.isNaN(parseBackupIdTime('b-x')))
})

test('文件名识别：只有 b-*.manifest.json 算清单，status.json 不算', () => {
  assert.equal(parseManifestFileName(`${SET_ID}.manifest.json`), SET_ID)
  assert.equal(parseManifestFileName('status.json'), null)
  assert.equal(parseManifestFileName('b-.manifest.json'), null)
  assert.equal(parseManifestFileName(`${SET_ID}.zip`), null)
})

// ───────────────────────── 3. none / corrupt 三态 ─────────────────────────

test('none：目录里没有任何清单 → 正面结论 none（不是「读不到」）', async () => {
  const { port } = fakeDir({})
  assert.equal((await readLegacyBackupSet({ dir: port })).state, 'none')
  assert.deepEqual(await listLegacyBackupSets(port), [])
})

test('none：只有归档没有清单 = 半成品，不进列表也不当损坏（清单才是提交标记）', async () => {
  const { port, store } = fakeDir({ [`${SET_ID}.zip`]: mainZipOf() })
  const before = store.size
  const outcome = await readLegacyBackupSet({ dir: port })
  assert.equal(outcome.state, 'none')
  // 半成品不许被删：目录里字节数不变。
  assert.equal(store.size, before)
})

test('.part 与 status.json 一律忽略，而且不许删（旧壳自己按 TTL 清）', async () => {
  const files = fullSet()
  files[`${SET_ID}.zip.part`] = new Uint8Array([1, 2, 3])
  files[`${SET_ID}.manifest.json.part`] = encoder.encode('{"不完整')
  const { port, store } = fakeDir(files)
  const before = [...store.keys()].sort()

  const outcome = await readLegacyBackupSet({ dir: port })
  assert.equal(outcome.state, 'valid')
  // 列出来的仍然只有一份合格备份（`.part` 那两个不进候选）。
  assert.equal(outcome.summary.setId, SET_ID)
  // 目录内容一个字节都没变 —— 尤其 `.part` 还在。
  assert.deepEqual([...store.keys()].sort(), before)
  assert.ok(store.has(`${SET_ID}.zip.part`))
  assert.ok(store.has(`${SET_ID}.manifest.json.part`))
})

test('corrupt：清单说 verified=false（落盘校验没完成）→ 不认这份备份', async () => {
  const { port } = fakeDir(fullSet({ verified: false }))
  const outcome = await readLegacyBackupSet({ dir: port })
  assert.equal(outcome.state, 'corrupt')
  assert.equal(outcome.reason, 'manifest-unreadable')
  assert.match(outcome.detail, /verified/)
})

test('corrupt：清单里的 id 与文件名不一致 → 不认', async () => {
  const files = fullSet({ id: 'b-20250101T000000000Z' })
  const { port } = fakeDir(files)
  const outcome = await readLegacyBackupSet({ dir: port })
  assert.equal(outcome.state, 'corrupt')
  assert.match(outcome.detail, /不一致/)
})

test('corrupt：截断的 ZIP（少了中央目录结尾）→ archive-unreadable，不当成 empty', async () => {
  const files = fullSet()
  const mainZip = files[`${SET_ID}.zip`]
  files[`${SET_ID}.zip`] = mainZip.slice(0, mainZip.length - 40)
  // 清单里的字节数跟着改，否则会先被 archive-mismatch 拦下（那样测不到截断本身）。
  const manifest = manifestOf({ archive: { name: `${SET_ID}.zip`, size_bytes: files[`${SET_ID}.zip`].length, sha256: 'a'.repeat(64) } })
  files[`${SET_ID}.manifest.json`] = encoder.encode(JSON.stringify(manifest))

  const { port } = fakeDir(files)
  const outcome = await readLegacyBackupSet({ dir: port })
  assert.equal(outcome.state, 'corrupt')
  assert.equal(outcome.reason, 'archive-unreadable')
  assert.match(outcome.detail, /EOCD|截断/)
})

test('corrupt：压缩方式不是 STORE → archive-unsupported-compression（不许静默跳过）', async () => {
  const files = fullSet()
  const deflated = mainZipOf('s1', sessionOf('s1'), { method: 8 })
  files[`${SET_ID}.zip`] = deflated
  const manifest = manifestOf({ archive: { name: `${SET_ID}.zip`, size_bytes: deflated.length, sha256: 'a'.repeat(64) } })
  files[`${SET_ID}.manifest.json`] = encoder.encode(JSON.stringify(manifest))

  const { port } = fakeDir(files)
  const outcome = await readLegacyBackupSet({ dir: port })
  assert.equal(outcome.state, 'corrupt')
  assert.equal(outcome.reason, 'archive-unsupported-compression')
})

test('corrupt：目录里字节数与清单声明不符 → archive-mismatch（截断 / 被换过）', async () => {
  const { port } = fakeDir(fullSet({ archive: { name: `${SET_ID}.zip`, size_bytes: 999999, sha256: 'a'.repeat(64) } }))
  const outcome = await readLegacyBackupSet({ dir: port })
  assert.equal(outcome.state, 'corrupt')
  assert.equal(outcome.reason, 'archive-mismatch')
})

test('corrupt：清单声明的附件包不在目录里 → archive-missing', async () => {
  const files = fullSet()
  delete files[`${SET_ID}.attachments.zip`]
  const { port } = fakeDir(files)
  const outcome = await readLegacyBackupSet({ dir: port })
  assert.equal(outcome.state, 'corrupt')
  assert.equal(outcome.reason, 'archive-missing')
  assert.match(outcome.detail, /附件包/)
})

test('corrupt：主归档第一个条目不是 manifest.json → archive-manifest-invalid', async () => {
  const files = fullSet()
  const wrongOrder = buildZip([
    { path: 'chat_sessions/s1.json', bytes: JSON.stringify(sessionOf('s1')) },
    { path: 'manifest.json', bytes: JSON.stringify({ export_format_version: 3 }) },
  ])
  files[`${SET_ID}.zip`] = wrongOrder
  const manifest = manifestOf({ archive: { name: `${SET_ID}.zip`, size_bytes: wrongOrder.length, sha256: 'a'.repeat(64) } })
  files[`${SET_ID}.manifest.json`] = encoder.encode(JSON.stringify(manifest))

  const { port } = fakeDir(files)
  const outcome = await readLegacyBackupSet({ dir: port })
  assert.equal(outcome.state, 'corrupt')
  assert.equal(outcome.reason, 'archive-manifest-invalid')
})

test('corrupt：会话里的图片路径越界（跨会话目录）→ 整条会话判损坏，不静默丢附件', async () => {
  const escaped = sessionOf('s1', {
    messages: [
      {
        id: 1,
        parent_id: null,
        role: 'USER',
        status: 'FINISHED',
        thinking_enabled: false,
        search_enabled: false,
        accumulated_token_usage: 0,
        inserted_at: '2026-01-02T03:04:05.000Z',
        fragments: [
          { type: 'REQUEST', content: '你好' },
          {
            type: 'FILE',
            files: [
              {
                id: 'f1',
                file_name: 'a.png',
                file_size: 3,
                token_usage: 0,
                inserted_at: '2026-01-02T03:04:05.000Z',
                export_path: 'chat_sessions/s2_files/f1_a.png',
                is_image: true,
                width: 1,
                height: 1,
              },
            ],
          },
        ],
      },
    ],
  })
  const files = fullSet()
  const zip = mainZipOf('s1', escaped)
  files[`${SET_ID}.zip`] = zip
  const manifest = manifestOf({ archive: { name: `${SET_ID}.zip`, size_bytes: zip.length, sha256: 'a'.repeat(64) } })
  files[`${SET_ID}.manifest.json`] = encoder.encode(JSON.stringify(manifest))

  const { port } = fakeDir(files)
  const outcome = await readLegacyBackupSet({ dir: port })
  assert.equal(outcome.state, 'corrupt')
  assert.equal(outcome.reason, 'session-unreadable')
  assert.match(outcome.detail, /图片条目/)
})

// ───────────────────────── 4. 降级要留痕（不静默） ─────────────────────────

test('父消息缺失：只丢这一条消息并记进 skips，计数不含它', async () => {
  const broken = sessionOf('s1', {
    current_message_id: 2,
    messages: [
      ...sessionOf('s1').messages,
      {
        id: 3,
        parent_id: 99,
        role: 'USER',
        status: 'FINISHED',
        thinking_enabled: false,
        search_enabled: false,
        accumulated_token_usage: 0,
        inserted_at: '2026-01-02T03:06:00.000Z',
        fragments: [{ type: 'REQUEST', content: '孤儿消息' }],
      },
    ],
  })
  const files = fullSet()
  const zip = mainZipOf('s1', broken)
  files[`${SET_ID}.zip`] = zip
  const manifest = manifestOf({
    archive: { name: `${SET_ID}.zip`, size_bytes: zip.length, sha256: 'a'.repeat(64) },
    data_summary: { sessions: 1, attachments: 1 },
  })
  files[`${SET_ID}.manifest.json`] = encoder.encode(JSON.stringify(manifest))

  const { port } = fakeDir(files)
  const outcome = await readLegacyBackupSet({ dir: port })
  assert.equal(outcome.state, 'valid')
  assert.equal(outcome.counts.messages, 2) // 3 条里丢掉 1 条
  assert.equal(outcome.skips.length, 1)
  assert.equal(outcome.skips[0].scope, 'message')
  assert.equal(outcome.skips[0].messageId, '3')
  assert.match(outcome.skips[0].detail, /父消息不存在/)
})

test('单份损坏 + 单份合格：默认取合格的那份，候选列表仍列出两边', async () => {
  const files = fullSet()
  const badId = 'b-20250101T000000000Z'
  files[`${badId}.manifest.json`] = encoder.encode('{"坏掉的清单')
  files[`${badId}.zip`] = new Uint8Array([0, 0, 0])
  const { port } = fakeDir(files)

  const outcome = await readLegacyBackupSet({ dir: port })
  assert.equal(outcome.state, 'valid')
  assert.equal(outcome.setId, SET_ID)

  // 明确点名坏的那份时才返回 corrupt，并带上候选供界面「换一份」。
  const named = await readLegacyBackupSet({ dir: port, setId: badId })
  assert.equal(named.state, 'corrupt')
  assert.equal(named.setId, badId)
  assert.equal(named.reason, 'manifest-unreadable')
  assert.equal(named.candidates.length, 2)
})

// ───────────────────────── 5. 只读纪律 + 与桥同构 ─────────────────────────

test('只读：目录端口只有 list / read，源端口没有任何写方法', async () => {
  const { port } = fakeDir(fullSet())
  assert.deepEqual(Object.keys(port).sort(), ['list', 'read'])

  const outcome = await readLegacyBackupSet({ dir: port })
  assert.equal(outcome.state, 'valid')
  assert.deepEqual(Object.keys(outcome.source).sort(), [
    'backupTime',
    'close',
    'readAll',
    'readOriginal',
    'sessionIndex',
    'setId',
    'storeNames',
    'version',
  ])
  await outcome.source.close()
})

test('与迁移引擎同构：LegacySourcePort 的五个方法与 bridge/ports.ts 逐字一致', () => {
  const bridgeSource = readFileSync(
    path.join(ROOT, 'packages/infrastructure/src/migration/bridge/ports.ts'),
    'utf8',
  )
  const bridgePort = /export type LegacySourcePort = \{([\s\S]*?)\n\}/.exec(bridgeSource)
  assert.ok(bridgePort, 'bridge/ports.ts 里找不到 LegacySourcePort 定义')

  const methodsOf = (block) =>
    [...block.matchAll(/^\s{2}(\w+)\(/gm)].map((match) => match[1])

  const bridgeMethods = methodsOf(bridgePort[1])
  assert.deepEqual(bridgeMethods, ['version', 'storeNames', 'readAll', 'readOriginal', 'close'])

  const adapterSource = readFileSync(
    path.join(ROOT, 'apps/mobile/src/shell/adapters/legacyBackupArchive.ts'),
    'utf8',
  )
  const adapterPort = /export type LegacySourcePort = \{([\s\S]*?)\n\}/.exec(adapterSource)
  assert.ok(adapterPort, '适配器里找不到 LegacySourcePort 定义')
  assert.deepEqual(methodsOf(adapterPort[1]), bridgeMethods)
})

test('语义边界：(backupTime, origin) → 固定的四句话，完成标记恒为 false', () => {
  const backupTime = { iso: '2026-01-02T03:04:05.123Z', epochMs: 1, source: 'manifest-created-at' }
  const scope = describeBackupRecoveryScope({ backupTime, origin: 'manual' })
  assert.equal(scope.kind, 'legacy-backup-archive')
  assert.equal(scope.origin, 'manual')
  assert.equal(scope.completeMigrationRecorded, false)
  assert.equal(scope.mayMissChatsAfter, true)
  assert.equal(scope.legacySourceStillReadable, true)
  assert.equal(scope.coversThrough, backupTime)
})
