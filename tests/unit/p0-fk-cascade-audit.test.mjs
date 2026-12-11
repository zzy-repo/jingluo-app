// [layer: unit | 依赖: 内存 SQL 替身（外键开关 / 事务回滚）+ 源码静态扫描 | 耗时: <10s]
//
// #174：事务新连接不继承 `PRAGMA foreign_keys=ON`（expo-sqlite `withExclusiveTransactionAsync` →
// `useNewConnection: true`；SQLite 文档：事务内设置该 PRAGMA 是 no-op），驱动层没法在事务里补开。
//
// 修法裁决（二选一）：**禁止依赖级联 + 机械门禁**（不是「事务连接上开外键」）。理由：
//   ① 事务连接上开外键在 SQLite 语义上不可行（PRAGMA 在事务内 no-op；要在 BEGIN 之前开，
//      而 expo-sqlite 的新连接是 `withExclusiveTransactionAsync` 内部创建的，应用层够不到那个时机）；
//      改依赖库内部时机只能靠真机验证，本机没有 Android 环境，不能把没验证过的驱动行为当修法；
//   ② Web（内存引擎 / IndexedDB）本来就没有或不保证级联，「显式按序删」是三个后端唯一等价的语义；
//   ③ 业务写路径早已显式删（cd6bbdd / c09916c），缺的是「把剩下的缺口补上 + 不许再长新的」。
//
// 本文件钉三件事：
//   A. **行为**：在「事务连接外键 OFF」的替身（对齐真机）上，`deleteSession` 之后**每一张**以
//      sessions / messages / attachment_meta 为父的表都是 0 行 —— 表清单从 schema DDL 里**解析**出来，
//      新加一张带外键的表而没人显式删，这条会红（#174 修复前：`session_compactions` 留 1 行孤儿）。
//   B. **探测器不是摆设（负向对照）**：同一套孤儿探测，对「只 DELETE sessions、指望级联」的写法必须报出孤儿。
//   C. **静态**：外键清单必须与下面的审计表逐条一致（新外键强制人来裁决）；任何源码都不许对「父表」
//      写 `INSERT OR REPLACE`（REPLACE = 先删后插：外键 ON 时会级联删子行，OFF 时不会，两种连接结论不一样）。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/p0-fk-cascade-audit.test.mjs
import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const { createMemorySqliteDriver } = await loadTsModule('packages/infrastructure/src/storage/sqlite/memoryDriver.ts')
const { applySqliteSchema, SQLITE_SCHEMA_STATEMENTS } = await loadTsModule('packages/infrastructure/src/storage/sqlite/dbSchema.ts')
const { createSqliteSessionRepository } = await loadTsModule('packages/infrastructure/src/storage/sqlite/repository.ts')

const T0 = 1_700_000_000_000

// ───────────────────────── 审计表（#174 全仓 ON DELETE 清单，逐条裁决） ─────────────────────────
//
// 键 = `子表.列 -> 父表(列) ON DELETE <动作>`；值 = 为什么在「外键 OFF 的事务连接」上也安全。
const FK_AUDIT = {
  'messages.session_id -> sessions(id) ON DELETE CASCADE':
    'deleteSession 步骤③ 显式 DELETE messages；pruneStaleMessages 显式删被去掉的消息',
  'messages.parent_key -> messages(message_key) ON DELETE SET NULL':
    '覆盖写时每条保留消息的 parent_key 都被 UPSERT 重写（writeMessage），不依赖 SET NULL；被删的是整条消息',
  'message_blocks.message_key -> messages(message_key) ON DELETE CASCADE':
    '每次删 messages 之前先显式删 message_blocks（deleteSession①、pruneStaleMessages、覆盖写）',
  'message_attachments.session_id -> sessions(id) ON DELETE CASCADE':
    'deleteSession② 按 session_id 显式删（兜底历史坏行）',
  'message_attachments.message_key -> messages(message_key) ON DELETE CASCADE':
    '每次删 messages 之前先显式删 message_attachments（同上）',
  'message_attachment_versions.message_key -> messages(message_key) ON DELETE CASCADE':
    'pruneStaleMessages、writeMessage 覆盖与 deleteSession 删除消息前显式 DELETE message_attachment_versions；不依赖外键级联',
  'message_attachments.attachment_id -> attachment_meta(id) ON DELETE RESTRICT':
    'OFF 时 RESTRICT 不生效：dropUnreferencedAttachments / deleteMeta 删 attachment_meta 前自己数引用（>0 不删/抛错）',
  'file_objects.attachment_id -> attachment_meta(id) ON DELETE CASCADE':
    'dropUnreferencedAttachments / deleteMeta 先显式删 file_objects 再删 attachment_meta',
  'attachment_texts.attachment_id -> attachment_meta(id) ON DELETE CASCADE':
    '同上，显式删 attachment_texts',
  'drafts.session_id -> sessions(id) ON DELETE CASCADE': 'deleteSession④ 显式 DELETE drafts',
  'session_memory.session_id -> sessions(id) ON DELETE CASCADE': 'deleteSession④ 显式 DELETE session_memory',
  'session_compactions.session_id -> sessions(id) ON DELETE CASCADE':
    '#174 修复前**不安全**（repo.deleteSession 不删它，仅靠装配层 dropCompactionDerived 补）；' +
    '修复后 deleteSession④ 显式 DELETE session_compactions',
}

/** 从 DDL 里解析出全部外键：`child.col -> parent(col) ON DELETE ACTION`。 */
const parseForeignKeys = (statements) => {
  const found = []
  for (const statement of statements) {
    const table = /^\s*CREATE TABLE IF NOT EXISTS (\w+)/.exec(statement)?.[1]
    if (table === undefined) {
      continue
    }
    const columnRe = /^\s*(\w+)\s+[A-Z]+(?:\s+[^,\n]*?)?\s+REFERENCES\s+(\w+)\((\w+)\)\s+ON DELETE\s+(CASCADE|SET NULL|RESTRICT)/gm
    for (const match of statement.matchAll(columnRe)) {
      found.push({ child: table, column: match[1], parent: match[2], parentColumn: match[3], action: match[4] })
    }
  }
  return found
}

const keyOfFk = (fk) => `${fk.child}.${fk.column} -> ${fk.parent}(${fk.parentColumn}) ON DELETE ${fk.action}`

test('FK-AUDIT-LIST | schema 里的外键与审计表逐条一致（新增外键必须有人来裁决「OFF 时是否安全」）', () => {
  const found = parseForeignKeys(SQLITE_SCHEMA_STATEMENTS).map(keyOfFk).sort()
  assert.deepEqual(found, Object.keys(FK_AUDIT).sort(), '外键清单变了：到 FK_AUDIT 补一条并写明显式清理发生在哪里')
  for (const [key, why] of Object.entries(FK_AUDIT)) {
    assert.ok(why.length > 10, `${key} 的裁决理由不能为空`)
  }
})

// ───────────────────────── A/B. 行为：外键 OFF 的事务连接上删会话不留孤儿 ─────────────────────────

const fileOf = (id) => ({ id, serverId: '', name: `${id}.txt`, size: 12, isImage: false, mimeType: 'text/plain' })

const sessionOf = (id, files) => ({
  id,
  title: `标题-${id}`,
  createdAt: 1000,
  updatedAt: 2000,
  messages: [
    { id: `${id}-u1`, role: 'user', content: '带附件', createdAt: 1000, files },
    {
      id: `${id}-a1`,
      role: 'assistant',
      createdAt: 2000,
      status: 'done',
      parentId: `${id}-u1`,
      blocks: [{ type: 'text', text: '答案', isTemplate: false }],
    },
  ],
})

/** 每张表取一个非空列数行（替身没有聚合函数）。 */
const countRows = async (driver, table, column) => (await (await driver.prepare(`SELECT ${column} FROM ${table}`)).all()).length

/** 子表 → 取数列。清单由 FK_AUDIT 的子表推出（解析出来的外键涉及的表）。 */
const COLUMN_OF = {
  messages: 'message_key',
  message_blocks: 'message_key',
  message_attachments: 'attachment_id',
  message_attachment_versions: 'message_key',
  file_objects: 'attachment_id',
  attachment_texts: 'attachment_id',
  drafts: 'draft_key',
  session_memory: 'memory_key',
  session_compactions: 'epoch_id',
  attachment_meta: 'id',
  sessions: 'id',
}

const seedEveryChild = async (driver, sessionId, attachmentId) => {
  const messageRows = await (await driver.prepare('SELECT message_key FROM messages WHERE session_id = ? ORDER BY ordinal ASC')).all([sessionId])
  await (
    await driver.prepare(
      'INSERT INTO message_attachment_versions (message_key, ordinal, parser_version, schema_version) VALUES (?, ?, ?, ?)',
    )
  ).run([messageRows[0].message_key, 0, 'parser-v1', 1])
  await (
    await driver.prepare(
      'INSERT INTO file_objects (attachment_id, sha256, byte_length, mime_type, bytes, storage_path, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    )
  ).run([attachmentId, 'a'.repeat(64), 0, 'text/plain', new Uint8Array(0), `objects/${attachmentId}`, T0])
  await (
    await driver.prepare(
      'INSERT INTO attachment_texts (attachment_id, parser_version, status, char_count, content, updated_at, schema_version) VALUES (?, ?, ?, ?, ?, ?, ?)',
    )
  ).run([attachmentId, 'v1', 'ok', 3, '正文', T0, 1])
  await (
    await driver.prepare(
      'INSERT INTO drafts (draft_key, session_id, text, attachments, updated_at, schema_version) VALUES (?, ?, ?, ?, ?, ?)',
    )
  ).run([`draft-${sessionId}`, sessionId, '草稿', '[]', T0, 1])
  await (
    await driver.prepare(
      'INSERT INTO session_memory (session_id, memory_key, content, updated_at, schema_version) VALUES (?, ?, ?, ?, ?)',
    )
  ).run([sessionId, 'k1', '派生记忆', T0, 1])
  await (
    await driver.prepare(
      'INSERT INTO session_compactions (scope_id, session_id, epoch_id, branch_path_hash, covered_turn_ids, start_message_id, end_message_id, level, algorithm_version, summary, rendered_block, source_tokens_est, compressed_tokens_est, status, created_at, schema_version) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    )
  ).run(['sc', sessionId, 'e1', 'h', '[]', 'a', 'b', 1, 'v', 's', 'r', 1, 1, 'ready', T0, 1])
}

const openChain = async (foreignKeys) => {
  const driver = createMemorySqliteDriver(foreignKeys === 'off' ? { transactionConnectionForeignKeys: 'off' } : {})
  await applySqliteSchema(driver, { now: () => T0 })
  const repo = createSqliteSessionRepository(driver, { now: () => T0 })
  await repo.saveSession(sessionOf('s1', [fileOf('att:1')]))
  await seedEveryChild(driver, 's1', 'att:1')
  return { driver, repo }
}

/** 全部「以 sessions/messages/attachment_meta 为根」的表里还剩多少行（孤儿探测器）。 */
const residue = async (driver) => {
  const out = {}
  for (const [table, column] of Object.entries(COLUMN_OF)) {
    out[table] = await countRows(driver, table, column)
  }
  return out
}

const ALL_ZERO = Object.fromEntries(Object.keys(COLUMN_OF).map((table) => [table, 0]))

test('FK-AUDIT-COVERAGE | 取数清单覆盖审计表里的每一张子表（防止新表被探测器漏掉）', () => {
  const tables = new Set(Object.keys(FK_AUDIT).map((key) => key.split('.')[0]))
  for (const table of tables) {
    assert.ok(table in COLUMN_OF, `${table} 不在孤儿探测器的清单里`)
  }
})

for (const profile of ['off', 'on']) {
  test(`FK-OFF-NO-ORPHAN [事务连接外键 ${profile}] | deleteSession 之后所有依赖表 0 行（含 session_compactions）`, async () => {
    const { driver, repo } = await openChain(profile)
    const before = await residue(driver)
    assert.equal(before.session_compactions, 1, '前置：派生纪元行已就位')
    assert.equal(before.file_objects, 1, '前置：原件行已就位')

    await repo.deleteSession('s1')

    assert.deepEqual(await residue(driver), ALL_ZERO, `不许有孤儿（外键 ${profile}）`)
  })
}

test('FK-DETECTOR-NEGATIVE-CONTROL | 探测器不是摆设：外键 OFF 时只 DELETE sessions 指望级联，必须报出孤儿', async () => {
  const orphanTables = ['messages', 'message_blocks', 'message_attachments', 'message_attachment_versions', 'drafts', 'session_memory', 'session_compactions']
  const cascadeOff = createMemorySqliteDriver()
  await applySqliteSchema(cascadeOff, { now: () => T0 })
  const repo = createSqliteSessionRepository(cascadeOff, { now: () => T0 })
  await repo.saveSession(sessionOf('s1', [fileOf('att:1')]))
  await seedEveryChild(cascadeOff, 's1', 'att:1')
  await cascadeOff.exec('PRAGMA foreign_keys = OFF') // 复刻真机事务连接
  await (await cascadeOff.prepare('DELETE FROM sessions WHERE id = ?')).run(['s1'])
  const leaked = await residue(cascadeOff)
  for (const table of orphanTables) {
    assert.ok(leaked[table] > 0, `外键 OFF + 指望级联：${table} 必须留下孤儿（实际 ${leaked[table]}）—— 否则探测器测不出东西`)
  }
})

for (const profile of ['off', 'on']) {
  test(`FK-PRUNE-VERSIONS [事务连接外键 ${profile}] | 覆盖时删掉的消息版本槽由仓储显式清理`, async () => {
    const { driver, repo } = await openChain(profile)
    assert.equal(await countRows(driver, 'message_attachment_versions', 'message_key'), 1)

    await repo.saveSession({ ...sessionOf('s1', []), messages: [] })

    assert.equal(await countRows(driver, 'message_attachment_versions', 'message_key'), 0)
    assert.equal(await countRows(driver, 'messages', 'message_key'), 0)
  })

  test(`FK-REPLACE-VERSIONS [事务连接外键 ${profile}] | 重写既有消息时先删除旧版本槽`, async () => {
    const { driver, repo } = await openChain(profile)
    assert.equal(await countRows(driver, 'message_attachment_versions', 'message_key'), 1)

    await repo.saveSession(sessionOf('s1', [fileOf('att:1')]))

    assert.equal(await countRows(driver, 'message_attachment_versions', 'message_key'), 0)
    assert.equal(await countRows(driver, 'messages', 'message_key'), 2)
  })
}

// ───────────────────────── C. 静态：不许对父表 INSERT OR REPLACE ─────────────────────────

const PARENT_TABLES = ['sessions', 'messages', 'attachment_meta']
const SCAN_ROOTS = ['src', 'packages', 'apps']

const walk = async (dir, out = []) => {
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name.startsWith('.')) {
      continue
    }
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      await walk(full, out)
    } else if (/\.(ts|tsx|js|mjs)$/.test(entry.name)) {
      out.push(full)
    }
  }
  return out
}

const stripComments = (text) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')

test('FK-NO-REPLACE-ON-PARENT | 全仓没有对父表（sessions/messages/attachment_meta）的 INSERT OR REPLACE / REPLACE INTO', async () => {
  const files = (await Promise.all(SCAN_ROOTS.map((root) => walk(root)))).flat()
  assert.ok(files.length > 300, `扫描面太小（${files.length}），门禁可能在测空气`)
  const re = new RegExp(`(?:INSERT\\s+OR\\s+REPLACE\\s+INTO|REPLACE\\s+INTO)\\s+(${PARENT_TABLES.join('|')})\\b`, 'i')
  const hits = []
  for (const file of files) {
    const text = stripComments(await readFile(file, 'utf8'))
    const match = re.exec(text)
    if (match !== null) {
      hits.push(`${file}: ${match[0]}`)
    }
  }
  assert.deepEqual(hits, [], 'REPLACE 父表 = 先删后插：外键 ON 时级联删子行、OFF 时不删，两种连接结论不一样；改用先查再写')
})

test('FK-NO-REPLACE-ON-PARENT 负向对照 | 检测正则能命中违规写法', () => {
  const re = new RegExp(`(?:INSERT\\s+OR\\s+REPLACE\\s+INTO|REPLACE\\s+INTO)\\s+(${PARENT_TABLES.join('|')})\\b`, 'i')
  assert.ok(re.test('INSERT OR REPLACE INTO sessions (id) VALUES (?)'))
  assert.ok(re.test('replace into messages (x) values (?)'))
  assert.equal(re.test('INSERT OR REPLACE INTO session_memory (x) VALUES (?)'), false, '叶子表允许')
})
