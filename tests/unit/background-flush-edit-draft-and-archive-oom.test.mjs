// [layer: unit | pure Node, background checkpoint flush, editing draft persistence & streaming archive OOM guards]
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { zipSync } from 'fflate'
import { SCOPE, createEnv, hd, sha256Hex } from './attach-import-harness.mjs'
import { inlineModule, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve({
  stubs: {
    'expo-file-system': inlineModule(`
      export const File = class {}
      export const Directory = class {}
      export const Paths = { document: 'file:///unused-doc', cache: 'file:///unused-cache' }
    `),
  },
})

const { runRound, CHECKPOINT_CHARS } = await loadTsModule('src/features/chat/application/runRound.ts')
const { planSend } = await loadTsModule('src/services/chat/pure/chatPlans.ts')
const { getReplyText } = await loadTsModule('src/services/chat/pure/reply.ts')
const { createChatRoundRegistry } = await loadTsModule('apps/mobile/src/shell/adapters/chatDeps.ts')
const { createComposerDraftStore } = await loadTsModule('apps/mobile/src/shell/adapters/composerDraftStore.ts')
const { createChatScreenCore } = await loadTsModule('apps/mobile/src/presentation/chat/chatScreenCore.ts')
const {
  ARCHIVE_FORMAT_VERSION,
  encodeArchive,
  exportHistoryStream,
  inspectArchive,
  planImport,
} = await loadTsModule('packages/core/src/history/index.ts')
const {
  createStreamingZipSink,
  unzipArchive,
  unzipArchiveSource,
} = await loadTsModule('apps/mobile/src/presentation/settings/archiveZip.ts')
const { runArchiveImport } = await loadTsModule('apps/mobile/src/presentation/settings/dataManagementRuntime.ts')
const { streamZipBounded } = await loadTsModule('apps/mobile/src/presentation/settings/dataManagementAdapter.ts')
const {
  createPrivateArchiveSpillStore,
  openCacheWriteStream,
  openPrivateImportWriteStream,
  openUriRandomAccessReader,
} = await loadTsModule('packages/infrastructure/src/filesystem/native.ts')

const createVirtualNativeFsModule = (cacheRoot = 'file:///virtual-app/cache', docRoot = 'file:///virtual-app/files') => {
  const files = new Map()
  const dirs = new Set([cacheRoot, docRoot])

  const normalize = (u) => String(u).replace(/\/+$/, '')

  const ensureParents = (uri) => {
    const parts = normalize(uri).split('/')
    for (let i = 4; i < parts.length; i += 1) {
      dirs.add(parts.slice(0, i).join('/'))
    }
  }

  class VirtualFile {
    constructor(uri) {
      this.uri = normalize(uri)
      this.name = this.uri.slice(this.uri.lastIndexOf('/') + 1)
    }
    get exists() {
      return files.has(this.uri)
    }
    get size() {
      return files.get(this.uri)?.bytes.byteLength ?? 0
    }
    get modificationTime() {
      return files.get(this.uri)?.mtimeMs ?? null
    }
    async bytes() {
      const entry = files.get(this.uri)
      if (!entry) throw new Error(`ENOENT: ${this.uri}`)
      return entry.bytes.slice()
    }
    async write(content) {
      ensureParents(this.uri)
      const raw = typeof content === 'string' ? new TextEncoder().encode(content) : content.slice()
      files.set(this.uri, { bytes: raw, mtimeMs: Date.now() })
    }
    delete() {
      files.delete(this.uri)
    }
    async move(dest, options = {}) {
      const entry = files.get(this.uri)
      if (!entry) throw new Error(`ENOENT: ${this.uri}`)
      if (files.has(dest.uri) && options.overwrite !== true) {
        throw new Error('DestinationAlreadyExists')
      }
      ensureParents(dest.uri)
      files.set(dest.uri, { bytes: entry.bytes, mtimeMs: Date.now() })
      files.delete(this.uri)
    }
    open() {
      ensureParents(this.uri)
      if (!files.has(this.uri)) {
        files.set(this.uri, { bytes: new Uint8Array(0), mtimeMs: Date.now() })
      }
      const targetUri = this.uri
      return {
        offset: 0,
        async readBytes(length) {
          const entry = files.get(targetUri)
          if (!entry) throw new Error(`ENOENT: ${targetUri}`)
          const start = Math.min(this.offset, entry.bytes.byteLength)
          const end = Math.min(start + length, entry.bytes.byteLength)
          const slice = entry.bytes.slice(start, end)
          this.offset = end
          return slice
        },
        async writeBytes(chunk) {
          const entry = files.get(targetUri) ?? { bytes: new Uint8Array(0), mtimeMs: Date.now() }
          const needed = this.offset + chunk.byteLength
          const next = needed > entry.bytes.byteLength ? new Uint8Array(needed) : entry.bytes
          if (next !== entry.bytes) {
            next.set(entry.bytes, 0)
          }
          next.set(chunk, this.offset)
          this.offset += chunk.byteLength
          files.set(targetUri, { bytes: next, mtimeMs: Date.now() })
        },
        close() {},
      }
    }
  }

  class VirtualDirectory {
    constructor(uri) {
      this.uri = normalize(uri)
      this.name = this.uri.slice(this.uri.lastIndexOf('/') + 1)
    }
    get exists() {
      if (dirs.has(this.uri)) return true
      const prefix = `${this.uri}/`
      for (const key of files.keys()) {
        if (key.startsWith(prefix)) return true
      }
      return false
    }
    create() {
      ensureParents(`${this.uri}/_`)
      dirs.add(this.uri)
    }
    list() {
      const prefix = `${this.uri}/`
      const childDirs = new Set()
      const out = []
      for (const key of files.keys()) {
        if (!key.startsWith(prefix)) continue
        const rest = key.slice(prefix.length)
        const slash = rest.indexOf('/')
        if (slash === -1) {
          out.push(new VirtualFile(key))
        } else {
          childDirs.add(`${this.uri}/${rest.slice(0, slash)}`)
        }
      }
      for (const dirUri of childDirs) {
        out.push(new VirtualDirectory(dirUri))
      }
      return out
    }
  }

  return {
    files,
    cacheRoot,
    docRoot,
    module: {
      File: VirtualFile,
      Directory: VirtualDirectory,
      Paths: { document: docRoot, cache: cacheRoot, availableDiskSpace: 1024 * 1024 * 1024 },
    },
  }
}

test('1A. 流式切后台即时刷盘与思考增量检查点：未满 800 字 / 1.5s 窗口在切后台时立即落盘，终态后注销刷盘器防覆盖', async () => {
  let nowMs = 1_000
  let seq = 0
  const planPorts = {
    clock: { now: () => nowMs },
    ids: { next: () => `id-${(seq += 1)}` },
    settings: { read: () => ({ thinking: true, search: false, reasoning: 'on' }) },
    model: { current: () => 'deepseek-chat' },
  }
  const registry = createChatRoundRegistry()
  const roundSaves = []
  let persistedSession = null

  const store = {
    loadSession: async () => persistedSession ?? undefined,
    saveSession: async (session, guard) => {
      if (guard && !guard()) return
      persistedSession = session
      roundSaves.push({ kind: 'full', session })
    },
    saveRoundChanges: async (session, replyId, _prev, guard) => {
      if (guard && !guard()) return
      persistedSession = session
      roundSaves.push({ kind: 'round', session, replyId })
    },
  }

  let pushEvent
  let finishStream
  const queue = []
  const waiters = []
  pushEvent = (ev) => {
    const waiter = waiters.shift()
    if (waiter) waiter({ value: ev, done: false })
    else queue.push({ value: ev, done: false })
  }
  finishStream = () => {
    const waiter = waiters.shift()
    if (waiter) waiter({ value: undefined, done: true })
    else queue.push({ value: undefined, done: true })
  }

  const transport = {
    stream: () => ({
      [Symbol.asyncIterator]() {
        return {
          next() {
            if (queue.length > 0) return Promise.resolve(queue.shift())
            return new Promise((resolve) => waiters.push(resolve))
          },
        }
      },
    }),
  }

  const newCancellation = () => {
    let cancelled = false
    const listeners = []
    return {
      get cancelled() {
        return cancelled
      },
      onCancel(fn) {
        listeners.push(fn)
        return () => {}
      },
      cancel() {
        cancelled = true
        for (const fn of listeners.splice(0)) fn()
      },
    }
  }

  const plan = planSend({ session: null, text: '请深入分析', files: [] }, planPorts)

  const roundPromise = runRound(
    { store, registry, transport, newCancellation, plan: planPorts, canContinue: () => false },
    plan,
  )

  // 等待首次保存落盘
  await new Promise((r) => setImmediate(r))
  assert.equal(roundSaves.length, 1)

  // 1) 发送小于阈值（仅 30 字思考 + 20 字正文，耗时 200ms < 1500ms）
  nowMs = 1_200
  pushEvent({ type: 'message_start', message: { id: 'm-remote', model: 'deepseek-chat' } })
  pushEvent({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } })
  pushEvent({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '先梳理边界条件与状态迁移。' } })
  pushEvent({ type: 'content_block_stop', index: 0 })
  pushEvent({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } })
  pushEvent({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: '第一段核心结论：' } })
  await new Promise((r) => setImmediate(r))

  // 未达 800 字且未满 1.5s，常规检查点尚未触发
  assert.equal(roundSaves.length, 1)

  // 模拟切后台触发 flushCheckpoints()：必须立刻把内存里的思考与正文增量刷进存储！
  await registry.flushCheckpoints()
  assert.equal(roundSaves.length, 2)
  const bgReply = persistedSession.messages.find((m) => m.role === 'assistant')
  assert.equal(bgReply.status, 'streaming')
  assert.equal(getReplyText(bgReply), '第一段核心结论：')
  assert.equal(bgReply.blocks[0].type, 'thinking')
  assert.equal(bgReply.blocks[0].thinking, '先梳理边界条件与状态迁移。')

  // 无新事件时再次切后台不应重复空写库
  await registry.flushCheckpoints()
  assert.equal(roundSaves.length, 2)

  // 2) 纯思考块超过 CHECKPOINT_CHARS（800 字）且时间仅推进 100ms，也必须自动触发落盘检查点
  nowMs = 1_300
  pushEvent({ type: 'content_block_start', index: 2, content_block: { type: 'thinking', thinking: '', signature: '' } })
  pushEvent({
    type: 'content_block_delta',
    index: 2,
    delta: { type: 'thinking_delta', thinking: '思'.repeat(CHECKPOINT_CHARS + 10) },
  })
  await new Promise((r) => setImmediate(r))
  assert.equal(roundSaves.length, 3)

  // 3) 正常收尾落终态 done 后，后台刷盘器已注销，再调 flushCheckpoints 绝不覆盖终态
  pushEvent({ type: 'content_block_stop', index: 2 })
  pushEvent({ type: 'content_block_stop', index: 1 })
  pushEvent({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null } })
  pushEvent({ type: 'message_stop' })
  finishStream()

  const outcome = await roundPromise
  assert.equal(outcome.ok, true)
  assert.equal(persistedSession.messages.find((m) => m.role === 'assistant').status, 'done')
  const savesAfterDone = roundSaves.length
  await registry.flushCheckpoints()
  assert.equal(roundSaves.length, savesAfterDone)
})

test('1B. 编辑态草稿持久化与前后台联动：切后台立即保存普通草稿+编辑态草稿、杀后台重启精准恢复、取消或提交落盘后自动清理、悬空消息ID自愈', async () => {
  const memFiles = (() => {
    const entries = new Map()
    return {
      entries,
      exists: async (name) => entries.has(name),
      readBytes: async (name) => entries.get(name).slice(),
      writeBytes: async (name, bytes) => {
        entries.set(name, bytes.slice())
      },
      remove: async (name) => {
        entries.delete(name)
      },
      list: async (dir) => [...entries.keys()].filter((name) => name.startsWith(`${dir}/`)),
    }
  })()

  const baseSession = {
    id: 'sess-edit-1',
    title: '编辑草稿测试会话',
    createdAt: 100,
    updatedAt: 200,
    rootMessageId: 'u-1',
    messages: [
      { id: 'u-1', role: 'user', content: '原始第一问', createdAt: 100, parentId: null, selectedChildId: 'a-1', files: [] },
      { id: 'a-1', role: 'assistant', createdAt: 150, parentId: 'u-1', model: 'deepseek-chat', prefix: false, status: 'done', blocks: [{ type: 'text', text: '原始第一答' }] },
    ],
  }

  let currentSession = baseSession
  let visibility = 'foreground'
  const lifecycleListeners = new Set()
  const lifecycle = {
    capability: () => ({ status: 'available' }),
    snapshot: () => ({ visibility, connectivity: 'online' }),
    subscribe: (fn) => {
      lifecycleListeners.add(fn)
      fn({ visibility, connectivity: 'online' })
      return () => lifecycleListeners.delete(fn)
    },
  }
  const setVisibility = (next) => {
    visibility = next
    for (const fn of [...lifecycleListeners]) fn({ visibility, connectivity: 'online' })
  }

  let flushCheckpointCalls = 0
  let editShouldFailBeforePersist = false
  const makeCore = () => {
    const draftStore = createComposerDraftStore(memFiles, 'sess-edit-1')
    let idSeq = 0
    return {
      draftStore,
      core: createChatScreenCore({
        sessionId: 'sess-edit-1',
        clock: { now: () => 5_000 },
        ids: { next: () => `req-${(idSeq += 1)}` },
        lifecycle,
        checkpoints: { recoverInterruptedCheckpoints: async () => [] },
        flushStreamingCheckpoint: async () => {
          flushCheckpointCalls += 1
        },
        draft: {
          load: () => draftStore.load(),
          restoreAttachments: () => {},
          save: (text, editing) =>
            draftStore.save({
              text,
              attachments: [],
              ...(editing === undefined ? {} : { editing }),
            }),
        },
        useCases: {
          load: async () => ({ ok: true, session: currentSession }),
          send: async () => ({ ok: false, code: 'unused', retryable: false, message: 'unused' }),
          regenerate: async () => ({ ok: false, code: 'unused', retryable: false, message: 'unused' }),
          switchVersion: async () => ({ ok: true, session: currentSession }),
          edit: async ({ messageId, content, onInitialPersisted }) => {
            if (editShouldFailBeforePersist) {
              return { ok: false, code: 'chat-initial-save-timeout', retryable: true, message: '首次落盘超时' }
            }
            const editedSession = {
              ...currentSession,
              rootMessageId: 'u-2',
              messages: [
                ...currentSession.messages,
                { id: 'u-2', role: 'user', content, createdAt: 300, parentId: null, selectedChildId: 'a-2', files: [] },
                { id: 'a-2', role: 'assistant', createdAt: 310, parentId: 'u-2', model: 'deepseek-chat', prefix: false, status: 'done', blocks: [{ type: 'text', text: `针对「${content}」的新回复` }] },
              ],
            }
            currentSession = editedSession
            onInitialPersisted?.(editedSession, 'a-2')
            return {
              ok: true,
              session: editedSession,
              replyId: 'a-2',
              status: 'done',
              text: `针对「${content}」的新回复`,
              hasText: true,
            }
          },
        },
      }),
    }
  }

  // 1) 输入普通草稿 + 进入历史消息编辑并改稿（防抖尚未到期），立刻切后台（模拟去系统相机拍照被杀进程）
  const first = makeCore()
  await first.core.boot()
  first.core.actions.draftChange('底部未发送的新提问')
  first.core.actions.beginEdit('u-1')
  first.core.actions.changeEditDraft('修改了一半的长提示词（去相册选图前）')

  // 立刻切到后台：不等待 300ms 防抖定时器，草稿与流式检查点必须同步触发刷盘
  setVisibility('background')
  const savedAfterBg = await first.draftStore.load()
  assert.equal(flushCheckpointCalls, 1)
  assert.deepEqual(savedAfterBg, {
    text: '底部未发送的新提问',
    attachments: [],
    editing: { messageId: 'u-1', text: '修改了一半的长提示词（去相册选图前）' },
  })
  first.core.dispose()

  // 2) 模拟进程被杀后冷启动重进会话：普通草稿与编辑态草稿双双精准恢复！
  setVisibility('foreground')
  const second = makeCore()
  await second.core.boot()
  assert.equal(second.core.getSnapshot().composer.draft, '底部未发送的新提问')
  assert.deepEqual(second.core.getSnapshot().editing, {
    messageId: 'u-1',
    draft: '修改了一半的长提示词（去相册选图前）',
    canSend: true,
  })

  // 3) 点击取消编辑：盘上 editing 立即清除，但底部未发送的普通草稿完好保留
  second.core.actions.cancelEdit()
  assert.equal(second.core.getSnapshot().editing.messageId, null)
  assert.deepEqual(await second.draftStore.load(), {
    text: '底部未发送的新提问',
    attachments: [],
  })

  // 4) 再次进入编辑并提交：若首次落盘前失败，编辑态保留；落盘成功后 editing 自动从磁盘清除
  second.core.actions.beginEdit('u-1')
  second.core.actions.changeEditDraft('准备正式提交的新问题')
  editShouldFailBeforePersist = true
  second.core.actions.commitEdit('u-1', '准备正式提交的新问题')
  await new Promise((r) => setImmediate(r))
  // 落盘前失败：用户编辑框不丢
  assert.equal(second.core.getSnapshot().editing.messageId, 'u-1')
  assert.equal((await second.draftStore.load())?.editing?.text, '准备正式提交的新问题')

  // 重试提交并成功落盘：editing 自动清空并落盘清理
  editShouldFailBeforePersist = false
  second.core.actions.commitEdit('u-1', '准备正式提交的新问题')
  await new Promise((r) => setImmediate(r))
  assert.equal(second.core.getSnapshot().editing.messageId, null)
  assert.deepEqual(await second.draftStore.load(), {
    text: '底部未发送的新提问',
    attachments: [],
  })
  second.core.dispose()

  // 5) 负向自愈：磁盘残留指向已不存在消息 ID 的 editing 记录时，boot 不进入悬空编辑态并自动清理脏字段
  await createComposerDraftStore(memFiles, 'sess-edit-1').save({
    text: '',
    attachments: [],
    editing: { messageId: 'non-existent-user-msg', text: '脏残留' },
  })
  const third = makeCore()
  await third.core.boot()
  assert.equal(third.core.getSnapshot().editing.messageId, null)
  assert.equal(await third.draftStore.load(), null)
  third.core.dispose()
})

test('2A. 大包流式导出防 OOM：exportHistoryStream + createStreamingZipSink + openCacheWriteStream 逐附件单飞校验写出，哈希不符中止并清零半成品', async () => {
  const vfs = createVirtualNativeFsModule()
  const blobA = new Uint8Array(320 * 1024).fill(0x41)
  const blobB = new Uint8Array(384 * 1024).fill(0x42)
  const shaA = await sha256Hex(blobA)
  const shaB = await sha256Hex(blobB)
  const blobMap = new Map([
    ['att:a', blobA],
    ['att:b', blobB],
  ])

  let activeOriginalReads = 0
  let maxConcurrentOriginalReads = 0
  let totalReadCalls = 0

  const exportPorts = {
    readSessions: async () => {
      throw new Error('iterateSessions should be preferred over whole-array readSessions')
    },
    iterateSessions: async function* () {
      yield {
        id: 's-stream-1',
        title: '流式导出会话 1',
        rootMessageId: 'm-1',
        createdAt: 100,
        updatedAt: 200,
        messages: [
          {
            id: 'm-1',
            role: 'user',
            parentId: null,
            content: '带两个大附件',
            createdAt: 100,
            attachments: [
              { id: 'att:a', name: 'photoA.jpg', mimeType: 'image/jpeg', size: blobA.byteLength, sha256: shaA },
              { id: 'att:b', name: 'photoB.png', mimeType: 'image/png', size: blobB.byteLength, sha256: null },
              { id: 'att:missing', name: 'gone.pdf', mimeType: 'application/pdf', size: 999, sha256: null },
            ],
          },
          {
            id: 'm-2',
            role: 'assistant',
            parentId: 'm-1',
            content: '已收到两个附件',
            createdAt: 150,
            attachments: [],
          },
        ],
      }
    },
    hashOriginal: async (id) => {
      const b = blobMap.get(id)
      return b === undefined ? undefined : { sha256: await sha256Hex(b), byteLength: b.byteLength }
    },
    readOriginal: async (id) => {
      const b = blobMap.get(id)
      if (b === undefined) return undefined
      activeOriginalReads += 1
      maxConcurrentOriginalReads = Math.max(maxConcurrentOriginalReads, activeOriginalReads)
      totalReadCalls += 1
      await new Promise((r) => setImmediate(r))
      activeOriginalReads -= 1
      return b
    },
    hash: (bytes) => sha256Hex(bytes),
  }

  const fileName = 'jingluo-history-20261211-0930.zip'
  const cacheWriter = openCacheWriteStream(fileName, { module: vfs.module })
  const zipSink = createStreamingZipSink((chunk) => cacheWriter.write(chunk))
  const exported = await exportHistoryStream(exportPorts, (entry) => zipSink.writeEntry(entry))
  const totalZipBytes = await zipSink.finish()
  zipSink.terminate()
  const committed = await cacheWriter.commit()

  assert.equal(maxConcurrentOriginalReads, 1, '附件原件读取必须严格单飞，不得并发堆积')
  assert.equal(totalReadCalls, 2, '预检走 hashOriginal 零整包读取，仅写出阶段逐个读 1 次')
  assert.equal(exported.stats.sessions, 1)
  assert.equal(exported.stats.originals, 2)
  assert.equal(exported.stats.missingOriginals, 1)
  assert.equal(committed.byteLength, totalZipBytes)
  assert.equal(vfs.files.size, 1, '临时 .partial 文件在原子提交后无残留')

  // 用标准 unzipArchive 验证产出的流式 ZIP 结构与原件逐字节一致
  const zipBytes = vfs.files.get(committed.uri).bytes
  const entries = await unzipArchive(zipBytes)
  const inspected = inspectArchive(entries)
  assert.equal(inspected.document.sessions.length, 1)
  assert.deepEqual(inspected.originals.get('att:a'), blobA)
  assert.deepEqual(inspected.originals.get('att:b'), blobB)

  // 负向验证：原件磁盘哈希损坏时中止流式导出，abort 清零 .partial 半成品
  const badName = 'jingluo-history-20261211-0931.zip'
  const badWriter = openCacheWriteStream(badName, { module: vfs.module })
  const badSink = createStreamingZipSink((chunk) => badWriter.write(chunk))
  await assert.rejects(
    async () => {
      try {
        await exportHistoryStream(
          {
            ...exportPorts,
            hashOriginal: async (id) => (id === 'att:a' ? { sha256: 'f'.repeat(64), byteLength: blobA.byteLength } : undefined),
          },
          (entry) => badSink.writeEntry(entry),
        )
      } catch (err) {
        badSink.terminate()
        await badWriter.abort()
        throw err
      }
    },
    { code: 'historyOriginalHashMismatch' },
  )
  assert.equal(vfs.files.has(`${vfs.cacheRoot}/${badName}`), false)
  assert.equal([...vfs.files.keys()].some((k) => k.includes('.partial-')), false)
})

test('2B. 大包流式解压与磁盘溢出导入防 OOM：F09 与官方 v3 归档在解压/选模式期 JS 堆零原件驻留、提交期单条按需读取、CRC 损坏即刻拦截并清理溢出池', async () => {
  const vfs = createVirtualNativeFsModule()
  const rawImg1 = new Uint8Array(200 * 1024).map((_, i) => (i * 31) & 0xff)
  const rawImg2 = new Uint8Array(260 * 1024).map((_, i) => (i * 17 + 3) & 0xff)
  const sha1 = await sha256Hex(rawImg1)
  const sha2 = await sha256Hex(rawImg2)

  // 构造带两个二进制大附件的 F09 ZIP 并直接落入虚拟文件系统（模拟本地 200MB 备份包）
  const f09Entries = encodeArchive(
    {
      formatVersion: ARCHIVE_FORMAT_VERSION,
      requiredFeatures: ['sessions', 'message-tree', 'attachments'],
      sessions: [
        {
          id: 'f09-large-session',
          title: 'F09 大附件流式导入',
          rootMessageId: 'msg-u',
          createdAt: 1_000,
          updatedAt: 2_000,
          messages: [
            {
              id: 'msg-u',
              role: 'user',
              parentId: null,
              content: '包含两张高分辨率原图',
              createdAt: 1_000,
              attachments: [
                { id: `att-${sha1.slice(0, 16)}`, name: 'raw1.jpg', mimeType: 'image/jpeg', size: rawImg1.byteLength, sha256: sha1 },
                { id: `att-${sha2.slice(0, 16)}`, name: 'raw2.png', mimeType: 'image/png', size: rawImg2.byteLength, sha256: sha2 },
              ],
            },
            {
              id: 'msg-a',
              role: 'assistant',
              parentId: 'msg-u',
              content: '解析完毕',
              createdAt: 1_500,
              attachments: [],
            },
          ],
        },
      ],
    },
    new Map([
      [`att-${sha1.slice(0, 16)}`, rawImg1],
      [`att-${sha2.slice(0, 16)}`, rawImg2],
    ]),
  )

  const zipUri = `${vfs.cacheRoot}/f09-large.zip`
  const zipFileBytes = zipSync(Object.fromEntries(f09Entries.map((e) => [e.path, e.bytes])), { level: 6 })
  await new vfs.module.File(zipUri).write(zipFileBytes)

  // 1) 通过随机切片句柄 + 磁盘溢出池流式解压
  const reader = openUriRandomAccessReader(zipUri, { module: vfs.module })
  const spill = createPrivateArchiveSpillStore({ module: vfs.module })
  const entries = await unzipArchiveSource(reader, { spill })
  await reader.close()

  const originalEntries = entries.filter((e) => e.path.startsWith('originals/'))
  assert.equal(originalEntries.length, 2)
  for (const entry of originalEntries) {
    assert.equal(entry.bytes.byteLength, 0, '解压后附件原件不得驻留在 JS Uint8Array 中')
    assert.ok(entry.lazy !== undefined, '附件条目必须携带磁盘懒读取句柄')
    assert.equal(typeof entry.lazy.sha256, 'string')
  }

  // 包装 lazy.readBytes 监控并发度
  let activeLazyReads = 0
  let maxConcurrentLazyReads = 0
  for (const entry of originalEntries) {
    const rawRead = entry.lazy.readBytes
    entry.lazy = {
      ...entry.lazy,
      readBytes: async () => {
        activeLazyReads += 1
        maxConcurrentLazyReads = Math.max(maxConcurrentLazyReads, activeLazyReads)
        try {
          await new Promise((r) => setImmediate(r))
          return await rawRead()
        } finally {
          activeLazyReads -= 1
        }
      },
    }
  }

  // 2) 走完整 SQLite 生产历史导入事务（merge 模式，覆盖 staging -> verifyStaged -> publish -> readback）
  const env = await createEnv()
  const transactAppend = hd.createAppendImportTransaction({
    driver: env.driver,
    hash: sha256Hex,
    options: env.repoOptions,
    readScopeId: () => SCOPE,
    transaction: (work) => env.driver.transaction((tx) => work(tx, 0)),
  })
  const fullDeps = hd.createMobileHistoryDeps({
    ...env.recovery,
    transactAppend,
  })
  const historyPorts = {
    history: {
      export: async () => ({ entries: [] }),
      inspect: inspectArchive,
      plan: planImport,
      commit: async () => assert.fail('must use prepareImport'),
      prepareImport: fullDeps.prepareImport,
      append: fullDeps.append,
    },
    sessions: { list: async () => [] },
  }

  const importOutcome = await runArchiveImport(historyPorts, entries, 'merge')
  assert.equal(importOutcome.added, 1)
  assert.equal(importOutcome.attachments, 2)
  assert.equal(maxConcurrentLazyReads, 1, '提交期懒原件读取并发度恒为 1，不在内存堆叠多份附件')

  // 验证落入 SQLite + 内容寻址仓的数据逐字节完整
  const savedSession = await env.sessionStore.loadSession('f09-large-session')
  assert.equal(savedSession?.title, 'F09 大附件流式导入')
  assert.deepEqual(await env.attachmentPorts.readOriginal(`att-${sha1.slice(0, 16)}`), rawImg1)
  assert.deepEqual(await env.attachmentPorts.readOriginal(`att-${sha2.slice(0, 16)}`), rawImg2)

  // 清理溢出池后，`<cache>/legacy-import/` 下零溢出临时文件残留
  await spill.cleanup()
  assert.equal([...vfs.files.keys()].some((k) => k.includes('legacy-import-spill-')), false)

  // 3) 官方 DeepSeek v3 ZIP 同样支持磁盘溢出懒原件流式导入
  const v3Date = '2026-01-02T00:00:00Z'
  const v3ImgPath = 'chat_sessions/v3-s1_files/diagram.png'
  const v3ZipBytes = zipSync({
    'manifest.json': new TextEncoder().encode(JSON.stringify({ export_format_version: 3 })),
    'chat_sessions/v3-s1.json': new TextEncoder().encode(
      JSON.stringify({
        id: 'v3-s1',
        title: '官方导出带图会话',
        inserted_at: v3Date,
        updated_at: v3Date,
        current_message_id: 1,
        messages: [
          {
            id: 1,
            parent_id: null,
            role: 'USER',
            status: 'FINISHED',
            thinking_enabled: false,
            search_enabled: false,
            accumulated_token_usage: 0,
            inserted_at: v3Date,
            fragments: [
              { type: 'REQUEST', content: '请看架构图' },
              {
                type: 'FILE',
                files: [
                  {
                    id: 'v3-file-1',
                    file_name: 'diagram.png',
                    file_size: rawImg1.byteLength,
                    token_usage: 0,
                    inserted_at: v3Date,
                    export_path: v3ImgPath,
                    is_image: true,
                    width: 800,
                    height: 600,
                  },
                ],
              },
            ],
          },
        ],
      }),
    ),
    'chat_session_index.json': new TextEncoder().encode(
      JSON.stringify([{ id: 'v3-s1', title: '官方导出带图会话', message_count: 1, inserted_at: v3Date, updated_at: v3Date }]),
    ),
    [v3ImgPath]: [rawImg1, { level: 0 }],
  })
  const v3Uri = `${vfs.cacheRoot}/v3-large.zip`
  await new vfs.module.File(v3Uri).write(v3ZipBytes)
  const v3Reader = openUriRandomAccessReader(v3Uri, { module: vfs.module })
  const v3Spill = createPrivateArchiveSpillStore({ module: vfs.module })
  const v3Entries = await unzipArchiveSource(v3Reader, { spill: v3Spill })
  await v3Reader.close()

  const v3AttachmentEntry = v3Entries.find((e) => e.path === v3ImgPath)
  assert.equal(v3AttachmentEntry?.bytes.byteLength, 0)
  assert.equal(v3AttachmentEntry?.lazy?.sha256, sha1)

  const v3Outcome = await runArchiveImport(historyPorts, v3Entries, 'skip')
  assert.equal(v3Outcome.added, 1)
  assert.equal(v3Outcome.attachments, 1)
  await v3Spill.cleanup()
  assert.equal([...vfs.files.keys()].some((k) => k.includes('legacy-import-spill-')), false)

  // 4) 负向验证：篡改溢出附件段 1 个字节破坏 CRC-32 时，unzipArchiveSource 当场拒绝并自动清理半截溢出文件
  const corruptedZip = v3ZipBytes.slice()
  const markerOffset = Buffer.from(corruptedZip).indexOf(Buffer.from(rawImg1.subarray(0, 32)))
  assert.ok(markerOffset > 0)
  corruptedZip[markerOffset + 10] ^= 0xff
  const badUri = `${vfs.cacheRoot}/v3-corrupt.zip`
  await new vfs.module.File(badUri).write(corruptedZip)
  const badReader = openUriRandomAccessReader(badUri, { module: vfs.module })
  const badSpill = createPrivateArchiveSpillStore({ module: vfs.module })
  await assert.rejects(unzipArchiveSource(badReader, { spill: badSpill }), {
    name: 'ArchiveZipError',
    reason: 'corrupt',
  })
  await badReader.close()
  await badSpill.cleanup()
  assert.equal([...vfs.files.keys()].some((k) => k.includes('legacy-import-spill-')), false)
})

test('2C. 链接导入流式写盘防 OOM：streamZipBounded + openPrivateImportWriteStream 按块落盘，超限即刻熔断并删半截暂存文件', async () => {
  const vfs = createVirtualNativeFsModule()
  const chunk1 = new Uint8Array(40 * 1024).fill(0x31)
  const chunk2 = new Uint8Array(40 * 1024).fill(0x32)

  const makeMockFetch = (chunks, contentLength) => async () => ({
    ok: true,
    status: 200,
    headers: { get: (k) => (k.toLowerCase() === 'content-length' ? contentLength : null) },
    body: new ReadableStream({
      start(controller) {
        for (const c of chunks) controller.enqueue(c)
        controller.close()
      },
    }),
  })

  // 1) 正常限额内流式落盘：无需在 JS 内存中拼接整包 chunks[]
  const writer = openPrivateImportWriteStream({
    module: vfs.module,
    fileName: 'link-ok.zip',
    maxBytes: 128 * 1024,
  })
  const total = await streamZipBounded('https://example.test/archive.zip', {
    limitBytes: 128 * 1024,
    fetchResponse: makeMockFetch([chunk1, chunk2], null),
    onChunk: (chunk) => writer.write(chunk),
  })
  const committed = await writer.commit()
  assert.equal(total, 80 * 1024)
  assert.equal(committed.byteLength, 80 * 1024)
  assert.equal(vfs.files.get(committed.uri).bytes.byteLength, 80 * 1024)

  // 2) 超出上限时在流式接收中途即刻熔断并清空临时文件
  const overWriter = openPrivateImportWriteStream({
    module: vfs.module,
    fileName: 'link-over.zip',
    maxBytes: 64 * 1024,
  })
  await assert.rejects(
    async () => {
      try {
        await streamZipBounded('https://example.test/oversize.zip', {
          limitBytes: 64 * 1024,
          fetchResponse: makeMockFetch([chunk1, chunk2], null),
          onChunk: (chunk) => overWriter.write(chunk),
        })
      } catch (err) {
        await overWriter.abort()
        throw err
      }
    },
    { name: 'ImportTooLargeError' },
  )
  assert.equal([...vfs.files.keys()].some((k) => k.includes('link-over.zip') || k.endsWith('.tmp')), false)
})
