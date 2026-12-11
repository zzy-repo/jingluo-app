// [layer: unit | 依赖: 无（内存端口 + 真实 guard，IDB 只换边界） | 耗时: <3s]
// W8-09：F08 attachments + F09 history。守的是一组「静默丢东西」的失败模式：
//   [A10] 含多分支 + 附件的归档：导入 → 导出 → 再导入，ID / 树 / 正文 / 原件哈希一致；
//   [A11/B21] 越界路径（Zip Slip）、超限条目、未知关键格式被**拒绝**，且一个字节都不写；
//   [E10] 缺原件是**可见状态**（不是空文本）；未知非关键字段无损往返（C06）；
//   [负向对照] 摘掉保护点（快照守卫）后导入必须被拒，且事务根本没开始。
// 规范：13 §A10/A11、14 §B21、15 §C05/C06/E10、09-backup-design §5.3。
//   node --import ./tests/helpers/injected.mjs tests/unit/w8-09-feat-assets-history.test.mjs
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()

const attachments = await loadTsModule('src/features/attachments/index.ts')
const history = await loadTsModule('src/features/history/index.ts')

const encoder = new TextEncoder()
const nodeSha256 = async (bytes) => createHash('sha256').update(Buffer.from(bytes)).digest('hex')
const enc = (text) => encoder.encode(text)

const rejectsWithCode = async (promise, code) => {
  const error = await promise.then(
    () => null,
    (thrown) => thrown
  )
  assert.ok(error !== null, `应当失败（期望 ${code}）`)
  assert.equal(error.code, code, `期望失败码 ${code}，实际 ${error.name}:${error.code} / ${error.message}`)
  return error
}

const throwsWithCode = (run, code) => {
  try {
    run()
  } catch (error) {
    assert.equal(error.code, code, `期望失败码 ${code}，实际 ${error.name}:${error.code} / ${error.message}`)
    return error
  }
  return assert.fail(`应当抛出 ${code}`)
}

// ───────────────────────── 内存世界（附件库 + 会话库 + 单一事务） ─────────────────────────
const createWorld = () => {
  const metas = new Map()
  const originals = new Map()
  const progress = new Map()
  const serverIds = new Map()
  const refs = []
  const sessions = new Map()
  const events = []
  const behavior = { failOnCommit: false, failOnPutSession: null }

  const port = {
    readMeta: async (id) => metas.get(id),
    writeMeta: async (meta) => {
      metas.set(meta.id, meta)
    },
    readOriginal: async (id) => originals.get(id),
    writeOriginal: async (id, bytes) => {
      originals.set(id, bytes)
    },
    deleteOriginal: async (id) => {
      originals.delete(id)
      events.push(`delete-original:${id}`)
    },
    readParseProgress: async (id) => progress.get(id),
    saveParseProgress: async (p) => {
      progress.set(p.attachmentId, p)
    },
    readServerId: async (id) => serverIds.get(id),
    saveServerId: async (id, serverId) => {
      serverIds.set(id, serverId)
    },
  }

  const refPort = {
    readAll: async () => [...refs],
    add: async (ref) => {
      const duplicated = refs.some(
        (item) =>
          item.attachmentId === ref.attachmentId &&
          item.sessionId === ref.sessionId &&
          item.messageId === ref.messageId
      )
      if (!duplicated) {
        refs.push(ref)
      }
    },
    remove: async (list) => {
      for (const ref of list) {
        const index = refs.findIndex(
          (item) =>
            item.attachmentId === ref.attachmentId &&
            item.sessionId === ref.sessionId &&
            item.messageId === ref.messageId
        )
        if (index >= 0) {
          refs.splice(index, 1)
        }
      }
    },
  }

  const attachmentDeps = {
    port,
    refs: refPort,
    hash: nodeSha256,
    limits: { maxOriginalBytes: 4096, parseBatchBytes: 4, maxParsedChars: 10_000 },
    yieldTo: async () => {},
  }

  const beginTransaction = async () => {
    events.push('begin')
    const stagedSessions = new Map(sessions)
    const stagedOriginals = new Map(originals)
    const stagedMetas = new Map(metas)
    return {
      putSession: async (session, action) => {
        if (behavior.failOnPutSession === session.id) {
          throw new Error('disk full')
        }
        stagedSessions.set(session.id, session)
        events.push(`session:${action}:${session.id}`)
      },
      readSession: async (id) => stagedSessions.get(id),
      putAttachment: async (meta) => {
        stagedMetas.set(meta.id, meta)
        events.push(`meta:${meta.id}`)
      },
      putOriginal: async (id, bytes) => {
        stagedOriginals.set(id, bytes)
        events.push(`original:${id}`)
      },
      commit: async () => {
        if (behavior.failOnCommit) {
          throw new Error('commit rejected')
        }
        sessions.clear()
        for (const [id, session] of stagedSessions) {
          sessions.set(id, session)
        }
        originals.clear()
        for (const [id, bytes] of stagedOriginals) {
          originals.set(id, bytes)
        }
        metas.clear()
        for (const [id, meta] of stagedMetas) {
          metas.set(id, meta)
        }
        events.push('commit')
      },
      rollback: async () => {
        events.push('rollback')
      },
    }
  }

  const commitPorts = { beginTransaction, hash: nodeSha256 }
  const exportPorts = {
    readSessions: async (ids) => {
      if (Array.isArray(ids)) {
        return ids.map((id) => sessions.get(id)).filter((session) => session !== undefined)
      }
      return [...sessions.values()]
    },
    readOriginal: async (id) => originals.get(id),
    hash: nodeSha256,
  }

  return {
    metas,
    originals,
    progress,
    serverIds,
    refs,
    sessions,
    events,
    behavior,
    attachmentDeps,
    commitPorts,
    exportPorts,
    beginTransaction,
  }
}

class SnapshotGuardError extends Error {
  constructor(phase, message) {
    super(message)
    this.name = 'SnapshotGuardError'
    this.phase = phase
  }
}

/** 快照守卫的纯内存替身：`mode` 用来制造「快照对不上」的现场（负向对照）。 */
const protectionWith = async (mode = 'ok') =>
  history.createImportProtection(async (run) => {
    if (mode === 'capture-fails') throw new SnapshotGuardError('capture', 'snapshot storage unavailable')
    if (mode === 'manifest-unreadable') throw new SnapshotGuardError('verify', 'manifest unreadable')
    if (mode === 'bad-digest') throw new SnapshotGuardError('verify', 'manifest sha256 mismatch')
    return run()
  })

// ───────────────────────── 归档现场：两个会话、一条分支、两份原件、一份缺原件 ─────────────────────────
const buildArchive = async () => {
  const bytesA = enc('春天你好 🙂 hello')
  const bytesC = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x09, 0x01, 0x02])
  const shaA = await nodeSha256(bytesA)
  const shaC = await nodeSha256(bytesC)
  const ghostSha = 'e'.repeat(64)
  const document = {
    formatVersion: 1,
    requiredFeatures: ['sessions', 'message-tree', 'attachments'],
    sessions: [
      {
        id: 's1',
        title: '含分支',
        rootMessageId: 'a1',
        createdAt: 10,
        updatedAt: 20,
        messages: [
          {
            id: 'u1',
            role: 'user',
            parentId: null,
            content: '问题',
            createdAt: 10,
            attachments: [
              { id: `att:${shaA}`, name: 'note.txt', mimeType: 'text/plain', size: bytesA.length, sha256: shaA },
              // 归档里没有这条原件：缺原件是合法状态，且必须可见（E10）
              { id: `att:${ghostSha}`, name: 'ghost.pdf', mimeType: 'application/pdf', size: 1234, sha256: ghostSha },
            ],
          },
          { id: 'a1', role: 'assistant', parentId: 'u1', content: '答一', createdAt: 11, attachments: [] },
          { id: 'a2', role: 'assistant', parentId: 'u1', content: '答二', createdAt: 12, attachments: [] },
        ],
      },
      {
        id: 's2',
        title: null,
        rootMessageId: 'u2',
        createdAt: 30,
        updatedAt: 30,
        messages: [
          {
            id: 'u2',
            role: 'user',
            parentId: null,
            content: '图片',
            createdAt: 30,
            attachments: [
              { id: `att:${shaC}`, name: 'pic.png', mimeType: 'image/png', size: bytesC.length, sha256: shaC },
            ],
          },
          { id: 'a3', role: 'assistant', parentId: 'u2', content: '收到', createdAt: 31, attachments: [] },
        ],
      },
    ],
  }
  const originals = new Map([
    [`att:${shaA}`, bytesA],
    [`att:${shaC}`, bytesC],
  ])
  const entries = history.encodeArchive(document, originals)
  return { document, originals, entries, bytesA, bytesC, shaA, shaC, ghostSha }
}

/** 导入一趟；返回 inspection / plan / 提交结果，供各用例复用同一套装配。 */
const importInto = async (world, entries, options = {}) => {
  const inspection = history.inspectArchive(entries, options.limits)
  const plan = history.planImport(
    inspection,
    { sessionIds: [...world.sessions.keys()], attachments: [...world.metas.values()].map((m) => ({ id: m.id, sha256: m.sha256 })) },
    { strategy: options.strategy ?? 'replace' }
  )
  const result = await history.commitImport(
    { plan, document: inspection.document, originals: inspection.originals },
    world.commitPorts,
    options.protection ?? (await protectionWith('ok'))
  )
  return { inspection, plan, result }
}

/** 会话库的快照（用于「两代必须一致」的断言）。 */
const snapshotOf = async (world) => {
  const ids = [...world.sessions.keys()].sort()
  const sessions = []
  for (const id of ids) {
    const session = world.sessions.get(id)
    const originalsOf = {}
    for (const message of session.messages) {
      for (const attachment of message.attachments) {
        const bytes = world.originals.get(attachment.id)
        originalsOf[attachment.id] = {
          present: bytes !== undefined,
          sha256: bytes === undefined ? null : await nodeSha256(bytes),
          name: attachment.name,
        }
      }
    }
    sessions.push({
      id: session.id,
      title: session.title,
      rootMessageId: session.rootMessageId,
      tree: session.messages.map((message) => ({ id: message.id, parentId: message.parentId, role: message.role })),
      contents: session.messages.map((message) => message.content),
      originals: originalsOf,
    })
  }
  return sessions
}

const entryBytes = (entries) => entries.map((entry) => `${entry.path}:${Buffer.from(entry.bytes).toString('base64')}`)

// ───────────────────────── A10：往返一致 ─────────────────────────
test('A10 导入含多分支+附件的归档再导出再导入：ID / 树 / 正文 / 原件哈希一致', async () => {
  const archive = await buildArchive()
  const first = createWorld()
  const imported = await importInto(first, archive.entries)

  assert.equal(imported.inspection.stats.sessions, 2)
  assert.equal(imported.inspection.stats.messages, 5)
  assert.equal(imported.inspection.stats.attachments, 3)
  assert.equal(imported.inspection.stats.originals, 2)
  assert.equal(imported.inspection.stats.missingOriginals, 1, 'ghost.pdf 没有原件')
  assert.deepEqual(imported.result.written, ['s1', 's2'])
  assert.deepEqual(imported.result.missingOriginals, [`att:${archive.ghostSha}`])

  const treeOf = (world, sessionId) =>
    world.sessions.get(sessionId).messages.map((message) => `${message.id}<-${message.parentId ?? 'null'}`)
  assert.deepEqual(treeOf(first, 's1'), ['u1<-null', 'a1<-u1', 'a2<-u1'], '分支必须原样保留（同父两条回答）')
  assert.deepEqual(treeOf(first, 's2'), ['u2<-null', 'a3<-u2'])
  assert.equal(first.sessions.get('s1').messages[0].content, '问题')
  assert.equal(
    await nodeSha256(first.originals.get(`att:${archive.shaA}`)),
    archive.shaA,
    '原件字节的摘要必须与归档记录一致'
  )
  assert.equal(first.originals.has(`att:${archive.ghostSha}`), false, '缺原件的附件不得凭空造出字节')

  // 导出 → 与第一代归档逐字节相等（固定点）
  const exported = await history.exportHistory(first.exportPorts)
  assert.deepEqual(entryBytes(exported.entries), entryBytes(archive.entries), '导出结果必须与导入的归档逐字节一致')
  assert.deepEqual(
    exported.warnings.map((warning) => warning.code),
    ['original-missing'],
    '缺原件必须在导出侧继续可见'
  )

  // 再导入到空库 → 两代库内容一致
  const second = createWorld()
  await importInto(second, exported.entries)
  assert.deepEqual(await snapshotOf(second), await snapshotOf(first), '再导入后 ID/树/正文/原件哈希必须一致')
})

test('E10 缺原件：状态可见（不是空文本），且下载/上传侧显式失败', async () => {
  const archive = await buildArchive()
  const world = createWorld()
  await importInto(world, archive.entries)

  const resolved = await attachments.resolveAttachment(world.attachmentDeps, `att:${archive.ghostSha}`)
  assert.equal(resolved.state, 'missing')
  assert.equal(resolved.reason, 'original-missing')
  assert.ok(resolved.label.length > 0, '降级文案不得为空')
  assert.ok(resolved.label.includes('ghost.pdf'), '降级文案必须点名文件')
  assert.equal('bytes' in resolved, false, 'missing 分支不允许带 bytes（否则会被当空文件用）')
  assert.equal(attachments.displayTextOf(resolved), resolved.label, '展示文本 = 可见提示，不是空串')

  const present = await attachments.resolveAttachment(world.attachmentDeps, `att:${archive.shaA}`)
  assert.equal(present.state, 'present')
  assert.equal(attachments.displayTextOf(present), '春天你好 🙂 hello')

  // 上传侧：缺原件是显式失败，不是「成功但没有 serverId」
  await rejectsWithCode(
    attachments.uploadAttachment(world.attachmentDeps, `att:${archive.ghostSha}`, {
      uploader: { upload: async () => 'never' },
    }),
    'attachmentOriginalMissing'
  )
  assert.equal(world.serverIds.size, 0)
})

test('原件哈希不符：resolve 降级为 hash-mismatch，导出与导入都拒绝（不写坏字节）', async () => {
  const archive = await buildArchive()
  const world = createWorld()
  await importInto(world, archive.entries)
  // 模拟存储损坏：同一 id 下换成别的字节
  world.originals.set(`att:${archive.shaA}`, enc('被改过的内容'))

  const resolved = await attachments.resolveAttachment(world.attachmentDeps, `att:${archive.shaA}`)
  assert.equal(resolved.state, 'missing')
  assert.equal(resolved.reason, 'hash-mismatch')
  assert.ok(resolved.label.includes('校验失败'))

  await rejectsWithCode(history.exportHistory(world.exportPorts), 'historyOriginalHashMismatch')

  const tampered = await buildArchive()
  const tamperedOriginals = new Map(tampered.originals)
  tamperedOriginals.set(`att:${tampered.shaA}`, enc('换掉的字节'))
  const inspection = history.inspectArchive(tampered.entries)
  const plan = history.planImport(inspection, { sessionIds: [], attachments: [] }, { strategy: 'replace' })
  const target = createWorld()
  await rejectsWithCode(
    history.commitImport(
      { plan, document: inspection.document, originals: tamperedOriginals },
      target.commitPorts,
      await protectionWith('ok')
    ),
    'historyOriginalHashMismatch'
  )
  assert.equal(target.events.includes('begin'), false, '摘要核对失败必须发生在事务开始之前')
  assert.equal(target.sessions.size, 0)
})

// ───────────────────────── A11 / B21：越界与超限 ─────────────────────────
test('A11/B21 Zip Slip：越界路径一律拒绝（父目录 / 反斜杠 / 绝对路径 / 盘符 / 控制字符 / 空段）', async () => {
  const archive = await buildArchive()
  const cases = [
    '../evil.json',
    'originals/../../evil',
    'a\\b.json',
    '/etc/passwd',
    'C:/windows/evil.json',
    'originals/\u0000att',
    'originals//double.json',
    './manifest.json',
  ]
  for (const path of cases) {
    const entries = [...archive.entries, { path, bytes: new Uint8Array([1]) }]
    throwsWithCode(() => history.inspectArchive(entries), 'archivePathUnsafe')
  }
  // 正常路径不得被误杀（同名不同段的 `a..b.json` 合法）
  const ok = history.inspectArchive([...archive.entries, { path: 'originals/a..b.json', bytes: new Uint8Array([1]) }])
  assert.equal(ok.stats.entryCount, archive.entries.length + 1)

  // 附件声明了别处路径（借别人的原件）→ 拒绝
  const borrowed = archive.entries.map((entry) => {
    if (entry.path !== 'archive.json') {
      return entry
    }
    const body = JSON.parse(new TextDecoder().decode(entry.bytes))
    const attachment = body.sessions[0].messages[0].attachments[0]
    attachment.originalPath = `originals/att:${'f'.repeat(64)}`
    return { path: entry.path, bytes: enc(JSON.stringify(body)) }
  })
  throwsWithCode(() => history.inspectArchive(borrowed), 'archiveAttachmentReferenceInvalid')
})

test('A11/B21 超限与畸形归档：先限制资源再拒绝，目标库一个字节都不写', async () => {
  const archive = await buildArchive()
  throwsWithCode(() => history.inspectArchive(archive.entries, { maxEntries: 2 }), 'archiveTooManyEntries')
  throwsWithCode(() => history.inspectArchive(archive.entries, { maxTotalBytes: 64 }), 'archiveTooLarge')
  throwsWithCode(() => history.inspectArchive(archive.entries, { maxEntryBytes: 8 }), 'archiveEntryTooLarge')
  throwsWithCode(() => history.inspectArchive(archive.entries, { maxPathBytes: 4 }), 'archivePathUnsafe')
  throwsWithCode(
    () => history.inspectArchive([...archive.entries, { path: 'archive.json', bytes: new Uint8Array([1]) }]),
    'archiveEntryDuplicated'
  )
  throwsWithCode(
    () => history.inspectArchive([{ path: 'archive.json', bytes: archive.entries[1].bytes }]),
    'archiveManifestNotFirst'
  )
  throwsWithCode(() => history.inspectArchive([]), 'archiveUnreadable')

  // 会话树不自洽：父指针悬空 → 拒绝（否则这条消息会掉出当前分支 = 静默丢内容）
  const dangling = archive.entries.map((entry) => {
    if (entry.path !== 'archive.json') {
      return entry
    }
    const body = JSON.parse(new TextDecoder().decode(entry.bytes))
    body.sessions[0].messages[1].parentId = 'missing-parent'
    return { path: entry.path, bytes: enc(JSON.stringify(body)) }
  })
  throwsWithCode(() => history.inspectArchive(dangling), 'archiveSessionInvalid')

  // 目标库保持空
  const target = createWorld()
  assert.equal(target.events.length, 0)
  assert.equal(target.sessions.size, 0)
})

test('C05 未知关键格式：更高的格式版本 / 不认识的必需能力 → 拒绝恢复，原件不动', async () => {
  const archive = await buildArchive()
  const rewriteManifest = (patch) =>
    archive.entries.map((entry) =>
      entry.path === 'manifest.json'
        ? { path: entry.path, bytes: enc(JSON.stringify({ ...JSON.parse(new TextDecoder().decode(entry.bytes)), ...patch })) }
        : entry
    )

  const newer = throwsWithCode(
    () => history.inspectArchive(rewriteManifest({ formatVersion: 2 })),
    'archiveFormatUnsupported'
  )
  assert.equal(newer.detail.kind, 'newer')
  throwsWithCode(() => history.inspectArchive(rewriteManifest({ formatVersion: 0 })), 'archiveFormatUnsupported')
  throwsWithCode(
    () => history.inspectArchive(rewriteManifest({ requiredFeatures: ['future-media-pipeline'] })),
    'archiveFormatUnsupported'
  )
  // 拒绝发生在解析阶段：目标库没有任何写入机会
  const target = createWorld()
  assert.equal(target.events.length, 0)
})

test('C06 未知非关键字段：会话 / 消息 / 附件级未知键往返无损，且导出逐字节相同', async () => {
  const base = history.inspectArchive((await buildArchive()).entries)
  // 通过文档模型注入未知字段（而不是手改 JSON 文本），编解码才在同一套规范化口径下比较
  const document = {
    ...base.document,
    sessions: base.document.sessions.map((session, sessionIndex) =>
      sessionIndex !== 0
        ? session
        : {
            ...session,
            extras: { futureSessionField: 'keep-session' },
            messages: session.messages.map((message, messageIndex) =>
              messageIndex !== 0
                ? message
                : {
                    ...message,
                    extras: { futureMessageField: { reply: false } },
                    attachments: message.attachments.map((attachment, attachmentIndex) =>
                      attachmentIndex !== 0
                        ? attachment
                        : { ...attachment, extras: { futureAttachmentField: { sampleRate: 44_100 } } }
                    ),
                  }
            ),
          }
    ),
  }
  const entries = history.encodeArchive(document, base.originals)
  const inspection = history.inspectArchive(entries)
  assert.equal(inspection.document.sessions[0].extras.futureSessionField, 'keep-session')
  assert.deepEqual(inspection.document.sessions[0].messages[0].extras.futureMessageField, { reply: false })
  assert.deepEqual(inspection.document.sessions[0].messages[0].attachments[0].extras.futureAttachmentField, {
    sampleRate: 44_100,
  })

  const world = createWorld()
  await importInto(world, entries)
  const exported = await history.exportHistory(world.exportPorts)
  const roundTripped = history.inspectArchive(exported.entries)
  assert.equal(roundTripped.document.sessions[0].extras.futureSessionField, 'keep-session')
  assert.deepEqual(roundTripped.document.sessions[0].messages[0].extras.futureMessageField, { reply: false })
  assert.deepEqual(roundTripped.document.sessions[0].messages[0].attachments[0].extras.futureAttachmentField, {
    sampleRate: 44_100,
  })
  // 未知字段不得被挪进 "extras" 槽里（写回同层级），因此两次导出的字节完全一致
  assert.deepEqual(entryBytes(exported.entries), entryBytes(entries))
})

test('C06 文档级未知字段：解码后原样保留，再编码写回同一层级', async () => {
  const base = history.inspectArchive((await buildArchive()).entries)
  const entries = history.encodeArchive(
    { ...base.document, extras: { futureDocumentField: { nested: [1, 'x', null] } } },
    base.originals
  )
  const inspection = history.inspectArchive(entries)
  assert.deepEqual(inspection.document.extras, { futureDocumentField: { nested: [1, 'x', null] } })
  const reEncoded = history.encodeArchive(inspection.document, inspection.originals)
  assert.deepEqual(entryBytes(reEncoded), entryBytes(entries), '文档级未知字段写回后字节不变')
})

// ───────────────────────── 保护点（负向对照） ─────────────────────────
test('负向对照 摘掉保护点：不含快照守卫的导入必须被拒，且事务不开始', async () => {
  const archive = await buildArchive()
  const inspection = history.inspectArchive(archive.entries)
  const plan = history.planImport(inspection, { sessionIds: [], attachments: [] }, { strategy: 'replace' })
  const target = createWorld()

  // 1) 直接不传保护点（= 有人把 commitImport 的保护参数删了 / 传 undefined）
  await rejectsWithCode(
    history.commitImport({ plan, document: inspection.document, originals: inspection.originals }, target.commitPorts, undefined),
    'historyImportUnprotected'
  )
  // 2) 传一个「只会执行、不发凭据」的假端口（模拟把 guard 换成直接调用）
  await rejectsWithCode(
    history.commitImport({ plan, document: inspection.document, originals: inspection.originals }, target.commitPorts, {
      run: async (fn) => fn({ operation: 'import-overwrite', verified: false }),
    }),
    'historyImportUnprotected'
  )
  assert.equal(target.events.length, 0, '未授权时不得开启事务')
  assert.equal(target.sessions.size, 0)
})

test('负向对照 快照对不上：guard 不放行 → 导入被拒，事务不开始', async () => {
  const archive = await buildArchive()
  const inspection = history.inspectArchive(archive.entries)
  const plan = history.planImport(inspection, { sessionIds: [], attachments: [] }, { strategy: 'replace' })
  for (const mode of ['bad-digest', 'manifest-unreadable', 'capture-fails']) {
    const target = createWorld()
    const error = await history
      .commitImport(
        { plan, document: inspection.document, originals: inspection.originals },
        target.commitPorts,
        await protectionWith(mode)
      )
      .then(
        () => null,
        (thrown) => thrown
      )
    assert.ok(error instanceof Error, `${mode}: 必须失败`)
    assert.ok(error.message.length > 0, `${mode}: 失败要带原因`)
    if (mode === 'bad-digest') {
      // 摘掉快照校验就会被放行；这里确认拦住它的是 guard 的对账阶段
      assert.equal(error.name, 'SnapshotGuardError', 'bad-digest 必须由 guard 拦下')
      assert.equal(error.phase, 'verify')
    }
    assert.equal(target.events.length, 0, `${mode}: 事务不得开始`)
    assert.equal(target.sessions.size, 0)
  }
})

test('结构：commitImport 的写入口只在 protection.run 回调内，且只有一个 beginTransaction 调用点', () => {
  // Phase 4 归档切片：实现搬到 packages/core/src/history/commitImport.ts，断言内容不变（本文件是唯一
  // 允许读实现源码做结构断言的地方，所以路径必须跟着实现走）。
  const source = readFileSync(
    new URL('../../packages/core/src/history/commitImport.ts', import.meta.url),
    'utf8'
  )
  assert.equal(
    (source.match(/beginTransaction\(/g) ?? []).length,
    1,
    '只允许一个事务入口（多一个就是绕过保护点的第二条写路径）'
  )
  assert.ok(
    source.indexOf('protection.run(') < source.indexOf('return writeAll('),
    '写库必须发生在 protection.run 的回调里'
  )
  assert.match(source, /historyImportUnprotected/)
  const protectionSource = readFileSync(new URL('../../packages/core/src/history/protection.ts', import.meta.url), 'utf8')
  assert.match(protectionSource, /operation:\s*IMPORT_PROTECTION_OPERATION,\s*verified:\s*true/, '凭据只能由守卫放行后产生')
  assert.match(protectionSource, /'import-overwrite'/, '操作名与 dp-2 口径一致')
})

test('事务原子性：写入中途失败 → 回滚，库保持导入前状态', async () => {
  const archive = await buildArchive()
  const world = createWorld()
  world.behavior.failOnPutSession = 's2'
  await rejectsWithCode(importInto(world, archive.entries), 'historyTransactionFailed')
  assert.ok(world.events.includes('rollback'), '失败必须回滚')
  assert.equal(world.events.includes('commit'), false)
  assert.equal(world.sessions.size, 0, '半导入不得留在库里')
  assert.equal(world.originals.size, 0)

  // commit 阶段失败同样回滚
  const second = createWorld()
  second.behavior.failOnCommit = true
  await rejectsWithCode(importInto(second, archive.entries), 'historyTransactionFailed')
  assert.ok(second.events.includes('rollback'))
  assert.equal(second.sessions.size, 0)
})

test('冲突口径：目标库已有同 id 但摘要不同的原件 → 计划阶段就拒绝（不静默覆盖）', async () => {
  const archive = await buildArchive()
  const world = createWorld()
  await importInto(world, archive.entries)
  const inspection = history.inspectArchive(archive.entries)
  const conflict = throwsWithCode(
    () =>
      history.planImport(
        inspection,
        {
          sessionIds: ['s1', 's2'],
          attachments: [...world.metas.values()].map((meta) => ({ id: meta.id, sha256: 'a'.repeat(64) })),
        },
        { strategy: 'replace' }
      ),
    'historyAttachmentConflict'
  )
  // 拒绝必须点名具体附件与两边的摘要，且点名的是**带原件**的那条
  // （归档里缺原件的那条不参与摘要比对，见下面的 IE-4 用例）
  assert.equal(conflict.detail?.attachmentId, `att:${archive.shaA}`, '冲突必须点名具体附件（带原件的那条）')
  assert.equal(conflict.detail?.existing, 'a'.repeat(64), '冲突要带出本机摘要')
  assert.equal(conflict.detail?.incoming, archive.shaA, '冲突要带出归档摘要')

  // 摘要一致的重复导入是幂等的：保留、不重写。
  // IE-4（`e7bc70b1`，`planImport.ts:40-45`）：本机**已有登记**时，归档里没带原件的那条也是 `keep`
  // —— 缺原件不代表要拿归档里的空摘要覆盖本机登记（覆盖会把好附件降级成「校验失败/按缺失处理」）。
  // 本用例里三条 meta 都在（首趟导入时 `action: 'missing'` 也写了元数据），所以三条全 keep。
  const plan = history.planImport(
    inspection,
    {
      sessionIds: ['s1', 's2'],
      attachments: [...world.metas.values()].map((meta) => ({ id: meta.id, sha256: meta.sha256 })),
    },
    { strategy: 'replace' }
  )
  assert.deepEqual(
    plan.attachments.map((item) => item.action),
    ['keep', 'keep', 'keep'],
    '本机三条登记都在 → 全部保留（含归档缺原件的那条：本机登记与原件都不动）'
  )
})

test('IE-4：归档缺原件的附件 —— 本机没有登记 → missing；本机已有登记 → keep（不写元数据、不用空摘要覆盖）', async () => {
  const archive = await buildArchive()
  const ghostId = `att:${archive.ghostSha}`
  const inspection = history.inspectArchive(archive.entries)
  const ids = [`att:${archive.shaA}`, `att:${archive.shaC}`]
  // 计划按附件 id 排序输出，位置不直观，所以按 id → action 比对（deepEqual 不看键序）
  const actionsById = (plan) => Object.fromEntries(plan.attachments.map((item) => [item.id, item.action]))

  // ① 冷启动：本机一条登记都没有。带原件的写进去，缺原件的必须报 missing（界面要能显示「原件缺失」）
  assert.deepEqual(
    actionsById(history.planImport(inspection, { sessionIds: [], attachments: [] }, { strategy: 'replace' })),
    {
      [`att:${archive.shaA}`]: 'write',
      [ghostId]: 'missing',
      [`att:${archive.shaC}`]: 'write',
    },
    '本机无登记：带原件 → write，缺原件 → missing'
  )

  // ② 本机已登记另两条（有原件的那两条），缺原件那条**不在** existing.attachments 里 → 仍然 missing
  assert.deepEqual(
    actionsById(
      history.planImport(
        inspection,
        {
          sessionIds: [],
          attachments: ids.map((id) => ({ id, sha256: id === `att:${archive.shaA}` ? archive.shaA : archive.shaC })),
        },
        { strategy: 'replace' }
      )
    ),
    {
      [`att:${archive.shaA}`]: 'keep',
      [ghostId]: 'missing',
      [`att:${archive.shaC}`]: 'keep',
    },
    'IE-4 的另一半分支：缺原件 + 本机无这条登记 = missing（不能因为「别的附件有登记」就变成 keep）'
  )

  // ③ 本机已有那条缺原件的登记（首趟导入时缺失附件也写了元数据）→ keep
  const world = createWorld()
  await importInto(world, archive.entries)
  assert.ok(world.metas.has(ghostId), '缺原件的附件也要落元数据（否则界面无法显示「原件缺失」）')
  const warm = history.planImport(
    inspection,
    {
      sessionIds: [...world.sessions.keys()],
      attachments: [...world.metas.values()].map((meta) => ({ id: meta.id, sha256: meta.sha256 })),
    },
    { strategy: 'replace' }
  )
  assert.equal(
    warm.attachments.find((item) => item.id === ghostId)?.action,
    'keep',
    'IE-4：本机已有登记 → keep（不写元数据、不用归档的空摘要覆盖）'
  )
})

test('合并策略：merge 保留本地消息，只并入归档多出来的分支', async () => {
  const archive = await buildArchive()
  const world = createWorld()
  await importInto(world, archive.entries)
  // 本地在 s2 里新增一条本地消息
  const local = world.sessions.get('s2')
  world.sessions.set('s2', {
    ...local,
    messages: [...local.messages, { id: 'local-1', role: 'assistant', parentId: 'a3', content: '本机新增', createdAt: 40, attachments: [] }],
  })
  const inspection = history.inspectArchive(archive.entries)
  const plan = history.planImport(
    inspection,
    { sessionIds: ['s1', 's2'], attachments: [...world.metas.values()].map((m) => ({ id: m.id, sha256: m.sha256 })) },
    { strategy: 'merge' }
  )
  await history.commitImport(
    { plan, document: inspection.document, originals: inspection.originals },
    world.commitPorts,
    await protectionWith('ok')
  )
  assert.deepEqual(
    world.sessions.get('s2').messages.map((message) => message.id),
    ['u2', 'a3', 'local-1'],
    '本地消息不得因为合并而消失'
  )
})

// ───────────────────────── F08：引用计数跨分支安全 ─────────────────────────
test('引用计数跨分支安全：共享消息只算一份，删一个分支不会误删原件', () => {
  const A = 'att:aaa'
  // 一条消息 u1 同时被两个分支经过（a1 / a2 都是 u1 的子），附件挂在 u1 上
  const state0 = attachments.fromRefs([
    { attachmentId: A, sessionId: 's1', messageId: 'u1' },
    { attachmentId: A, sessionId: 's1', messageId: 'u1' },
  ])
  assert.equal(attachments.countRefs(state0, A), 1, '同一 (会话, 消息) 重复登记不得涨计数')
  assert.equal(attachments.countRefs(state0, A), 1, '共享祖先消息只算一份')

  // 删掉分支 a1（即编辑 a1 那条消息）：u1 的引用不受影响
  const state1 = attachments.removeMessageRefs(state0, 's1', 'a1')
  assert.equal(attachments.countRefs(state1, A), 1, '删掉另一个分支的消息不得影响共享祖先的附件')

  // 编辑 u1 本身：计数归零，可回收
  const state2 = attachments.removeMessageRefs(state1, 's1', 'u1')
  assert.equal(attachments.countRefs(state2, A), 0)
  assert.equal(state2.has(A), false, '归零必须删键，不能留空数组')
  assert.doesNotThrow(() => attachments.assertRefInvariants(state2))

  // 另一会话引用同一原件时，删 s1 不得回收
  const shared = attachments.addRefs(state0, [{ attachmentId: A, sessionId: 's2', messageId: 'u9' }])
  const afterDropS1 = attachments.removeSessionRefs(shared, 's1')
  assert.equal(attachments.countRefs(afterDropS1, A), 1, '别的会话还在用 → 不得回收')
  const diff = attachments.diffRefs(shared, afterDropS1)
  assert.deepEqual(diff.drained, [])
  assert.equal(diff.removed.length, 1)
})

test('add / release：去重、空原件与超限拒绝、解析未完成时保留原件', async () => {
  const world = createWorld()
  const bytes = enc('原件内容')
  const first = await attachments.addAttachment(world.attachmentDeps, {
    sessionId: 's1',
    messageId: 'u1',
    name: 'a.txt',
    mimeType: 'text/plain',
    bytes,
  })
  assert.equal(first.status, 'added')
  const again = await attachments.addAttachment(world.attachmentDeps, {
    sessionId: 's1',
    messageId: 'a1',
    name: 'a.txt',
    mimeType: 'text/plain',
    bytes,
  })
  assert.equal(again.status, 'deduplicated', '同一份原件只落一次盘')
  assert.equal(world.originals.size, 1)
  assert.equal(world.refs.length, 2, '两个不同消息各一条引用')

  await rejectsWithCode(
    attachments.addAttachment(world.attachmentDeps, { sessionId: 's1', messageId: 'u1', name: 'e.txt', mimeType: '', bytes: new Uint8Array(0) }),
    'attachmentEmpty'
  )
  await rejectsWithCode(
    attachments.addAttachment(world.attachmentDeps, { sessionId: 's1', messageId: 'u1', name: 'big.txt', mimeType: '', bytes: new Uint8Array(5000) }),
    'attachmentTooLarge'
  )
  await rejectsWithCode(
    attachments.addAttachment(world.attachmentDeps, { sessionId: 's1', messageId: 'u1', name: '  ', mimeType: '', bytes }),
    'attachmentNameMissing'
  )

  // 解析没跑完（取消）→ 释放引用时保留原件，避免「恢复解析」读到不存在的字节
  const controller = new AbortController()
  const cancelled = await attachments.parseAttachment(world.attachmentDeps, first.meta.id, {
    batchBytes: 2,
    signal: controller.signal,
    onBatch: (progress) => {
      if (progress.cursor >= 6) {
        controller.abort()
      }
    },
  })
  assert.equal(cancelled.status, 'cancelled')
  assert.equal(cancelled.progress.done, false)

  // 第二份原件挂在 a1 上，作为「可以回收」的对照
  const second = await attachments.addAttachment(world.attachmentDeps, {
    sessionId: 's1',
    messageId: 'a1',
    name: 'b.txt',
    mimeType: 'text/plain',
    bytes: enc('另一份原件'),
  })

  const releaseFirst = await attachments.releaseAttachments(world.attachmentDeps, {
    kind: 'message',
    sessionId: 's1',
    messageId: 'u1',
  })
  assert.deepEqual(releaseFirst.retained, [{ attachmentId: first.meta.id, remainingRefs: 1 }])
  assert.deepEqual(releaseFirst.collected, [], '还有一条引用时不得回收')

  const releaseSecond = await attachments.releaseAttachments(world.attachmentDeps, {
    kind: 'message',
    sessionId: 's1',
    messageId: 'a1',
  })
  assert.deepEqual(releaseSecond.collected, [second.meta.id], '没有未完成解析 → 计数归零即可回收')
  assert.deepEqual(
    releaseSecond.deferred,
    [{ attachmentId: first.meta.id, reason: 'parse-in-progress' }],
    '解析没跑完 → 推迟回收（否则续解析会读到不存在的字节）'
  )
  assert.ok(world.originals.has(first.meta.id), '推迟回收时原件必须还在')
  assert.equal(world.originals.has(second.meta.id), false)
  assert.ok(world.metas.has(first.meta.id), '元数据保留：残留引用显示「原件缺失」而不是崩溃')
  assert.ok(world.metas.has(second.meta.id))
})

test('parse：分批 + 可取消 + 可恢复，多字节字符不得在批次边界损坏', async () => {
  const world = createWorld()
  const text = '第一段🙂第二段🙃尾巴'
  const added = await attachments.addAttachment(world.attachmentDeps, {
    sessionId: 's1',
    messageId: 'u1',
    name: 'note.txt',
    mimeType: 'text/plain',
    bytes: enc(text),
  })

  // 一次跑完的对照
  const once = await attachments.parseAttachment(world.attachmentDeps, added.meta.id, { batchBytes: 1024 })
  assert.equal(once.status, 'done')
  assert.equal(once.progress.text, text)

  // 小批次（4 字节，故意与 3 字节的汉字不对齐）+ 中途取消：必须停在批次边界并保留进度
  world.progress.delete(added.meta.id)
  const controller = new AbortController()
  const cancelled = await attachments.parseAttachment(world.attachmentDeps, added.meta.id, {
    batchBytes: 4,
    signal: controller.signal,
    onBatch: (progress) => {
      if (progress.cursor >= 8) {
        controller.abort()
      }
    },
  })
  assert.equal(cancelled.status, 'cancelled')
  assert.equal(cancelled.progress.done, false)
  assert.ok(cancelled.progress.cursor > 0 && cancelled.progress.cursor < enc(text).length)
  assert.ok(cancelled.progress.carryHex.length > 0, '切在字符中间时必须留下未成字的字节')

  const resumed = await attachments.parseAttachment(world.attachmentDeps, added.meta.id, { batchBytes: 4 })
  assert.equal(resumed.status, 'done')
  assert.equal(resumed.progress.text, text, '恢复后的文本必须与一次跑完完全一致（不得出现 U+FFFD）')
  assert.notEqual(resumed.progress.text, cancelled.progress.text)
})

test('upload：同一份原件单飞、成功后不再重传、失败/取消不留 serverId', async () => {
  const world = createWorld()
  const bytes = enc('上传用原件')
  const added = await attachments.addAttachment(world.attachmentDeps, {
    sessionId: 's1',
    messageId: 'u1',
    name: 'up.txt',
    mimeType: 'text/plain',
    bytes,
  })
  let calls = 0
  const uploader = {
    upload: async () => {
      calls += 1
      await new Promise((resolve) => setTimeout(resolve, 5))
      return 'file-1'
    },
  }
  const [a, b] = await Promise.all([
    attachments.uploadAttachment(world.attachmentDeps, added.meta.id, { uploader }),
    attachments.uploadAttachment(world.attachmentDeps, added.meta.id, { uploader }),
  ])
  assert.deepEqual(a, { status: 'done', serverId: 'file-1' })
  assert.deepEqual(b, a)
  assert.equal(calls, 1, '并发上传同一份原件只允许一次请求')

  const again = await attachments.uploadAttachment(world.attachmentDeps, added.meta.id, { uploader })
  assert.deepEqual(again, { status: 'done', serverId: 'file-1' })
  assert.equal(calls, 1, '已有 serverId 时不得重复上传')

  // 失败：不留 serverId，返回可重试
  const second = await attachments.addAttachment(world.attachmentDeps, {
    sessionId: 's1',
    messageId: 'a1',
    name: 'bad.txt',
    mimeType: 'text/plain',
    bytes: enc('另一份'),
  })
  const failed = await attachments.uploadAttachment(world.attachmentDeps, second.meta.id, {
    uploader: {
      upload: async () => {
        throw new Error('network down')
      },
    },
  })
  assert.equal(failed.status, 'failed')
  assert.equal(failed.retryable, true)
  assert.equal(world.serverIds.has(second.meta.id), false)

  // 取消：不是失败，也不留 serverId
  const controller = new AbortController()
  controller.abort()
  const cancelled = await attachments.uploadAttachment(world.attachmentDeps, second.meta.id, {
    uploader: { upload: async () => 'never' },
    signal: controller.signal,
  })
  assert.deepEqual(cancelled, { status: 'cancelled' })
  assert.equal(world.serverIds.has(second.meta.id), false)
})
