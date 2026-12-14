// [layer: unit | 依赖: 纯 Node | 耗时: <3s]
//
// 方案 A 原生流式备份端口 + 并发互斥 + 零分配 assertJsonSafe + 实时进度回归测试：
//   1. `private-dir-adapter` 接入 `nativeArchive`（模拟 Kotlin `NativeBackupArchiveEngine` 精确 JBK1 v3 协议）：
//      · openWriter / addTextEntry / addBinaryEntry / finalizeWriter / verifyArchive / hashFile 全路径生效；
//      · 原生写入的 JBK1 v3 密文 ZIP 可被纯 TS `restoreFromSet` 100% 无损解密还原；
//      · 写入中途异常触发 `discardWriter`，不留下清单或脏 `.tmp`；
//      · `verifyArchive` 返回 `unsupported-legacy` 时无缝回落纯 TS 校验；
//   2. `dataProtectionDeps`：
//      · `runExclusive` 与手动 `immediateGuard` 共享同一串行锁，彻底消除自动备份与手动备份并发打架；
//      · `subscribeProgress` 按阶段推送 `sessions` → `verify` → `null`；
//      · 零分配 `assertJsonSafe` 仍精确拦截 `undefined`、`NaN`、`Uint8Array` 与非纯对象并保留准确路径；
//      · 默认启用文档压缩（撤销 `storeOnlyDocuments: true`）。
import assert from 'node:assert/strict'
import { createCipheriv, createDecipheriv, createHash, pbkdf2Sync, randomBytes } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { Zip, ZipDeflate, ZipPassThrough, Unzip, UnzipInflate, UnzipPassThrough } from 'fflate'

import { inlineModule, installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve({
  stubs: {
    'expo-file-system': inlineModule('export {}'),
    'expo-sqlite': inlineModule('export {}'),
  },
})

const { createPrivateDirBackupAdapter } = await loadTsModule(
  'packages/infrastructure/src/backup/private-dir-adapter.ts',
)
const { createBackupCrypto } = await loadTsModule('packages/infrastructure/src/backup/crypto.ts')
const { createMobileDataProtectionDeps, SnapshotCaptureError } = await loadTsModule(
  'apps/mobile/src/shell/adapters/dataProtectionDeps.ts',
)

const sha256Hex = (bytes) => createHash('sha256').update(bytes).digest('hex')

const createDiskFilePort = (rootDir) => {
  const resolvePath = (logical) => path.join(rootDir, ...logical.split('/'))
  const ensureParent = (abs) => mkdirSync(path.dirname(abs), { recursive: true })
  const listRecursive = (dir, base) => {
    if (!existsSync(dir)) return []
    const out = []
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const nextAbs = path.join(dir, entry.name)
      const nextRel = base === '' ? entry.name : `${base}/${entry.name}`
      if (entry.isDirectory()) out.push(...listRecursive(nextAbs, nextRel))
      else out.push(nextRel)
    }
    return out.sort()
  }
  const readBytes = async (logical) => {
    const abs = resolvePath(logical)
    if (!existsSync(abs)) throw Object.assign(new Error(`ENOENT: ${logical}`), { kind: 'not_found' })
    return new Uint8Array(readFileSync(abs))
  }
  return {
    readBytes,
    async writeBytes(logical, bytes) {
      const abs = resolvePath(logical)
      ensureParent(abs)
      writeFileSync(abs, bytes)
    },
    async exists(logical) {
      return existsSync(resolvePath(logical))
    },
    async remove(logical) {
      const abs = resolvePath(logical)
      if (existsSync(abs)) unlinkSync(abs)
    },
    async list(prefix = '') {
      const all = listRecursive(rootDir, '')
      if (prefix === '') return all
      const norm = prefix.endsWith('/') ? prefix.slice(0, -1) : prefix
      return all.filter((p) => p === norm || p.startsWith(`${norm}/`))
    },
    async renameAtomic(from, to) {
      const absFrom = resolvePath(from)
      const absTo = resolvePath(to)
      ensureParent(absTo)
      renameSync(absFrom, absTo)
    },
    async openReader(logical) {
      const data = await readBytes(logical)
      let pos = 0
      return {
        async read(maxBytes) {
          if (pos >= data.length) return new Uint8Array(0)
          const end = Math.min(data.length, pos + maxBytes)
          const slice = data.subarray(pos, end)
          pos = end
          return slice
        },
        async close() {},
      }
    },
  }
}

/**
 * 严格按 Kotlin `NativeBackupArchiveEngine.kt` 的 `JBK1 v3` 字节布局实现的测试替身：
 * 用于验证 TS 适配器与原生引擎契约、密钥派生、AAD 构造、逐帧加密与纯 TS `restoreFromSet` 双向互通。
 */
const createSimulatedNativeArchivePort = (rootDir, hooks = {}) => {
  const resolvePath = (logical) => path.join(rootDir, ...logical.split('/'))
  const writers = new Map()
  let seq = 0
  const stats = {
    openWriterCalls: 0,
    addTextCalls: 0,
    addBinaryCalls: 0,
    finalizeCalls: 0,
    discardCalls: 0,
    verifyCalls: 0,
    hashFileCalls: 0,
    seenStoreOnlyFlags: [],
  }

  const deriveKey = (keySpec) => {
    const normalized = keySpec.passphrase.normalize('NFKC')
    const salt = Buffer.from(keySpec.saltHex, 'hex')
    return pbkdf2Sync(Buffer.from(normalized, 'utf8'), salt, keySpec.iterations, 32, 'sha256')
  }

  const deriveNonce = (baseNonce, chunkIndex) => {
    const nonce = Buffer.from(baseNonce)
    nonce[8] ^= (chunkIndex >>> 24) & 0xff
    nonce[9] ^= (chunkIndex >>> 16) & 0xff
    nonce[10] ^= (chunkIndex >>> 8) & 0xff
    nonce[11] ^= chunkIndex & 0xff
    return nonce
  }

  const buildAad = (keySpec, createdAtText, chunkPlaintextBytes, chunkIndex, isFinal, plainLen) =>
    Buffer.from(
      `aes-256-gcm|cv=3|kv=${keySpec.keyVersion}|kdf=${keySpec.kdfVersion}|iter=${keySpec.iterations}|created=${createdAtText}|cs=${chunkPlaintextBytes}|ci=${chunkIndex}|fin=${isFinal ? 1 : 0}|len=${plainLen}`,
      'utf8',
    )

  const encryptV3 = (plainZipBytes, keySpec) => {
    const key = deriveKey(keySpec)
    const createdAtMs = Math.floor(keySpec.createdAt ?? Date.now())
    const chunkSize = keySpec.chunkPlaintextBytes ?? 262144
    const baseNonce = randomBytes(12)
    const header = Buffer.alloc(40)
    header.write('JBK1', 0, 'ascii')
    header.writeUInt8(3, 4)
    header.writeUInt8(1, 5)
    header.writeUInt32BE(keySpec.keyVersion, 6)
    header.writeUInt16BE(keySpec.kdfVersion, 10)
    header.writeUInt32BE(keySpec.iterations, 12)
    header.writeDoubleBE(createdAtMs, 16)
    baseNonce.copy(header, 24)
    header.writeUInt32BE(chunkSize, 36)

    const parts = [header]
    let offset = 0
    let chunkIndex = 0
    while (true) {
      const remaining = plainZipBytes.length - offset
      const take = Math.min(chunkSize, remaining)
      const isFinal = offset + take >= plainZipBytes.length
      const slice = plainZipBytes.subarray(offset, offset + take)
      const nonce = deriveNonce(baseNonce, chunkIndex)
      const aad = buildAad(keySpec, String(createdAtMs), chunkSize, chunkIndex, isFinal, slice.length)
      const cipher = createCipheriv('aes-256-gcm', key, nonce)
      cipher.setAAD(aad)
      const enc = Buffer.concat([cipher.update(slice), cipher.final()])
      const tag = cipher.getAuthTag()
      const fh = Buffer.alloc(5)
      fh.writeUInt32BE(slice.length, 0)
      fh.writeUInt8(isFinal ? 1 : 0, 4)
      parts.push(fh, enc, tag)
      offset += take
      chunkIndex += 1
      if (isFinal) break
    }
    return Buffer.concat(parts)
  }

  const port = {
    stats,
    async openWriter(logicalPath, keySpec) {
      stats.openWriterCalls += 1
      const abs = resolvePath(logicalPath)
      mkdirSync(path.dirname(abs), { recursive: true })
      const handle = `h-${++seq}`
      const zipChunks = []
      const zip = new Zip((err, data) => {
        if (err) throw err
        if (data.length > 0) zipChunks.push(Buffer.from(data))
      })
      writers.set(handle, { abs, keySpec, zip, zipChunks })
      return handle
    },
    async addTextEntry(handle, entryName, text, storeOnly) {
      stats.addTextCalls += 1
      stats.seenStoreOnlyFlags.push({ entryName, storeOnly })
      const bytes = Buffer.from(text, 'utf8')
      return this.addBinaryEntry(handle, entryName, bytes, storeOnly, true)
    },
    async addBinaryEntry(handle, entryName, bytes, storeOnly, fromText = false) {
      if (!fromText) {
        stats.addBinaryCalls += 1
        stats.seenStoreOnlyFlags.push({ entryName, storeOnly })
      }
      const w = writers.get(handle)
      if (!w) throw new Error('UNKNOWN_WRITER_HANDLE')
      const entry = storeOnly ? new ZipPassThrough(entryName) : new ZipDeflate(entryName, { level: 1 })
      w.zip.add(entry)
      entry.push(bytes, true)
      return { bytes: bytes.length, sha256: sha256Hex(bytes) }
    },
    async finalizeWriter(handle) {
      stats.finalizeCalls += 1
      const w = writers.get(handle)
      if (!w) throw new Error('UNKNOWN_WRITER_HANDLE')
      writers.delete(handle)
      w.zip.end()
      const plainZip = Buffer.concat(w.zipChunks)
      const outBytes = w.keySpec ? encryptV3(plainZip, w.keySpec) : plainZip
      writeFileSync(w.abs, outBytes)
      return { bytes: outBytes.length, sha256: sha256Hex(outBytes) }
    },
    async discardWriter(handle) {
      stats.discardCalls += 1
      const w = writers.get(handle)
      if (!w) return
      writers.delete(handle)
      if (existsSync(w.abs)) unlinkSync(w.abs)
    },
    async verifyArchive(input) {
      stats.verifyCalls += 1
      if (typeof hooks.onVerify === 'function') {
        const override = hooks.onVerify(input)
        if (override !== undefined) return override
      }
      const abs = resolvePath(input.logicalPath)
      if (!existsSync(abs)) return { ok: false, reason: 'missing-archive', detail: 'missing' }
      const raw = readFileSync(abs)
      if (raw.length !== input.expectedBytes) return { ok: false, reason: 'checksum-mismatch', detail: 'size mismatch' }
      if (sha256Hex(raw) !== input.expectedSha256) return { ok: false, reason: 'checksum-mismatch', detail: 'sha mismatch' }
      let plainZip = raw
      if (raw.subarray(0, 4).toString('ascii') === 'JBK1') {
        if (raw[4] !== 3) return { ok: false, reason: 'unsupported-legacy', detail: 'legacy v1/v2' }
        const key = deriveKey(input.keySpec)
        const keyVersion = raw.readUInt32BE(6)
        const kdfVersion = raw.readUInt16BE(10)
        const iterations = raw.readUInt32BE(12)
        const createdAtText = String(raw.readDoubleBE(16))
        const baseNonce = raw.subarray(24, 36)
        const chunkSize = raw.readUInt32BE(36)
        const plainParts = []
        let pos = 40
        let ci = 0
        while (true) {
          const plainLen = raw.readUInt32BE(pos)
          const flags = raw.readUInt8(pos + 4)
          pos += 5
          const enc = raw.subarray(pos, pos + plainLen)
          const tag = raw.subarray(pos + plainLen, pos + plainLen + 16)
          pos += plainLen + 16
          const decipher = createDecipheriv('aes-256-gcm', key, deriveNonce(baseNonce, ci))
          decipher.setAAD(
            buildAad({ keyVersion, kdfVersion, iterations }, createdAtText, chunkSize, ci, flags === 1, plainLen),
          )
          decipher.setAuthTag(tag)
          plainParts.push(Buffer.concat([decipher.update(enc), decipher.final()]))
          ci += 1
          if (flags === 1) break
        }
        if (pos !== raw.length) return { ok: false, reason: 'auth-failed', detail: 'trailing bytes' }
        plainZip = Buffer.concat(plainParts)
      }
      const actualEntries = new Map()
      const unzip = new Unzip((file) => {
        const chunks = []
        file.ondata = (err, data, final) => {
          if (err) throw err
          if (data.length > 0) chunks.push(Buffer.from(data))
          if (final) {
            const full = Buffer.concat(chunks)
            actualEntries.set(file.name, { bytes: full.length, sha256: sha256Hex(full) })
          }
        }
        file.start()
      })
      unzip.register(UnzipPassThrough)
      unzip.register(UnzipInflate)
      unzip.push(plainZip, true)
      if (actualEntries.size !== input.expectedEntries.length) {
        return { ok: false, reason: 'checksum-mismatch', detail: 'entry count mismatch' }
      }
      for (const expected of input.expectedEntries) {
        const got = actualEntries.get(expected.entry)
        if (!got || got.bytes !== expected.bytes || got.sha256 !== expected.sha256) {
          return { ok: false, reason: 'checksum-mismatch', detail: `entry ${expected.entry} mismatch` }
        }
      }
      return { ok: true }
    },
    async hashFile(logicalPath) {
      stats.hashFileCalls += 1
      const abs = resolvePath(logicalPath)
      const data = readFileSync(abs)
      return { byteLength: data.length, sha256: sha256Hex(data) }
    },
  }
  return port
}

test('1. nativeArchive 写入 JBK1 v3 压缩归档并可被纯 TS restoreFromSet 无损还原，且支持 hashFile / discard / legacy fallback', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'jingluo-native-backup-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const files = createDiskFilePort(dir)
  const nativeArchive = createSimulatedNativeArchivePort(dir)
  const crypto = createBackupCrypto()
  const keyRef = { keyVersion: 1, passphrase: 'native-backup-test-passphrase', salt: randomBytes(16) }

  let now = 1797250000000
  const adapterWithNative = createPrivateDirBackupAdapter({
    files,
    checksum: { sha256Hex: async (b) => sha256Hex(b) },
    now: () => now,
    rename: { rename: (from, to) => files.renameAtomic(from, to) },
    crypto,
    keyRef,
    nativeArchive,
  })

  const repeatedText = JSON.stringify({ id: 's-1', messages: Array.from({ length: 80 }, (_, i) => ({ i, text: '重复上下文内容用于检验压缩率'.repeat(12) })) })
  const attachmentBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4, 5, 6, 7, 8])
  const stages = []
  const created = await adapterWithNative.createBackupSet({
    documents: [],
    onStage: (s) => stages.push(s),
    stream: {
      async produce(sink) {
        await sink.writeDocument({ id: 's-1', body: repeatedText })
        await sink.writeAttachment({ id: 'att-1', mime: 'image/png', bytes: attachmentBytes })
      },
    },
  })

  assert.equal(created.ok, true, created.ok ? '' : created.detail)
  assert.equal(created.verifiedOnCreate, true)
  assert.deepEqual(stages, ['write', 'verify', 'commit'])
  assert.equal(nativeArchive.stats.openWriterCalls, 2)
  assert.equal(nativeArchive.stats.addTextCalls, 1)
  assert.equal(nativeArchive.stats.addBinaryCalls, 1)
  assert.equal(nativeArchive.stats.finalizeCalls, 2)
  assert.equal(nativeArchive.stats.verifyCalls, 2)
  // 文档默认开启压缩 (storeOnly=false)，预压缩 PNG 附件使用 STORE (storeOnly=true)
  assert.deepEqual(nativeArchive.stats.seenStoreOnlyFlags, [
    { entryName: 'documents/0001.txt', storeOnly: false },
    { entryName: 'attachments/0001.bin', storeOnly: true },
  ])
  // 确认落盘压缩后远小于原始文本体积
  const mainStat = statSync(path.join(dir, ...created.paths.main.split('/')))
  assert.ok(mainStat.size < repeatedText.length / 4, `expected compressed size ${mainStat.size} << ${repeatedText.length}`)

  // listBackupSets({ verifyBytes: true }) 走 nativeArchive.hashFile
  const listed = await adapterWithNative.listBackupSets({ verifyBytes: true })
  assert.equal(listed.ok, true)
  assert.equal(listed.sets.length, 1)
  assert.equal(listed.sets[0].complete, true)
  assert.equal(nativeArchive.stats.hashFileCalls, 2)

  // 纯 TS 适配器（不注入 nativeArchive）100% 互通解密还原原生写入的 JBK1 v3 归档
  const pureTsAdapter = createPrivateDirBackupAdapter({
    files,
    checksum: { sha256Hex: async (b) => sha256Hex(b) },
    now: () => now,
    rename: { rename: (from, to) => files.renameAtomic(from, to) },
    crypto,
    keyRef,
  })
  const restored = await pureTsAdapter.restoreFromSet(created.id)
  assert.equal(restored.ok, true, restored.ok ? '' : restored.detail)
  assert.equal(restored.documents.length, 1)
  assert.equal(restored.documents[0].body, repeatedText)
  assert.deepEqual(restored.attachments[0].bytes, attachmentBytes)

  // 中途采集失败触发 discardWriter 且不留下清单
  now += 1000
  const failed = await adapterWithNative.createBackupSet({
    documents: [],
    stream: {
      async produce(sink) {
        await sink.writeDocument({ id: 's-partial', body: '{}' })
        throw new Error('simulated-abort')
      },
    },
  })
  assert.equal(failed.ok, false)
  assert.equal(nativeArchive.stats.discardCalls, 1)
  const listedAfterAbort = await adapterWithNative.listBackupSets()
  assert.equal(listedAfterAbort.sets.length, 1)

  // verifyArchive 返回 unsupported-legacy 时无缝回落纯 TS verifyBackupSet
  const fallbackNative = createSimulatedNativeArchivePort(dir, {
    onVerify: () => ({ ok: false, reason: 'unsupported-legacy', detail: 'simulate legacy' }),
  })
  const adapterWithFallback = createPrivateDirBackupAdapter({
    files,
    checksum: { sha256Hex: async (b) => sha256Hex(b) },
    now: () => now,
    rename: { rename: (from, to) => files.renameAtomic(from, to) },
    crypto,
    keyRef,
    nativeArchive: fallbackNative,
  })
  const verified = await adapterWithFallback.verifyBackupSet(created.id)
  assert.equal(verified.ok, true, verified.ok ? '' : verified.detail)
  assert.equal(fallbackNative.stats.verifyCalls, 2)
})

test('2. dataProtectionDeps: runExclusive 串行互斥、实时进度订阅、零分配 assertJsonSafe 与压缩默认开启', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'jingluo-dp-mutex-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const files = createDiskFilePort(dir)
  const nativeArchive = createSimulatedNativeArchivePort(dir)
  const crypto = createBackupCrypto()
  const keyRef = { keyVersion: 1, passphrase: 'dp-mutex-passphrase', salt: randomBytes(16) }

  let sessions = [
    { id: 's-1', title: 'first', createdAt: 1, updatedAt: 1, messages: [{ id: 'm-1', role: 'user', content: 'hello' }] },
    { id: 's-2', title: 'second', createdAt: 2, updatedAt: 2, messages: [{ id: 'm-2', role: 'assistant', content: 'world' }] },
  ]
  const sessionStore = {
    async loadSessionSummaries() {
      return sessions.map((s) => ({ id: s.id, title: s.title, updatedAt: s.updatedAt }))
    },
    async loadSession(id) {
      return sessions.find((s) => s.id === id)
    },
    async loadSessions() {
      return sessions
    },
    async saveSession(s) {
      sessions = [...sessions.filter((x) => x.id !== s.id), s]
    },
    async deleteSession(id) {
      sessions = sessions.filter((x) => x.id !== id)
    },
  }

  let clock = 1797251000000
  const wiring = createMobileDataProtectionDeps({
    files,
    nativeArchive,
    immediateNativeArchive: () => nativeArchive,
    immediateStorage: () => ({ files, dir: 'backups/scoped' }),
    sessionStore,
    sha256Hex: async (b) => sha256Hex(b),
    crypto,
    keyRef,
    scopeId: 'user-1',
    tombstones: { async listDeletedSessionIds() { return new Set() } },
    revision: { async read() { return 'rev-1' } },
    snapshot: {
      attachments: {
        async readMeta() { return undefined },
        async readOriginal() { return undefined },
        async writeMeta() {},
        async writeOriginal() {},
      },
      async readDrafts() { return [] },
      async readSettings() { return { theme: 'light' } },
      async readAppAssets() { return [] },
      async readMemories() { return [] },
    },
    now: () => (clock += 100),
  })

  // ① runExclusive 与 immediateGuard 严格串行互斥
  const timeline = []
  let releaseScheduled
  const scheduledGate = new Promise((resolve) => { releaseScheduled = resolve })
  const scheduledTask = wiring.runExclusive(async () => {
    timeline.push('scheduled:start')
    await scheduledGate
    timeline.push('scheduled:end')
  })
  const progressEvents = []
  const unsub = wiring.subscribeProgress((p) => progressEvents.push(p))
  const manualTask = wiring.immediateGuard(async () => {
    timeline.push('manual:callback')
  })
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.deepEqual(timeline, ['scheduled:start'], 'manual backup must wait until scheduled runExclusive finishes')
  releaseScheduled()
  await Promise.all([scheduledTask, manualTask])
  unsub()
  assert.deepEqual(timeline, ['scheduled:start', 'scheduled:end', 'manual:callback'])

  // ② 进度回调覆盖 sessions → verify → commit → null
  const stages = progressEvents.map((p) => (p === null ? 'idle' : p.stage))
  assert.ok(stages.includes('sessions'), `expected sessions stage in ${JSON.stringify(stages)}`)
  assert.ok(stages.includes('verify'), `expected verify stage in ${JSON.stringify(stages)}`)
  assert.equal(stages[stages.length - 1], 'idle', 'progress must reset to null after backup finishes')
  // 确认文档未开启 storeOnlyDocuments
  assert.ok(
    nativeArchive.stats.seenStoreOnlyFlags.every((item) => item.storeOnly === false),
    `all docs should use compression, got ${JSON.stringify(nativeArchive.stats.seenStoreOnlyFlags)}`,
  )

  // ③ 零分配 assertJsonSafe 准确捕获各类非法 JSON 值并保留精确路径
  const invalidCases = [
    { label: 'undefined field', mutate: () => [{ id: 'bad-1', messages: [{ content: undefined }] }], expected: /session:bad-1\.messages\[0\]\.content.*undefined/ },
    { label: 'NaN number', mutate: () => [{ id: 'bad-2', meta: { score: Number.NaN } }], expected: /session:bad-2\.meta\.score.*非有限数字/ },
    { label: 'Uint8Array binary', mutate: () => [{ id: 'bad-3', raw: new Uint8Array([1, 2]) }], expected: /session:bad-3\.raw.*不是纯 JSON 对象（Uint8Array）/ },
    { label: 'Date instance', mutate: () => [{ id: 'bad-4', created: new Date() }], expected: /session:bad-4\.created.*不是纯 JSON 对象（Date）/ },
  ]
  for (const c of invalidCases) {
    sessions = c.mutate()
    await assert.rejects(
      () => wiring.immediateGuard(async () => {}),
      (err) => {
        assert.ok(err instanceof SnapshotCaptureError, `expected SnapshotCaptureError, got ${String(err)}`)
        assert.match(err.message, c.expected, `case ${c.label}: got "${err.message}"`)
        return true
      },
    )
  }
})
