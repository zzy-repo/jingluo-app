import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const { computeEditingEnsureVisibleOffset } = await loadTsModule('apps/mobile/src/presentation/chat/editingViewportAnchor.ts')

test('computeEditingEnsureVisibleOffset does not scroll when editing item is already inside shrunk viewport', () => {
  const next = computeEditingEnsureVisibleOffset({
    itemTop: 260,
    itemHeight: 140,
    scrollOffset: 200,
    viewportHeight: 420,
    margin: 16,
  })
  assert.equal(next, null)
})

test('computeEditingEnsureVisibleOffset scrolls only enough to uncover bottom of editor above keyboard', () => {
  // Editor bottom is at 560, viewport shrunk from 900 to 400 -> visibleBottom = 200 + 400 - 16 = 584 vs itemBottom = 640
  const next = computeEditingEnsureVisibleOffset({
    itemTop: 500,
    itemHeight: 140,
    scrollOffset: 200,
    viewportHeight: 400,
    margin: 16,
  })
  assert.equal(next, 256)
})

test('computeEditingEnsureVisibleOffset pulls top edge back into view when editor clipped above viewport top', () => {
  const next = computeEditingEnsureVisibleOffset({
    itemTop: 150,
    itemHeight: 120,
    scrollOffset: 220,
    viewportHeight: 420,
    margin: 16,
  })
  assert.equal(next, 134)
})

test('computeEditingEnsureVisibleOffset keeps bottom editor visible on tall message with attachments above it', () => {
  // Tall message (100..700): attachments sit above viewport top (100 < 376), editor at bottom (700 <= 704) is visible.
  const next = computeEditingEnsureVisibleOffset({
    itemTop: 100,
    itemHeight: 600,
    scrollOffset: 360,
    viewportHeight: 360,
    margin: 16,
  })
  assert.equal(next, null)
})

test('ChatWorkbench suppresses all bottom auto-scroll paths during edit and anchors edited bubble', () => {
  const workbench = readFileSync(new URL('../../apps/mobile/src/presentation/chat/ChatWorkbench.tsx', import.meta.url), 'utf8')
  const composer = readFileSync(new URL('../../apps/mobile/src/presentation/chat/ChatComposer.tsx', import.meta.url), 'utf8')

  assert.match(workbench, /messageFollow\.syncPinned\(pinned && !editing\)/)
  assert.match(workbench, /if \(!editing\) messageFollow\.request\(\)/)
  assert.match(workbench, /if \(!editingRef\.current && !draggingRef\.current && !momentumRef\.current && !scrollingToFirstRef\.current\)/)
  assert.match(workbench, /if \(editingRef\.current\) \{\s*keyboardFollow\.cancel\(\)\s*scheduleEnsureEditingVisible\(\)\s*return\s*\}/)
  assert.match(workbench, /if \(editingRef\.current\) \{\s*notifyBottomSettled\(\)\s*scheduleEnsureEditingVisible\(\)\s*return\s*\}/)
  assert.match(workbench, /if \(editingRef\.current\) \{\s*scheduleEnsureEditingVisible\(\)\s*return\s*\}/)
  assert.doesNotMatch(workbench, /autoscrollToBottomThreshold/)
  assert.match(workbench, /<ChatComposer[\s\S]*?editing=\{/)
  assert.doesNotMatch(workbench, /useState\s*\(/)

  assert.match(workbench, /const isEditingThis = item\.role === 'user' && item\.id === editingId/)
  assert.match(workbench, /isEditingThis && !hasUserFiles \? null : \(\s*<ChatBubble/)
  assert.match(workbench, /hideTextBubble=\{isEditingThis\}/)
  assert.match(workbench, /renderComposerElement\(info\.target === 'Cell'\)/)
  assert.match(workbench, /bottomOverlay=\{\s*editingTargetInList \?/)

  assert.match(composer, /TEST_IDS\.chat\.composerEditHeader/)
  assert.match(composer, /TEST_IDS\.chat\.composerEditCancel/)
  assert.match(composer, /inputRef\.current\?\.focus\(\)/)
  assert.doesNotMatch(composer, /\{editingMode \? null : \(/)
  assert.doesNotMatch(composer, /!editingMode && attachmentPanel/)
  assert.doesNotMatch(composer, /!editingMode && props\.attachmentTray/)

  // 独立顶部提示胶囊必须在输入框卡片（cardShadow）外侧上方，且工具栏在编辑态完整保留 modelPicker 与 + 附件按钮
  const headerIdx = composer.indexOf('TEST_IDS.chat.composerEditHeader')
  const cardShadowIdx = composer.indexOf('styles.cardShadow')
  assert.ok(headerIdx > 0 && cardShadowIdx > headerIdx, 'composerEditHeader must render detached above cardShadow')
  const rightIdx = composer.indexOf('styles.right')
  const modelPickerIdx = composer.indexOf('{props.modelPicker}', rightIdx)
  const attachBtnIdx = composer.indexOf('CHAT_TOOL_IDS.chatToolAttachmentPanel', rightIdx)
  const sendBtnIdx = composer.indexOf('TEST_IDS.chat.composerSend', rightIdx)
  assert.ok(
    modelPickerIdx > rightIdx && attachBtnIdx > modelPickerIdx && sendBtnIdx > attachBtnIdx,
    'editingMode toolbar must keep modelPicker, + attachment button, and send button in exact normal composer order',
  )

  const zh = readFileSync(new URL('../../src/i18n/zh.ts', import.meta.url), 'utf8')
  assert.match(zh, /editInput:\s*'正在编辑此条消息（发送后将从此处重新生成）'/)
})

test('planEdit & editWithAttachments: editing a historical message supports uploading new files while isolating bottom composer attachments', async () => {
  const { planEdit } = await loadTsModule('src/services/chat/pure/chatPlans.ts')
  const { createChatScreenCore } = await loadTsModule('apps/mobile/src/presentation/chat/chatScreenCore.ts')
  const { createChatScreenPorts } = await loadTsModule('apps/mobile/src/presentation/chat/chatScreenWiring.ts')

  const baseSession = {
    id: 's-edit-files',
    title: '历史编辑传文件',
    createdAt: 1000,
    updatedAt: 2000,
    rootMessageId: 'u1',
    messages: [
      {
        id: 'u1',
        role: 'user',
        content: '旧问题正文',
        files: [
          {
            id: 'att:existing01',
            serverId: '',
            name: 'old.txt',
            size: 12,
            isImage: false,
            mimeType: 'text/plain',
          },
        ],
        createdAt: 1000,
        parentId: null,
        selectedChildId: 'a1',
      },
      {
        id: 'a1',
        role: 'assistant',
        createdAt: 1500,
        model: 'deepseek-chat',
        thinking: false,
        search: false,
        prefix: true,
        status: 'done',
        blocks: [{ type: 'text', text: '旧回答' }],
        parentId: 'u1',
        selectedChildId: null,
      },
    ],
  }

  let seq = 0
  const planPorts = {
    clock: { now: () => 3000 },
    ids: { next: () => `gen-${++seq}` },
    settings: { read: () => ({ thinking: false, search: false }) },
    model: { current: () => 'deepseek-chat' },
  }
  const newFile = {
    id: 'att:' + 'b'.repeat(64),
    serverId: '',
    name: 'added-in-edit.md',
    size: 48,
    isImage: false,
    mimeType: 'text/markdown',
    parserVersion: '1',
  }
  const planned = planEdit(baseSession, 'u1', '', planPorts, [baseSession.messages[0].files[0], newFile])
  assert.ok(planned !== null, 'planEdit should allow empty text when files are present')
  assert.equal(planned.question.files.length, 2)
  assert.equal(planned.question.files[1].id, newFile.id)
  assert.equal(planned.question.files[1].name, 'added-in-edit.md')

  // Verify end-to-end wiring + core isolation between bottom composer attachments and editAttachments
  const storedTexts = new Map()
  const storedMetas = new Map()
  const editCalls = []
  let currentStoredSession = baseSession
  const container = {
    platform: 'web',
    ports: {
      clock: { now: () => 4000 },
      ids: { next: () => `id-${++seq}` },
      files: {
        readText: async () => null,
        writeText: async () => {},
        deleteFile: async () => {},
      },
      adapters: {
        clipboardAudio: { writeText: async () => {} },
        lifecycle: { capability: () => ({ status: 'ready' }), subscribe: () => () => {} },
      },
      readResponsesImageCapability: async () => true,
      features: {
        attachments: {
          port: {
            readMeta: async (id) => storedMetas.get(id),
            writeMeta: async (meta) => { storedMetas.set(meta.id, meta) },
            readText: async (id) => storedTexts.get(id),
            writeText: async (id, _pv, text) => { storedTexts.set(id, text) },
            readOriginal: async () => undefined,
            writeOriginal: async () => {},
            readParseProgress: async (id) => storedTexts.get(id),
            saveParseProgress: async (val) => { storedTexts.set(val.attachmentId, val) },
          },
        },
        models: {
          selection: { read: async () => ({ sourceId: 'openai-custom', model: 'gpt-4o', baseUrl: 'https://api.example.com/v1' }) },
          catalog: { get: async () => ({ protocol: 'openai', locked: false, defaults: { model: 'gpt-4o', baseUrl: 'https://api.example.com/v1' } }) },
          credentials: { read: async () => 'sk-test' },
        },
        sessions: {
          store: {
            loadSession: async () => currentStoredSession,
            loadSessionMeta: async () => ({ id: currentStoredSession.id, title: currentStoredSession.title }),
            saveSession: async (s) => { currentStoredSession = s },
            saveRoundChanges: async (s) => { currentStoredSession = s },
          },
        },
        chat: { registry: { isActive: () => false } },
      },
    },
    features: {
      accounts: {
        service: { getSnapshot: () => ({ identity: null }) },
        sessionProvider: { getModelApiKey: async () => null },
      },
      attachments: { resolve: async () => null },
      models: { current: async () => null, capabilities: async () => ({ capabilities: {} }) },
      sessions: {
        open: async () => ({ ok: true, value: currentStoredSession }),
        fork: async () => ({ ok: false, error: { code: 'noop', message: 'noop' } }),
      },
      messages: { selectVersion: () => ({ ok: false, error: { code: 'noop', message: 'noop' } }) },
      chat: {
        send: async () => ({ ok: false, error: { code: 'noop', message: 'noop' } }),
        stop: async () => ({ ok: true, value: undefined }),
        regenerate: async () => ({ ok: false, error: { code: 'noop', message: 'noop' } }),
        continue: async () => ({ ok: false, error: { code: 'noop', message: 'noop' } }),
        edit: async (input) => {
          editCalls.push(input)
          const nextPlan = planEdit(currentStoredSession, input.messageId, input.content, planPorts, input.files)
          const settledReply = { ...nextPlan.reply, status: 'done', blocks: [{ type: 'text', text: '带新附件的新回答' }] }
          const nextSession = {
            ...nextPlan.session,
            messages: nextPlan.session.messages.map((m) => (m.id === settledReply.id ? settledReply : m)),
          }
          currentStoredSession = nextSession
          input.onInitialPersisted?.({ ...nextPlan, session: nextSession, reply: settledReply })
          return {
            ok: true,
            value: {
              session: nextSession,
              question: nextPlan.question,
              reply: settledReply,
              status: 'done',
            },
          }
        },
      },
    },
  }

  const wired = createChatScreenPorts(container, { sessionId: baseSession.id, providerKind: 'third-party' })
  const core = createChatScreenCore(wired)
  await core.boot()

  // Seed an unsent attachment in the bottom composer to verify complete isolation
  const bottomDraftItem = {
    attachmentId: 'bottom-1',
    name: 'unsent-bottom.txt',
    kind: 'document',
    status: 'parsed',
    text: '底部未发草稿附件',
    sha256: 'a'.repeat(64),
    file: {
      id: 'att:' + 'a'.repeat(64),
      serverId: '',
      name: 'unsent-bottom.txt',
      size: 24,
      isImage: false,
      mimeType: 'text/plain',
    },
  }
  wired.rich.setAttachments([bottomDraftItem])

  // Enter edit mode on u1, upload a new attachment in edit mode, and commit!
  core.actions.beginEdit('u1')
  assert.equal(core.getSnapshot().editing.messageId, 'u1')
  assert.equal(wired.rich.getAttachments().length, 1, 'bottom composer attachments must stay untouched when entering edit')

  const editItem = {
    attachmentId: 'edit-doc-1',
    name: 'added-in-edit.md',
    kind: 'document',
    status: 'parsed',
    text: '# 编辑时新增的附件正文',
    sha256: 'b'.repeat(64),
    parserVersion: '1',
    file: newFile,
  }
  wired.rich.setEditAttachments([editItem])
  core.actions.changeEditDraft('结合新上传的文档重新回答')
  assert.equal(core.getSnapshot().editing.canSend, true)

  const settled = new Promise((resolve) => {
    const unsub = core.subscribe(() => {
      const snap = core.getSnapshot()
      if (!snap.streaming && snap.editing.messageId === null && editCalls.length > 0) {
        unsub()
        resolve()
      }
    })
  })
  core.actions.commitEdit('u1', '结合新上传的文档重新回答')
  await settled

  assert.equal(editCalls.length, 1, 'edit useCase must be invoked with merged files')
  assert.equal(editCalls[0].files.length, 2, 'existing attachment + newly uploaded edit attachment must both be included')
  assert.equal(editCalls[0].files[0].id, 'att:existing01')
  assert.equal(editCalls[0].files[1].id, newFile.id)
  assert.equal(storedTexts.get(newFile.id)?.text, '# 编辑时新增的附件正文', 'edit attachment text must be persisted to attachmentStore before edit round executes')
  assert.equal(wired.rich.getEditAttachments().length, 0, 'editAttachments must be cleared after edit round persists')
  assert.equal(wired.rich.getAttachments().length, 1, 'bottom composer unsent attachment must still remain intact')
  assert.equal(wired.rich.getAttachments()[0].name, 'unsent-bottom.txt')

  core.dispose()
})
