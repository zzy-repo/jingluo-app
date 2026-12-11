// [layer: unit | 依赖: fake-indexeddb（缺失时本文件直接失败，不 skip） | 耗时: <5s]
//
// W4-D · KD-FILE-ORPHAN-ON-REPLACE 的修复回归（src/services/chat/db.ts）。
//   会话再保存时去掉了附件引用 → 旧原件必须随之清理；但**仍被任何其他会话引用**的原件一个都不许删
//   （数据安全：误删比孤儿严重得多）。
//   node --import ./tests/helpers/injected.mjs tests/unit/w4d-file-orphan-gc.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { installTsResolve } from '../helpers/dom-env.mjs'

installTsResolve()
await import('fake-indexeddb/auto')

const { openDB } = await import('idb')
const db = await import('../../src/services/chat/db.ts')

/** 每个用例前清空三个正式 store（独立连接，不动 db.ts 内部缓存的连接）。 */
const reset = async () => {
  await db.loadSessionSummaries()
  const raw = await openDB('chat-demo')
  for (const store of ['sessions', 'sessionSummaries', 'files']) {
    await raw.clear(store)
  }
  raw.close()
}

const blob = (byte, size = 8) => new Blob([Uint8Array.from({ length: size }, () => byte)], { type: 'image/png' })
const exists = async (id) => (await db.loadFile(id)) !== undefined
const session = (id, fileIds) => ({
  id,
  title: `t-${id}`,
  createdAt: 1,
  updatedAt: 2,
  messages: [{ id: `m-${id}`, role: 'user', content: 'x', createdAt: 1, files: fileIds.map((fileId) => ({ id: fileId, mimeType: 'image/png' })) }],
})

test('去引用即清理：再保存时去掉附件引用，原件当场删除（不必等删会话）', async () => {
  await reset()
  await db.saveSession(session('s', ['f1']), [{ id: 'f1', blob: blob(1) }])
  assert.equal(await exists('f1'), true)

  await db.saveSession(session('s', []))
  assert.equal(await exists('f1'), false, '旧引用集合 − 新引用集合 里的原件必须清理')

  // 删会话这条老路径仍然生效（幂等，不报错）
  await db.deleteSession('s')
  assert.equal(await exists('f1'), false)
})

test('共用原件：还有一个会话引用就绝不删，最后一个引用消失时才清理', async () => {
  await reset()
  await db.saveSession(session('a', ['shared', 'only-a']), [
    { id: 'shared', blob: blob(2) },
    { id: 'only-a', blob: blob(3) },
  ])
  await db.saveSession(session('b', ['shared']), [])
  assert.equal(await exists('shared'), true)

  // a 去掉 shared：b 还引用着 → 必须保留；only-a 没人引用 → 清理
  await db.saveSession(session('a', []))
  assert.equal(await exists('shared'), true, '仍被 b 引用，不许删')
  assert.equal(await exists('only-a'), false)
  assert.deepEqual(new Uint8Array(await (await db.loadFile('shared')).arrayBuffer()), new Uint8Array(8).fill(2))

  // b 也去掉 → 最后一个引用消失 → 清理
  await db.saveSession(session('b', []))
  assert.equal(await exists('shared'), false)
})

test('同会话重复保存同一批引用：引用没变，原件不动（也不误删）', async () => {
  await reset()
  const withFile = session('s', ['f1'])
  await db.saveSession(withFile, [{ id: 'f1', blob: blob(4) }])
  await db.saveSession(session('s', ['f1']))
  assert.equal(await exists('f1'), true)
  await db.saveSession(session('s', ['f1']), [{ id: 'f1', blob: blob(5, 12) }])
  assert.equal(await exists('f1'), true)
  const bytes = new Uint8Array(await (await db.loadFile('f1')).arrayBuffer())
  assert.equal(bytes.length, 12, '同 id 再保存以后写入的为准')
})

test('files[] 里传了但会话没引用：保存不写引用，也不会因为「不在新引用集合」被误删', async () => {
  await reset()
  await db.saveSession(session('s', []), [{ id: 'stray', blob: blob(6) }])
  assert.equal(await exists('stray'), true, '它不是「旧引用」，不该被 GC 顺手删掉')
  await db.saveSession(session('s', []), [])
  assert.equal(await exists('stray'), true)
})

test('首次保存（没有旧摘要）：不触发任何删除', async () => {
  await reset()
  await db.saveSession(session('preexisting', ['other']), [{ id: 'other', blob: blob(7) }])
  await db.saveSession(session('fresh', ['f1']), [{ id: 'f1', blob: blob(7) }])
  assert.equal(await exists('other'), true)
  assert.equal(await exists('f1'), true)
})

test('被其他会话摘要引用但本会话不再引用：不删（跨会话判定按 fileIds 索引）', async () => {
  await reset()
  await db.saveSession(session('a', ['f1']), [{ id: 'f1', blob: blob(8) }])
  await db.saveSession(session('b', ['f1']))
  // a 换成 f2：f1 仍被 b 引用 → 保留；f2 是新写入的 → 存在
  await db.saveSession(session('a', ['f2']), [{ id: 'f2', blob: blob(9) }])
  assert.equal(await exists('f1'), true)
  assert.equal(await exists('f2'), true)
  const summaries = await db.loadSessionSummaries()
  assert.deepEqual(summaries.map((s) => s.id).sort(), ['a', 'b'])
})
