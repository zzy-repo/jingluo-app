// 会话存储（SessionRepository）合同套件 —— 与具体后端无关（IDB / 内存 fake / 后续 SQLite 适配器共用）。
// 本文件不 import src：被测对象通过 makeRepo() 注入，所以后续 SQLite 适配器直接 runRepositoryContract 即可。
//
// makeRepo() 每个用例调用一次，必须返回【空库】的：
//   { repo, capabilities, knownDefects?: string[], dispose?: () => Promise<void> }
//   repo = SessionRepository（loadSessionSummaries/loadSession/saveSession/pinSession/renameSession/deleteSession）
//          + loadFile(id): Promise<Blob | undefined>（读附件字节，合同要验证字节往返与删除后清理）
//   capabilities = RepositoryCapabilities（见 src/services/chat/storage/capabilities.ts，字段口径一致）
//   knownDefects = 该后端已知、尚未修复的缺陷编号（KD-*）；有则断言“现状行为”，修好后用例变红提醒更新。
// 规范编号：A=功能（13）、B=数据安全（14）、C=兼容演进（15）、D=audit/data.md 风险项。
import assert from 'node:assert/strict'

export const MIB = 1024 * 1024

const att = (id, extra = {}) => ({
  id, serverId: null, name: `${id}.png`, size: 3, isImage: true, mimeType: 'image/png', ...extra,
})
const user = (id, content, files = [], extra = {}) => ({
  id, role: 'user', content, files, createdAt: 1000, ...extra,
})
const asst = (id, extra = {}) => ({
  id, role: 'assistant', createdAt: 2000, model: 'deepseek-chat', prefix: false, status: 'done',
  blocks: [
    { type: 'thinking', thinking: '先想一想', signature: 'sig-1', startedAt: 1, endedAt: 2 },
    { type: 'text', text: '答案：你好 🙂', isTemplate: false },
  ],
  usage: { input_tokens: 10, output_tokens: 20 },
  ...extra,
})
export const makeSession = (id, extra = {}) => ({
  id, title: `标题-${id}`, createdAt: 100, updatedAt: 200, messages: [], ...extra,
})

/** 多分支树：u1→{a1,a2}，a2→{u2,u2b}，u2b→a3；u1.selectedChildId=a2，a2.selectedChildId=u2b；f1 被两条消息共用。 */
export const makeRichSession = (id = 'rich') => makeSession(id, {
  pinnedAt: 777, rootMessageId: 'u1',
  messages: [
    user('u1', '问题一', [att('f1')], { parentId: null, selectedChildId: 'a2' }),
    asst('a1', { parentId: 'u1', status: 'stopped' }),
    asst('a2', { parentId: 'u1', selectedChildId: 'u2b', stopReason: 'end_turn' }),
    user('u2', '问题二（旧版本）', [], { parentId: 'a2' }),
    user('u2b', '问题二（编辑后）', [att('f1'), att('f2', { isImage: false, mimeType: 'application/pdf' })], { parentId: 'a2', selectedChildId: 'a3' }),
    asst('a3', { parentId: 'u2b', status: 'error', error: { kind: 'upload', message: '失败', retryable: true } }),
  ],
})

export const blobOf = (length, type = 'application/octet-stream', seed = 0) =>
  new Blob([Uint8Array.from({ length }, (_, i) => (i * 7 + seed) & 255)], { type })
export const bytesOf = async (blob) => new Uint8Array(await blob.arrayBuffer())
export const plain = (value) => JSON.parse(JSON.stringify(value))
const summaryOf = (s) => ({
  id: s.id, title: s.title, createdAt: s.createdAt, updatedAt: s.updatedAt,
  ...(s.pinnedAt === undefined ? {} : { pinnedAt: s.pinnedAt }),
})
const byId = (list) => [...list].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
const filesOf = (...ids) => ids.map((id, i) => ({ id, blob: blobOf(64 + i, 'image/png', i) }))
const exists = async (repo, fileId) => (await repo.loadFile(fileId)) !== undefined
const C = []
const add = (id, spec, title, run, opts = {}) => C.push({ id, spec, title, run, ...opts })

add('EMPTY-STORE', 'A01', '空库：摘要为空、load/loadFile 不存在 id 返回 undefined（不是空对象）', async ({ repo }) => {
  assert.deepEqual(await repo.loadSessionSummaries(), [])
  assert.equal(await repo.loadSession('nope'), undefined)
  assert.equal(await repo.loadFile('nope'), undefined)
})

add('LOAD-MISSING', 'A01', '库里有数据时，不存在的 id 仍返回 undefined', async ({ repo }) => {
  await repo.saveSession(makeSession('s1'))
  assert.equal(await repo.loadSession('s2'), undefined)
  assert.equal(await repo.loadSession(''), undefined)
})

add('ROUNDTRIP-TREE', 'B01/C01/A05/A06', '多分支树 + selectedChildId + pinnedAt + 附件引用往返无损', async ({ repo }) => {
  const session = makeRichSession()
  const expected = plain(session)
  await repo.saveSession(session, filesOf('f1', 'f2'))
  assert.deepEqual(await repo.loadSession('rich'), expected)
})

add('ROUNDTRIP-UNKNOWN-FIELDS', 'C06', '未知非关键字段（会话级/消息级/块级）往返不丢', async ({ repo }) => {
  const session = makeRichSession('unk')
  session.futureField = { nested: [1, 'x', null] }
  session.messages[0].futureMsgField = 'keep'
  session.messages[1].blocks.push({ type: 'future_block', payload: { a: 1 } })
  const expected = plain(session)
  await repo.saveSession(session, filesOf('f1', 'f2'))
  assert.deepEqual(await repo.loadSession('unk'), expected)
})

add('ROUNDTRIP-TEXT', 'A02/C01', '特殊文本无损：中日韩、emoji、NUL、U+2028、CRLF、前后空白', async ({ repo }) => {
  const text = '你好\u0000世界 🙂👨‍👩‍👧 \u2028 line1\r\nline2\n  尾部空白  \t'
  const session = makeSession('txt', { title: text, messages: [user('u1', text), asst('a1')] })
  session.messages[1].blocks[1].text = text
  await repo.saveSession(session)
  assert.deepEqual(await repo.loadSession('txt'), plain(session))
})

add('ISOLATION', 'B01', '读写不共享引用：保存后改动入参、改动读出对象，都不影响库内数据', async ({ repo }) => {
  const session = makeRichSession('iso')
  const expected = plain(session)
  await repo.saveSession(session, filesOf('f1', 'f2'))
  session.title = '被外部改了'
  session.messages.pop()
  assert.deepEqual(await repo.loadSession('iso'), expected)
  const loaded = await repo.loadSession('iso')
  loaded.messages.length = 0
  assert.deepEqual(await repo.loadSession('iso'), expected)
})

add('SAVE-OVERWRITE', 'B01', '同 id 再保存是整体替换：摘要只有一条，旧消息不残留', async ({ repo }) => {
  await repo.saveSession(makeRichSession('s1'), filesOf('f1', 'f2'))
  const next = makeSession('s1', { title: '新标题', updatedAt: 999, messages: [user('x', 'only')] })
  await repo.saveSession(next)
  assert.deepEqual(await repo.loadSession('s1'), plain(next))
  assert.deepEqual(await repo.loadSessionSummaries(), [summaryOf(next)])
})
add('SUMMARIES-SHAPE', 'A01/F01', '摘要只含 id/title/createdAt/updatedAt/pinnedAt，不带 messages；未置顶时无 pinnedAt 键', async ({ repo }) => {
  const a = makeSession('a', { messages: [user('u', 'x')] })
  const b = makeRichSession('b')
  await repo.saveSession(a)
  await repo.saveSession(b, filesOf('f1', 'f2'))
  const list = byId(await repo.loadSessionSummaries())
  assert.deepEqual(list, [summaryOf(a), summaryOf(b)])
  assert.equal('pinnedAt' in list[0], false)
  assert.deepEqual(Object.keys(list[1]).sort(), ['createdAt', 'id', 'pinnedAt', 'title', 'updatedAt'])
})

add('SUMMARIES-ORDER', 'F01', '摘要顺序：声明 summaryOrder=id-asc 的后端必须按 id 升序；unspecified 只要求不重不漏', async ({ repo, caps }) => {
  const ids = ['s-3', 's-1', 's-10', 's-2']
  for (const id of ids) {
    await repo.saveSession(makeSession(id, { updatedAt: ids.indexOf(id) * 10 }))
  }
  const got = (await repo.loadSessionSummaries()).map((s) => s.id)
  assert.deepEqual([...got].sort(), [...ids].sort())
  if (caps.summaryOrder === 'id-asc') {
    assert.deepEqual(got, [...ids].sort())
  }
})

add('PIN', 'A26/F01', 'pin：详情与摘要同步；pinnedAt=0 有效；undefined 取消并移除键；其余字段不变', async ({ repo }) => {
  const session = makeRichSession('p')
  delete session.pinnedAt
  await repo.saveSession(session, filesOf('f1', 'f2'))
  await repo.pinSession('p', 0)
  assert.equal((await repo.loadSession('p')).pinnedAt, 0)
  assert.equal((await repo.loadSessionSummaries())[0].pinnedAt, 0)
  await repo.pinSession('p', 12345)
  assert.deepEqual(await repo.loadSession('p'), { ...plain(session), pinnedAt: 12345 })
  await repo.pinSession('p', undefined)
  assert.deepEqual(await repo.loadSession('p'), plain(session))
  assert.equal('pinnedAt' in (await repo.loadSessionSummaries())[0], false)
})

add('PIN-MISSING', 'A01', 'pin 不存在的 id：不抛错、不凭空创建会话或摘要', async ({ repo }) => {
  await repo.pinSession('ghost', 5)
  assert.equal(await repo.loadSession('ghost'), undefined)
  assert.deepEqual(await repo.loadSessionSummaries(), [])
})

add('RENAME', 'F01', 'rename：详情与摘要同步；消息、置顶、updatedAt 不变（现状：rename 不刷新 updatedAt）', async ({ repo }) => {
  const session = makeRichSession('r')
  await repo.saveSession(session, filesOf('f1', 'f2'))
  await repo.renameSession('r', '新名字 🙂')
  assert.deepEqual(await repo.loadSession('r'), { ...plain(session), title: '新名字 🙂' })
  assert.deepEqual(await repo.loadSessionSummaries(), [{ ...summaryOf(session), title: '新名字 🙂' }])
})

add('RENAME-MISSING', 'A01', 'rename 不存在的 id：不抛错、不创建', async ({ repo }) => {
  await repo.renameSession('ghost', 'x')
  assert.equal(await repo.loadSession('ghost'), undefined)
  assert.deepEqual(await repo.loadSessionSummaries(), [])
})

add('DELETE', 'A06/B11', 'delete：会话与摘要都消失，其他会话不受影响；重复删除、删不存在的 id 都不抛错', async ({ repo }) => {
  const a = makeSession('a', { messages: [user('u', 'x')] })
  await repo.saveSession(a)
  await repo.saveSession(makeSession('b'))
  await repo.deleteSession('b')
  await repo.deleteSession('b')
  await repo.deleteSession('never')
  assert.equal(await repo.loadSession('b'), undefined)
  assert.deepEqual(await repo.loadSessionSummaries(), [summaryOf(a)])
  assert.deepEqual(await repo.loadSession('a'), plain(a))
})
add('FILE-BYTES', 'B04/A09', '附件字节往返一致（含 0 字节、全 256 种字节值、1MiB）且保留 MIME', async ({ repo }) => {
  const all = new Blob([Uint8Array.from({ length: 256 }, (_, i) => i)], { type: 'application/pdf' })
  const big = blobOf(MIB, 'image/png', 3)
  const session = makeSession('s', { messages: [user('u', 'x', [att('f0'), att('f1'), att('f2')])] })
  await repo.saveSession(session, [{ id: 'f0', blob: new Blob([], { type: 'text/plain' }) }, { id: 'f1', blob: all }, { id: 'f2', blob: big }])
  const [b0, b1, b2] = [await repo.loadFile('f0'), await repo.loadFile('f1'), await repo.loadFile('f2')]
  assert.equal(b0.size, 0)
  assert.deepEqual(await bytesOf(b1), await bytesOf(all))
  assert.deepEqual(await bytesOf(b2), await bytesOf(big))
  assert.deepEqual([b0.type, b1.type, b2.type], ['text/plain', 'application/pdf', 'image/png'])
})

add('FILE-OVERWRITE', 'B04', '同 id 附件再次保存：以后写入的字节为准', async ({ repo }) => {
  const s = makeSession('s', { messages: [user('u', 'x', [att('f1')])] })
  await repo.saveSession(s, [{ id: 'f1', blob: blobOf(10, 'image/png', 1) }])
  await repo.saveSession(s, [{ id: 'f1', blob: blobOf(20, 'image/png', 2) }])
  assert.deepEqual(await bytesOf(await repo.loadFile('f1')), await bytesOf(blobOf(20, 'image/png', 2)))
})

add('FILE-NO-ORIGINAL', 'A10/A11', '会话引用没有原件的附件：会话照常保存/读取，loadFile 返回 undefined', async ({ repo }) => {
  const s = makeSession('s', { messages: [user('u', 'x', [att('gone', { mimeType: '' })])] })
  await repo.saveSession(s)
  assert.deepEqual(await repo.loadSession('s'), plain(s))
  assert.equal(await repo.loadFile('gone'), undefined)
})

add('DELETE-FILE-CLEANUP', 'B04/A06', '删除会话：仅被它引用的附件被清理；仍被其他会话引用的保留，最后一个引用删除后才清理；无关附件不动', async ({ repo }) => {
  const ref = (id, ...files) => makeSession(id, { messages: [user('u', 'x', files.map((f) => att(f)))] })
  await repo.saveSession(ref('a', 'only-a', 'shared'), filesOf('only-a', 'shared'))
  await repo.saveSession(ref('b', 'shared', 'only-b'), filesOf('only-b'))
  await repo.saveSession(ref('c', 'only-c'), filesOf('only-c'))
  await repo.deleteSession('a')
  assert.equal(await exists(repo, 'only-a'), false)
  assert.equal(await exists(repo, 'shared'), true)
  assert.equal(await exists(repo, 'only-b'), true)
  assert.equal(await exists(repo, 'only-c'), true)
  await repo.deleteSession('b')
  assert.equal(await exists(repo, 'shared'), false)
  assert.equal(await exists(repo, 'only-b'), false)
  assert.equal(await exists(repo, 'only-c'), true)
})

add('KD-FILE-ORPHAN-ON-REPLACE', 'B04/D5', '【已知缺陷 KD-FILE-ORPHAN-ON-REPLACE】再保存时去掉附件引用：理想=原件随之清理；IDB 现状=原件成孤儿，之后删会话也清不掉', async ({ repo, kd }) => {
  const withRef = makeSession('s', { messages: [user('u', 'x', [att('f1')])] })
  await repo.saveSession(withRef, filesOf('f1'))
  await repo.saveSession(makeSession('s', { messages: [user('u', 'x')] }))
  await repo.deleteSession('s')
  assert.equal(await exists(repo, 'f1'), kd.has('KD-FILE-ORPHAN-ON-REPLACE'),
    kd.has('KD-FILE-ORPHAN-ON-REPLACE') ? '缺陷已修复？请同步更新 knownDefects' : '孤儿附件未清理')
})

add('SAVE-ATOMIC', 'B01/B05', '保存失败原子：带不可序列化附件的保存必须整体拒绝，不留会话/摘要，也不留同批其他附件', async ({ repo, caps }) => {
  const s = makeSession('s', { messages: [user('u', 'x', [att('good'), att('bad')])] })
  await assert.rejects(repo.saveSession(s, [{ id: 'good', blob: blobOf(8) }, { id: 'bad', blob: () => {} }]))
  assert.equal(await repo.loadSession('s'), undefined)
  assert.deepEqual(await repo.loadSessionSummaries(), [])
  assert.equal(await exists(repo, 'good'), false)
}, { needs: (caps) => caps.transactions })
const LWW = (caps) => caps.writeConflict === 'last-write-wins'

add('LWW-SAVE-SAVE', 'B08/D5', '【特征·后写覆盖】同一会话并发两次整会话保存：最终是后发起的那份整体，摘要同步，无混合', async ({ repo }) => {
  const v1 = makeSession('s', { title: 'v1', updatedAt: 1, messages: [user('a', 'one')] })
  const v2 = makeSession('s', { title: 'v2', updatedAt: 2, messages: [user('a', 'one'), asst('b', { parentId: 'a' })] })
  await Promise.all([repo.saveSession(v1), repo.saveSession(v2)])
  assert.deepEqual(await repo.loadSession('s'), plain(v2))
  assert.deepEqual(await repo.loadSessionSummaries(), [summaryOf(v2)])
}, { needs: LWW })

add('LWW-LOST-UPDATE', 'B08/D5', '【特征·丢更新】两个写者基于同一旧快照各改一处再整会话保存：先写者的改动被后写者整体覆盖（无 revision 检测）', async ({ repo }) => {
  await repo.saveSession(makeSession('s', { messages: [user('a', 'one')] }))
  const w1 = await repo.loadSession('s')
  const w2 = await repo.loadSession('s')
  w1.title = '写者1改标题'
  w2.messages.push(asst('b', { parentId: 'a' }))
  await Promise.all([repo.saveSession(w1), repo.saveSession(w2)])
  const final = await repo.loadSession('s')
  assert.deepEqual(final, plain(w2))
  assert.notEqual(final.title, '写者1改标题')
}, { needs: LWW })

add('LWW-PIN-VS-SAVE', 'B08/D5', '【特征】pin 与基于旧快照的保存并发：按发起顺序串行；旧快照在 pin 之后发起则置顶被冲掉，反之保留', async ({ repo }) => {
  const stale = makeSession('s', { messages: [user('a', 'one')] })
  await repo.saveSession(stale)
  await Promise.all([repo.pinSession('s', 9), repo.saveSession(plain(stale))])
  assert.equal('pinnedAt' in (await repo.loadSession('s')), false)
  await Promise.all([repo.saveSession(plain(stale)), repo.pinSession('s', 9)])
  assert.equal((await repo.loadSession('s')).pinnedAt, 9)
  assert.equal((await repo.loadSessionSummaries())[0].pinnedAt, 9)
}, { needs: LWW })

add('LWW-DELETE-VS-SAVE', 'B08', '【特征】delete 与 save 并发：以发起顺序最后者为准', async ({ repo }) => {
  const s = makeSession('s', { messages: [user('a', 'x')] })
  await repo.saveSession(s)
  await Promise.all([repo.deleteSession('s'), repo.saveSession(s)])
  assert.deepEqual(await repo.loadSession('s'), plain(s))
  await Promise.all([repo.saveSession(s), repo.deleteSession('s')])
  assert.equal(await repo.loadSession('s'), undefined)
  assert.deepEqual(await repo.loadSessionSummaries(), [])
}, { needs: LWW })

add('PARALLEL-DIFFERENT', 'B04', '不同会话并行保存互不影响：全部落库，摘要不重不漏', async ({ repo }) => {
  const list = Array.from({ length: 20 }, (_, i) => makeSession(`s${String(i).padStart(2, '0')}`, { updatedAt: i, messages: [user('u', `m${i}`)] }))
  await Promise.all(list.map((s) => repo.saveSession(s)))
  assert.deepEqual(byId(await repo.loadSessionSummaries()), list.map(summaryOf))
  for (const s of list) {
    assert.deepEqual(await repo.loadSession(s.id), plain(s))
  }
})

add('LARGE-SESSION', 'B01/D5/A27', '大会话（JSON ≥ 2MiB，含 CJK/emoji）保存读回一致，摘要仍轻量', async ({ repo }) => {
  const chunk = '大会话压力文本 🙂 abcDEF 0123456789 '.repeat(2400)
  const messages = Array.from({ length: 40 }, (_, i) => (i % 2 === 0
    ? user(`u${i}`, `${i}:${chunk}`, [], i === 0 ? { parentId: null } : { parentId: `a${i - 1}` })
    : asst(`a${i}`, { parentId: `u${i - 1}` })))
  for (const m of messages) {
    if (m.role === 'assistant') { m.blocks[1].text = chunk }
  }
  const session = makeSession('big', { messages, pinnedAt: 5 })
  const expected = plain(session)
  assert.ok(Buffer.byteLength(JSON.stringify(expected)) >= 2 * MIB, 'fixture 必须 ≥ 2MiB（UTF-8 字节）')
  await repo.saveSession(session)
  assert.deepEqual(await repo.loadSession('big'), expected)
  assert.deepEqual(await repo.loadSessionSummaries(), [summaryOf(session)])
})

export const CONTRACT_CASES = C
const CAP_KEYS = ['transactions', 'revision', 'writeConflict', 'summaryOrder']

/** 跑一个用例；返回 { status: 'pass' | 'fail' | 'skip', error? }。每个用例拿一份全新的空库。 */
const runCase = async (c, makeRepo) => {
  const made = await makeRepo()
  try {
    assert.deepEqual(Object.keys(made.capabilities).sort(), [...CAP_KEYS].sort(), 'capabilities 字段必须完整')
    if (c.needs && !c.needs(made.capabilities)) {
      return { status: 'skip' }
    }
    await c.run({ repo: made.repo, caps: made.capabilities, kd: new Set(made.knownDefects ?? []) })
    return { status: 'pass' }
  } catch (error) {
    return { status: 'fail', error }
  } finally {
    await made.dispose?.()
  }
}

/** 不借助 node:test，直接得到每个用例的结果；负控用它断言“套件必须变红”。 */
export const evaluateRepositoryContract = async (makeRepo) => {
  const results = []
  for (const c of C) {
    results.push({ id: c.id, spec: c.spec, ...(await runCase(c, makeRepo)) })
  }
  return results
}

/** 在 node:test 里注册整套合同：每个用例一个 test，标题带规范编号。 */
export const runRepositoryContract = (name, makeRepo, { test }) => {
  for (const c of C) {
    test(`${name} | ${c.id} [${c.spec}] ${c.title}`, async (t) => {
      const result = await runCase(c, makeRepo)
      if (result.status === 'skip') {
        t.skip('后端能力声明不适用')
      } else if (result.status === 'fail') {
        throw result.error
      }
    })
  }
}
