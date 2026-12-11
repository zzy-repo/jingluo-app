// 场景：导入的 scope 隔离 —— 只按**发起导入时的那个 scope** 判定，别的 scope 的记录不动、也不串味。
//
// 先摆清这套 schema 里 scope 到底落在哪（读 dbSchema.ts 得到的事实，别按「行上有 scope_id」想象）：
//   · `sessions` / `messages` / `message_blocks` / `drafts` … 这些用户表**没有** scope 列；
//     生产的隔离手段是「一个账号一个库」（`productionAssembly.ts` 的按 scope open）。
//   · 真正带 scope 的是 `deletion_tombstones`（以及 `session_compactions`）：墓碑按 scope 读，
//     `readForScope(scopeId)` 只返回该 scope 的对象墓碑 + scope 墓碑。
// 所以本用例分四段，全部基于真实读数：
//   ① 同一物理库里两个 scope：墓碑只对**自己那个 scope** 生效；
//     同时如实断言「会话行本身不按 scope 分区」（同库两 scope 会看到彼此的行）——这是现状，不是隔离。
//   ② 擦除某个 scope：只拦该 scope 的导入（`legacy-import-scope-unavailable`），别的 scope 照常导。
//   ③ 导入进行中 scope 变了：`assertScope` 必须在**已经写过数据之后**抛出（`legacy-import-scope-changed`），
//      且整个事务回滚 —— 用记录到的 INSERT 语句数证明"写过了"。
//   ④ 生产模型（每 scope 一个库）：导入 A 之后 B 的行数与全库 dump 逐字节不变。
import assert from 'node:assert/strict'

import {
  USER_TABLES,
  buildBackupSet,
  createWorkbench,
  simpleSession,
} from '../perf-import/harness.mjs'

const stableJson = (value) => JSON.stringify(value)

const messageText = (message) => message.content ?? message.blocks?.[0]?.content ?? message.blocks?.[0]?.text

const userTableCounts = async (wb) => {
  const out = {}
  for (const table of USER_TABLES) out[table] = await wb.count(table)
  return out
}

/** 只取墓碑里「已删除的会话 id」，这条判定就是导入 `skip-tombstoned` 的依据。 */
const tombstonedSessionIds = async (wb, scopeId) => (await wb.tombstones.readForScope(scopeId)).sessionIds

const sessionIds = async (wb) =>
  (await (await wb.driver.prepare('SELECT id FROM sessions ORDER BY id')).all()).map((row) => row.id)

/** 每个 scope 一个 `{sessions:[{id,title}]}` 之类的读法：这里统一用 dump 的 sessions 表做快照。 */
const sessionsDigest = async (wb) => (await wb.dump()).sessions ?? []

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

const set = buildBackupSet({
  sessions: [simpleSession({ id: 'imp-1', turns: 1, text: '内容' }), simpleSession({ id: 'imp-2', turns: 1, text: '内容' })],
})

/** 走内核缝导一次（可指定目标 scope）。 */
const importInto = async (wb, scopeId, files = set.files) => {
  const verified = await wb.modules.importCapability.verifyPickedLegacyBackup(files)
  const run = await wb.prepareImport({ source: verified.source, scopeId })
  return await run()
}

await scenario('scope 隔离：墓碑/擦除只对本 scope 生效，跨 scope 不串也不被误拦', async () => {
  // ── ① 同一物理库，两个 scope：B 的墓碑不得让 A 的导入少一条 ────────────────
  const wb = await createWorkbench({ scopeId: 'account-A' })
  await wb.tombstones.append([{
    scopeId: 'account-B',
    kind: 'object',
    objectId: 'session:imp-1',
    objectType: 'session',
    deletedAt: 1,
    revision: 1,
    schemaVersion: 1,
  }])
  const viewBBefore = stableJson(await wb.tombstones.readForScope('account-B'))
  const tombstonesBefore = await wb.count('deletion_tombstones')

  const reportA = await importInto(wb, 'account-A')
  assert.deepEqual(
    reportA.sessionDecisions.map((decision) => [decision.sourceId, decision.kind]),
    [['imp-1', 'insert'], ['imp-2', 'insert']],
    `scope B 的墓碑串到了 A 的导入里：${stableJson(reportA.sessionDecisions.map((d) => [d.sourceId, d.kind]))}`,
  )
  assert.deepEqual(await sessionIds(wb), ['imp-1', 'imp-2'], 'scope A 的导入没有按原 id 落两条会话')

  // B 的墓碑视图逐字段不变，A 的视图仍是空的，墓碑总行数也没被导入写过。
  assert.equal(stableJson(await wb.tombstones.readForScope('account-B')), viewBBefore, 'scope B 的墓碑视图被导入改动')
  assert.deepEqual(await tombstonedSessionIds(wb, 'account-A'), [], '导入往 scope A 写了墓碑')
  assert.equal(await wb.count('deletion_tombstones'), tombstonesBefore, '导入改动了墓碑行数')

  // 同一库里再用 scope B 导一次：B 自己那条墓碑必须生效（顺带证明上一段不是「墓碑根本没读」）。
  const reportB = await importInto(wb, 'account-B')
  assert.deepEqual(
    reportB.sessionDecisions.map((decision) => [decision.sourceId, decision.kind]),
    [['imp-1', 'skip-tombstoned'], ['imp-2', 'reuse']],
    `scope B 的第二次导入决策不对：${stableJson(reportB.sessionDecisions.map((d) => [d.sourceId, d.kind]))}`,
  )
  // 如实记下现状：用户表没有 scope 列，所以 B 看得到 A 写进来的 imp-2（reuse 而不是 insert）。
  // 生产上靠「一 scope 一库」避免这件事，④ 会验证那一层。
  assert.deepEqual(await sessionIds(wb), ['imp-1', 'imp-2'], '同库 B 的导入产生了新会话行（应全部复用/跳过）')

  // ── ② 擦除某 scope：只拦该 scope ──────────────────────────────────────
  const erasedTarget = await createWorkbench({ scopeId: 'account-A' })
  await erasedTarget.eraseScope('account-A')
  let blocked
  try {
    await importInto(erasedTarget, 'account-A')
  } catch (error) {
    blocked = error
  }
  assert.ok(blocked !== undefined, '目标 scope 已被擦除，导入却没有拒绝（会复活已注销的数据）')
  assert.match(blocked.message, /legacy-import-scope-unavailable/, `拒绝理由不对：${blocked.message}`)
  assert.deepEqual(await userTableCounts(erasedTarget), {
    sessions: 0,
    messages: 0,
    message_blocks: 0,
    message_attachments: 0,
    message_attachment_versions: 0,
    attachment_meta: 0,
    file_objects: 0,
    attachment_texts: 0,
    drafts: 0,
    settings: 0,
    session_memory: 0,
    session_compactions: 0,
    deletion_tombstones: 1,
  }, '被拒绝的导入仍然写进了行')

  // 擦除**别**的 scope 不拦 A。
  const erasedOther = await createWorkbench({ scopeId: 'account-A' })
  await erasedOther.eraseScope('account-B')
  const allowed = await importInto(erasedOther, 'account-A')
  assert.equal(allowed.sessions.inserted, 2, `擦除 account-B 误拦了 account-A 的导入（inserted=${allowed.sessions.inserted}）`)

  // ── ③ 导入进行中 scope 变了：写过数据之后必须抛，并整笔回滚 ────────────
  const switching = await createWorkbench({ scopeId: 'account-A' })
  let flipped = false
  const writes = []
  // 复用 harness 的 prepare 钩子：只**观察**不抛错，拿到「事务里已经执行了哪些 INSERT」。
  const stopRecording = switching.armFault((sql) => {
    const flat = sql.replace(/\s+/g, ' ').trim()
    if (/^INSERT INTO /i.test(flat)) writes.push(flat.slice(0, 40))
    // 写入已经落到 messages 之后，模拟用户切了账号（读到的是另一个 scope）。
    if (/^INSERT INTO messages/i.test(flat)) flipped = true
    return false
  })
  const capability = switching.createImportCapability({
    files: set.files,
    readScopeId: () => (flipped ? 'account-B' : 'account-A'),
  })
  const preview = await capability.capability.pickPreview()
  assert.equal(flipped, false, '前置条件不成立：pick 阶段就已经开始写库了')
  assert.equal(capability.scopeUsed(), 'account-A', 'pick 记下的起始 scope 不是 account-A')
  let switchError
  try {
    await capability.capability.merge(preview.previewId)
  } catch (error) {
    switchError = error
  } finally {
    stopRecording()
  }
  assert.ok(switchError !== undefined, '导入进行中 scope 变了，却仍然合并成功')
  assert.match(switchError.message, /legacy-import-scope-changed/, `拒绝理由不对：${switchError.message}`)
  assert.ok(
    writes.length >= 3,
    `scope 检查在写入前就抛了（只看到 ${writes.length} 条 INSERT：${stableJson(writes)}）——那样测不出回滚`,
  )
  assert.deepEqual(
    (await userTableCounts(switching)).sessions,
    0,
    '抛出后库里仍有会话行：事务没回滚',
  )
  assert.deepEqual(await userTableCounts(switching), {
    sessions: 0,
    messages: 0,
    message_blocks: 0,
    message_attachments: 0,
    message_attachment_versions: 0,
    attachment_meta: 0,
    file_objects: 0,
    attachment_texts: 0,
    drafts: 0,
    settings: 0,
    session_memory: 0,
    session_compactions: 0,
    deletion_tombstones: 0,
  }, 'scope 变化抛出后留下了半套数据')

  // ── ④ 生产模型：每 scope 一个库 → 另一个 scope 的行与 dump 完全不变 ────
  const dbA = await createWorkbench({ scopeId: 'account-A' })
  const dbB = await createWorkbench({ scopeId: 'account-B' })
  await dbB.saveLocalSession({
    id: 'b-only',
    title: 'b-only',
    createdAt: 1,
    updatedAt: 2,
    messages: [{ id: 'b-only-m1', role: 'user', content: 'B 账号自己的内容', createdAt: 1, files: [] }],
  })
  const countsBBefore = await userTableCounts(dbB)
  const dumpBBefore = stableJson(await dbB.dump())

  await importInto(dbA, 'account-A')

  assert.deepEqual(await userTableCounts(dbB), countsBBefore, '导入 A 库时 B 库的行数变了')
  assert.equal(stableJson(await dbB.dump()), dumpBBefore, '导入 A 库时 B 库的 dump 变了（跨库串写）')
  assert.deepEqual(await sessionIds(dbA), ['imp-1', 'imp-2'], 'A 库没有拿到备份内容')
  assert.deepEqual(await sessionIds(dbB), ['b-only'], 'B 库多出了不属于它的会话')
  assert.deepEqual(
    (await dbB.loadSession('b-only')).messages.map(messageText),
    ['B 账号自己的内容'],
    'B 库的内容被改动了',
  )

  return [
    `同库两 scope: A→${stableJson(reportA.sessionDecisions.map((d) => [d.sourceId, d.kind]))}`
      + `, B→${stableJson(reportB.sessionDecisions.map((d) => [d.sourceId, d.kind]))}`,
    `墓碑视图: B 前后逐字段不变，A 的 sessionIds=[]，总行数 ${tombstonesBefore}→${await wb.count('deletion_tombstones')}`,
    `擦除: A 被擦→拒绝(${blocked.message}) 零行；再擦 B 不影响 A（inserted=2）`,
    `中途切 scope: 先写了 ${writes.length} 条 INSERT 才抛 ${switchError.message}，回滚后 sessions=0`,
    `分库: A 导入后 B 的 dump 逐字节不变，B 仍只有 ${stableJson(await sessionIds(dbB))}`,
  ].join('\n      ')
})

const failed = results.filter((result) => !result.ok)
console.log(`\n${results.length - failed.length}/${results.length} PASS`)
if (failed.length > 0) {
  console.log(`失败场景：${failed.map((result) => result.name).join('、')}`)
  process.exitCode = 1
}