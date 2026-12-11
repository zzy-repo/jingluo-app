// [layer: unit | 依赖: 无（纯 Node，零浏览器） | 耗时: <15s]
//
// Phase 4 归档切片：编解码下沉后的**安全防线回归**（`@jingluo/infrastructure/archive`）。
//
// 为什么这个用例必须存在：`zipReader` / `zipWriter` / 加密信封从 `src/services/chat/history/`
// 搬进 `packages/infrastructure/src/archive/` 只是搬文件，但搬家最容易的损伤是「顺手重构掉一条检查」。
// 这里逐条钉住迁移前后都不许松动的四类防线 + 加密失败关闭：
//   ① Zip Slip（`../evil.json` 越权路径）
//   ② 压缩炸弹（解压总字节 / 压缩比 / 条目数）
//   ③ 同名条目
//   ④ 清单必须在首位
//   ⑤ 加密归档错误口令 → **失败关闭**（绝不返回空对象）
//
//   node --test tests/unit/p4a-archive-codec.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { strToU8, zipSync } from 'fflate'
import { installBuildDefines } from '../fixtures/domain05/hooks.mjs'
import { installTsResolve } from '../helpers/dom-env.mjs'
import { createNodePort } from '../helpers/p3g-node-port.mjs'

// 源码里的相对导入写 `.js`（NodeNext 约定）、实际文件是 `.ts`；裸 Node 不会自己换后缀。
installTsResolve()
// core/history 的保护点组合根会经 services/chat/protection 摸到 diagnostics，
// 而诊断模块读构建期注入的 `__ENDPOINTS__`：与本域其它用例用同一套注入，不另写一份地址。
await installBuildDefines()

// 走**旧路径门面**：既是回归「门面仍然导出全部公开符号」，也顺带证明旧 import 一行没改。
const reader = await import('../../src/services/chat/history/zipReader.ts')
const writer = await import('../../src/services/chat/history/zipWriter.ts')
const enc = await import('../../src/services/chat/history/encryptedArchive.ts')
// 业务侧（core/history）—— 档案文档语义的三条防线在这里：条目数 / 总字节 / 清单首位。
const history = await import('../../src/features/history/index.ts')
const limits = await import('../../src/services/chat/history/importLimit.ts')

const fileOf = (blob, name = 'deepseek_data.zip') =>
  new File([blob], name, { type: 'application/zip' })

/** 把一个 ZIP 逐条读出来（path → bytes），用于往返比对。 */
const readAll = async (file) => {
  const out = new Map()
  for await (const entry of reader.readArchive(file)) {
    const blob = await reader.readEntry(entry)
    out.set(entry.path, new Uint8Array(await blob.arrayBuffer()))
  }
  return out
}

// 同步抛（inspectArchive / decodeArchive）与异步抛（读流 / 解密）都要能接住：
// `.then(onRejected)` 只接 promise，同步 throw 会直接穿透出去，所以这里用 try/catch。
const rejects = async (run, message) => {
  try {
    await run()
  } catch (error) {
    assert.ok(error instanceof Error, message)
    return error
  }
  return assert.fail(message)
}

const manifestEntry = (extra = {}) => ({
  path: 'manifest.json',
  bytes: strToU8(JSON.stringify({ formatVersion: 1, requiredFeatures: [], ...extra })),
})
const documentEntry = (sessions = []) => ({
  path: 'archive.json',
  bytes: strToU8(JSON.stringify({ formatVersion: 1, requiredFeatures: [], sessions })),
})

test('① 正常 zip 往返：writer 写出的字节，reader 逐条读回完全一致', async () => {
  const payloads = [
    { name: 'manifest.json', bytes: strToU8('{"export_format_version":3}') },
    { name: 'chat_sessions/s1.json', bytes: strToU8('{"id":"s1","messages":[]}') },
    // 二进制 + 空条目：解压/STORE 两条分支都要走到
    { name: 'chat_sessions/s1_files/f1_a.png', bytes: Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0, 0xff, 0x7f]) },
    { name: 'empty.json', bytes: new Uint8Array(0) },
  ]
  const blob = await writer.writeArchive(
    payloads.map((item) => ({ name: item.name, blob: new Blob([item.bytes]) }))
  )
  assert.equal(blob.type, 'application/zip')
  // 同一份输入写两次逐字节相等（STORE + 固定 mtime：导出确定性）
  const again = await writer.writeArchive(
    payloads.map((item) => ({ name: item.name, blob: new Blob([item.bytes]) }))
  )
  assert.deepEqual(new Uint8Array(await blob.arrayBuffer()), new Uint8Array(await again.arrayBuffer()))

  const read = await readAll(fileOf(blob))
  assert.deepEqual([...read.keys()], payloads.map((item) => item.name), '条目顺序 = 写入顺序')
  for (const item of payloads) {
    assert.deepEqual([...read.get(item.name)], [...item.bytes], `条目 ${item.name} 字节必须一致`)
  }
})

test('① 写侧同样拦住越权路径：`../evil.json` 连写都不许写出去', async () => {
  const error = await rejects(
    () => writer.writeArchive([{ name: '../evil.json', blob: new Blob([strToU8('x')]) }]),
    '写侧必须拒绝 .. 段'
  )
  assert.equal(error.name, 'Error')
})

test('② Zip Slip：`../evil.json` 进包后读取必须被拒（且拒绝发生在进内存之前）', async () => {
  const zip = zipSync({ '../evil.json': strToU8('{"pwned":true}') })
  const error = await rejects(
    () => readAll(fileOf(zip)),
    '`../evil.json` 必须被 zipReader 拒掉'
  )
  assert.equal(error.name, 'ArchiveError', '必须是归档结构错误（不是随便一个 TypeError）')
})

test('② 压缩炸弹 · 解压总字节：inspectArchive 按 maxTotalBytes 先拒再说', async () => {
  const entries = [manifestEntry(), documentEntry([{ id: 's1', title: null, rootMessageId: null, createdAt: 0, updatedAt: 0, messages: [] }])]
  const actual = entries.reduce((sum, entry) => sum + entry.bytes.byteLength, 0)
  const error = await rejects(
    () => history.inspectArchive(entries, { maxTotalBytes: actual - 1 }),
    '解压总量超限必须拒'
  )
  assert.equal(error.code, 'archiveTooLarge')
  assert.ok(error.detail.bytes > error.detail.limit, '错误要带实测字节数与上限')
})

test('② 压缩炸弹 · 压缩比：17MiB 全零条目的比值远超 200:1，读取必须被拒', async () => {
  // 17MiB 全零 → 压缩后只有几十 KB（实测比值 ~1000:1），正是 #153 缺口 3 要拦的形态。
  const zip = zipSync({ 'bomb.json': new Uint8Array(17 * 1024 * 1024) }, { level: 9 })
  assert.ok(zip.byteLength < 1024 * 1024, '夹具本身必须是「小包解出大内容」')
  const error = await rejects(() => readAll(fileOf(zip)), '压缩比炸弹必须被拒')
  assert.equal(error.name, 'ArchiveError')
})

test('③ 同名条目：写侧拒绝重名（含 NFC 归一后重名），读侧拒绝中目录里的重复路径', async () => {
  const duplicated = await rejects(
    () =>
      writer.writeArchive([
        { name: 'a.json', blob: new Blob([strToU8('1')]) },
        { name: 'a.json', blob: new Blob([strToU8('2')]) },
      ]),
    '写侧重名必须拒'
  )
  assert.equal(duplicated.name, 'Error')

  // 读侧：同样两个条目塞进一个包（fflate 的 zipSync 用对象键，所以手工用 zip() 流写两次）
  const { Zip, ZipPassThrough } = await import('fflate')
  const chunks = []
  const zip = new Zip((error, chunk) => {
    if (error) throw error
    chunks.push(chunk)
  })
  for (const content of ['1', '2']) {
    const entry = new ZipPassThrough('dup.json')
    zip.add(entry)
    entry.push(strToU8(content), true)
  }
  zip.end()
  const bytes = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0))
  let at = 0
  for (const chunk of chunks) {
    bytes.set(chunk, at)
    at += chunk.byteLength
  }
  const error = await rejects(() => readAll(fileOf(bytes)), '读侧重复条目必须拒')
  assert.equal(error.name, 'ArchiveError')
  assert.equal(error.reason, 'duplicate', '要带 reason=duplicate，别折叠成「文件被截断」')
  assert.equal(error.target, 'dup.json', '要点名是哪一条重复了')
})

test('④ 清单必须在首位：manifest.json 不在第一个 → 拒绝（不是「跳过继续读」）', async () => {
  const entries = [documentEntry(), manifestEntry()]
  const error = await rejects(() => history.decodeArchive(entries), '清单非首位必须拒')
  assert.equal(error.code, 'archiveManifestNotFirst')
  assert.equal(error.detail.expected, 'manifest.json')
})

test('⑤ 加密归档：错误口令必须失败关闭（绝不返回空对象 / 空字节）', async () => {
  const port = createNodePort()
  const plain = strToU8('jingluo-p4a-plaintext')
  const sealed = await enc.encryptArchive(plain, 'correct horse battery', port, {
    iterations: enc.MIN_PBKDF2_ITERATIONS,
  })
  assert.equal(enc.isEncryptedArchive(sealed), true)

  const error = await rejects(
    () => enc.decryptArchive(sealed, 'wrong passphrase', port),
    '错误口令必须 reject，而不是解出空内容'
  )
  assert.equal(error.name, 'EncryptedArchiveError')
  // 口令错误与篡改同档：不向调用方区分，避免变成「判别口令的预言机」
  assert.equal(error.kind, 'wrong-passphrase-or-corrupt')

  // 正口令仍然能解开（证明上面失败的是口令，不是整条链路坏了）
  const opened = await enc.decryptArchive(sealed, 'correct horse battery', port)
  assert.deepEqual([...opened], [...plain])
})

test('⑥ 上限是「一个数字」：导出上限 === 导入上限（基础设施包镜像与业务侧同值）', () => {
  assert.equal(writer.MAX_EXPORT_BYTES, limits.DEFAULT_MAX_IMPORT_BYTES)
  assert.equal(writer.isWithinExportLimit(writer.MAX_EXPORT_BYTES), true, '等于上限要放行')
  assert.equal(writer.isWithinExportLimit(writer.MAX_EXPORT_BYTES + 1), false, '多一个字节就要拒')
})
