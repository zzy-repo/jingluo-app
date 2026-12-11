// [layer: unit | 依赖: fake-indexeddb | 耗时: <15s]
// P3-h：演进兼容矩阵 · 存储往返 / 导出 / 加密外壳（E02/E07/E09/E10）。
// 已保留（回归保护）：存储层对未知字段逐字保留；导出不改字节；加密外壳逐字节还原；拒绝不污染。
// W4-A 已修：KD-H5 由「断言现状：导出丢弃未知内容」改成「断言保留」—— 导出一趟再导出，
//   未知会话 / 消息 / 块 / 附件字段与未知片段类型逐字节写回，与原始归档完全一致。
//   node --import ./tests/helpers/injected.mjs tests/unit/p3h-roundtrip-preserve.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { importInto, rawDump, rejectsWithKey, setupP3hEnv, unpack } from '../helpers/p3h-env.mjs'
import { createNodePort } from '../helpers/p3g-node-port.mjs'
import { archiveOf, unknownRichSession } from '../fixtures/p3h/archive.mjs'
import { UNKNOWN_MARKERS, unknownLocalSession } from '../fixtures/p3h/sessions.mjs'
import { message, sessionFile } from '../fixtures/domain05/archive.mjs'

const env = await setupP3hEnv()
const enc = await import('../../src/services/chat/history/encryptedArchive.ts')
const ITER = enc.MIN_PBKDF2_ITERATIONS
const plain = (v) => JSON.parse(JSON.stringify(v))

/** 内存 fake（与 IDB 同合同：结构化克隆存取）。lossy=true 是负控：按已知字段白名单重建，丢未知内容。 */
const makeFake = ({ lossy = false } = {}) => {
  const rows = new Map()
  const known = ['id', 'title', 'createdAt', 'updatedAt', 'pinnedAt', 'rootMessageId', 'messages']
  const keep = (s) => (lossy ? Object.fromEntries(known.filter((k) => k in s).map((k) => [k, s[k]])) : s)
  return {
    saveSession: async (s) => { rows.set(s.id, structuredClone(keep(s))) },
    loadSession: async (id) => (rows.has(id) ? structuredClone(rows.get(id)) : undefined),
  }
}
const idbRepo = { saveSession: (s) => env.db.saveSession(s), loadSession: (id) => env.db.loadSession(id) }

/** 关键断言：存→取后与原值深度相等（未知字段、未知块、未知附件字段全在内）。 */
const assertPreservedThrough = async (repo, session) => {
  await repo.saveSession(session)
  assert.deepEqual(await repo.loadSession(session.id), plain(session))
}

test('存储合同：未知会话/消息/块/附件字段经 fake 与 IDB(db.ts) save→load 深度相等', async () => {
  await env.resetStores()
  await assertPreservedThrough(makeFake(), unknownLocalSession('ev-fake'))
  await assertPreservedThrough(idbRepo, unknownLocalSession('ev-idb'))
})

test('负控：丢未知字段的 fake 必须让同一断言变红', async () => {
  await assert.rejects(() => assertPreservedThrough(makeFake({ lossy: true }), unknownLocalSession('ev-lossy')))
})

test('存储往返后再 save→load（二次往返）仍深度相等，且重复 save 幂等', async () => {
  await env.resetStores()
  const original = unknownLocalSession('ev-twice')
  await env.db.saveSession(original)
  const first = await env.db.loadSession('ev-twice')
  await env.db.saveSession(first)
  await env.db.saveSession(first)
  assert.deepEqual(await env.db.loadSession('ev-twice'), plain(original))
  assert.equal((await env.db.loadSessionSummaries()).length, 1)
})

test('KD-H5 导出：导入收下的未知会话/消息/块/附件字段与未知片段类型，再导出时逐字节写回', async () => {
  await env.resetStores()
  // 原始归档 → 导入 → 再导出：导出包里的会话 JSON 必须与原始归档完全一致（含全部未知内容）
  const original = await unpack(env, archiveOf([unknownRichSession('ev-exp')]))
  const { skipped } = await importInto(env, archiveOf([unknownRichSession('ev-exp')]))
  assert.deepEqual(skipped, [], '保留 = 没有任何东西被跳过')
  const again = await unpack(env, await env.exportArchive([await env.db.loadSession('ev-exp')]))
  assert.equal(again['chat_sessions/ev-exp.json'], original['chat_sessions/ev-exp.json'])
  const file = again['chat_sessions/ev-exp.json']
  for (const marker of ['future_session_field', 'future_msg_field', 'FUTURE_AUDIO', 'blob:audio-1', 'future_think_field', 'future_resp_field']) {
    assert.ok(file.includes(marker), `${marker} 必须原样写回导出`)
  }
})

test('KD-H5 负控：把本地会话上的 archiveExtras 抹掉，同一「写回」断言必须变红', async () => {
  const drop = ({ archiveExtras, ...rest }) => rest
  const stripped = unknownLocalSession('ev-strip')
  const broken = {
    ...drop(stripped),
    messages: stripped.messages.map((message) => ({
      ...drop(message),
      ...(message.blocks
        ? { blocks: message.blocks.filter((block) => block.type !== 'opaque').map(drop) }
        : {}),
    })),
  }
  const entries = await unpack(env, await env.exportArchive([broken]))
  const text = Object.values(entries).join('\n')
  for (const marker of UNKNOWN_MARKERS) {
    assert.ok(!text.includes(marker), `负控：抹掉旁路槽后 ${marker} 必然不在导出里`)
  }
})

test('E07 导出范围：只含所选会话；本地会话夹带的密钥/诊断类未知字段不外泄', async () => {
  const a = { ...unknownLocalSession('sel-a'), apiKey: 'sk-SECRET-1', diagnostics: { token: 'tok-SECRET-2' } }
  const b = unknownLocalSession('sel-b')
  const entries = await unpack(env, await env.exportArchive([a, b], { sessionIds: ['sel-a'] }))
  assert.deepEqual(Object.keys(entries).filter((p) => p.startsWith('chat_sessions/')), ['chat_sessions/sel-a.json'])
  const text = Object.values(entries).join('\n')
  assert.ok(!text.includes('SECRET') && !text.includes('sel-b'))
  assert.ok(!('user.json' in entries))
})

test('负控：E07 泄漏扫描对真泄漏敏感（把密钥塞进归档会被抓到）', async () => {
  const entries = await unpack(env, await env.exportArchive([{ ...unknownLocalSession('sel-n'), title: 'sk-SECRET-1' }]))
  assert.ok(Object.values(entries).join('\n').includes('SECRET'))
})

const richKnownArchive = () => archiveOf([sessionFile({
  id: 'known-rich',
  messages: [
    message(1, null, 'USER', '搜一下'),
    message(2, 1, 'ASSISTANT', '', { fragments: [
      { type: 'THINK', content: '想', elapsed_secs: 2 },
      { type: 'TOOL_SEARCH', queries: ['q'], status: 'FINISHED', results: [{ url: 'https://a.test/', title: 'A', snippet: 's', published_at: null, site_name: null }] },
      { type: 'READ_LINK', results: [{ signature: 'sig', url: 'https://a.test/', title: 'A' }] },
      { type: 'RESPONSE', content: '结果 🙂' },
    ] }),
    message(3, 2, 'USER', '再来'),
    message(4, 1, 'ASSISTANT', '另一分支'),
  ],
})])

const exportJson = async (blob) => {
  const entries = await unpack(env, blob)
  return Object.fromEntries(Object.entries(entries).filter(([p]) => p.endsWith('.json')))
}
const regen = async (file) => {
  await env.resetStores()
  await importInto(env, file)
  const sessions = await Promise.all((await env.db.loadSessionSummaries()).map((s) => env.db.loadSession(s.id)))
  return env.exportArchive(sessions)
}

test('已保留内容的固定点：导入→导出→导入→导出，第 2 代与第 3 代 JSON 逐字节相等；manifest 为当前版本', async () => {
  const gen1 = await regen(richKnownArchive())
  const gen2 = await regen(new File([gen1], 'g1.zip'))
  const [j1, j2] = [await exportJson(gen1), await exportJson(gen2)]
  assert.deepEqual(j2, j1)
  assert.equal(JSON.parse(j2['manifest.json']).export_format_version, 3)
  assert.ok(j2['chat_sessions/known-rich.json'].includes('"signature":"sig"'))
})

test('最小 v3 归档（可选字段全缺省）：导入无损、导出符合当前版本且不伪造 lineage/author', async () => {
  const minimal = sessionFile({ id: 'mini' })
  delete minimal.title
  minimal.title = null
  const json = await exportJson(await regen(archiveOf([minimal])))
  assert.equal(JSON.parse(json['manifest.json']).export_format_version, 3)
  assert.ok(!/origin|lineage|author|owner/i.test(json['chat_sessions/mini.json']))
  assert.equal(JSON.parse(json['chat_sessions/mini.json']).messages[1].fragments[0].content, 'mini 的回答')
})

test('负控：丢内容的转换必须让固定点断言变红', async () => {
  const gen1 = await regen(richKnownArchive())
  const j1 = await exportJson(gen1)
  const lossy = j1['chat_sessions/known-rich.json'].replace('"signature":"sig"', '"signature":""')
  assert.notEqual(lossy, j1['chat_sessions/known-rich.json'])
  assert.throws(() => assert.deepEqual(lossy, j1['chat_sessions/known-rich.json']))
})

test('E02 重复导入同一归档（merge）：id 映射稳定、不重复；同标题不同 id 并存；skip 保留本地', async () => {
  await env.resetStores()
  const mk = (id, title) => ({ ...sessionFile({ id }), title })
  const file = () => archiveOf([mk('dup-a', '同名'), mk('dup-b', '同名')])
  const first = await importInto(env, file(), 'merge')
  assert.equal(first.plan.added, 2)
  const snapshot = plain(await rawDump())
  const second = await importInto(env, file(), 'merge')
  assert.deepEqual([second.plan.added, second.plan.overwritten, second.plan.skipped], [0, 2, 0])
  assert.deepEqual(plain(await rawDump()), snapshot, '幂等：二次导入后数据逐字相同')
  const third = await importInto(env, file(), 'skip')
  assert.deepEqual([third.plan.added, third.plan.skipped], [0, 2])
  const ids = (await env.db.loadSessionSummaries()).map((s) => s.id).sort()
  assert.deepEqual(ids, ['dup-a', 'dup-b'])
})

test('负控：E02 幂等断言对重复写入敏感（导入不同内容后快照必须变化）', async () => {
  await env.resetStores()
  await importInto(env, archiveOf([sessionFile({ id: 'dup-a' })]), 'merge')
  const snapshot = plain(await rawDump())
  await importInto(env, archiveOf([sessionFile({ id: 'dup-a', title: '改了' })]), 'merge')
  assert.notDeepEqual(plain(await rawDump()), snapshot)
})

const sealRoundtrip = async (zip) => enc.decryptArchive(await enc.encryptArchive(zip, 'pw-h', createNodePort(), { iterations: ITER }), 'pw-h', createNodePort())

test('加密外壳：含未知内容的归档 encrypt→decrypt 逐字节还原（外壳不改写任何未知内容）', async () => {
  const file = archiveOf([unknownRichSession('enc-1')])
  const zip = new Uint8Array(await file.arrayBuffer())
  const back = await sealRoundtrip(zip)
  assert.deepEqual(Buffer.from(back), Buffer.from(zip))
  const json = await exportJson(new File([back], 'b.zip'))
  assert.ok(json['chat_sessions/enc-1.json'].includes('FUTURE_AUDIO'))
  assert.ok(json['chat_sessions/enc-1.json'].includes('future_session_field'))
})

test('加密外壳 + 导入：解密后与明文路径导入结果一致；未来版本包经外壳后同样结构化拒绝且不污染', async () => {
  await env.resetStores()
  const fileOf = (version) => archiveOf([unknownRichSession('enc-2')], { version })
  const viaPlain = await importInto(env, fileOf(3)).then(async () => plain(await env.db.loadSession('enc-2')))
  await env.resetStores()
  const zip = await sealRoundtrip(new Uint8Array(await fileOf(3).arrayBuffer()))
  await importInto(env, new File([zip], 'd.zip'))
  assert.deepEqual(plain(await env.db.loadSession('enc-2')), viaPlain)
  const before = JSON.stringify(await rawDump())
  const future = await sealRoundtrip(new Uint8Array(await fileOf(4).arrayBuffer()))
  await rejectsWithKey(assert, env, () => importInto(env, new File([future], 'f.zip')), 'backupNewerVersion')
  assert.equal(JSON.stringify(await rawDump()), before)
})

test('负控：错误口令不得还原明文（外壳断言对篡改敏感）', async () => {
  const zip = new Uint8Array(await archiveOf([unknownRichSession('enc-3')]).arrayBuffer())
  const sealed = await enc.encryptArchive(zip, 'pw-h', createNodePort(), { iterations: ITER })
  await assert.rejects(() => enc.decryptArchive(sealed, 'wrong', createNodePort()))
})

test('负控：暂存未清理时 rawDump 会变化（「不污染」断言对污染敏感）', async () => {
  await env.resetStores()
  const before = JSON.stringify(await rawDump())
  await env.db.clearStaging()
  await assert.rejects(() => env.importArchive(archiveOf([unknownRichSession('half'), { ...sessionFile({ id: 'bad' }), updated_at: 'x' }])))
  assert.notEqual(JSON.stringify(await rawDump()), before)
  await env.db.clearStaging()
})
