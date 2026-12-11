// 两个场景的回归：①「合并阶段写了一半失败」必须整笔回滚；②同一份备份重复导入不得产生重复行。
//
// 用哪条缝：`createWorkbench()` 返回的 driver 自带 `armFault`（harness.mjs §故障注入），
// 注入点是**合并事务里**的 `INSERT INTO message_blocks` 的 prepare。为什么这个点等价于「写入
// 中途失败」而不是「入口就失败」：实测的 prepare 顺序（本文件 scenario 1 自己会再核一次）是
//   INSERT INTO sessions → INSERT INTO messages → INSERT INTO message_blocks
// 也就是说注入抛错时，事务里**已经写过 sessions 行和 messages 行**，只是还没提交；
// 而那笔事务就是 `runInTransaction(driver, …)`（manualBackupMerge.ts:43）——
// 抛错 → 真 SQLite 的 ROLLBACK → 主库必须与导入前一模一样。
//
// 断言口径：全部用真实读数（SELECT COUNT(*) / 仓储 loadSession / file_objects 字节摘要 / 全库 dump），
// 不看返回值自证。dump 对比用 harness 的 `diffDump`，失败信息能直接指出是哪张表哪一行没回滚。
import assert from 'node:assert/strict'

import {
  USER_TABLES,
  buildBackupSet,
  createWorkbench,
  diffDump,
  localSession,
  sha256Hex,
  simpleSession,
} from '../perf-import/harness.mjs'

const stableJson = (value) => JSON.stringify(value)

/**
 * 一条消息的正文：用户消息在 `content`，助手消息只在 `blocks` 里
 * （本地会话的块是 `{type, content}`，归档导入的块是 `{type: 'text', text}`）。
 */
const messageText = (message) => message.content ?? message.blocks?.[0]?.content ?? message.blocks?.[0]?.text

/** 用户可见表的行数快照（口径 = harness 的 USER_TABLES，逐表 SELECT COUNT(*)）。 */
const userTableCounts = async (wb) => {
  const out = {}
  for (const table of USER_TABLES) out[table] = await wb.count(table)
  return out
}

/**
 * 主键级重复探测：只返回**真有重复**的表（空对象 = 没有重复）。
 * 行数相等也可能「一多一少」，所以计数之外再按主键 GROUP BY 查一遍。
 */
const duplicateKeys = async (wb) => {
  const probes = [
    ['sessions', 'SELECT id AS key FROM sessions GROUP BY id HAVING COUNT(*) > 1'],
    ['messages', 'SELECT message_key AS key FROM messages GROUP BY message_key HAVING COUNT(*) > 1'],
    [
      'message_attachments',
      `SELECT session_id || char(31) || message_key || char(31) || ordinal AS key
         FROM message_attachments GROUP BY session_id, message_key, ordinal HAVING COUNT(*) > 1`,
    ],
    ['attachment_meta', 'SELECT id AS key FROM attachment_meta GROUP BY id HAVING COUNT(*) > 1'],
    ['file_objects', 'SELECT attachment_id AS key FROM file_objects GROUP BY attachment_id HAVING COUNT(*) > 1'],
  ]
  const out = {}
  for (const [table, sql] of probes) {
    const rows = await (await wb.driver.prepare(sql)).all()
    if (rows.length > 0) out[table] = rows.map((row) => row.key)
  }
  return out
}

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

// ───────────────────────── 场景 1：回滚 ─────────────────────────

await scenario('回滚：合并阶段注入一次失败后主库原样回滚', async () => {
  const wb = await createWorkbench()
  // 主库里先有「用户自己的数据」：一条会话（走仓储写路径）+ 一条草稿。
  await wb.saveLocalSession(localSession({ id: 'local-1' }))
  await wb.saveDraft({ draftKey: '', text: '草稿内容' })

  const countsBefore = await userTableCounts(wb)
  const dumpBefore = await wb.dump()
  const sessionBefore = stableJson(await wb.loadSession('local-1'))

  const set = buildBackupSet({
    sessions: [simpleSession({ id: 'imp-a', turns: 2 }), simpleSession({ id: 'imp-b', turns: 2 })],
  })

  // 注入：合并事务里第一次 prepare `INSERT INTO message_blocks` 就抛错。
  let hitCount = 0
  const disarm = wb.armFault((sql) => {
    if (!/INSERT\s+INTO\s+message_blocks/i.test(sql)) return false
    hitCount += 1
    return true
  })
  let error
  try {
    await wb.importFiles(set.files)
  } catch (thrown) {
    error = thrown
  } finally {
    disarm()
  }

  assert.ok(error !== undefined, '导入没有抛错：故障注入未生效，本用例的断言不成立')
  assert.match(error.message, /injected-sql-failure/, `抛的不是注入的那个错误：${error.message}`)
  assert.equal(hitCount, 1, `注入命中 ${hitCount} 次（期望 1 次）`)

  const countsAfter = await userTableCounts(wb)
  const dumpAfter = await wb.dump()
  assert.deepEqual(countsAfter, countsBefore, '回滚后用户表行数与导入前不一致')
  assert.equal(
    stableJson(dumpAfter),
    stableJson(dumpBefore),
    `回滚后全库仍有残留行：\n${diffDump(dumpBefore, dumpAfter)}`,
  )

  // 「已有会话仍能读出原内容」：走仓储读路径，内容逐字相同（不是只看行还在）。
  assert.equal(stableJson(await wb.loadSession('local-1')), sessionBefore, '已有会话的内容被回滚改写')
  assert.deepEqual(
    (await wb.loadSession('local-1')).messages.map(messageText),
    ['本地消息', '本地回答'],
    '已有会话的内容与导入前不一致',
  )
  assert.equal(await wb.readDraft(), '草稿内容', '草稿被回滚擦掉')

  // 证据：注入点确实落在写入中途（同一个 set、另一个工作台、不抛错只记录 prepare 顺序）。
  const probe = await createWorkbench()
  const order = []
  const stopRecording = probe.armFault((sql) => {
    order.push(sql.replace(/\s+/g, ' '))
    return false
  })
  try {
    await probe.importFiles(set.files)
  } finally {
    stopRecording()
  }
  const indexOf = (pattern) => order.findIndex((sql) => pattern.test(sql))
  const sessionsAt = indexOf(/^INSERT INTO sessions/i)
  const messagesAt = indexOf(/^INSERT INTO messages/i)
  const blocksAt = indexOf(/^INSERT INTO message_blocks/i)
  assert.ok(
    sessionsAt >= 0 && messagesAt > sessionsAt && blocksAt > messagesAt,
    `注入点不在「已经写了东西之后」：sessions@${sessionsAt} messages@${messagesAt} blocks@${blocksAt}`,
  )

  // 回滚之后还能正常导（证明失败没有留下坏事务 / 锁 / 半套状态）。
  const retry = await wb.importFiles(set.files)
  assert.equal(retry.sessions.inserted, 2, `回滚后重导只写入 ${retry.sessions.inserted} 条会话`)
  assert.equal((await wb.loadSession('imp-a')).messages.length, 4, '重导后的会话消息条数不对')
  assert.equal(stableJson(await wb.loadSession('local-1')), sessionBefore, '重导把本地会话改掉了')

  return [
    `注入: ${error.message.slice(0, 60)}`,
    `语句顺序: sessions@${sessionsAt} < messages@${messagesAt} < blocks@${blocksAt}（失败时前两类已写）`,
    `回滚前后行数一致: ${stableJson(countsBefore)}`,
    `重导: inserted=${retry.sessions.inserted}`,
  ].join('\n      ')
})

// ───────────────────────── 场景 2：重复导入 ─────────────────────────

await scenario('重复导入：同一份备份连导两次不产生重复会话/消息/附件', async () => {
  const attachmentBytes = new TextEncoder().encode('hello')
  const attachmentDigest = sha256Hex(attachmentBytes)
  const attachmentPath = `attachment-${attachmentDigest}`

  const wb = await createWorkbench()
  await wb.saveLocalSession(localSession({ id: 'local-1' }))

  // 两个会话，其中一个带 1 份真字节附件（附件包 + attachments.json 齐活，走同一条导入缝）。
  const set = buildBackupSet({
    sessions: [
      simpleSession({
        id: 'imp-1',
        turns: 2,
        image: { fileId: 'att-1', fileName: 'a.txt', bytes: attachmentBytes },
      }),
      simpleSession({ id: 'imp-2', turns: 1 }),
    ],
    images: [{ path: 'chat_sessions/imp-1_files/att-1_a.txt', bytes: attachmentBytes }],
    attachmentsMeta: [{
      id: 'att-1',
      localPath: attachmentPath,
      name: 'a.txt',
      size: attachmentBytes.byteLength,
      mimeType: 'text/plain',
      isImage: false,
    }],
    attachmentOriginals: [{ localPath: attachmentPath, bytes: attachmentBytes }],
  })

  const first = await wb.importFiles(set.files)
  assert.equal(first.sessions.inserted, 2, `第一次导入只写入 ${first.sessions.inserted} 条会话`)
  assert.equal(first.attachments.written, 1, `第一次导入只写入 ${first.attachments.written} 份附件`)

  const countsFirst = await userTableCounts(wb)
  const dumpFirst = await wb.dump()
  const sessionFirst = stableJson(await wb.loadSession('imp-1'))
  const digestsFirst = await wb.fileDigests()
  assert.equal(digestsFirst['att-1'], attachmentDigest, '第一次导入没把原文字节写进 file_objects')

  // 绝对行数（fixture：本地 2 条消息 + imp-1 4 条 + imp-2 2 条）——防止「用少写换不重复」蒙过去。
  assert.deepEqual(countsFirst, {
    sessions: 3,
    messages: 8,
    message_blocks: 4,
    message_attachments: 1,
    message_attachment_versions: 0,
    attachment_meta: 1,
    file_objects: 1,
    attachment_texts: 0,
    drafts: 0,
    settings: 0,
    session_memory: 0,
    session_compactions: 0,
    deletion_tombstones: 0,
  }, `第一次导完的行数不合理：${stableJson(countsFirst)}`)

  const second = await wb.importFiles(set.files)

  // 实现口径（实测）：已存在的会话 / 附件按「复用」记账，一条新增都不写。
  assert.equal(second.sessions.inserted, 0, `第二次导入又插入了 ${second.sessions.inserted} 条会话`)
  assert.equal(second.sessions.reused, 2, `第二次导入复用 ${second.sessions.reused} 条会话（期望 2）`)
  assert.equal(second.sessions.copied, 0, `第二次导入复制了 ${second.sessions.copied} 条会话`)
  assert.equal(second.sessions.skippedTombstoned, 0)
  assert.equal(second.attachments.written, 0, `第二次导入又写入了 ${second.attachments.written} 份附件`)
  assert.equal(second.attachments.reused, 1, `第二次导入复用 ${second.attachments.reused} 份附件（期望 1）`)

  const countsSecond = await userTableCounts(wb)
  const dumpSecond = await wb.dump()
  assert.deepEqual(countsSecond, countsFirst, '第二次导入后行数变了（多出重复行）')
  assert.equal(
    stableJson(dumpSecond),
    stableJson(dumpFirst),
    `第二次导入改动了已有行：\n${diffDump(dumpFirst, dumpSecond)}`,
  )

  // 主键级探测：计数不变但「一多一少」也能被这里抓到。
  assert.deepEqual(await duplicateKeys(wb), {}, `存在重复主键：${stableJson(await duplicateKeys(wb))}`)

  // 第一次导入的内容仍然完整可读（会话 + 附件字节摘要都不变）。
  assert.equal(stableJson(await wb.loadSession('imp-1')), sessionFirst, '第二次导入后 imp-1 的读回内容变了')
  const loaded = await wb.loadSession('imp-1')
  assert.equal(loaded.messages.length, 4, `imp-1 消息条数变成 ${loaded.messages.length}`)
  assert.deepEqual(
    loaded.messages.map(messageText),
    ['内容-0', '内容-1', '内容-2', '内容-3'],
    'imp-1 的消息内容与首次导入不一致',
  )
  assert.deepEqual(
    loaded.messages[0].files.map((file) => file.id),
    ['att-1'],
    'imp-1 首条消息上的附件引用丢了',
  )
  assert.equal(stableJson(await wb.fileDigests()), stableJson(digestsFirst), '第二次导入后原件字节变了')

  return [
    `第一次: sessions inserted=${first.sessions.inserted} attachments written=${first.attachments.written}`,
    `第二次: sessions inserted=${second.sessions.inserted} reused=${second.sessions.reused}`
      + ` | attachments written=${second.attachments.written} reused=${second.attachments.reused}`,
    `二次导入前后行数一致（无重复主键）: ${stableJson(countsSecond)}`,
    `file_objects['att-1'] = ${digestsFirst['att-1'].slice(0, 12)}…（= sha256("hello")）`,
  ].join('\n      ')
})

// ───────────────────────── 汇总 ─────────────────────────

const failed = results.filter((result) => !result.ok)
console.log(`\n${results.length - failed.length}/${results.length} PASS`)
if (failed.length > 0) {
  console.log(`失败场景：${failed.map((result) => result.name).join('、')}`)
  process.exitCode = 1
}