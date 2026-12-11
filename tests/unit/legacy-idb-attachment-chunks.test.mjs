// [layer: unit | Node VM + fake-indexeddb | 不启动设备或 WebView]
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { IDBFactory } from 'fake-indexeddb'
import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
const {
  buildLegacyReadOnlyHtml, parseLegacyReadOnlyMessages, LEGACY_IDB_REQUIRED_STORES: stores,
  LEGACY_IDB_DEFAULT_LIMITS: defaults, LEGACY_IDB_DB_NAME: dbName,
} = await loadTsModule('apps/mobile/src/shell/adapters/legacyIdbReadOnly.ts')
const parse = (messages, limits = defaults) => parseLegacyReadOnlyMessages(messages, { limits, dbName, locationId: 'fixture' })

// 只替换 Web API；运行的是生产生成的 script，不是测试侧重写的发送器。
async function runPage(sizes, options = {}, failReadNumber = 0) {
  const indexedDB = new IDBFactory()
  const originals = sizes.map(size => Buffer.from(Uint8Array.from({ length: size }, (_, i) => (i * 113 + 17) % 251)))
  await new Promise((resolve, reject) => {
    const request = indexedDB.open(dbName, 15)
    request.onupgradeneeded = () => {
      for (const name of stores) request.result.createObjectStore(name, { keyPath: 'id' })
      request.transaction.objectStore('sessions').add({ id: 'session', title: 'keep' })
      originals.forEach((data, i) => request.transaction.objectStore('files').add({
        id: `f${i}`, blob: new Blob([data], { type: 'application/octet-stream' }),
      }))
    }
    request.onerror = () => reject(request.error)
    request.onsuccess = () => { request.result.close(); resolve() }
  })
  const reads = [], messages = []
  let active = 0, peak = 0
  class FileReader {
    async readAsDataURL(blob) {
      peak = Math.max(peak, ++active)
      reads.push(blob.size)
      if (reads.length === failReadNumber) { --active; this.onerror(); return }
      this.result = `data:${blob.type};base64,${Buffer.from(await blob.arrayBuffer()).toString('base64')}`
      --active
      this.onload()
    }
  }
  const html = buildLegacyReadOnlyHtml({ dbName, ...defaults, ...options })
  await new Promise((resolve, reject) => {
    const deadline = setTimeout(() => reject(new Error('页面脚本没有完成')), 3000)
    function postMessage(text) {
      messages.push(text)
      const frame = JSON.parse(text)
      if (!frame.ok || messages.length === frame.total) { clearTimeout(deadline); resolve() }
    }
    runInNewContext(html.match(/<script>([\s\S]*?)<\/script>/)[1], {
      document: { getElementById: () => ({}) }, Blob, FileReader, TextEncoder,
      window: { indexedDB, ReactNativeWebView: { postMessage }, localStorage: { length: 0 } },
    })
  })
  return { messages, reads, originals, peak }
}

test('页面先按 Blob.size 预检上限；超限不读字节、不发成功头', async () => {
  for (const [sizes, limits, reason] of [
    [[2 * 1024 * 1024 + 1], {}, 'attachment-too-large'],
    [[8, 8], { maxAccumulatedBytes: 15 }, 'attachment-memory-cap'],
    [[19], { maxBatchBytes: 9, maxBatchCount: 4 }, 'attachment-memory-cap'],
    [[1], { maxBatchBytes: 3 }, 'attachment-memory-cap'],
  ]) {
    const { messages, reads } = await runPage(sizes, limits)
    assert.equal(messages.length, 1)
    assert.equal(JSON.parse(messages[0]).code, reason)
    assert.deepEqual(reads, [])
    assert.equal(parse(messages).reason, reason)
  }
})

test('后续分片读失败时只报告失败，不返回已传前缀', async () => {
  const limits = { ...defaults, maxBatchBytes: 8 }
  const { messages, reads } = await runPage([16], limits, 2)
  assert.deepEqual(reads, [6, 6])
  assert.equal(JSON.parse(messages.at(-1)).ok, false)
  const result = parse(messages, limits)
  assert.equal(result.kind, 'failure')
  assert.equal(result.reason, 'read-failed')
  assert.equal(result.source, undefined)
})

test('实发的旧整件与跨批分片混装；不对齐的预算和尾部填充均无损', async () => {
  const limits = { ...defaults, maxBatchBytes: 9, maxBatchCount: 6 }
  const { messages, originals } = await runPage([1, 7, 8], limits)
  for (const [i, expected] of originals.entries()) {
    assert.equal(parse(messages, limits).source.attachments[i].base64, expected.toString('base64'))
  }
  const frames = messages.map(JSON.parse)
  assert.equal(frames[1].blobs[0].partIndex, undefined, '完整附件仍是旧消息形状')
  assert.deepEqual(frames.flatMap(f => f.blobs).filter(b => b.key === 'f1').map(b => b.bytes), [6, 1])
})

test('篡改实发消息：序号、元数据、字节、重复、缺片、旧整件碰撞均失败，不交付部分数据', async () => {
  const limits = { ...defaults, maxBatchBytes: 8 }
  const { messages } = await runPage([16], limits)
  const packet = (f, i = 2) => f[i].blobs[0]
  const rejected = (mutate, expect = 'attachment-batch-incomplete') => {
    const frames = messages.map(JSON.parse)
    mutate(frames)
    const result = parse(frames.map(f => JSON.stringify(f)), limits)
    assert.equal(result.reason, expect, String(mutate))
    assert.equal(result.source, undefined)
  }
  rejected(f => { f[2].seq = 1 })
  rejected(f => { f[2].total++ })
  rejected(f => { [f[1], f[2]] = [f[2], f[1]] })
  rejected(f => { f[2].blobs = [] })
  rejected(f => { f.at(-1).blobs = [] })
  rejected(f => { f[2].blobs = f[1].blobs })
  rejected(f => { packet(f).key = 'other' })
  rejected(f => { packet(f).store = 'appAssets' })
  rejected(f => { packet(f).field = 'other' })
  rejected(f => { packet(f).mimeType = 'text/plain' })
  rejected(f => { delete packet(f).partCount })
  rejected(f => { packet(f).partIndex = 1.2 })
  rejected(f => { packet(f).partCount = 99 })
  rejected(f => { packet(f).totalBytes++ })
  rejected(f => { for (const b of f.flatMap(p => p.blobs)) b.totalBytes++ })
  rejected(f => { packet(f).totalBytes = defaults.maxSingleAttachmentBytes + 1 }, 'attachment-too-large')
  rejected(f => { packet(f).bytes++ }, 'payload-shape')
  rejected(f => { packet(f).base64 = 'AQ======'; packet(f).bytes = 1 }, 'payload-shape')
  rejected(f => { packet(f).base64 = 'AA=='; packet(f).bytes = 1 })
  rejected(f => { packet(f).base64 += 'AAAA' }, 'attachment-memory-cap')
  rejected(f => { f[0].blobCount = 3 })
  rejected(f => { f[0].blobs = [{ store: 'files', field: 'blob', key: 'f0', base64: '', bytes: 0 }] })
  assert.equal(parse(messages, { ...limits, maxAccumulatedBytes: 15 }).reason, 'attachment-memory-cap')
  assert.equal(parse(messages, { ...limits, maxAccumulatedBytes: 16 }).kind, 'snapshot')
})

for (const size of [192 * 1024, 192 * 1024 + 1, 2 * 1024 * 1024]) {
  test(`生成页面 → 解析器：${size} 字节原件和会话完整保留`, async () => {
    const { messages, originals, reads, peak } = await runPage([size, 0, 2])
    const result = parse(messages)
    assert.equal(result.kind, 'snapshot', JSON.stringify(result.kind === 'failure' && result))
    assert.equal(result.source.stores.find(s => s.name === 'sessions').rows[0].title, 'keep')
    assert.equal(result.source.attachments.length, 3)
    for (const [i, item] of result.source.attachments.entries()) {
      assert.equal(item.mimeType, 'application/octet-stream')
      assert.equal(item.base64, originals[i].toString('base64'))
      assert.equal(item.bytes, originals[i].length)
      assert.equal(item.key, `f${i}`)
    }
    assert.equal(JSON.parse(messages[0]).blobCount, 3)
    assert.equal(peak, 1, 'FileReader 不并发，也不读取整份大附件')
    assert.ok(Math.max(...reads) <= 192 * 1024)
    for (const message of messages.slice(1)) {
      assert.ok(JSON.parse(message).blobs.reduce((n, b) => n + b.base64.length, 0) <= defaults.maxBatchBytes)
      assert.ok(Buffer.byteLength(message) <= defaults.maxBatchBytes + 4096)
    }
  })
}
