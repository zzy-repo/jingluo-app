// [layer: unit | 纯 Node（OPFS + CAS + WaSqliteDriver + 多标签页主从容灾 + 旧快照迁移 + PDF 行聚类），零浏览器零网络 | 耗时: <2s]
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { createContentAddressedStore } from '../../packages/infrastructure/src/filesystem/content-store.ts'
import {
  createDurableByteStoreFilePort,
  createOpfsDurableFilePort,
  probeOpfsAvailable,
  resetOpfsProbeCacheForTesting,
} from '../../packages/infrastructure/src/filesystem/opfs.ts'
import { createBackupCrypto } from '../../packages/infrastructure/src/backup/crypto.ts'
import { createPrivateDirBackupAdapter } from '../../packages/infrastructure/src/backup/private-dir-adapter.ts'
import { sha256Hex } from '../../packages/infrastructure/src/crypto/sha256.ts'
import { applySqliteSchema } from '../../packages/infrastructure/src/storage/sqlite/dbSchema.ts'
import { isSqliteError, runInTransaction } from '../../packages/infrastructure/src/storage/sqlite/driver.ts'
import { createMemorySqliteDriver } from '../../packages/infrastructure/src/storage/sqlite/memoryDriver.ts'
import {
  WaSqliteOpenError,
  createWaSqliteDriver,
} from '../../packages/infrastructure/src/storage/sqlite/waSqliteDriver.ts'
import { classifyWaSqliteError, validateSqlParams } from '../../packages/infrastructure/src/storage/sqlite/waSqliteProtocol.ts'
import { readFileSync } from 'node:fs'
import {
  SNAPSHOT_MIGRATION_RECEIPT_KEY,
  createProductionWebStoragePorts,
  createWebSessionBackgroundPreviewMedia,
  createWebSqliteSessionBackgroundImageBackend,
  migrateWebSnapshotToWaSqliteIfNeeded,
} from '../../apps/mobile/src/shell/adapters/webStoragePorts.ts'
import { createWebPdfAttachmentHost, pdfTextItemsToLines } from '../../apps/mobile/src/shell/adapters/webPdfAttachmentHost.ts'
import { pickWebLegacyBackupFiles } from '../../apps/mobile/src/shell/adapters/legacyBackupImportWeb.ts'
import { createWebCryptoPort, encryptArchive } from '../../packages/infrastructure/src/archive/index.ts'
import { formatSessionExportContent, unwrapArchiveBytesIfEncrypted } from '../../apps/mobile/src/presentation/chat/webSessionExportAdapter.ts'
import { consumePendingWebPayOrder, rememberPendingWebPayOrder } from '../../apps/mobile/src/infrastructure/platform/webPayReturnPort.ts'
import {
  blendRgbWithBackdropMask,
  computeWebViewportMetrics,
  ensureWebMobileDocumentHead,
  getWebViewportSnapshot,
  installWebMobileViewportEngine,
  resolveSyncBackdropTopColor,
  setWebRouteSurfaceChromeOverride,
  setWebThemeBaseChrome,
  shouldPreventWebPageTouchMove,
  subscribeWebViewport,
} from '../../apps/mobile/src/infrastructure/platform/webViewportPort.ts'
import { injectMobileWebHeadIntoHtml } from '../../scripts/build-web.mjs'
import { isTransientSqliteAssembleError } from '../../apps/mobile/src/bootstrap/transientAssembleRetry.ts'
import { deliverArchiveZipStream } from '../../apps/mobile/src/presentation/chat/chatArchiveDeliveryAdapter.ts'
import {
  createWebDraftThumbnailUrl,
  isSoftwareKeyboardVisible,
  listKeyboardDismissMode,
  normalizeWebFileInputAccept,
  pickWebFilesWithDomInput,
  renderWebDirectFileInputOverlay,
  revokeWebDraftThumbnailUrl,
  webFileToPickedDocument,
} from '../../apps/mobile/src/presentation/chat/chatPlatformAdapter.ts'
import { caveatBottomPadding, uncoveredBottomInset } from '../../apps/mobile/src/presentation/chat/chatKeyboardInset.ts'
import { existsSync, statSync } from 'node:fs'
import { PickedImageError, readPickedResponsesImage } from '../../apps/mobile/src/shell/adapters/responsesImagePicker.ts'
import { getVisibleMessages } from '../../src/services/chat/pureMessages.ts'
import { errorSubStageOf, runBootStage } from '../../apps/mobile/src/shell/startupStageError.ts'
import { fetchZipBytesBounded } from '../../apps/mobile/src/presentation/settings/dataManagementAdapter.ts'
import { createStandaloneFeedbackPanelBridge } from '../../apps/mobile/src/shell/adapters/feedbackDeps.ts'

const createMockOpfsStorage = ({ quota = 500 * 1024 * 1024, usage = 10 * 1024 * 1024, supportMove = true } = {}) => {
  const makeFile = (name) => {
    let data = new Uint8Array(0)
    let lastModified = 1_760_000_000_000
    const handle = {
      kind: 'file',
      name,
      async getFile() {
        const snap = data.slice()
        const mtime = lastModified
        return {
          size: snap.byteLength,
          lastModified: mtime,
          async arrayBuffer() {
            return snap.buffer.slice(snap.byteOffset, snap.byteOffset + snap.byteLength)
          },
          slice(start = 0, end = snap.byteLength) {
            const s = Math.max(0, Math.min(snap.byteLength, start))
            const e = Math.max(s, Math.min(snap.byteLength, end))
            const sub = snap.subarray(s, e)
            return {
              size: sub.byteLength,
              async arrayBuffer() {
                return sub.buffer.slice(sub.byteOffset, sub.byteOffset + sub.byteLength)
              },
            }
          },
        }
      },
      async createWritable(opts = {}) {
        const chunks = opts.keepExistingData ? [data.slice()] : []
        let closed = false
        let aborted = false
        return {
          async write(chunk) {
            if (closed || aborted) throw new Error('stream-closed')
            chunks.push(chunk.slice())
          },
          async close() {
            if (closed || aborted) return
            closed = true
            const total = chunks.reduce((acc, c) => acc + c.byteLength, 0)
            const merged = new Uint8Array(total)
            let offset = 0
            for (const c of chunks) {
              merged.set(c, offset)
              offset += c.byteLength
            }
            data = merged
            lastModified += 100
          },
          async abort() {
            aborted = true
            chunks.length = 0
          },
        }
      },
      _getRaw: () => data,
    }
    if (supportMove) {
      handle.move = async (destParent, newName) => {
        destParent._adoptFile(newName, data.slice(), lastModified)
        handle._deletedFromParent?.()
      }
    }
    return handle
  }

  const makeDir = (name) => {
    const entries = new Map()
    const dir = {
      kind: 'directory',
      name,
      _adoptFile(childName, rawBytes, mtime) {
        const f = makeFile(childName)
        f._deletedFromParent = () => entries.delete(childName)
        entries.set(childName, f)
        return f.createWritable().then(async (w) => {
          await w.write(rawBytes)
          await w.close()
          void mtime
        })
      },
      async getDirectoryHandle(child, opts = {}) {
        const cur = entries.get(child)
        if (!cur) {
          if (!opts.create) {
            const e = new Error(`dir missing: ${child}`)
            e.name = 'NotFoundError'
            throw e
          }
          const created = makeDir(child)
          entries.set(child, created)
          return created
        }
        if (cur.kind !== 'directory') {
          const e = new Error('type mismatch')
          e.name = 'TypeMismatchError'
          throw e
        }
        return cur
      },
      async getFileHandle(child, opts = {}) {
        const cur = entries.get(child)
        if (!cur) {
          if (!opts.create) {
            const e = new Error(`file missing: ${child}`)
            e.name = 'NotFoundError'
            throw e
          }
          const created = makeFile(child)
          created._deletedFromParent = () => entries.delete(child)
          entries.set(child, created)
          return created
        }
        if (cur.kind !== 'file') {
          const e = new Error('type mismatch')
          e.name = 'TypeMismatchError'
          throw e
        }
        return cur
      },
      async removeEntry(child) {
        if (!entries.has(child)) {
          const e = new Error('missing')
          e.name = 'NotFoundError'
          throw e
        }
        entries.delete(child)
      },
      async *entries() {
        for (const pair of entries.entries()) yield pair
      },
    }
    return dir
  }

  const root = makeDir('')
  return {
    getDirectory: async () => root,
    estimate: async () => ({ quota, usage }),
    persist: async () => true,
  }
}

/** 用内存真 SQL 引擎模拟 Worker 侧 WaSqliteBackend，验证主线程驱动的锁、事务隔离与迁移语义 */
const createBackedWaBackend = (options = {}) => {
  const mem = createMemorySqliteDriver()
  let activeTx = null
  let userVersion = options.initialUserVersion ?? 15

  return {
    mem,
    backend: {
      async open(cmd) {
        if (userVersion > cmd.targetUserVersion) {
          throw new WaSqliteOpenError('verify', `user_version=${userVersion} > ${cmd.targetUserVersion}`)
        }
        await mem.exec('PRAGMA foreign_keys = ON')
        return { vfs: 'opfs', journalMode: 'wal', userVersion: cmd.targetUserVersion }
      },
      async exec(sql, txToken) {
        if (activeTx !== null && txToken !== activeTx) {
          throw new Error('cannot start or interleave outside active txToken')
        }
        if (/^PRAGMA\s+foreign_keys\s*=\s*OFF/i.test(sql.trim())) {
          await mem.exec('PRAGMA foreign_keys = OFF')
          return
        }
        if (/^PRAGMA\s+foreign_keys\s*=\s*ON/i.test(sql.trim())) {
          await mem.exec('PRAGMA foreign_keys = ON')
          return
        }
        await mem.exec(sql)
      },
      async run(sql, params, txToken) {
        if (activeTx !== null && txToken !== activeTx) {
          throw new Error('interleaved run outside txToken')
        }
        const stmt = await mem.prepare(sql)
        return stmt.run(params)
      },
      async all(sql, params, txToken) {
        if (activeTx !== null && txToken !== activeTx) {
          throw new Error('interleaved all outside txToken')
        }
        if (/^PRAGMA\s+foreign_key_check/i.test(sql.trim())) {
          return []
        }
        const stmt = await mem.prepare(sql)
        return stmt.all(params)
      },
      async beginTx(txToken) {
        if (activeTx !== null) throw new Error('nested tx')
        activeTx = txToken
        await mem.exec('BEGIN')
      },
      async commitTx(txToken) {
        if (activeTx !== txToken) throw new Error('mismatched commit token')
        activeTx = null
        await mem.exec('COMMIT')
      },
      async rollbackTx(txToken) {
        if (activeTx === txToken) {
          activeTx = null
          await mem.exec('ROLLBACK')
        }
      },
      async close() {
        activeTx = null
        await mem.close()
      },
    },
  }
}

test('OPFS DurableFilePort + ContentAddressedStore：流式分块发布、去重校验与无 move() WebKit 路径全部等价', async () => {
  for (const supportMove of [true, false]) {
    const storageManager = createMockOpfsStorage({ supportMove })
    const port = createOpfsDurableFilePort({
      storageManager,
      chunkBytes: 64 * 1024,
      locks: null,
    })
    const cas = createContentAddressedStore({
      files: port,
      now: () => 1_760_000_000_000,
      hash: async (b) => sha256Hex(b),
    })

    // 构造 180KiB 数据（跨越 3 个 64KiB 分块）
    const payload = new Uint8Array(180 * 1024)
    for (let i = 0; i < payload.length; i += 1) payload[i] = (i * 17 + 3) & 0xff
    const expectedSha = sha256Hex(payload)

    // 1. 从逻辑路径流式搬运入仓（putObjectFromPath -> copyStream -> renameAtomic -> hashFile）
    await port.writeBytes('incoming/upload.bin', payload)
    const r1 = await cas.putObject('device-global', { logicalPath: 'incoming/upload.bin' })
    assert.equal(r1.sha256, expectedSha)
    assert.equal(r1.byteLength, payload.byteLength)
    assert.equal(r1.deduplicated, false)

    // 2. 二次入仓命中内容寻址去重，且回读校验 ok
    const r2 = await cas.putObject('device-global', payload)
    assert.equal(r2.deduplicated, true)
    assert.equal(await cas.verifyObject('device-global', expectedSha, payload.byteLength), 'ok')
    assert.deepEqual(await cas.getObjectBytes('device-global', expectedSha), payload)

    // 3. 配额读取如实反映 quota - usage
    assert.equal(await port.availableDiskBytes(), 490 * 1024 * 1024)
  }
})

test('WaSqliteDriver：事务原子回滚、过期 tx 作用域阻断、参数校验与高版本库失败关闭', async () => {
  // 高版本 user_version 必须失败关闭
  await assert.rejects(
    () =>
      createWaSqliteDriver({
        databaseName: 'jingluo-main.db',
        createBackend: () => createBackedWaBackend({ initialUserVersion: 99 }).backend,
      }),
    (err) => err instanceof WaSqliteOpenError && err.stage === 'verify',
  )

  const { backend } = createBackedWaBackend()
  const driver = await createWaSqliteDriver({
    databaseName: 'jingluo-main.db',
    createBackend: () => backend,
  })

  await applySqliteSchema(driver, { now: () => 1_760_000_000_000 })

  // 非法参数（NaN / boolean）必须在进 Worker 前报 bind-invalid
  assert.throws(() => validateSqlParams([Number.NaN]), (e) => isSqliteError(e, 'bind-invalid'))
  assert.equal(classifyWaSqliteError({ code: 1555, message: 'PRIMARY KEY' }).code, 'constraint-primary-key')
  assert.equal(classifyWaSqliteError({ code: 787, message: 'FK' }).code, 'constraint-foreign-key')

  // 事务抛错必须整体回滚，且过期 tx 句柄不可再调用
  let leakedTx = null
  await assert.rejects(
    () =>
      runInTransaction(driver, async (tx, fkState) => {
        leakedTx = tx
        assert.equal(fkState, 'on')
        const ins = await tx.prepare(
          'INSERT INTO settings (key, value, is_default, updated_at, schema_version) VALUES (?, ?, 0, ?, 1)',
        )
        await ins.run(['k1', 'v1', 100])
        throw new Error('abort-on-purpose')
      }),
    /abort-on-purpose/,
  )

  const afterRollback = await (await driver.prepare('SELECT value FROM settings WHERE key = ?')).get(['k1'])
  assert.equal(afterRollback, undefined, '回滚后不得残留半次写入')
  await assert.rejects(() => leakedTx.exec('SELECT 1'), (e) => isSqliteError(e, 'state-transaction'))

  await driver.close()
})

test('Web 旧整库 JSON 快照（EngineDump v1 含十六进制 BLOB）无损原子迁入 WaSqliteDriver', async () => {
  const sourceMem = createMemorySqliteDriver()
  await applySqliteSchema(sourceMem, { now: () => 1_760_000_000_000 })
  await (
    await sourceMem.prepare(
      'INSERT INTO sessions (id, title, created_at, updated_at, pinned_at, root_message_id, branch_of_session_id, branch_of_message_id, message_count, schema_version, payload) VALUES (?, ?, ?, ?, NULL, NULL, NULL, NULL, 0, 1, ?)',
    )
  ).run(['sess-legacy-1', '继承自旧快照的会话', 1000, 2000, '{"pinned":true}'])
  await (
    await sourceMem.prepare(
      'INSERT INTO app_assets (key, bytes, mime_type, updated_at, schema_version) VALUES (?, ?, ?, ?, 1)',
    )
  ).run(['bg-1', new Uint8Array([0xde, 0xad, 0xbe, 0xef]), 'image/png', 2000])

  const dumpJson = JSON.stringify(sourceMem.engine.dumpState())
  const storeMap = new Map([['jingluo-main.db.snapshot.json', new TextEncoder().encode(dumpJson)]])
  const legacyByteStore = {
    get: async (k) => storeMap.get(k),
    put: async (k, v) => { storeMap.set(k, v) },
    delete: async (k) => { storeMap.delete(k) },
    keys: async () => [...storeMap.keys()],
  }

  // 同时验证 DurableByteStoreFilePort 降级适配器
  const fallbackDurable = createDurableByteStoreFilePort({ store: legacyByteStore })
  const receipt = await fallbackDurable.writeAtomic('cas/test.bin', new Uint8Array([1, 2, 3, 4]))
  assert.equal(receipt.byteLength, 4)

  const { backend } = createBackedWaBackend()
  const targetDriver = await createWaSqliteDriver({
    databaseName: 'jingluo-main.db',
    createBackend: () => backend,
  })
  await applySqliteSchema(targetDriver, { now: () => 1_760_000_005_000 })

  const outcome = await migrateWebSnapshotToWaSqliteIfNeeded({
    driver: targetDriver,
    legacySnapshotStore: legacyByteStore,
    now: () => 1_760_000_005_000,
  })
  assert.equal(outcome.status, 'migrated')

  const migratedSession = await (
    await targetDriver.prepare('SELECT title, payload FROM sessions WHERE id = ?')
  ).get(['sess-legacy-1'])
  assert.equal(migratedSession?.title, '继承自旧快照的会话')
  assert.equal(migratedSession?.payload, '{"pinned":true}')

  const migratedAsset = await (
    await targetDriver.prepare('SELECT bytes FROM app_assets WHERE key = ?')
  ).get(['bg-1'])
  assert.deepEqual(migratedAsset?.bytes, new Uint8Array([0xde, 0xad, 0xbe, 0xef]))

  // 幂等重跑直接命中回执，不重复导入
  const second = await migrateWebSnapshotToWaSqliteIfNeeded({
    driver: targetDriver,
    legacySnapshotStore: legacyByteStore,
  })
  assert.equal(second.status, 'already-migrated')
  await targetDriver.close()
})

test('Web PDF 宿主与旧版三件套选择器：几何行聚类与预算守卫生效', async () => {
  const lines = pdfTextItemsToLines([
    { str: '第二行内容', transform: [1, 0, 0, 12, 40, 680], width: 60 },
    { str: 'Hello', transform: [1, 0, 0, 12, 40, 700], width: 30 },
    { str: 'World', transform: [1, 0, 0, 12, 76, 700], width: 32 },
  ])
  assert.deepEqual(lines, ['Hello World', '第二行内容'])

  const pdfHost = createWebPdfAttachmentHost({
    loadPdfJs: async () => ({
      getDocument: () => ({
        promise: Promise.resolve({
          numPages: 1,
          getPage: async () => ({
            getTextContent: async () => ({
              items: [{ str: '鲸落 Web 版 PDF 解析正常', transform: [1, 0, 0, 12, 20, 720], width: 140 }],
            }),
          }),
        }),
      }),
    }),
  })
  const pdfBytes = new TextEncoder().encode('%PDF-1.7\n1 0 obj\n<<>>\nendobj')
  const parsed = await pdfHost.parse({
    bytes: pdfBytes,
    name: 'guide.pdf',
    mimeType: 'application/pdf',
    maxChars: 10_000,
  })
  assert.equal(parsed.ok, true)
  if (parsed.ok) {
    assert.match(parsed.text, /\[第1页\]/)
    assert.match(parsed.text, /鲸落 Web 版 PDF 解析正常/)
  }

  // 三件套选择器预检拦截不同前缀的备份文件
  const makeWebFile = (name, text) => {
    const raw = new TextEncoder().encode(text)
    return {
      name,
      size: raw.byteLength,
      slice: (s = 0, e = raw.byteLength) => ({
        arrayBuffer: async () => raw.subarray(s, e).buffer.slice(raw.subarray(s, e).byteOffset, raw.subarray(s, e).byteOffset + raw.subarray(s, e).byteLength),
      }),
    }
  }
  await assert.rejects(
    () =>
      pickWebLegacyBackupFiles({
        signal: new AbortController().signal,
        pickFiles: async () => [
          makeWebFile('b-20261201T000000000Z.manifest.json', '{}'),
          makeWebFile('b-20261202T000000000Z.zip', 'PK'),
        ],
      }),
    /legacy-import-mismatched-set/,
  )
})

test('Web 会话 Markdown/TXT 导出、.jlenc WebCrypto 加密归档往返、视口防回弹与支付回跳状态', async () => {
  const md = formatSessionExportContent({
    title: '架构评审记录',
    format: 'markdown',
    messages: [
      { id: 'm1', role: 'user', content: '如何解决整库 JSON 快照卡顿？', createdAt: 1_760_000_000_000 },
      {
        id: 'm2',
        role: 'assistant',
        thinking: '对比全量序列化与 WAL 页级刷盘的写放大差异。',
        content: '切换为 wa-sqlite + OPFS + 内容寻址原件仓。',
        createdAt: 1_760_000_001_000,
      },
    ],
  })
  assert.match(md, /# 架构评审记录/)
  assert.match(md, /<summary>深度思考<\/summary>/)
  assert.match(md, /wa-sqlite \+ OPFS \+ 内容寻址原件仓/)

  const txt = formatSessionExportContent({
    title: '纯文本导出',
    format: 'txt',
    messages: [{ id: 'm1', role: 'user', content: '测试纯文本导出' }],
  })
  assert.match(txt, /标题：纯文本导出/)
  assert.match(txt, /测试纯文本导出/)

  const cryptoPort = createWebCryptoPort()
  const plainZip = new TextEncoder().encode('PK\x03\x04mock-archive-payload')
  const encrypted = await encryptArchive(plainZip, 'Correct-Horse-Battery-Staple-2026', cryptoPort)
  const unwrapped = await unwrapArchiveBytesIfEncrypted({
    bytes: encrypted,
    requestPassphrase: async () => 'Correct-Horse-Battery-Staple-2026',
  })
  assert.deepEqual(unwrapped, plainZip)
  assert.deepEqual(
    await unwrapArchiveBytesIfEncrypted({
      bytes: plainZip,
      requestPassphrase: async () => {
        throw new Error('should-not-prompt-on-plain-zip')
      },
    }),
    plainZip,
  )

  assert.equal(shouldPreventWebPageTouchMove({ touches: [{}, {}], target: null }, null), false)

  const memSession = new Map()
  const prevSessionStorage = globalThis.sessionStorage
  globalThis.sessionStorage = {
      getItem: (k) => memSession.get(k) ?? null,
      setItem: (k, v) => {
        memSession.set(k, v)
      },
      removeItem: (k) => {
        memSession.delete(k)
      },
  }
  try {
    rememberPendingWebPayOrder('ord_20261211_web_01')
    assert.equal(consumePendingWebPayOrder(), 'ord_20261211_web_01')
    assert.equal(consumePendingWebPayOrder(), null)
  } finally {
    globalThis.sessionStorage = prevSessionStorage
  }
})

test('上游 PR #350-#358 对齐：WaSqliteOpenError 归因码、SQLITE_BUSY 瞬态重试与 OPFS 流式归档导出防 OOM', async () => {
  const openErr = new WaSqliteOpenError('open', 'database is locked by previous worker')
  assert.equal(openErr.code, 'sqlite-open-failed')
  assert.equal(isTransientSqliteAssembleError(openErr), true)
  const verifyErr = new WaSqliteOpenError('verify', 'user_version mismatch')
  assert.equal(verifyErr.code, 'sqlite-verify-failed')
  assert.equal(isTransientSqliteAssembleError(verifyErr), false)

  // 验证 WaSqliteDriver 在瞬态 SQLITE_BUSY 锁冲突下自动退避重试成功
  const base = createBackedWaBackend()
  let busyCount = 0
  const flakyBackend = {
    ...base.backend,
    async run(sql, params, txToken) {
      if (busyCount < 2 && /INSERT INTO settings/i.test(sql)) {
        busyCount += 1
        throw new Error('SQLITE_BUSY: database is locked')
      }
      return base.backend.run(sql, params, txToken)
    },
  }
  const driver = await createWaSqliteDriver({
    databaseName: 'jingluo-main.db',
    createBackend: () => flakyBackend,
  })
  await applySqliteSchema(driver, { now: () => 1_760_000_000_000 })
  await (
    await driver.prepare(
      'INSERT INTO settings (key, value, is_default, updated_at, schema_version) VALUES (?, ?, 0, ?, 1)',
    )
  ).run(['busy-retry-key', 'ok', 1000])
  assert.equal(busyCount, 2)
  const row = await (await driver.prepare('SELECT value FROM settings WHERE key = ?')).get(['busy-retry-key'])
  assert.equal(row?.value, 'ok')
  await driver.close()

  // 验证 deliverArchiveZipStream 在 Web 端优先走 OPFS .export-tmp/ 流式落盘交付
  const mockOpfs = createMockOpfsStorage()
  const prevNav = globalThis.navigator
  const prevDoc = globalThis.document
  const prevCreateObjUrl = URL.createObjectURL
  const prevRevokeObjUrl = URL.revokeObjectURL
  let downloadedName = null
  let downloadedSize = 0
  Object.defineProperty(globalThis, 'navigator', {
    value: { storage: mockOpfs, maxTouchPoints: 0, userAgent: 'Mozilla/5.0 Desktop' },
    configurable: true,
    writable: true,
  })
  globalThis.document = {
    body: { appendChild() {} },
    createElement() {
      const el = {
        href: '',
        download: '',
        rel: '',
        style: {},
        click() {
          downloadedName = el.download
        },
        remove() {},
      }
      return el
    },
  }
  URL.createObjectURL = (blob) => {
    downloadedSize = blob.size ?? 0
    return 'blob:jingluo-opfs-stream'
  }
  URL.revokeObjectURL = () => {}
  try {
    const res = await deliverArchiveZipStream({
      fileName: 'deepseek_data-stream.zip',
      produce: async (onChunk) => {
        await onChunk(new Uint8Array([0x50, 0x4b, 0x03, 0x04]))
        await onChunk(new Uint8Array([1, 2, 3, 4, 5, 6]))
        return { empty: false, value: { sessions: 3 } }
      },
    })
    assert.equal(res.empty, false)
    assert.equal(res.delivery, 'download')
    assert.deepEqual(res.value, { sessions: 3 })
    assert.equal(downloadedName, 'deepseek_data-stream.zip')
    assert.equal(downloadedSize, 10)
  } finally {
    Object.defineProperty(globalThis, 'navigator', {
      value: prevNav,
      configurable: true,
      writable: true,
    })
    globalThis.document = prevDoc
    URL.createObjectURL = prevCreateObjUrl
    URL.revokeObjectURL = prevRevokeObjUrl
  }
})

test('上游 PR #361 对齐：rootMessageId 缺失与悬空 selectedChildId 消息树断链自愈在 Web 会话投影中生效', () => {
  const healed = getVisibleMessages({
    id: 's-healed-web',
    title: '历史断链会话自愈',
    rootMessageId: null,
    messages: [
      { id: 'm1', role: 'user', content: '第一问', parentId: null, selectedChildId: 'dangling-missing-id', timestamp: 1 },
      { id: 'm2', role: 'assistant', content: '第一答（自愈重连）', parentId: 'm1', selectedChildId: 'm3', timestamp: 2 },
      { id: 'm3', role: 'user', content: '第二问', parentId: 'm2', selectedChildId: null, timestamp: 3 },
    ],
    createdAt: 1,
    updatedAt: 3,
  })
  assert.deepEqual(
    healed.map((m) => m.id),
    ['m1', 'm2', 'm3'],
  )
})

test('上游 PR #362-#364 对齐：Web 启动 subStage 故障标签保留与浏览器直链下载流式百分比进度', async () => {
  await assert.rejects(
    () =>
      runBootStage('sqlite-open-failed', 'sqlite-open', async () => {
        throw new WaSqliteOpenError('pragma', 'wal unavailable')
      }),
    (err) => {
      assert.equal(err instanceof WaSqliteOpenError, true)
      assert.equal(err.code, 'sqlite-pragma-failed')
      assert.equal(errorSubStageOf(err), 'sqlite-open')
      return true
    },
  )

  const events = []
  const chunks = [new Uint8Array([0x50, 0x4b, 0x03, 0x04]), new Uint8Array([1, 2, 3, 4, 5, 6])]
  let idx = 0
  const bytes = await fetchZipBytesBounded('https://example.com/archive.zip', {
    onProgress: (p) => events.push(p),
    fetchResponse: async () => ({
      ok: true, status: 200,
      headers: { get: (k) => (k.toLowerCase() === 'content-length' ? '10' : null) },
      body: {
        getReader: () => ({
          read: async () => (idx < chunks.length ? { done: false, value: chunks[idx++] } : { done: true, value: undefined }),
          cancel: async () => {},
        }),
      },
    }),
  })
  assert.equal(bytes.byteLength, 10)
  assert.equal(events[0]?.loaded, 0)
  assert.equal(events[0]?.total, 10)
  assert.equal(events.at(-1)?.loaded, 10)
  assert.equal(events.at(-1)?.total, 10)
})

test('上游 PR #367-#379 对齐：Web SQLite app_assets 会话背景图后端持久化、Blob 预览回收与 +html 壳守卫', async () => {
  const { backend } = createBackedWaBackend()
  const driver = await createWaSqliteDriver({
    databaseName: 'jingluo-main.db',
    createBackend: () => backend,
  })
  await applySqliteSchema(driver, { now: () => 1_760_000_010_000 })

  const createdUrls = []
  const revokedUrls = []
  const previewMedia = createWebSessionBackgroundPreviewMedia({
    urlApi: {
      createObjectURL(blob) {
        const u = `blob:https://chat.nekoai.com.cn/bg-${createdUrls.length + 1}-${blob.type}-${blob.size}`
        createdUrls.push(u)
        return u
      },
      revokeObjectURL(u) {
        revokedUrls.push(u)
      },
    },
  })

  const bgBackend = createWebSqliteSessionBackgroundImageBackend(
    driver,
    () => 1_760_000_010_000,
    previewMedia,
  )

  // 最小合法 1x1 PNG 魔数与字节
  const pngBytes = Uint8Array.from(
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aV9kAAAAASUVORK5CYII=',
      'base64',
    ),
  )
  const bgBlob = new Blob([pngBytes], { type: 'image/png' })
  await bgBackend.put('chat-session-bg.sess-1', bgBlob)

  const uri1 = await bgBackend.uriOf('chat-session-bg.sess-1')
  assert.equal(uri1, `blob:https://chat.nekoai.com.cn/bg-1-image/png-${pngBytes.byteLength}`)
  assert.equal(revokedUrls.length, 0)

  // 覆盖写入同一会话背景时必须自动回收旧预览 URL 并持久化新字节至 app_assets
  await bgBackend.put('chat-session-bg.sess-1', pngBytes)
  assert.deepEqual(revokedUrls, [uri1])

  const uri2 = await bgBackend.uriOf('chat-session-bg.sess-1')
  assert.equal(uri2, `blob:https://chat.nekoai.com.cn/bg-2-image/png-${pngBytes.byteLength}`)

  // 删除会话背景时同步清理 app_assets 行并回收当前预览 URL
  await bgBackend.delete('chat-session-bg.sess-1')
  assert.deepEqual(revokedUrls, [uri1, uri2])
  assert.equal(await bgBackend.uriOf('chat-session-bg.sess-1'), null)

  await driver.close()

  // 静态核验 +html.tsx 的 WEB_MANIFEST_PUBLIC_URL 定义与触屏置顶拖拽样式完整
  const htmlShellSrc = readFileSync(new URL('../../apps/mobile/app/+html.tsx', import.meta.url), 'utf8')
  assert.match(htmlShellSrc, /const WEB_MANIFEST_PUBLIC_URL = '\/manifest\.json'/)
  assert.match(htmlShellSrc, /href=\{WEB_MANIFEST_PUBLIC_URL\}/)
  assert.match(htmlShellSrc, /\[data-pin-drag-handle="1"\][\s\S]*?touch-action:\s*none/)
})

test('上游 PR #380-#386 对齐：Web 多文件批量附件解析与救援态帮助反馈同源 /api/v1/feedback 直连提交', async () => {
  // 1. 静态与运行时双重核验：文件选择器已对所有 filter（含 */* 文档入口与 image/* 相册入口）全面开启 multiple: true
  const platformAdapterSrc = readFileSync(
    new URL('../../apps/mobile/src/presentation/chat/chatPlatformAdapter.ts', import.meta.url),
    'utf8',
  )
  const traySrc = readFileSync(
    new URL('../../apps/mobile/src/presentation/chat/AttachmentTray.tsx', import.meta.url),
    'utf8',
  )
  assert.match(platformAdapterSrc, /multiple:\s*true/, 'pickDocumentsWithSystemPicker 必须无条件启用 multiple: true')
  assert.doesNotMatch(platformAdapterSrc, /multiple:\s*filter\s*===\s*'image\/\*'/, '不得再将多选限制为仅图片')
  assert.match(traySrc, /else if \(docPort\.pickMultiple !== undefined\)/, 'AttachmentTray 文件入口必须优先调用 pickMultiple')

  // 模拟一次在 Web 文件选择器同时多选 2 份 PDF 文档，顺序走 Web PDF 解析宿主提取文本
  const pdfHost = createWebPdfAttachmentHost({
    loadPdfJs: async () => ({
      getDocument: ({ data }) => ({
        promise: Promise.resolve({
          numPages: 1,
          getPage: async () => ({
            getTextContent: async () => ({
              items: [
                {
                  str: new TextDecoder().decode(data).includes('DOC-A') ? '第一章：人物设定' : '第二章：世界观纪年',
                  transform: [1, 0, 0, 12, 20, 720],
                  width: 120,
                },
              ],
            }),
          }),
        }),
      }),
    }),
  })
  const multiFiles = [
    { name: 'chapter1.pdf', bytes: new TextEncoder().encode('%PDF-1.7 DOC-A') },
    { name: 'chapter2.pdf', bytes: new TextEncoder().encode('%PDF-1.7 DOC-B') },
  ]
  const parsedBatch = []
  for (const f of multiFiles) {
    const res = await pdfHost.parse({ bytes: f.bytes, name: f.name, mimeType: 'application/pdf' })
    parsedBatch.push({ name: f.name, text: res.text })
  }
  assert.deepEqual(parsedBatch, [
    { name: 'chapter1.pdf', text: '[第1页]\n第一章：人物设定' },
    { name: 'chapter2.pdf', text: '[第1页]\n第二章：世界观纪年' },
  ])

  // 2. Web 救援态帮助与反馈直连桥自动对齐浏览器 location.origin 同源反代 /api/v1/feedback（避免跨域 CORS 阻断）
  const prevLocation = globalThis.location
  const postedRequests = []
  try {
    globalThis.location = { origin: 'https://chat.nekoai.com.cn' }
    const bridge = createStandaloneFeedbackPanelBridge({
      platform: 'web',
      appVersion: '2.0.3',
      bootStatus: 'blocked',
      capabilityStatus: 'sqlite-main-store',
      network: {
        async fetchJson(req) {
          postedRequests.push(req)
          return { status: 200, headers: {}, data: { id: 'FB-WEB-2026-88' } }
        },
        async openSse() {
          throw new Error('unused')
        },
      },
    })
    const draft = {
      category: 'bug',
      description: '多选文件与反馈直连测试 Bearer sk-secret-token-123456',
      contact: 'tester@example.com',
      allowUserContent: true,
      updatedAt: 1_760_000_020_000,
    }
    const preview = await bridge.preview(draft)
    const submitted = await bridge.submit(draft, preview)
    assert.deepEqual(submitted, { ok: true, id: 'FB-WEB-2026-88' })
    assert.equal(postedRequests.length, 1)
    assert.equal(postedRequests[0].url, 'https://chat.nekoai.com.cn/api/v1/feedback')
    assert.equal(postedRequests[0].method, 'POST')
    assert.doesNotMatch(postedRequests[0].body, /sk-secret-token-123456/, '提交载荷必须经过脱敏')
  } finally {
    globalThis.location = prevLocation
  }
})

test('上游 v2.1.0 (PR #387-#416) 对齐：OPFS openReader 流式读取、超大旧备份 readRange 零拷贝区间读取与正式生产域名对齐', async () => {
  // 1. 验证 OpfsDurableFilePort.openReader 按块顺序流式读取且关闭后拒绝读取
  const mockOpfs = createMockOpfsStorage()
  const port = createOpfsDurableFilePort({
    rootDirectoryName: 'jingluo-stream-test',
    storageManager: mockOpfs,
    locks: null,
    chunkBytes: 16 * 1024,
  })
  const payload = new Uint8Array(40 * 1024)
  for (let i = 0; i < payload.byteLength; i += 1) payload[i] = i & 0xff
  await port.writeAtomic('backups/stream-set.bin', payload)

  const reader = await port.openReader('backups/stream-set.bin')
  assert.equal(reader.size, payload.byteLength)
  const chunks = []
  for (;;) {
    const part = await reader.read(9 * 1024)
    if (part.byteLength === 0) break
    chunks.push(part)
  }
  assert.ok(chunks.length >= 5, '应按给定 maxBytes 分多块顺序读取')
  const reassembled = new Uint8Array(chunks.reduce((sum, c) => sum + c.byteLength, 0))
  let offset = 0
  for (const c of chunks) {
    reassembled.set(c, offset)
    offset += c.byteLength
  }
  assert.deepEqual(reassembled, payload)
  await reader.close()
  await assert.rejects(() => reader.read(1024), /reader already closed/)

  // 2. 验证超过 16 MiB 的旧版备份三件套在 Web 端走 readRange 区间零拷贝读取（不整份加载进 JS 堆）
  const setId = 'b-20261214T100000000Z'
  const fakeLargeSize = 24 * 1024 * 1024
  let fullReadTriggered = false
  const manifestBytes = new TextEncoder().encode(
    JSON.stringify({ archiveBytes: fakeLargeSize }),
  )
  const controller = new AbortController()
  const pickedSet = await pickWebLegacyBackupFiles({
    signal: controller.signal,
    pickFiles: async () => [
      {
        name: `${setId}.manifest.json`,
        size: manifestBytes.byteLength,
        slice: (s = 0, e = manifestBytes.byteLength) => ({
          arrayBuffer: async () => manifestBytes.slice(s, e).buffer,
        }),
      },
      {
        name: `${setId}.zip`,
        size: fakeLargeSize,
        slice: (s = 0, e = fakeLargeSize) => ({
          arrayBuffer: async () => {
            if (e - s > 1024 * 1024) fullReadTriggered = true
            const buf = new Uint8Array(e - s)
            for (let i = 0; i < buf.length; i += 1) buf[i] = (s + i) & 0xff
            return buf.buffer
          },
        }),
      },
    ],
  })
  assert.equal(pickedSet?.length, 2)
  const zipItem = pickedSet?.find((item) => item.name.endsWith('.zip'))
  assert.equal(zipItem?.bytes, undefined, '超大 ZIP 不得整份读入 bytes')
  assert.equal(zipItem?.sizeBytes, fakeLargeSize)
  assert.equal(typeof zipItem?.readRange, 'function')
  const tailSlice = await zipItem.readRange(fakeLargeSize - 16, 16)
  assert.equal(tailSlice?.byteLength, 16)
  assert.equal(tailSlice?.[0], (fakeLargeSize - 16) & 0xff)
  assert.equal(fullReadTriggered, false)
  await zipItem.close?.()
  assert.equal(await zipItem.readRange(0, 8), undefined)

  // 3. 验证 Nginx 与 Caddy 生产反代配置已全面对齐正式网关 api.nekoai.com.cn，无遗留测试端口 18442
  for (const rel of ['deploy/web/nginx.conf', 'deploy/web/Caddyfile']) {
    const conf = readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8')
    assert.match(conf, /https:\/\/api\.nekoai\.com\.cn/)
    assert.doesNotMatch(conf, /test\.nekoai\.com\.cn|18442/)
  }
})

test('iOS Safari / WebKit 专项回归：主线程无 FileSystemFileHandle.createWritable 时通过 Worker createSyncAccessHandle 流式创建恢复点与无 Worker 自动降级', async () => {
  // 构造 1:1 模拟 iPhone iOS Safari 的 OPFS 文件树：
  //   · 主线程 getFileHandle 返回的句柄完全没有 createWritable（undefined）且无 move；
  //   · Worker 线程内通过 createSyncAccessHandle() 提供 truncate / write(buf, { at }) / flush / close！
  const createIosSafariOpfs = () => {
    const makeFileNode = (name) => {
      let bytes = new Uint8Array(0)
      let mtime = 1_760_000_050_000
      let locked = false

      const makeMainThreadHandle = () => ({
        kind: 'file',
        name,
        // 关键：主线程 createWritable 为 undefined（复刻 iPhone Safari 报错现场）
        createWritable: undefined,
        async getFile() {
          if (locked) throw new Error(`OPFS file ${name} is still locked by SyncAccessHandle`)
          const snap = bytes.slice()
          const lm = mtime
          return {
            size: snap.byteLength,
            lastModified: lm,
            async arrayBuffer() {
              return snap.buffer.slice(snap.byteOffset, snap.byteOffset + snap.byteLength)
            },
            slice(start = 0, end = snap.byteLength) {
              const s = Math.max(0, Math.min(snap.byteLength, start))
              const e = Math.max(s, Math.min(snap.byteLength, end))
              const sub = snap.subarray(s, e)
              return {
                size: sub.byteLength,
                async arrayBuffer() {
                  return sub.slice().buffer
                },
              }
            },
          }
        },
      })

      const makeWorkerThreadHandle = () => ({
        ...makeMainThreadHandle(),
        async createSyncAccessHandle() {
          if (locked) throw new Error(`SyncAccessHandle lock contention on ${name}`)
          locked = true
          let open = true
          return {
            async truncate(newSize) {
              if (!open) throw new Error('SyncAccessHandle closed')
              const next = new Uint8Array(newSize)
              next.set(bytes.subarray(0, Math.min(bytes.byteLength, newSize)))
              bytes = next
            },
            write(chunk, opts = {}) {
              if (!open) throw new Error('SyncAccessHandle closed')
              const src = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk)
              const at = typeof opts.at === 'number' ? opts.at : 0
              const needed = at + src.byteLength
              if (needed > bytes.byteLength) {
                const grown = new Uint8Array(needed)
                grown.set(bytes)
                bytes = grown
              }
              bytes.set(src, at)
              mtime += 1
              return src.byteLength
            },
            async flush() {
              if (!open) throw new Error('SyncAccessHandle closed')
            },
            async close() {
              if (!open) return
              open = false
              locked = false
            },
          }
        },
      })

      return { makeMainThreadHandle, makeWorkerThreadHandle }
    }

    const makeDirNode = (name) => {
      const children = new Map()
      const buildHandle = (isWorker) => ({
        kind: 'directory',
        name,
        async getDirectoryHandle(childName, opts) {
          const hit = children.get(childName)
          if (hit) {
            if (hit.type !== 'dir') throw Object.assign(new Error('TypeMismatch'), { name: 'TypeMismatchError' })
            return hit.node.buildHandle(isWorker)
          }
          if (!opts?.create) throw Object.assign(new Error('NotFound'), { name: 'NotFoundError' })
          const d = makeDirNode(childName)
          children.set(childName, { type: 'dir', node: d })
          return d.buildHandle(isWorker)
        },
        async getFileHandle(childName, opts) {
          const hit = children.get(childName)
          if (hit) {
            if (hit.type !== 'file') throw Object.assign(new Error('TypeMismatch'), { name: 'TypeMismatchError' })
            return isWorker ? hit.node.makeWorkerThreadHandle() : hit.node.makeMainThreadHandle()
          }
          if (!opts?.create) throw Object.assign(new Error('NotFound'), { name: 'NotFoundError' })
          const f = makeFileNode(childName)
          children.set(childName, { type: 'file', node: f })
          return isWorker ? f.makeWorkerThreadHandle() : f.makeMainThreadHandle()
        },
        async removeEntry(childName) {
          if (!children.has(childName)) throw Object.assign(new Error('NotFound'), { name: 'NotFoundError' })
          children.delete(childName)
        },
        async *entries() {
          for (const [k, v] of children.entries()) {
            yield [
              k,
              v.type === 'dir'
                ? v.node.buildHandle(isWorker)
                : isWorker
                  ? v.node.makeWorkerThreadHandle()
                  : v.node.makeMainThreadHandle(),
            ]
          }
        },
      })
      return { children, buildHandle }
    }

    const originRoot = makeDirNode('')
    return {
      originRoot,
      mainStorageManager: {
        getDirectory: async () => originRoot.buildHandle(false),
        estimate: async () => ({ quota: 256 * 1024 * 1024, usage: 4 * 1024 * 1024 }),
      },
      workerStorageManager: {
        getDirectory: async () => originRoot.buildHandle(true),
      },
    }
  }

  const iosOpfs = createIosSafariOpfs()
  const blobSources = new Map()
  const prevWorker = globalThis.Worker
  const prevCreateUrl = URL.createObjectURL
  const prevRevokeUrl = URL.revokeObjectURL

  try {
    URL.createObjectURL = (blob) => {
      const id = `blob:ios-worker-${blobSources.size + 1}`
      blobSources.set(id, blob)
      return id
    }
    URL.revokeObjectURL = () => {}

    // 真实编译并运行内联 Worker 源码（非假替身），检验 Worker RPC 协议与 SyncAccessHandle 锁释放时序
    globalThis.Worker = class InlineEvalWorker {
      constructor(url) {
        this.onmessage = null
        this.onerror = null
        this._terminated = false
        const blob = blobSources.get(url)
        this._ready = (async () => {
          const code = await blob.text()
          const selfScope = {
            navigator: { storage: iosOpfs.workerStorageManager },
            onmessage: null,
            postMessage: (data) => {
              if (!this._terminated) {
                queueMicrotask(() => this.onmessage?.({ data }))
              }
            },
          }
          const fn = new Function('self', code)
          fn(selfScope)
          this._selfScope = selfScope
        })()
      }
      postMessage(data) {
        this._ready.then(() => {
          if (!this._terminated) {
            this._selfScope.onmessage?.({ data })
          }
        }).catch((err) => this.onerror?.({ message: String(err) }))
      }
      terminate() {
        this._terminated = true
      }
    }

    // (1) iOS Safari 下 probeOpfsAvailable 真实 1 字节探针必须通过且不留探针垃圾文件
    const probeOk = await probeOpfsAvailable(iosOpfs.mainStorageManager)
    assert.equal(probeOk, true, 'iOS Safari 主线程无 createWritable 时应通过 Worker SyncAccessHandle 探针')
    assert.equal(iosOpfs.originRoot.children.size, 0, '探针文件必须在探测结束后彻底清理')

    // (2) 直接用报出线上故障的 createPrivateDirBackupAdapter 在 iOS Safari OPFS 上执行双流加密恢复点创建与校验
    const opfsPort = createOpfsDurableFilePort({
      rootDirectoryName: 'jingluo-files',
      storageManager: iosOpfs.mainStorageManager,
      locks: null,
      chunkBytes: 16 * 1024,
    })
    const keyRef = {
      keyVersion: 1,
      passphrase: 'ios-safari-protection-checkpoint-key',
      salt: Uint8Array.from({ length: 16 }, (_, i) => (i * 11 + 3) & 0xff),
    }
    const cryptoPort = createBackupCrypto({ iterations: 100_000, now: () => 1_760_000_060_000 })
    const backupAdapter = createPrivateDirBackupAdapter({
      files: opfsPort,
      checksum: { sha256Hex: async (b) => sha256Hex(b) },
      now: () => 1_760_000_060_000,
      rename: { rename: (from, to) => opfsPort.renameAtomic(from, to) },
      crypto: cryptoPort,
      keyRef,
    })

    const pngBytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 5, 6, 7, 8])
    const created = await backupAdapter.createBackupSet({
      documents: [],
      stream: {
        async produce(sink) {
          await sink.writeDocument({ id: 'sess-ios-1', body: JSON.stringify({ title: 'iOS Safari 保护点会话', messages: ['你好鲸落'] }) })
          await sink.writeAttachment({ id: 'att-ios-1', mime: 'image/png', bytes: pngBytes })
        },
      },
      identity: {
        scopeId: 'device-global',
        generation: 1,
        snapshotRevision: 1,
        lastDurableSequence: null,
        parentBackupId: null,
      },
    })
    assert.equal(created.ok, true, `iOS Safari 恢复点创建必须成功，实际: ${JSON.stringify(created)}`)
    const verifyRes = await backupAdapter.verifyBackupSet(created.id)
    assert.equal(verifyRes.ok, true, 'iOS Safari 创建的恢复点必须通过逐字节完整性校验')

    // (2b) 验证 iOS Safari 主线程无 createWritable 时，deliverArchiveZipStream 同样通过 Worker SyncAccessHandle 走 OPFS .export-tmp 零内存膨胀落盘导出
    const prevNav = globalThis.navigator
    const prevDoc = globalThis.document
    let iosDownloadedName = null
    let iosDownloadedSize = 0
    const origCreateUrl = URL.createObjectURL
    Object.defineProperty(globalThis, 'navigator', {
      value: { storage: iosOpfs.mainStorageManager, maxTouchPoints: 0, userAgent: 'Mozilla/5.0 iPhone Safari' },
      configurable: true,
      writable: true,
    })
    globalThis.document = {
      body: { appendChild() {} },
      createElement() {
        const el = {
          href: '',
          download: '',
          rel: '',
          style: {},
          click() {
            iosDownloadedName = el.download
          },
          remove() {},
        }
        return el
      },
    }
    URL.createObjectURL = (blob) => {
      if (blob && typeof blob.text === 'function' && blob.type === 'application/javascript') {
        return origCreateUrl(blob)
      }
      iosDownloadedSize = blob?.size ?? 0
      return 'blob:ios-opfs-export-zip'
    }
    try {
      let produceCalls = 0
      const exportRes = await deliverArchiveZipStream({
        fileName: 'ios-safari-archive.zip',
        produce: async (onChunk) => {
          produceCalls += 1
          await onChunk(new Uint8Array([0x50, 0x4b, 0x03, 0x04]))
          await onChunk(new Uint8Array([10, 20, 30, 40, 50, 60, 70, 80]))
          return { empty: false, value: { ok: true } }
        },
      })
      assert.equal(produceCalls, 1, '流式归档 produce 必须仅执行一次')
      assert.equal(exportRes.empty, false)
      assert.equal(exportRes.delivery, 'download')
      assert.equal(iosDownloadedName, 'ios-safari-archive.zip')
      assert.equal(iosDownloadedSize, 12)
      assert.equal(iosOpfs.originRoot.children.has('.export-tmp'), true, '必须真实落入 OPFS .export-tmp 目录而非退化为内存 Blob')
    } finally {
      URL.createObjectURL = origCreateUrl
      Object.defineProperty(globalThis, 'navigator', {
        value: prevNav,
        configurable: true,
        writable: true,
      })
      globalThis.document = prevDoc
    }

    // (3) 极端受限 WebView（既无主线程 createWritable，也无 Worker）：probeOpfsAvailable 必须诚实返回 false，
    //     且降级后的 DurableByteStoreFilePort.openNewWriter 同样能创建并校验恢复点！
    globalThis.Worker = undefined
    const restrictedOpfs = createIosSafariOpfs()
    const restrictedProbe = await probeOpfsAvailable(restrictedOpfs.mainStorageManager, { syncWriteBridge: null })
    assert.equal(restrictedProbe, false, '主线程与 Worker 均不可写时探针必须返回 false 以触发 IDB 降级')

    const idbMap = new Map()
    const fallbackPort = createDurableByteStoreFilePort({
      store: {
        get: async (k) => idbMap.get(k),
        put: async (k, v) => { idbMap.set(k, v) },
        delete: async (k) => { idbMap.delete(k) },
        keys: async () => [...idbMap.keys()],
      },
    })
    const fallbackAdapter = createPrivateDirBackupAdapter({
      files: fallbackPort,
      checksum: { sha256Hex: async (b) => sha256Hex(b) },
      now: () => 1_760_000_070_000,
      rename: { rename: (from, to) => fallbackPort.renameAtomic(from, to) },
      crypto: cryptoPort,
      keyRef,
    })
    const fallbackCreated = await fallbackAdapter.createBackupSet({
      documents: [],
      stream: {
        async produce(sink) {
          await sink.writeDocument({ id: 'sess-idb-fallback', body: '{"ok":true}' })
        },
      },
      identity: {
        scopeId: 'device-global',
        generation: 1,
        snapshotRevision: 1,
        lastDurableSequence: null,
        parentBackupId: null,
      },
    })
    assert.equal(fallbackCreated.ok, true, 'IndexedDB 降级适配器 openNewWriter 同样必须支持流式恢复点创建')
    assert.equal((await fallbackAdapter.verifyBackupSet(fallbackCreated.id)).ok, true)
  } finally {
    globalThis.Worker = prevWorker
    URL.createObjectURL = prevCreateUrl
    URL.revokeObjectURL = prevRevokeUrl
  }
})

test('iPhone 顶部深蓝截断条（#0F162F）专项回归：SPA 构建头部注入、manifest/+html 零深蓝残留与运行时顶边表面色实时同步', () => {
  // 1. 静态核验 manifest.json 与 +html.tsx 已彻底移除 #0F162F 顶栏色
  const manifestJson = readFileSync(new URL('../../apps/mobile/public/manifest.json', import.meta.url), 'utf8')
  const htmlShell = readFileSync(new URL('../../apps/mobile/app/+html.tsx', import.meta.url), 'utf8')
  assert.doesNotMatch(manifestJson, /0f162f/i, 'manifest.json 严禁残留 #0F162F 导致 iOS 顶部出现深海蓝状态栏条')
  assert.doesNotMatch(htmlShell, /0f162f/i, '+html.tsx 严禁残留 #0F162F 顶栏色')
  assert.match(htmlShell, /viewport-fit=cover/)
  assert.match(htmlShell, /name="apple-mobile-web-app-status-bar-style"\s+content="black-translucent"/)

  // 2. 验证 scripts/build-web.mjs 对 Expo SPA 默认导出的 index.html 能确定性注入沉浸式头部并清除 #0F162F
  const rawExpoSpaHtml = `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta httpEquiv="X-UA-Compatible" content="IE=edge" />
    <meta name="viewport" content="width=device-width, initial-scale=1, shrink-to-fit=no" />
    <meta name="theme-color" content="#0F162F" />
    <title>鲸落</title>
  </head>
  <body><div id="root"></div></body>
</html>`
  const normalizedHtml = injectMobileWebHeadIntoHtml(rawExpoSpaHtml, '鲸落')
  assert.doesNotMatch(normalizedHtml, /0f162f/i, '构建后 index.html 必须彻底清除 #0F162F')
  assert.match(normalizedHtml, /viewport-fit=cover/, '构建后 index.html 必须注入 viewport-fit=cover')
  assert.match(normalizedHtml, /name="apple-mobile-web-app-status-bar-style" content="black-translucent"/)
  assert.match(normalizedHtml, /--jl-safe-top:\s*env\(safe-area-inset-top,\s*0px\)/)

  // 3. 验证运行时 DOM 自愈与明暗主题 / 聊天背景顶边表面色实时同步（消除系统深色 + 应用浅色下的顶栏断层）
  const createFakeHeadDoc = () => {
    const headChildren = []
    const makeEl = (tag, attrs = {}) => {
      const attrMap = new Map(Object.entries(attrs))
      const el = {
        tagName: tag.toUpperCase(),
        id: attrs.id ?? '',
        textContent: '',
        getAttribute: (k) => (attrMap.has(k) ? attrMap.get(k) : null),
        setAttribute: (k, v) => {
          attrMap.set(k, String(v))
          if (k === 'id') el.id = String(v)
        },
        removeAttribute: (k) => { attrMap.delete(k) },
        remove: () => {
          const idx = headChildren.indexOf(el)
          if (idx >= 0) headChildren.splice(idx, 1)
        },
      }
      return el
    }

    // 初始模拟旧版残留：无 viewport-fit=cover + 两条带 media 的 theme-color（含 #0F162F）
    headChildren.push(makeEl('meta', { name: 'viewport', content: 'width=device-width, initial-scale=1' }))
    headChildren.push(makeEl('meta', { name: 'theme-color', media: '(prefers-color-scheme: light)', content: '#FFFFFF' }))
    headChildren.push(makeEl('meta', { name: 'theme-color', media: '(prefers-color-scheme: dark)', content: '#0F162F' }))

    const matchSelector = (sel) =>
      headChildren.filter((c) => {
        const m = /^meta\[name="([^"]+)"\]$/.exec(sel)
        return m ? c.tagName === 'META' && c.getAttribute('name') === m[1] : false
      })

    return {
      headChildren,
      doc: {
        documentElement: { style: {}, textContent: '' },
        body: { style: {} },
        getElementById: (id) => headChildren.find((c) => c.id === id) ?? null,
        createElement: (tag) => makeEl(tag),
        head: {
          appendChild: (el) => { headChildren.push(el) },
          querySelector: (sel) => matchSelector(sel)[0] ?? null,
          querySelectorAll: (sel) => matchSelector(sel),
        },
      },
    }
  }

  const { doc } = createFakeHeadDoc()
  ensureWebMobileDocumentHead(doc)
  assert.match(doc.head.querySelector('meta[name="viewport"]').getAttribute('content'), /viewport-fit=cover/)
  assert.equal(
    doc.head.querySelector('meta[name="apple-mobile-web-app-status-bar-style"]').getAttribute('content'),
    'black-translucent',
  )
  assert.ok(doc.getElementById('jingluo-mobile-web-foundation'), '缺失安全区样式时必须在运行期自动补齐')

  // 当系统处于深色模式但鲸落应用处于浅色模式时，theme-color 必须收敛为唯一无 media 的当前激活浅色表面色
  setWebThemeBaseChrome({ scheme: 'light', bgColor: '#ffffff' }, doc)
  const themeMetas = doc.head.querySelectorAll('meta[name="theme-color"]')
  assert.equal(themeMetas.length, 1, '应合并为单条受应用主题实时控制的 theme-color meta')
  assert.equal(themeMetas[0].getAttribute('media'), null, '不得保留 prefers-color-scheme media 导致被系统深色劫持')
  assert.equal(themeMetas[0].getAttribute('content'), '#ffffff')
  assert.equal(doc.documentElement.style.backgroundColor, '#ffffff')
  assert.equal(doc.body.style.backgroundColor, '#ffffff')
  assert.equal(doc.documentElement.style.colorScheme, 'light')

  // 聊天路由开启预设背景或大理石背景图时，顶栏色精确同步为遮罩混色后的顶边表面色；离开路由或重置背景后恢复基色
  const mountainTop = resolveSyncBackdropTopColor({ kind: 'preset', style: 'mountain', opacity: 20 }, false, '#ffffff')
  assert.equal(mountainTop, blendRgbWithBackdropMask([0xdc, 0xe8, 0xf4], false, 0.8))
  setWebRouteSurfaceChromeOverride(mountainTop, doc)
  assert.equal(doc.head.querySelector('meta[name="theme-color"]').getAttribute('content'), mountainTop)
  assert.equal(doc.body.style.backgroundColor, mountainTop)

  setWebRouteSurfaceChromeOverride(null, doc)
  assert.equal(doc.head.querySelector('meta[name="theme-color"]').getAttribute('content'), '#ffffff')
})

test('iPhone 相册与文件不可用专项回归：原生透明 <input type="file"> 触控直达层、取消回焦防死锁、缩略图独立生命周期、Safari HEIC 转码与 Metro PDF 静态字面量分包', async () => {
  // 1. 验证 normalizeWebFileInputAccept 剔除 iOS Safari 有缺陷的 */* 通配符，保留 image/* 与具体扩展名
  assert.equal(normalizeWebFileInputAccept('*/*'), undefined)
  assert.equal(normalizeWebFileInputAccept(['*/*']), undefined)
  assert.equal(normalizeWebFileInputAccept('image/*'), 'image/*')
  assert.equal(normalizeWebFileInputAccept(['.zip', 'application/zip']), '.zip,application/zip')

  // 2. 验证 renderWebDirectFileInputOverlay 在 Web 端生成真实透明 <input type="file" multiple> 兄弟覆盖层
  const pickedBatches = []
  const libraryOverlay = renderWebDirectFileInputOverlay({
    enabled: true,
    filter: 'image/*',
    label: '相册',
    onFiles: (files, filter) => pickedBatches.push({ files, filter }),
  })
  assert.ok(libraryOverlay && typeof libraryOverlay === 'object', '相册按钮在 Web 端必须渲染真实 input 覆盖层')
  assert.equal(libraryOverlay.type, 'input')
  assert.equal(libraryOverlay.props.type, 'file')
  assert.equal(libraryOverlay.props.multiple, true)
  assert.equal(libraryOverlay.props.accept, 'image/*')
  assert.equal(libraryOverlay.props.style.opacity, 0)
  assert.equal(libraryOverlay.props.style.position, 'absolute')

  const fileOverlay = renderWebDirectFileInputOverlay({
    enabled: true,
    filter: '*/*',
    label: '文件',
    onFiles: (files, filter) => pickedBatches.push({ files, filter }),
  })
  assert.equal(fileOverlay.type, 'input')
  assert.equal(fileOverlay.props.multiple, true)
  assert.equal('accept' in fileOverlay.props, false, '文件入口不得携带 accept="*/*" 以免过滤 iOS 文档')

  const disabledOverlay = renderWebDirectFileInputOverlay({
    enabled: false,
    filter: 'image/*',
    label: '相册',
    onFiles: () => {},
  })
  assert.equal(disabledOverlay, null, '模型不支持图片时禁用透明 input，保留点击弹窗提示')

  const fakeImgFile = Object.assign(new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], { type: 'image/png' }), {
    name: 'iphone-photo.png',
  })
  const fakeTarget = { files: [fakeImgFile], value: 'C:\\fakepath\\iphone-photo.png' }
  libraryOverlay.props.onChange({ currentTarget: fakeTarget })
  assert.equal(fakeTarget.value, '', '选完后必须立即清空 input.value 以支持重复选同一张图')
  assert.equal(pickedBatches.length, 1)
  assert.equal(pickedBatches[0].filter, 'image/*')
  assert.equal(pickedBatches[0].files[0].name, 'iphone-photo.png')

  // 3. 验证编程式 pickWebFilesWithDomInput：严禁 display:none、直接调用 input.click()，且在 iOS 取消不派发 cancel 事件时通过 window focus 自动释放防死锁
  const makeFakeDom = (mode) => {
    const appended = []
    const winListeners = new Map()
    let clickedCount = 0
    const win = {
      addEventListener: (ev, fn) => { winListeners.set(ev, fn) },
      removeEventListener: (ev) => { winListeners.delete(ev) },
    }
    const doc = {
      body: {
        appendChild: (el) => { appended.push(el) },
      },
      createElement: (tag) => {
        const listeners = new Map()
        const attrs = new Map()
        const el = {
          tagName: tag.toUpperCase(),
          type: '',
          multiple: false,
          tabIndex: 0,
          files: null,
          style: {},
          setAttribute: (k, v) => { attrs.set(k, v) },
          getAttribute: (k) => attrs.get(k) ?? null,
          addEventListener: (ev, fn) => { listeners.set(ev, fn) },
          removeEventListener: (ev) => { listeners.delete(ev) },
          remove: () => {
            const idx = appended.indexOf(el)
            if (idx >= 0) appended.splice(idx, 1)
          },
          click: () => {
            clickedCount += 1
            if (mode === 'pick') {
              el.files = [fakeImgFile]
              queueMicrotask(() => listeners.get('change')?.())
            } else if (mode === 'ios-silent-cancel') {
              // 模拟 iOS Safari 关闭选图面板时仅触发 window focus、不触发 input cancel
              queueMicrotask(() => winListeners.get('focus')?.())
            }
          },
        }
        return el
      },
    }
    return { doc, win, appended, getClickedCount: () => clickedCount }
  }

  const pickDom = makeFakeDom('pick')
  let capturedStyle = null
  const origAppend = pickDom.doc.body.appendChild
  pickDom.doc.body.appendChild = (el) => {
    capturedStyle = { ...el.style, accept: el.getAttribute('accept') }
    origAppend(el)
  }
  const selectedFiles = await pickWebFilesWithDomInput({
    accept: '*/*',
    multiple: true,
    doc: pickDom.doc,
    win: pickDom.win,
    focusCancelDelayMs: 15,
  })
  assert.equal(pickDom.getClickedCount(), 1, '必须直接调用原生 input.click() 而非合成非受信任 MouseEvent')
  assert.notEqual(capturedStyle.display, 'none', '严禁设置 display: none 导致 iOS WebKit 忽略点击')
  assert.equal(capturedStyle.position, 'fixed')
  assert.equal(capturedStyle.accept, null)
  assert.equal(selectedFiles?.length, 1)
  assert.equal(pickDom.appended.length, 0, '选完后必须清理临时 input 节点')

  const cancelDom = makeFakeDom('ios-silent-cancel')
  const canceledResult = await pickWebFilesWithDomInput({
    accept: 'image/*',
    multiple: true,
    doc: cancelDom.doc,
    win: cancelDom.win,
    focusCancelDelayMs: 15,
  })
  assert.equal(canceledResult, null, 'iOS 静默取消回焦后必须正常 resolve(null)，绝不永久挂起锁死后续点击')
  assert.equal(cancelDom.appended.length, 0)

  // 4. 验证图片缩略图独立 blob: URL 生命周期：readPickedResponsesImage 回收 picked.uri 后草稿缩略图依然有效
  const pngBytes = Uint8Array.from(
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aV9kAAAAASUVORK5CYII=',
      'base64',
    ),
  )
  const liveBlobs = new Set()
  const prevCreate = URL.createObjectURL
  const prevRevoke = URL.revokeObjectURL
  let blobSeq = 0
  URL.createObjectURL = () => {
    const u = `blob:https://chat.nekoai.com.cn/att-${++blobSeq}`
    liveBlobs.add(u)
    return u
  }
  URL.revokeObjectURL = (u) => {
    liveBlobs.delete(u)
  }
  try {
    const pngFile = Object.assign(new Blob([pngBytes], { type: 'image/png' }), { name: 'thumb.png' })
    const pickedDoc = webFileToPickedDocument(pngFile)
    const draftThumb = createWebDraftThumbnailUrl(pickedDoc)
    assert.equal(draftThumb.owned, true)
    assert.notEqual(draftThumb.url, pickedDoc.uri, '草稿缩略图必须持有独立于解析器的 blob URL')

    const parsedImg = await readPickedResponsesImage(pickedDoc, true)
    assert.equal(parsedImg.mimeType, 'image/png')
    assert.equal(liveBlobs.has(pickedDoc.uri), false, '解析器完成后已回收临时 picked.uri')
    assert.equal(liveBlobs.has(draftThumb.url), true, '草稿缩略图 blob URL 在发送/移除前必须保持存活')

    revokeWebDraftThumbnailUrl(draftThumb.url)
    assert.equal(liveBlobs.has(draftThumb.url), false, '移除或发送草稿后缩略图 blob URL 正常回收零泄漏')
  } finally {
    URL.createObjectURL = prevCreate
    URL.revokeObjectURL = prevRevoke
  }

  // 5. 验证从 iOS「文件」选入 .HEIC 照片时，在支持 Web 解码（如 Safari）下自动转码为 JPEG，不支持时仍报 heif
  const heicHeader = new Uint8Array([
    0x00, 0x00, 0x00, 0x18,
    0x66, 0x74, 0x79, 0x70, // ftyp
    0x68, 0x65, 0x69, 0x63, // heic
    0x00, 0x00, 0x00, 0x00,
    0x6d, 0x69, 0x66, 0x31,
    0x68, 0x65, 0x69, 0x63,
  ])
  const fakeJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9])
  const transcodedHeic = await readPickedResponsesImage(
    {
      name: 'IMG_8899.HEIC',
      uri: '',
      size: heicHeader.byteLength,
      mimeType: 'image/heic',
      file: new Blob([heicHeader], { type: 'image/heic' }),
    },
    true,
    {
      compressWeb: async () => ({ bytes: fakeJpeg, mimeType: 'image/jpeg' }),
    },
  )
  assert.equal(transcodedHeic.mimeType, 'image/jpeg')
  assert.deepEqual(transcodedHeic.bytes, fakeJpeg)

  await assert.rejects(
    () =>
      readPickedResponsesImage(
        {
          name: 'IMG_8899.HEIC',
          uri: '',
          size: heicHeader.byteLength,
          mimeType: 'image/heic',
          file: new Blob([heicHeader], { type: 'image/heic' }),
        },
        true,
      ),
    (err) => err instanceof PickedImageError && err.reason === 'heif',
  )

  // 6. 静态核验 webPdfAttachmentHost.ts 使用静态字符串字面量 import('pdfjs-dist') 与 disableWorker: true
  const webPdfHostSrc = readFileSync(
    new URL('../../apps/mobile/src/shell/adapters/webPdfAttachmentHost.ts', import.meta.url),
    'utf8',
  )
  assert.match(webPdfHostSrc, /import\('pdfjs-dist'\)/, '必须使用字面量 import 以便 Metro 静态分析并产出 pdfjs 异步 chunk')
  assert.doesNotMatch(webPdfHostSrc, /import\(specifier\)/)
  assert.match(webPdfHostSrc, /disableWorker:\s*true/, 'pdfjs-dist 2.16 无独立 workerSrc 时必须开启 disableWorker: true')
})

test('iPhone 软键盘自动失焦闪退、键盘遮挡输入框、底部 Home Indicator 裁切与桌面图标专项回归', () => {
  // 1. Web 端 listKeyboardDismissMode 必须返回 'none'，防止 react-native-web ScrollView._handleScroll 在视口收缩触发 scroll 时调用 dismissKeyboard() 强制收起键盘
  assert.equal(listKeyboardDismissMode(), 'none', 'Web 端列表严禁使用 on-drag，否则视口收缩重排会立即 blur 输入框导致软键盘闪退')

  // 2. 验证 computeWebViewportMetrics 同时覆盖 iOS Mobile Safari 视口平移与 iOS Standalone PWA 窗口收缩双模式
  // (a) iOS Mobile Safari：layoutH=750 不变，visualH=414，Safari 为露出底部输入框将 offsetTop 平移至 336
  const safariPanned = computeWebViewportMetrics({
    layoutW: 393,
    layoutH: 750,
    rawVisualH: 414,
    rawOffsetTop: 336,
    scale: 1,
    inputActive: true,
    restingLayoutH: 750,
  })
  assert.equal(safariPanned.keyboardVisible, true, 'offsetTop === layoutH - visualH 时仍必须识别软键盘已弹出')
  assert.equal(safariPanned.keyboardHeight, 336)
  assert.equal(safariPanned.safeVisualH, 414)
  assert.equal(safariPanned.safeOffsetTop, 336)

  // (b) iOS 主屏幕 Web App (WKWebView Standalone)：静息 restingLayoutH=852，键盘弹出后 layoutH 与 visualH 同缩至 526，且残留异常 offsetTop=203
  const standaloneShrunk = computeWebViewportMetrics({
    layoutW: 393,
    layoutH: 526,
    rawVisualH: 526,
    rawOffsetTop: 203,
    scale: 1,
    inputActive: true,
    restingLayoutH: 852,
  })
  assert.equal(standaloneShrunk.keyboardVisible, true, 'Standalone WKWebView 同步缩小 layoutH 时必须基于静息基准高度识别软键盘')
  assert.equal(standaloneShrunk.keyboardHeight, 326)
  assert.equal(standaloneShrunk.safeVisualH, 526)
  assert.equal(standaloneShrunk.safeOffsetTop, 0, 'layoutH 已等于 safeVisualH 时必须将异常 offsetTop 钳制为 0，杜绝 #root 下移把输入框推入键盘下方')

  // (c) 极端瞬态异常 visualH 保护下限
  const transientGlitch = computeWebViewportMetrics({
    layoutW: 393,
    layoutH: 852,
    rawVisualH: 60,
    rawOffsetTop: 900,
    scale: 1,
    inputActive: true,
    restingLayoutH: 852,
  })
  assert.equal(transientGlitch.safeVisualH, 200, '瞬态异常极小高度必须被安全下限兜底，防止顶栏与输入栏重叠')
  assert.equal(transientGlitch.safeOffsetTop, 652, 'safeOffsetTop + safeVisualH 不得越过 layoutH')

  // 3. 完整运行 installWebMobileViewportEngine 生命周期：聚焦弹键盘 -> 同步 CSS 变量与 isSoftwareKeyboardVisible -> 归零 window.scrollY -> 失焦复位
  const prevWin = globalThis.window
  const prevDoc = globalThis.document
  const prevRaf = globalThis.requestAnimationFrame
  const prevCancelRaf = globalThis.cancelAnimationFrame
  let uninstall = () => {}
  try {
    const winListeners = new Map()
    const vvListeners = new Map()
    const docListeners = new Map()
    const cssVars = new Map()
    const headEls = []
    const makeEl = (tag) => {
      const attrs = new Map()
      return {
        tagName: tag.toUpperCase(),
        id: '',
        textContent: '',
        style: {},
        getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
        setAttribute: (k, v) => {
          attrs.set(k, String(v))
        },
        removeAttribute: (k) => {
          attrs.delete(k)
        },
        remove: () => {},
      }
    }
    const textareaEl = {
      tagName: 'TEXTAREA',
      matches: (sel) => sel.includes('textarea'),
    }
    let scrollResets = 0
    const fakeVv = {
      height: 852,
      offsetTop: 0,
      scale: 1,
      addEventListener: (t, fn) => vvListeners.set(t, fn),
      removeEventListener: (t) => vvListeners.delete(t),
    }
    const fakeWin = {
      innerWidth: 393,
      innerHeight: 852,
      scrollX: 0,
      scrollY: 0,
      scrollTo: (x, y) => {
        fakeWin.scrollX = x
        fakeWin.scrollY = y
        scrollResets += 1
      },
      visualViewport: fakeVv,
      addEventListener: (t, fn) => winListeners.set(t, fn),
      removeEventListener: (t) => winListeners.delete(t),
    }
    const fakeDoc = {
      activeElement: null,
      documentElement: {
        textContent: '',
        style: {
          setProperty: (k, v) => cssVars.set(k, v),
          removeProperty: (k) => cssVars.delete(k),
        },
      },
      body: { style: {}, contains: () => false },
      getElementById: (id) => headEls.find((e) => e.id === id) ?? null,
      createElement: makeEl,
      head: {
        appendChild: (el) => headEls.push(el),
        querySelector: () => null,
        querySelectorAll: () => [],
      },
      addEventListener: (t, fn) => docListeners.set(t, fn),
      removeEventListener: (t) => docListeners.delete(t),
    }
    globalThis.window = fakeWin
    globalThis.document = fakeDoc
    globalThis.requestAnimationFrame = (cb) => {
      cb()
      return 1
    }
    globalThis.cancelAnimationFrame = () => {}

    const observed = []
    const unsub = subscribeWebViewport((snap) => observed.push(snap))
    uninstall = installWebMobileViewportEngine()
    assert.equal(getWebViewportSnapshot().keyboardVisible, false)

    // 模拟点击底部输入框弹出 iOS 软键盘，同时 WebKit 试图产生 scrollY=140 与 offsetTop=248
    fakeDoc.activeElement = textareaEl
    fakeWin.scrollY = 140
    fakeVv.height = 516
    fakeVv.offsetTop = 248
    docListeners.get('focusin')?.()
    vvListeners.get('resize')?.()

    assert.equal(fakeWin.scrollY, 0, '软键盘弹出期间必须自动归零 window.scrollY 防止整页上滚跑偏')
    assert.ok(scrollResets >= 1)
    assert.equal(cssVars.get('--app-viewport-height'), '516px')
    assert.equal(cssVars.get('--app-viewport-top'), '248px')
    assert.equal(isSoftwareKeyboardVisible(), true, 'Web 端 isSoftwareKeyboardVisible 必须实时反映软键盘可见态')
    assert.equal(getWebViewportSnapshot().keyboardHeight, 336)
    assert.ok(observed.some((s) => s.keyboardVisible && s.keyboardHeight === 336))

    // 模拟失焦收起软键盘：立即移除视口内联变量并恢复 keyboardVisible=false
    fakeDoc.activeElement = null
    fakeVv.height = 852
    fakeVv.offsetTop = 48 // 模拟 iOS 18/26 残留未清零的 offsetTop
    docListeners.get('focusout')?.()
    assert.equal(cssVars.has('--app-viewport-height'), false)
    assert.equal(cssVars.has('--app-viewport-top'), false)
    assert.equal(isSoftwareKeyboardVisible(), false)
    unsub()
  } finally {
    uninstall()
    globalThis.window = prevWin
    globalThis.document = prevDoc
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCancelRaf
  }

  // 4. 核验底部安全区：iPhone 全屏 (insets.bottom=34) 静息态避让 34pt Home Indicator，软键盘弹起态归零，桌面端 (insets.bottom=0) 保持 0
  assert.equal(uncoveredBottomInset(false, 34), 34)
  assert.equal(uncoveredBottomInset(true, 34), 0)
  assert.equal(uncoveredBottomInset(false, 0), 0)
  assert.equal(caveatBottomPadding(false, 34), 34)
  assert.equal(caveatBottomPadding(true, 34), 0)

  const workbenchSrc = readFileSync(
    new URL('../../apps/mobile/src/presentation/chat/ChatWorkbench.tsx', import.meta.url),
    'utf8',
  )
  const workbenchClassicSrc = readFileSync(
    new URL('../../apps/mobile/src/presentation/chat/ChatWorkbenchClassic.tsx', import.meta.url),
    'utf8',
  )
  assert.doesNotMatch(workbenchSrc, /isDomHost\(\)\s*\?\s*0\s*:\s*caveatSafeArea/, 'DOM 宿主严禁把底部安全区硬编码清零导致提示文字被 Home Indicator 切半')
  assert.doesNotMatch(workbenchClassicSrc, /isDomHost\(\)\s*\?\s*0\s*:\s*caveatSafeArea/)
  assert.match(workbenchSrc, /domBottomSafeArea\s*=\s*uncoveredBottomInset\(props\.keyboardVisible === true,\s*props\.insets\.bottom\)/)

  // 5. 核验 iOS 主屏幕官方鲸尾图标（apple-touch-icon.png / icon-192.png / icon-512.png）、manifest.json icons 与 public/index.html
  for (const [relPath, minBytes] of [
    ['../../apps/mobile/public/apple-touch-icon.png', 4000],
    ['../../apps/mobile/public/icon-192.png', 4000],
    ['../../apps/mobile/public/icon-512.png', 10000],
  ]) {
    const fileUrl = new URL(relPath, import.meta.url)
    assert.equal(existsSync(fileUrl), true, `缺少 Web 桌面图标产物 ${relPath}`)
    assert.ok(statSync(fileUrl).size >= minBytes, `${relPath} 图标体积异常偏小`)
  }
  const manifestObj = JSON.parse(readFileSync(new URL('../../apps/mobile/public/manifest.json', import.meta.url), 'utf8'))
  assert.ok(Array.isArray(manifestObj.icons) && manifestObj.icons.length >= 3, 'manifest.json 必须配置 icons 列表')
  assert.ok(manifestObj.icons.some((i) => i.src === '/apple-touch-icon.png' && i.sizes === '180x180'))
  assert.ok(manifestObj.icons.some((i) => i.src === '/icon-512.png' && i.sizes === '512x512'))

  const publicHtml = readFileSync(new URL('../../apps/mobile/public/index.html', import.meta.url), 'utf8')
  assert.match(publicHtml, /rel="apple-touch-icon"[^>]*href="\/apple-touch-icon\.png"/)
  assert.match(publicHtml, /--app-viewport-height/)
  const injectedHtml = injectMobileWebHeadIntoHtml('<!doctype html><html><head><title>鲸落</title></head><body><div id="root"></div></body></html>', '鲸落')
  assert.match(injectedHtml, /rel="apple-touch-icon"[^>]*href="\/apple-touch-icon\.png"/)
})

test('Web 启动「正在检查本机数据」15s 锁竞态修复与热启动快速通道专项回归', async () => {
  // 构造严格遵循 W3C 规范的异步 Web Locks 管理器与不回显发送方的 BroadcastChannel 总线
  const createBrowserLockAndBus = () => {
    const lockQueues = new Map()
    const channelsByName = new Map()

    const pumpLock = (name) => {
      const state = lockQueues.get(name)
      if (!state || state.held || state.queue.length === 0) return
      const next = state.queue.shift()
      state.held = true
      setTimeout(() => {
        Promise.resolve()
          .then(() => next.callback({ name, mode: 'exclusive' }))
          .then(
            (val) => {
              state.held = false
              next.resolve(val)
              pumpLock(name)
            },
            (err) => {
              state.held = false
              next.reject(err)
              pumpLock(name)
            },
          )
      }, 4)
    }

    const locks = {
      request(name, options, callback) {
        let state = lockQueues.get(name)
        if (!state) {
          state = { held: false, queue: [] }
          lockQueues.set(name, state)
        }
        if (options?.ifAvailable === true) {
          return new Promise((resolve, reject) => {
            setTimeout(() => {
              if (state.held) {
                Promise.resolve().then(() => callback(null)).then(resolve, reject)
              } else {
                state.held = true
                Promise.resolve()
                  .then(() => callback({ name, mode: 'exclusive' }))
                  .then(
                    (val) => {
                      state.held = false
                      resolve(val)
                      pumpLock(name)
                    },
                    (err) => {
                      state.held = false
                      reject(err)
                      pumpLock(name)
                    },
                  )
              }
            }, 4)
          })
        }
        return new Promise((resolve, reject) => {
          state.queue.push({ callback, resolve, reject })
          pumpLock(name)
        })
      },
    }

    const createChannel = (busName) => {
      let peers = channelsByName.get(busName)
      if (!peers) {
        peers = new Set()
        channelsByName.set(busName, peers)
      }
      const listeners = new Set()
      let closed = false
      const ch = {
        postMessage(data) {
          if (closed) return
          for (const peer of peers) {
            if (peer === ch) continue // W3C BroadcastChannel 从不回显给发送方自身
            setTimeout(() => peer._deliver(data), 1)
          }
        },
        addEventListener(type, fn) {
          if (type === 'message') listeners.add(fn)
        },
        removeEventListener(type, fn) {
          if (type === 'message') listeners.delete(fn)
        },
        close() {
          closed = true
          peers.delete(ch)
          listeners.clear()
        },
        _deliver(data) {
          if (closed) return
          for (const fn of listeners) fn({ data })
        },
      }
      peers.add(ch)
      return ch
    }

    return { locks, createChannel }
  }

  // 1. 单标签页冷启动（默认 FOLLOWER_RPC_TIMEOUT_MS = 15_000ms）：
  // 修复前因异步锁回调晚于 waitInitialOpen，必触发自判 Follower 死等 15,000ms；修复后必须在 <300ms 内一次 open 完成
  const env1 = createBrowserLockAndBus()
  const base1 = createBackedWaBackend()
  let openCalls = 0
  const countedBackend1 = {
    ...base1.backend,
    async open(cmd) {
      openCalls += 1
      return base1.backend.open(cmd)
    },
  }
  const t0 = performance.now()
  const singleTabDriver = await createWaSqliteDriver({
    databaseName: 'jingluo-main.db',
    createBackend: () => countedBackend1,
    locks: env1.locks,
    createChannel: env1.createChannel,
  })
  const singleOpenMs = performance.now() - t0
  assert.ok(singleOpenMs < 300, `单标签冷启动不应命中 15s Follower 超时，实测 ${singleOpenMs.toFixed(1)}ms`)
  assert.equal(openCalls, 1, '主标签页初始化不得重复下发第二次 Worker open')
  await applySqliteSchema(singleTabDriver)
  await singleTabDriver.close()

  // 2. 高版本库（user_version=99 > 15）在开启异步 Web Locks 时必须立即失败关闭，绝不退入 15s Follower 超时
  const envErr = createBrowserLockAndBus()
  const tErr = performance.now()
  await assert.rejects(
    () =>
      createWaSqliteDriver({
        databaseName: 'jingluo-main.db',
        createBackend: () => createBackedWaBackend({ initialUserVersion: 99 }).backend,
        locks: envErr.locks,
        createChannel: envErr.createChannel,
      }),
    (err) => err instanceof WaSqliteOpenError && err.stage === 'verify',
  )
  assert.ok(performance.now() - tErr < 300, '主标签 open 校验失败必须立即抛出，不得死等 15s')

  // 3. 多标签并发冷启动（Tab 2 在 Tab 1 WASM 慢初始化尚未完成时即发来 rpc-req）+ Tab 1 关闭后 Tab 2 自动晋升接管
  const envMulti = createBrowserLockAndBus()
  const sharedUnderlying = createBackedWaBackend()
  const makeDelayedBackendOnSharedDb = (delayMs) => ({
    ...sharedUnderlying.backend,
    async open(cmd) {
      await new Promise((r) => setTimeout(r, delayMs))
      return sharedUnderlying.backend.open(cmd)
    },
    async close() {
      // 模拟 OPFS 底层文件仍在磁盘上，仅关闭当前标签连接句柄
    },
  })

  const tMulti = performance.now()
  const tab1Promise = createWaSqliteDriver({
    databaseName: 'jingluo-main.db',
    createBackend: () => makeDelayedBackendOnSharedDb(45),
    locks: envMulti.locks,
    createChannel: envMulti.createChannel,
  })
  await new Promise((r) => setTimeout(r, 12))
  const tab2Promise = createWaSqliteDriver({
    databaseName: 'jingluo-main.db',
    createBackend: () => makeDelayedBackendOnSharedDb(10),
    locks: envMulti.locks,
    createChannel: envMulti.createChannel,
  })

  const [tab1, tab2] = await Promise.all([tab1Promise, tab2Promise])
  assert.ok(performance.now() - tMulti < 400, '并发双标签启动不得发生 rpc-req 丢包导致的 15s 卡死')

  await applySqliteSchema(tab1)
  await (
    await tab2.prepare(
      'INSERT INTO settings (key, value, is_default, updated_at, schema_version) VALUES (?, ?, 0, ?, 1)',
    )
  ).run(['from-tab2', 'hello-leader', 1234])

  const readOnTab1 = await (await tab1.prepare('SELECT value FROM settings WHERE key = ?')).get(['from-tab2'])
  assert.equal(readOnTab1?.value, 'hello-leader')

  // 关闭主标签 Tab 1，验证从属标签 Tab 2 无缝接管排队的 exclusive Web Lock 并继续读写
  await tab1.close()
  const readAfterFailover = await (await tab2.prepare('SELECT value FROM settings WHERE key = ?')).get(['from-tab2'])
  assert.equal(readAfterFailover?.value, 'hello-leader')
  await tab2.close()

  // 4. 验证 applySqliteSchema({ fastIfCurrent: true }) 在已就绪物理库上实现零写事务、零 DDL 往返快速放行，缺索引时自动回退补齐
  const makeIntrospectableSqliteDriver = () => {
    const mem = createMemorySqliteDriver()
    const createdIndexes = new Set()
    let txCount = 0
    let execCount = 0

    const recordDdl = (sql) => {
      const m = sql.trim().match(/^CREATE\s+(?:UNIQUE\s+)?INDEX\s+IF\s+NOT\s+EXISTS\s+"?([A-Za-z_][A-Za-z0-9_]*)"?/i)
      if (m?.[1]) createdIndexes.add(m[1])
    }

    const handleIntrospection = (sql) => {
      const trimmed = sql.trim()
      if (/^SELECT\s+type,\s*name\s+FROM\s+sqlite_master/i.test(trimmed)) {
        const dump = mem.engine.dumpState()
        const tableRows = dump.tables.map((t) => ({ type: 'table', name: t.def.name }))
        const indexRows = [...createdIndexes].map((name) => ({ type: 'index', name }))
        return [...tableRows, ...indexRows]
      }
      const infoMatch = trimmed.match(/^PRAGMA\s+table_info\(([A-Za-z_][A-Za-z0-9_]*)\)/i)
      if (infoMatch?.[1]) {
        const cols = mem.engine.columnNames(infoMatch[1])
        return cols.map((name, cid) => ({ cid, name, type: 'TEXT', notnull: 0, dflt_value: null, pk: 0 }))
      }
      return null
    }

    const driver = {
      async exec(sql) {
        execCount += 1
        recordDdl(sql)
        return mem.exec(sql)
      },
      async prepare(sql) {
        const introspected = handleIntrospection(sql)
        if (introspected !== null) {
          return {
            sql,
            run: async () => ({ changes: 0, lastInsertRowId: 0 }),
            all: async () => introspected,
            get: async () => introspected[0],
          }
        }
        return mem.prepare(sql)
      },
      async transaction(work) {
        txCount += 1
        return mem.transaction(async (tx) =>
          work({
            async exec(sql) {
              execCount += 1
              recordDdl(sql)
              return tx.exec(sql)
            },
            async prepare(sql) {
              const introspected = handleIntrospection(sql)
              if (introspected !== null) {
                return {
                  sql,
                  run: async () => ({ changes: 0, lastInsertRowId: 0 }),
                  all: async () => introspected,
                  get: async () => introspected[0],
                }
              }
              return tx.prepare(sql)
            },
          }),
        )
      },
      close: () => mem.close(),
    }
    return { driver, createdIndexes, getStats: () => ({ txCount, execCount }) }
  }

  const fastDb = makeIntrospectableSqliteDriver()
  await applySqliteSchema(fastDb.driver, { fastIfCurrent: true })
  const afterColdBoot = fastDb.getStats()
  assert.equal(afterColdBoot.txCount, 1, '首次建库必须执行完整建表事务')
  assert.ok(afterColdBoot.execCount > 20)

  // 二次热启动：全部表版本、物理表、索引与列均已齐备，直接只读放行，0 写事务、0 DDL exec
  const fastRes = await applySqliteSchema(fastDb.driver, { fastIfCurrent: true })
  assert.equal(fastRes.introspected, true)
  assert.deepEqual(fastRes.added, [])
  assert.deepEqual(fastDb.getStats(), afterColdBoot, '已就绪数据库二次启动不得再开启写事务或重跑 DDL')

  // 若某个索引缺失，fastIfCurrent 必须自动回退执行完整建表事务修复
  fastDb.createdIndexes.delete('idx_file_objects_storage_path')
  await applySqliteSchema(fastDb.driver, { fastIfCurrent: true })
  assert.equal(fastDb.getStats().txCount, 2, '缺失物理索引时必须自动回退至完整事务补齐')
  assert.equal(fastDb.createdIndexes.has('idx_file_objects_storage_path'), true)
  await fastDb.driver.close()

  // 5. 验证旧快照缺席回执落盘（二次启动不再打开 IndexedDB chat-demo-sqlite）与默认 OPFS 探针会话级缓存
  const prevNav = globalThis.navigator
  const prevSessionStorage = globalThis.sessionStorage
  let probeFileCreates = 0
  const baseOpfs = createMockOpfsStorage()
  const countingOpfs = {
    ...baseOpfs,
    async getDirectory() {
      const root = await baseOpfs.getDirectory()
      return {
        ...root,
        async getFileHandle(name, opts) {
          if (String(name).includes('probe-')) probeFileCreates += 1
          return root.getFileHandle(name, opts)
        },
      }
    },
  }
  const sessionBag = new Map()
  resetOpfsProbeCacheForTesting()
  Object.defineProperty(globalThis, 'navigator', {
    value: { storage: countingOpfs },
    configurable: true,
    writable: true,
  })
  globalThis.sessionStorage = {
    getItem: (k) => sessionBag.get(k) ?? null,
    setItem: (k, v) => { sessionBag.set(k, String(v)) },
    removeItem: (k) => { sessionBag.delete(k) },
  }
  try {
    assert.equal(await probeOpfsAvailable(), true)
    assert.equal(probeFileCreates, 1, '首访执行 1 次 1 字节 OPFS 实盘探针')

    // 模拟页面刷新（清空进程内存 WeakMap，保留同标签页 sessionStorage）
    resetOpfsProbeCacheForTesting()
    sessionBag.set('jingluo:opfs-probe:v1', '1')
    assert.equal(await probeOpfsAvailable(), true)
    assert.equal(probeFileCreates, 1, '同会话刷新直接命中缓存，不再重复写删探针文件或拉起探针 Worker')

    let legacyIdbOpenCalls = 0
    const sharedBacked = createBackedWaBackend()
    const makeEmptyIdbStore = (dbName) => {
      if (dbName === 'chat-demo-sqlite') legacyIdbOpenCalls += 1
      return {
        get: async () => undefined,
        put: async () => {},
        delete: async () => {},
        keys: async () => [],
      }
    }

    const boot1 = await createProductionWebStoragePorts({
      createIdbStore: makeEmptyIdbStore,
      createWaBackend: () => ({ ...sharedBacked.backend, close: async () => {} }),
    })
    assert.equal(legacyIdbOpenCalls, 1, '首访无回执时检查一次旧快照库并写入 absent 回执')
    const receiptRow = await (
      await boot1.driver.prepare('SELECT value FROM settings WHERE key = ?')
    ).get([SNAPSHOT_MIGRATION_RECEIPT_KEY])
    assert.match(String(receiptRow?.value ?? ''), /"status":"absent"/)
    await boot1.driver.close()

    const boot2 = await createProductionWebStoragePorts({
      createIdbStore: makeEmptyIdbStore,
      createWaBackend: () => ({ ...sharedBacked.backend, close: async () => {} }),
    })
    assert.equal(legacyIdbOpenCalls, 1, '二次启动命中 settings 回执，零次打开 IndexedDB chat-demo-sqlite')
    await boot2.driver.close()
  } finally {
    resetOpfsProbeCacheForTesting()
    Object.defineProperty(globalThis, 'navigator', {
      value: prevNav,
      configurable: true,
      writable: true,
    })
    globalThis.sessionStorage = prevSessionStorage
  }
})
