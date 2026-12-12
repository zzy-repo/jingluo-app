// [layer: unit | pure Node, unified link import auto-routing, WeChat OBS prefix & large share bridge]
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { fixtureUrl, inlineModule, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'
import { createRoot, markDirty, settle, unmount } from '../fixtures/domain06-07/mini-react.mjs'

const react = fixtureUrl('domain06-07/mini-react.mjs')
const nativeFetch = inlineModule('export const fetch = (...args) => globalThis.__mockUnifiedZipFetch(...args)')
const rn = inlineModule('export const Alert = { alert() {} }; export const Platform = { OS: "android" }')

installTsResolve({
  stubs: {
    react,
    './settingsI18n.js': inlineModule('export const translate = (k, p) => p?.message ? `${k}:${p.message}` : k'),
    './browserDownloadAdapter.js': inlineModule('export const isBrowserHost = () => false; export const downloadBytesInBrowser = () => ({ ok: true }); export const readBrowserFileBytes = async () => new Uint8Array()'),
    '../../shell/providers.js': inlineModule('export const useShellRuntime = () => globalThis.__unifiedLinkTest.runtime'),
    'expo-document-picker': inlineModule('export const getDocumentAsync = async () => ({ canceled: true, assets: [] })'),
    'expo-sharing': inlineModule('export const isAvailableAsync = async () => false; export const shareAsync = async () => {}'),
    'expo/fetch': nativeFetch,
    'react-native': rn,
    '@jingluo/infrastructure/filesystem/native': inlineModule(
      'export const readUriBytes = async () => new Uint8Array(); export const writeCacheBytes = async () => "file://cache"',
    ),
    '../data-protection/exportCacheNativeIo.js': inlineModule(
      'export const removeImportCopy = async () => {}; export const createNativeExportCacheIo = () => ({})',
    ),
  },
})

const {
  classifyHistoryImportLink,
  isOfficialObsZipLink,
  parseHistoryZipLink,
} = await loadTsModule('apps/mobile/src/presentation/settings/historyZipLink.ts')
const { createExpoDataManagementIo } = await loadTsModule('apps/mobile/src/presentation/settings/dataManagementAdapter.ts')
const {
  SHARE_BROWSER_LIMIT,
  canonicalSharePage,
  readShareBridge,
  shareCaptureScript,
  shareReadScript,
} = await loadTsModule('apps/mobile/src/presentation/settings/shareBrowserBridge.ts')
const { importSharedConversation } = await loadTsModule('apps/mobile/src/presentation/settings/shareLinkImport.ts')
const { useDataManagement } = await loadTsModule('apps/mobile/src/presentation/settings/useDataManagement.ts')
const { inspectArchive, planImport } = await loadTsModule('packages/core/src/history/index.ts')
const { zipArchive } = await loadTsModule('apps/mobile/src/presentation/settings/archiveZip.ts')

const REAL_WECHAT_OBS_URL =
  'https://deepseek-chat-history-exports-prod.obs.cn-east-3.myhuaweicloud.com/Wechat-74cf7794-8407-41a2-8d3a-29460a03933a.zip?response-content-disposition=attachment%3B%20filename%3Ddeepseek_data-2026-12-12.zip&Expires=1797615970&AccessKeyId=OD83TSXECLFQNNSZ3IF6&Signature=VTqH43N3mxD9SCjPGqP9zeARsv4%3D'
const REAL_SHARE_URL = 'https://chat.deepseek.com/share/l3z7quoimxr2ou01b9'

test('1. 链接自动分类：兼容 Wechat- 等渠道前缀官方 OBS 导出直链、官方分享链接及各类异常链接精确归因', () => {
  // 1) 真实微信登录导出的华为云 OBS 签名直链
  assert.equal(isOfficialObsZipLink(REAL_WECHAT_OBS_URL), true)
  assert.equal(parseHistoryZipLink(`  ${REAL_WECHAT_OBS_URL}\n`), REAL_WECHAT_OBS_URL)
  assert.deepEqual(classifyHistoryImportLink(` ${REAL_WECHAT_OBS_URL} `), {
    kind: 'zip',
    url: REAL_WECHAT_OBS_URL,
    officialObs: true,
  })

  // 其它合法渠道前缀与无前缀 UUID 均通过，路径穿越 / 非 https / 附带中文尾巴均拒绝
  const appleObs = REAL_WECHAT_OBS_URL.replace('/Wechat-', '/Apple_ID-')
  assert.equal(isOfficialObsZipLink(appleObs), true)
  assert.equal(parseHistoryZipLink(`${REAL_WECHAT_OBS_URL}这个就无法导入`), null)
  assert.deepEqual(classifyHistoryImportLink(`${REAL_WECHAT_OBS_URL}这个就无法导入`), { kind: 'invalid' })
  assert.deepEqual(classifyHistoryImportLink(REAL_WECHAT_OBS_URL.replace('https://', 'http://')), { kind: 'invalid' })
  assert.deepEqual(classifyHistoryImportLink(REAL_WECHAT_OBS_URL.replace('.zip?', '.zip/../leak.zip?')), { kind: 'invalid' })

  // 2) 真实 DeepSeek 官方分享链接（含可选尾斜杠、查询串、锚点）
  assert.deepEqual(classifyHistoryImportLink(REAL_SHARE_URL), {
    kind: 'share',
    link: REAL_SHARE_URL,
    shareId: 'l3z7quoimxr2ou01b9',
    page: REAL_SHARE_URL,
  })
  assert.deepEqual(classifyHistoryImportLink(`  ${REAL_SHARE_URL}/?from=wechat#top  `), {
    kind: 'share',
    link: `${REAL_SHARE_URL}/?from=wechat#top`,
    shareId: 'l3z7quoimxr2ou01b9',
    page: REAL_SHARE_URL,
  })

  // 3) 疑似分享链接但协议/域名/路径不合规：精准归入 shareInvalid / shareUnofficial 而非误当成 ZIP 下载
  assert.deepEqual(classifyHistoryImportLink('http://chat.deepseek.com/share/l3z7quoimxr2ou01b9'), {
    kind: 'share-invalid',
    key: 'shareInvalid',
  })
  assert.deepEqual(classifyHistoryImportLink('https://chat.deepseek.com/a/chat/s/l3z7quoimxr2ou01b9'), {
    kind: 'share-invalid',
    key: 'shareInvalid',
  })
  assert.deepEqual(classifyHistoryImportLink('https://evil.example.com/share/l3z7quoimxr2ou01b9'), {
    kind: 'share-invalid',
    key: 'shareUnofficial',
  })
  assert.deepEqual(classifyHistoryImportLink('https://user:pw@chat.deepseek.com/share/l3z7quoimxr2ou01b9'), {
    kind: 'share-invalid',
    key: 'shareUnofficial',
  })

  // 4) 位于 /share/ 目录下的普通 .zip 备份直链仍正确识别为 zip
  assert.deepEqual(classifyHistoryImportLink('https://backup.example.test/share/export-2026.zip'), {
    kind: 'zip',
    url: 'https://backup.example.test/share/export-2026.zip',
    officialObs: false,
  })
})

test('2. Android 原生流式下载对 Wechat- 前缀官方 OBS 直链严格应用 manual 重定向与 omit 凭据策略', async () => {
  let capturedReq = null
  globalThis.__mockUnifiedZipFetch = async (url, init) => {
    capturedReq = { url, init }
    return {
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/zip', 'content-length': '4' }),
      body: new ReadableStream({
        start(c) {
          c.enqueue(Uint8Array.of(0x50, 0x4b, 0x03, 0x04))
          c.close()
        },
      }),
    }
  }
  try {
    const bytes = await createExpoDataManagementIo().downloadZip(parseHistoryZipLink(REAL_WECHAT_OBS_URL))
    assert.deepEqual([...bytes], [0x50, 0x4b, 0x03, 0x04])
    assert.equal(capturedReq?.url, REAL_WECHAT_OBS_URL)
    assert.equal(capturedReq?.init?.redirect, 'manual')
    assert.equal(capturedReq?.init?.credentials, 'omit')
  } finally {
    delete globalThis.__mockUnifiedZipFetch
  }
})

test('3. 10MiB 大体积分享会话（约 4878 条消息）通过 WebView 飞行中请求复用、零二次请求与桥接校验落库', async () => {
  assert.ok(SHARE_BROWSER_LIMIT >= 16 * 1024 * 1024, '分享桥接上限必须容纳 10MiB 级真实长会话 JSON')
  const page = canonicalSharePage(REAL_SHARE_URL)
  assert.equal(page, REAL_SHARE_URL)

  // 构造约 10MiB UTF-8 的真实形状多轮长对话分享 JSON（4878 条消息）
  const padTurn = '何瑞璋审视着集团战略合规报告与离岸资产架构重组条款。'.repeat(24)
  const messages = Array.from({ length: 4878 }, (_, idx) => ({
    message_id: idx + 1,
    parent_id: idx === 0 ? null : idx,
    role: idx % 2 === 0 ? 'USER' : 'ASSISTANT',
    inserted_at: 1789095059 + idx,
    fragments: [
      {
        type: idx % 2 === 0 ? 'REQUEST' : 'RESPONSE',
        content: `第 ${idx + 1} 轮：${padTurn}`,
      },
    ],
  }))
  const largePayloadText = JSON.stringify({
    code: 0,
    msg: '',
    data: {
      biz_code: 0,
      biz_msg: '',
      biz_data: {
        title: 'Shared Conversation',
        messages,
      },
    },
  })
  const utf8ByteLen = Buffer.byteLength(largePayloadText, 'utf8')
  assert.ok(utf8ByteLen > 8 * 1024 * 1024 && utf8ByteLen < SHARE_BROWSER_LIMIT, `实测 UTF-8 字节数=${utf8ByteLen}`)

  // 模拟页面壳先 onLoadEnd 就绪、但 SPA 的 10MiB fetch 仍在飞行中时用户立刻点击确认导入：
  // shareReadScript 必须等待飞行中的克隆 Promise 完成并直接复用，绝不发起第二次 10MiB 请求！
  let releaseSpaFetch = null
  const spaGate = new Promise((resolve) => {
    releaseSpaFetch = resolve
  })
  const posted = []
  let spaFetchCount = 0
  let fallbackFetchCount = 0
  const location = { href: page }
  const window = {
    ReactNativeWebView: { postMessage: (data) => posted.push(data) },
    fetch: async () => {
      spaFetchCount += 1
      await spaGate
      return new Response(largePayloadText, {
        status: 200,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
      })
    },
  }
  window.top = window
  const sandbox = { window, location, URL, Symbol, TextDecoder, AbortController, setTimeout, clearTimeout }
  runInNewContext(shareCaptureScript(page).replace(/^void /, '').replace(/; true;$/, ''), sandbox)

  // SPA 启动首次拉取（尚在下载中）
  const inFlightSpa = window.fetch('/api/v0/share/content?share_id=l3z7quoimxr2ou01b9')
  sandbox.fetch = async () => {
    fallbackFetchCount += 1
    return new Response('', { status: 429 })
  }

  // 用户在 SPA 尚未下载完时点击确认
  const readPromise = runInNewContext(
    shareReadScript(page, 'attempt-10mb').replace(/^void /, '').replace(/; true;$/, ''),
    sandbox,
  )
  setTimeout(() => releaseSpaFetch(), 10)
  await Promise.all([inFlightSpa, readPromise])

  assert.equal(spaFetchCount, 1)
  assert.equal(fallbackFetchCount, 0, '飞行中请求必须被直接等待并复用，禁止二次拉取撞 429')
  assert.equal(posted.length, 1)

  const bridged = readShareBridge(posted[0], 'https://chat.deepseek.com', page, 'attempt-10mb')
  assert.equal(bridged?.status, 200)
  assert.ok(bridged?.body !== null)

  let committedEntries = null
  const imported = await importSharedConversation(
    {
      now: () => 1_800_000_000_000,
      fetchShare: async () => bridged,
      writeEntries: async (entries) => {
        committedEntries = entries
      },
    },
    REAL_SHARE_URL,
  )
  assert.deepEqual(imported, {
    ok: true,
    sessionId: 'deepseek-share-l3z7quoimxr2ou01b9',
    messageCount: 4878,
  })
  const inspected = inspectArchive(committedEntries)
  assert.equal(inspected.document.sessions[0].messages.length, 4878)
})

test('4. 统一 useDataManagement.importFromLink：单入口自动分流 Wechat 官方导出 ZIP 与 DeepSeek 分享链接', async (t) => {
  const date = '2026-12-11T00:00:00Z'
  const enc = (obj) => new TextEncoder().encode(JSON.stringify(obj))
  const v3ZipBytes = await zipArchive([
    { path: 'manifest.json', bytes: enc({ export_format_version: 3 }) },
    {
      path: 'chat_sessions/wechat-sess-1.json',
      bytes: enc({
        id: 'wechat-sess-1',
        title: '微信导出会话',
        inserted_at: date,
        updated_at: date,
        current_message_id: 2,
        messages: [
          {
            id: 1,
            parent_id: null,
            role: 'USER',
            status: 'FINISHED',
            thinking_enabled: false,
            search_enabled: false,
            accumulated_token_usage: 10,
            inserted_at: date,
            fragments: [{ type: 'REQUEST', content: '测试微信前缀官方包导入' }],
          },
          {
            id: 2,
            parent_id: 1,
            role: 'ASSISTANT',
            status: 'FINISHED',
            thinking_enabled: false,
            search_enabled: false,
            accumulated_token_usage: 25,
            inserted_at: date,
            fragments: [{ type: 'RESPONSE', content: '已成功自动识别并导入' }],
          },
        ],
      }),
    },
    {
      path: 'chat_session_index.json',
      bytes: enc([{ id: 'wechat-sess-1', title: '微信导出会话', message_count: 2, inserted_at: date, updated_at: date }]),
    },
  ])

  const appendedDocs = []
  const committedDocs = []
  const delegatedShares = []
  const downloadedUrls = []
  let linkImportedCount = 0

  globalThis.__unifiedLinkTest = {
    runtime: {
      container: {
        features: {
          history: {
            export: async () => ({ entries: [] }),
            inspect: inspectArchive,
            plan: planImport,
            commit: async () => {},
            append: async (input) => {
              appendedDocs.push(input.document)
              return { added: input.document.sessions.length, skipped: 0, attachments: 0 }
            },
            prepareImport: async (document) => ({
              existing: { sessionIds: [], attachments: [] },
              commit: async (input) => {
                committedDocs.push({ document, plan: input.plan })
              },
            }),
          },
          sessions: {
            list: async () => [],
            open: async (id) => ({ ok: true, value: { id } }),
          },
        },
      },
    },
  }

  const frame = globalThis.requestAnimationFrame
  globalThis.requestAnimationFrame = queueMicrotask
  let useUiShareDelegate = true
  const state = {}
  const io = {
    pickZip: async () => null,
    downloadZip: async (url) => {
      downloadedUrls.push(url)
      return v3ZipBytes
    },
    saveZip: async () => ({ shared: true }),
  }

  const root = createRoot(() => {
    state.api = useDataManagement({
      io,
      onLinkImported: () => {
        linkImportedCount += 1
      },
      ...(useUiShareDelegate
        ? {
            onShareLink: (target) => {
              delegatedShares.push(target)
            },
          }
        : {
            fetchShare: async (shareId) => ({
              status: 200,
              body: {
                code: 0,
                data: {
                  biz_code: 0,
                  biz_data: {
                    title: `分享-${shareId}`,
                    inserted_at: 1789095059,
                    messages: [
                      { message_id: 1, parent_id: null, role: 'USER', inserted_at: 1789095060, fragments: [{ type: 'REQUEST', content: '你好' }] },
                      { message_id: 2, parent_id: 1, role: 'ASSISTANT', inserted_at: 1789095061, fragments: [{ type: 'RESPONSE', content: '世界' }] },
                    ],
                  },
                },
              },
            }),
          }),
    })
    return null
  }, {})

  t.after(() => {
    unmount(root)
    globalThis.requestAnimationFrame = frame
    delete globalThis.__unifiedLinkTest
  })
  await settle(root)

  // A) 传入 Wechat 官方 OBS 导出链接 -> 自动走 ZIP 下载 + v3 官方 append 落库，成功后触发清空回调
  state.api.importFromLink(REAL_WECHAT_OBS_URL)
  await settle(root)
  assert.deepEqual(downloadedUrls, [REAL_WECHAT_OBS_URL])
  assert.equal(appendedDocs.length, 1)
  assert.equal(appendedDocs[0].sessions[0].id, 'wechat-sess-1')
  assert.equal(state.api.status?.tone, 'ok')
  assert.equal(linkImportedCount, 1)

  // B) 传入官方分享链接（有界面委托器时）-> 零 ZIP 下载，直接拉起同源分享确认弹窗目标页
  state.api.importFromLink(REAL_SHARE_URL)
  await settle(root)
  assert.equal(downloadedUrls.length, 1)
  assert.deepEqual(delegatedShares, [
    { link: REAL_SHARE_URL, shareId: 'l3z7quoimxr2ou01b9', page: REAL_SHARE_URL },
  ])

  // C) 传入无界面委托器的官方分享链接 -> Hook 层直接走 fetchShare + prepareImport('skip') 落盘并触发清空回调
  useUiShareDelegate = false
  markDirty()
  await settle(root)
  state.api.importFromLink(REAL_SHARE_URL)
  await settle(root)
  assert.equal(downloadedUrls.length, 1)
  assert.equal(committedDocs.length, 1)
  assert.equal(committedDocs[0].document.sessions[0].id, 'deepseek-share-l3z7quoimxr2ou01b9')
  assert.equal(state.api.status?.tone, 'ok')
  assert.equal(linkImportedCount, 2)

  // D) 传入坏分享链接 -> 零网络请求，精准提示分享错误，不触发清空回调
  state.api.importFromLink('https://evil.example.com/share/l3z7quoimxr2ou01b9')
  await settle(root)
  assert.equal(downloadedUrls.length, 1)
  assert.equal(state.api.status?.tone, 'error')
  assert.equal(linkImportedCount, 2)
})
