// [layer: unit | 依赖: 无（纯 Node；注入假抓取 / 假写入） ]
//
// #158「导入分享会话」：链接校验、分享响应 → F09 会话、导入编排。基准 92b87a24
// `src/services/chat/history/deepseekShare.ts`（shareIdOf / sessionFromShare / readDeepSeekShare）。
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/settings-share-import.test.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { inlineModule, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve({ stubs: { './hostCapabilityAdapter.js': inlineModule('export const isNativeRuntime = () => true') } })
const mod = await loadTsModule('apps/mobile/src/presentation/settings/shareLinkImport.ts')
const { fetchDeepSeekShare } = await loadTsModule('apps/mobile/src/presentation/settings/shareFetchAdapter.ts')
const hist = await loadTsModule('src/features/history/index.ts')

test('#281 share import modal exposes stages and visible same-origin WebView for user confirmation', () => {
  const dialog = readFileSync(new URL('../../apps/mobile/src/presentation/settings/ShareBrowserDialog.tsx', import.meta.url), 'utf8')
  assert.match(dialog, /accessibilityRole="progressbar"/)
  for (const stage of ['Open', 'Read', 'Validate', 'Write']) assert.match(dialog, new RegExp(`shareProgress${stage}`))
  assert.match(dialog, /sharedCookiesEnabled/)
  assert.match(dialog, /isAllowedShareNavigation\(request\.url, page\)/)
  assert.match(dialog, /!active\.current \|\| !loaded\.current \|\| attempt\.current !== null/)
  assert.match(dialog, /injectJavaScript\(shareReadScript\(page, id\)\)/)
})

const NOW = 1_800_000_000_000
const share = (messages, extra = {}) => ({
  code: 0,
  data: { biz_code: 0, biz_data: { title: '一次分享', inserted_at: 1_700_000_000, messages, ...extra } },
})
const MESSAGES = [
  { message_id: 1, parent_id: null, role: 'USER', inserted_at: 1_700_000_001, fragments: [{ type: 'REQUEST', content: '你好' }] },
  {
    message_id: 2,
    parent_id: 1,
    role: 'ASSISTANT',
    inserted_at: 1_700_000_002,
    fragments: [
      { type: 'THINK', content: '先想一想' },
      { type: 'RESPONSE', content: '你好！' },
      { type: 'RESPONSE', content: '有什么可以帮你？' },
      { type: 'TOOL_SEARCH', content: '不进正文' },
    ],
  },
]

test('shareIdOf：官方 https 分享链接取出 id；别的域名 / 账号口令 / 非 https / 路径不对各有各的原因', () => {
  assert.deepEqual(mod.shareIdOf('https://chat.deepseek.com/share/abc_DEF-123'), { ok: true, value: 'abc_DEF-123' })
  assert.deepEqual(mod.shareIdOf('  https://chat.deepseek.com/share/abc123/?x=1#y  '), { ok: true, value: 'abc123' })
  assert.equal(mod.shareIdOf('not a url').key, 'shareInvalid')
  assert.equal(mod.shareIdOf('https://evil.example.com/share/abc123').key, 'shareUnofficial')
  assert.equal(mod.shareIdOf('https://chat.deepseek.com.evil.com/share/abc123').key, 'shareUnofficial')
  assert.equal(mod.shareIdOf('https://user:pw@chat.deepseek.com/share/abc123').key, 'shareUnofficial')
  assert.equal(mod.shareIdOf('http://chat.deepseek.com/share/abc123').key, 'shareInvalid')
  assert.equal(mod.shareIdOf('https://chat.deepseek.com/a/chat/s/abc123').key, 'shareInvalid')
  assert.equal(mod.shareIdOf('https://chat.deepseek.com/share/ab c').key, 'shareInvalid')
})

test('sessionFromShare：片段按基准映射成正文，THINK 进 extras，其它片段类型不进正文；id/时间/当前分支', () => {
  const out = mod.sessionFromShare('abc123', share(MESSAGES), NOW)
  assert.equal(out.ok, true)
  const s = out.value
  assert.equal(s.id, 'deepseek-share-abc123')
  assert.equal(s.title, '一次分享')
  assert.equal(s.rootMessageId, '1')
  assert.equal(s.createdAt, 1_700_000_001_000)
  assert.equal(s.updatedAt, NOW)
  assert.deepEqual(
    s.messages.map((m) => [m.id, m.role, m.parentId, m.content]),
    [
      ['1', 'user', null, '你好'],
      ['2', 'assistant', '1', '你好！\n\n有什么可以帮你？'],
    ],
  )
  assert.deepEqual(s.messages[1].extras, { thinking: '先想一想' })
})

test('#281 actual share response shape: all three turns reachable from the archive root', async () => {
  const messages = Array.from({ length: 6 }, (_, i) => ({
    message_id: i + 1, parent_id: i === 0 ? null : i, role: i % 2 === 0 ? 'USER' : 'ASSISTANT',
    fragments: i % 2 === 0 ? [{ type: 'REQUEST', content: `question ${i}` }] : [
      { type: 'SEARCH', content: 'metadata' }, { type: 'RESPONSE', content: `answer ${i}` },
    ],
  }))
  const body = { code: 0, data: { biz_code: 0, biz_data: { title: 'example', model_type: 'example', messages } } }
  const out = mod.sessionFromShare('multiturn', body, NOW)
  assert.equal(out.ok, true)
  const { archiveSessionToSession } = await loadTsModule('apps/mobile/src/shell/adapters/historyDeps.ts')
  const { appendBranch, getVisibleMessages } = await loadTsModule('src/services/chat/pureMessages.ts')
  const session = archiveSessionToSession(out.value)
  assert.deepEqual(getVisibleMessages(session).map((m) => m.id), ['1', '2', '3', '4', '5', '6'])
  assert.deepEqual(getVisibleMessages(session).map((m) => m.role), ['user', 'assistant', 'user', 'assistant', 'user', 'assistant'])
  const continued = appendBranch(session, '6', [{ ...session.messages[0], id: 'next', content: 'next question' }])
  assert.deepEqual(getVisibleMessages(continued).map((m) => m.id), ['1', '2', '3', '4', '5', '6', 'next'])
})

test('sessionFromShare：失败原因同基准 —— code≠0 / biz_code≠0 / share does not exist / 空消息 / 坏消息 / 全无正文', () => {
  assert.equal(mod.sessionFromShare('x', { code: 1 }, NOW).key, 'shareFetchFailed')
  assert.equal(mod.sessionFromShare('x', { code: 0, data: { biz_code: 5 } }, NOW).key, 'shareFetchFailed')
  assert.equal(
    mod.sessionFromShare('x', { code: 0, data: { biz_code: 5, biz_msg: 'share does not exist' } }, NOW).key,
    'shareUnavailable',
  )
  assert.equal(mod.sessionFromShare('x', null, NOW).key, 'shareUnreadable')
  assert.equal(mod.sessionFromShare('x', share([]), NOW).key, 'shareUnreadable')
  assert.equal(mod.sessionFromShare('x', share([{ role: 'USER', fragments: [] }]), NOW).key, 'shareUnreadable')
  assert.equal(
    mod.sessionFromShare('x', share([{ message_id: 1, role: 'SYSTEM', fragments: [] }]), NOW).key,
    'shareUnreadable',
  )
  assert.equal(
    mod.sessionFromShare('x', share([{ message_id: 1, parent_id: null, role: 'USER', fragments: [{ type: 'TOOL_OPEN', content: 'x' }] }]), NOW).key,
    'shareUnreadable',
    '一条正文都没有的分享不写进本机',
  )
})

test('sessionFromShare：时间坏了回落会话时间；父消息不在分享里当根；id 重复拒绝', () => {
  const out = mod.sessionFromShare(
    'x',
    share([{ message_id: '7', parent_id: '3', role: 'user', inserted_at: 'oops', fragments: [{ type: 'REQUEST', content: 'a' }] }]),
    NOW,
  )
  assert.equal(out.ok, true)
  assert.equal(out.value.messages[0].createdAt, 1_700_000_000_000)
  assert.equal(out.value.messages[0].parentId, null)
  const dup = mod.sessionFromShare('x', share([MESSAGES[0], MESSAGES[0]]), NOW)
  assert.equal(dup.key, 'shareUnreadable')
})

test('shareArchiveEntries：产出的条目能被既有 inspect 链路的解码器读回（与 ZIP 导入同形）', () => {
  const session = mod.sessionFromShare('abc123', share(MESSAGES), NOW).value
  const entries = mod.shareArchiveEntries(session)
  assert.deepEqual(entries.map((e) => e.path), ['manifest.json', 'archive.json'])
  const decoded = hist.decodeArchive(entries)
  assert.equal(decoded.document.sessions.length, 1)
  assert.equal(decoded.document.sessions[0].id, 'deepseek-share-abc123')
  assert.equal(decoded.document.sessions[0].messages[1].content, '你好！\n\n有什么可以帮你？')
  // 真走一遍 inspect（路径安全 / 会话树自洽校验），与 `ports.history.inspect` 同一个函数
  const inspected = hist.inspectArchive(entries)
  assert.equal(inspected.document.sessions.length, 1)
  assert.equal(inspected.originals.size, 0)
})

const deps = (over = {}) => {
  const calls = { fetch: 0, write: 0 }
  return {
    calls,
    deps: {
      now: () => NOW,
      fetchShare: async () => {
        calls.fetch += 1
        return { status: 200, body: share(MESSAGES) }
      },
      writeEntries: async () => {
        calls.write += 1
      },
      ...over,
    },
  }
}

test('importSharedConversation：成功走 抓取→映射→写入；坏链接零网络、零写入', async () => {
  const ok = deps()
  const out = await mod.importSharedConversation(ok.deps, 'https://chat.deepseek.com/share/abc123')
  assert.deepEqual(out, { ok: true, sessionId: 'deepseek-share-abc123', messageCount: 2 })
  assert.deepEqual(ok.calls, { fetch: 1, write: 1 })
  const bad = deps()
  assert.equal((await mod.importSharedConversation(bad.deps, 'https://example.com/share/abc123')).key, 'shareUnofficial')
  assert.deepEqual(bad.calls, { fetch: 0, write: 0 })
})

test('importSharedConversation：HTTP 410/404 不存在；其它非 200 抓取失败；断网抓取失败；写入抛错 saveFailed 且不报成功', async () => {
  const link = 'https://chat.deepseek.com/share/abc123'
  for (const [status, key] of [[410, 'shareUnavailable'], [404, 'shareUnavailable'], [500, 'shareFetchFailed'], [403, 'shareFetchFailed']]) {
    const d = deps({ fetchShare: async () => ({ status, body: null }) })
    assert.equal((await mod.importSharedConversation(d.deps, link)).key, key, `status ${status}`)
    assert.equal(d.calls.write, 0)
  }
  const net = deps({ fetchShare: async () => { throw new Error('offline') } })
  assert.equal((await mod.importSharedConversation(net.deps, link)).key, 'shareFetchFailed')
  const w = deps({ writeEntries: async () => { throw new Error('quota') } })
  const out = await mod.importSharedConversation(w.deps, link)
  assert.equal(out.ok, false)
  assert.equal(out.key, 'shareSaveFailed')
})

test('share import distinguishes HTTP 429, invalid response bodies and truncated downloads', async (t) => {
  const link = 'https://chat.deepseek.com/share/abc123'
  const fetch = t.mock.method(globalThis, 'fetch')
  const d = deps({ fetchShare: fetchDeepSeekShare })
  for (const [makeResponse, key] of [
    [() => new Response('<html></html>', { status: 429 }), 'shareRateLimited'],
    [() => new Response('<html></html>', { status: 200 }), 'shareUnreadable'],
    [() => Response.json({ unexpected: true }), 'shareUnreadable'],
    [() => Response.json({ code: 0, data: {} }), 'shareUnreadable'],
    [() => new Response(new ReadableStream({ start(controller) { controller.error(new Error('connection reset')) } })), 'shareFetchFailed'],
  ]) {
    fetch.mock.mockImplementationOnce(async () => makeResponse())
    assert.deepEqual(await mod.importSharedConversation(d.deps, link), { ok: false, key })
  }
  assert.equal(fetch.mock.callCount(), 5)
  assert.deepEqual(d.calls, { fetch: 0, write: 0 })
})

test('share import rejects self-parenting and longer cycles before archive storage', async () => {
  const link = 'https://chat.deepseek.com/share/abc123'
  for (const messages of [
    [{ ...MESSAGES[0], parent_id: 1 }],
    [{ ...MESSAGES[0], parent_id: 2 }, MESSAGES[1]],
  ]) {
    const d = deps({ fetchShare: async () => ({ status: 200, body: share(messages) }) })
    assert.deepEqual(await mod.importSharedConversation(d.deps, link), { ok: false, key: 'shareUnreadable' })
    assert.equal(d.calls.write, 0)
  }
  const forwardParent = mod.sessionFromShare('abc123', share([MESSAGES[1], MESSAGES[0]]), NOW)
  assert.equal(forwardParent.ok, true)
  assert.equal(forwardParent.value.messages[0].parentId, '1')
})

test('源码守卫：设置页不再有硬编码 disabled 的分享按钮；原生门禁在；shareLinkImport 被引用', async () => {
  const { readFileSync } = await import('node:fs')
  const screen = readFileSync(new URL('../../apps/mobile/src/presentation/settings/SettingsScreen.tsx', import.meta.url), 'utf8')
  assert.equal(/SHARE_LINK_IMPORT_READY/.test(screen), false)
  assert.equal(/settingsDataShareImportUnavailable/.test(screen), false)
  assert.match(screen, /isNativeRuntime\(\) \? \([\s\S]{0,200}从链接导入/)
  assert.match(screen, /useShareImport\(/)
  assert.match(screen, /<ShareBrowserDialog/)
  assert.doesNotMatch(screen, /<ShareImportRow /)
  const hook = readFileSync(new URL('../../apps/mobile/src/presentation/settings/useShareImport.ts', import.meta.url), 'utf8')
  assert.match(hook, /from '\.\/shareLinkImport\.js'/)
})
