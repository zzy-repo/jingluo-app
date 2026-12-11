// [layer: unit | 依赖: 内存 SQLite 驱动 + 内存 DurableFilePort + 内容寻址仓（全是真实现，外键默认 OFF）| 耗时: <5s]
//
// 带附件导入的回滚与结清。
//   B：撤销必须是写入的严格逆序（原件 → 会话（含消息与引用）→ 元数据）。旧版入账顺序 会话 → 元数据 → 原件，
//      逆序执行成 原件 → 元数据 → 会话：元数据先于会话处理，引用还在，deleteMeta 的引用保护把撤销拒了，
//      journal 永远停在 applying。deleteMeta 的保护**没有放宽**（用户删除路径仍拒绝，见 attach-import-flow 第 6 条）。
//   C：已经停在 applying 的 journal（含设备上旧入账顺序的那份）下次启动必须结清为 rolled-back，且每一项撤销幂等。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/attach-import-rollback.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { buildFixtureArchive, createEnv, hd, readJournal, rows, runImport, tableCounts } from './attach-import-harness.mjs'

const fixture = await buildFixtureArchive()

/** 导入前库里已有一个带附件的会话：回滚必须回到「它还在、其余都没有」。 */
const seedPreExisting = async (env) => {
  const data = new TextEncoder().encode('pre-existing original')
  const sha = (await import('node:crypto')).createHash('sha256').update(data).digest('hex')
  const id = `att:${sha}`
  await env.attachmentPorts.writeMeta({ id, name: 'pre.txt', mimeType: 'text/plain', size: data.byteLength, sha256: sha })
  await env.sessionStore.saveSession({
    id: 'pre-1',
    title: '导入前就有的会话',
    createdAt: 5,
    updatedAt: 5,
    rootMessageId: 'pm1',
    messages: [
      {
        id: 'pm1',
        role: 'user',
        content: '旧消息',
        createdAt: 5,
        files: [{ id, serverId: null, name: 'pre.txt', mimeType: 'text/plain', size: data.byteLength, isImage: false }],
      },
    ],
  })
  await env.attachmentPorts.writeOriginal(id, data)
}

/** 全库快照：行内容一并比对（不只是行数）。 */
const snapshot = async (env) => ({
  counts: await tableCounts(env.driver),
  sessions: await rows(env.driver, 'SELECT id, title FROM sessions ORDER BY id'),
  messages: await rows(env.driver, 'SELECT message_key, content FROM messages ORDER BY message_key'),
  refs: await rows(env.driver, 'SELECT session_id, message_key, ordinal, attachment_id FROM message_attachments ORDER BY message_key, ordinal'),
  metas: await rows(env.driver, 'SELECT id, name, size, payload FROM attachment_meta ORDER BY id'),
  objects: await rows(env.driver, 'SELECT attachment_id, sha256, byte_length FROM file_objects ORDER BY attachment_id'),
})

const failing = async (env, entries) => {
  try {
    await runImport(env, entries)
  } catch (error) {
    return error
  }
  assert.fail('注入失败后导入应当抛错')
}

test('ATTACH-ROLLBACK-1 | 第 2 个附件的 writeOriginal 注入失败：会话 / 消息 / 引用 / 元数据 / 原件全部回到导入前，journal = rolled-back', async () => {
  let calls = 0
  const env = await createEnv({
    attachmentWrap: (ports) => ({
      ...ports,
      writeOriginal: async (id, bytes) => {
        calls += 1
        if (calls === 2) {
          throw new Error('注入：第 2 个原件写入失败')
        }
        return ports.writeOriginal(id, bytes)
      },
    }),
  })
  await seedPreExisting(env)
  const before = await snapshot(env)
  assert.equal(before.counts.sessions, 1)

  const error = await failing(env, fixture.entries)
  assert.equal(error.name, 'HistoryError')
  assert.equal(error.detail.rollback, 'ok', `回滚被误报：${JSON.stringify(error.detail)}`)
  assert.match(error.detail.reason, /注入：第 2 个原件写入失败/)
  assert.equal(calls, 2, '应当在第 2 个原件处失败（此前已写下第 1 个原件）')

  assert.deepEqual(await snapshot(env), before)
  const journal = await readJournal(env)
  assert.equal(journal.state, 'rolled-back', `journal 停在 ${journal.state}：${journal.note ?? ''}`)
})

test('ATTACH-ROLLBACK-2 | 第 2 个会话的 saveSession 注入失败：同样全部回到导入前，journal = rolled-back', async () => {
  let calls = 0
  const env = await createEnv({
    sessionStoreWrap: (store) => ({
      ...store,
      saveSession: async (session) => {
        calls += 1
        if (calls === 2 + 1) {
          // +1：seedPreExisting 已经存过一次
          throw new Error('注入：会话写入失败')
        }
        return store.saveSession(session)
      },
    }),
  })
  await seedPreExisting(env)
  const before = await snapshot(env)

  const error = await failing(env, fixture.entries)
  assert.match(error.detail.reason, /注入：会话写入失败/)
  assert.equal(error.detail.rollback, 'ok')
  assert.deepEqual(await snapshot(env), before)
  assert.equal((await readJournal(env)).state, 'rolled-back')
})

/**
 * 造出「设备上的那份」：导入全部写进主库后失败，且回滚时所有删除都失败（`ctl.broken`），
 * journal 因此停在 applying、主库保持「导入已落库」。之后 `ctl.broken = false` 模拟下次启动。
 */
const stuckApplying = async () => {
  const ctl = { broken: false }
  const guard = (name, fn) => async (...args) => {
    if (ctl.broken) {
      throw new Error(`注入：${name} 失败（回滚期间）`)
    }
    return fn(...args)
  }
  const env = await createEnv({
    hook: async (step) => {
      if (step === 'verify-readback') {
        ctl.broken = true
        throw new Error('注入：回读核对处失败')
      }
    },
    sessionStoreWrap: (store) => ({ ...store, deleteSession: guard('deleteSession', store.deleteSession) }),
    attachmentWrap: (ports) => ({
      ...ports,
      deleteMeta: guard('deleteMeta', ports.deleteMeta),
      deleteOriginal: guard('deleteOriginal', ports.deleteOriginal),
    }),
  })
  await seedPreExisting(env)
  const before = await snapshot(env)
  const error = await failing(env, fixture.entries)
  return { env, ctl, before, error }
}

test('ATTACH-ROLLBACK-3 | 回滚残留不被误报：撤销失败时 HistoryError.detail.rollback = failed，journal 保持 applying 并带原因', async () => {
  const { env, error } = await stuckApplying()
  assert.equal(error.detail.rollback, 'failed', `残留被报成 ${error.detail.rollback}`)
  assert.match(error.detail.reason, /回读核对处失败/)
  assert.match(error.detail.reason, /回滚有残留/)
  const journal = await readJournal(env)
  assert.equal(journal.state, 'applying')
  // 主库此刻带着整份导入（回滚没撤成）：结清之前要让用户知道，而不是装作干净
  assert.equal((await tableCounts(env.driver)).sessions, 4)
})

test('ATTACH-ROLLBACK-4 | 已停在 applying 的 journal，下次启动结清：撤销顺序是 原件 → 会话 → 元数据，全库回到导入前，journal = rolled-back', async () => {
  const { env, ctl, before } = await stuckApplying()
  ctl.broken = false
  const settled = await hd.settlePendingImport(env.recovery)
  assert.equal(settled.state, 'rolled-back')
  assert.deepEqual(await snapshot(env), before)
  assert.equal((await readJournal(env)).state, 'rolled-back')
  // 再结清一次：幂等 no-op
  const again = await hd.settlePendingImport(env.recovery)
  assert.notEqual(again.state, 'applying')
  assert.deepEqual(await snapshot(env), before)
})

test('ATTACH-ROLLBACK-5 | 设备上旧入账顺序（会话 → 元数据 → 原件）的 journal，引用仍在时也能结清', async () => {
  const { env, ctl, before } = await stuckApplying()
  // 新版本按「元数据 → 会话 → 原件」入账；把记录改回旧版本的入账顺序（设备上那份 journal 的形状）
  const recordPath = (await env.memory.port.list()).find((path) => path.endsWith('record.json'))
  assert.ok(recordPath, '找不到撤销记录')
  const record = JSON.parse(new TextDecoder().decode(await env.memory.port.readBytes(recordPath)))
  const rank = { session: 0, 'attachment-meta': 1, 'attachment-original': 2 }
  record.entries.sort((a, b) => rank[a.kind] - rank[b.kind])
  assert.equal(record.entries[0].kind, 'session')
  await env.memory.port.writeBytes(recordPath, new TextEncoder().encode(JSON.stringify(record)))

  ctl.broken = false
  const settled = await hd.settlePendingImport(env.recovery)
  assert.equal(settled.state, 'rolled-back')
  assert.deepEqual(await snapshot(env), before)
  assert.equal((await readJournal(env)).state, 'rolled-back')
})

test('ATTACH-ROLLBACK-6 | 半回滚状态结清幂等：会话已删且元数据残留（引用 0）/ 会话与元数据都已删 / 原件已删而会话还在，重试都成功，journal = rolled-back', async () => {
  for (const variant of ['session-gone-meta-left', 'everything-gone', 'originals-gone-session-left']) {
    const { env, ctl, before } = await stuckApplying()
    ctl.broken = false
    if (variant !== 'originals-gone-session-left') {
      // 会话已被删（连同引用），其余按变体
      for (const id of ['fx-s1', 'fx-s2', 'fx-s3']) {
        await env.sessionStore.deleteSession(id)
      }
    }
    if (variant === 'session-gone-meta-left') {
      // 无人引用后，元数据 / 原件应当仍在或已被「无引用清理」带走；这里强制把元数据写回，造出「元数据还在、引用 0」
      for (const att of fixture.atts) {
        await env.attachmentPorts.writeMeta({ id: att.id, name: att.name, mimeType: att.mimeType, size: att.size, sha256: att.sha256 })
      }
      assert.equal((await tableCounts(env.driver)).message_attachments, 1, '只剩导入前就有的那条引用')
    }
    if (variant === 'originals-gone-session-left') {
      // 只删元数据与原件行，会话还在
      for (const att of fixture.atts) {
        await env.attachmentPorts.deleteOriginal(att.id)
      }
    }
    const settled = await hd.settlePendingImport(env.recovery)
    assert.equal(settled.state, 'rolled-back', `${variant}: 结清未成功`)
    assert.deepEqual(await snapshot(env), before, `${variant}: 结清后没回到导入前`)
    assert.equal((await readJournal(env)).state, 'rolled-back', `${variant}: journal 没落成 rolled-back`)
  }
})

test('ATTACH-ROLLBACK-7 | 撤销三项各自幂等：对不存在的会话 / 元数据 / 原件重复撤销不抛错', async () => {
  const env = await createEnv()
  const ghost = 'att:' + 'f'.repeat(64)
  for (let round = 0; round < 2; round += 1) {
    await env.sessionStore.deleteSession('不存在的会话')
    await env.attachmentPorts.deleteMeta(ghost)
    await env.attachmentPorts.deleteOriginal(ghost)
  }
  assert.deepEqual(await tableCounts(env.driver), { sessions: 0, messages: 0, message_attachments: 0, attachment_meta: 0, file_objects: 0 })
})

test('ATTACH-ROLLBACK-8 | 外键 ON 的驱动配置下，注入失败的回滚同样干净（与外键 OFF 结果一致）', async () => {
  const results = []
  for (const foreignKeys of ['off', 'on']) {
    let calls = 0
    const env = await createEnv({
      foreignKeys,
      attachmentWrap: (ports) => ({
        ...ports,
        writeOriginal: async (id, bytes) => {
          calls += 1
          if (calls === 3) {
            throw new Error('注入：第 3 个原件写入失败')
          }
          return ports.writeOriginal(id, bytes)
        },
      }),
    })
    await seedPreExisting(env)
    const before = await snapshot(env)
    const error = await failing(env, fixture.entries)
    assert.equal(error.detail.rollback, 'ok', `fk=${foreignKeys}`)
    assert.deepEqual(await snapshot(env), before, `fk=${foreignKeys}`)
    assert.equal((await readJournal(env)).state, 'rolled-back', `fk=${foreignKeys}`)
    results.push(JSON.stringify(await snapshot(env)))
  }
  assert.equal(results[0], results[1])
})
