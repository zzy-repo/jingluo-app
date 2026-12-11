import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { installTsResolve, loadTsModule } from '../helpers/dom-env.mjs'

installTsResolve()
const { frameLegacyJson, stageLegacyJson } = await loadTsModule('apps/mobile/src/shell/adapters/legacyIdbJsonStage.ts')
const hash = (value) => createHash('sha256').update(value).digest('hex')
const { consumeLegacyNativeStage, parseLegacyNativeStageReceipt, watchLegacySpool } = await loadTsModule('apps/mobile/src/shell/adapters/legacyIdbNativeStage.ts')

test('spool reports actual monotonic bytes without a total and ignores late samples', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const reports = []
  const samples = [4, 4, 3, 11, 9]
  let resolveLast
  const last = new Promise(resolve => { resolveLast = resolve })
  const stop = watchLegacySpool(async () => samples.length ? samples.shift() : last, 10, value => reports.push(value))
  for (let index = 0; index < 6; index++) {
    t.mock.timers.tick(350)
    await Promise.resolve()
  }
  stop()
  resolveLast(10)
  await last
  assert.deepEqual(reports, [{ phase: 'spool', processedBytes: 4 }, { phase: 'spool', processedBytes: 9 }])
})

test('native spool lease renews after an exact successful read and expiry owns its lease', () => {
  const root = new URL('../../apps/mobile/modules/jingluo-native/android/src/main/java/expo/modules/jingluonative/', import.meta.url)
  const reader = readFileSync(new URL('LegacyIdbWebViewReader.kt', root), 'utf8')
  const stage = readFileSync(new URL('LegacyIdbNativeStage.kt', root), 'utf8')
  assert.match(stage, /check\(published && !closed && seq == read && read < written\)[\s\S]*?io\.readFully\(frame\)\s+read\+\+/)
  assert.match(reader, /val frame = lease\.stage\.pull\(seq, lease\.limit\)[\s\S]*?renewAfterPull/)
  assert.match(reader, /if \(leasedStage !== lease\) return@synchronized/)
  assert.match(reader, /leaseHandler\.removeCallbacks\(lease\.expiryTask\)/)
  assert.match(reader, /error\.addSuppressed\(cleanup\)[\s\S]*?throw error/)
})

test('receipt requires sealed stage and never accepts the old messages array', () => {
  const stageHandle = 'abcdefab-cdef-0000-0000-123456789123'
  const stageDigest = hash('frame')
  const manifest = { stageHandle, stageDigest, batches: 1, bytes: 5 }
  assert.deepEqual(parseLegacyNativeStageReceipt(JSON.stringify({ ok: true, messages: [], ...manifest })), manifest)
  for (const invalid of [
    { ok: true, messages: ['old'] },
    { ok: true, messages: ['old'], ...manifest },
    { ok: true, messages: [], ...manifest, batches: 1.5 },
    { ok: false, messages: [], ...manifest },
  ]) assert.throws(() => parseLegacyNativeStageReceipt(JSON.stringify(invalid)))
})

test('bounded native pull releases token on complete, reordered and aborted streams', async () => {
  const wire = [0, 1].map(seq => JSON.stringify({ seq, total: 2, ok: true, partial: '中' }))
  const manifest = { stageHandle: 'abcdefab-cdef-0000-0000-123456789123', stageDigest: hash(wire.join('')), batches: 2, bytes: utf8(wire.join('')) }
  for (const mode of ['complete', 'reordered', 'aborted']) {
    const f = fixture()
    const events = [], requests = []
    let releases = 0
    const controller = new AbortController()
    const native = {
      async pull(_handle, seq) {
        requests.push(seq)
        if (mode === 'aborted') controller.abort()
        return wire[mode === 'reordered' ? 1 - seq : seq]
      },
      async release(handle) { assert.equal(handle, manifest.stageHandle); releases += 1; return true },
    }
    const task = consumeLegacyNativeStage(native, manifest, limits, f.stage, controller.signal, progress => events.push(progress))
    if (mode === 'complete') {
      await task
      assert.deepEqual(requests, [0, 1])
      assert.equal(f.state.published, true)
      assert.deepEqual(events.at(-1), { phase: 'transfer', processedBytes: manifest.bytes, totalBytes: manifest.bytes })
    } else {
      await assert.rejects(task)
      assert.deepEqual(requests, [0])
      assert.equal(f.state.published, false)
      assert.equal(f.state.discarded, true)
    }
    assert.equal(releases, 1)
  }
})

const utf8 = (value) => Buffer.byteLength(value)
const limits = { frameBytes: 256 * 1024, totalBytes: 12 * 1024 * 1024, frameCount: 128 }
const frames = async function* (texts) { for (const [seq, text] of texts.entries()) yield { seq, text } }
const fixture = () => {
  let actual = createHash('sha256')
  let appended = 0, published = false, discarded = false
  return {
    get state() { return { appended, published, discarded } },
    stage: {
      async append({ text }) { actual.update(text); appended += 1 },
      async seal(_bytes, digest) { assert.equal(actual.digest('hex'), digest); published = true },
      async discard() { discarded = true; actual = createHash('sha256') },
    },
  }
}

test('large legacy content can be sealed through bounded frames without joining them', async () => {
  const texts = ['{"rows":["', ...Array.from({ length: 40 }, () => '中😀'.repeat(33_000)), '"]}']
  const serialized = texts.join('')
  const packets = []
  for await (const frame of frameLegacyJson(texts, limits.frameBytes)) packets.push(frame.text)
  const data = { frames: packets.length, bytes: utf8(serialized), digest: hash(serialized) }
  assert.ok(data.bytes > 8 * 1024 * 1024)
  assert.ok(packets.every(text => utf8(text) <= limits.frameBytes))
  const f = fixture()
  await stageLegacyJson(frameLegacyJson(texts, limits.frameBytes), data, limits, f.stage)
  assert.deepEqual(f.state, { appended: packets.length, published: true, discarded: false })
})

test('synthetic native pull consumes 500 MiB of payload without buffering the stream', async () => {
  const frameBytes = 256 * 1024
  const count = 2000
  const body = 'x'.repeat(frameBytes)
  const make = (seq) => `{"seq":${seq},"total":${count},"ok":true,"data":"${body}"}`
  const sum = createHash('sha256')
  let bytes = 0
  for (let seq = 0; seq < count; seq += 1) {
    const frame = make(seq)
    sum.update(frame)
    bytes += utf8(frame)
  }
  const manifest = { stageHandle: 'abcdefab-cdef-0000-0000-123456789123', stageDigest: sum.digest('hex'), batches: count, bytes }
  const f = fixture()
  let next = 0, releases = 0
  await consumeLegacyNativeStage({
    async pull(_handle, seq) { assert.equal(seq, next++); assert.equal(f.state.appended, seq); return make(seq) },
    async release() { releases += 1; return true },
  }, manifest, { frameBytes: 512 * 1024, totalBytes: 1024 * 1024 * 1024, frameCount: 4096 }, f.stage)
  assert.equal(body.length * count, 524288000)
  assert.equal(f.state.published, true)
  assert.equal(releases, 1)
})

test('truncation, extra frames, payload corruption and UTF-8 overflow never seal', async () => {
  const data = { frames: 2, bytes: 6, digest: hash('中国') }
  for (const [texts, frameBytes] of [[['中'], 3], [['中', '国', '。'], 3], [['中', '文'], 3], [['中', '国'], 2]]) {
    const f = fixture()
    await assert.rejects(stageLegacyJson(frames(texts), data, { ...limits, frameBytes }, f.stage))
    assert.equal(f.state.published, false)
    assert.equal(f.state.discarded, true)
  }
})
