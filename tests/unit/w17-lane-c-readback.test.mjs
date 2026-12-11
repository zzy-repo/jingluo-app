// [layer: unit | 依赖: node:sqlite（真 SQLite）+ 内存提取结果 | 耗时: <5s]
//
// C 线（3/5）：**读回校验**。
//
// 「迁移成功」必须等于「用户按读路径能看到原来那些会话」。这条用例故意**篡改主库**
// 再读回，证明校验真的能查出坏（否则它就只是个 `return true`）：
//
//   [1] 正常迁移后 7 项校验全绿（含摘要读路径）；
//   [2] 删掉一个块 → `readback-message-content` 失败并指名消息；
//   [3] 交换两条消息的 ordinal → 顺序错被查出（顺序是内容的一部分）；
//   [4] 改掉原件字节 → `readback-original-sha256` 失败；
//   [5] `MESSAGE_KEY_SEPARATOR` 的真实值就是 U+001F（不是 6 个字符的字面量），
//       两个文件里都只写了一次转义 —— 这条同时钉住「拼错分隔符 → blocks/files 读不回来」。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

import { installTsResolve } from '../helpers/dom-env.mjs'
import { createNativeEnv, NATIVE_FILE_SHA256, S1, S2, T0 } from '../helpers/native-migration-env.mjs'

installTsResolve()

const TARGET_APPLY = 'packages/infrastructure/src/migration/bridge/targetApply.ts'
const REPOSITORY = 'packages/infrastructure/src/storage/sqlite/repository.ts'

/** 迁移一次，再按 staging 里实际写下的那些行组成「期望」。 */
const migratedEnv = async () => {
  const env = await createNativeEnv()
  const outcome = await env.modules.nativeRuntime.migrateLegacySourceToMain(await env.createRuntime())
  assert.equal(outcome.status, 'migrated', JSON.stringify(outcome))
  const expected = {
    sessions: env.staging.rowsOf('sessions'),
    originals: env.staging.rowsOf('attachments').map((row) => ({ id: row.id, sha256: row.sha256, bytes: row.bytes })),
  }
  return { env, expected, outcome }
}

test('[1] 正常迁移后读回校验全绿（7 项）', async () => {
  const { env, expected } = await migratedEnv()
  const report = await env.modules.readBack.verifyTargetReadBack({
    readBack: env.readBack,
    checksum: env.checksum,
    expected,
  })
  assert.equal(report.ok, true, JSON.stringify(report))
  assert.deepEqual(
    report.checks.map((check) => check.id),
    [
      'readback-session-present',
      'readback-session-envelope',
      'readback-message-content',
      'readback-branch',
      'readback-attachment-refs',
      'readback-original-sha256',
      'readback-session-summaries',
    ],
  )
  assert.equal(report.checks.every((check) => check.ok), true)
})

test('[2] 删掉一个块：读回查出「消息内容不一致」并指名消息', async () => {
  const { env, expected } = await migratedEnv()
  await env.driver.exec("DELETE FROM message_blocks WHERE payload LIKE '%opaque-future-block%'")
  const report = await env.modules.readBack.verifyTargetReadBack({ readBack: env.readBack, checksum: env.checksum, expected })
  assert.equal(report.ok, false)
  const failing = report.checks.filter((check) => !check.ok).map((check) => check.id)
  assert.deepEqual(failing, ['readback-message-content'])
  const detail = report.checks.find((check) => check.id === 'readback-message-content').detail
  assert.match(detail, /s1#1/, `必须指名是哪条消息：${detail}`)
})

test('[3] 交换两条消息的顺序：读回查出顺序错', async () => {
  const { env, expected } = await migratedEnv()
  // 先看一下真实 ordinal，再对调（不猜列值）
  const rows = await (await env.driver.prepare('SELECT id, ordinal FROM messages ORDER BY ordinal')).all()
  assert.equal(rows.length, 2)
  const swap = await env.driver.prepare('UPDATE messages SET ordinal = ? WHERE id = ?')
  // 三步换位：`(session_id, ordinal)` 上有唯一约束，直接对调会撞中间态。
  await swap.run([999, rows[0].id])
  await swap.run([rows[0].ordinal, rows[1].id])
  await swap.run([rows[1].ordinal, rows[0].id])
  const report = await env.modules.readBack.verifyTargetReadBack({ readBack: env.readBack, checksum: env.checksum, expected })
  assert.equal(report.ok, false)
  assert.equal(report.checks.find((check) => check.id === 'readback-message-content').ok, false)
})

test('[4] 改掉原件字节：读回查出 sha256 对不上', async () => {
  const { env, expected } = await migratedEnv()
  const tampered = new Uint8Array([4, 5, 7])
  const columns = await (await env.driver.prepare('PRAGMA table_info(file_objects)')).all()
  if (columns.some((column) => column.name === 'bytes')) {
    const statement = await env.driver.prepare('UPDATE file_objects SET bytes = ? WHERE attachment_id = ?')
    await statement.run([tampered, 'att1'])
  } else {
    const statement = await env.driver.prepare('UPDATE file_objects SET byte_length = ? WHERE attachment_id = ?')
    await statement.run([tampered.byteLength + 1, 'att1'])
  }
  const report = await env.modules.readBack.verifyTargetReadBack({ readBack: env.readBack, checksum: env.checksum, expected })
  assert.equal(report.ok, false)
  const originalCheck = report.checks.find((check) => check.id === 'readback-original-sha256')
  assert.equal(originalCheck.ok, false, JSON.stringify(report.checks))
  assert.match(originalCheck.detail, /att1/)
})

test('[5] MESSAGE_KEY_SEPARATOR 是真正的 U+001F，且两处都只写一次转义', async () => {
  const env = await createNativeEnv()
  const key = env.modules.bridge.messageKeyOf('s1', 'm1')
  // 's1' + U+001F + 'm1' = 5 个字符；写成 6 字符字面量时是 's1' + 6 个可见字符 + 'm1' = 10。
  assert.equal(key.length, 5, `message_key 必须是 s1 + 分隔符 + m1（5 个字符），实际 ${JSON.stringify(key)}`)
  assert.equal(key.charCodeAt(2), 0x1f, '分隔符必须是 U+001F 这个单字符')
  assert.equal(env.modules.bridge.MESSAGE_KEY_SEPARATOR, '\u001f')

  // 源码里应该是「反斜杠 + u001f」（TS 转义 → 运行期单字符）；
  // 若写成双反斜杠，运行期得到的是 6 个字符的字面量，`message_key` 就永远拼不上。
  const escaped = '\\u001f'
  for (const file of [TARGET_APPLY, REPOSITORY]) {
    const text = readFileSync(file, 'utf8')
    assert.equal(text.includes(escaped), true, `${file} 应含 ${JSON.stringify(escaped)} 转义`)
    assert.equal(text.includes(`\\${escaped}`), false, `${file} 不许出现双反斜杠形式`)
    assert.equal(/\\u001f/i.test(text), true)
    assert.equal(text.includes('\\\\u001f'), false)
  }
})
