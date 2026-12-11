// 旧数据读取的字面量期望值 + 断言（storage-legacy-read-compat 与 storage-legacy-upgrade 共用）。
// 字面量来自搬迁前现状代码对 legacy-storage-seed.mjs 种子行的真实读出（见 storage-legacy-read-compat.test.mjs 头注释）。
import assert from 'node:assert/strict'

import { LEGACY_FILE_BYTES } from './legacy-storage-seed.mjs'

// ───────────────────────── 期望值（字面量） ─────────────────────────

export const EXPECT_SUMMARIES = [
  { id: 's1', title: '旧会话一', createdAt: 1700000000000, updatedAt: 1700000005000, pinnedAt: 1700000009000 },
  { id: 's2', title: '分支会话', createdAt: 1700000000100, updatedAt: 1700000000200 },
  { id: 's3', title: '空白分支', createdAt: 1700000000300, updatedAt: 1700000000400 },
]

export const EXPECT_S1 = {
  id: 's1',
  title: '旧会话一',
  createdAt: 1700000000000,
  updatedAt: 1700000005000,
  pinnedAt: 1700000009000,
  rootMessageId: 'm1',
  futureSessionField: { a: 1, b: [1, 2], c: null },
  messages: [
    {
      id: 'm1',
      role: 'user',
      content: '你好',
      createdAt: 1700000000001,
      selectedChildId: 'm2',
      futureMsgField: 'keep-me',
      files: [
        {
          id: 'att1',
          name: 'a.png',
          size: 3,
          isImage: true,
          mimeType: 'image/png',
          serverId: 'srv1',
          futureAttField: 'x',
        },
      ],
    },
    {
      id: 'm2',
      role: 'assistant',
      status: 'done',
      createdAt: 1700000000002,
      parentId: 'm1',
      usage: { promptTokens: 3, completionTokens: 5 },
      futureNull: null,
      blocks: [
        { type: 'text', text: '回答' },
        { type: 'opaque-future-block', data: { x: 1 } },
      ],
    },
  ],
}

export const EXPECT_S2 = {
  id: 's2',
  title: '分支会话',
  createdAt: 1700000000100,
  updatedAt: 1700000000200,
  branchOf: { sessionId: 's1', messageId: 'm1' },
  messages: [],
}

export const EXPECT_S3 = {
  id: 's3',
  title: '空白分支',
  createdAt: 1700000000300,
  updatedAt: 1700000000400,
  branchOf: { sessionId: 's1', messageId: null },
  messages: [],
}

export const EXPECT_BRANCHES_OF_S1 = [
  { sessionId: 's2', messageId: 'm1' },
  { sessionId: 's3', messageId: null },
]


/** @param mods { repository, settingsDeps, memoryDeps, sqlAdapter } 已加载的被测模块（路径由调用用例决定） */
/** 读出一切并断言字面量；SQLite 内存库与 Web 快照装回的库共用这一套断言。 */
export const assertLegacyReadable = async (driver, mods, { branchColumnsBackfilled = true } = {}) => {
  const { repository, settingsDeps, memoryDeps, sqlAdapter } = mods
  const repo = repository.createSqliteSessionRepository(driver, { now: () => 1000 })

  assert.deepEqual(await repo.loadSessionSummaries(), EXPECT_SUMMARIES)
  assert.deepEqual(await repo.loadSession('s1'), EXPECT_S1, '未知字段 / 拆表的块与附件必须原样读回')
  assert.deepEqual(await repo.loadSession('s2'), EXPECT_S2)
  assert.deepEqual(await repo.loadSession('s3'), EXPECT_S3)
  assert.equal(await repo.loadSession('nope'), undefined)
  // 老库（加列升级而来）里旧行的 branch 两列是 NULL（payload.branchOf 才是真相，上面 loadSession 已读出）：
  // 列查询只对「加列之后写入的行」有结果，旧行不回填——调用方用 branchColumnsBackfilled:false 声明这一点。
  assert.deepEqual(await repository.readSessionBranches(driver, 's1'), branchColumnsBackfilled ? EXPECT_BRANCHES_OF_S1 : [])

  // file_objects v1 旧行：BLOB 在 bytes 列、storage_path 为空 → 走兼容窗口的老读路径
  const blob = await repo.loadFile('att1')
  assert.ok(blob instanceof Blob)
  assert.equal(blob.type, 'image/png')
  assert.deepEqual([...new Uint8Array(await blob.arrayBuffer())], [...LEGACY_FILE_BYTES])
  assert.equal(blob.originalSource, 'legacy-bytes')
  assert.equal(await repo.loadFile('missing'), undefined)

  // settings：显式值读得出；缺省标记行（is_default=1）物理上仍在；没设过的键读 null
  const settings = settingsDeps.createSqlSettingsStore(driver)
  assert.equal(await settings.read('settings.preference.theme'), 'dark')
  assert.equal(await settings.read('settings.compaction.enabled'), 'true')
  assert.equal(await settings.read('settings.never-set'), null)
  const settingRows = await (
    await driver.prepare('SELECT key, value, is_default, schema_version FROM settings ORDER BY key ASC')
  ).all()
  assert.deepEqual(
    settingRows.map((row) => ({ ...row })),
    [
      { key: 'settings.compaction.enabled', value: 'true', is_default: 1, schema_version: 1 },
      { key: 'settings.preference.theme', value: 'dark', is_default: 0, schema_version: 1 },
    ],
  )

  // session_memory：派生记忆（含未知字段）经适配器读出；显式记忆行（含 vector BLOB）原样在库
  const derived = memoryDeps.createSqlDerivedMemoryStore(sqlAdapter.createSqlExecutor(driver))
  assert.deepEqual(await derived.read('s1'), [{ id: 'd1', text: '摘要', futureField: 1 }])
  assert.deepEqual(await derived.read('s2'), [])
  const pinned = await (
    await driver.prepare('SELECT content, derived_summary, vector FROM session_memory WHERE session_id = ? AND memory_key = ?')
  ).get(['s1', 'pinned:u1'])
  assert.equal(pinned.content, '记住这个')
  assert.equal(pinned.derived_summary, '摘要S')
  assert.deepEqual([...pinned.vector], [9, 8])
}

