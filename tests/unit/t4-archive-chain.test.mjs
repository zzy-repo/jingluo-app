// [layer: unit | 依赖: fake-indexeddb | 耗时: <30s]
// T4 · P3 跨模块集成链路 1：加密归档全链路
//   exportArchive → encryptArchive → decryptArchive → importArchive → db.ts(IDB) → loadSession/loadFile
// 结论口径：加密外壳逐字节无损；已知内容与附件字节全程无损；未知字段见 KD-H5（导出侧丢弃）。
//   node --experimental-transform-types --import ./tests/helpers/injected.mjs --test tests/unit/t4-archive-chain.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { importInto, rawDump, setupP3hEnv } from '../helpers/p3h-env.mjs'
import { archiveOf, unknownRichSession } from '../fixtures/p3h/archive.mjs'
import { UNKNOWN_MARKERS } from '../fixtures/p3h/sessions.mjs'
import { createNodePort } from '../helpers/p3g-node-port.mjs'

// p3h-env 就是「真实 db.ts + fake-indexeddb + 真实 history/*」的装配（只替了 errors.ts 与 @capacitor/core）
const env = await setupP3hEnv()
const enc = await import('../../src/services/chat/history/encryptedArchive.ts')
const ITER = enc.MIN_PBKDF2_ITERATIONS
const PASS = 't4-archive-pass'
const plain = (v) => JSON.parse(JSON.stringify(v))
const seal = (bytes) => enc.encryptArchive(bytes, PASS, createNodePort(), { iterations: ITER })
const unseal = (bytes) => enc.decryptArchive(bytes, PASS, createNodePort())
const T = 1_760_000_000_000

/** 真附件字节：PNG 魔数 + 全值域负载（逐字节可比）。 */
const attachmentBytes = (() => {
  const bytes = new Uint8Array(2048)
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  for (let i = 8; i < bytes.length; i += 1) { bytes[i] = (i * 37) & 0xff }
  return bytes
})()

const sessionWithImage = () => ({
  id: 't4-img',
  title: '带图会话 ✓',
  createdAt: T,
  updatedAt: T + 1,
  rootMessageId: 'u1',
  messages: [
    {
      id: 'u1', role: 'user', content: '看图 🙂', createdAt: T, parentId: null,
      files: [{ id: 'fimg', serverId: null, name: 'fimg.png', size: attachmentBytes.length, isImage: true, mimeType: 'image/png' }],
    },
    { id: 'a1', role: 'assistant', createdAt: T + 1, parentId: 'u1', model: 'deepseek-chat', prefix: false, status: 'done', blocks: [{ type: 'text', text: '收到' }] },
  ],
})

/** 明文路径导入一遍，作为「外壳路径」的对照基线。 */
const viaPlainPath = async (zip, id) => {
  await env.resetStores()
  await importInto(env, new File([zip], 'plain.zip'))
  return plain(await env.db.loadSession(id))
}

test('链路1-a 已知会话 + 真附件：export→encrypt→decrypt→import→IDB→load，字段与附件字节无损', async () => {
  await env.resetStores()
  const original = sessionWithImage()
  await env.db.saveSession(original, [{ id: 'fimg', blob: new Blob([attachmentBytes], { type: 'image/png' }) }])
  const zip = new Uint8Array(await (await env.exportArchive([original])).arrayBuffer())
  // 导出包里附件原件真的在（否则下面「字节无损」就只是比了个空）
  assert.ok(zip.length > attachmentBytes.length, '归档体积必须大于附件，说明图片条目被写进去了')

  const sealed = await seal(zip)
  assert.equal(enc.isEncryptedArchive(sealed), true)
  const sealedText = Buffer.from(sealed).toString('latin1')
  for (const needle of ['fimg.png', 't4-img', 'chat_sessions', 'PK\x03\x04']) {
    assert.ok(!sealedText.includes(Buffer.from(needle).toString('latin1')), `密文不得含明文痕迹 ${needle}`)
  }
  const back = await unseal(sealed)
  assert.deepEqual(Buffer.from(back), Buffer.from(zip), '加密外壳必须逐字节无损')

  const baseline = await viaPlainPath(zip, 't4-img')
  await env.resetStores()
  await importInto(env, new File([back], 'sealed.zip'))
  const loaded = await env.db.loadSession('t4-img')
  assert.deepEqual(plain(loaded), baseline, '经加密外壳导入的结果必须与明文路径逐字段相同')

  // 与原始数据的关键字段对齐 + 附件字节逐字节
  assert.notEqual(loaded.messages[0].id, 'u1', '现状：归档往返会把消息 id 重编号（归档里是数字 id）')
  assert.equal(loaded.rootMessageId, loaded.messages[0].id, 'rootMessageId 按新 id 重映射')
  assert.equal(loaded.id, original.id)
  assert.equal(loaded.title, original.title)
  assert.equal(loaded.messages[0].content, original.messages[0].content)
  assert.equal(loaded.messages[1].blocks.find((b) => b.type === 'text').text, '收到')
  const att = loaded.messages[0].files[0]
  assert.equal(att.name, 'fimg.png')
  const blob = await env.db.loadFile(att.id)
  assert.ok(blob, '导入后必须能按附件 id 取回原件')
  assert.equal(blob.type, 'image/png')
  assert.deepEqual(Buffer.from(new Uint8Array(await blob.arrayBuffer())), Buffer.from(attachmentBytes), '附件字节必须逐字节一致')
})

test('链路1-b 含未知内容的归档（P3-h 场景）：外壳不改写，导入结果与明文路径相同', async () => {
  const zip = new Uint8Array(await archiveOf([unknownRichSession('t4-unk')]).arrayBuffer())
  const baseline = await viaPlainPath(zip, 't4-unk')
  const sealed = await seal(zip)
  await env.resetStores()
  await importInto(env, new File([await unseal(sealed)], 'sealed-unk.zip'))
  const loaded = await env.db.loadSession('t4-unk')
  assert.deepEqual(plain(loaded), baseline, '未知内容的导入结果必须与明文路径一致（外壳零改写）')
})

test('链路1-c 现状：未知字段进得了 db，但 exportArchive 再导出时被丢弃（KD-H5，非外壳问题）', async () => {
  await env.resetStores()
  const zip = new Uint8Array(await archiveOf([unknownRichSession('t4-kd')]).arrayBuffer())
  await importInto(env, new File([await unseal(await seal(zip))], 'kd.zip'))
  const loaded = await env.db.loadSession('t4-kd')
  const stored = JSON.stringify(loaded)
  const keptInDb = UNKNOWN_MARKERS.filter((m) => stored.includes(m))
  const again = await env.exportArchive([loaded])
  const entries = []
  for await (const entry of env.readArchive(new File([again], 'x.zip'))) {
    const data = await env.readEntry(entry)
    entries.push(entry.path.endsWith('.json') ? await data.text() : '')
  }
  const exported = entries.join('\n')
  const keptInExport = UNKNOWN_MARKERS.filter((m) => exported.includes(m))
  // 断言“现状”，不是断言“正确”：这条 KD 修好后本用例应变红提醒更新
  assert.deepEqual(keptInExport, [], `现状：导出应丢弃全部未知字段（实际保留 ${keptInExport.join(',') || '无'}）`)
  assert.ok(stored.includes('t4-kd'), 'db 里至少有这条会话，说明不是整体丢了')
  // 把 db 侧实际留存情况留进输出，便于报告引用
  test.diagnostic?.(`db 侧保留的未知标记：${keptInDb.join(',') || '（无，导入转换阶段即已丢弃）'}`)
})

test('链路1-d 负控：错误口令 / 篡改密文必须拒绝，且现场数据零变化', async () => {
  await env.resetStores()
  const zip = new Uint8Array(await archiveOf([unknownRichSession('t4-bad')]).arrayBuffer())
  const sealed = await seal(zip)
  const before = JSON.stringify(await rawDump())
  await assert.rejects(() => enc.decryptArchive(sealed, 'wrong-pass', createNodePort()))
  const tampered = sealed.slice()
  tampered[tampered.length - 1] ^= 0xff
  await assert.rejects(() => enc.decryptArchive(tampered, PASS, createNodePort()))
  assert.equal(JSON.stringify(await rawDump()), before, '拒绝路径不得改动正式库')
  // 负控的负控：同一份密文用对口令必须能解开，否则「拒绝」证明不了任何事
  assert.deepEqual(Buffer.from(await unseal(sealed)), Buffer.from(zip))
})
