// 场景：「用户在导入期间改了主库」——导入不能拿旧快照覆盖用户后写的行。
//
// 时间窗怎么造：`wb.prepareImport(...)` 返回的是一个**闭包**（`run`），它已经把归档读成快照
// （`exportLegacySnapshot`，manualBackupMerge.ts:23），但一行都还没写；真正写库发生在
// `run()` 里的那个事务。所以 harness 这个缝天然就是生产上「preview/prepared → merge」之间的
// 窗口（`legacyBackupImport.ts` 的状态机同样在这里分段）。用例在 `run()` 之前往主库写东西，
// 就是在复现「用户趁导入准备期间操作过」——不需要伪造钩子，也不改生产代码。
//
// 覆盖三种用户操作，断言都精确到 id + 内容：
//   · 新会话（`user-late`）：备份里没有它 → 必须原样留着自己的内容；
//   · 与备份**同 id 但内容不同**的会话（`imp-conflict`）：必须保留本机版本，旧数据另落副本；
//   · 用户删过的会话（`imp-del`，墓碑在案）：备份里还有它，但不得复活；
//   · 以及「导入期间改的草稿」不得被旧快照的 settings/drafts 抹掉。
import assert from 'node:assert/strict'

import {
  USER_TABLES,
  buildBackupSet,
  createWorkbench,
  diffDump,
  localSession,
  simpleSession,
} from '../perf-import/harness.mjs'

const stableJson = (value) => JSON.stringify(value)

/** 用户消息正文在 `content`，助手消息只在 `blocks` 里（导入来的块是 `{type:'text', text}`）。 */
const messageText = (message) => message.content ?? message.blocks?.[0]?.content ?? message.blocks?.[0]?.text

const userTableCounts = async (wb) => {
  const out = {}
  for (const table of USER_TABLES) out[table] = await wb.count(table)
  return out
}

/**
 * 会话的消息正文**直读盘上的列**（不过仓储读路径）：`messages.content` 是用户消息在库里的原值，
 * 覆盖写会把它改成备份里的那份。`sessions.payload` 只存会话头，不参与这条判定。
 */
const storedContents = async (wb, sessionId) =>
  (await (await wb.driver.prepare(
    'SELECT content FROM messages WHERE session_id = ? ORDER BY ordinal',
  )).all([sessionId])).map((row) => row.content)

const results = []
const scenario = async (name, body) => {
  try {
    const detail = await body()
    results.push({ name, ok: true })
    console.log(`PASS  ${name}`)
    if (detail !== undefined) console.log(`      ${detail}`)
  } catch (error) {
    results.push({ name, ok: false, error })
    console.log(`FAIL  ${name}`)
    console.log(`      ${(error?.message ?? String(error)).split('\n').join('\n      ')}`)
  }
}

await scenario('用户导入期间的新会话 / 改动 / 删除，不被旧快照覆盖，且备份内容正确并入', async () => {
  const wb = await createWorkbench({ scopeId: 'account-1' })

  // ── 导入开始前的既有状态 ────────────────────────────────────────────────
  await wb.saveLocalSession(localSession({ id: 'user-seed' }))
  // 与备份同 id、内容不同的会话：先只有一条"本机旧内容"，导入期间用户又改了一遍。
  await wb.saveLocalSession(localSession({
    id: 'imp-conflict',
    messages: [{ id: 'imp-conflict-local', role: 'user', content: '本机旧内容', createdAt: 1, files: [] }],
  }))
  // 用户删过的会话：墓碑在案，备份里仍有它。
  await wb.saveLocalSession(localSession({ id: 'imp-del' }))
  await wb.deleteLocalSession('imp-del')

  const set = buildBackupSet({
    sessions: [
      simpleSession({ id: 'imp-conflict', turns: 1, text: '备份内容' }),
      simpleSession({ id: 'imp-ok', turns: 1, text: '备份内容' }),
      simpleSession({ id: 'imp-del', turns: 1, text: '备份内容' }),
    ],
  })

  // ── 快照已导出、尚未写库：这就是「用户操作窗口」 ────────────────────────
  const verified = await wb.modules.importCapability.verifyPickedLegacyBackup(set.files)
  const run = await wb.prepareImport({ source: verified.source })
  const dumpBeforeRun = await wb.dump()

  // 用户在窗口里做的三件事（走生产同款写路径：仓储 saveSession / 草稿 upsert）。
  await wb.saveLocalSession(localSession({
    id: 'user-late',
    messages: [
      { id: 'user-late-m1', role: 'user', content: '导入期间新写', createdAt: 2, files: [] },
      { id: 'user-late-m2', role: 'assistant', status: 'FINISHED', createdAt: 3, blocks: [{ type: 'RESPONSE', content: '导入期间的回复' }], files: [] },
    ],
  }))
  await wb.saveLocalSession(localSession({
    id: 'imp-conflict',
    messages: [{ id: 'imp-conflict-local', role: 'user', content: '本机后来改的内容', createdAt: 1, files: [] }],
  }))
  await wb.saveDraft({ draftKey: '', text: '用户导入期间正在输入的草稿' })

  const dumpAfterEdits = await wb.dump()
  const storedAtConflictBefore = await storedContents(wb, 'imp-conflict')
  assert.deepEqual(
    storedAtConflictBefore,
    ['本机后来改的内容'],
    '前置条件不成立：盘上 messages.content 里看不到用户后写的内容',
  )

  // ── 提交 ────────────────────────────────────────────────────────────────
  const report = await run()

  // 决策账：三个源会话各走一条路（同 id 不同内容 → copy，缺 id → insert，墓碑 → skip）。
  const decisions = new Map(report.sessionDecisions.map((decision) => [decision.sourceId, decision]))
  assert.equal(decisions.get('imp-conflict').kind, 'copy', '同 id 不同内容没有落副本，可能覆盖了本机版本')
  assert.equal(decisions.get('imp-ok').kind, 'insert', '备份里的新会话没有按原 id 插入')
  assert.equal(decisions.get('imp-del').kind, 'skip-tombstoned', '已删除的会话被复活了')
  const copyId = decisions.get('imp-conflict').targetId
  assert.notEqual(copyId, 'imp-conflict', '副本 id 和原 id 相同，无法区分本机版本与备份版本')

  assert.deepEqual(report.sessions, {
    inserted: 1,
    reused: 0,
    copied: 1,
    skippedTombstoned: 1,
  }, `合并报告与预期的三类决策不符：${stableJson(report.sessions)}`)

  // ── 1. 用户期间新写的没被覆盖 ───────────────────────────────────────────
  const late = await wb.loadSession('user-late')
  assert.ok(late !== undefined && late !== null, '用户导入期间新建的会话不见了')
  assert.deepEqual(late.messages.map(messageText), ['导入期间新写', '导入期间的回复'], '用户新会话的内容被改动')

  // ── 2. 同 id 冲突：本机版本原样保留，备份版本另落副本 ──────────────────
  const conflicted = await wb.loadSession('imp-conflict')
  assert.deepEqual(conflicted.messages.map(messageText), ['本机后来改的内容'], '本机后来改的内容被旧快照覆盖了')
  // 盘上的列也必须还是用户那份（不是只有读路径被拼对了）。
  assert.deepEqual(await storedContents(wb, 'imp-conflict'), ['本机后来改的内容'], '盘上 messages.content 被覆盖成备份内容')

  const copy = await wb.loadSession(copyId)
  assert.ok(copy !== undefined && copy !== null, `备份版本没有落成副本 ${copyId}`)
  assert.deepEqual(copy.messages.map(messageText), ['备份内容-0', '备份内容-1'], '副本里不是备份的那份内容')

  // ── 3. 已删除的会话不复活 ──────────────────────────────────────────────
  assert.equal(
    (await wb.count('deletion_tombstones')) >= 1,
    true,
    '墓碑行数掉到 0：导入把用户删除的记录冲掉了',
  )
  const revived = await (await wb.driver.prepare('SELECT id FROM sessions WHERE id = ?')).get(['imp-del'])
  assert.equal(revived, undefined, '导入把用户删掉的会话装回来了')

  // ── 4. 备份里的正常会话按原 id 并入 ────────────────────────────────────
  const imported = await wb.loadSession('imp-ok')
  assert.deepEqual(imported.messages.map(messageText), ['备份内容-0', '备份内容-1'], '备份内容没有完整并入')

  // ── 5. 草稿与既有会话 ─────────────────────────────────────────────────
  assert.equal(await wb.readDraft(), '用户导入期间正在输入的草稿', '导入期间的草稿被覆盖')
  const seed = await wb.loadSession('user-seed')
  assert.deepEqual(seed.messages.map(messageText), ['本地消息', '本地回答'], '无关的本地会话被改动')

  // ── 6. 全库差异只应有「新增」，没有「改写」 ─────────────────────────────
  // `diffDump` 的表头形如 `sessions: +2 -0`：任何 `-N` 都意味着已有行被删或被改写。
  const diff = diffDump(dumpAfterEdits, await wb.dump())
  const headers = diff.split('\n').filter((line) => /^[a-z_]+: /.test(line))
  assert.ok(headers.length > 0, `导入没有产生任何行变化，用例前置条件可疑：\n${diff}`)
  for (const header of headers) {
    assert.match(header, /^[a-z_]+: \+\d+ -0$/, `导入改动了已有行（出现删除/改写）：${header}\n${diff}`)
  }
  assert.ok(Object.keys(dumpBeforeRun).length > 0, 'dump 为空，前置条件不成立')

  // 行数逐项对得上（fixture 记账）：
  //   sessions 5 = user-seed + imp-conflict + user-late + imp-ok + imp-del 副本
  //   messages 9 = 2(user-seed) + 1(imp-conflict 本机) + 2(user-late) + 2(imp-ok) + 2(副本)
  //   message_blocks 4 = 各会话里那条助手消息的块；imp-conflict 本机只有一条用户消息，没有块
  //   imp-del 被墓碑挡住：不产生任何行（会话/消息/块都没有）
  const counts = await userTableCounts(wb)
  assert.deepEqual(counts, {
    sessions: 5,
    messages: 9,
    message_blocks: 4,
    message_attachments: 0,
    message_attachment_versions: 0,
    attachment_meta: 0,
    file_objects: 0,
    attachment_texts: 0,
    drafts: 1,
    settings: 0,
    session_memory: 0,
    session_compactions: 0,
    deletion_tombstones: 1,
  }, `最终行数不符合「只增不改」：${stableJson(counts)}`)

  return [
    `决策: imp-conflict→copy(${copyId.slice(0, 28)}…), imp-ok→insert, imp-del→skip-tombstoned`,
    `保留: imp-conflict=["本机后来改的内容"], user-late=["导入期间新写","导入期间的回复"], draft 原样`,
    `并入: imp-ok=["备份内容-0","备份内容-1"], 副本=["备份内容-0","备份内容-1"]`,
    `全库 diff 只有 +（无 -）: sessions=${counts.sessions}, messages=${counts.messages}, blocks=${counts.message_blocks}`,
  ].join('\n      ')
})

const failed = results.filter((result) => !result.ok)
console.log(`\n${results.length - failed.length}/${results.length} PASS`)
if (failed.length > 0) {
  console.log(`失败场景：${failed.map((result) => result.name).join('、')}`)
  process.exitCode = 1
}