// [layer: unit | 依赖: 纯 Node + 真实临时磁盘 FilePort | 耗时: <5s]
//
// 全链路 O(1) 流式自动备份内存优化回归测试：
//   1. JBK1 v3 流式分块 AEAD（node:crypto ↔ WebCrypto 跨引擎互解、篡改/重排/截断/尾随垃圾/错密钥全拒绝）；
//   2. 64 MiB+ 大库（多条大会话 + 不可压缩 PNG 附件）在真实磁盘流式 FilePort 下：
//      · createBackupSet / listBackupSets({ verifyBytes: true, onlyId }) / verifyBackupSet / readDocumentFromSet
//        全程 0 次对归档调用 readBytes，全部走 openNewWriter / openReader / hashFile / renameAtomic；
//      · 磁盘归档为 JBK1 v3，且压缩后显著小于原始 JSON 体积；
//      · restoreFromSet 逐字节无损还原所有会话与 PNG 附件；
//   3. 100% 向后兼容：明文历史备份、JBK1 v1、JBK1 v2 均可列举、流式核验、单文档读取与完整恢复；
//   4. 落盘归档被篡改/截断/追加尾字节/换帧时 fail-closed 拒绝；
//   5. dataProtectionDeps + createScopedBackupFiles + createBackupSchedulerExecutor 端到端接线：
//      · 逐条 loadSession（不走批量 CursorWindow 放大）、revision 变更自动丢弃 .tmp 重试；
//      · immediate 走 verifyBackupSet、prune 走 readDocumentFromSet、executor/verifyCommitted 定向 onlyId + hashFile；
//   6. native.ts openReader 针对各 OEM ROM 的 file.size EOF 封顶防死循环保护。
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import * as nodeCrypto from 'node:crypto'
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { inlineModule, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve({
  stubs: {
    'expo-file-system': inlineModule('export {}'),
    'expo-sqlite': inlineModule('export {}'),
  },
})

const cryptoMod = await loadTsModule('packages/infrastructure/src/backup/crypto.ts')
const nativeCryptoMod = await loadTsModule('packages/infrastructure/src/crypto/native/nativeBackupCrypto.ts')
const adapterMod = await loadTsModule('packages/infrastructure/src/backup/private-dir-adapter.ts')
const nativeFsMod = await loadTsModule('packages/infrastructure/src/filesystem/native.ts')
const executorMod = await loadTsModule('packages/infrastructure/src/storage/outbox/backupSchedulerExecutor.ts')
const dataProtectionMod = await loadTsModule('apps/mobile/src/shell/adapters/dataProtectionDeps.ts')
const assemblyMod = await loadTsModule('apps/mobile/src/shell/adapters/productionAssembly.ts')

const sha256Hex = (bytes) => createHash('sha256').update(bytes).digest('hex')
const encoder = new TextEncoder()
const TEST_KDF_ITERATIONS = 100_000

const KEY_REF = {
  keyVersion: 1,
  passphrase: 'jingluo-streaming-test-passphrase-2026',
  salt: Uint8Array.from({ length: 16 }, (_, i) => (i * 13 + 7) & 0xff),
}

/** 基于真实 POSIX 磁盘的流式 DurableFilePort（带 IO 计数，用于机械断言零整包 readBytes）。 */
const createDiskStreamingFilePort = (rootDir) => {
  const stats = {
    readBytesPaths: [],
    openNewWriterPaths: [],
    openReaderPaths: [],
    hashFilePaths: [],
    renameAtomicCalls: [],
  }
  const abs = (logical) => {
    const full = path.resolve(rootDir, logical)
    assert.ok(full === rootDir || full.startsWith(`${rootDir}${path.sep}`), `path escape: ${logical}`)
    return full
  }
  const walk = (dir, prefix) => {
    if (!existsSync(dir)) return []
    const out = []
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`
      if (entry.isDirectory()) {
        out.push(...walk(full, rel))
      } else {
        out.push(rel)
      }
    }
    return out.sort()
  }

  return {
    stats,
    async readBytes(logical) {
      stats.readBytesPaths.push(logical)
      const full = abs(logical)
      if (!existsSync(full)) {
        throw Object.assign(new Error(`not_found: ${logical}`), { kind: 'not_found' })
      }
      return new Uint8Array(readFileSync(full))
    },
    async writeBytes(logical, bytes) {
      const full = abs(logical)
      mkdirSync(path.dirname(full), { recursive: true })
      writeFileSync(full, bytes)
    },
    async openNewWriter(logical) {
      stats.openNewWriterPaths.push(logical)
      const full = abs(logical)
      mkdirSync(path.dirname(full), { recursive: true })
      const fd = openSync(full, 'wx')
      let closed = false
      return {
        async write(bytes) {
          if (closed) throw new Error('writer closed')
          let written = 0
          while (written < bytes.byteLength) {
            written += writeSync(fd, bytes, written, bytes.byteLength - written)
          }
        },
        async close() {
          if (!closed) {
            closed = true
            closeSync(fd)
          }
        },
        async discard() {
          if (!closed) {
            closed = true
            closeSync(fd)
          }
          if (existsSync(full)) unlinkSync(full)
        },
      }
    },
    async openReader(logical) {
      stats.openReaderPaths.push(logical)
      const full = abs(logical)
      if (!existsSync(full)) {
        throw Object.assign(new Error(`not_found: ${logical}`), { kind: 'not_found' })
      }
      const size = statSync(full).size
      const fd = openSync(full, 'r')
      let pos = 0
      let closed = false
      return {
        size,
        async read(maxBytes) {
          if (closed) throw new Error('reader closed')
          if (pos >= size) return new Uint8Array(0)
          const toRead = Math.min(maxBytes, size - pos)
          const buf = new Uint8Array(toRead)
          const n = readSync(fd, buf, 0, toRead, pos)
          pos += n
          return n === toRead ? buf : buf.subarray(0, n)
        },
        async close() {
          if (!closed) {
            closed = true
            closeSync(fd)
          }
        },
      }
    },
    async hashFile(logical) {
      stats.hashFilePaths.push(logical)
      const full = abs(logical)
      if (!existsSync(full)) {
        throw Object.assign(new Error(`not_found: ${logical}`), { kind: 'not_found' })
      }
      const hash = createHash('sha256')
      const fd = openSync(full, 'r')
      const buf = new Uint8Array(256 * 1024)
      let byteLength = 0
      try {
        for (;;) {
          const n = readSync(fd, buf, 0, buf.length, byteLength)
          if (n === 0) break
          hash.update(buf.subarray(0, n))
          byteLength += n
        }
      } finally {
        closeSync(fd)
      }
      return { byteLength, sha256: hash.digest('hex') }
    },
    async renameAtomic(from, to) {
      stats.renameAtomicCalls.push([from, to])
      const fullFrom = abs(from)
      const fullTo = abs(to)
      mkdirSync(path.dirname(fullTo), { recursive: true })
      renameSync(fullFrom, fullTo)
    },
    async exists(logical) {
      return existsSync(abs(logical))
    },
    async remove(logical) {
      const full = abs(logical)
      if (existsSync(full)) unlinkSync(full)
    },
    async list(prefix = '') {
      const all = walk(rootDir, '')
      if (prefix === '') return all
      const norm = prefix.replace(/\/+$/, '')
      return all.filter((p) => p === norm || p.startsWith(`${norm}/`))
    },
  }
}

test('1. JBK1 v3 跨引擎流式 AEAD 互解（node:crypto ↔ WebCrypto）与篡改/重排/截断/尾随字节拒绝', async () => {
  const nativePort = nativeCryptoMod.createNativeBackupCrypto({
    host: { id: 'node:crypto', api: nodeCrypto },
    iterations: TEST_KDF_ITERATIONS,
    now: () => 1_797_200_000_000,
  })
  const webPort = cryptoMod.createBackupCrypto({
    iterations: TEST_KDF_ITERATIONS,
    now: () => 1_797_200_000_000,
  })

  // 用原生引擎加密 3 块（chunk=8 KiB），用 WebCrypto 引擎逐帧解密
  const enc = await nativePort.openStreamEncryptor(KEY_REF, { chunkPlaintextBytes: 8192 })
  assert.equal(cryptoMod.isBackupStreamContainer(enc.header), true)
  const c0 = new Uint8Array(8192).fill(0x41)
  const c1 = new Uint8Array(8192).fill(0x42)
  const c2 = encoder.encode('final-tail-chunk')
  const f0 = await enc.sealChunk(c0, false)
  const f1 = await enc.sealChunk(c1, false)
  const f2 = await enc.sealChunk(c2, true)

  const parsedHeader = cryptoMod.parseBackupStreamHeader(enc.header)
  assert.equal(parsedHeader.containerVersion, 3)
  assert.equal(parsedHeader.chunkPlaintextBytes, 8192)

  const dec = await webPort.openStreamDecryptor(parsedHeader, KEY_REF)
  const openFrame = async (d, frame) => d.openFrame(frame.subarray(0, 5), frame.subarray(5))
  const o0 = await openFrame(dec, f0)
  const o1 = await openFrame(dec, f1)
  const o2 = await openFrame(dec, f2)
  assert.equal(o0.isFinal, false)
  assert.equal(o1.isFinal, false)
  assert.equal(o2.isFinal, true)
  assert.equal(dec.finished, true)
  assert.deepEqual(o0.plaintext, c0)
  assert.deepEqual(o1.plaintext, c1)
  assert.deepEqual(o2.plaintext, c2)

  // (a) 终结帧之后追加任何帧必须失败
  await assert.rejects(() => openFrame(dec, f2), (err) => err.kind === 'auth-failed')

  // (b) 重排分块（先喂 f1 再喂 f0）必须失败
  const decReorder = await webPort.openStreamDecryptor(parsedHeader, KEY_REF)
  await assert.rejects(() => openFrame(decReorder, f1), (err) => err.kind === 'auth-failed')

  // (c) 篡改头字段（createdAt）必须认证失败
  const badHeaderBytes = enc.header.slice()
  new DataView(badHeaderBytes.buffer).setFloat64(16, 1_797_200_000_001)
  const decBadHeader = await webPort.openStreamDecryptor(cryptoMod.parseBackupStreamHeader(badHeaderBytes), KEY_REF)
  await assert.rejects(() => openFrame(decBadHeader, f0), (err) => err.kind === 'auth-failed')

  // (d) 篡改密文 1 bit 必须认证失败
  const badFrame = f1.slice()
  badFrame[10] ^= 0x01
  const decTamper = await webPort.openStreamDecryptor(parsedHeader, KEY_REF)
  await openFrame(decTamper, f0)
  await assert.rejects(() => openFrame(decTamper, badFrame), (err) => err.kind === 'auth-failed')

  // (e) 错密钥必须认证失败
  const decWrongKey = await webPort.openStreamDecryptor(parsedHeader, { ...KEY_REF, passphrase: 'wrong-passphrase' })
  await assert.rejects(() => openFrame(decWrongKey, f0), (err) => err.kind === 'auth-failed')
})

test('2. 64 MiB+ 大库真盘流式备份：零整包 readBytes、原生 renameAtomic、JBK1 v3 落盘与无损恢复', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'jingluo-stream-backup-64m-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const files = createDiskStreamingFilePort(dir)
  const cryptoPort = nativeCryptoMod.createNativeBackupCrypto({
    host: { id: 'node:crypto', api: nodeCrypto },
    iterations: TEST_KDF_ITERATIONS,
    now: () => 1_797_200_100_000,
  })
  const adapter = adapterMod.createPrivateDirBackupAdapter({
    files,
    checksum: { sha256Hex: async (b) => sha256Hex(b) },
    now: () => 1_797_200_100_000,
    rename: { rename: (from, to) => files.renameAtomic(from, to) },
    crypto: cryptoPort,
    keyRef: KEY_REF,
  })

  // 构造 ~64 MiB 可压缩会话 JSON（64 条 × ~1 MiB）+ 4 MiB 不可压缩伪随机 PNG 附件
  const SESSION_COUNT = 64
  const chunkBlock = '深度思考与对话正文测试段落_0123456789_ABCDEFGHIJKLMNOPQRSTUVWXYZ_'.repeat(1024) // ~64 KiB
  const sessionBodyTemplate = JSON.stringify({
    title: '超大历史会话',
    messages: Array.from({ length: 16 }, (_, idx) => ({ id: idx, content: `${idx}:${chunkBlock}` })),
  })
  const pngPayload = new Uint8Array(4 * 1024 * 1024)
  pngPayload.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0)
  pngPayload.set(randomBytes(pngPayload.length - 8), 8)
  const expectedPngSha = sha256Hex(pngPayload)

  const created = await adapter.createBackupSet({
    documents: [],
    stream: {
      async produce(sink) {
        for (let i = 0; i < SESSION_COUNT; i += 1) {
          await sink.writeDocument({ id: `s-${i}`, body: `{"idx":${i},"data":${sessionBodyTemplate}}` })
        }
        await sink.writeAttachment({ id: 'att-png-1', mime: 'image/png', bytes: pngPayload })
      },
    },
    identity: {
      scopeId: 'device-global',
      generation: 1,
      parentBackupId: null,
      snapshotRevision: 10,
      lastDurableSequence: 100,
    },
  })

  assert.equal(created.ok, true, JSON.stringify(created))
  assert.equal(created.encrypted, true)
  assert.equal(created.manifest.counts.documents, SESSION_COUNT)
  assert.equal(created.manifest.counts.attachments, 1)

  // 断言：全过程对 .zip / .attachments.zip 的整包 readBytes 次数严格为 0！
  const archiveReadBytes = files.stats.readBytesPaths.filter((p) => p.endsWith('.zip'))
  assert.deepEqual(archiveReadBytes, [], `大归档创建与三道门读回严禁调用整包 readBytes，实际：${archiveReadBytes.join(',')}`)
  assert.ok(files.stats.openNewWriterPaths.some((p) => p.endsWith('.zip.tmp')), '主归档必须走 openNewWriter')
  assert.ok(files.stats.openReaderPaths.some((p) => p.endsWith('.zip')), '三道门读回校验必须走 openReader')
  assert.ok(files.stats.renameAtomicCalls.some(([f, dst]) => f.endsWith('.zip.tmp') && dst.endsWith('.zip')), '必须走原生 renameAtomic')

  // 断言：磁盘主归档为 JBK1 v3 且经 level=1 压缩后远小于 ~64 MiB 明文
  const rawMainHead = readFileSync(path.join(dir, created.paths.main)).subarray(0, 40)
  assert.equal(cryptoMod.isBackupStreamContainer(rawMainHead), true, '新落盘归档必须是 JBK1 v3 流式容器')
  assert.ok(created.manifest.mainArchive.bytes < 8 * 1024 * 1024, `64 MiB 重复 JSON 压缩后应 < 8 MiB，实际 ${created.manifest.mainArchive.bytes}`)

  // 断言：listBackupSets({ verifyBytes: true, onlyId }) 走 hashFile，不走整包 readBytes
  files.stats.readBytesPaths.length = 0
  files.stats.hashFilePaths.length = 0
  const listed = await adapter.listBackupSets({ verifyBytes: true, onlyId: created.id })
  assert.equal(listed.ok, true)
  assert.equal(listed.sets.length, 1)
  assert.equal(listed.sets[0].complete, true)
  assert.deepEqual(files.stats.readBytesPaths.filter((p) => p.endsWith('.zip')), [])
  assert.ok(files.stats.hashFilePaths.includes(created.paths.main))

  // 断言：verifyBackupSet 与 readDocumentFromSet 均零整包 readBytes
  files.stats.readBytesPaths.length = 0
  const verified = await adapter.verifyBackupSet(created.id)
  assert.equal(verified.ok, true, JSON.stringify(verified))
  const singleDoc = await adapter.readDocumentFromSet(created.id, 's-17')
  assert.equal(singleDoc.ok, true, JSON.stringify(singleDoc))
  assert.ok(singleDoc.body.startsWith('{"idx":17,'))
  assert.deepEqual(files.stats.readBytesPaths.filter((p) => p.endsWith('.zip')), [])

  // 断言：完整恢复无损还原所有会话与 4 MiB PNG 附件
  const restored = await adapter.restoreFromSet(created.id)
  assert.equal(restored.ok, true, JSON.stringify(restored))
  assert.equal(restored.documents.length, SESSION_COUNT)
  assert.equal(restored.attachments.length, 1)
  assert.equal(sha256Hex(restored.attachments[0].bytes), expectedPngSha)

  // 断言：篡改磁盘归档 1 字节 / 截断 / 追加尾字节均 fail-closed 拒绝
  const mainAbs = path.join(dir, created.paths.main)
  const originalArchive = readFileSync(mainAbs)

  const tampered = Buffer.from(originalArchive)
  tampered[tampered.length - 10] ^= 0xff
  writeFileSync(mainAbs, tampered)
  const verifyTampered = await adapter.verifyBackupSet(created.id)
  assert.equal(verifyTampered.ok, false)
  assert.equal(verifyTampered.reason, 'auth-failed')

  writeFileSync(mainAbs, originalArchive.subarray(0, originalArchive.length - 30))
  const verifyTruncated = await adapter.verifyBackupSet(created.id)
  assert.equal(verifyTruncated.ok, false)
  assert.equal(verifyTruncated.reason, 'auth-failed')

  writeFileSync(mainAbs, Buffer.concat([originalArchive, Buffer.from([0x00])]))
  const verifyTrailing = await adapter.verifyBackupSet(created.id)
  assert.equal(verifyTrailing.ok, false)
  assert.equal(verifyTrailing.reason, 'auth-failed')
})

test('3. 100% 向后兼容：历史明文、JBK1 v1、JBK1 v2 备份在流式 FilePort 上均可列举、核验、单文档读与恢复', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'jingluo-legacy-compat-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const disk = createDiskStreamingFilePort(dir)

  // 用仅实现基础 FilePort（无 openNewWriter）的包装器写出历史明文 / v1 / v2 备份
  const basicFiles = {
    readBytes: (p) => disk.readBytes(p),
    writeBytes: (p, b) => disk.writeBytes(p, b),
    exists: (p) => disk.exists(p),
    remove: (p) => disk.remove(p),
    list: (p) => disk.list(p),
  }
  const rename = { rename: (f, dst) => disk.renameAtomic(f, dst) }
  const checksum = { sha256Hex: async (b) => sha256Hex(b) }

  // (a) 明文历史备份
  const plainWriter = adapterMod.createPrivateDirBackupAdapter({
    files: basicFiles,
    checksum,
    now: () => 1_700_000_001_000,
    rename,
  })
  const plainCreated = await plainWriter.createBackupSet({
    documents: [{ id: 'doc-plain', body: 'legacy plaintext body' }],
  })
  assert.equal(plainCreated.ok, true)

  // (b) JBK1 v1 历史备份
  const v1Crypto = cryptoMod.createBackupCrypto({
    iterations: TEST_KDF_ITERATIONS,
    containerVersion: 1,
    now: () => 1_700_000_002_000,
  })
  const v1Writer = adapterMod.createPrivateDirBackupAdapter({
    files: basicFiles,
    checksum,
    now: () => 1_700_000_002_000,
    rename,
    crypto: v1Crypto,
    keyRef: KEY_REF,
  })
  const v1Created = await v1Writer.createBackupSet({
    documents: [{ id: 'doc-v1', body: 'legacy v1 body' }],
  })
  assert.equal(v1Created.ok, true)

  // (c) JBK1 v2 历史备份
  const v2Crypto = cryptoMod.createBackupCrypto({
    iterations: TEST_KDF_ITERATIONS,
    containerVersion: 2,
    now: () => 1_700_000_003_000,
  })
  const v2Writer = adapterMod.createPrivateDirBackupAdapter({
    files: basicFiles,
    checksum,
    now: () => 1_700_000_003_000,
    rename,
    crypto: v2Crypto,
    keyRef: KEY_REF,
  })
  const v2Created = await v2Writer.createBackupSet({
    documents: [{ id: 'doc-v2', body: 'legacy v2 body' }],
  })
  assert.equal(v2Created.ok, true)

  // 用最新版全流式适配器读取以上全部 3 代备份
  const readerAdapter = adapterMod.createPrivateDirBackupAdapter({
    files: disk,
    checksum,
    now: () => 1_797_200_200_000,
    rename,
    crypto: nativeCryptoMod.createNativeBackupCrypto({
      host: { id: 'node:crypto', api: nodeCrypto },
      iterations: TEST_KDF_ITERATIONS,
    }),
    keyRef: KEY_REF,
  })
  const listed = await readerAdapter.listBackupSets({ verifyBytes: true })
  assert.equal(listed.ok, true)
  assert.equal(listed.sets.length, 3)
  assert.ok(listed.sets.every((s) => s.complete === true))

  for (const [created, docId, expectedBody] of [
    [plainCreated, 'doc-plain', 'legacy plaintext body'],
    [v1Created, 'doc-v1', 'legacy v1 body'],
    [v2Created, 'doc-v2', 'legacy v2 body'],
  ]) {
    const v = await readerAdapter.verifyBackupSet(created.id)
    assert.equal(v.ok, true, `${docId} verify: ${JSON.stringify(v)}`)
    const d = await readerAdapter.readDocumentFromSet(created.id, docId)
    assert.equal(d.ok, true, `${docId} readDoc: ${JSON.stringify(d)}`)
    assert.equal(d.body, expectedBody)
    const r = await readerAdapter.restoreFromSet(created.id)
    assert.equal(r.ok, true, `${docId} restore: ${JSON.stringify(r)}`)
    assert.equal(r.documents[0].body, expectedBody)
  }
})

test('4. dataProtectionDeps + createScopedBackupFiles + backupSchedulerExecutor 全链路流式接线与 revision 重试', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'jingluo-dp-stream-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const disk = createDiskStreamingFilePort(dir)
  const scoped = assemblyMod.createScopedBackupFiles({
    files: disk,
    readScopeId: () => 'user:test-1',
  })
  assert.equal(typeof scoped.files.openNewWriter, 'function')
  assert.equal(typeof scoped.files.openReader, 'function')
  assert.equal(typeof scoped.files.hashFile, 'function')
  assert.notEqual(scoped.rename, undefined, 'createScopedBackupFiles 必须暴露原生 renameAtomic')

  let batchCalls = 0
  let revisionValue = 1
  let revisionReads = 0
  const sessions = new Map([
    ['s-1', { id: 's-1', title: '会话一', messages: [{ id: 'm1', role: 'user', content: 'hi', files: [{ id: 'f-1', name: 'a.png', mimeType: 'image/png' }] }] }],
    ['s-2', { id: 's-2', title: '会话二', messages: [{ id: 'm2', role: 'assistant', content: 'hello' }] }],
  ])
  const attBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4])
  const attSha = sha256Hex(attBytes)

  const dp = dataProtectionMod.createMobileDataProtectionDeps({
    files: scoped.files,
    rename: scoped.rename,
    dir: scoped.legacyDir,
    immediateStorage: (scopeId) => ({ files: disk, dir: scoped.scopedDirOf(scopeId) }),
    sessionStore: {
      loadSessionSummaries: async () => [...sessions.keys()].map((id) => ({ id })),
      loadSession: async (id) => sessions.get(id),
      loadSessionsBatch: async () => {
        batchCalls += 1
        throw new Error('streaming backup must not call loadSessionsBatch')
      },
      saveSession: async () => {},
      deleteSession: async () => {},
    },
    sha256Hex: async (b) => sha256Hex(b),
    crypto: nativeCryptoMod.createNativeBackupCrypto({
      host: { id: 'node:crypto', api: nodeCrypto },
      iterations: TEST_KDF_ITERATIONS,
    }),
    keyRef: KEY_REF,
    scopeId: () => 'user:test-1',
    tombstones: { listDeletedSessionIds: async () => new Set() },
    revision: {
      read: async () => {
        revisionReads += 1
        // 第 1 轮在结尾制造一次 revision 跳变，验证 .tmp 丢弃并自动进入第 2 轮成功
        if (revisionReads === 2) {
          revisionValue += 1
        }
        return String(revisionValue)
      },
    },
    snapshot: {
      attachments: {
        readMeta: async (id) =>
          id === 'f-1' ? { id: 'f-1', name: 'a.png', mimeType: 'image/png', size: attBytes.length, sha256: attSha } : undefined,
        readOriginal: async (id) => (id === 'f-1' ? attBytes : undefined),
        writeMeta: async () => {},
        writeOriginal: async () => {},
      },
      readDrafts: async () => [],
      readSettings: async () => ({ theme: 'dark' }),
      readAppAssets: async () => [],
      readMemories: async () => [],
    },
    now: () => 1_797_200_300_000,
  })

  // (a) 手动/保护点 guard：首轮 revision 变更自动丢弃 .tmp 并在第 2 轮成功
  await dp.guard(async () => 'ok')
  assert.equal(batchCalls, 0, '流式采集必须逐条 loadSession，不得走 loadSessionsBatch 放大 CursorWindow')
  const tmpLeftovers = (await disk.list()).filter((p) => p.endsWith('.tmp'))
  assert.deepEqual(tmpLeftovers, [], '重试后不得残留 .tmp 临时文件')
  assert.deepEqual(disk.stats.readBytesPaths.filter((p) => p.endsWith('.zip')), [])

  // (b) 调度执行器自动备份：验证 onlyId 定向对账 + 零整包 readBytes
  disk.stats.readBytesPaths.length = 0
  disk.stats.hashFilePaths.length = 0
  const executor = executorMod.createBackupSchedulerExecutor({
    adapter: dp.adapter,
    now: () => 1_797_200_310_000,
    readIdentity: async () => ({
      scopeId: 'user:test-1',
      generation: 2,
      parentBackupId: null,
      snapshotRevision: 2,
      lastDurableSequence: 5,
    }),
    buildInput: (identity, at) => dp.buildScheduledSnapshot(identity.scopeId, at),
    verifyCommitted: async (manifest) => {
      const listed = await dp.adapter.listBackupSets({ verifyBytes: true, onlyId: manifest.id })
      const ok = listed.ok && listed.sets.length === 1 && listed.sets[0].complete
      const declared = manifest.counts.documents + manifest.counts.attachments
      return { ok, declaredObjects: declared, checkedObjects: ok ? declared : 0, failures: [], authenticationPassed: true }
    },
  })
  const runOutcome = await executor.runBackup()
  assert.equal(runOutcome.ok, true, JSON.stringify(runOutcome))
  assert.deepEqual(disk.stats.readBytesPaths.filter((p) => p.endsWith('.zip')), [])
  // hashFile 只应哈希新建那一代的主归档与附件归档，而不是历史备份集
  assert.ok(
    disk.stats.hashFilePaths.every((p) => p.includes(runOutcome.backupId)),
    `executor/verifyCommitted 只应定向校验本次新建代次，实际 hashFile=${JSON.stringify(disk.stats.hashFilePaths)}`,
  )

  // (c) prune 只经 readDocumentFromSet 读 meta，绝不整包 readBytes
  disk.stats.readBytesPaths.length = 0
  const pruned = await dp.prune([runOutcome.backupId])
  assert.deepEqual(pruned.removed, [runOutcome.backupId])
  assert.deepEqual(disk.stats.readBytesPaths.filter((p) => p.endsWith('.zip')), [])
})

test('5. native.ts openReader 针对各 OEM 机型 file.size EOF 封顶与显式 offset 推进', async () => {
  const payload = encoder.encode('0123456789ABCDEF')
  const offsetsObserved = []
  const fakeModule = {
    Paths: { document: 'file:///sandbox', cache: 'file:///cache' },
    Directory: class {
      constructor(uri) {
        this.uri = uri
        this.exists = true
      }
      create() {}
      list() {
        return []
      }
    },
    File: class {
      constructor(uri) {
        this.uri = uri
        this.name = uri.split('/').pop()
        this.exists = uri === 'file:///sandbox/backups/sample.zip'
        this.size = payload.length
      }
      open() {
        let curOffset = 0
        return {
          get offset() {
            return curOffset
          },
          set offset(v) {
            curOffset = v
          },
          async readBytes(length) {
            offsetsObserved.push({ offset: curOffset, length })
            // 故意模拟某些 ROM 越界不返回空数组，验证外层靠 totalBytes 封顶退出
            return payload.subarray(curOffset, Math.min(payload.length, curOffset + length))
          },
          async writeBytes() {},
          close() {},
        }
      }
      async bytes() {
        return payload
      }
      async write() {}
      delete() {}
    },
  }

  const port = nativeFsMod.createNativeFilePort({ module: fakeModule })
  const reader = await port.openReader('backups/sample.zip')
  assert.equal(reader.size, payload.length)
  const chunks = []
  for (;;) {
    const piece = await reader.read(6)
    if (piece.length === 0) break
    chunks.push(piece)
  }
  await reader.close()
  assert.equal(Buffer.concat(chunks).toString('utf8'), '0123456789ABCDEF')
  assert.deepEqual(offsetsObserved, [
    { offset: 0, length: 6 },
    { offset: 6, length: 6 },
    { offset: 12, length: 4 },
  ])
})
