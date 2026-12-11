// [layer: unit | 依赖: 无（纯 Node + 内存事务桩，无 RN 渲染、无真实数据库） | 耗时: <3s]
//
// IE-3（P1）+ IE-4（P3）：导入方式的语义必须贯穿到**附件**，本机已有登记不许被降级覆盖。
//
//   ① 「跳过已存在」曾经只管会话：被跳过的会话里那些附件照样 `putAttachment` / `putOriginal`，
//      本机同 id 原件被归档字节覆盖 —— 用户选的是「本机的东西一律不动」，实际被改了。
//   ② `ExistingTarget.attachments` 恒为空（装配没接摘要），于是 `planImport` 里那条
//      「同 id 但摘要不同 → 拒绝导入」的保护（`historyAttachmentConflict`）永远不会触发。
//   ③ 归档「原件缺失」时无条件写元数据，会把本机已有附件的 sha 覆盖成空串（降级成「校验失败」）。
//
//   node tests/run-layer.mjs unit --case tests/unit/issue-2xx-import-skip-attachments.test.mjs --no-record
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const planImportMod = await loadTsModule('packages/core/src/history/planImport.ts')
const commitImportMod = await loadTsModule('packages/core/src/history/commitImport.ts')

const sha256 = (bytes) => createHash('sha256').update(Buffer.from(bytes)).digest('hex')
const bytesOf = (text) => new TextEncoder().encode(text)

const attachmentOf = (id, text) => {
  const bytes = bytesOf(text)
  return {
    meta: { id, name: `${id}.png`, mimeType: 'image/png', size: bytes.byteLength, sha256: sha256(bytes) },
    bytes,
  }
}

const messageOf = (id, parentId, attachments) => ({
  id,
  parentId,
  role: 'user',
  content: `body ${id}`,
  createdAt: 1,
  attachments,
})

const sessionOf = (id, messages) => ({
  id,
  title: id,
  rootMessageId: messages[0]?.id ?? null,
  createdAt: 10,
  updatedAt: 20,
  messages,
})

const inspectionOf = (sessions, originals) => ({
  manifest: { format: 'jingluo-history', version: 1, createdAt: 1, appVersion: 'test', requiredFeatures: [] },
  document: { format: 'jingluo-history', version: 1, createdAt: 1, sessions },
  originals,
  stats: {
    entryCount: sessions.length,
    totalBytes: 0,
    sessions: sessions.length,
    messages: 0,
    attachments: 0,
    originals: originals.size,
    missingOriginals: 0,
  },
  warnings: [],
})

/** 事务桩：只记录「谁被写了、写了什么」，不落任何存储。 */
const makeTransactionRecorder = (localSessions = new Map()) => {
  const calls = { putSession: [], putAttachment: [], putOriginal: [], commit: 0, rollback: 0 }
  const transaction = {
    putSession: async (session, action) => {
      calls.putSession.push({ id: session.id, action })
    },
    readSession: async (id) => localSessions.get(id),
    putAttachment: async (meta) => {
      calls.putAttachment.push(meta)
    },
    putOriginal: async (id, bytes) => {
      calls.putOriginal.push({ id, size: bytes.byteLength })
    },
    commit: async () => {
      calls.commit += 1
    },
    rollback: async () => {
      calls.rollback += 1
    },
  }
  return { calls, transaction }
}

const portsWith = (transaction) => ({
  hash: async (bytes) => sha256(bytes),
  beginTransaction: async () => transaction,
})

const protection = {
  run: async (work) => work({ operation: 'import-overwrite', verified: true }),
}

const runCommit = async ({ inspection, plan, recorder }) => {
  const result = await commitImportMod.commitImport(
    { plan, document: inspection.document, originals: inspection.originals },
    portsWith(recorder.transaction),
    protection,
  )
  return result
}

test('#IE3-1 跳过已存在：被跳过会话的附件一律不写（原件字节不变）', async () => {
  const a1 = attachmentOf('a1', 'original-a1')
  const session = sessionOf('s1', [messageOf('m1', null, [a1.meta])])
  const inspection = inspectionOf([session], new Map([['a1', a1.bytes]]))
  const existing = { sessionIds: ['s1'], attachments: [{ id: 'a1', sha256: a1.meta.sha256 }] }

  const plan = planImportMod.planImport(inspection, existing, { strategy: 'skip' })
  assert.deepEqual(plan.sessions, [{ id: 's1', action: 'skip' }])
  assert.deepEqual(plan.attachments, [], '被跳过会话的附件不该进计划（进计划就会被写）')

  const recorder = makeTransactionRecorder()
  await runCommit({ inspection, plan, recorder })
  assert.deepEqual(recorder.calls.putAttachment, [], '跳过模式下不许写附件元数据')
  assert.deepEqual(recorder.calls.putOriginal, [], '跳过模式下不许覆盖本机原件字节')
  assert.deepEqual(recorder.calls.putSession, [])
})

test('#IE3-2 跳过已存在：同一份附件还被另一条新会话引用时仍要写入（不许因跳过而丢附件）', async () => {
  const shared = attachmentOf('a1', 'shared-original')
  const skipped = sessionOf('s1', [messageOf('m1', null, [shared.meta])])
  const fresh = sessionOf('s2', [messageOf('m2', null, [shared.meta])])
  const inspection = inspectionOf([skipped, fresh], new Map([['a1', shared.bytes]]))
  const existing = { sessionIds: ['s1'], attachments: [] }

  const plan = planImportMod.planImport(inspection, existing, { strategy: 'skip' })
  assert.deepEqual(
    plan.sessions,
    [
      { id: 's1', action: 'skip' },
      { id: 's2', action: 'insert' },
    ],
  )
  assert.equal(plan.attachments.length, 1)
  assert.equal(plan.attachments[0].action, 'write')

  const recorder = makeTransactionRecorder()
  const result = await runCommit({ inspection, plan, recorder })
  assert.deepEqual(recorder.calls.putOriginal.map((item) => item.id), ['a1'])
  assert.deepEqual(result.writtenAttachments, ['a1'])
})

test('#IE3-3 本机同 id 附件摘要不同：拒绝导入（保护真正生效，不再被空表绕过）', () => {
  const a1 = attachmentOf('a1', 'incoming-bytes')
  const session = sessionOf('s1', [messageOf('m1', null, [a1.meta])])
  const inspection = inspectionOf([session], new Map([['a1', a1.bytes]]))
  const existing = { sessionIds: [], attachments: [{ id: 'a1', sha256: 'f'.repeat(64) }] }

  assert.throws(
    () => planImportMod.planImport(inspection, existing, { strategy: 'replace' }),
    (error) => {
      assert.equal(error.code, 'historyAttachmentConflict')
      return true
    },
  )
})

test('#IE3-4 本机同 id 附件摘要相同：keep —— 不重写原件，也不覆盖本机元数据', async () => {
  const a1 = attachmentOf('a1', 'same-bytes')
  const session = sessionOf('s1', [messageOf('m1', null, [a1.meta])])
  const inspection = inspectionOf([session], new Map([['a1', a1.bytes]]))
  const existing = { sessionIds: [], attachments: [{ id: 'a1', sha256: a1.meta.sha256 }] }

  const plan = planImportMod.planImport(inspection, existing, { strategy: 'merge' })
  assert.equal(plan.attachments[0].action, 'keep')

  const recorder = makeTransactionRecorder()
  await runCommit({ inspection, plan, recorder })
  assert.deepEqual(recorder.calls.putOriginal, [], '摘要相同不该重写原件')
  assert.deepEqual(recorder.calls.putAttachment, [], '本机已有登记就不许再覆盖元数据（IE-4）')
})

test('#IE4-1 归档原件缺失且本机已有该附件：keep，不把本机摘要降级成空串', async () => {
  const a1 = attachmentOf('a1', 'local-only-original')
  const session = sessionOf('s1', [messageOf('m1', null, [a1.meta])])
  const inspection = inspectionOf([session], new Map())
  const existing = { sessionIds: [], attachments: [{ id: 'a1', sha256: a1.meta.sha256 }] }

  const plan = planImportMod.planImport(inspection, existing, { strategy: 'merge' })
  assert.equal(plan.attachments[0].action, 'keep')

  const recorder = makeTransactionRecorder()
  const result = await runCommit({ inspection, plan, recorder })
  assert.deepEqual(recorder.calls.putAttachment, [])
  assert.deepEqual(result.missingOriginals, [])
})

test('#IE4-2 归档原件缺失且本机没有该附件：missing，只写降级元数据、不写原件', async () => {
  const a1 = attachmentOf('a1', 'nowhere')
  const session = sessionOf('s1', [messageOf('m1', null, [a1.meta])])
  const inspection = inspectionOf([session], new Map())
  const existing = { sessionIds: [], attachments: [] }

  const plan = planImportMod.planImport(inspection, existing, { strategy: 'merge' })
  assert.equal(plan.attachments[0].action, 'missing')

  const recorder = makeTransactionRecorder()
  const result = await runCommit({ inspection, plan, recorder })
  assert.equal(recorder.calls.putAttachment.length, 1, '界面要能显示「原件缺失」，降级元数据必须落下')
  assert.deepEqual(recorder.calls.putOriginal, [])
  assert.deepEqual(result.missingOriginals, ['a1'])
})

test('#IE3-5 合并 / 整包覆盖：附件照常写入（策略只影响「已存在」那部分）', async () => {
  for (const strategy of ['merge', 'replace']) {
    const a1 = attachmentOf('a1', `bytes-${strategy}`)
    const session = sessionOf('s1', [messageOf('m1', null, [a1.meta])])
    const inspection = inspectionOf([session], new Map([['a1', a1.bytes]]))
    const existing = { sessionIds: ['s1'], attachments: [] }

    const plan = planImportMod.planImport(inspection, existing, { strategy })
    assert.equal(plan.attachments[0].action, 'write', `${strategy} 模式下本机没有原件就要写`)
    const recorder = makeTransactionRecorder()
    await runCommit({ inspection, plan, recorder })
    assert.deepEqual(recorder.calls.putOriginal.map((item) => item.id), ['a1'])
  }
})
