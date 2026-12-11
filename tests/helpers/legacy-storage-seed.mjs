// 旧用户本地数据的「旧形状」种子行（storage-legacy-read-compat 用）。
//
// 这里的 INSERT 是**手写的旧形状**：列名、payload 形状、message_key 写法都按旧版本真实落盘的样子，
// 不是经 repository.saveSession 写出来的（否则就变成「新代码写、新代码读」的自证）。
//
// ⚠ message_key 的分隔符是真正的控制字符 U+001F（源码用 \u001f 转义书写，运行期是 1 个字符）。
//   旧库里 messages.message_key / parent_key / message_attachments.message_key / message_blocks.message_key 都是这个形状；
//   分隔符一变，旧行的父子外键与块/附件就查不到。
import { createHash } from 'node:crypto'

export const LEGACY_SEP = '\u001f'
export const keyOf = (sessionId, messageId) => `${sessionId}${LEGACY_SEP}${messageId}`

export const LEGACY_FILE_BYTES = new Uint8Array([1, 2, 3])
export const LEGACY_FILE_SHA256 = createHash('sha256').update(LEGACY_FILE_BYTES).digest('hex')

const T0 = 1700000000000
const j = (value) => JSON.stringify(value)

/**
 * @param driver 已建好表的驱动
 * @param opts.withNewColumns false = 老库形状（sessions 无 branch 两列、file_objects 无 storage_path）
 */
export const seedLegacyRows = async (driver, { withNewColumns = true } = {}) => {
  const run = async (sql, params = []) => {
    await (await driver.prepare(sql)).run(params)
  }

  // ── sessions：s1（带未知字段、置顶）、s2（分支）、s3（从空白会话分支，messageId=null） ──
  const s1 = {
    id: 's1',
    title: '旧会话一',
    createdAt: T0,
    updatedAt: T0 + 5000,
    pinnedAt: T0 + 9000,
    rootMessageId: 'm1',
    futureSessionField: { a: 1, b: [1, 2], c: null },
  }
  const s2 = { id: 's2', title: '分支会话', createdAt: T0 + 100, updatedAt: T0 + 200, branchOf: { sessionId: 's1', messageId: 'm1' } }
  const s3 = { id: 's3', title: '空白分支', createdAt: T0 + 300, updatedAt: T0 + 400, branchOf: { sessionId: 's1', messageId: null } }

  const sessionRows = [
    ['s1', s1.title, s1.createdAt, s1.updatedAt, s1.pinnedAt, 'm1', null, null, 2, 1, j(s1)],
    ['s2', s2.title, s2.createdAt, s2.updatedAt, null, null, 's1', 'm1', 0, 1, j(s2)],
    ['s3', s3.title, s3.createdAt, s3.updatedAt, null, null, 's1', null, 0, 1, j(s3)],
  ]
  for (const [id, title, c, u, pin, root, bs, bm, count, ver, payload] of sessionRows) {
    if (withNewColumns) {
      await run(
        `INSERT INTO sessions
          (id, title, created_at, updated_at, pinned_at, root_message_id, branch_of_session_id, branch_of_message_id, message_count, schema_version, payload)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, title, c, u, pin, root, bs, bm, count, ver, payload],
      )
    } else {
      await run(
        `INSERT INTO sessions
          (id, title, created_at, updated_at, pinned_at, root_message_id, message_count, schema_version, payload)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, title, c, u, pin, root, count, ver, payload],
      )
    }
  }

  // ── messages（files / blocks 已拆出去，不在 payload 里） ──
  const m1 = { id: 'm1', role: 'user', content: '你好', createdAt: T0 + 1, selectedChildId: 'm2', futureMsgField: 'keep-me' }
  const m2 = {
    id: 'm2',
    role: 'assistant',
    status: 'done',
    createdAt: T0 + 2,
    parentId: 'm1',
    usage: { promptTokens: 3, completionTokens: 5 },
    futureNull: null,
  }
  await run(
    `INSERT INTO messages
      (message_key, id, session_id, ordinal, role, parent_key, selected_child_id, created_at, content, status, blocks_count, schema_version, payload)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [keyOf('s1', 'm1'), 'm1', 's1', 0, 'user', null, 'm2', m1.createdAt, '你好', null, 0, 1, j(m1)],
  )
  await run(
    `INSERT INTO messages
      (message_key, id, session_id, ordinal, role, parent_key, selected_child_id, created_at, content, status, blocks_count, schema_version, payload)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [keyOf('s1', 'm2'), 'm2', 's1', 1, 'assistant', keyOf('s1', 'm1'), null, m2.createdAt, null, 'done', 2, 1, j(m2)],
  )
  const blocks = [
    { type: 'text', text: '回答' },
    { type: 'opaque-future-block', data: { x: 1 } },
  ]
  for (let i = 0; i < blocks.length; i += 1) {
    await run('INSERT INTO message_blocks (message_key, ordinal, kind, schema_version, payload) VALUES (?, ?, ?, ?, ?)', [
      keyOf('s1', 'm2'),
      i,
      blocks[i].type,
      1,
      j(blocks[i]),
    ])
  }

  // ── 附件：meta + file_objects v1 旧行（带 BLOB，storage_path 为空） + 引用 ──
  const att = { id: 'att1', name: 'a.png', size: 3, isImage: true, mimeType: 'image/png', serverId: 'srv1', futureAttField: 'x' }
  await run(
    `INSERT INTO attachment_meta (id, name, size, is_image, mime_type, server_id, schema_version, payload)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ['att1', 'a.png', 3, 1, 'image/png', 'srv1', 1, j(att)],
  )
  if (withNewColumns) {
    await run(
      `INSERT INTO file_objects (attachment_id, sha256, byte_length, mime_type, bytes, storage_path, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ['att1', LEGACY_FILE_SHA256, 3, 'image/png', LEGACY_FILE_BYTES, null, T0 + 3],
    )
  } else {
    await run(
      `INSERT INTO file_objects (attachment_id, sha256, byte_length, mime_type, bytes, created_at)
        VALUES (?, ?, ?, ?, ?, ?)`,
      ['att1', LEGACY_FILE_SHA256, 3, 'image/png', LEGACY_FILE_BYTES, T0 + 3],
    )
  }
  await run('INSERT INTO message_attachments (session_id, message_key, ordinal, attachment_id) VALUES (?, ?, ?, ?)', [
    's1',
    keyOf('s1', 'm1'),
    0,
    'att1',
  ])

  // ── settings：显式写入 vs 缺省标记 ──
  await run('INSERT INTO settings (key, value, is_default, updated_at, schema_version) VALUES (?, ?, ?, ?, ?)', [
    'settings.preference.theme',
    'dark',
    0,
    T0 + 10,
    1,
  ])
  await run('INSERT INTO settings (key, value, is_default, updated_at, schema_version) VALUES (?, ?, ?, ?, ?)', [
    'settings.compaction.enabled',
    'true',
    1,
    T0 + 11,
    1,
  ])

  // ── session_memory：派生记忆（含未知字段）+ 一条带 vector BLOB 的显式记忆 ──
  await run(
    `INSERT INTO session_memory (session_id, memory_key, content, derived_summary, vector, updated_at, schema_version)
      VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ['s1', 'derived:v1', j([{ id: 'd1', text: '摘要', futureField: 1 }]), null, null, T0 + 12, 1],
  )
  await run(
    `INSERT INTO session_memory (session_id, memory_key, content, derived_summary, vector, updated_at, schema_version)
      VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ['s1', 'pinned:u1', '记住这个', '摘要S', new Uint8Array([9, 8]), T0 + 13, 1],
  )
}
