// [layer: unit | dependencies: none | no build, browser, network or Android]
//
// W15-04 · 主聊天工作台富文本、附件托盘与会话分支接线测试
//
//   node --import ./tests/helpers/injected.mjs --test tests/unit/w15-04-chat-workbench-rich-wiring.test.mjs
//
// 覆盖范围：
//   [1] 剪贴板复制接线：代码块源码 / 行内公式 TeX / 行间公式 TeX / GFM 表格 → 调用容器 `clipboardAudio.writeText`，逐字相等；
//   [2] 代码片段下载接线：调用容器 `files.writeBytes`，文件名后缀由 `guessExtensionByLanguage` 决定（含 python/ts/js/md/未知语言兜底 .txt）；
//   [3] 会话分支接线：点「从此消息分支」确认 → 调用 `container.features.sessions.fork`（接真 `forkSession`），
//       父会话原样保留（消息数与内容不变）、返回新会话 ID 并触发 `onBranchCreated(newSessionId)`；
//   [4] 带已解析文档附件发送：正文按 `buildAttachmentContext` 注入（超预算截断可见，含省略标记与截断字数）；
//       切到官方渠道（`deepseek-official` / `deepseek`）被拦截且不发请求，点「移除并发送」清掉文档附件并成功发出正文；
//   [5] `ChatWorkbench.tsx` 与 `ChatComposer.tsx` 挂载结构与向后兼容契约校验（保留既有 props / testID，无内部 useState）。

import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { installEndpointsGlobals, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
installEndpointsGlobals()

const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const CHAT_DIR = path.join(ROOT, 'apps/mobile/src/presentation/chat')

const wiring = await loadTsModule('apps/mobile/src/presentation/chat/chatScreenWiring.ts')
const vm = await loadTsModule('apps/mobile/src/presentation/chat/chatRichViewModel.ts')
const coreModule = await loadTsModule('apps/mobile/src/presentation/chat/chatScreenCore.ts')
const { toMdAst } = await loadTsModule('src/services/markdown/parse.ts')
const { guessExtensionByLanguage } = await loadTsModule('src/services/markdown/codeLines.ts')
const { TRUNCATION_MARKER, renderContextText } = await loadTsModule('src/features/attachments/index.ts')
const { composeUserTextWithAttachments } = await loadTsModule('apps/mobile/src/shell/adapters/chatAttachmentContext.ts')
const { forkSession, openSession } = await loadTsModule('src/features/sessions/index.ts')
const { createStartupChatHandoff, verifyStartupSessionReadiness } = await loadTsModule('apps/mobile/src/bootstrap/startupSequence.ts')

const parseMd = (markdown) => toMdAst(markdown, { sources: undefined, disableLink: false })

const firstNodeOfType = (markdown, type) => {
  const found = []
  const walk = (node) => {
    if (node.type === type) {
      found.push(node)
    }
    for (const child of node.children ?? []) {
      walk(child)
    }
  }
  walk(parseMd(markdown))
  assert.ok(found[0], `Markdown 应能解析出 ${type} 节点`)
  return found[0]
}

/* ══════════════════════════════════════════════════════════════════════════
 * 测试夹具：带真 `forkSession` 与可观测剪贴板 / 文件 / 发送记录的 RootContainer
 * ══════════════════════════════════════════════════════════════════════════ */

const makeLinearSession = (id = 'session-source', messageCount = 4) => {
  const messages = []
  for (let i = 1; i <= messageCount; i += 1) {
    const msgId = `m${i}`
    const nextId = i < messageCount ? `m${i + 1}` : null
    if (i % 2 === 1) {
      messages.push({
        id: msgId,
        role: 'user',
        content: `第 ${i} 条用户提问`,
        files: [],
        createdAt: 1_000 + i * 100,
        parentId: i === 1 ? null : `m${i - 1}`,
        selectedChildId: nextId,
      })
    } else {
      messages.push({
        id: msgId,
        role: 'assistant',
        createdAt: 1_000 + i * 100,
        model: 'deepseek-chat',
        prefix: false,
        status: 'done',
        blocks: [{ type: 'text', text: `第 ${i} 条助手回答` }],
        parentId: `m${i - 1}`,
        selectedChildId: nextId,
      })
    }
  }
  return {
    id,
    title: '量子计算讨论',
    createdAt: 1_000,
    updatedAt: 2_000,
    rootMessageId: 'm1',
    messages,
  }
}

const createTestContainer = (options = {}) => {
  let now = 1_700_000_000_000
  let idSeq = 0
  const clipboardWrites = []
  const fileWrites = new Map()
  const sendCalls = []
  const forkCalls = []
  const sessionsMap = new Map()
  const attachmentMetas = new Map()
  const attachmentTexts = new Map()

  const initialSession = options.initialSession ?? makeLinearSession('session-source', 4)
  if (initialSession !== null) {
    sessionsMap.set(initialSession.id, structuredClone(initialSession))
  }

  const sessionStore = {
    loadSession: async (id) => {
      const found = sessionsMap.get(id)
      return found ? structuredClone(found) : undefined
    },
    saveSession: async (session) => {
      sessionsMap.set(session.id, structuredClone(session))
    },
    listSummaries: async () => [],
    deleteSession: async (id) => {
      sessionsMap.delete(id)
    },
  }

  const clock = { now: () => (now += 100) }
  const ids = {
    next: () => {
      idSeq += 1
      return `gen-id-${idSeq}`
    },
  }

  const container = {
    platform: 'ios',
    ports: {
      clock,
      ids,
      files: {
        writeBytes: async (filePath, bytes) => {
          if (options.fileWriteThrows) {
            throw new Error('磁盘空间不足')
          }
          fileWrites.set(filePath, bytes)
        },
        readBytes: async (filePath) => {
          const found = fileWrites.get(filePath)
          if (!found) throw new Error('not_found')
          return found
        },
        exists: async (filePath) => fileWrites.has(filePath),
        remove: async (filePath) => {
          fileWrites.delete(filePath)
        },
        list: async () => [...fileWrites.keys()],
      },
      adapters: {
        clipboardAudio: {
          capability: () => ({
            clipboard: { status: 'available', reason: 'supported', detail: '' },
            audio: { status: 'available', reason: 'supported', detail: '' },
          }),
          writeText: async (text) => {
            if (options.clipboardDenied) {
              const err = new Error('clipboard permission denied')
              err.name = 'NotAllowedError'
              throw err
            }
            clipboardWrites.push(text)
          },
          readText: async () => clipboardWrites.at(-1) ?? '',
          playCue: async () => {},
        },
      },
      features: {
        sessions: {
          store: sessionStore,
        },
        // 发送前守卫（#131 / D-004，f30bee8）的四道门读这三处：登录态 / 来源选择 + 事实 / 凭证槽。
        // 旧容器（823a141 时代）没有它们，守卫读不到事实 → 落成 chat-send-guard-threw 提示、一个请求都不发，
        // `core.actions.submit()` 全链路用例因此 sendCalls=0。这里给一份「门全通过」的事实：
        // 第三方来源 + 合法地址/模型 + 一把格式合法的 Key，其余行为不变。
        models: {
          selection: {
            read: async () => ({ sourceId: 'thirdparty', baseUrl: 'https://relay.example.com/v1', model: 'gpt-test' }),
          },
          catalog: {
            get: async () => ({ locked: false, protocol: 'openai-compatible', defaults: { baseUrl: '', model: '' } }),
          },
          credentials: {
            read: async () => 'sk-' + 'a'.repeat(32),
          },
        },
        // 提问只存用户文字，附件正文存进附件库（请求组装时按 files[].id 取回）
        attachments: {
          port: {
            readMeta: async (id) => attachmentMetas.get(id),
            writeMeta: async (meta) => void attachmentMetas.set(meta.id, meta),
            saveParseProgress: async (value) => void attachmentTexts.set(value.attachmentId, value),
            readParseProgress: async (id) => attachmentTexts.get(id),
          },
        },
      },
    },
    features: {
      accounts: {
        service: { getSnapshot: () => ({ identity: null }) },
        store: { readModelKey: async () => null },
      },
      sessions: {
        open: (id) => openSession({ store: sessionStore }, id),
        fork: async (input) => {
          forkCalls.push(input)
          return forkSession({ store: sessionStore, clock, ids }, input)
        },
      },
      chat: {
        send: async (input) => {
          sendCalls.push(input)
          if (options.sendFails) {
            return {
              ok: false,
              error: { code: 'chat-transport-failed', message: '模拟上游超时' },
            }
          }
          input.onQuestionPersisted?.()
          const baseSession = input.session ?? makeLinearSession('session-new', 0)
          const replyMessage = {
            id: `reply-${sendCalls.length}`,
            role: 'assistant',
            createdAt: clock.now(),
            model: 'deepseek-chat',
            prefix: false,
            status: 'done',
            blocks: [{ type: 'text', text: `已收到：${input.text.slice(0, 24)}` }],
            parentId: 'u1',
            selectedChildId: null,
          }
          const updatedSession = {
            ...baseSession,
            messages: [...baseSession.messages, replyMessage],
          }
          return {
            ok: true,
            value: {
              session: updatedSession,
              reply: replyMessage,
              status: 'done',
              hasText: true,
            },
          }
        },
        stop: async () => ({ ok: true, value: undefined }),
        regenerate: async () => ({
          ok: false,
          error: { code: 'not-used', message: 'not used' },
        }),
      },
      messages: {
        selectVersion: () => ({
          ok: false,
          error: { code: 'not-used', message: 'not used' },
        }),
      },
    },
  }

  return {
    container,
    clipboardWrites,
    fileWrites,
    sendCalls,
    forkCalls,
    sessionsMap,
    attachmentTexts,
  }
}

test('routine startup samples one summary and migration still validates every expected ID', async () => {
  const calls = []
  const session = makeLinearSession()
  const sessions = {
    list: async () => {
      calls.push('list')
      return { ok: true, value: [{ id: session.id }] }
    },
    open: async (id) => {
      calls.push(id)
      return { ok: true, value: session }
    },
  }
  const sample = async () => {
    calls.push('sample')
    return [{ id: session.id }]
  }
  assert.deepEqual(await verifyStartupSessionReadiness(sessions, 'new', [], sample), {
    requestedSessionId: 'new', session: null,
  })
  assert.deepEqual(calls, ['sample', session.id])
  calls.length = 0
  await assert.rejects(
    verifyStartupSessionReadiness(sessions, 'new', [session.id, 'missing'], sample),
    /startup-migrated-sessions-missing/,
  )
  assert.deepEqual(calls, ['list'])
})

test('explicit startup verifies the route without loading the entire summary list', async () => {
  const session = makeLinearSession()
  const opened = []
  const sessions = {
    list: async () => assert.fail('full summary list was loaded'),
    open: async (id) => {
      opened.push(id)
      return id === session.id
        ? { ok: true, value: session }
        : { ok: false, error: { code: 'session-not-found' } }
    },
  }
  const sample = async (id) => {
    assert.ok(id === session.id || id === 'stale')
    return [{ id: session.id }]
  }
  assert.deepEqual(await verifyStartupSessionReadiness(sessions, session.id, [], sample), {
    requestedSessionId: session.id, session,
  })
  assert.deepEqual(await verifyStartupSessionReadiness(sessions, 'stale', [], sample), {
    requestedSessionId: 'stale', session: null,
  })
  assert.deepEqual(opened, [session.id, 'stale', session.id])
})

test('verified startup session hydrates real chat wiring without a second feature open', async (t) => {
  const initialSession = makeLinearSession()
  const { container } = createTestContainer({ initialSession })
  const sessions = container.features.sessions
  const open = sessions.open
  let opens = 0
  sessions.open = (id) => { opens++; return open(id) }
  sessions.list = async () => ({ ok: true, value: [{ id: initialSession.id }] })
  const startup = createStartupChatHandoff(await verifyStartupSessionReadiness(sessions, initialSession.id))
  const ports = wiring.createChatScreenPorts(container, { sessionId: startup.sessionId, preloadedSession: startup.preload })
  const core = coreModule.createChatScreenCore(ports)
  t.after(core.dispose)
  assert.equal(ports.currentSessionId(), initialSession.id)
  assert.equal(core.getSnapshot().messages[0].id, 'm1')
  await core.boot()
  assert.equal(opens, 1)
  assert.equal(startup.preload.peek(), undefined)
})

/* ══════════════════════════════════════════════════════════════════════════
 * 1. 剪贴板复制：代码块源码 / 公式原始 TeX / 表格 GFM
 * ══════════════════════════════════════════════════════════════════════════ */

test('W15-04-A1 | 点代码块 / 行内公式 / 行间公式 / 表格复制 → 真正调用 clipboardAudio.writeText，内容逐字等于源码 / 原始 TeX / GFM 表格', async () => {
  const { container, clipboardWrites } = createTestContainer()
  const ports = wiring.createChatScreenPorts(container, { sessionId: 'session-source' })

  // 1) 代码块复制：开启行号后复制，内容仍必须逐字等于源码（不带行号、不带语言名）
  const codeSource = 'export const add = (a: number, b: number): number => {\n  return a + b\n}\n'
  const codeView = vm.codeBlockView({
    source: codeSource,
    language: 'typescript',
    toolbar: { showLineNumbers: true, wrap: true },
  })
  await ports.rich.copyText({ kind: 'code', text: codeView.copyText })
  assert.equal(clipboardWrites.length, 1)
  assert.equal(clipboardWrites[0], codeSource, '代码块复制必须逐字等于源码原文')

  // 2) 行内公式复制：真解析 Markdown 后取 inlineMath 原始 TeX
  const inlineMd = '质能方程 $E = mc^2$ 是狭义相对论核心。'
  const inlineNode = firstNodeOfType(inlineMd, 'inlineMath')
  const inlineTex = vm.inlineMathCopyText(inlineNode)
  assert.equal(inlineTex, 'E = mc^2')
  await ports.rich.copyText({ kind: 'math-inline', text: inlineTex })
  assert.equal(clipboardWrites.length, 2)
  assert.equal(clipboardWrites[1], 'E = mc^2', '行内公式复制必须逐字等于原始 TeX（不含 $ 定界符）')

  // 3) 行间公式复制：真解析 Markdown 后取 math 块原始 TeX
  const blockMd = '$$\n\\int_{0}^{\\infty} e^{-x^2} dx = \\frac{\\sqrt{\\pi}}{2}\n$$'
  const blockNode = firstNodeOfType(blockMd, 'math')
  const mathPres = vm.mathPresentationOf({ node: blockNode, source: blockMd })
  assert.equal(mathPres.mode, 'math')
  await ports.rich.copyText({ kind: 'math-block', text: mathPres.copyText })
  assert.equal(clipboardWrites.length, 3)
  assert.equal(
    clipboardWrites[2],
    '\\int_{0}^{\\infty} e^{-x^2} dx = \\frac{\\sqrt{\\pi}}{2}',
    '行间公式复制必须逐字等于原始 TeX（不含 $$ 定界符）'
  )

  // 4) 表格 GFM 复制：真解析 Markdown 表格后产出 GFM 源码
  const tableMd = '| 模块 | 状态 |\n| --- | ---: |\n| 聊天 | 100% |\n'
  const tableNode = firstNodeOfType(tableMd, 'table')
  const tablePlan = vm.tableCopyPlan(tableNode)
  assert.equal(tablePlan.copyable, true)
  await ports.rich.copyText({ kind: 'table', text: tablePlan.gfm })
  assert.equal(clipboardWrites.length, 4)
  assert.equal(clipboardWrites[3], tablePlan.gfm, '表格复制必须逐字等于 tableToGfm 产出的 GFM 源码')
  assert.ok(clipboardWrites[3].includes('---:'), 'GFM 表格必须保留右对齐标记')
})

/* ══════════════════════════════════════════════════════════════════════════
 * 2. 代码片段下载：files.writeBytes + guessExtensionByLanguage
 * ══════════════════════════════════════════════════════════════════════════ */

test('W15-04-A2 | 点代码下载 → 真正调用容器 files.writeBytes，文件名后缀由 guessExtensionByLanguage 决定且字节逐字还原', async () => {
  const { container, fileWrites } = createTestContainer()
  const rich = wiring.createRichChatHandlers(container, { downloadDir: 'sandbox-docs' })

  const samples = [
    { language: 'python', source: 'def fib(n):\n    return n if n <= 1 else fib(n - 1) + fib(n - 2)\n', expectedExt: '.py' },
    { language: 'ts', source: 'type Id = string & { readonly __brand: unique symbol }\n', expectedExt: '.ts' },
    { language: 'JavaScript', source: 'console.log("hello")\n', expectedExt: '.js' },
    { language: 'markdown', source: '# 标题\n\n正文段落\n', expectedExt: '.md' },
    { language: null, source: 'plain text content', expectedExt: '.txt' },
    { language: 'unknown-dsl', source: 'rule x => y', expectedExt: '.txt' },
  ]

  for (const sample of samples) {
    const view = vm.codeBlockView({ source: sample.source, language: sample.language })
    const expectedExt = guessExtensionByLanguage(sample.language)
    assert.equal(expectedExt, sample.expectedExt)
    assert.ok(view.downloadFileName.endsWith(expectedExt))

    const result = await rich.downloadCode({
      fileName: view.downloadFileName,
      language: sample.language,
      text: view.copyText,
    })

    assert.equal(result.ok, true)
    assert.ok(
      result.fileName.endsWith(expectedExt),
      `语言 ${sample.language} 下载文件名应以 ${expectedExt} 结尾，实际为 ${result.fileName}`
    )
    assert.equal(result.path, `sandbox-docs/${result.fileName}`)
    assert.ok(fileWrites.has(result.path), `files.writeBytes 必须写入路径 ${result.path}`)

    const writtenBytes = fileWrites.get(result.path)
    assert.ok(writtenBytes instanceof Uint8Array)
    const decoded = new TextDecoder('utf-8').decode(writtenBytes)
    assert.equal(decoded, sample.source, '落盘的 UTF-8 字节解码后必须与代码原文逐字一致')
  }

  // 负向对照：即使调用方没传 fileName、只传了 language: 'rust'，后缀也必须由 guessExtensionByLanguage('rust') 决定为 .rs
  const rustResult = await rich.downloadCode({
    language: 'rust',
    text: 'fn main() {}\n',
  })
  assert.equal(rustResult.ok, true)
  assert.ok(rustResult.fileName.endsWith('.rs'), `实际：${rustResult.fileName}`)
})

/* ══════════════════════════════════════════════════════════════════════════
 * 3. 会话分支：container.features.sessions.fork + 父会话不变 + onBranchCreated
 * ══════════════════════════════════════════════════════════════════════════ */

test('W15-04-B1 | 点「从此消息分支」确认 → 调用 container.features.sessions.fork，父会话不变、返回新会话 ID 并触发 onBranchCreated', async () => {
  const sourceSession = makeLinearSession('session-parent', 4) // m1, m2, m3, m4
  const { container, forkCalls, sessionsMap } = createTestContainer({ initialSession: sourceSession })

  const createdBranchIds = []
  const ports = wiring.createChatScreenPorts(container, {
    sessionId: 'session-parent',
    onBranchCreated: (newSessionId) => {
      createdBranchIds.push(newSessionId)
    },
  })

  // 先加载源会话
  const loaded = await ports.useCases.load()
  assert.equal(loaded.ok, true)

  // 从第 2 条消息（m2）处分支（m3、m4 共 2 条不带入）
  const confirmView = vm.branchConfirmView(sourceSession, 'm2')
  assert.equal(confirmView.found, true)
  assert.equal(confirmView.kept, 2)
  assert.equal(confirmView.dropped, 2)
  assert.ok(confirmView.droppedMessage.includes('之后的 2 条不会带入'))

  const branchResult = await ports.rich.forkFromHere({
    sourceSessionId: 'session-parent',
    pivotMessageId: 'm2',
  })

  assert.equal(branchResult.ok, true, `分支应成功，实际：${JSON.stringify(branchResult)}`)
  assert.ok(typeof branchResult.sessionId === 'string' && branchResult.sessionId.length > 0)
  assert.notEqual(branchResult.sessionId, 'session-parent', '新分支会话 ID 必须区别于父会话 ID')

  // 验证 fork 用例被真实调用，且回调触发了新会话 ID
  assert.equal(forkCalls.length, 1)
  assert.deepEqual(forkCalls[0], { sessionId: 'session-parent', atMessageId: 'm2' })
  assert.deepEqual(createdBranchIds, [branchResult.sessionId], '必须触发 onBranchCreated(newSessionId)')

  // 验证父会话在存储里分毫无损（仍为 4 条消息，ID 与内容不变）
  const parentAfter = sessionsMap.get('session-parent')
  assert.ok(parentAfter)
  assert.equal(parentAfter.messages.length, 4, '父会话消息数量不得被分支操作修改')
  assert.deepEqual(
    parentAfter.messages.map((m) => m.id),
    ['m1', 'm2', 'm3', 'm4']
  )

  // 验证新会话已落盘，且只带入前 2 条消息（m3、m4 未带入），并记录了 branchOf 来源
  const childSession = sessionsMap.get(branchResult.sessionId)
  assert.ok(childSession, '新分支会话必须已写入存储')
  assert.equal(childSession.messages.length, 2, '新分支会话只能包含分叉点及之前的 2 条消息')
  assert.equal(childSession.branchOf.sessionId, 'session-parent')
  assert.equal(childSession.branchOf.messageId, 'm2')
})

test('W15-04-B2 | 分支负例：锚点不在可见路径上时 fork 返回失败，不触发 onBranchCreated', async () => {
  const sourceSession = makeLinearSession('session-parent', 4)
  const { container } = createTestContainer({ initialSession: sourceSession })
  const createdBranchIds = []
  const rich = wiring.createRichChatHandlers(container, {
    sessionId: 'session-parent',
    onBranchCreated: (id) => createdBranchIds.push(id),
  })

  const badResult = await rich.forkFromHere({
    sessionId: 'session-parent',
    atMessageId: 'non-existent-msg',
  })
  assert.equal(badResult.ok, false)
  assert.ok(typeof badResult.reason === 'string' && badResult.reason.length > 0)
  assert.deepEqual(createdBranchIds, [], '失败时绝不能触发 onBranchCreated')
})

/* ══════════════════════════════════════════════════════════════════════════
 * 4. 带已解析文档附件发送 + 超预算截断可见 + 官方渠道拦截与「移除并发送」
 * ══════════════════════════════════════════════════════════════════════════ */

test('W15-04-C1 | 带已解析文档附件发送 → 提问只存用户文字，正文进附件库；请求组装时按预算注入（超预算截断可见）', async () => {
  const { container, sendCalls, attachmentTexts } = createTestContainer()
  const ports = wiring.createChatScreenPorts(container, {
    sessionId: 'session-source',
    providerKind: 'third-party',
    attachmentBudget: { availableTokens: 15 },
  })
  await ports.useCases.load()

  // 两份已解析文档：第一份短（4 字符 ≈ 1 token），第二份长（400 字符 ≈ 100 token，在 15 token 预算下必然被截断）
  const longText = 'B'.repeat(400)
  const fileOf = (id, name, size) => ({ id, serverId: '', name, size, isImage: false, mimeType: 'text/plain' })
  const shaA = 'a'.repeat(64)
  const shaB = 'b'.repeat(64)
  ports.rich.setAttachments([
    {
      attachmentId: 'att-short',
      name: '摘要.txt',
      kind: 'document',
      status: 'parsed',
      text: 'ABCD',
      sha256: shaA,
      file: fileOf('att:' + shaA, '摘要.txt', 4),
    },
    {
      attachmentId: 'att-long',
      name: '长篇报告.docx',
      kind: 'document',
      status: 'parsed',
      text: longText,
      sha256: shaB,
      file: fileOf('att:' + shaB, '长篇报告.docx', 400),
    },
  ])

  const outcome = await ports.rich.sendWithAttachments({ text: '请总结这两份材料的要点' })
  assert.equal(outcome.ok, true)
  assert.equal(sendCalls.length, 1)

  // 落盘的提问只有用户文字；附件靠 files 带，正文在附件库里
  const sentPayload = sendCalls[0]
  assert.equal(sentPayload.text, '请总结这两份材料的要点', '提问 content 不得带附件正文')
  assert.equal(sentPayload.files.length, 2)
  assert.equal(attachmentTexts.get('att:' + shaB).text, longText, '正文以完整原文存进附件库')

  // 发送时的预算计划仍然可见（超预算截断标明字符数）
  const rendered = renderContextText(outcome.plan)
  assert.ok(rendered.includes('【附件：摘要.txt】\nABCD'), '第一份完整附件必须在计划里')
  assert.ok(rendered.includes('【附件：长篇报告.docx，已截断 '), `超预算附件标题必须标明已截断字符数，实际：${rendered}`)
  assert.ok(rendered.includes(TRUNCATION_MARKER), '超预算附件正文末尾必须带可见省略标记')

  // 请求组装层按 files[].id 取回正文，格式不变，用户文字在最后
  const composed = await composeUserTextWithAttachments({
    content: sentPayload.text,
    files: sentPayload.files,
    reader: container.ports.features.attachments.port,
    budget: { availableTokens: 15 },
  })
  assert.ok(composed.includes('【附件：摘要.txt】\nABCD'))
  assert.ok(composed.includes('【附件：长篇报告.docx，已截断 '))
  assert.ok(composed.endsWith('请总结这两份材料的要点'), '用户原始提问必须拼接在附件上下文之后')

  // 发送成功后草稿附件应已清空
  assert.equal(ports.rich.getAttachments().length, 0)
})

test('W15-04-C2 | 切到官方渠道（deepseek-official）带文档附件发送被拦截；点「移除并发送」能清掉文档附件并成功发出正文', async () => {
  const { container, sendCalls } = createTestContainer()
  const ports = wiring.createChatScreenPorts(container, {
    sessionId: 'session-source',
    providerKind: 'third-party',
  })
  await ports.useCases.load()

  // 在第三方渠道下挂了一份已解析的文档附件
  const residualDrafts = [
    {
      attachmentId: 'att-doc-1',
      name: '架构规范.pdf',
      kind: 'document',
      status: 'parsed',
      text: '机密架构正文',
    },
  ]
  ports.rich.setAttachments(residualDrafts)

  // 用户切到官方渠道 deepseek-official
  ports.rich.setProviderKind('deepseek-official')

  // ViewModel 侧：官方渠道下附件按钮结构上不出现，且显示「移除并发送」
  const trayView = vm.composerAttachmentView({
    providerKind: 'deepseek-official',
    drafts: residualDrafts,
  })
  assert.equal(trayView.channel, 'official')
  assert.equal(trayView.showAttachButton, false, 'deepseek-official 渠道下附件按钮必须不渲染')
  assert.equal(trayView.sendBlocked, true)
  assert.equal(trayView.showRemoveAndSend, true)

  // 尝试直接发送：必须被渠道闸门拦下，且不调用底层 chat.send
  const blockedAttempt = await ports.useCases.send('直接发能过去吗？')
  assert.equal(blockedAttempt.ok, false)
  assert.equal(blockedAttempt.code, 'official-no-document-attachment')
  assert.equal(sendCalls.length, 0, '被官方渠道闸门拦截时绝不能发出请求')
  assert.equal(ports.rich.getAttachments().length, 1, '拦截时草稿附件仍在，等待用户确认移除')

  // 用户点击「移除并发送」：清除被拦截的文档附件并把正文发出去
  const recovered = await ports.rich.removeBlockedAndSend({
    text: '移除文档后只发这段正文',
  })
  assert.equal(recovered.ok, true, '移除并发送必须成功')
  assert.deepEqual(recovered.remainingAttachments, [], '被拦截的文档附件必须已被清掉')
  assert.equal(ports.rich.getAttachments().length, 0)
  assert.equal(sendCalls.length, 1, '底层 chat.send 应被调用一次')
  assert.equal(sendCalls[0].text, '移除文档后只发这段正文', '发出的正文不含被移除的文档内容')
})

test('W15-04-C3 | 通过 ChatScreenCore 全链路驱动：挂附件后 core.actions.submit() 走完状态机，提问只存文字、正文进附件库', async () => {
  const { container, sendCalls, attachmentTexts } = createTestContainer()
  const ports = wiring.createChatScreenPorts(container, {
    sessionId: 'session-source',
    providerKind: 'third-party',
  })
  const core = coreModule.createChatScreenCore(ports)
  await core.boot()

  ports.rich.setAttachments([
    {
      attachmentId: 'att-core-1',
      name: '日志.txt',
      kind: 'document',
      status: 'parsed',
      text: 'ERROR 42: connection reset',
      sha256: 'c'.repeat(64),
      file: { id: 'att:' + 'c'.repeat(64), serverId: '', name: '日志.txt', size: 26, isImage: false, mimeType: 'text/plain' },
    },
  ])

  core.actions.draftChange('帮我看看这行报错')
  core.actions.submit()
  await new Promise((resolve) => setImmediate(resolve))

  assert.equal(sendCalls.length, 1)
  assert.equal(sendCalls[0].text, '帮我看看这行报错', '提问内容只存用户文字')
  assert.equal(sendCalls[0].files[0].name, '日志.txt')
  assert.equal(attachmentTexts.get('att:' + 'c'.repeat(64)).text, 'ERROR 42: connection reset')
  core.dispose()
})

/* ══════════════════════════════════════════════════════════════════════════
 * 5. ChatWorkbench.tsx 与 ChatComposer.tsx 挂载契约校验
 * ══════════════════════════════════════════════════════════════════════════ */

test('W15-04-D1 | ChatWorkbench.tsx 与 ChatComposer.tsx 已挂载 RichMessageBody / BranchFromHereDialog / AttachmentTray 且无内部 useState', async () => {
  const workbenchSrc = await readFile(path.join(CHAT_DIR, 'ChatWorkbench.tsx'), 'utf8')
  const composerSrc = await readFile(path.join(CHAT_DIR, 'ChatComposer.tsx'), 'utf8')

  // ChatWorkbench 挂载了 RichMessageBody、BranchFromHereEntry、BranchFromHereDialog
  assert.match(workbenchSrc, /<RichMessageBody\b/, 'ChatWorkbench 必须挂载 RichMessageBody')
  assert.match(workbenchSrc, /<BranchFromHereEntry\b/, 'ChatWorkbench 必须在消息下方挂载 BranchFromHereEntry')
  assert.match(workbenchSrc, /<BranchFromHereDialog\b/, 'ChatWorkbench 必须挂载 BranchFromHereDialog')
  // 契约更新（旧 APK 复刻）：工作台的消息行不再直接挂 chat/MessageBubble（那是「流式增量提交」性能契约组件，
  // 无附件卡 / 就地编辑器 / 首条呼吸区），而是挂 components/ChatBubble（旧版 UserMessage/AssistantMessage 视觉复刻，
  // 同样 React.memo 浅比较、同样暴露 renderText 注入面）。保护意图不变：必须由「气泡组件 + renderText 注入」承载正文，
  // 且 renderText 必须传入 RichMessageBody（上面已断言）。
  assert.match(workbenchSrc, /<ChatBubble\b/, 'ChatWorkbench 必须挂载 ChatBubble（带 renderText 注入面的消息气泡契约）')
  assert.match(workbenchSrc, /renderText=\{/, 'ChatBubble 必须通过 renderText 注入 RichMessageBody')
  assert.ok(!/useState\s*\(/.test(workbenchSrc), 'ChatWorkbench 不得引入独立 useState')

  // ChatComposer 挂载了 AttachmentTray 且保留全部既有 testID
  assert.match(composerSrc, /<AttachmentTray\b/, 'ChatComposer 必须挂载 AttachmentTray')
  assert.match(composerSrc, /TEST_IDS\.chat\.composer/)
  assert.match(composerSrc, /TEST_IDS\.chat\.composerInput/)
  assert.match(composerSrc, /TEST_IDS\.chat\.composerSend/)
  assert.match(composerSrc, /TEST_IDS\.chat\.composerStop/)
  assert.ok(!/useState\s*\(/.test(composerSrc), 'ChatComposer 不得引入独立 useState')
})
